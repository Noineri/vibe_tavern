/**
 * The backup inventory's guard (DATA_BACKUP_RESTORE_PLAN BR-2 + BR-8b) —
 * schema facts checked against the registries of backup-inventory.ts and the
 * JSON verdict table of backup-json-columns.ts. Extracted from
 * backup-inventory.ts when the JSON-verdict rules pushed that file past its
 * arch-gate cap (the extraction remedy, never trimming); the registries stay
 * there, and that module deliberately has NO re-export of this guard — its
 * own closing comment says so (one direction, no import cycle): consumers of
 * the guard import it from THIS module directly.
 *
 * Every rule turns schema growth into a red test: a new table without a
 * class, a new key-like column (`*_id` plus reference-shaped suffixes —
 * `*_ref`, `*_key`, `*_uuid`, `*_guid`, `*_uid` — or a column bearing a
 * declared secret column's name) without a site, a non-entity reason, or a
 * secret declaration, a new JSON column without a verdict, a moved secret —
 * nothing silently falls out of backup or merge.
 */

import {
	BACKUP_TABLE_CLASSES,
	DATA_DIR_EXCLUSIONS,
	NON_ENTITY_ID_COLUMNS,
	ROOT_ENTITIES,
	SECRET_COLUMNS,
	type BackupTableClass,
	type DataDirExclusion,
	type ReferenceSite,
} from "./backup-inventory.js";
import {
	JSON_COLUMN_NAME_EXCEPTIONS,
	JSON_NON_ENTITY_COLUMNS,
	JSON_REFERENCE_SITES,
} from "./backup-json-columns.js";
import { MERGE_FILE_JSON_SITES, MERGE_FILE_ROOTS, MERGE_FILE_SCALAR_SITES } from "./merge-file-plan.js";

// ─── Guard ───────────────────────────────────────────────────────────────────

export interface SchemaTableFacts {
	readonly table: string;
	readonly columns: readonly string[];
	/** Declared FKs: (column → target table). */
	readonly foreignKeys: readonly { readonly column: string; readonly targetTable: string }[];
}

export interface InventoryViolation {
	readonly rule: string;
	readonly detail: string;
}

const familyOf = new Map<string, string>();
for (const rule of ROOT_ENTITIES) {
	familyOf.set(rule.root, rule.root);
	for (const owned of rule.owns) familyOf.set(owned, rule.root);
}

/** The `table.column` lookup key shared by every registry index in the guard. */
const siteKey = (table: string, column: string): string => `${table}.${column}`;

/**
 * The column-name shapes the guard reads as KEY-LIKE — a name that suggests
 * the column identifies a row somewhere. `_id` is the convention the sites
 * follow; the rest are the shapes a reference can hide behind (the
 * `tts_profiles.provider_ref` precedent — a pointer column found only by a
 * manual sweep because the guard saw `_id` names alone). On top of the
 * suffixes, a column bearing one of the DECLARED SECRET COLUMNS' own names
 * (`api_key`, `password`) is key-like too: a credential-shaped column must
 * sit where `SECRET_COLUMNS` declares it, or the API-keys checkbox stops
 * covering it. A key-like column must be a declared reference site, a
 * non-entity verdict, or a declared secret entry in backup-inventory.ts —
 * `model_slug`-style catalog slugs and `*_hash` content digests are
 * deliberately NOT key-like (catalog-slug vocabularies, not entity
 * references).
 */
const KEY_LIKE_COLUMN_SUFFIXES: readonly string[] = ["_id", "_ref", "_key", "_uuid", "_guid", "_uid"];

const keyLikeSuffixOf = (column: string): string | undefined =>
	KEY_LIKE_COLUMN_SUFFIXES.find((suffix) => column.endsWith(suffix));

/** The declared secret columns' own names — the second key-like shape. The
 *  set derives from SECRET_COLUMNS so a future secret declaration arms the
 *  name everywhere at once (a column of that name outside the declaration
 *  turns red instead of silently escaping the API-keys checkbox). */
const SECRET_COLUMN_NAMES: ReadonlySet<string> = new Set(SECRET_COLUMNS.map((s) => s.column));

/** The (table, column) entries SECRET_COLUMNS declares — the only places a
 *  secret-named column is accepted. */
const DECLARED_SECRET_ENTRIES: ReadonlySet<string> = new Set(SECRET_COLUMNS.map((s) => siteKey(s.table, s.column)));

/** Does this FK site declare a reference that the schema's FK list backs up? */
function fkMatchesSite(
	site: ReferenceSite,
	foreignKeys: readonly { readonly column: string; readonly targetTable: string }[],
	root: string,
): boolean {
	const expected = site.via ?? root;
	return foreignKeys.some((fk) => fk.column === site.column && fk.targetTable === expected);
}

/**
 * Check freshly migrated schema facts against the inventory. Returns every
 * violation; an empty array is the green state. Pure — tests feed synthetic
 * facts to prove each rule fires.
 *
 * `overrides.extraTableClasses` exists so a test can simulate "the next
 * agent classified a new table but forgot its root rule" without mutating
 * the frozen exports; production callers omit it.
 */
export function findBackupInventoryViolations(
	facts: readonly SchemaTableFacts[],
	overrides?: { extraTableClasses?: Readonly<Record<string, BackupTableClass>> },
): readonly InventoryViolation[] {
	const violations: InventoryViolation[] = [];
	const byTable = new Map(facts.map((f) => [f.table, f]));
	const classify = (table: string): BackupTableClass | undefined =>
		overrides?.extraTableClasses?.[table] ?? BACKUP_TABLE_CLASSES[table];

	// 1. every table is classified
	for (const f of facts) {
		if (!classify(f.table)) {
			violations.push({ rule: "unclassified-table", detail: `${f.table} has no backup class` });
		}
	}

	// Index every declared site and non-entity entry for lookup.
	const declaredSites = new Map<string, ReferenceSite[]>();
	for (const rule of ROOT_ENTITIES) {
		for (const site of rule.sites) {
			const key = siteKey(site.table, site.column);
			const list = declaredSites.get(key) ?? [];
			list.push({ ...site, targetTypes: site.targetTypes });
			declaredSites.set(key, list);
		}
	}
	const nonEntity = new Set(NON_ENTITY_ID_COLUMNS.map((c) => siteKey(c.table, c.column)));

	// 2. every FK-less key-like column (`*_id` plus the suffix set above, or a
	// column bearing a declared secret column's name) is a site, an explicitly
	// non-entity column, or a declared secret entry. FK columns are covered by
	// 2b (declared fk sites must match the schema) and 2c (cross-family FKs
	// must carry a site): an internal-family FK is the ownership edge the
	// merge engine rewrites during the entity copy itself.
	for (const f of facts) {
		const fkColumns = new Set(f.foreignKeys.map((fk) => fk.column));
		for (const column of f.columns) {
			const suffix = keyLikeSuffixOf(column);
			const secretNamed = SECRET_COLUMN_NAMES.has(column);
			if ((suffix === undefined && !secretNamed) || fkColumns.has(column)) continue;
			const key = siteKey(f.table, column);
			const sites = declaredSites.get(key);
			if (sites) {
				// 2b. declared `fk` sites must match the schema's actual FK list
				for (const site of sites) {
					if (site.kind === "fk" && !fkColumns.has(site.column)) {
						violations.push({ rule: "fk-site-not-an-fk", detail: `${f.table}.${column} is declared kind "fk" but the schema has no such FK` });
					}
				}
				continue;
			}
			if (nonEntity.has(key)) continue;
			if (DECLARED_SECRET_ENTRIES.has(key)) continue; // the credential sits where SECRET_COLUMNS declares it
			violations.push({
				rule: suffix === "_id" ? "id-column-unresolved" : "key-like-column-unresolved",
				detail: `${f.table}.${column} is neither a reference site, a non-entity column, nor a declared secret`,
			});
		}
	}

	// 2c. every cross-family FK must carry a site (internal-family FKs are the
	// ownership edges the merge engine rewrites during the entity copy).
	for (const f of facts) {
		for (const fk of f.foreignKeys) {
			if (!fk.column.endsWith("_id")) continue;
			const sourceFamily = familyOf.get(f.table);
			const targetFamily = familyOf.get(fk.targetTable) ?? fk.targetTable;
			if (sourceFamily === targetFamily) continue;
			const targetClass = classify(fk.targetTable);
			if (targetClass !== "content" && targetClass !== "traces") continue;
			const key = siteKey(f.table, fk.column);
			if (declaredSites.has(key)) continue;
			violations.push({
				rule: "cross-family-fk-without-site",
				detail: `${f.table}.${fk.column} → ${fk.targetTable} crosses entity families but has no reference site`,
			});
		}
	}

	// 3. content/traces tables belong to exactly one root family
	const ownedCount = new Map<string, number>();
	for (const rule of ROOT_ENTITIES) {
		if (byTable.has(rule.root) && classify(rule.root) !== rule.class) {
			violations.push({ rule: "root-class-mismatch", detail: `${rule.root} is class ${classify(rule.root)} but its root rule says ${rule.class}` });
		}
		for (const owned of rule.owns) {
			ownedCount.set(owned, (ownedCount.get(owned) ?? 0) + 1);
			const cls = classify(owned);
			if (cls !== "content" && cls !== "traces") {
				violations.push({ rule: "owned-table-class", detail: `${owned} is owned by ${rule.root} but classed ${cls ?? "unclassified"}` });
			}
			if (!byTable.has(owned)) {
				violations.push({ rule: "owned-table-missing", detail: `${owned} is owned by ${rule.root} but does not exist in the schema` });
			}
		}
	}
	for (const [table, count] of ownedCount) {
		if (count > 1) violations.push({ rule: "owned-table-ambiguous", detail: `${table} is owned by ${count} roots` });
	}
	const rootTables = new Set(ROOT_ENTITIES.map((r) => r.root));
	for (const f of facts) {
		const cls = classify(f.table);
		if ((cls === "content" || cls === "traces") && !rootTables.has(f.table) && !ownedCount.has(f.table)) {
			violations.push({ rule: "content-table-without-root", detail: `${f.table} is class ${cls} but no root owns or declares it` });
		}
	}
	for (const root of ROOT_ENTITIES) {
		if (root.root !== "assets" && !byTable.has(root.root)) {
			violations.push({ rule: "root-table-missing", detail: `${root.root} does not exist in the schema` });
		}
	}

	// 4. declared sites point at existing tables/columns (fk resolution is
	// cross-checked by 2b/2c; here the column must at least exist)
	for (const [key, sites] of declaredSites) {
		const [table, column] = key.split(".");
		const f = byTable.get(table);
		if (!f) {
			violations.push({ rule: "site-table-missing", detail: `${key} references table ${table}, which does not exist` });
			continue;
		}
		if (!f.columns.includes(column)) {
			violations.push({ rule: "site-column-missing", detail: `${key}: column does not exist` });
		}
		for (const site of sites) {
			if (site.discriminator && !f.columns.includes(site.discriminator)) {
				violations.push({ rule: "site-discriminator-missing", detail: `${key}: discriminator ${site.discriminator} does not exist` });
			}
			if (site.via && !byTable.has(site.via)) {
				violations.push({ rule: "site-via-missing", detail: `${key}: via table ${site.via} does not exist` });
			}
		}
	}
	for (const entry of NON_ENTITY_ID_COLUMNS) {
		const f = byTable.get(entry.table);
		if (!f || !f.columns.includes(entry.column)) {
			violations.push({ rule: "non-entity-column-missing", detail: `${entry.table}.${entry.column} does not exist` });
		}
	}

	// 5. secret columns exist
	for (const secret of SECRET_COLUMNS) {
		const f = byTable.get(secret.table);
		if (!f || !f.columns.includes(secret.column)) {
			violations.push({ rule: "secret-column-missing", detail: `${secret.table}.${secret.column} does not exist` });
		}
	}

	// 6. exclusion entries are sane single-segment relative paths
	violations.push(...findDataDirExclusionViolations(DATA_DIR_EXCLUSIONS));

	// 7. every JSON-storing column of a content/traces table carries a verdict
	// (BR-8b): either a declared JSON reference site or a named non-entity
	// reason in backup-json-columns.ts. Recognition follows the `*_json`
	// storage convention over the schema facts themselves — a new `*_json`
	// column is seen on the day it is added — plus the declared non-suffix
	// exceptions (which are existence-checked below, so the list itself
	// cannot go stale silently).
	const jsonExceptionKeys = new Set(JSON_COLUMN_NAME_EXCEPTIONS.map((e) => siteKey(e.table, e.column)));
	const jsonSiteKeys = new Set(JSON_REFERENCE_SITES.map((s) => siteKey(s.table, s.column)));
	const jsonNonEntityKeys = new Set(JSON_NON_ENTITY_COLUMNS.map((c) => siteKey(c.table, c.column)));
	for (const f of facts) {
		const cls = classify(f.table);
		if (cls !== "content" && cls !== "traces") continue;
		for (const column of f.columns) {
			const isJsonColumn = column.endsWith("_json") || jsonExceptionKeys.has(siteKey(f.table, column));
			if (!isJsonColumn) continue;
			const key = siteKey(f.table, column);
			if (jsonSiteKeys.has(key) || jsonNonEntityKeys.has(key)) continue;
			violations.push({
				rule: "json-column-unresolved",
				detail: `${f.table}.${column} stores JSON but carries neither a JSON reference site nor a non-entity verdict (backup-json-columns.ts)`,
			});
		}
	}

	// 8. the JSON declarations point at existing tables/columns — a rename or
	// drop turns the guard red instead of leaving a stale declaration behind.
	for (const site of JSON_REFERENCE_SITES) {
		const f = byTable.get(site.table);
		if (!f || !f.columns.includes(site.column)) {
			violations.push({ rule: "json-site-column-missing", detail: `${site.table}.${site.column}: the declared JSON reference site's column does not exist` });
		}
	}
	for (const entry of JSON_NON_ENTITY_COLUMNS) {
		const f = byTable.get(entry.table);
		if (!f || !f.columns.includes(entry.column)) {
			violations.push({ rule: "json-verdict-column-missing", detail: `${entry.table}.${entry.column}: the JSON non-entity verdict names a column that does not exist` });
		}
	}
	for (const exception of JSON_COLUMN_NAME_EXCEPTIONS) {
		const f = byTable.get(exception.table);
		if (!f || !f.columns.includes(exception.column)) {
			violations.push({ rule: "json-exception-column-missing", detail: `${exception.table}.${exception.column}: the JSON-name exception names a column that does not exist` });
		}
	}

	// 9. the merge's file-only content reference sites (RV-9) point at
	// existing tables/columns — a rename or drop turns the guard red instead
	// of leaving the merge rewriting into a column that is no longer there.
	for (const site of [...MERGE_FILE_SCALAR_SITES, ...MERGE_FILE_JSON_SITES]) {
		const f = byTable.get(site.table);
		if (!f || !f.columns.includes(site.column)) {
			violations.push({ rule: "file-reference-column-missing", detail: `${site.table}.${site.column}: the file-content reference site names a column that does not exist` });
		}
		if (!MERGE_FILE_ROOTS.some((root) => root.path === site.root)) {
			violations.push({ rule: "file-reference-root-unknown", detail: `${site.table}.${site.column}: references root ${site.root}, which is not a supported file root` });
		}
	}

	return violations;
}

/** Exclusion-list sanity, separable so tests can drive it with a bad entry. */
export function findDataDirExclusionViolations(
	exclusions: readonly DataDirExclusion[],
): readonly InventoryViolation[] {
	return exclusions
		.filter(
				(exclusion) =>
					exclusion.entry.includes("/") ||
					exclusion.entry.includes("\\") ||
					exclusion.entry.includes("..") ||
					/^[a-zA-Z]:/.test(exclusion.entry),
		)
		.map((exclusion) => ({
			rule: "exclusion-entry-unsafe",
			detail: `${exclusion.entry} is not a single relative data-dir segment`,
		}));
}
