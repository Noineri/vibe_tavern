/**
 * The merge engine's dependent-rows passes (DATA_BACKUP_RESTORE_PLAN wave 9
 * item 8, RV-8). Extracted into its own module the same way the statement
 * builders, the JSON rewrite and the skip pass were — backup-merge-apply.ts
 * stays under its arch-gate cap by holding the phases, this module the
 * dependent-rows knowledge. The import graph stays one-way (the engine imports
 * this module; the only engine symbol used is the policy TYPE, imported
 * type-only and erased at runtime).
 *
 * The question the module answers: when a merge replaces an entity («take
 * from backup») or gives the backup's copy a fresh identity («keep both»),
 * the rows of OTHER entities that hang on it — identical traces, chat-owned
 * copilot threads, the review rounds bound to those threads — must be carried
 * along or counted, never lost in silence. The review's evidence (area D of
 * the closing review): classification (new/identical/conflict) precedes the
 * replacement, and an identical entity never arrives — so replacing a chat
 * cascade-deletes its identical traces and chat-owned threads and nothing
 * re-inserts them; under «keep both» they survive but stay attached only to
 * the original chat. The owner's rule over the wave: a merge is a repair
 * attempt — an unresolved dependent is counted and skipped, never a reason to
 * refuse the merge.
 *
 * The promotion (planned in the engine's Phase A, before identical rows are
 * excluded): an identical entity that hangs — through a FOREIGN KEY of its
 * family rows — on a parent arriving by replacement or by fresh identity is
 * treated as arriving FOR THE APPLY ONLY, transitively. It then takes the
 * normal path: the same ids after a replacement (the cascade deleted its rows;
 * the ordinary insert restores them), fresh ids with mapped references under
 * «keep both», and the existing insert-time rules and skip verdicts (the
 * engine's B2c) for an entity whose key or references cannot be rewritten.
 * What "hangs on" means, per policy (the parent sets split by BR-12c: a chat
 * arriving THROUGH its branch plan — an addition under every policy, a
 * branch-conflict copy under the two planning policies — seeds exactly its
 * planned rows as triggers under EVERY policy; the deletion simulation and
 * the capture stay for the replaced conflicts only, and a no-op chat neither
 * seeds nor is promoted — the engine's dependentRoots drop it):
 * - «take from backup»: the parent's family rows are deleted and restored
 *   under the SAME ids, and the database's own ON DELETE CASCADE removes the
 *   dependent rows in between. The trigger is therefore the set of rows the
 *   replacement WILL cascade-delete — collected by simulating B1's scoped
 *   family deletions over the pre-deletion state, then following every
 *   CASCADE FK until the fixpoint (chats → branches → threads → rounds …).
 *   Since BR-12a the chat's own seeding comes from the NARROWED delete's
 *   row sets (merge-chat-branch-keep.ts): the branches only the current
 *   side have stay, and a dependent of a kept row is neither captured nor
 *   promoted — the simulation predicts exactly the delete B1 runs, never
 *   the whole-family delete this module was written under.
 *   A dependent pointing at a row that survives (the replaced entity's own
 *   root row never is) is fine as it stands and is NOT promoted.
 * - «keep both»: nothing is deleted, but every arriving parent row (root
 *   row included) is re-created under a fresh id — the trigger is the set of
 *   those row ids, extended by every promoted entity's own rows as the
 *   fixpoint promotes it (a review round bound to an identical-but-promoted
 *   thread follows the thread).
 * - «keep current»: nothing is deleted and no whole-chat conflict arrives —
 *   the only parents that arrive are the branch plans' rows (BR-12b: a chat
 *   whose branch import planned rows carries `ownedRowIds`; BR-12c adds the
 *   addition chats, whose plans carry rows under every policy), so the
 *   triggers are exactly those planned rows; a conflict without a branch plan
 *   does not arrive at all and seeds nothing. A promotion extends the
 *   triggers again, as under «keep both».
 *
 * The traces-omitted keep: when the backup carries no traces, nothing
 * restores the replaced chats' CURRENT traces that the cascade removed. The
 * capture (also from the cascade simulation) records those `prompt_traces`
 * rows before B1 — staged as whole rows in a TEMP table on the destination
 * connection, never a process-side array (CF-1), and read back in row-id
 * batches by the write-back; after the inserts the ones whose owner rows
 * exist in the merged database are written back with their CURRENT content. An
 * owner that is gone with the replaced family leaves the row unwritten —
 * counted, never silent. A nullable FK association whose target is gone is
 * written back NULLed — the schema's own ON DELETE SET NULL outcome for that
 * association, not a guessed substitute; a NOT NULL owner that is gone leaves
 * the row unrestorable (counted).
 *
 * The count: the rows of other entities that the replacement removed, minus
 * those written back or arrived again, per table — captured from the same
 * cascade simulation over content/traces tables only (install-local and
 * singleton rows are not user content; their rebuildable cascades — FTS
 * documents — are not counted). The replaced entities' own family rows are
 * the entity being replaced, never counted.
 *
 * No silent skip anywhere: the engine reports promoted arrivals per root
 * table, written-back trace rows, and the lost remainder in its result; the
 * stager's log line names all three.
 */

import { Database, type SQLQueryBindings } from "bun:sqlite";
import { BACKUP_TABLE_CLASSES, ROOT_ENTITIES, type RootEntityRule } from "./backup-inventory.js";
import { BACKUP_SCHEMA, mergeEntityKeyColumns, q, type MergeSchemaFacts } from "./backup-merge-analysis.js";
import type { MergeConflictPolicy } from "./backup-merge-apply.js";
import { decodeKey, identityColumns, keyPredicate, ownedAttribution, restrictOwnedRows, type MergeKeyValue } from "./merge-apply-statements.js";
import { takeBackupDeletedRowIds } from "./merge-chat-branch-keep.js";

// ─── Constants ───────────────────────────────────────────────────────────────

/** The traces family root whose rows the traces-omitted write-back restores.
 *  The write-back captures whole rows of THIS table only (see the module doc). */
const TRACE_FAMILY_ROOT = "prompt_traces";

/** The TEMP table the capture stages the whole `prompt_traces` rows in
 *  (CF-1: a replaced chat family can hold tens of thousands of trace rows,
 *  and staging them in a JS array held every row in the process's memory for
 *  the merge's whole run). The table lives on the destination connection's
 *  temp database — outside the file, dropped when the connection closes —
 *  so the write-back reads the captured rows back in row-id batches instead
 *  of holding them. Created only when a «take from backup» capture runs. */
const TRACE_CAPTURE_TABLE = "merge_trace_capture";

/** How many captured rows the write-back reads per row-id batch — the read
 *  chunk that keeps `restoreReplacedTraces` memory-flat over any capture
 *  size (the capture's own scans batch by ID_BATCH_SIZE bound parameters). */
const TRACE_READ_BATCH_SIZE = 500;

// ─── Types ───────────────────────────────────────────────────────────────────

/** One entity of the engine's flat arriving list, structurally — the shape
 *  both the owners index and the promotion fixpoint walk. */
export interface AttributedEntity {
	readonly ownedRowIds?: ReadonlyMap<string, readonly string[]>;
	readonly rule: RootEntityRule;
	readonly keyColumns: readonly string[];
	readonly encodedKey: string;
}

/** One classified backup entity of a root (the engine's Phase A keeps ALL
 *  the classifications until the dependent plan has run). "addition" is a
 *  chats-root classification only (BR-12c — the planner's own kind refined
 *  the flagged conflict; it arrives through its plan under every policy). */
export interface ClassifiedArrival {
	readonly ownedRowIds?: ReadonlyMap<string, readonly string[]>;
	readonly classification: "new" | "conflict" | "identical" | "addition";
	readonly encodedKey: string;
}

export interface ClassifiedRootWork {
	readonly rule: RootEntityRule;
	readonly keyColumns: readonly string[];
	readonly classified: readonly ClassifiedArrival[];
}

/** The removed dependent rows of one table: their identity columns (the
 *  table's root-rule identity — primary key, or a keyless root's entity-key
 *  columns) and one value tuple per removed row, in that column order. */
export interface RemovedTableRows {
	readonly identityColumns: readonly string[];
	readonly tuples: readonly MergeKeyValue[][];
}

/** What the replacement is predicted to remove: per-table dependent rows for
 *  the lost count, plus the temp table staging the captured full
 *  `prompt_traces` rows for the traces-omitted write-back (null when no
 *  capture ran — the temp table's own rows are never held in the process). */
export interface ReplacedDependentCapture {
	readonly rows: ReadonlyMap<string, RemovedTableRows>;
	readonly traceCaptureTable: string | null;
}

export interface DependentRowPlan {
	/** Encoded keys promoted per ROOT table — the engine appends them to the
	 *  root's arrivals with the "promoted" classification. */
	readonly promotedByRoot: ReadonlyMap<string, readonly string[]>;
	readonly removed: ReplacedDependentCapture;
}

/** The arriving-row owners index (the engine's B2b): for every arriving
 *  entity, the raw backup identity ids of its family rows → the entity's
 *  index in the flat list. Exported for the engine, which builds the index
 *  over its FINAL list for the skip pass; the promotion builds its own over
 *  the conflict arrivals — one collector, two consumers, never a fork. Raw
 *  ids on purpose: the id map only renames ARRIVING rows, so a mapped id is
 *  always an arriving row's id, while a main-side row keeps its id untouched
 *  (only current content is never rewritten). */
export function collectArrivingOwnersIndex(
	db: Database,
	entities: readonly AttributedEntity[],
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
): ReadonlyMap<string, ReadonlyMap<string, number>> {
	const owners = new Map<string, Map<string, number>>();
	entities.forEach((entity, index) => {
		for (const table of [entity.rule.root, ...entity.rule.owns]) {
			if (table === entity.rule.root && entity.ownedRowIds) continue;
			const tableFacts = byTable.get(table);
			if (tableFacts === undefined) continue;
			const identity = identityColumns(tableFacts, entity.rule, entity.keyColumns);
			if (identity.length !== 1) continue; // junction pks are never FK targets
			const filter = table === entity.rule.root
				? { sql: keyPredicate(entity.keyColumns, table), params: [...decodeKey(entity.encodedKey)] }
				: restrictOwnedRows(ownedAttribution(BACKUP_SCHEMA, table, entity.rule, byTable, entity.keyColumns, decodeKey(entity.encodedKey), table), table, entity.ownedRowIds?.get(table));
			const rows = db
				.query(`SELECT ${q(identity[0])} FROM ${q(BACKUP_SCHEMA)}.${q(table)} WHERE ${filter.sql}`)
				.all(...filter.params) as Record<string, unknown>[];
			let perTable = owners.get(table);
			if (perTable === undefined) {
				perTable = new Map();
				owners.set(table, perTable);
			}
			for (const row of rows) perTable.set(String(row[identity[0]]), index);
		}
	});
	return owners;
}

// ─── The plan (Phase A, read-only, before identical rows are excluded) ───────

/**
 * Plan the dependent rows of one merge run: promote the identical entities
 * that hang on arriving parents (transitively, per policy — see the module
 * doc), and — for «take from backup» — capture the rows the replacement will
 * cascade-remove, including the replaced chats' current trace rows for the
 * traces-omitted write-back. Everything reads only; the engine's write
 * phases and the transaction are untouched.
 */
export function planDependentRows(input: {
	readonly db: Database;
	readonly byTable: ReadonlyMap<string, MergeSchemaFacts>;
	readonly policy: MergeConflictPolicy;
	readonly classifiedRoots: readonly ClassifiedRootWork[];
}): DependentRowPlan {
	// The two disjoint sets of parents the dependents can hang on (BR-12c
	// split of the former single conflict list): a chat arriving THROUGH its
	// branch plan seeds exactly its planned rows as triggers — an addition
	// under every policy, a branch-conflict copy under «keep both» and «keep
	// current» (BR-12b's rule, generalized to every policy) — while every
	// other conflict is replaced or arrived whole and stays policy-specific
	// below. A no-op chat (BR-12c) has no plan with rows and is classified
	// identical besides: the engine's dependentRoots drop it altogether, so
	// it neither seeds nor is promoted.
	const importingChats: AttributedEntity[] = [];
	const replacedEntities: AttributedEntity[] = [];
	for (const work of input.classifiedRoots) {
		for (const item of work.classified) {
			const plannedRows = item.ownedRowIds;
			const hasPlannedRows = plannedRows !== undefined && [...plannedRows.values()].some((ids) => ids.length > 0);
			if (work.rule.root === "chats" && hasPlannedRows) {
				importingChats.push({ rule: work.rule, keyColumns: work.keyColumns, encodedKey: item.encodedKey, ownedRowIds: plannedRows });
			} else if (item.classification === "conflict") {
				replacedEntities.push({ rule: work.rule, keyColumns: work.keyColumns, encodedKey: item.encodedKey, ownedRowIds: item.ownedRowIds });
			}
		}
	}
	if (replacedEntities.length === 0 && importingChats.length === 0) return emptyPlan();

	// The trigger sets: the row ids a dependent's FK value is checked against.
	// `extendTriggers` answers whether it ADDED anything — the promotion
	// fixpoint's re-check scheduling rides that signal (a keep-both promotion
	// whose family ids were all already triggers re-opens no candidate).
	const triggers = new Map<string, Set<string>>();
	const extendTriggers = (table: string, ids: readonly string[]): boolean => {
		if (ids.length === 0) return false;
		let perTable = triggers.get(table);
		if (perTable === undefined) {
			perTable = new Set();
			triggers.set(table, perTable);
		}
		let added = false;
		for (const id of ids) {
			if (!perTable.has(id)) {
				perTable.add(id);
				added = true;
			}
		}
		return added;
	};
	// The importing chats' planned rows are triggers under EVERY policy
	// (BR-12c — the generalization of BR-12b's rule; the deletion simulation
	// and the capture below stay for the replaced conflicts only).
	for (const chat of importingChats) {
		for (const [table, ids] of chat.ownedRowIds ?? []) extendTriggers(table, ids);
	}
	// «take from backup»: simulate B1's deletions and the database's own
	// ON DELETE CASCADE over the pre-deletion state — the simulation's output
	// IS both the promotion trigger and the removed-rows capture.
	let cascadeDeleted: ReadonlyMap<string, ReadonlySet<string>> = new Map();
	if (input.policy === "take-backup") {
		cascadeDeleted = collectCascadeDeletedRowIds(input.db, input.byTable, replacedEntities);
		for (const [table, ids] of cascadeDeleted) extendTriggers(table, [...ids]);
	} else {
		// «keep both»: every arriving conflict row (root row included) is
		// re-created under a fresh id — its backup id is the trigger.
		// «keep current» (BR-12b): only the branch plans arrive — a chat whose
		// plan carried rows already seeded above; any other conflict does not
		// arrive at all under this policy and seeds nothing.
		for (const entity of replacedEntities) {
			if (entity.ownedRowIds) {
				for (const [table, ids] of entity.ownedRowIds) extendTriggers(table, ids);
			} else if (input.policy === "keep-both") {
				collectFamilyRowIds(input.db, BACKUP_SCHEMA, entity, input.byTable, extendTriggers);
			}
		}
	}

	// The promotion fixpoint: promote identical entities hanging on a trigger;
	// under «keep both» and «keep current»'s branch imports (BR-12b) each
	// promotion extends the triggers by the promoted entity's own rows (a
	// dependent-of-a-dependent follows transitively — a review round bound to
	// an identical-but-promoted thread). Under «take from backup» no
	// extension is needed: the simulation already holds every
	// row the cascade will remove, the promoted entity's deleted rows among
	// them, and a dependent of a SURVIVING promoted row resolves as it stands.
	//
	// The work-list shape (CF-1, the quadratic-scan fix): membership is a SET
	// per root (the former per-item `Array.includes` rescan made every pass
	// O(identical × promoted)), and a candidate whose check already failed is
	// re-checked only when the trigger sets have GROWN since — a pass that
	// promotes nothing therefore ends the fixpoint instead of re-running every
	// entity's FK queries once more per pass. The verdict is unchanged: an
	// entity is promoted exactly when its family FK hits the trigger sets at
	// some point, and a keep-both promotion re-opens every unresolved
	// candidate by bumping the trigger version.
	const promotedByRoot = new Map<string, Set<string>>();
	let triggerVersion = 1;
	// Candidates start unchecked (-1 < every version), so the first pass runs
	// every identical entity exactly once.
	let pending: { readonly work: ClassifiedRootWork; readonly encodedKey: string; checkedAtVersion: number }[] = [];
	for (const work of input.classifiedRoots) {
		for (const item of work.classified) {
			if (item.classification === "identical") pending.push({ work, encodedKey: item.encodedKey, checkedAtVersion: -1 });
		}
	}
	while (pending.length > 0) {
		const versionAtPassStart = triggerVersion;
		const pendingAtPassStart = pending.length;
		const stillPending: typeof pending = [];
		for (const candidate of pending) {
			if (candidate.checkedAtVersion === triggerVersion) {
				// Nothing grew since this candidate's failed check — deciding it
				// again would answer the same. It waits for the next growth.
				stillPending.push(candidate);
				continue;
			}
			const entity: AttributedEntity = { rule: candidate.work.rule, keyColumns: candidate.work.keyColumns, encodedKey: candidate.encodedKey };
			if (!entityHangsOnTriggers(input.db, entity, input.byTable, triggers)) {
				candidate.checkedAtVersion = triggerVersion;
				stillPending.push(candidate);
				continue;
			}
			let promoted = promotedByRoot.get(candidate.work.rule.root);
			if (promoted === undefined) {
				promoted = new Set();
				promotedByRoot.set(candidate.work.rule.root, promoted);
			}
			promoted.add(candidate.encodedKey);
			// «keep both» and «keep current»'s branch imports (BR-12b) alike:
			// each promotion extends the triggers by the promoted entity's own
			// rows (a dependent-of-a-dependent follows transitively). Under
			// «take from backup» no extension is needed — the simulation
			// already holds every row the cascade will remove.
			if (input.policy !== "take-backup" && collectFamilyRowIds(input.db, BACKUP_SCHEMA, entity, input.byTable, extendTriggers)) {
				triggerVersion += 1;
			}
		}
		// The fixpoint: a pass that promoted nobody (nothing left the list) and
		// grew the triggers not at all decides no further candidate — every
		// remaining one failed at the current version and no growth will come.
		if (triggerVersion === versionAtPassStart && stillPending.length === pendingAtPassStart) break;
		pending = stillPending;
	}

	const removed = input.policy === "take-backup"
		? captureReplacedDependentRows(input.db, input.byTable, replacedEntities, cascadeDeleted)
		: emptyRemoved();
	return {
		promotedByRoot: new Map<string, readonly string[]>([...promotedByRoot].map(([root, keys]) => [root, [...keys]])),
		removed,
	};
}

/** True when any FOREIGN KEY value of the entity's family rows sits in the
 *  trigger set of its target table — the entity hangs on a parent that
 *  arrives by replacement or fresh identity. Read from the BACKUP side: the
 *  triggers are raw pre-merge ids, and an identical entity's rows carry the
 *  same ids both sides. FK-less pointers are deliberately not resolved here —
 *  they are dangling-tolerant by design (the skip pass's own rule). */
function entityHangsOnTriggers(
	db: Database,
	entity: AttributedEntity,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	triggers: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
	const keyValues = decodeKey(entity.encodedKey);
	for (const table of [entity.rule.root, ...entity.rule.owns]) {
		const tableFacts = byTable.get(table);
		if (tableFacts === undefined) continue;
		const fkTargets = new Map(tableFacts.foreignKeys.map((fk) => [fk.column, fk.targetTable]));
		if (fkTargets.size === 0) continue;
		const filter = table === entity.rule.root
			? { sql: keyPredicate(entity.keyColumns, "meS"), params: [...keyValues] }
			: ownedAttribution(BACKUP_SCHEMA, table, entity.rule, byTable, entity.keyColumns, keyValues, "meS");
		const fkColumns = [...fkTargets.keys()];
		const rows = db
			.query(`SELECT ${fkColumns.map(q).join(", ")} FROM ${q(BACKUP_SCHEMA)}.${q(table)} AS meS WHERE ${filter.sql}`)
			.all(...filter.params) as Record<string, unknown>[];
		for (const row of rows) {
			for (const column of fkColumns) {
				const value = row[column];
				if (value === null || value === undefined) continue;
				if (triggers.get(fkTargets.get(column)!)?.has(String(value)) === true) return true;
			}
		}
	}
	return false;
}

/** Visit the single-column primary-key id of every family row of `entity`
 *  (root row included) in the given schema — the ids the entity owns and its
 *  own rows can be referenced by. Answers whether ANY visit added an id the
 *  visitor had not seen (the promotion fixpoint's re-check signal). Tables
 *  without a single-column primary key (junction tables, keyless roots —
 *  nothing references a keyless root by id today) contribute nothing. */
function collectFamilyRowIds(
	db: Database,
	schema: string,
	entity: AttributedEntity,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	visit: (table: string, ids: readonly string[]) => boolean,
): boolean {
	let added = false;
	const keyValues = decodeKey(entity.encodedKey);
	for (const table of [entity.rule.root, ...entity.rule.owns]) {
		const tableFacts = byTable.get(table);
		if (tableFacts === undefined || tableFacts.primaryKeys.length !== 1) continue;
		const pk = tableFacts.primaryKeys[0];
		const filter = table === entity.rule.root
			? { sql: keyPredicate(entity.keyColumns, table), params: [...keyValues] }
			: ownedAttribution(schema, table, entity.rule, byTable, entity.keyColumns, keyValues, table);
		const rows = db
			.query(`SELECT ${q(pk)} FROM ${q(schema)}.${q(table)} AS ${q(table)} WHERE ${filter.sql}`)
			.all(...filter.params) as Record<string, unknown>[];
		if (visit(table, rows.map((row) => String(row[pk])))) added = true;
	}
	return added;
}

/**
 * Simulate the «take from backup» deletions over the pre-deletion state:
 * seed the replaced families' own rows (every family table except the root —
 * exactly what B1's scoped delete removes), then follow every CASCADE FK
 * until the fixpoint — the row sets the database's own ON DELETE CASCADE
 * will have removed once B1 runs (chat branches → the traces, chat-owned
 * threads and branch plans bound to them → the review rounds bound to those
 * threads). Id tracking needs a single-column primary key; a table without
 * one cannot be a tracked cascade source (nothing references such a table by
 * id — the analysis's own key rules), while the capture below still reports
 * its removed rows through their FKs.
 */
function collectCascadeDeletedRowIds(
	db: Database,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	conflictEntities: readonly AttributedEntity[],
): ReadonlyMap<string, ReadonlySet<string>> {
	const deleted = new Map<string, Set<string>>();
	const addDeleted = (table: string, ids: readonly string[]): boolean => {
		if (ids.length === 0) return false;
		let perTable = deleted.get(table);
		if (perTable === undefined) {
			perTable = new Set();
			deleted.set(table, perTable);
		}
		let added = false;
		for (const id of ids) {
			if (!perTable.has(id)) {
				perTable.add(id);
				added = true;
			}
		}
		return added;
	};
	for (const entity of conflictEntities) {
		const keyValues = decodeKey(entity.encodedKey);
		if (entity.rule.root === "chats") {
			// BR-12a: the chat's delete is the NARROWED one — the branches only
			// the current side have stay, so the whole-family seeds this
			// simulation was written under would lie. The chat's per-table
			// seeds come from the SAME prediction B1 deletes with (one
			// derivation, merge-chat-branch-keep.ts); every other rule keeps
			// the whole-family seeding below.
			for (const [table, ids] of takeBackupDeletedRowIds(db, entity.rule, byTable, entity.keyColumns, keyValues)) addDeleted(table, ids);
			continue;
		}
		for (const table of entity.rule.owns) {
			const tableFacts = byTable.get(table);
			if (tableFacts === undefined || tableFacts.primaryKeys.length !== 1) continue;
			const pk = tableFacts.primaryKeys[0];
			const filter = ownedAttribution("main", table, entity.rule, byTable, entity.keyColumns, keyValues, table);
			const rows = db
				.query(`SELECT ${q(pk)} FROM main.${q(table)} AS ${q(table)} WHERE ${filter.sql}`)
				.all(...filter.params) as Record<string, unknown>[];
			addDeleted(table, rows.map((row) => String(row[pk])));
		}
	}
	let progressed = true;
	while (progressed) {
		progressed = false;
		for (const facts of byTable.values()) {
			if (facts.primaryKeys.length !== 1) continue;
			const pk = facts.primaryKeys[0];
			for (const fk of facts.foreignKeys) {
				if (fk.onDelete !== "CASCADE") continue;
				const targets = deleted.get(fk.targetTable);
				if (targets === undefined || targets.size === 0) continue;
				const targetFacts = byTable.get(fk.targetTable)!;
				// The cascade compares the deleted target ids against this FK's
				// referenced column — only a plain reference to the tracked
				// target's (single-column) primary key can be simulated.
				const referenced = fk.to ?? targetFacts.primaryKeys[0];
				if (referenced !== targetFacts.primaryKeys[0]) continue;
				const rows = queryIdSetBatches(db, targets, (inList) => `SELECT ${q(pk)} FROM main.${q(facts.table)} WHERE ${q(fk.column)} IN (${inList})`);
				if (addDeleted(facts.table, rows.map((row) => String(row[pk])))) progressed = true;
			}
		}
	}
	return deleted;
}

// ─── The removed-rows capture (Phase A, read-only) ───────────────────────────

/** The id-set membership scans run in batches of this many bound parameters —
 *  a replaced chat family can hold tens of thousands of rows, and an oversized
 *  IN-list would refuse the merge at the SQL variable limit. Never a refusal
 *  (the owner's rule): the batches keep every scan runnable at any size. */
const ID_BATCH_SIZE = 500;

/** Run one `SELECT` whose WHERE carries `?`-placeholders for a chunk of the
 *  id set, over all chunks of the set. `selectFor` receives the placeholder
 *  list per batch and must use exactly those placeholders. */
function queryIdSetBatches(
	db: Database,
	targets: ReadonlySet<string>,
	selectFor: (inList: string) => string,
): Record<string, unknown>[] {
	const rows: Record<string, unknown>[] = [];
	const ids = [...targets];
	for (let index = 0; index < ids.length; index += ID_BATCH_SIZE) {
		const batch = ids.slice(index, index + ID_BATCH_SIZE);
		const batchRows = db
			.query(selectFor(batch.map(() => "?").join(", ")))
			.all(...batch) as Record<string, unknown>[];
		rows.push(...batchRows);
	}
	return rows;
}

/** Map every family table to its OWN root rule (root and owned tables alike)
 *  — the identity a removed row is tracked by. */
function buildRuleByTable(): ReadonlyMap<string, RootEntityRule> {
	const byTable = new Map<string, RootEntityRule>();
	for (const rule of ROOT_ENTITIES) {
		byTable.set(rule.root, rule);
		for (const owned of rule.owns) byTable.set(owned, rule);
	}
	return byTable;
}

/**
 * Capture what the replacement removes, for the count and the traces-omitted
 * write-back: one hop from the simulated cascade-deleted sets — every
 * content/traces table with a CASCADE FK into a deleted target. Install-local
 * and singleton rows are not user content; their rebuildable cascades (FTS
 * documents) are not counted. The replaced entities' OWN rows are excluded —
 * by identity, not by table: the replaced entity's family rows are the entity
 * being replaced (a current-only message goes with its chat by the policy's
 * own meaning), while OTHER rows of the same table hang on the replacement
 * from outside and are exactly the count's subject (an arriving conflict
 * trace's row sits in `prompt_traces` beside the traces of the replaced chat
 * that have no arriving entity of their own). The `prompt_traces` rows are
 * additionally captured WHOLE — the traces-omitted write-back restores them
 * by their own values.
 */
function captureReplacedDependentRows(
	db: Database,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	conflictEntities: readonly AttributedEntity[],
	cascadeDeleted: ReadonlyMap<string, ReadonlySet<string>>,
): ReplacedDependentCapture {
	const ruleByTable = buildRuleByTable();
	// The replaced entities' own row identities, per table (the identity-tuple
	// JSON of every family row a conflict entity owns — root row included).
	const ownIdentities = new Map<string, Set<string>>();
	for (const entity of conflictEntities) {
		const keyValues = decodeKey(entity.encodedKey);
		for (const table of [entity.rule.root, ...entity.rule.owns]) {
			const facts = byTable.get(table);
			const rule = ruleByTable.get(table);
			if (facts === undefined || rule === undefined) continue;
			const identity = identityColumns(facts, rule, mergeEntityKeyColumns(byTable.get(rule.root)!));
			const filter = table === entity.rule.root
				? { sql: keyPredicate(entity.keyColumns, table), params: [...keyValues] }
				: ownedAttribution("main", table, entity.rule, byTable, entity.keyColumns, keyValues, table);
			const ownRows = db
				.query(`SELECT ${identity.map(q).join(", ")} FROM main.${q(table)} AS ${q(table)} WHERE ${filter.sql}`)
				.all(...filter.params) as Record<string, unknown>[];
			for (const row of ownRows) {
				const key = JSON.stringify(identity.map((column) => (row[column] === null ? null : String(row[column]))));
				let perTable = ownIdentities.get(table);
				if (perTable === undefined) {
					perTable = new Set();
					ownIdentities.set(table, perTable);
				}
				perTable.add(key);
			}
		}
	}
	const isOwnRow = (table: string, key: string): boolean => ownIdentities.get(table)?.has(key) === true;
	// The whole-row capture's TEMP staging (CF-1): the captured trace rows
	// live in the connection's temp database, never in a process-side array —
	// the write-back (B5) reads them back in row-id batches. The clone carries
	// the column names/order only (CREATE TABLE AS keeps no constraints), so
	// the staged rows re-insert into main exactly as they were bound here.
	const traceFacts = byTable.get(TRACE_FAMILY_ROOT);
	let traceCaptured = false;
	if (traceFacts !== undefined && traceFacts.primaryKeys.length === 1) {
		db.exec(`CREATE TEMP TABLE ${q(TRACE_CAPTURE_TABLE)} AS SELECT * FROM main.${q(TRACE_FAMILY_ROOT)} WHERE 0`);
		traceCaptured = true;
	}
	// The mutable builder for the readonly capture shape (a mutable tuple array
	// assigns into the readonly field — array covariance).
	const rows = new Map<string, { readonly identityColumns: readonly string[]; readonly tuples: MergeKeyValue[][] }>();
	for (const [table, tableClass] of Object.entries(BACKUP_TABLE_CLASSES)) {
		if (tableClass !== "content" && tableClass !== "traces") continue;
		const facts = byTable.get(table);
		const rule = ruleByTable.get(table);
		if (facts === undefined || rule === undefined) continue;
		const identity = identityColumns(facts, rule, mergeEntityKeyColumns(byTable.get(rule.root)!));
		const seenTuples = new Set<string>();
		const isTraceFamilyTable = table === TRACE_FAMILY_ROOT;
		for (const fk of facts.foreignKeys) {
			if (fk.onDelete !== "CASCADE") continue;
			const targets = cascadeDeleted.get(fk.targetTable);
			if (targets === undefined || targets.size === 0) continue;
			const targetFacts = byTable.get(fk.targetTable)!;
			const referenced = fk.to ?? targetFacts.primaryKeys[0];
			if (referenced !== targetFacts.primaryKeys[0]) continue; // not a pk reference — not simulated
			if (isTraceFamilyTable && traceCaptured) {
				// Whole rows for the write-back, staged per batch into the temp
				// table — deduped by the row id (a removed trace usually matches
				// through more than one of its FK columns) and excluding the
				// replaced entities' own rows, exactly as the former JS array
				// did; the batch keeps only one scan's rows in the process.
				const captureColumns = facts.columns;
				const capturePlaceholders = captureColumns.map(() => "?").join(", ");
				const ids = [...targets];
				for (let index = 0; index < ids.length; index += ID_BATCH_SIZE) {
					const batch = ids.slice(index, index + ID_BATCH_SIZE);
					const batchRows = db
						.query(`SELECT * FROM main.${q(table)} WHERE ${q(fk.column)} IN (${batch.map(() => "?").join(", ")})`)
						.all(...batch) as Record<string, unknown>[];
					for (const row of batchRows) {
						const id = String(row[identity[0]]);
						if (seenTuples.has(`row:${id}`) || isOwnRow(table, JSON.stringify([id]))) continue;
						seenTuples.add(`row:${id}`);
						// The captured values are the row's own column values read
						// straight out of main (text ids, numbers, payload blobs,
						// nulls) — bound into the staging as such.
						const binds: SQLQueryBindings[] = captureColumns.map((c) => (row[c] ?? null) as SQLQueryBindings);
						db.query(`INSERT INTO ${q(TRACE_CAPTURE_TABLE)} VALUES (${capturePlaceholders})`).run(...binds);
					}
				}
			}
			const tupleRows = queryIdSetBatches(db, targets, (inList) => `SELECT ${identity.map(q).join(", ")} FROM main.${q(table)} WHERE ${q(fk.column)} IN (${inList})`);
			for (const tupleRow of tupleRows) {
				const tuple = identity.map((column) => (tupleRow[column] === null ? null : String(tupleRow[column])));
				const key = JSON.stringify(tuple);
				if (seenTuples.has(key) || isOwnRow(table, key)) continue;
				seenTuples.add(key);
				let bucket = rows.get(table);
				if (bucket === undefined) {
					bucket = { identityColumns: identity, tuples: [] };
					rows.set(table, bucket);
				}
				bucket.tuples.push(tuple);
			}
		}
	}
	return { rows, traceCaptureTable: traceCaptured ? TRACE_CAPTURE_TABLE : null };
}

/** The capture's empty shape — no capture ran (no temp table exists). */
function emptyRemoved(): ReplacedDependentCapture {
	return { rows: new Map<string, RemovedTableRows>(), traceCaptureTable: null };
}

/** The plan's empty shape — «keep current», or a run with no conflicts. */
function emptyPlan(): DependentRowPlan {
	return { promotedByRoot: new Map(), removed: emptyRemoved() };
}

// ─── The write phases' companions (inside the engine's transaction) ──────────

/**
 * The traces-omitted keep: write back the captured current-install trace rows
 * of the replaced chats, whose owner rows exist in the merged database. The rows
 * are read back from the capture's TEMP table in row-id batches (CF-1: the
 * capture is never materialized in the process — the batch is the only set of
 * rows held at once). One FK column at a time: a target that exists keeps the
 * value; a SET NULL target that is gone nulls the value (the schema's own
 * deletion outcome for that association); any other missing owner — a NOT
 * NULL chat/branch/message the replacement took with it — leaves the row
 * unrestorable (the lost count reports it). A row whose id is already present
 * is left alone (it arrived again through the normal phases). Returns the
 * per-table written-back count.
 */
export function restoreReplacedTraces(
	db: Database,
	traceCaptureTable: string,
	traceFacts: MergeSchemaFacts,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
): Record<string, number> {
	const restored: Record<string, number> = {};
	const fkByColumn = new Map(traceFacts.foreignKeys.map((fk) => [fk.column, fk]));
	// The trace rows' own identity — the traces root is id-keyed (single-column
	// primary key), so the id column writes the NOT EXISTS guard.
	const idColumn = traceFacts.primaryKeys[0];
	if (idColumn === undefined) return restored;
	const columns = traceFacts.columns;
	const insertSql = `INSERT INTO main.${q(traceFacts.table)} (${columns.map(q).join(", ")}) SELECT ${columns.map((c) => `? AS ${q(c)}`).join(", ")} WHERE NOT EXISTS (SELECT 1 FROM main.${q(traceFacts.table)} WHERE ${q(idColumn)} = ?)`;
	let lastRowId = 0;
	for (;;) {
		const batch = db
			.query(`SELECT rowid AS vt_rowid, * FROM temp.${q(traceCaptureTable)} WHERE rowid > ? ORDER BY rowid LIMIT ?`)
			.all(lastRowId, TRACE_READ_BATCH_SIZE) as Record<string, unknown>[];
		if (batch.length === 0) break;
		for (const row of batch) {
			lastRowId = Number(row.vt_rowid);
			const values: Record<string, unknown> = { ...row };
			let restorable = true;
			for (const [column, fk] of fkByColumn) {
				const value = values[column];
				if (value === null || value === undefined) continue;
				const targetFacts = byTable.get(fk.targetTable);
				if (targetFacts === undefined || targetFacts.primaryKeys.length !== 1) {
					restorable = false;
					break;
				}
				const exists = db
					.query(`SELECT 1 FROM main.${q(fk.targetTable)} WHERE ${q(fk.to ?? targetFacts.primaryKeys[0])} = ? LIMIT 1`)
					.get(String(value)) !== null;
				if (exists) continue;
				if (fk.onDelete === "SET NULL") {
					values[column] = null; // the association the schema itself drops on deletion
					continue;
				}
				restorable = false;
				break;
			}
			if (!restorable) continue;
			// The captured values are the row's own column values read straight
			// out of main (text ids, numbers, payload blobs, nulls) — bound back
			// as such.
			const bindValues: SQLQueryBindings[] = columns.map((c) => (values[c] ?? null) as SQLQueryBindings);
			const inserted = db.query(insertSql).run(...bindValues, String(row[idColumn]));
			if (inserted.changes > 0) {
				restored[traceFacts.table] = (restored[traceFacts.table] ?? 0) + 1;
			}
		}
		if (batch.length < TRACE_READ_BATCH_SIZE) break;
	}
	return restored;
}

/**
 * The lost-dependent-rows count: of every captured removed row, the ones that
 * neither arrived again nor were written back — per table. Present rows (by
 * the table's own identity, null-safe `IS` predicates) are restored rows;
 * absent rows are the count's remainder — the replacement's cost, named in
 * the result instead of lost in silence.
 */
export function countLostDependentRows(db: Database, removed: ReplacedDependentCapture): Record<string, number> {
	const lost: Record<string, number> = {};
	for (const [table, capture] of removed.rows) {
		const predicate = capture.identityColumns.map((column) => `${q(column)} IS ?`).join(" AND ");
		for (const tuple of capture.tuples) {
			// bun's get() answers null (not undefined) when no row matches.
			const present = db
				.query(`SELECT 1 FROM main.${q(table)} WHERE ${predicate} LIMIT 1`)
				.get(...tuple) !== null;
			if (!present) lost[table] = (lost[table] ?? 0) + 1;
		}
	}
	return lost;
}
