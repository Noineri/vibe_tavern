/**
 * The merge engine's statement builders (DATA_BACKUP_RESTORE_PLAN BR-8,
 * wave 5 items 3–4) — one cohesive concern, extracted from
 * backup-merge-apply.ts when the skip pass pushed that file over its
 * 800-line arch-gate cap (the recorded-outcome extraction to
 * restore-result.ts set the precedent). Pure SQL-shape builders over the
 * BR-7 schema facts and the BR-2 inventory: how an arriving entity's family
 * rows are attributed, and how each column of an arriving row is rewritten
 * through the engine's id map. The engine owns the transaction and the
 * phases; this module owns what those phases' statements look like.
 */

import { NON_ENTITY_ID_COLUMNS, ROOT_ENTITIES, type ReferenceSite, type RootEntityRule } from "./backup-inventory.js";
import { cascadeChains, q, type MergeSchemaFacts } from "./backup-merge-analysis.js";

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
	return byTable;
}

// ─── Statement builders ──────────────────────────────────────────────────────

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
