import type { Database, SQLQueryBindings } from "bun:sqlite";
import { createHash } from "node:crypto";
import { canonicalJsonString } from "@vibe-tavern/db";
import { BACKUP_SCHEMA, cascadeChains, q, type MergeSchemaFacts } from "./backup-merge-analysis.js";
import { decodeKey, ownedAttribution } from "./merge-apply-statements.js";
import type { ClassifiedRootWork } from "./merge-apply-dependents.js";
import type { AssetFileFact } from "./backup-merge-apply.js";
import { attachmentIds } from "./merge-chat-asset-refs.js";
import type { RootEntityRule } from "./backup-inventory.js";

type Row = Record<string, unknown>;
type Branch = { id: string; parent_branch_id: string | null; forked_from_message_id: string | null };
export type ChatBranchImport = { root: string; target: string; anchor: string; alreadyImported: boolean; ownedRowIds: ReadonlyMap<string, readonly string[]> };

const canonicalRows = (rows: readonly Row[]): string => canonicalJsonString(rows.map((row) => canonicalJsonString(row)).sort());

/** Use the schema's cascade ownership, not a second list of branch tables. */
function branchFamilies(db: Database, schema: string, chatId: string, rule: RootEntityRule, byTable: ReadonlyMap<string, MergeSchemaFacts>) {
	const family = new Set(rule.owns);
	const branchRule: RootEntityRule = { ...rule, root: "chat_branches" };
	const branches = db.query<Row & Branch, [string]>(`SELECT * FROM ${schema}.chat_branches WHERE chat_id = ? ORDER BY id`).all(chatId);
	const byBranch = new Map(branches.map((branch) => [branch.id, new Map<string, Row[]>([["chat_branches", [branch]]])]));
	const unscoped = new Map<string, Row[]>();
	const all = new Map<string, Row[]>();
	for (const table of rule.owns) {
		const read = (filter: ReturnType<typeof ownedAttribution>) => db.query<Row, SQLQueryBindings[]>(`SELECT b.* FROM ${schema}.${q(table)} b WHERE ${filter.sql}`).all(...filter.params);
		const rows = read(ownedAttribution(schema, table, rule, byTable, ["id"], [chatId], "b"));
		all.set(table, rows);
		if (table === "chat_branches") continue;
		if (cascadeChains(table, "chat_branches", family, byTable).length === 0) {
			unscoped.set(table, rows);
			continue;
		}
		if (byTable.get(table)?.primaryKeys.join() !== "id") return null;
		const remaining = new Set(rows.map((row) => row.id));
		for (const [id, branch] of byBranch) {
			const selected = read(ownedAttribution(schema, table, branchRule, byTable, ["id"], [id], "b"));
			if (selected.some((row) => typeof row.id !== "string" || !remaining.delete(row.id))) return null;
			branch.set(table, selected);
		}
		if (remaining.size !== 0) return null;
	}
	return { branches, byBranch, all, unscoped };
}

function validTree(side: NonNullable<ReturnType<typeof branchFamilies>>, root: string): boolean {
	const byId = new Map(side.branches.map((branch) => [branch.id, branch]));
	return side.branches.every((branch) => {
		const seen = new Set<string>();
		let cursor = branch;
		while (cursor.parent_branch_id !== null) {
			if (seen.has(cursor.id)) return false;
			seen.add(cursor.id);
			const parent = byId.get(cursor.parent_branch_id);
			if (!parent || !side.byBranch.get(parent.id)?.get("messages")?.some((row) => row.id === cursor.forked_from_message_id)) return false;
			cursor = parent;
		}
		return cursor.id === root && cursor.forked_from_message_id === null;
	});
}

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
		const current = branchFamilies(db, "main", id, work.rule, byTable);
		const backup = branchFamilies(db, BACKUP_SCHEMA, id, work.rule, byTable);
		const root = backup?.branches.find((branch) => branch.parent_branch_id === null)?.id;
		if (!current || !backup || !root || !validTree(current, root) || !validTree(backup, root)) continue;
		const matchesAttachments = (row: Row, table: string) => {
			const ids = attachmentIds(row.attachments_json, table);
			return ids !== null && [...ids].every((id) => assetFacts[id] === "identical");
		};
		// Keep the full-snapshot fingerprint so a repeat is recognized even
		// after an incoming-only descendant has been reparented to its copy.
		const hash = createHash("sha256").update(canonicalJsonString(backupChat));
		if ([...backup.unscoped].some(([table, rows]) => canonicalRows(rows) !== canonicalRows(current.unscoped.get(table) ?? []))) continue;
		for (const [table, rows] of backup.all) if (!backup.unscoped.has(table)) hash.update(canonicalJsonString([table, canonicalRows(rows)]));
		// Ownership of these rows follows the ordinary merge's FK/JSON rewriting;
		// shared chat-level bindings with external owners must not be copied here.
		if (work.rule.sites.some((site) => site.scope === "external" && site.column === "chat_id" && site.table !== "prompt_traces" &&
			db.query(`SELECT 1 FROM ${BACKUP_SCHEMA}.${q(site.table)} WHERE ${q(site.column)} = ? LIMIT 1`).get(id) !== null)) continue;
		const target = `brnch-merge-${hash.digest("hex")}`;
		const existing = db.query<{ chat_id: string; parent_branch_id: string; forked_from_message_id: string }, [string]>("SELECT chat_id, parent_branch_id, forked_from_message_id FROM chat_branches WHERE id = ?").get(target);
		const shared = (branchId: string) => {
			const live = current.byBranch.get(branchId);
			const incoming = backup.byBranch.get(branchId);
			if (!live || !incoming) return null;
			const messages = (rows: Map<string, Row[]>) => [...(rows.get("messages") ?? [])].sort((a, b) => Number(a.position) - Number(b.position));
			const a = messages(live), b = messages(incoming);
			const byMessage = (rows: Map<string, Row[]>) => Map.groupBy(rows.get("message_variants") ?? [], (row) => row.message_id);
			const av = byMessage(live), bv = byMessage(incoming);
			const prefix = new Set<string>();
			for (let index = 0; index < Math.min(a.length, b.length); index++) {
				const message = b[index];
				const variants = bv.get(message.id) ?? [];
				if (typeof message.id !== "string" || canonicalJsonString(a[index]) !== canonicalJsonString(message) || !matchesAttachments(message, "messages") ||
					variants.some((row) => !matchesAttachments(row, "message_variants")) || canonicalRows(variants) !== canonicalRows(av.get(message.id) ?? [])) break;
				prefix.add(message.id);
			}
			return { prefix, historyEqual: prefix.size === a.length && prefix.size === b.length, live, incoming };
		};
		if (existing) {
			if (existing.chat_id === id && shared(existing.parent_branch_id)?.prefix.has(existing.forked_from_message_id)) {
				plans.set(encodedKey, { root: existing.parent_branch_id, target, anchor: existing.forked_from_message_id, alreadyImported: true, ownedRowIds: new Map() });
			}
			continue;
		}
		const imports = new Set<string>();
		let divergence: { id: string; anchor: string; prefix: ReadonlySet<string> } | undefined;
		let compatible = true;
		for (const branch of backup.branches) {
			const liveBranch = current.branches.find((item) => item.id === branch.id);
			const comparison = shared(branch.id);
			if (!liveBranch || !comparison) { imports.add(branch.id); continue; }
			if (liveBranch.parent_branch_id !== branch.parent_branch_id || liveBranch.forked_from_message_id !== branch.forked_from_message_id) { compatible = false; break; }
			const { prefix, historyEqual, live, incoming } = comparison;
			if (historyEqual && [...incoming].every(([table, rows]) => canonicalRows(rows) === canonicalRows(live.get(table) ?? []))) continue;
			const anchor = [...prefix].at(-1);
			if (!anchor || historyEqual || divergence) { compatible = false; break; }
			divergence = { id: branch.id, anchor, prefix };
			imports.add(branch.id);
		}
		if (!compatible || !divergence) continue;
		// A retained child cannot follow the copied tail. Its original fork point
		// must still denote the same message on the retained parent.
		const { id: parent, anchor, prefix } = divergence;
		if (backup.branches.some((branch) => !imports.has(branch.id) && branch.parent_branch_id === parent &&
			(branch.forked_from_message_id === null || !prefix.has(branch.forked_from_message_id)))) continue;
		const ownedRowIds = new Map<string, string[]>(work.rule.owns.map((table) => [table, []]));
		for (const branch of imports) for (const [table, rows] of backup.byBranch.get(branch) ?? []) {
			for (const row of rows) if (typeof row.id === "string") ownedRowIds.get(table)?.push(row.id);
		}
		plans.set(encodedKey, { root: parent, target, anchor, alreadyImported: false, ownedRowIds });
	}
	return plans;
}
