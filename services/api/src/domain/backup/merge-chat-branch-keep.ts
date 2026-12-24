/**
 * The «take from backup» branch keep (BR-12a — the plan's follow-up
 * "Branch-aware chat merge"): under «take from backup» a conflicting chat
 * keeps every branch that exists only on the current side — absence from an
 * archive is not a deletion request — together with its messages, their
 * variants and everything else the schema's cascade chains hang on the
 * branch. Only what the backup also has is replaced by the backup's version.
 *
 * The ONE derivation the two write-side consumers share is the question
 * "which of the chat's family rows does the replacement remove": B1's
 * narrowed delete ({@link deleteChatFamilyRowsKeepingBranches}) and the
 * dependent plan's cascade simulation (merge-apply-dependents.ts seeds from
 * {@link takeBackupDeletedRowIds}) must answer it identically, or the
 * simulation would predict a delete that no longer happens (its whole-family
 * assumption predates BR-12a). The kept rows are read with `ownedAttribution`
 * at the BRANCH rule — the same call `branchFamilies`
 * (merge-chat-branches.ts) reads a single branch's rows with; this module
 * never derives what a branch owns a second time.
 *
 * The one case a keep cannot survive: a kept branch whose fork anchor
 * (`chat_branches.forked_from_message_id`) stands in a parent the backup
 * REPLACES, and the backup's version of that parent does not carry the
 * anchor's message. Keeping the branch whole is impossible — deleting it to
 * make the merge pass, or re-parenting it, are refusals of the honest
 * outcome — so the merge refuses BEFORE anything is written
 * ({@link applyTakeBackupDeletes}), naming the branch. A kept branch whose
 * parent is itself kept needs no check (the parent's rows stay); a kept
 * branch anchored in a replaced parent WITH the anchor present keeps its
 * anchor by id (the backup's rows carry the same ids under this policy).
 * The refusal's sentence and its stable code are the supervisor's reading
 * of BR-12a (the packet's verbatim texts), never an owner ruling.
 */

import { Database } from "bun:sqlite";
import type { RootEntityRule } from "./backup-inventory.js";
import { BACKUP_SCHEMA, cascadeChains, q, type MergeSchemaFacts } from "./backup-merge-analysis.js";
import { deleteFamilyRows, decodeKey, orderedFamilyTables, ownedAttribution, updateRootRow, type ArrivingEntity, type AttributedFilter, type MergeKeyValue, type RootWork } from "./merge-apply-statements.js";
import { unprocessable, type DomainError } from "../../shared/errors.js";

// ─── The kept branches ───────────────────────────────────────────────────────

/** One branch of a conflicting chat that the backup does not have — the
 *  branch the narrowed delete keeps, with the anchor facts the refusal
 *  reads. */
export interface KeptChatBranch {
	readonly id: string;
	readonly label: string;
	readonly parentBranchId: string | null;
	readonly forkedFromMessageId: string | null;
}

export interface KeptChatBranches {
	readonly ids: ReadonlySet<string>;
	readonly list: readonly KeptChatBranch[];
}

/** The branches of one conflicting chat that exist only on the current side:
 *  the ids in `main.chat_branches` for the chat that are not in the backup
 *  side's `chat_branches` for it. */
function keptChatBranches(db: Database, chatId: string): KeptChatBranches {
	const rows = db
		.query<{ id: string; label: string; parent_branch_id: string | null; forked_from_message_id: string | null }, [string, string]>(
			`SELECT id, label, parent_branch_id, forked_from_message_id FROM main.chat_branches WHERE chat_id IS ? AND id NOT IN (SELECT id FROM ${q(BACKUP_SCHEMA)}.chat_branches WHERE chat_id IS ?) ORDER BY id`,
		)
		.all(chatId, chatId);
	return {
		ids: new Set(rows.map((row) => row.id)),
		list: rows.map((row) => ({ id: row.id, label: row.label, parentBranchId: row.parent_branch_id, forkedFromMessageId: row.forked_from_message_id })),
	};
}

/** The chats rule's entity key IS the chat id — every consumer of this
 *  module keys off it. A different key shape is a schema fact this module
 *  refuses to guess around. */
function chatIdOf(keyColumns: readonly string[], keyValues: readonly MergeKeyValue[]): string {
	const index = keyColumns.indexOf("id");
	const value = index >= 0 ? keyValues[index] : undefined;
	if (typeof value !== "string") throw new Error(`The merge engine cannot read a chat id from the key ${JSON.stringify(keyColumns)}.`);
	return value;
}

// ─── The anchor refusal ──────────────────────────────────────────────────────

/**
 * The one refusal a keep cannot avoid: a kept branch with a fork anchor
 * whose parent branch the backup ALSO has, where the backup's rows of that
 * parent do not carry the anchor's message. The replacement would delete
 * the anchor and leave the kept branch dangling, so the merge refuses
 * before anything is written. Null when every kept branch's anchor
 * survives. The sentence and the code's name are the supervisor's reading
 * of BR-12a; the client maps the code to the sentence that names the two
 * ways out ("Keep both", or delete that branch first).
 */
function keptBranchAnchorRefusal(db: Database, kept: KeptChatBranches): DomainError | null {
	for (const branch of kept.list) {
		if (branch.forkedFromMessageId === null) continue;
		// A kept branch whose parent is itself kept needs no check — the
		// parent's rows (the anchor among them) stay untouched.
		if (branch.parentBranchId === null || kept.ids.has(branch.parentBranchId)) continue;
		const anchor = db
			.query(`SELECT 1 FROM ${q(BACKUP_SCHEMA)}.messages WHERE id IS ? AND branch_id IS ? LIMIT 1`)
			.get(branch.forkedFromMessageId, branch.parentBranchId);
		if (anchor !== null) continue;
		return unprocessable(
			"The merge was not started: a branch that exists only here forks from a message the backup's version of its branch does not have.",
			{ reason: "merge_branch_anchor_lost", branch: branch.label },
		);
	}
	return null;
}

/**
 * The pre-write refusal walk over the engine's flat arriving list: every
 * conflicting CHAT's kept branches have their anchors checked against the
 * backup's rows of their replaced parents; the FIRST branch whose anchor
 * the replacement would delete refuses the merge. Null when every kept
 * branch's anchor survives. Runs BEFORE B1's first write — when it throws,
 * nothing has been written and the engine's ROLLBACK is the same
 * empty-handed return as any pre-write throw.
 */
function keptChatAnchorRefusal(db: Database, entities: readonly ArrivingEntity[]): DomainError | null {
	for (const entity of entities) {
		if (entity.work.rule.root !== "chats" || entity.arrival.classification !== "conflict") continue;
		const [chatId] = decodeKey(entity.arrival.encodedKey);
		if (typeof chatId !== "string") continue;
		const refusal = keptBranchAnchorRefusal(db, keptChatBranches(db, chatId));
		if (refusal !== null) return refusal;
	}
	return null;
}

// ─── The narrowed delete ─────────────────────────────────────────────────────

/**
 * The branch-scoped filter of one owned table: the rows attributed to any
 * kept branch, built on `ownedAttribution` at the branch rule (the same call
 * `branchFamilies` reads a single branch's rows with). Null when the table
 * has no cascade chain to `chat_branches` — a chat-wide row keeps the
 * whole-family delete. The branch table itself is its own rows.
 */
function keepFilter(
	table: string,
	rule: RootEntityRule,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	kept: KeptChatBranches,
	outerCorrelation: string,
): AttributedFilter | null {
	const ids = [...kept.ids];
	if (table === "chat_branches") {
		return { sql: `${q(outerCorrelation)}.${q("id")} IN (SELECT value FROM json_each(?))`, params: [JSON.stringify(ids)] };
	}
	const family = new Set<string>([rule.root, ...rule.owns]);
	if (cascadeChains(table, "chat_branches", family, byTable).length === 0) return null;
	const branchRule: RootEntityRule = { ...rule, root: "chat_branches" };
	const parts: string[] = [];
	const params: MergeKeyValue[] = [];
	for (const id of ids) {
		const filter = ownedAttribution("main", table, branchRule, byTable, ["id"], [id], outerCorrelation);
		parts.push(`(${filter.sql})`);
		params.push(...filter.params);
	}
	return { sql: parts.join(" OR "), params };
}

/**
 * B1's delete for a conflicting CHAT under «take from backup»: today's
 * scoped family delete, narrowed by the kept branches — for every owned
 * table with a cascade chain to `chat_branches`, a row attributed to a
 * current-only branch is NOT deleted. Chat-wide tables (no chain) keep
 * today's delete; with no kept branches at all this IS
 * {@link deleteFamilyRows}. Children before parents (deepest chains first),
 * never the root row.
 */
function deleteChatFamilyRowsKeepingBranches(
	db: Database,
	rule: RootEntityRule,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	keyColumns: readonly string[],
	keyValues: readonly MergeKeyValue[],
): void {
	const kept = keptChatBranches(db, chatIdOf(keyColumns, keyValues));
	if (kept.ids.size === 0) {
		deleteFamilyRows(db, rule, byTable, keyColumns, keyValues);
		return;
	}
	for (const table of orderedFamilyTables(rule, byTable)) {
		const chatFilter = ownedAttribution("main", table, rule, byTable, keyColumns, keyValues, table);
		const keep = keepFilter(table, rule, byTable, kept, table);
		if (keep === null) {
			db.query(`DELETE FROM main.${q(table)} WHERE ${chatFilter.sql}`).run(...chatFilter.params);
		} else {
			db.query(`DELETE FROM main.${q(table)} WHERE ${chatFilter.sql} AND NOT (${keep.sql})`).run(...chatFilter.params, ...keep.params);
		}
	}
}

/**
 * B1's delete for ONE conflict entity under «take from backup»: the
 * narrowed keep for a conflicting chat, the plain scoped delete for every
 * other root. The dispatch lives here, beside the narrowing knowledge it
 * dispatches on.
 */
function deleteConflictFamilyRows(
	db: Database,
	work: RootWork,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	keyValues: readonly MergeKeyValue[],
): void {
	if (work.rule.root === "chats") {
		deleteChatFamilyRowsKeepingBranches(db, work.rule, byTable, work.keyColumns, keyValues);
		return;
	}
	deleteFamilyRows(db, work.rule, byTable, work.keyColumns, keyValues);
}

/**
 * B1's whole write for «take from backup» (the engine's phase is this one
 * call): FIRST the anchor refusal — a kept branch whose fork anchor the
 * replacement would delete refuses the whole merge, naming the branch,
 * BEFORE anything is written (the sentence and the code's name are the
 * supervisor's reading of BR-12a; the client maps the code to the sentence
 * with the ways out) — then, per conflict entity, the narrowed/plain family
 * delete (children before parents, deepest chains first, so the cascade
 * never does the work twice) and the root row's UPDATE (never DELETE — the
 * engine's module doc carries the why). Returns the overwritten count.
 */
export function applyTakeBackupDeletes(
	db: Database,
	entities: readonly ArrivingEntity[],
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	secretsIncluded: boolean,
): number {
	const refusal = keptChatAnchorRefusal(db, entities);
	if (refusal !== null) throw refusal;
	let overwritten = 0;
	for (const entity of entities) {
		if (entity.arrival.classification !== "conflict") continue;
		const keyValues = decodeKey(entity.arrival.encodedKey);
		deleteConflictFamilyRows(db, entity.work, byTable, keyValues);
		updateRootRow(db, { rule: entity.work.rule, keyColumns: entity.work.keyColumns }, byTable, keyValues, secretsIncluded);
		overwritten += 1;
	}
	return overwritten;
}

/**
 * The simulation's mirror of the narrowed delete: per owned table with a
 * single-column primary key (the ids the cascade simulation can track — the
 * same skip rule `collectCascadeDeletedRowIds` applies), the ids of the rows
 * the delete REMOVES. The dependent plan seeds its cascade prediction from
 * this map, so its triggers and its removed-rows capture describe exactly
 * the delete B1 runs — kept branches' rows and everything hanging on them
 * are neither.
 */
export function takeBackupDeletedRowIds(
	db: Database,
	rule: RootEntityRule,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	keyColumns: readonly string[],
	keyValues: readonly MergeKeyValue[],
): ReadonlyMap<string, readonly string[]> {
	const result = new Map<string, string[]>();
	const kept = keptChatBranches(db, chatIdOf(keyColumns, keyValues));
	for (const table of rule.owns) {
		const tableFacts = byTable.get(table);
		if (tableFacts === undefined || tableFacts.primaryKeys.length !== 1) continue;
		const pk = tableFacts.primaryKeys[0];
		const chatFilter = ownedAttribution("main", table, rule, byTable, keyColumns, keyValues, table);
		const keep = kept.ids.size === 0 ? null : keepFilter(table, rule, byTable, kept, table);
		const rows =
			keep === null
				? (db.query(`SELECT ${q(pk)} FROM main.${q(table)} AS ${q(table)} WHERE ${chatFilter.sql}`).all(...chatFilter.params) as Record<string, unknown>[])
				: (db.query(`SELECT ${q(pk)} FROM main.${q(table)} AS ${q(table)} WHERE ${chatFilter.sql} AND NOT (${keep.sql})`).all(...chatFilter.params, ...keep.params) as Record<string, unknown>[]);
		result.set(table, rows.map((row) => String(row[pk])));
	}
	return result;
}
