/**
 * The merge engine's JSON rewrite (DATA_BACKUP_RESTORE_PLAN BR-8b) — the
 * parsed-document transform driven by the verdict table's declared shapes
 * (backup-json-columns.ts), plus the post-insert pass that applies it to the
 * rows the engine actually inserted. Extracted into its own module the same
 * way the engine's statement builders were (backup-merge-apply.ts stays
 * under its arch-gate cap by holding the phases, this module the JSON
 * knowledge).
 *
 * The transform: an arriving row's stored column text is rewritten through
 * the declared paths with the seeded id map, and written back ONLY when a
 * declared shape actually changed a value — a document that cannot be parsed
 * is carried exactly as it came (counted and logged like every other skip),
 * and a document with nothing to rewrite keeps its original bytes (no
 * pointless re-serialization drift).
 *
 * The pass: `insertEntityFamily` appends `RETURNING <identity columns>` to
 * the INSERT..SELECT of every table that carries declared sites, so the
 * fix-up addresses exactly the rows THIS merge inserted (by their
 * post-rewrite identity) and never a current install's row — including the
 * skip races, where a skipped arriving row's would-be identity belongs to a
 * current row the fix-up must not touch. «Take from backup» conflicts get
 * their root row's fix-up through its unchanged key (the row was UPDATEd in
 * place by the overwrite phase, not inserted).
 *
 * Ids the lookup does not know pass through unchanged (the COALESCE rule of
 * the scalar rewrites): a current install's entities keep their ids, and the
 * map only ever carries re-id'd ARRIVING rows.
 */

import { Database } from "bun:sqlite";
import { JSON_REFERENCE_SITES, type JsonIdPath, type JsonKeyValueMap, type JsonKeyMap, type JsonReferenceSite } from "./backup-json-columns.js";
import { q, type MergeSchemaFacts } from "./backup-merge-analysis.js";
import { keyPredicate, type MergeKeyValue } from "./merge-apply-statements.js";
import { MERGE_FILE_JSON_SITES } from "./merge-file-plan.js";

/** The id map read: the new id for a re-id'd entity of `root`, else the same
 *  id. Backed by the engine's fully seeded map (every re-id lands there
 *  before the first insert). */
export type JsonIdLookup = (root: string, id: string) => string;

export interface JsonRewriteOutcome {
	/** The column text to store: the rewritten document, or the original
	 *  bytes when nothing changed (or the document could not be parsed). */
	readonly text: string;
	/** True when at least one declared value was replaced — only then does
	 *  the caller write the column back. */
	readonly changed: boolean;
	/** False when the stored bytes are not parseable JSON — the caller keeps
	 *  the original bytes and counts the skip. */
	readonly parsed: boolean;
}

/** Rewrite one stored JSON column value through a declared site. */
export function rewriteJsonDocument(raw: unknown, site: JsonReferenceSite, lookup: JsonIdLookup): JsonRewriteOutcome {
	if (typeof raw !== "string") return { text: "", changed: false, parsed: true }; // NULL — nothing stored
	let document: unknown;
	try {
		document = JSON.parse(raw);
	} catch {
		return { text: raw, changed: false, parsed: false };
	}
	let changed = false;
	if (site.paths !== undefined) {
		for (const path of site.paths) {
			applyValuePath(document, path, 0, lookup, () => {
				changed = true;
			});
		}
	}
	if (site.keyMaps !== undefined) {
		for (const keyMap of site.keyMaps) {
			applyKeyMap(document, keyMap, 0, lookup, () => {
				changed = true;
			});
		}
	}
	if (site.keyValueMaps !== undefined) {
		for (const keyValueMap of site.keyValueMaps) {
			applyKeyValueMap(document, keyValueMap, 0, lookup, () => {
				changed = true;
			});
		}
	}
	if (site.legacyBareIdArrayRoot !== undefined && Array.isArray(document)) {
		for (let index = 0; index < document.length; index += 1) {
			const item = document[index];
			if (typeof item !== "string") continue; // typed rows ride the declared paths
			const mapped = lookup(site.legacyBareIdArrayRoot, item);
			if (mapped !== item) {
				document[index] = mapped;
				changed = true;
			}
		}
	}
	if (!changed) return { text: raw, changed: false, parsed: true };
	return { text: JSON.stringify(document), changed: true, parsed: true };
}

// ─── Path walkers (module-private) ───────────────────────────────────────────

/** Walk one declared value path. Segment `[]` walks array items; the final
 *  segment names an object property (or is `[]` when the array items ARE the
 *  ids). String values are rewritten; `null` / non-string values (a filter
 *  ghost's null id, numeric fields) pass untouched. `touch` fires on the
 *  first actual replacement. */
function applyValuePath(container: unknown, path: JsonIdPath, index: number, lookup: JsonIdLookup, touch: () => void): void {
	const segment = path.path[index];
	const last = index === path.path.length - 1;
	if (segment === "[]") {
		if (!Array.isArray(container)) return;
		for (let itemIndex = 0; itemIndex < container.length; itemIndex += 1) {
			const item = container[itemIndex];
			if (last) {
				if (typeof item !== "string") continue;
				const mapped = lookup(path.root, item);
				if (mapped !== item) {
					container[itemIndex] = mapped;
					touch();
				}
				continue;
			}
			applyValuePath(item, path, index + 1, lookup, touch);
		}
		return;
	}
	if (container === null || typeof container !== "object" || Array.isArray(container)) return;
	const record = container as Record<string, unknown>;
	const value = record[segment];
	if (value === undefined) return;
	if (last) {
		if (path.when !== undefined) {
			const discriminator = record[path.when.field];
			if (typeof discriminator !== "string" || !path.when.equals.includes(discriminator)) return;
		}
		if (typeof value !== "string") return;
		const mapped = lookup(path.root, value);
		if (mapped !== value) {
			record[segment] = mapped;
			touch();
		}
		return;
	}
	applyValuePath(value, path, index + 1, lookup, touch);
}

/** Walk to the object at the path and rewrite its KEYS through `root`'s map.
 *  The object is rebuilt in its original entry order (a delete+re-add of a
 *  single renamed key would move it to the end) so the document's key
 *  sequence survives a rename. */
function applyKeyMap(container: unknown, keyMap: JsonKeyMap, index: number, lookup: JsonIdLookup, touch: () => void): void {
	const target = descend(container, keyMap.path, index);
	if (target === null || typeof target !== "object" || Array.isArray(target)) return;
	const record = target as Record<string, unknown>;
	const entries = Object.entries(record);
	const rebuilt: Record<string, unknown> = {};
	let renamed = false;
	for (const [key, value] of entries) {
		const mapped = lookup(keyMap.root, key);
		if (mapped !== key) renamed = true;
		rebuilt[mapped] = value;
	}
	if (!renamed) return;
	for (const key of Object.keys(record)) delete record[key];
	Object.assign(record, rebuilt);
	touch();
}

/** Walk to the object at the path and rewrite BOTH its keys (through
 *  `keyRoot`) and its string values (through `valueRoot`), rebuilt in the
 *  original entry order (see applyKeyMap). */
function applyKeyValueMap(container: unknown, keyValueMap: JsonKeyValueMap, index: number, lookup: JsonIdLookup, touch: () => void): void {
	const target = descend(container, keyValueMap.path, index);
	if (target === null || typeof target !== "object" || Array.isArray(target)) return;
	const record = target as Record<string, unknown>;
	const entries = Object.entries(record);
	const rebuilt: Record<string, unknown> = {};
	let changed = false;
	for (const [key, value] of entries) {
		const mappedKey = lookup(keyValueMap.keyRoot, key);
		const mappedValue = typeof value === "string" ? lookup(keyValueMap.valueRoot, value) : value;
		if (mappedKey !== key || mappedValue !== value) changed = true;
		rebuilt[mappedKey] = mappedValue;
	}
	if (!changed) return;
	for (const key of Object.keys(record)) delete record[key];
	Object.assign(record, rebuilt);
	touch();
}

/** Follow a path's segments down to the target container (the walker entry
 *  for the map shapes, whose paths end before the final object). */
function descend(container: unknown, path: readonly string[], index: number): unknown {
	let current = container;
	for (let i = index; i < path.length; i += 1) {
		const segment = path[i];
		if (segment === "[]") {
			if (!Array.isArray(current)) return null;
			// A map shape's path never fans out over array items (no declared
			// site uses that); the first item is the only meaningful descent.
			current = current[0];
			continue;
		}
		if (current === null || typeof current !== "object" || Array.isArray(current)) return null;
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

// ─── The engine's post-insert pass ───────────────────────────────────────────

/** Index the declared sites by the table their rows sit in (the JSON twin of
 *  the scalar `buildSiteIndex`). */
export function buildJsonSiteIndex(): ReadonlyMap<string, readonly JsonReferenceSite[]> {
	const byTable = new Map<string, JsonReferenceSite[]>();
	for (const site of JSON_REFERENCE_SITES) {
		const list = byTable.get(site.table) ?? [];
		list.push(site);
		byTable.set(site.table, list);
	}
	// RV-9: the file-only content's JSON reference sites — bare id arrays of
	// a FILE root (no DB table); the same walker rewrites them through the
	// engine's id map, seeded by the file plan's re-id seeds.
	for (const fileSite of MERGE_FILE_JSON_SITES) {
		const site: JsonReferenceSite = {
			table: fileSite.table,
			column: fileSite.column,
			paths: [{ path: ["[]"], root: fileSite.root }],
			note: fileSite.note,
		};
		const list = byTable.get(site.table) ?? [];
		list.push(site);
		byTable.set(site.table, list);
	}
	return byTable;
}

/** Per `<table>.<column>` count of unparseable documents carried verbatim —
 *  the engine merges these into its result's `skippedJsonDocuments`. */
export interface JsonSkipCounts {
	readonly skipped: Record<string, number>;
}

const isNullSafeIdentity = (column: string): string => `${q(column)} IS ?`;

/**
 * Rewrite the declared JSON columns of the rows an INSERT..SELECT just put
 * into main. `insertedIdentityRows` are the RETURNING tuples of that insert
 * (each row's post-rewrite identity) — the ONLY rows this function may
 * touch. Returns the unparseable-document counts; the caller reports them.
 */
export function rewriteInsertedJsonColumns(
	db: Database,
	table: string,
	identity: readonly string[],
	insertedIdentityRows: readonly Record<string, unknown>[],
	sites: readonly JsonReferenceSite[],
	lookup: JsonIdLookup,
): JsonSkipCounts {
	const skipped: Record<string, number> = {};
	if (sites.length === 0 || insertedIdentityRows.length === 0) return { skipped };
	const sitesByColumn = new Map<string, JsonReferenceSite[]>();
	for (const site of sites) {
		const list = sitesByColumn.get(site.column) ?? [];
		list.push(site);
		sitesByColumn.set(site.column, list);
	}
	const siteColumns = [...sitesByColumn.keys()];
	const identityPredicate = identity.map(isNullSafeIdentity).join(" AND ");
	for (const identityRow of insertedIdentityRows) {
		// The identity columns are text ids; a non-string RETURNING value has
		// no place in an identity tuple and binds as NULL.
		const identityParams: MergeKeyValue[] = identity.map((column) =>
			typeof identityRow[column] === "string" ? (identityRow[column] as string) : null,
		);
		const row = db
			.query(`SELECT ${siteColumns.map(q).join(", ")} FROM main.${q(table)} WHERE ${identityPredicate}`)
			.get(...identityParams) as Record<string, unknown> | null;
		if (row === null) continue;
		const sets: string[] = [];
		const setParams: MergeKeyValue[] = [];
		for (const [column, columnSites] of sitesByColumn) {
			for (const site of columnSites) {
				const outcome = rewriteJsonDocument(row[column], site, lookup);
				if (!outcome.parsed) {
					const key = `${table}.${column}`;
					skipped[key] = (skipped[key] ?? 0) + 1;
					console.warn(
						`[backup] merge engine: ${key} carries an unparseable JSON document — carried exactly as it came`,
					);
					continue;
				}
				if (outcome.changed) {
					sets.push(`${q(column)} = ?`);
					setParams.push(outcome.text);
				}
			}
		}
		if (sets.length > 0) {
			const params: MergeKeyValue[] = [...setParams, ...identityParams];
			db.query(`UPDATE main.${q(table)} SET ${sets.join(", ")} WHERE ${identityPredicate}`).run(...params);
		}
	}
	return { skipped };
}

/**
 * The «take from backup» root row's fix-up: the overwrite phase (B1) wrote
 * the backup's JSON columns into the root row IN PLACE — under this policy
 * the root id never re-ids, so its unchanged key addresses the row directly.
 * Same rewrite rules, same skip accounting as the inserted-row pass.
 */
export function rewriteJsonForRootRow(
	db: Database,
	rootFacts: MergeSchemaFacts | undefined,
	keyColumns: readonly string[],
	keyValues: readonly MergeKeyValue[],
	sites: readonly JsonReferenceSite[],
	lookup: JsonIdLookup,
): JsonSkipCounts {
	const skipped: Record<string, number> = {};
	if (rootFacts === undefined || sites.length === 0) return { skipped };
	const predicate = keyPredicate(keyColumns, rootFacts.table);
	const row = db
		.query(`SELECT ${sites.map((s) => q(s.column)).join(", ")} FROM main.${q(rootFacts.table)} WHERE ${predicate}`)
		.get(...keyValues) as Record<string, unknown> | null;
	if (row === null) return { skipped };
	const sets: string[] = [];
	const setParams: MergeKeyValue[] = [];
	for (const site of sites) {
		const outcome = rewriteJsonDocument(row[site.column], site, lookup);
		if (!outcome.parsed) {
			const key = `${rootFacts.table}.${site.column}`;
			skipped[key] = (skipped[key] ?? 0) + 1;
			console.warn(
				`[backup] merge engine: ${key} carries an unparseable JSON document — carried exactly as it came`,
			);
			continue;
		}
		if (outcome.changed) {
			sets.push(`${q(site.column)} = ?`);
			setParams.push(outcome.text);
		}
	}
	if (sets.length > 0) {
		const params: MergeKeyValue[] = [...setParams, ...keyValues];
		db.query(`UPDATE main.${q(rootFacts.table)} SET ${sets.join(", ")} WHERE ${predicate}`).run(...params);
	}
	return { skipped };
}
