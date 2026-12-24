/**
 * The merge engine's statement builders (DATA_BACKUP_RESTORE_PLAN BR-8,
 * wave 5 items 3–4) — one cohesive concern, extracted from
 * backup-merge-apply.ts when the skip pass pushed that file over its
 * 800-line arch-gate cap (the recorded-outcome extraction to
 * restore-result.ts set the precedent). SQL-shape builders over the BR-7
 * schema facts and the BR-2 inventory: how an arriving entity's family rows
 * are attributed, how each column of an arriving row is rewritten through
 * the engine's id map, and the «take from backup» write statements (the
 * scoped family delete, the root update — moved here with the BR-8b JSON
 * pass, the same cap remedy). The engine owns the transaction and the
 * phases; this module owns what those phases' statements look like, and the
 * two write statements execute exactly what they build.
 */

import { Database } from "bun:sqlite";
import { NON_ENTITY_ID_COLUMNS, ROOT_ENTITIES, type ReferenceSite, type RootEntityRule } from "./backup-inventory.js";
import { BACKUP_SCHEMA, cascadeChains, comparedColumnsFor, q, type MergeSchemaFacts } from "./backup-merge-analysis.js";
import { MERGE_FILE_JSON_SITES, MERGE_FILE_SCALAR_SITES, type MergeConflictPolicy, type MergeFileReferenceSite } from "./merge-file-plan.js";

// ─── Types ───────────────────────────────────────────────────────────────────

/** One entity-key column value as it binds into SQL: the id strings and the
 *  nullable keyless-root owner columns. */
export type MergeKeyValue = string | null;

/** The temp id-map table: target table → old id → new id, seeded before the
 *  first insert so every arriving row's rewrite sees the complete mapping
 *  (an arriving chat may reference a persona re-id'd later in the pass). */
export const ID_MAP_TABLE = "merge_id_map";

/** A reference site together with the root it was declared under — sites live
 *  under the root they REFERENCE (the BR-2 inventory's shape), so a rewrite
 *  of an arriving row needs the declaring root to know which map applies. */
export interface DeclaredSite {
	readonly site: ReferenceSite;
	readonly declaringRoot: string;
}

/** Index every pointer / polymorphic site by the table its rows sit in. */
export function buildSiteIndex(): ReadonlyMap<string, readonly DeclaredSite[]> {
	const byTable = new Map<string, DeclaredSite[]>();
	for (const rule of ROOT_ENTITIES) {
		for (const site of rule.sites) {
			if (site.kind === "fk") continue; // FK columns rewrite through the schema's own FK target
			const list = byTable.get(site.table) ?? [];
			list.push({ site, declaringRoot: rule.root });
			byTable.set(site.table, list);
		}
	}
	// RV-9: the file-only content's scalar reference sites — the referenced
	// target is a FILE root path (no DB table), so the site rides the same
	// index with the root path as the map key the engine seeds.
	for (const fileSite of MERGE_FILE_SCALAR_SITES) {
		const site: ReferenceSite = { table: fileSite.table, column: fileSite.column, kind: "pointer", scope: "external", via: fileSite.root };
		const list = byTable.get(site.table) ?? [];
		list.push({ site, declaringRoot: fileSite.root });
		byTable.set(site.table, list);
	}
	return byTable;
}

// ─── Statement builders ──────────────────────────────────────────────────────

/** Which entities each policy arrives with: identical entities never arrive
 *  (nothing differs), keep-current arrives with new entities only, the other
 *  two also apply their choice to every conflict. */
export function arrivalsFor(policy: MergeConflictPolicy): readonly ("new" | "conflict")[] {
	return policy === "keep-current" ? ["new"] : ["new", "conflict"];
}

/** One root's write-phase work: its rule, key columns and the arriving
 *  entities. "promoted" marks an identical dependent entity the dependent
 *  plan (Phase A2) turned into an arrival — see merge-apply-dependents.ts. */
export interface RootWork {
	readonly rule: RootEntityRule;
	readonly ownedRowIds?: ReadonlyMap<string, readonly string[]>;
	readonly keyColumns: readonly string[];
	readonly arrivals: readonly { readonly classification: "new" | "conflict" | "promoted"; readonly encodedKey: string }[];
}

/** One arriving entity of the engine's flat write-phase list: its root work
 *  and its classification + encoded key. The skip pass
 *  (merge-apply-skip-pass.ts) consumes this list by the same shape. */
export interface ArrivingEntity {
	readonly work: RootWork;
	readonly arrival: { readonly classification: "new" | "conflict" | "promoted"; readonly encodedKey: string };
}

/** The (null-safe) key predicate of one entity: `k IS ?` per key column, in
 *  key order, over the given correlation name. `IS` (not `=`) because a
 *  keyless root's key columns are nullable — exactly one of
 *  `agent_review_rounds`' owner columns is set. */
export function keyPredicate(keyColumns: readonly string[], correlation: string): string {
	return keyColumns.map((column) => `${q(correlation)}.${q(column)} IS ?`).join(" AND ");
}

export interface AttributedFilter {
	readonly sql: string;
	readonly params: readonly MergeKeyValue[];
}

/** Branch imports select only arriving rows; retained owners keep their original IDs. */
export function restrictOwnedRows(filter: AttributedFilter, correlation: string, ids: readonly string[] | undefined): AttributedFilter {
	if (ids === undefined) return filter;
	if (ids.length === 0) return { sql: "0", params: [] };
	return { sql: `(${filter.sql}) AND ${q(correlation)}.id IN (SELECT value FROM json_each(?))`, params: [...filter.params, JSON.stringify(ids)] };
}

/**
 * The family-row filter for one owned table of an arriving entity: an
 * OR over EVERY cascade chain from the table to the rule's root row
 * (`EXISTS`-based, so each physical row is attributed exactly once no matter
 * how many chains reach it), ending at the root's key predicate. This is the
 * same row set ON DELETE CASCADE would take with the entity — the same rows
 * the BR-7 analysis flags through. `outerCorrelation` names the OUTER row
 * the EXISTS correlates to — the insert's `meS` alias, or the bare table
 * name of a DELETE / plain SELECT.
 */
export function ownedAttribution(
	schema: string,
	table: string,
	rule: RootEntityRule,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	keyColumns: readonly string[],
	keyValues: readonly MergeKeyValue[],
	outerCorrelation: string,
): AttributedFilter {
	const family = new Set<string>([rule.root, ...rule.owns]);
	const chains = cascadeChains(table, rule.root, family, byTable);
	const tableFacts = byTable.get(table);
	if (tableFacts === undefined || tableFacts.primaryKeys.length === 0) {
		throw new Error(`The merge engine cannot attribute ${table}: no primary key.`);
	}
	const pkCorrelation = tableFacts.primaryKeys.map((column) => `me0.${q(column)}`).join(", ");
	const targetPk = tableFacts.primaryKeys.map((column) => `${q(outerCorrelation)}.${q(column)}`).join(", ");
	const existsParts = chains.map((hops) => {
		let from = `FROM ${q(schema)}.${q(table)} AS ${q("me0")}`;
		hops.forEach((hop, index) => {
			const child = index === 0 ? q("me0") : q(`me${index}`);
			from += ` JOIN ${q(schema)}.${q(hop.parentTable)} AS ${q(`me${index + 1}`)} ON ${child}.${q(hop.childColumn)} = ${q(`me${index + 1}`)}.${q(hop.parentColumn)}`;
		});
		return `EXISTS (SELECT 1 ${from} WHERE (${pkCorrelation}) = (${targetPk}) AND ${keyPredicate(keyColumns, `me${hops.length}`)})`;
	});
	// Every EXISTS carries its own copy of the key predicate — the key values
	// bind once per chain, in statement order.
	const params: MergeKeyValue[] = [];
	for (let index = 0; index < existsParts.length; index += 1) params.push(...keyValues);
	return {
		sql: existsParts.length > 0 ? `(${existsParts.join(" OR ")})` : "0",
		params,
	};
}

/**
 * The id rewrite for one column of an arriving row: the mapped new id when
 * the value was re-id'd, else the value unchanged. `ID_MAP_TABLE` is seeded
 * BEFORE any insert, so every arriving row sees the complete mapping.
 */
function mapLookup(targetTable: string, valueExpr: string): string {
	return `COALESCE((SELECT mim.new_id FROM ${q(ID_MAP_TABLE)} AS mim WHERE mim.target_table = '${targetTable.replaceAll("'", "''")}' AND mim.old_id = ${valueExpr}), ${valueExpr})`;
}

/**
 * The rewrite for one arriving row column of `tableFacts` (rows read under
 * the correlation `meS`), or null when the column carries no reference and
 * is left as the backup's value:
 * - a declared FK → the FK's own target table (a family edge, a cross-family
 *   site, or a `via` FK — the schema names the target either way);
 * - a declared pointer / polymorphic site → the referenced table (the `via`
 *   for an internal-family pointer, the site's DECLARING root otherwise —
 *   sites live under the root they reference, so the global index is the
 *   lookup, never the arriving entity's own rule); a polymorphic rewrite
 *   applies only when the row's discriminator resolves to that root;
 * - the single-column primary key of an id-keyed table (never an FK itself)
 *   → the table's own map, when the row was re-id'd.
 */
export function rewriteForColumn(
	column: string,
	tableFacts: MergeSchemaFacts,
	ruleKeyColumns: readonly string[],
	sitesByTable: ReadonlyMap<string, readonly DeclaredSite[]>,
): string | null {
	const fk = tableFacts.foreignKeys.find((entry) => entry.column === column);
	if (fk !== undefined) {
		return mapLookup(fk.targetTable, `meS.${q(column)}`);
	}
	const declaredSites = (sitesByTable.get(tableFacts.table) ?? []).filter((s) => s.site.column === column);
	if (declaredSites.length > 0) {
		const valueExpr = `meS.${q(column)}`;
		// A polymorphic column carries a site PER resolving root (every
		// `*_links.target_id` is declared by characters, personas, presets, …
		// together) — the rewrites CHAIN: each discriminator match maps
		// through its own root, the first match wins.
		const polymorphic = declaredSites.filter((s) => s.site.discriminator !== undefined && s.site.targetTypes !== undefined);
		if (polymorphic.length > 0) {
			let expr = valueExpr;
			for (const { site, declaringRoot } of polymorphic) {
				const types = (site.targetTypes ?? []).map((t) => `'${t.replaceAll("'", "''")}'`).join(", ");
				expr = `CASE WHEN meS.${q(site.discriminator ?? "")} IN (${types}) THEN ${mapLookup(site.via ?? declaringRoot, valueExpr)} ELSE ${expr} END`;
			}
			return expr;
		}
		const declared = declaredSites[0]!;
		return mapLookup(declared.site.via ?? declared.declaringRoot, valueExpr);
	}
	// The single-column primary key → the table's own map: empty for a table
	// whose rows were never re-id'd (COALESCE no-op), the root re-id for the
	// root table itself, the fresh id for a colliding family row. A keyless
	// root's key columns never reach this branch (they are not pk columns).
	if (tableFacts.primaryKeys.length === 1 && tableFacts.primaryKeys[0] === column) {
		return mapLookup(tableFacts.table, `meS.${q(column)}`);
	}
	return null;
}

/** Is this arriving row column a unique NON-entity provenance column (see
 *  the engine's module doc)? Its colliding arriving value nulls out instead
 *  of blocking the insert. */
export function isProvenanceColumn(column: string, tableFacts: MergeSchemaFacts, ruleKeyColumns: readonly string[]): boolean {
	return (
		tableFacts.uniqueColumns.includes(column) &&
		!tableFacts.primaryKeys.includes(column) &&
		!ruleKeyColumns.includes(column)
	);
}

/** Identity columns of a family table: its primary key, or — for a keyless
 *  ROOT — the rule's entity key columns. */
export function identityColumns(tableFacts: MergeSchemaFacts, rule: RootEntityRule, ruleKeyColumns: readonly string[]): readonly string[] {
	if (tableFacts.primaryKeys.length > 0) return tableFacts.primaryKeys;
	if (tableFacts.table === rule.root) return ruleKeyColumns;
	throw new Error(`The merge engine cannot identify rows of ${tableFacts.table}.`);
}

/** Decode an encoded entity key back to its column values (the analysis's
 *  `keyOf` encoding is a JSON array in fixed key order). Moved here from the
 *  engine with the skip pass (RV-7): the engine's write phases and the skip
 *  pass both decode the same encoding, and this module owns the key
 *  vocabulary (the value type, the key predicates). */
export function decodeKey(encodedKey: string): readonly MergeKeyValue[] {
	const parsed: unknown = JSON.parse(encodedKey);
	if (!Array.isArray(parsed)) throw new Error(`The merge engine cannot decode the entity key ${encodedKey}.`);
	return parsed.map((value) => (value === null ? null : String(value)));
}

// ─── «Take from backup» write phases ─────────────────────────────────────────
// Moved here from the engine when the JSON fix-up pass pushed it over its
// arch-gate cap (the same recorded-extraction remedy as the skip pass before
// it): both are single statements built from the attribution / key
// predicates this module owns.

/** The family tables of one rule in delete order — deepest chains first, so
 *  the cascade never does the work twice. Shared by the plain scoped delete
 *  below and the branch-keeping delete of merge-chat-branch-keep.ts (BR-12a). */
export function orderedFamilyTables(rule: RootEntityRule, byTable: ReadonlyMap<string, MergeSchemaFacts>): readonly string[] {
	const family = [rule.root, ...rule.owns].filter((table) => table !== rule.root);
	const familySet = new Set<string>(family);
	const depthOf = (table: string): number =>
		cascadeChains(table, rule.root, familySet, byTable).reduce((max, hops) => Math.max(max, hops.length), 0);
	return [...family].sort((a, b) => depthOf(b) - depthOf(a));
}

/** Scoped deletion of one arriving entity's family rows — every row the
 *  cascade chains attribute to it, in the given schema. Never the root row.
 *  A conflicting CHAT under «take from backup» goes through the narrowed
 *  delete instead (merge-chat-branch-keep.ts, BR-12a): the branches only the
 *  current side has stay, with everything hanging on them. */
export function deleteFamilyRows(
	db: Database,
	rule: RootEntityRule,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	keyColumns: readonly string[],
	keyValues: readonly MergeKeyValue[],
): void {
	for (const table of orderedFamilyTables(rule, byTable)) {
		const filter = ownedAttribution("main", table, rule, byTable, keyColumns, keyValues, table);
		db.query(`DELETE FROM main.${q(table)} WHERE ${filter.sql}`).run(...filter.params);
	}
}

/** The root row's update for «take from backup»: every compared column takes
 *  the backup's value; secret columns stay when the backup does not carry
 *  secrets (a keys-off backup does not claim the key — the current value is
 *  the one that exists). The row is updated by id, never deleted. */
export function updateRootRow(
	db: Database,
	work: { readonly rule: RootEntityRule; readonly keyColumns: readonly string[] },
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	keyValues: readonly MergeKeyValue[],
	secretsIncluded: boolean,
): void {
	const rootFacts = byTable.get(work.rule.root);
	if (rootFacts === undefined) return;
	const compared = comparedColumnsFor(rootFacts, secretsIncluded);
	if (compared.length === 0) return;
	const sets = compared
		.map((column) => `${q(column)} = (SELECT meB.${q(column)} FROM ${q(BACKUP_SCHEMA)}.${q(work.rule.root)} AS meB WHERE ${keyPredicate(work.keyColumns, "meB")})`)
		.join(", ");
	// Binding order is statement order: every SET's subquery predicate first
	// (one key-predicate copy per compared column), the outer WHERE last.
	const params: MergeKeyValue[] = [];
	for (let index = 0; index < compared.length; index += 1) params.push(...keyValues);
	params.push(...keyValues);
	db.query(`UPDATE main.${q(work.rule.root)} SET ${sets} WHERE ${keyPredicate(work.keyColumns, work.rule.root)}`).run(...params);
}

// ─── The media plan's row reads (RV-9 moved them here verbatim) ──────────────
// The engine's media plan is built from these during the write phase; they
// sit beside the attribution vocabulary they are built on, and the move
// keeps backup-merge-apply.ts under its arch-gate cap.

/** The content roots whose entities carry an on-disk media folder, and the
 *  kind the stager must handle. Every other data folder holds retired text
 *  since the storage change (see the engine's module doc). */
export const FAMILY_MEDIA_ROOTS: Readonly<Record<string, "character" | "persona">> = {
	characters: "character",
	personas: "persona",
};

/** The display-name column of the media roots (the stager's directory-name
 *  derivation input). */
const MEDIA_DISPLAY_NAME_COLUMN = "name";

/** The arriving root row's display name, for the stager's directory-name
 *  derivation; "" when the schema has no such column. */
export function readDisplayName(
	rootFacts: MergeSchemaFacts | undefined,
	db: Database,
	work: { readonly rule: RootEntityRule; readonly keyColumns: readonly string[] },
	keyValues: readonly MergeKeyValue[],
): string {
	if (rootFacts === undefined || !rootFacts.columns.includes(MEDIA_DISPLAY_NAME_COLUMN)) return "";
	const row = db
		.query(`SELECT ${q(MEDIA_DISPLAY_NAME_COLUMN)} FROM ${q(BACKUP_SCHEMA)}.${q(work.rule.root)} WHERE ${keyPredicate(work.keyColumns, work.rule.root)}`)
		.get(...keyValues) as Record<string, unknown> | null;
	return typeof row?.[MEDIA_DISPLAY_NAME_COLUMN] === "string" ? (row[MEDIA_DISPLAY_NAME_COLUMN] as string) : "";
}

// ─── The arriving rows' file references (RV-9) ───────────────────────────────

/**
 * Every file-root id the arriving entity's family rows reference, per root
 * path: the values at the declared file-reference sites (the scalar columns
 * and the bare-id JSON arrays) across the entity's root table and owned
 * tables, attributed through the SAME chains every other family read uses.
 * Read-only over the backup side. Unparseable JSON documents yield no ids
 * here — the JSON fix-up pass counts them (one counter per concern).
 */
export function collectArrivingFileReferences(
	db: Database,
	rule: RootEntityRule,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	keyColumns: readonly string[],
	keyValues: readonly MergeKeyValue[],
): Readonly<Record<string, readonly string[]>> {
	const scalarByTable = new Map<string, MergeFileReferenceSite[]>();
	for (const site of MERGE_FILE_SCALAR_SITES) {
		const list = scalarByTable.get(site.table) ?? [];
		list.push(site);
		scalarByTable.set(site.table, list);
	}
	const jsonByTable = new Map<string, MergeFileReferenceSite[]>();
	for (const site of MERGE_FILE_JSON_SITES) {
		const list = jsonByTable.get(site.table) ?? [];
		list.push(site);
		jsonByTable.set(site.table, list);
	}
	const referenced: Record<string, Set<string>> = {};
	for (const table of [rule.root, ...rule.owns]) {
		const scalars = scalarByTable.get(table) ?? [];
		const jsons = jsonByTable.get(table) ?? [];
		if (scalars.length === 0 && jsons.length === 0) continue;
		const columns = [...scalars.map((site) => site.column), ...jsons.map((site) => site.column)];
		const filter =
			table === rule.root
				? { sql: keyPredicate(keyColumns, table), params: [...keyValues] }
				: ownedAttribution(BACKUP_SCHEMA, table, rule, byTable, keyColumns, keyValues, table);
		const rows = db
			.query(`SELECT ${columns.map((column) => q(column)).join(", ")} FROM ${q(BACKUP_SCHEMA)}.${q(table)} WHERE ${filter.sql}`)
			.all(...filter.params) as Record<string, unknown>[];
		for (const row of rows) {
			for (const site of scalars) {
				const value = row[site.column];
				if (typeof value === "string" && value.length > 0) {
					let set = referenced[site.root];
					if (set === undefined) {
						set = new Set<string>();
						referenced[site.root] = set;
					}
					set.add(value);
				}
			}
			for (const site of jsons) {
				const raw = row[site.column];
				if (typeof raw !== "string") continue;
				let parsed: unknown;
				try {
					parsed = JSON.parse(raw);
				} catch {
					continue; // the fix-up pass counts the unparseable document
				}
				if (!Array.isArray(parsed)) continue;
				for (const item of parsed) {
					if (typeof item !== "string" || item.length === 0) continue;
					let set = referenced[site.root];
					if (set === undefined) {
						set = new Set<string>();
						referenced[site.root] = set;
					}
					set.add(item);
				}
			}
		}
	}
	const byRoot: Record<string, readonly string[]> = {};
	for (const [root, ids] of Object.entries(referenced)) byRoot[root] = [...ids];
	return byRoot;
}
