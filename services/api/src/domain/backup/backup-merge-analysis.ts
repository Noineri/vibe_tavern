/**
 * Merge analysis (DATA_BACKUP_RESTORE_PLAN BR-7, wave 5 items 1–2).
 *
 * A VALIDATED, staged backup is analysed against the CURRENT install; nothing
 * is merged and nothing live is written. For every root entity of the backup
 * inventory it counts how many entities are new (only in the backup),
 * identical (present on both sides with no differing row) and in conflict
 * (present on both sides with at least one differing row); the counts ride
 * the validate preview per entity type. The merge itself is BR-8's.
 *
 * The rules, in the wave's order:
 *   1. bring the staged snapshot to the current shape BEFORE anything is
 *      read from it — on a TEMP COPY inside the staging tree; the
 *      validator's rule stands, the extracted DB file itself is never
 *      opened (only byte-copied). The copy runs through `createDb` with
 *      `storageReconcile: { dataDir: <the staged data root> }`: migrations
 *      plus the two storage passes (the reconcile and the retired-file
 *      move) — the same work a first start does after a replace. A backup
 *      older than the storage change NEEDS more than a migration (the text
 *      the user saw lived in the files; a bare migration leaves
 *      `character_versions.content_json` and `chat_summaries.content`
 *      empty), so the passes reconcile the staged file copies into the
 *      copy. For a backup taken after the storage change they are no-ops —
 *      the completion marker `storage_reconcile_v1` travels in the
 *      database. The copy's handle is CLOSED (and deregistered from the db
 *      package's handle registry) before anything else touches the file —
 *      on Windows an open handle keeps it locked.
 *   2. compare the upgraded copy against the CURRENT database, opened
 *      READ-ONLY, the copy ATTACHed as the backup side. Rows are matched
 *      per family table (a root and the tables its rule owns); a row
 *      differs when its tuple of compared columns exists on only one side
 *      or the same key carries a different tuple — so identical rows are
 *      never conflicts, a row present on only one side IS a differing row,
 *      and an entity is in conflict when it sits on both sides and any of
 *      its family's rows differs. Each family table's rows are attributed
 *      to their root entity through EVERY simple CASCADE-FK chain from the
 *      table to the root (the multi-chain tables — messages, the experience
 *      family — attribute through all of them, so a difference surfaces
 *      under every entity that owns the row); the
 *      `findMergeAnalysisChainViolations` guard turns a schema change that
 *      severs the last chain red, exactly like the BR-2 inventory guard.
 *
 * Never analysed — the current install wins there, they are not merged: the
 * singletons, the install-local tables and the traces family (their tables
 * belong to no content root family); the `assets` pseudo-root has no table.
 * Unanalysed roots carry all-zero counts so the analysis covers the ONE
 * entity list, aligned with the preview's `entityCounts`.
 *
 * File-only content (RV-9, wave 9 item 9): the analysis also classifies the
 * content a full archive carries as files — the user themes and the
 * file-backed skill libraries — against the current install's data dir,
 * through the same three buckets and the same probed-facts split the flat
 * assets use (merge-file-inventory.ts walks both trees; merge-file-plan.ts
 * holds the vocabulary). The counts ride `mergeAnalysis` under the FILE
 * ROOT paths (merge-file-plan.ts's `MERGE_FILE_ROOTS` — `themes` and one key
 * per supported skill root), zeros when the archive carries none, so the
 * preview's analysis covers ONE list: the database roots plus the file
 * roots. File-only content participates in the conflict choice like every
 * other content (the plan's own wording); the planning is the engine's
 * (backup-merge-apply.ts B3b) and the file operations are RV-10's.
 *
 * Entity keys: a content root is keyed on its single-column primary key —
 * or, when it has none (a keyless root like `agent_review_rounds`, a 1:1
 * satellite of its owner), on its whole-table single-column UNIQUE columns
 * (at most one row per key there, so presence matching stays exact). The
 * `findMergeAnalysisChainViolations` guard keeps both rules red on drift.
 *
 * Compared columns: every column EXCEPT the bookkeeping timestamps
 * (`created_at`, `updated_at` — a pure touch is not a conflict) and the
 * secret columns when the backup does not include secrets (a keys-off
 * backup does not claim to carry the key; its absence is not content).
 *
 * The temp copy is `.tmp-`-named in the STAGING ROOT — a direct child the
 * start-up sweep reaches, beside the upload dirs but never INSIDE one: the
 * upload dir must hold only the archive and the extraction after the
 * analysis (the pin's boundary), and a copy held open past the analysis by
 * the OS's asynchronous handle release — seconds under load, measured past
 * every in-process budget — must not be able to break that. It is removed
 * with its own `-wal`/`-shm` sidecars on every exit path (FIX-V1: sidecars
 * first, then the copy, after every handle of the copy is closed), through
 * a backoff over tens of seconds ({@link TEMP_COPY_REMOVAL_DELAYS_MS} — the
 * live install's first validation outlasted the old 3.5 s window and left a
 * ~700 MB copy for the sweep); a removal that survives the whole budget is
 * the sweep's documented leftover, still non-fatal.
 *
 * Stable refusal reason in `details.reason` (BR-10's i18n keys):
 * `db_upgrade_failed` — the copy's `createDb` (migrations and boot passes)
 * failed, so this backup cannot be brought to this Vibe Tavern's shape.
 */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createDb, openedDatabases, type AppDb } from "@vibe-tavern/db";
import { unprocessable } from "../../shared/errors.js";
import { STAGING_SPACE_MARGIN_BYTES, assertStagingRoom, storageErrorOrOriginal, type StatFreeBytes } from "./storage-errors.js";
import { ROOT_ENTITIES, SECRET_COLUMNS, type RootEntityRule } from "./backup-inventory.js";
import type { InventoryViolation } from "./backup-inventory-guard.js";
import type { BackupManifestKind } from "./backup-manifest.js";
import { scanMergePortraitFacts, type MergePortraitFacts } from "./merge-portrait-facts.js";
import { decodeKey } from "./merge-apply-statements.js";
import { scanMergeFileContent } from "./merge-file-inventory.js";
import { MERGE_FILE_ROOTS, type MergeFileItemFacts } from "./merge-file-plan.js";

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * The temp copy's removal budget (FIX-V1): bun:sqlite releases the file
 * handles ASYNCHRONOUSLY after sqlite.close() — measured 400 ms idle, 0.7–1.5
 * s under load, and BEYOND the old 0/0.5/1/2 s window on the live install's
 * first validation (the ~700 MB copy then waited for BR-4's start-up sweep).
 * The attempts back off over TENS OF SECONDS (0 + 1 + 2 + 4 + 8 + 16 = 31 s):
 * a prompt removal when the handle releases, a window the release always
 * fits — and only the locked attempts pay the wait, so a clean close still
 * removes on the first try. A failure that survives the whole budget stays a
 * warning, never a failed analysis: the copy is `.tmp-`-named inside BR-4's
 * staging tree, whose start-up sweep removes leftovers.
 */
export const TEMP_COPY_REMOVAL_DELAYS_MS: readonly number[] = [0, 1000, 2000, 4000, 8000, 16000];

/**
 * Remove the analysis's temp-copy paths (the `-wal`/`-shm` sidecars first,
 * then the copy itself — the caller owns the order), retrying each through
 * {@link TEMP_COPY_REMOVAL_DELAYS_MS} for the OS's asynchronous handle
 * release, and logging a warning when a path survives the whole budget.
 * Non-fatal by contract. The io seams exist for the tests; production uses
 * the defaults (node's `rm`, the wall clock, `console.warn`).
 */
export async function removeTempCopyPaths(
	paths: readonly string[],
	io: {
		readonly rm?: (path: string) => Promise<void>;
		readonly delay?: (ms: number) => Promise<void>;
		readonly warn?: (message: string) => void;
	} = {},
): Promise<void> {
	const doRemove = io.rm ?? ((path: string) => rm(path, { force: true }));
	const delay = io.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const warn = io.warn ?? ((message: string) => console.warn(message));
	for (const path of paths) {
		let removed = false;
		let lastError: unknown = null;
		for (const delayMs of TEMP_COPY_REMOVAL_DELAYS_MS) {
			if (delayMs > 0) await delay(delayMs);
			try {
				await doRemove(path);
				removed = true;
				break;
			} catch (error) {
				lastError = error;
			}
		}
		if (!removed) {
			warn(`[backup] merge analysis: the temp copy could not be removed and is left for the staging sweep — ${path} (${lastError instanceof Error ? lastError.message : String(lastError)})`);
		}
	}
}

/** One root entity type's analysis: how many of its backup entities are new,
 *  identical and in conflict against the current install. */
export interface MergeEntityCounts {
	readonly new: number;
	readonly identical: number;
	readonly conflict: number;
}

/** Per ROOT_ENTITIES root — the ONE entity list, aligned with `entityCounts`. */
export type MergeAnalysis = Readonly<Record<string, MergeEntityCounts>>;

/**
 * What the analysis runs on: a validator-produced extraction (its staging
 * layout guards have already run — this module trusts the paths it is
 * handed), the runtime-seam path of the CURRENT database, and whether the
 * backup claims to include secrets (the manifest's flag; a legacy zip
 * reports the may-contain direction, true).
 */
export interface AnalyseStagedBackupForMergeInput {
	readonly archiveKind?: BackupManifestKind;
	/** `<stagingRoot>/<uploadId>/extracted/` — the validated extraction. */
	readonly extractionDir: string;
	/** The extracted DB snapshot's absolute path (copied, never opened). */
	readonly dbFile: string;
	/** The data-dir root inside the extraction dir ("" for manifest archives). */
	readonly rootPrefix: string;
	/** The current install's DB file path — opened read-only here. */
	readonly currentDbPath: string;
	/** The current install's data directory — the live side of the file-only
	 *  content comparison (RV-9: themes and skills). */
	readonly currentDataDir: string;
	readonly secretsIncluded: boolean;
	/** True → the upgraded snapshot copy is NOT removed after the comparison:
	 *  the merge (BR-8 — the live apply since BR-13c) consumes it as the
	 *  merge's backup side, so the schema-upgraded content is produced ONCE
	 *  (a second createDb pass over the already-reconciled staged tree would
	 *  find its text files moved away and fill nothing). Default false —
	 *  every preview analysis cleans up after itself exactly as before. */
	readonly keepCopy?: boolean;
	/** FIX-V1 test seams for the copy's own removal (the sidecars and the
	 *  copy): the rm and the backoff's clock. Defaults are node's `rm` and
	 *  `setTimeout` — production never passes these. */
	readonly rm?: (path: string) => Promise<void>;
	readonly delay?: (ms: number) => Promise<void>;
	/** RV-5b: the free-space probe seam the copy's room ask goes through.
	 *  Defaults to the ONE real probe; a test answers "not enough". */
	readonly statFree?: StatFreeBytes;
}

/** What the analyser answers: the per-root counts, plus the kept upgraded
 *  copy's path when (and only when) the caller asked to keep it. */
export interface MergeAnalysisResult {
	readonly analysis: MergeAnalysis;
	readonly copyPath: string | null;
}

/** Schema facts the comparison, its guard and the merge engine read from a
 *  migrated database. */
export interface MergeSchemaFacts {
	readonly table: string;
	readonly columns: readonly string[];
	/** Primary-key columns in key order. */
	readonly primaryKeys: readonly string[];
	/** Columns of whole-table single-column UNIQUE indexes (sorted) — the
	 *  entity-key source for a root table without a primary key. */
	readonly uniqueColumns: readonly string[];
	readonly foreignKeys: readonly {
		readonly column: string;
		readonly targetTable: string;
		/** The referenced column (empty/absent when PRAGMA leaves it implicit). */
		readonly to?: string;
		readonly onDelete: string;
	}[];
}

// ─── The guard ───────────────────────────────────────────────────────────────

/** True when `from` reaches `root` over CASCADE FK edges that stay inside the
 *  family — the ownership edges ON DELETE CASCADE follows, which is what makes
 *  a table's rows the root entity's rows. */
function reachesRootOverCascade(
	from: string,
	root: string,
	family: ReadonlySet<string>,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
): boolean {
	const visited = new Set<string>([from]);
	const visit = (table: string): boolean => {
		for (const fk of byTable.get(table)?.foreignKeys ?? []) {
			if (fk.onDelete !== "CASCADE") continue;
			if (fk.targetTable === root) return true;
			if (!family.has(fk.targetTable) || visited.has(fk.targetTable)) continue;
			visited.add(fk.targetTable);
			if (visit(fk.targetTable)) return true;
		}
		return false;
	};
	return visit(from);
}

/**
 * Check migrated schema facts against what the comparison needs: every owned
 * table of every content root reaches its root over at least one CASCADE FK
 * chain, and every content root table carries a single-column entity key —
 * a one-column primary key, or (a keyless root like `agent_review_rounds`,
 * a 1:1 satellite of its owner) at least one whole-table single-column
 * UNIQUE column. Missing tables are BR-2's inventory guard's refusals, not
 * repeated here. Pure — tests feed synthetic facts to prove each rule fires.
 */
export function findMergeAnalysisChainViolations(facts: readonly MergeSchemaFacts[]): readonly InventoryViolation[] {
	const violations: InventoryViolation[] = [];
	const byTable = new Map(facts.map((f) => [f.table, f]));
	for (const rule of ROOT_ENTITIES) {
		if (rule.class !== "content") continue;
		const rootFacts = byTable.get(rule.root);
		if (rule.root !== "assets" && rootFacts !== undefined) {
			if (rootFacts.primaryKeys.length > 1) {
				violations.push({
					rule: "root-composite-pk",
					detail: `${rule.root} has a ${rootFacts.primaryKeys.length}-column primary key; the merge analysis keys entities on a single column`,
				});
			} else if (rootFacts.primaryKeys.length === 0 && rootFacts.uniqueColumns.length === 0) {
				violations.push({
					rule: "root-no-entity-key",
					detail: `${rule.root} has no primary key and no single-column UNIQUE column; the merge analysis has no entity key`,
				});
			}
		}
		const family = new Set<string>([rule.root, ...rule.owns]);
		for (const owned of rule.owns) {
			if (!byTable.has(owned)) continue; // a missing table is BR-2's refusal
			if (!reachesRootOverCascade(owned, rule.root, family, byTable)) {
				violations.push({
					rule: "owned-table-no-cascade-chain",
					detail: `${owned} has no CASCADE FK chain to its root ${rule.root}`,
				});
			}
		}
	}
	return violations;
}

// ─── Schema facts from the live connection ───────────────────────────────────

/**
 * Read MAIN's tables (the current install's schema — unqualified
 * `sqlite_master` reads main even with a schema ATTACHed). Exported for the
 * merge engine (BR-8), which reads the same facts off its own connection —
 * one schema-facts reader, never a fork.
 */
export function readSchemaFacts(db: Database): MergeSchemaFacts[] {
	const tables = db
		.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
		.all() as { name: string }[];
	return tables.map((t) => {
		const info = db.query(`PRAGMA table_info('${t.name}')`).all() as { name: string; pk: number }[];
		const foreignKeys = db.query(`PRAGMA foreign_key_list('${t.name}')`).all() as {
			from: string;
			table: string;
			to: string | null;
			on_delete: string;
		}[];
		// Whole-table single-column UNIQUE indexes (never partial, never the
		// pk's own index): the entity-key source for a keyless root.
		const indexes = db.query(`PRAGMA index_list('${t.name}')`).all() as {
			name: string;
			unique: number;
			origin: string;
			partial: number;
		}[];
		const uniqueColumns = indexes
			.filter((idx) => idx.unique === 1 && idx.partial === 0 && idx.origin !== "pk")
			.map((idx) => db.query(`PRAGMA index_info('${idx.name}')`).all() as { name: string | null }[])
			.filter((columns) => columns.length === 1 && columns[0] !== null && columns[0]!.name !== null)
			.map((columns) => columns[0]!.name as string)
			.sort();
		return {
			table: t.name,
			columns: info.map((c) => c.name),
			primaryKeys: info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name),
			uniqueColumns,
			foreignKeys: foreignKeys.map((fk) => ({
				column: fk.from,
				targetTable: fk.table,
				to: typeof fk.to === "string" && fk.to !== "" ? fk.to : undefined,
				onDelete: fk.on_delete,
			})),
		};
	});
}

// ─── The comparison ──────────────────────────────────────────────────────────

/** `created_at`/`updated_at` are bookkeeping: a pure touch is not content. */
const BOOKKEEPING_COLUMNS: ReadonlySet<string> = new Set(["created_at", "updated_at"]);

/** `backup_side` — the ATTACH alias the upgraded copy rides under. Shared
 *  with the merge engine (BR-8), which attaches the same copy under the same
 *  alias. */
export const BACKUP_SCHEMA = "backup_side";

/** Reserved alias prefix for a diff row's entity-key columns; no schema
 *  column carries it. */
const ENTITY_KEY_PREFIX = "__merge_key_";

/** Identifier quoting — every name comes from PRAGMA facts, never user input.
 *  Shared with the merge engine (BR-8), which builds statements from the same
 *  PRAGMA facts. */
export function q(identifier: string): string {
	return `"${identifier.replaceAll('"', '""')}"`;
}

/** The columns the comparison sees for one table: all minus bookkeeping minus
 *  (when the backup carries no secrets) the table's secret columns. Exported
 *  for the merge engine (BR-8): a «take from backup» root update writes the
 *  SAME column set — one derivation of what the backup claims. */
export function comparedColumnsFor(facts: MergeSchemaFacts, secretsIncluded: boolean): readonly string[] {
	const secrets = new Set(
		secretsIncluded ? [] : SECRET_COLUMNS.filter((s) => s.table === facts.table).map((s) => s.column),
	);
	return facts.columns.filter((column) => !BOOKKEEPING_COLUMNS.has(column) && !secrets.has(column));
}

/** One FK hop of a cascade attribution chain: child (row's own table) →
 *  parent. Exported for the merge engine, which rebuilds the same joins for
 *  its attribution filters. */
export interface CascadeHop {
	readonly childTable: string;
	readonly childColumn: string;
	readonly parentTable: string;
	readonly parentColumn: string;
}

/**
 * Every SIMPLE cascade chain from `from` to `root` within the family — each
 * attribution path ON DELETE CASCADE would follow. Exported for the merge
 * engine (BR-8): its family-row filters must attribute rows through the SAME
 * chains the analysis flags through, so a merge moves exactly the rows a
 * real cascade delete would take.
 */
export function cascadeChains(
	from: string,
	root: string,
	family: ReadonlySet<string>,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
): CascadeHop[][] {
	const chains: CascadeHop[][] = [];
	const walk = (table: string, path: CascadeHop[], visited: Set<string>): void => {
		for (const fk of byTable.get(table)?.foreignKeys ?? []) {
			if (fk.onDelete !== "CASCADE") continue;
			if (fk.to === undefined || fk.to === "") {
				// PRAGMA leaves `to` empty only for implicit references to the
				// parent's key; resolve nothing by guesswork — the guard keeps
				// the real schema away from this branch.
				throw new Error(`The cascade FK ${table}.${fk.column} → ${fk.targetTable} has no resolved target column.`);
			}
			const hop: CascadeHop = { childTable: table, childColumn: fk.column, parentTable: fk.targetTable, parentColumn: fk.to };
			if (fk.targetTable === root) {
				chains.push([...path, hop]);
				continue;
			}
			if (!family.has(fk.targetTable) || visited.has(fk.targetTable)) continue;
			visited.add(fk.targetTable);
			walk(fk.targetTable, [...path, hop], visited);
			visited.delete(fk.targetTable);
		}
	};
	walk(from, [], new Set<string>([from]));
	return chains;
}

/** A diff row's entity key: the key columns' values as a JSON array (column
 *  order fixed by the statement, so both sides encode identically). */
function keyOf(row: Record<string, unknown>, keyCount: number): string {
	const values: unknown[] = [];
	for (let index = 0; index < keyCount; index += 1) {
		values.push(row[`${ENTITY_KEY_PREFIX}${index}`]);
	}
	return JSON.stringify(values);
}

function entityKeys(db: Database, statement: string, keyCount: number): Set<string> {
	const rows = db.query(statement).all() as Record<string, unknown>[];
	return new Set(rows.map((row) => keyOf(row, keyCount)));
}

function collectEntityKeys(db: Database, statement: string, into: Set<string>, keyCount: number): void {
	const rows = db.query(statement).all() as Record<string, unknown>[];
	for (const row of rows) into.add(keyOf(row, keyCount));
}

/**
 * A diff statement's outer selection: the key columns, aliased for the JS
 * key encoding. Each side projection sits in its own FROM-clause subselect
 * and each direction's DIFFERENCE in another one — compound operands are
 * never parenthesized directly (older SQLite builds reject that), so the
 * UNION joins the two DIFFERENCES, not the projections.
 */
function diffStatement(outerKeys: string, projection: (schema: string) => string): string {
	const difference = (left: string, right: string): string =>
		`SELECT * FROM ( SELECT * FROM (${left}) EXCEPT SELECT * FROM (${right}) )`;
	return [
		`SELECT DISTINCT ${outerKeys} FROM (`,
		`  ${difference(projection(BACKUP_SCHEMA), projection("main"))}`,
		`  UNION`,
		`  ${difference(projection("main"), projection(BACKUP_SCHEMA))}`,
		`)`,
	].join("\n");
}

/** The root table's own diff: compared tuples projected from each side. */
function rootDiffStatement(table: string, compared: readonly string[], keyColumns: readonly string[]): string {
	const projection = (schema: string): string => `SELECT ${compared.map(q).join(", ")} FROM ${q(schema)}.${q(table)}`;
	const outerKeys = keyColumns.map((column, index) => `${q(column)} AS ${q(`${ENTITY_KEY_PREFIX}${index}`)}`).join(", ");
	return diffStatement(outerKeys, projection);
}

/**
 * An owned table's per-side projection through one attribution chain: the
 * table's compared columns plus the root entity's key columns, joined up
 * the chain (the same joins ON DELETE CASCADE would follow). Rows with a
 * NULL owner join to nothing and are unattributable — the cascade parents
 * are NOT NULL, an orphan row has no entity to flag.
 */
function ownedProjection(schema: string, table: string, compared: readonly string[], hops: readonly CascadeHop[], keyColumns: readonly string[]): string {
	const columns = compared.map((column) => `${q("merge_t")}.${q(column)}`).join(", ");
	let from = `FROM ${q(schema)}.${q(table)} AS ${q("merge_t")}`;
	hops.forEach((hop, index) => {
		const alias = `merge_j${index + 1}`;
		const child = index === 0 ? q("merge_t") : q(`merge_j${index}`);
		from += ` JOIN ${q(schema)}.${q(hop.parentTable)} AS ${q(alias)} ON ${child}.${q(hop.childColumn)} = ${q(alias)}.${q(hop.parentColumn)}`;
	});
	const rootAlias = `merge_j${hops.length}`;
	const entity = keyColumns.map((column, index) => `${q(rootAlias)}.${q(column)} AS ${q(`${ENTITY_KEY_PREFIX}${index}`)}`).join(", ");
	return `SELECT ${columns}, ${entity} ${from}`;
}

/** The owned table's diff statement over one chain. */
function ownedDiffStatement(table: string, compared: readonly string[], hops: readonly CascadeHop[], keyColumns: readonly string[]): string {
	const projection = (schema: string): string => ownedProjection(schema, table, compared, hops, keyColumns);
	const outerKeys = keyColumns.map((_, index) => `${q(`${ENTITY_KEY_PREFIX}${index}`)}`).join(", ");
	return diffStatement(outerKeys, projection);
}

/**
 * The entity key columns of one root: the single-column primary key, else the
 * keyless root's whole-table single-column UNIQUE columns. Empty when the
 * schema facts offer neither — the guard (`findMergeAnalysisChainViolations`)
 * keeps drifted schemas away from the empty result. Exported for the merge
 * engine (BR-8), which keys entities by the SAME columns the analysis does.
 */
export function mergeEntityKeyColumns(rootFacts: MergeSchemaFacts): readonly string[] {
	return rootFacts.primaryKeys.length === 1
		? rootFacts.primaryKeys
		: rootFacts.primaryKeys.length === 0 && rootFacts.uniqueColumns.length > 0
			? rootFacts.uniqueColumns
			: [];
}

/** The per-root entity sets behind the analysis counts: every backup entity
 *  key, every current entity key, and every key flagged by a family-table
 *  difference. Exported for the merge engine (BR-8), which classifies each
 *  backup entity from the SAME sets — one derivation of new/identical/
 *  conflict, never a second one. */
export interface RootEntitySets {
	/** Encoded entity keys present in the backup side. */
	readonly backupIds: ReadonlySet<string>;
	/** Encoded entity keys present in the current (main) side. */
	readonly currentIds: ReadonlySet<string>;
	/** Encoded entity keys with at least one differing family row. */
	readonly flaggedIds: ReadonlySet<string>;
	/** The key columns the sets are encoded from (column order fixed). */
	readonly keyColumns: readonly string[];
}

/** Collect the per-root entity sets over one open connection with the
 *  upgraded backup attached as `backup_side`. */
export function collectRootEntitySets(
	db: Database,
	rule: RootEntityRule,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	secretsIncluded: boolean,
	ignore?: { readonly rootColumns: readonly string[]; readonly ownedTable: string },
): RootEntitySets {
	const rootFacts = byTable.get(rule.root);
	if (rootFacts === undefined) {
		return { backupIds: new Set(), currentIds: new Set(), flaggedIds: new Set(), keyColumns: [] };
	}
	const keyColumns = mergeEntityKeyColumns(rootFacts);
	if (keyColumns.length === 0) {
		throw new Error(
			`The merge analysis cannot key ${rule.root}: ${rootFacts.primaryKeys.length} primary-key and ${rootFacts.uniqueColumns.length} single-column UNIQUE columns.`,
		);
	}
	const compared = comparedColumnsFor(rootFacts, secretsIncluded).filter((column) => !ignore?.rootColumns.includes(column));
	// The presence lists read the key columns through the SAME aliases the
	// diff statements project — keyOf encodes by alias, never by schema name.
	const keySelect = keyColumns.map((column, index) => `${q(column)} AS ${q(`${ENTITY_KEY_PREFIX}${index}`)}`).join(", ");
	const backupIds = entityKeys(db, `SELECT ${keySelect} FROM ${q(BACKUP_SCHEMA)}.${q(rule.root)}`, keyColumns.length);
	const currentIds = entityKeys(db, `SELECT ${keySelect} FROM main.${q(rule.root)}`, keyColumns.length);

	// Flagged entities: any family table's differing row, attributed through
	// every surviving cascade chain.
	const flagged = new Set<string>();
	collectEntityKeys(db, rootDiffStatement(rule.root, compared, keyColumns), flagged, keyColumns.length);
	const family = new Set<string>([rule.root, ...rule.owns]);
	for (const owned of rule.owns) {
		if (owned === ignore?.ownedTable) continue;
		const ownedFacts = byTable.get(owned);
		if (ownedFacts === undefined) continue; // a missing table is BR-2's refusal
		const ownedCompared = comparedColumnsFor(ownedFacts, secretsIncluded);
		for (const hops of cascadeChains(owned, rule.root, family, byTable)) {
			collectEntityKeys(db, ownedDiffStatement(owned, ownedCompared, hops, keyColumns), flagged, keyColumns.length);
		}
	}
	return { backupIds, currentIds, flaggedIds: flagged, keyColumns };
}

/** One content root's analysis against the attached sides. */
function analyseRoot(
	db: Database,
	rule: RootEntityRule,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	secretsIncluded: boolean,
	mediaConflicts?: ReadonlySet<string>,
): MergeEntityCounts {
	const zero: MergeEntityCounts = { new: 0, identical: 0, conflict: 0 };
	// Never analysed — the current install wins there: the traces family
	// (behind its checkbox) and the `assets` pseudo-root (no table). Both
	// carry all-zero counts so the analysis covers the ONE entity list.
	if (rule.class !== "content" || rule.root === "assets") return zero;
	const rootFacts = byTable.get(rule.root);
	if (rootFacts === undefined) return zero;
	const { backupIds, currentIds, flaggedIds } = collectRootEntitySets(db, rule, byTable, secretsIncluded);

	const conflict = [...backupIds].filter((key) => currentIds.has(key) && (flaggedIds.has(key) || mediaConflicts?.has(String(decodeKey(key)[0])))).length;
	const both = [...backupIds].filter((key) => currentIds.has(key)).length;
	return {
		new: backupIds.size - both,
		identical: both - conflict,
		conflict,
	};
}

/** The whole analysis over one open connection with the copy attached. */
function compareAgainstCurrent(db: Database, secretsIncluded: boolean, portraitFacts: MergePortraitFacts): MergeAnalysis {
	const facts = readSchemaFacts(db);
	const byTable = new Map(facts.map((f) => [f.table, f]));
	const analysis: Record<string, MergeEntityCounts> = {};
	for (const rule of ROOT_ENTITIES) {
		analysis[rule.root] = analyseRoot(db, rule, byTable, secretsIncluded, portraitFacts.conflicts.get(rule.root));
	}
	return analysis;
}

/**
 * The file-only content's per-root counts from the scanned facts — the same
 * three buckets as the database roots; every supported root carries an entry
 * (zeros when the archive carries none) so the analysis covers the ONE list:
 * the database roots plus the file roots.
 */
function fileContentCounts(fileFacts: MergeFileItemFacts): Record<string, MergeEntityCounts> {
	const counts: Record<string, { new: number; identical: number; conflict: number }> = {};
	for (const root of MERGE_FILE_ROOTS) {
		counts[root.path] = { new: 0, identical: 0, conflict: 0 };
	}
	for (const [root, rootFacts] of Object.entries(fileFacts)) {
		const tally = counts[root];
		if (tally === undefined) continue; // the walk only produces supported roots
		for (const fact of Object.values(rootFacts)) {
			if (fact === "missing-live") tally.new += 1;
			else if (fact === "identical") tally.identical += 1;
			else tally.conflict += 1;
		}
	}
	return counts;
}

// ─── The analyser ────────────────────────────────────────────────────────────

/**
 * Analyse a validated, staged backup for the merge flow: bring its snapshot
 * to the current shape on a temp copy (migrations + the two storage passes
 * against the staged data root), then compare it with the current database
 * read-only. Returns the per-root new/identical/conflict counts; refuses
 * with `db_upgrade_failed` when the copy cannot be upgraded.
 */
export async function analyseStagedBackupForMerge(input: AnalyseStagedBackupForMergeInput): Promise<MergeAnalysisResult> {
	const uploadDir = dirname(input.extractionDir);
	const stagingRoot = dirname(uploadDir);
	const copyPath = join(stagingRoot, `.tmp-merge-analysis-${randomUUID()}.db`);
	let current: Database | null = null;
	try {
		// (1) The temp copy — byte-identical, never the extracted file itself
		// (the validator's rule: opening a WAL-mode DB makes `-wal`/`-shm`
		// sidecars NEXT TO it, and the extracted set must stay exactly the
		// archive's own files). RV-5b: the copy costs the staged DB's own
		// size on this volume — asked before its first byte; not enough room
		// is the named storage refusal, and a copy that fails at the volume
		// (the disk filled mid-copy) leaves as the same named refusal, never
		// a raw error and never db_upgrade_failed.
		await assertStagingRoom({ path: stagingRoot, requiredBytes: (await stat(input.dbFile)).size + STAGING_SPACE_MARGIN_BYTES, statFree: input.statFree });
		try {
			await Bun.write(copyPath, Bun.file(input.dbFile));
		} catch (error) {
			throw storageErrorOrOriginal(error, copyPath);
		}

		// (2) Bring the copy to the current shape: migrations plus the two
		// storage passes with the STAGED data root as their dataDir — the same
		// work a first start does after a replace. The reconcile's completion
		// marker travels in the database, so a post-change backup's passes are
		// no-ops; a pre-change backup's staged text files fill the copy's
		// content columns (the analysis then sees the text the user saw).
		let upgraded: AppDb;
		try {
			upgraded = await createDb(copyPath, undefined, {
				storageReconcile: { dataDir: join(input.extractionDir, input.rootPrefix) },
			});
		} catch (error) {
			throw unprocessable("The backup's database could not be brought to this Vibe Tavern's schema.", {
				reason: "db_upgrade_failed",
				detail: error instanceof Error ? error.message : String(error),
			});
		}
		// The handle MUST close (and leave the registry) before anything else
		// touches the file — on Windows an open handle keeps it locked. The
		// statement cache is cleared first so nothing of this connection
		// outlives the close (each query() caches its statement on it).
		// Before closing, the copy also leaves WAL for the portable
		// rollback-journal mode (the packed snapshot's own rule): a
		// self-contained single file, no `-wal`/`-shm` sidecar any consumer
		// could ever look for.
		upgraded.$client.clearQueryCache();
		upgraded.$client.exec("PRAGMA journal_mode = DELETE");
		upgraded.$client.close();
		openedDatabases.delete(upgraded.$client);

		// (3) The current database read-only; the upgraded copy attached as the
		// backup side. The comparison reads only — neither side is written.
		// (RV-9) After it, the file-only content — themes and skills — is
		// classified from the staged tree against the current data dir and
		// merges its counts under the file roots' keys.
		current = new Database(input.currentDbPath, { readonly: true });
		current.exec(`ATTACH DATABASE '${copyPath.replaceAll("'", "''")}' AS ${BACKUP_SCHEMA}`);
		const portraitFacts = await scanMergePortraitFacts(current, join(input.extractionDir, input.rootPrefix), input.currentDataDir, input.archiveKind);
		const analysis = compareAgainstCurrent(current, input.secretsIncluded, portraitFacts);
		const fileScan = await scanMergeFileContent(join(input.extractionDir, input.rootPrefix), input.currentDataDir);
		return { analysis: { ...analysis, ...fileContentCounts(fileScan.facts) }, copyPath: input.keepCopy === true ? copyPath : null };
	} finally {
		if (current !== null) {
			try {
				current.clearQueryCache();
			} catch (error) {
				// A failed comparison may have broken the connection already;
				// the close below releases the handles either way.
				console.warn(`[backup] merge analysis: clearing the query cache failed (${error instanceof Error ? error.message : String(error)})`);
			}
			try {
				current.exec(`DETACH DATABASE ${BACKUP_SCHEMA}`);
			} catch (error) {
				// A failed comparison may leave the schema list inconsistent so
				// even the DETACH refuses; the close below releases every handle
				// either way — the warn keeps the anomaly visible, never masks it.
				console.warn(`[backup] merge analysis: detaching the temp copy failed (${error instanceof Error ? error.message : String(error)})`);
			}
			current.close();
		}
		// The temp copy and any sidecars SQLite materialized next to it —
		// never a member of the extracted set. FIX-V1: every handle of the
		// copy is already closed above (the upgraded copy in step 2, the
		// read-only comparison connection here), the SIDECARS are attempted
		// before the copy itself, and the removal retries through
		// {@link TEMP_COPY_REMOVAL_DELAYS_MS} — a backoff over tens of
		// seconds (the live install's first validation outlasted the old 3.5 s
		// window and left a ~700 MB copy for the sweep). Only the locked
		// attempts pay the wait — a clean close removes on the first try. A
		// failure that survives the whole budget is a warning, never a failed
		// analysis: the copy is `.tmp-`-named inside BR-4's staging tree,
		// whose start-up sweep removes leftovers.
		const removalPaths =
			input.keepCopy === true
				? [`${copyPath}-wal`, `${copyPath}-shm`]
				: [`${copyPath}-wal`, `${copyPath}-shm`, copyPath];
		await removeTempCopyPaths(removalPaths, { rm: input.rm, delay: input.delay });
	}
}
