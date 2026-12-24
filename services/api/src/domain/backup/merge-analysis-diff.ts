/**
 * The merge analysis's comparison statements (BR-7). Extracted VERBATIM from
 * backup-merge-analysis.ts when BR-12c's chats counting pushed that file over
 * its 800-line arch-gate cap — the same extraction-only remedy as
 * merge-analysis-temp-copy.ts before it. The module builds the two sides'
 * diff statements whose EXCEPT/UNION rows the analysis flags entities by,
 * and reads the encoded entity keys out of them.
 *
 * A module-level cycle by design (backup-merge-analysis ← here ← it): both
 * sides bind only inside functions, so the ESM live bindings resolve before
 * any call — the identifier quoting and the attached schema's alias are the
 * analysis module's ONE derivation, shared with every other consumer.
 */

import type { Database } from "bun:sqlite";
import { BACKUP_SCHEMA, q, type CascadeHop } from "./backup-merge-analysis.js";

/** Reserved alias prefix for a diff row's entity-key columns; no schema
 *  column carries it. */
const ENTITY_KEY_PREFIX = "__merge_key_";

/** A diff row's entity key: the key columns' values as a JSON array (column
 *  order fixed by the statement, so both sides encode identically). */
function keyOf(row: Record<string, unknown>, keyCount: number): string {
	const values: unknown[] = [];
	for (let index = 0; index < keyCount; index += 1) {
		values.push(row[`${ENTITY_KEY_PREFIX}${index}`]);
	}
	return JSON.stringify(values);
}

export function entityKeys(db: Database, statement: string, keyCount: number): Set<string> {
	const rows = db.query(statement).all() as Record<string, unknown>[];
	return new Set(rows.map((row) => keyOf(row, keyCount)));
}

export function collectEntityKeys(db: Database, statement: string, into: Set<string>, keyCount: number): void {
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
export function rootDiffStatement(table: string, compared: readonly string[], keyColumns: readonly string[]): string {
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
export function ownedDiffStatement(table: string, compared: readonly string[], hops: readonly CascadeHop[], keyColumns: readonly string[]): string {
	const projection = (schema: string): string => ownedProjection(schema, table, compared, hops, keyColumns);
	const outerKeys = keyColumns.map((_, index) => `${q(`${ENTITY_KEY_PREFIX}${index}`)}`).join(", ");
	return diffStatement(outerKeys, projection);
}
