/**
 * The merge engine's insert pass (DATA_BACKUP_RESTORE_PLAN BR-8). Extracted
 * from backup-merge-apply.ts when the RV-11 accounting pushed that file over
 * its 800-line arch-gate cap — extraction only, every comment carried along
 * (the same recorded remedy as merge-apply-statements.ts,
 * merge-json-rewrite.ts and merge-apply-skip-pass.ts before it).
 */

import { Database } from "bun:sqlite";
import { BACKUP_SCHEMA, q, type MergeSchemaFacts } from "./backup-merge-analysis.js";
import {
	isProvenanceColumn,
	identityColumns,
	keyPredicate,
	ownedAttribution,
	restrictOwnedRows,
	rewriteForColumn,
	type DeclaredSite,
	type MergeKeyValue,
	type RootWork,
} from "./merge-apply-statements.js";
import type { JsonReferenceSite } from "./backup-json-columns.js";
import { rewriteInsertedJsonColumns, type JsonIdLookup } from "./merge-json-rewrite.js";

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
 * content-addressed chunks — see the engine module doc). For a «take from
 * backup» conflict the root row's insert is always skipped this way: the id
 * was updated in place a moment ago. Returns the per-table count of those
 * skipped rows — a skip is acceptable, a silent one is not (the caller
 * reports them in the result's `skippedRows`, except the overwritten root's
 * own expected refusal — that row arrived by its update, RV-11).
 *
 * Tables with declared JSON reference sites (BR-8b) also capture their
 * inserted rows' post-rewrite identities through `RETURNING` and pass them
 * to the JSON fix-up (`rewriteInsertedJsonColumns`) — the only rows that
 * pass may be rewritten, so a current install's row is never touched even
 * when a skipped arriving row's would-be identity belongs to one.
 */
export function insertEntityFamily(
	db: Database,
	work: RootWork,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	sitesByTable: ReadonlyMap<string, readonly DeclaredSite[]>,
	jsonSitesByTable: ReadonlyMap<string, readonly JsonReferenceSite[]>,
	jsonLookup: JsonIdLookup,
	jsonSkips: Record<string, number>,
	keyValues: readonly MergeKeyValue[],
	retainRoot = false,
	swipeIndices?: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> {
	const skippedByTable = new Map<string, number>();
	const family = retainRoot ? work.rule.owns : [work.rule.root, ...work.rule.owns];
	// Parents first so a plain read of the statement order tells the story;
	// deferred FKs make the order irrelevant to correctness.
	for (const table of family) {
		const tableFacts = byTable.get(table);
		if (tableFacts === undefined) continue;
		const identity = identityColumns(tableFacts, work.rule, work.keyColumns);
		const jsonSites = jsonSitesByTable.get(table) ?? [];
		const filter = table === work.rule.root
			? { sql: keyPredicate(work.keyColumns, "meS"), params: [...keyValues] }
			: restrictOwnedRows(ownedAttribution(BACKUP_SCHEMA, table, work.rule, byTable, work.keyColumns, keyValues, "meS"), "meS", work.ownedRowIds?.get(table));
		const swipeParams: string[] = [];
		const expressions = tableFacts.columns.map((column) => {
			if (table === "message_variants" && swipeIndices?.size && (column === "variant_index" || column === "is_selected")) {
				swipeParams.push(JSON.stringify(Object.fromEntries(swipeIndices)));
				return `COALESCE((SELECT ${column === "is_selected" ? "0" : "value"} FROM json_each(?) WHERE key = meS.id), meS.${q(column)})`;
			}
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
					? (db.query(`${sql} RETURNING ${identity.map(q).join(", ")}`).all(...swipeParams, ...filter.params) as Record<string, unknown>[])
					: [];
			const changes =
				jsonSites.length > 0
					? identityRows.length
					: db.query(sql).run(...swipeParams, ...filter.params).changes;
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
