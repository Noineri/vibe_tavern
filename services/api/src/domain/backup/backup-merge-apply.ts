/**
 * The merge engine (DATA_BACKUP_RESTORE_PLAN BR-8, wave 5 items 3–4).
 *
 * Applies ONE conflict choice to every conflict while merging a validated,
 * schema-upgraded backup snapshot into a COPY of the current database — the
 * live database is only ever read, through `vacuumIntoWithRetry` (the shared
 * consistent-copy core, the same one the backup create side uses). The copy
 * is what the next start swaps in; this module never touches a live file.
 *
 * The rules, per the plan's merge text:
 * - conflicts are per ROOT ENTITY, never half an entity: an entity is its
 *   root row plus every family row its rule owns (attributed through the
 *   SAME cascade chains the BR-7 analysis flags through), and the one choice
 *   applies to all of them;
 * - «take from backup» overwrites the entity's rows by id — the entity's
 *   current family rows are deleted by a SCOPED delete (the entity's own
 *   rows only) and the backup's rows inserted; the ROOT row is UPDATEd,
 *   never DELETEd. A root-row delete would fire its ON DELETE CASCADE into
 *   OTHER families (deleting a character would cascade away the user's
 *   current chats with it) — that is exactly what this module never does.
 *   What a scoped delete still takes with it are the rows whose own FK
 *   actions point into the entity's family (traces of replaced messages, a
 *   copilot thread bound to a replaced branch) — the FK-true content of the
 *   entity being replaced, preserved by the restore point;
 * - «keep both» gives the backup entity a fresh id and inserts its family
 *   under it, re-id'ing colliding family-row ids too, and rewrites every
 *   ARRIVING row's references through the inventory's reference sites —
 *   foreign keys, FK-less soft pointers, polymorphic junctions, and the
 *   legacy flat-asset pointers (relocated per the probed file facts) — plus
 *   every declared JSON reference site (BR-8b, backup-json-columns.ts): the
 *   engine's post-insert pass rewrites an inserted row's JSON columns
 *   through the declared shapes with the SAME seeded id map, carries an
 *   unparseable document exactly as it came (counted in
 *   `skippedJsonDocuments`), and never touches rows of the CURRENT install
 *   (only the rows this merge inserted are addressed, by the identity
 *   RETURNING captured at insert time);
 *   rows in the CURRENT install are never rewritten (the current entity the
 *   user kept keeps every reference pointing at it);
 * - entities only in the backup are inserted under every policy; identical
 *   entities write nothing; the current install's singleton and install-
 *   local tables are never touched (the merged copy starts as a copy of the
 *   current database, so they survive by construction); the traces family
 *   follows its checkbox — a backup taken without traces carries no trace
 *   rows, so nothing arrives (a backup with traces merges per the policy).
 *
 * The write phase runs in ONE transaction with `PRAGMA defer_foreign_keys`:
 * arriving rows may reference entities inserted later in the same pass, and
 * a missed rewrite surfaces as a COMMIT failure — the merge refuses with
 * `merge_apply_failed` and its copy is removed, never half-installed.
 *
 * Identities and skips: a re-id is generated for the kept-both root entity
 * and for every arriving family row whose id collides with a current row of
 * the same table (both installs may share history). Two named exceptions
 * skip the arriving copy instead: content-addressed rows
 * (`prompt_trace_chunks` — the id IS the content hash, so a collision is the
 * identical chunk, and the arriving references simply keep pointing at the
 * current one), and entities whose key cannot be rewritten (a keyless root
 * whose key columns reference nothing that was re-id'd — e.g. a
 * `builtin_experience_dismissals` tombstone that already exists: keep-both
 * degrades to keep-current for that one entity). Unique NON-entity columns
 * (`scripts.creation_intent_id`, `experience_visuals.stable_key` —
 * idempotency/provenance keys per the inventory's own reasons) are nulled on
 * a colliding arriving value instead of blocking the insert.
 *
 * No silent skip: every skip is counted and reported. An arriving entity
 * whose family FOREIGN KEY points at a row that will not exist in the merged
 * database skips WHOLE (root row and family together — a review round bound
 * to a skipped thread skips with it): the row describes something the merged
 * install does not have (under keep-current a conflicting chat does not
 * arrive, so a copilot thread bound to a branch only the backup's version
 * has would otherwise refuse the WHOLE merge at COMMIT), and losing it
 * without a trace is not acceptable. Arrivals that depend only on EACH OTHER
 * — a dependency cycle (two new chats whose experience configs name each
 * other as the RP-context source) — are not stuck undecided: they import
 * together (RV-7), and a genuine missing dependency still skips THROUGH a
 * cycle, counted. Every arrival carries a final verdict — written or
 * counted, never lost between the two. Both skip kinds — these entity skips
 * and the insert's own per-row identity skips — ride the result per table
 * (`skippedEntities`, `skippedRows`) for the stager's log line.
 *
 * Dependent rows (RV-8, wave 9 item 8): classification precedes the
 * replacement, and an identical entity never arrives — so replacing a chat
 * cascade-deletes its identical traces, its chat-owned threads and the
 * review rounds bound to them, and under «keep both» those rows would stay
 * attached only to the original. Before identical rows are excluded, an
 * identical entity that hangs (through a family FOREIGN KEY) on a parent
 * arriving by replacement or by fresh identity is PROMOTED to arrive for the
 * apply only, transitively, and takes the normal path (same ids after a
 * replacement, fresh ids with mapped references under «keep both», the
 * existing skip verdicts when a reference cannot be resolved) — the passes
 * live in merge-apply-dependents.ts. With traces omitted, the replaced
 * chats' CURRENT traces whose owner rows survive are written back, and every
 * removed dependent row that neither arrived again nor was written back is
 * counted per table — a merge is a repair attempt: unresolved dependents are
 * counted, never a reason to refuse (the owner's rule of 2026-12-12). The
 * three counts ride the result (`promotedDependents`, `restoredTraceRows`,
 * `lostDependentRows`).
 *
 * Media plan: the engine knows which entities carry on-disk media
 * (`characters/` folders keyed by identity file, `personas/` folders keyed
 * by id) and returns a plan of arriving entities + relocated/copied flat
 * legacy assets for the STAGER (`merge-restore-staging.ts`), which owns the
 * filesystem: staged folder moves, the identity file rewritten to the NEW id
 * for a re-id'd character, collision-resolved directory names. Every other
 * data folder holds retired text since the storage change (SU-8 moved it
 * into the staged tree's own pre-unification folder during validation), so
 * the plan is media only by construction.
 *
 * File-only content (RV-9, wave 9 item 9): the plan also carries the user
 * themes and the file-backed skills the probed facts classify (`fileItems` —
 * merge-file-plan.ts holds the vocabulary and the per-policy planner). A
 * keep-both re-id of a skill seeds the id map, so every ARRIVING row's skill
 * reference (the declared file-reference sites) follows the fresh id, and a
 * reference that names a file neither side carries is counted and named
 * (`missingFileItems`) — never a refusal (the owner's rule of 2026-12-12).
 * The current install's rows are never rewritten. The file operations that
 * place the chosen files are RV-10's.
 */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { renameWithRetry } from "@vibe-tavern/db";
import { unprocessable } from "../../shared/errors.js";
import { vacuumIntoWithRetry } from "../update/update-db-snapshot.js";
import { NON_ENTITY_ID_COLUMNS, ROOT_ENTITIES, type RootEntityRule } from "./backup-inventory.js";
import type { JsonReferenceSite } from "./backup-json-columns.js";
import {
	BACKUP_SCHEMA,
	collectRootEntitySets,
	q,
	readSchemaFacts,
	type MergeSchemaFacts,
} from "./backup-merge-analysis.js";
import {
	arrivalsFor,
	buildSiteIndex,
	collectArrivingFileReferences,
	decodeKey,
	deleteFamilyRows,
	FAMILY_MEDIA_ROOTS,
	ID_MAP_TABLE,
	identityColumns,
	isProvenanceColumn,
	keyPredicate,
	ownedAttribution,
	readDisplayName,
	rewriteForColumn,
	updateRootRow,
	type ArrivingEntity,
	type DeclaredSite,
	type MergeKeyValue,
	type RootWork,
} from "./merge-apply-statements.js";
import {
	missingFileItemsFromReferences,
	planMergeFileItems,
	type MergeConflictPolicy,
	type MergeFileItemFacts,
	type MergeFileCurrentIds,
	type MergeFilePlanEntry,
} from "./merge-file-plan.js";
import { resolveArrivalDecisions } from "./merge-apply-skip-pass.js";
import { collectArrivingOwnersIndex, countLostDependentRows, planDependentRows, restoreReplacedTraces, type ClassifiedRootWork } from "./merge-apply-dependents.js";
import { buildJsonSiteIndex, rewriteInsertedJsonColumns, rewriteJsonForRootRow, type JsonIdLookup } from "./merge-json-rewrite.js";

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * The ONE conflict choice the user made for all conflicts (the plan's
 * "ask on restore" rule — one choice, per root entity). Declared in
 * merge-file-plan.ts since RV-9 (the extracted file planner needs it without
 * importing the engine); re-exported here so every importer keeps its path.
 */
export { MERGE_CONFLICT_POLICIES } from "./merge-file-plan.js";
export type { MergeConflictPolicy } from "./merge-file-plan.js";

/** The probed file fact for one legacy flat-asset id (`data/assets/{id}.{ext}`),
 *  supplied by the stager which owns the filesystem. */
export type AssetFileFact = "missing-live" | "identical" | "differs";

export interface ApplyMergePoliciesInput {
	/** The live SQLite database file path — only ever read (VACUUM INTO). */
	readonly currentDbPath: string;
	/** The schema-upgraded backup snapshot copy, ATTACHed as the backup side. */
	readonly backupDbCopyPath: string;
	/** The merged copy to create (must not exist — VACUUM INTO refuses). */
	readonly destinationPath: string;
	readonly conflictPolicy: MergeConflictPolicy;
	/** Whether the backup claims to carry the secret columns; when false a
	 *  «take from backup» root update preserves the CURRENT secret values
	 *  (a keys-off backup does not claim to carry the key). */
	readonly secretsIncluded: boolean;
	/** Whether the backup claims to carry the trace family (the manifest's
	 *  flag; a legacy zip reports the may-contain direction, true). False →
	 *  the traces-omitted keep runs: the replaced chats' current traces whose
	 *  owner rows survive the replacement are written back (RV-8). */
	readonly tracesIncluded: boolean;
	/** Per flat-asset id, how the two sides' files compare. */
	readonly assetFileFacts: Readonly<Record<string, AssetFileFact>>;
	/** RV-9: per file root, per backup-carried item id, how the two sides'
	 *  files compare (merge-file-inventory.ts's probe of the staged tree vs
	 *  the live data dir — the engine stays filesystem-free, the stager
	 *  probes, exactly like the flat-asset facts). */
	readonly fileItemFacts: MergeFileItemFacts;
	/** RV-9: per file root, the CURRENT install's item ids — the collision
	 *  set a keep-both fresh id resolves against and the resolvability side
	 *  of the missing-reference count. */
	readonly fileItemCurrentIds: MergeFileCurrentIds;
}

/** One arriving media-bearing entity the stager must move a folder for. */
export interface MergeMediaEntityEntry {
	readonly kind: "character" | "persona";
	/** The entity's id in the BACKUP (the staged folder's identity). */
	readonly backupId: string;
	/** The id the entity carries after the merge (fresh when re-id'd). */
	readonly appliedId: string;
	readonly action: "insert" | "overwrite" | "reid";
	/** The arriving display name, for the stager's directory-name derivation. */
	readonly displayName: string;
}

/** One flat legacy asset the stager must place (`assets/{id}.{ext}`). */
export interface MergeMediaAssetEntry {
	readonly fromAssetId: string;
	/** Equal to `fromAssetId` for a plain copy; fresh when relocated. */
	readonly toAssetId: string;
}

export interface MergeMediaPlan {
	readonly entities: readonly MergeMediaEntityEntry[];
	readonly assets: readonly MergeMediaAssetEntry[];
	/** RV-9: the arriving file-only content — user themes and file-backed
	 *  skills — under the ONE conflict choice (merge-file-plan.ts's planner;
	 *  the file operations that place them are RV-10's). */
	readonly fileItems: readonly MergeFilePlanEntry[];
}

export interface MergeApplyResult {
	readonly mediaPlan: MergeMediaPlan;
	readonly destinationPath: string;
	/** How many entities each policy branch applied (diagnostics for the log). */
	readonly applied: {
		readonly inserted: number;
		readonly overwritten: number;
		readonly keptBoth: number;
	};
	/** Arriving entities skipped WHOLE (family included) because a family FK
	 *  of theirs points into the family of an entity that does not arrive —
	 *  counted per ROOT table (diagnostics for the log; see the module doc). */
	readonly skippedEntities: Readonly<Record<string, number>>;
	/** Arriving family rows skipped because their rewritten identity still
	 *  collides with a current row (unresolvable keys, content-addressed
	 *  chunks) — counted per table (diagnostics for the log). */
	readonly skippedRows: Readonly<Record<string, number>>;
	/** Arriving JSON documents that could not be parsed and were carried
	 *  exactly as they came (BR-8b's no-silent-skip rule) — counted per
	 *  `<table>.<column>`. */
	readonly skippedJsonDocuments: Readonly<Record<string, number>>;
	/** Identical dependent entities promoted to arrive because they hang on a
	 *  parent arriving by replacement or fresh identity, and that actually
	 *  arrived (skip-decided ones count under `skippedEntities`) — per ROOT
	 *  table (RV-8; see the module doc). */
	readonly promotedDependents: Readonly<Record<string, number>>;
	/** Current-install trace rows written back after a traces-omitted
	 *  replacement — the resolvable local associations preserved (RV-8) —
	 *  per table. */
	readonly restoredTraceRows: Readonly<Record<string, number>>;
	/** Rows of OTHER entities that a «take from backup» replacement removed
	 *  and that neither arrived again nor were written back — per table, the
	 *  replacement's named cost (RV-8's no-silent-loss rule). */
	readonly lostDependentRows: Readonly<Record<string, number>>;
	/** File-only content references inside ARRIVING rows that name a file
	 *  neither side carries — counted and named (RV-9), never a refusal
	 *  (the owner's rule of 2026-12-12). Deduped per root+id, sorted. */
	readonly missingFileItems: readonly { readonly root: string; readonly id: string }[];
}

// ─── Constants ───────────────────────────────────────────────────────────────

// FAMILY_MEDIA_ROOTS and MEDIA_DISPLAY_NAME_COLUMN (the media-bearing roots
// and the display-name read the media plan is built from) moved VERBATIM to
// merge-apply-statements.ts with the RV-9 file-reference work — the row-read
// helpers sit beside the attribution vocabulary they are built on, and the
// extraction keeps this file under its arch-gate cap.

/** Family tables whose id IS the content (see the module doc). */
const CONTENT_ADDRESSED_TABLES: ReadonlySet<string> = new Set(["prompt_trace_chunks"]);

// Which entities each policy arrives with, and the phase vocabulary the
// write phases walk (RootWork / ArrivingEntity) — moved VERBATIM to
// merge-apply-statements.ts with the RV-9 file-reference work (the same
// extraction remedy as every phase helper before).

// The statement builders this module's phases are written with — the key
// predicates, the family-row attribution, the per-column reference
// rewrites, and the «take from backup» write statements (the scoped family
// delete and the root update) — live in merge-apply-statements.ts
// (extracted when the skip pass pushed this file over the arch-gate cap;
// the write statements moved with the BR-8b JSON pass). The JSON rewrite
// lives in merge-json-rewrite.ts (the same remedy, BR-8b), and the skip
// decisions themselves — the fixpoint and the per-arrival verdict — live in
// merge-apply-skip-pass.ts (the same remedy again, RV-7's cycle fix).


// ─── The engine ──────────────────────────────────────────────────────────────

/**
 * Merge the upgraded backup copy into a fresh copy of the current database
 * under the ONE conflict policy, and return the media plan the stager turns
 * into folder/file operations. Refuses with `merge_apply_failed` when any
 * write fails (a commit-time FK violation included) — the destination is
 * removed, nothing half-merged survives.
 */
export async function applyMergePolicies(input: ApplyMergePoliciesInput): Promise<MergeApplyResult> {
	// The consistent copy: a single self-contained file of the live database.
	await vacuumIntoWithRetry(input.currentDbPath, input.destinationPath);
	const db = new Database(input.destinationPath);
	let succeeded = false;
	try {
		db.exec("PRAGMA foreign_keys = ON");
		db.exec(`ATTACH DATABASE '${input.backupDbCopyPath.replaceAll("'", "''")}' AS ${BACKUP_SCHEMA}`);
		const facts = readSchemaFacts(db);
		const byTable = new Map(facts.map((f) => [f.table, f]));
		const assetsRule = ROOT_ENTITIES.find((r) => r.root === "assets");
		const sitesByTable = buildSiteIndex();
		const jsonSitesByTable = buildJsonSiteIndex();

		// ── Phase A (read-only): classify every root's backup entities. The
		// traces family participates through the same sets — a backup taken
		// without traces carries no trace rows, so nothing arrives. ALL THREE
		// classifications are kept here: the dependent plan (A2) must see the
		// identical entities before they are excluded, because some of them
		// have to arrive after all.
		const classifiedRoots: ClassifiedRootWork[] = [];
		for (const rule of ROOT_ENTITIES) {
			if (rule.class !== "content" && rule.class !== "traces") continue;
			if (rule.root === "assets") continue;
			const rootFacts = byTable.get(rule.root);
			if (rootFacts === undefined) continue;
			const sets = collectRootEntitySets(db, rule, byTable, input.secretsIncluded);
			const classified = [];
			for (const encodedKey of sets.backupIds) {
				const inCurrent = sets.currentIds.has(encodedKey);
				const classification = !inCurrent ? ("new" as const) : sets.flaggedIds.has(encodedKey) ? ("conflict" as const) : ("identical" as const);
				classified.push({ classification, encodedKey });
			}
			classifiedRoots.push({ rule, keyColumns: [...sets.keyColumns], classified });
		}

		// ── Phase A2 (read-only, RV-8): the dependent plan — BEFORE identical
		// rows are excluded. An identical entity hanging (through a family
		// FOREIGN KEY) on a parent arriving by replacement («take from
		// backup») or fresh identity («keep both») is promoted to arrive FOR
		// THE APPLY ONLY, transitively; for «take from backup» the same
		// simulation captures the rows the replacement will cascade-remove
		// (the traces-omitted write-back's capture and the lost count).
		const dependentPlan = planDependentRows({ db, byTable, policy: input.conflictPolicy, classifiedRoots });
		const roots: RootWork[] = classifiedRoots.map((work) => {
			const wanted = new Set<string>(arrivalsFor(input.conflictPolicy));
			const arrivals: { readonly classification: "new" | "conflict" | "promoted"; readonly encodedKey: string }[] = [];
			for (const item of work.classified) {
				if (item.classification !== "identical" && wanted.has(item.classification)) {
					arrivals.push({ classification: item.classification, encodedKey: item.encodedKey });
				}
			}
			for (const encodedKey of dependentPlan.promotedByRoot.get(work.rule.root) ?? []) {
				arrivals.push({ classification: "promoted", encodedKey });
			}
			return { rule: work.rule, keyColumns: work.keyColumns, arrivals };
		});

		// ── Phase B (writes): one transaction, deferred FKs — arriving rows
		// may reference entities inserted later in the pass, and any missed
		// rewrite surfaces as a commit failure instead of a silent dangling id.
		db.exec("BEGIN");
		try {
			db.exec("PRAGMA defer_foreign_keys = ON");
			db.exec(
				`CREATE TEMP TABLE ${q(ID_MAP_TABLE)} (target_table TEXT NOT NULL, old_id TEXT NOT NULL, new_id TEXT NOT NULL, PRIMARY KEY (target_table, old_id))`,
			);
			const seededMap = new Map<string, Map<string, string>>();
			// Every seed lands in BOTH places: the JS map (the media plan reads
			// the re-id decisions) and the temp table (the statement rewrite
			// expressions read it at INSERT time).
			const seedMap = (targetTable: string, oldId: string, newId: string): void => {
				let perTable = seededMap.get(targetTable);
				if (perTable === undefined) {
					perTable = new Map();
					seededMap.set(targetTable, perTable);
				}
				if (!perTable.has(oldId)) {
					db.query(`INSERT INTO ${q(ID_MAP_TABLE)} (target_table, old_id, new_id) VALUES (?, ?, ?)`).run(targetTable, oldId, newId);
				}
				perTable.set(oldId, newId);
			};
			const applied = { inserted: 0, overwritten: 0, keptBoth: 0 };
			const mediaEntities: MergeMediaEntityEntry[] = [];
			const mediaAssets: MergeMediaAssetEntry[] = [];
			// The JSON rewrite's id map read (BR-8b): the map is fully seeded in
			// B2/B3 before the first insert, so every arriving row's JSON sees
			// the complete mapping — the COALESCE rule of the scalar rewrites.
			const jsonLookup: JsonIdLookup = (root, id) => seededMap.get(root)?.get(id) ?? id;
			const jsonSkips: Record<string, number> = {};
			// The flat arriving-entity list, in the roots' own order — every
			// write phase below walks THIS list, and the skip pass (B2c)
			// addresses each entity by its index in it.
			const entities: ArrivingEntity[] = roots.flatMap((work) => work.arrivals.map((arrival) => ({ work, arrival })));

			// ── B1. «take from backup»: scoped family deletions + the root row's
			// update. Children before parents (deepest chains first), so the
			// cascade never does the work twice. The root row is UPDATEd, never
			// DELETEd — see the module doc.
			if (input.conflictPolicy === "take-backup") {
				for (const entity of entities) {
					if (entity.arrival.classification !== "conflict") continue;
					const keyValues = decodeKey(entity.arrival.encodedKey);
					deleteFamilyRows(db, entity.work.rule, byTable, entity.work.keyColumns, keyValues);
					updateRootRow(db, entity.work, byTable, keyValues, input.secretsIncluded);
					applied.overwritten += 1;
				}
			}

			// ── B2. Collision maps (post-deletion state): every arriving family
			// row whose id collides with a current row of the same table gets a
			// fresh id. Content-addressed tables are skipped (see module doc).
			// The ROOT table joins the walk only where its id may actually be
			// re-id'd: a kept-both conflict (always), a new entity (cannot
			// collide — nothing to seed), a promoted identical dependent (RV-8 —
			// its cascade-deleted rows are absent from main, so nothing seeds
			// unless a row SURVIVED the replacement, in which case the fresh id
			// is the copy's); a «take from backup» conflict NEVER (its root id
			// is updated in place, and a seeded map would insert a duplicate
			// copy next to the updated row).
			for (const entity of entities) {
				const work = entity.work;
				const arrival = entity.arrival;
				const keyValues = decodeKey(arrival.encodedKey);
				const rootSeedsArrival = !(input.conflictPolicy === "take-backup" && arrival.classification === "conflict");
				const idKeyedRoot = byTable.get(work.rule.root)?.primaryKeys.length === 1;
				for (const table of [work.rule.root, ...work.rule.owns]) {
					if (CONTENT_ADDRESSED_TABLES.has(table)) continue;
					if (table === work.rule.root && !(rootSeedsArrival && idKeyedRoot)) continue;
					const tableFacts = byTable.get(table);
					if (tableFacts === undefined) continue;
					const identity = identityColumns(tableFacts, work.rule, work.keyColumns);
					if (identity.length !== 1) continue; // junction pks are structurally collision-free (owner part is fresh)
					// A catalog id is the row's identity by definition (the
					// inventory's non-entity list): it is never re-id'd — its
					// collision skips at insert time (keep-current degradation).
					if (NON_ENTITY_ID_COLUMNS.some((entry) => entry.table === table && entry.column === identity[0])) continue;
					const filter = table === work.rule.root
						? { sql: keyPredicate(work.keyColumns, table), params: [...keyValues] }
						: ownedAttribution(BACKUP_SCHEMA, table, work.rule, byTable, work.keyColumns, keyValues, table);
					// The COLLIDING arriving rows only: the id exists in main —
					// those are the ones a fresh id must replace.
					const rows = db
						.query(
							`SELECT ${identity.map((c) => `${q(table)}.${q(c)}`).join(", ")} FROM ${q(BACKUP_SCHEMA)}.${q(table)} WHERE ${filter.sql} AND EXISTS (SELECT 1 FROM main.${q(table)} AS meX WHERE meX.${q(identity[0])} = ${q(table)}.${q(identity[0])})`,
						)
						.all(...filter.params) as Record<string, unknown>[];
					for (const row of rows) {
						seedMap(table, String(row[identity[0]]), randomUUID());
					}
				}
				// A kept-both conflict's ROOT id is ALWAYS re-id'd — that is the
				// policy's whole point (the current row keeps the old id) — even
				// when the collision walk above found no family collision. The ONE
				// exception mirrors the walk's own rule: a catalog id is the
				// entity's identity by definition (the inventory's non-entity
				// list) and is never re-id'd — a re-id'd tombstone would point at
				// a built-in no code defines — so its collision degrades to
				// keep-current at insert time, like the keyless roots' does.
				const rootIdentity = idKeyedRoot ? identityColumns(byTable.get(work.rule.root)!, work.rule, work.keyColumns)[0] : undefined;
				if (
					input.conflictPolicy === "keep-both" && arrival.classification === "conflict" && idKeyedRoot
					&& !NON_ENTITY_ID_COLUMNS.some((entry) => entry.table === work.rule.root && entry.column === rootIdentity)
				) {
					const oldId = String(keyValues[0]);
					if (!seededMap.get(work.rule.root)?.has(oldId)) {
						seedMap(work.rule.root, oldId, randomUUID());
					}
				}
			}

			// ── B2b. The arriving-row owners index: for every arriving entity,
			// the raw backup identity ids of its family rows. A skip candidate's
			// FK value resolves through THIS index to the entity its target row
			// belongs to — the entity whose own decision then decides the value.
			// (Built by the ONE collector the dependent plan's promotion also
			// uses — merge-apply-dependents.ts; raw ids on purpose: the id map
			// only renames ARRIVING rows, so a mapped id is always an arriving
			// row's id and the raw value finds the same owner either way — while
			// a main-side row keeps its id untouched (only current content is
			// never rewritten).)
			const owners = collectArrivingOwnersIndex(
				db,
				entities.map((entity) => ({ rule: entity.work.rule, keyColumns: entity.work.keyColumns, encodedKey: entity.arrival.encodedKey })),
				byTable,
			);

			// ── B2c. The skip decisions: an arriving entity whose family FOREIGN
			// KEY points at a row that will not exist in the merged database
			// skips WHOLE (root row and family together) — the row describes
			// something the merged install does not have, and letting it arrive
			// would refuse the whole merge at COMMIT (`merge_apply_failed`).
			// The pass (merge-apply-skip-pass.ts) cascades skips forward and —
			// RV-7 — resolves mutually dependent arrivals together instead of
			// leaving them pending: every arrival below carries a final verdict
			// (written or counted), and every skip is counted per root table.
			// «Take from backup» conflicts never skip: their family was deleted
			// and their root updated in B1 before this pass, and every FK value
			// of a backup row resolves to a backup row (the backup is
			// FK-consistent) whose entity arrives under this policy or sits
			// identical in main — so a half-applied overwrite is impossible by
			// construction, not by hope. They are pre-decided «insert» here.
			const initialDecisions = new Map<number, "insert" | "skip" | "pending">();
			entities.forEach((entity, index) => {
				initialDecisions.set(index, input.conflictPolicy === "take-backup" && entity.arrival.classification === "conflict" ? "insert" : "pending");
			});
			const { decisions, skippedEntities } = resolveArrivalDecisions({ db, entities, byTable, owners, initialDecisions });

			// ── B3. Flat-asset pointers: the probed file facts decide relocate
			// (fresh id, pointer rewritten through the map) or copy (same id).
			// Skipped entities contribute nothing — their media must not move.
			for (const [index, entity] of entities.entries()) {
				if (decisions.get(index) !== "insert") continue;
				const work = entity.work;
				const pointerSites = (assetsRule?.sites ?? []).filter((s) => s.table === work.rule.root && s.kind === "pointer");
				if (pointerSites.length === 0) continue;
				const keyValues = decodeKey(entity.arrival.encodedKey);
				const columns = pointerSites.map((s) => s.column);
				const row = db
					.query(`SELECT ${columns.map((c) => `${q(work.rule.root)}.${q(c)}`).join(", ")} FROM ${q(BACKUP_SCHEMA)}.${q(work.rule.root)} WHERE ${keyPredicate(work.keyColumns, work.rule.root)}`)
					.get(...keyValues) as Record<string, unknown> | null;
				if (row === null) continue;
				for (const column of columns) {
					const value = row[column];
					if (typeof value !== "string" || value.length === 0) continue;
					const fact = input.assetFileFacts[value];
					if (fact === "differs") {
						const newId = randomUUID();
						seedMap("assets", value, newId);
						mediaAssets.push({ fromAssetId: value, toAssetId: newId });
					} else if (fact === "missing-live") {
						mediaAssets.push({ fromAssetId: value, toAssetId: value });
					}
				}
			}

			// ── B3b (RV-9): the file-only content — user themes and the
			// file-backed skill libraries. The probed facts classify each item;
			// the ONE choice decides every conflict exactly as it decides a
			// database entity's (merge-file-plan.ts's planner: keep-current plans
			// nothing, take-backup overwrites the current name, keep-both re-ids
			// under a fresh, collision-free id). A re-id seeds the id map BEFORE
			// the inserts, so every arriving row's skill reference (the declared
			// file-reference sites) follows the fresh id; current rows are never
			// rewritten — the map only carries arriving content.
			const filePlan = planMergeFileItems(input.conflictPolicy, input.fileItemFacts, input.fileItemCurrentIds);
			for (const seed of filePlan.reidSeeds) {
				seedMap(seed.root, seed.backupId, seed.appliedId);
			}

			// ── B4. The inserts: one statement per arriving entity per family
			// table, every reference column rewritten through the id map, and a
			// post-rewrite NOT EXISTS so a row whose identity cannot be made
			// unique skips instead of failing the merge (see module doc). The
			// skip-decided entities (B2c) never reach this loop; the per-row
			// skips of the ones that do are counted per table — no silent skip.
			const skippedRows: Record<string, number> = {};
			const promotedDependents: Record<string, number> = {};
			for (const [index, entity] of entities.entries()) {
				if (decisions.get(index) !== "insert") continue;
				const work = entity.work;
				const arrival = entity.arrival;
				const keyValues = decodeKey(arrival.encodedKey);
				for (const [table, count] of insertEntityFamily(db, work, byTable, sitesByTable, jsonSitesByTable, jsonLookup, jsonSkips, keyValues)) {
					skippedRows[table] = (skippedRows[table] ?? 0) + count;
				}
				// A «take from backup» conflict's ROOT row was UPDATEd in place
				// (B1) — it never passes the insert above, so its JSON fix-up
				// runs through its unchanged key (see rewriteJsonForRootRow).
				if (input.conflictPolicy === "take-backup" && arrival.classification === "conflict") {
					const rootSkips = rewriteJsonForRootRow(db, byTable.get(work.rule.root), work.keyColumns, keyValues, jsonSitesByTable.get(work.rule.root) ?? [], jsonLookup);
					for (const [key, count] of Object.entries(rootSkips.skipped)) {
						jsonSkips[key] = (jsonSkips[key] ?? 0) + count;
					}
				}
				if (arrival.classification === "promoted") promotedDependents[work.rule.root] = (promotedDependents[work.rule.root] ?? 0) + 1;
				else if (arrival.classification === "new") applied.inserted += 1;
				else if (input.conflictPolicy === "keep-both") applied.keptBoth += 1;
				// (a take-backup conflict was counted at its update, above)

					const mediaKind = FAMILY_MEDIA_ROOTS[work.rule.root];
					if (mediaKind !== undefined) {
						const backupId = String(keyValues[0]);
						const reidTo = seededMap.get(work.rule.root)?.get(backupId);
						mediaEntities.push({
							kind: mediaKind,
							backupId,
							appliedId: reidTo ?? backupId,
							// A promoted identical media entity is not an overwrite (its
							// parent is) — it arrives as its own insert/re-id copy.
							action: reidTo !== undefined ? "reid" : arrival.classification === "conflict" ? "overwrite" : "insert",
							displayName: readDisplayName(byTable.get(work.rule.root), db, work, keyValues),
						});
					}
				}

				// ── B4b (RV-9): the arriving rows' file references. A value at a
				// declared file-reference site that names a file neither side
				// carries is counted and named — never a refusal, never a silent
				// loss (the owner's rule); a reference either side can satisfy
				// resolves (a kept-both re-id already rewrote it above). Rows that
				// do not arrive contribute nothing; the current install's rows are
				// never read for this (their references were resolvable or not
				// before the merge — not its doing). Unparseable JSON documents
				// yield no ids here; the JSON fix-up pass counts them.
				const referencedByRoot: Record<string, Set<string>> = {};
				for (const [index, entity] of entities.entries()) {
					if (decisions.get(index) !== "insert") continue;
					for (const [root, ids] of Object.entries(
						collectArrivingFileReferences(db, entity.work.rule, byTable, entity.work.keyColumns, decodeKey(entity.arrival.encodedKey)),
					)) {
						let set = referencedByRoot[root];
						if (set === undefined) {
							set = new Set<string>();
							referencedByRoot[root] = set;
						}
						for (const id of ids) set.add(id);
					}
				}
				const missingFileItems = missingFileItemsFromReferences(referencedByRoot, input.fileItemFacts, input.fileItemCurrentIds);

			// ── B5 (RV-8, still inside the transaction): the dependent rows'
			// write-side companions. With traces omitted the replaced chats'
			// current traces whose owner rows exist are written back (the
			// capture rode the dependent plan); afterwards every removed
			// dependent row that neither arrived again nor was written back is
			// counted per table — the replacement's named cost, never a silent
			// loss, never a refusal.
			const restoredTraceRows = input.tracesIncluded
				? {}
				: restoreReplacedTraces(db, dependentPlan.removed.traceRows, byTable.get("prompt_traces")!, byTable);
			const lostDependentRows = countLostDependentRows(db, dependentPlan.removed);

			db.exec("COMMIT");
			succeeded = true;
			return {
				mediaPlan: { entities: mediaEntities, assets: mediaAssets, fileItems: filePlan.entries },
				destinationPath: input.destinationPath,
				applied,
				skippedEntities,
				skippedRows,
				skippedJsonDocuments: jsonSkips,
				promotedDependents,
				restoredTraceRows,
				lostDependentRows,
				missingFileItems,
			};
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch (rollbackError) {
				console.warn(`[backup] merge engine: the failed transaction could not be rolled back cleanly (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`);
			}
			throw unprocessable("The merge could not be applied to the copy of the current database.", {
				reason: "merge_apply_failed",
				detail: error instanceof Error ? error.message : String(error),
			});
		}
	} finally {
		try {
			db.exec(`DETACH DATABASE ${BACKUP_SCHEMA}`);
		} catch (error) {
			console.warn(`[backup] merge engine: detaching the backup copy failed (${error instanceof Error ? error.message : String(error)})`);
		}
		// The packed snapshot's own rule: a self-contained single file, no
		// `-wal`/`-shm` sidecar any consumer could ever look for.
		try {
			db.exec("PRAGMA journal_mode = DELETE");
		} catch (error) {
			console.warn(`[backup] merge engine: the merged copy could not be switched to the portable journal mode (${error instanceof Error ? error.message : String(error)})`);
		}
		db.close();
		if (!succeeded) {
			// The failure path removes its copy — through the same measured
			// Windows handle-release window the analysis module covers; a
			// surviving `.tmp-` file is left for the staging sweep.
			try {
				await renameWithRetry(input.destinationPath, input.destinationPath, () => rm(input.destinationPath, { force: true }), 500);
			} catch (error) {
				console.warn(`[backup] merge engine: the failed merged copy could not be removed and is left for the staging sweep — ${input.destinationPath} (${error instanceof Error ? error.message : String(error)})`);
			}
		}
	}
}

/** An entity key for diagnostics: the values, comma-joined. */
function arrivalKeyLabel(keyValues: readonly MergeKeyValue[]): string {
	return keyValues.map((value) => (value === null ? "NULL" : value)).join(",");
}

/**
 * Insert one arriving entity's whole family (root row + owned rows) with
 * every reference column rewritten through the id map and every unique
 * provenance column nulled on a colliding value. The post-rewrite identity
 * NOT EXISTS makes the insert idempotent under a re-run and skips rows whose
 * rewritten identity still collides (unresolvable keyless entities,
 * content-addressed chunks — see the module doc). For a «take from backup»
 * conflict the root row's insert is always skipped this way: the id was
 * updated in place a moment ago. Returns the per-table count of those
 * skipped rows — a skip is acceptable, a silent one is not (the caller
 * reports them in the result's `skippedRows`).
 *
 * Tables with declared JSON reference sites (BR-8b) also capture their
 * inserted rows' post-rewrite identities through `RETURNING` and pass them
 * to the JSON fix-up (`rewriteInsertedJsonColumns`) — the only rows that
 * pass may be rewritten, so a current install's row is never touched even
 * when a skipped arriving row's would-be identity belongs to one.
 */
function insertEntityFamily(
	db: Database,
	work: RootWork,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	sitesByTable: ReadonlyMap<string, readonly DeclaredSite[]>,
	jsonSitesByTable: ReadonlyMap<string, readonly JsonReferenceSite[]>,
	jsonLookup: JsonIdLookup,
	jsonSkips: Record<string, number>,
	keyValues: readonly MergeKeyValue[],
): ReadonlyMap<string, number> {
	const skippedByTable = new Map<string, number>();
	const family = [work.rule.root, ...work.rule.owns];
	// Parents first so a plain read of the statement order tells the story;
	// deferred FKs make the order irrelevant to correctness.
	for (const table of family) {
		const tableFacts = byTable.get(table);
		if (tableFacts === undefined) continue;
		const identity = identityColumns(tableFacts, work.rule, work.keyColumns);
		const jsonSites = jsonSitesByTable.get(table) ?? [];
		const filter = table === work.rule.root
			? { sql: keyPredicate(work.keyColumns, "meS"), params: [...keyValues] }
			: ownedAttribution(BACKUP_SCHEMA, table, work.rule, byTable, work.keyColumns, keyValues, "meS");
		const expressions = tableFacts.columns.map((column) => {
			const referenced = rewriteForColumn(column, tableFacts, work.keyColumns, sitesByTable);
			const base = referenced ?? `meS.${q(column)}`;
			// The provenance rule WRAPS the base (it never replaces a reference
			// rewrite — the two concern different columns today, and a future
			// overlap must keep both semantics).
			if (!isProvenanceColumn(column, tableFacts, work.keyColumns)) return base;
			return `CASE WHEN EXISTS (SELECT 1 FROM main.${q(table)} AS meU WHERE meU.${q(column)} IS ${base}) THEN NULL ELSE ${base} END`;
		});
		const identityMatch = identity
			.map((column) => {
				const rewritten = rewriteForColumn(column, tableFacts, work.keyColumns, sitesByTable);
				return `meX.${q(column)} IS ${rewritten ?? `meS.${q(column)}`}`;
			})
			.join(" AND ");
		const sql = `INSERT INTO main.${q(table)} (${tableFacts.columns.map(q).join(", ")}) SELECT ${expressions.join(", ")} FROM ${q(BACKUP_SCHEMA)}.${q(table)} AS meS WHERE ${filter.sql} AND NOT EXISTS (SELECT 1 FROM main.${q(table)} AS meX WHERE ${identityMatch})`;
		// The arriving-row count and the insert run in the same transaction, so
		// the difference is exactly the rows the NOT EXISTS skipped.
		const arrivingCount = (db
			.query(`SELECT COUNT(*) AS n FROM ${q(BACKUP_SCHEMA)}.${q(table)} AS meS WHERE ${filter.sql}`)
			.get(...filter.params) as { n: number }).n;
		try {
			// With declared JSON sites the insert also returns each inserted
			// row's post-rewrite identity (one tuple per inserted row, so the
			// tuple count IS the change count).
			const identityRows =
				jsonSites.length > 0
					? (db.query(`${sql} RETURNING ${identity.map(q).join(", ")}`).all(...filter.params) as Record<string, unknown>[])
					: [];
			const changes =
				jsonSites.length > 0
					? identityRows.length
					: db.query(sql).run(...filter.params).changes;
			const skipped = arrivingCount - changes;
			if (skipped > 0) skippedByTable.set(table, skipped);
			if (jsonSites.length > 0 && identityRows.length > 0) {
				const jsonResult = rewriteInsertedJsonColumns(db, table, identity, identityRows, jsonSites, jsonLookup);
				for (const [key, count] of Object.entries(jsonResult.skipped)) {
					jsonSkips[key] = (jsonSkips[key] ?? 0) + count;
				}
			}
		} catch (error) {
			// The statement context rides on the error: a constraint failure
			// names the exact entity/table it hit, so a refusal is diagnosable
			// without reproducing the merge.
			throw new Error(`merge insert into ${table} for entity ${arrivalKeyLabel(keyValues)} failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return skippedByTable;
}
