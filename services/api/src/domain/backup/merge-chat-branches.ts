import type { Database, SQLQueryBindings } from "bun:sqlite";
import { createHash } from "node:crypto";
import { canonicalJsonString } from "@vibe-tavern/db";
import { BACKUP_SCHEMA, q, type MergeSchemaFacts } from "./backup-merge-analysis.js";
import { decodeKey, ownedAttribution } from "./merge-apply-statements.js";
import type { ClassifiedRootWork } from "./merge-apply-dependents.js";
import type { AssetFileFact } from "./backup-merge-apply.js";
import { attachmentIds } from "./merge-chat-asset-refs.js";

type Row = Record<string, unknown>;
type Branch = { id: string; parent_branch_id: string | null; forked_from_message_id: string | null };
export type ChatBranchImport = { root: string; target: string; anchor: string; alreadyImported: boolean; sharedTables: ReadonlySet<string> };
const sharedTables = new Set(["chat_agent_settings", "experience_chat_configs", "fly_tribunal_memory"]);

const canonicalRows = (rows: readonly Row[]): string => canonicalJsonString(rows.map((row) => canonicalJsonString(row)).sort());

/** ChatStore branches materialize their entire history, including a private prefix. */
export function planChatBranchImports(db: Database, byTable: ReadonlyMap<string, MergeSchemaFacts>, roots: readonly ClassifiedRootWork[], assetFacts: Readonly<Record<string, AssetFileFact>>): Map<string, ChatBranchImport> {
	const plans = new Map<string, ChatBranchImport>();
	const work = roots.find(({ rule }) => rule.root === "chats");
	if (work === undefined) return plans;
	for (const { classification, encodedKey } of work.classified) {
		if (classification !== "conflict") continue;
		const [id] = decodeKey(encodedKey);
		if (typeof id !== "string") continue;
		const readChat = (schema: string) => db.query<Row, [string]>(`SELECT * FROM ${schema}.chats WHERE id = ?`).get(id);
		const currentChat = readChat("main");
		const backupChat = readChat(BACKUP_SCHEMA);
		if (!currentChat || !backupChat) continue;
		const common = (row: Row) => Object.fromEntries(Object.entries(row).filter(([column]) => !["updated_at", "active_branch_id", "insights_current_scene_json"].includes(column)));
		if (canonicalJsonString(common(currentChat)) !== canonicalJsonString(common(backupChat))) continue;
		// A copied participant/configuration would require different links on one
		// branch of a chat whose top-level bindings are shared.
		if ((byTable.get("chats")?.foreignKeys ?? []).some((fk) => {
			const value = backupChat[fk.column];
			return value !== null && roots.some(({ rule, classified }) => rule.root === fk.targetTable && classified.some((item) => item.classification === "conflict" && decodeKey(item.encodedKey)[0] === value));
		})) continue;
		const branchRows = (schema: string) => db.query<Branch, [string]>(`SELECT id, parent_branch_id, forked_from_message_id FROM ${schema}.chat_branches WHERE chat_id = ? ORDER BY id`).all(id);
		const currentBranches = branchRows("main");
		const backupBranches = branchRows(BACKUP_SCHEMA);
		const backupRoot = backupBranches.filter((branch) => branch.parent_branch_id === null);
		if (backupRoot.length !== 1) continue;
		const root = backupRoot[0].id;
		if (backupRoot[0].forked_from_message_id !== null || !currentBranches.some((branch) => branch.id === root && branch.parent_branch_id === null)) continue;
		const messages = (schema: string) => db.query<Row & { id: string }, [string]>(`SELECT * FROM ${schema}.messages WHERE branch_id = ? ORDER BY position`).all(root);
		const current = messages("main");
		const backup = messages(BACKUP_SCHEMA);
		const variants = (schema: string, messageId: string) => db.query<Row, [string]>(`SELECT * FROM ${schema}.message_variants WHERE message_id = ? ORDER BY variant_index`).all(messageId);
		const matchesAttachments = (row: Row, table: string) => {
			const ids = attachmentIds(row.attachments_json, table);
			return ids !== null && [...ids].every((id) => assetFacts[id] === "identical");
		};
		let shared = 0;
		while (shared < current.length && shared < backup.length && canonicalJsonString(current[shared]) === canonicalJsonString(backup[shared])) {
			const backupVariants = variants(BACKUP_SCHEMA, backup[shared].id);
			if (!matchesAttachments(backup[shared], "messages") || backupVariants.some((row) => !matchesAttachments(row, "message_variants")) ||
				canonicalJsonString(variants("main", current[shared].id)) !== canonicalJsonString(backupVariants)) break;
			shared += 1;
		}
		if (shared === 0 || (shared === backup.length && shared === current.length)) continue;
		const anchor = backup[shared - 1].id;
		const byId = new Map(backupBranches.map((branch) => [branch.id, branch]));
		const validTree = backupBranches.every((branch) => {
			const seen = new Set<string>();
			let cursor = branch;
			while (cursor.parent_branch_id !== null) {
				if (seen.has(cursor.id)) return false;
				seen.add(cursor.id);
				const parent = byId.get(cursor.parent_branch_id);
				if (!parent || !db.query(`SELECT 1 FROM ${BACKUP_SCHEMA}.messages WHERE id = ? AND branch_id = ? AND chat_id = ?`).get(cursor.forked_from_message_id, parent.id, id)) return false;
				cursor = parent;
			}
			return cursor.id === root;
		});
		if (!validTree) continue;
		const hash = createHash("sha256").update(canonicalJsonString(backupChat));
		let compatible = true;
		for (const table of work.rule.owns) {
			const familyRows = (schema: string) => {
				const filter = ownedAttribution(schema, table, work.rule, byTable, work.keyColumns, [id], "b");
				return db.query<Row, SQLQueryBindings[]>(`SELECT b.* FROM ${schema}.${q(table)} b WHERE ${filter.sql}`).all(...filter.params);
			};
			const incoming = canonicalRows(familyRows(BACKUP_SCHEMA));
			if (sharedTables.has(table)) {
				if (incoming !== canonicalRows(familyRows("main"))) { compatible = false; break; }
			} else hash.update(canonicalJsonString([table, incoming]));
		}
		if (!compatible) continue;
		// Ownership of these rows follows the ordinary merge's FK/JSON rewriting;
		// shared chat-level bindings with external owners must not be copied here.
		if (work.rule.sites.some((site) => site.scope === "external" && site.column === "chat_id" && site.table !== "prompt_traces" &&
			db.query(`SELECT 1 FROM ${BACKUP_SCHEMA}.${q(site.table)} WHERE ${q(site.column)} = ? LIMIT 1`).get(id) !== null)) continue;
		const target = `brnch-merge-${hash.digest("hex")}`;
		const existing = db.query<{ chat_id: string; parent_branch_id: string; forked_from_message_id: string }, [string]>("SELECT chat_id, parent_branch_id, forked_from_message_id FROM chat_branches WHERE id = ?").get(target);
		if (existing && (existing.chat_id !== id || existing.parent_branch_id !== root || existing.forked_from_message_id !== anchor)) continue;
		plans.set(encodedKey, { root, target, anchor, alreadyImported: existing !== null, sharedTables });
	}
	return plans;
}
