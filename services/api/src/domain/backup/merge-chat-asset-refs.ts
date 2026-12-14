import type { Database, SQLQueryBindings } from "bun:sqlite";
import { JSON_REFERENCE_SITES } from "./backup-json-columns.js";
import { BACKUP_SCHEMA, q } from "./backup-merge-analysis.js";
import { rewriteJsonDocument } from "./merge-json-rewrite.js";

const sites = JSON_REFERENCE_SITES.filter((site) => (site.table === "messages" || site.table === "message_variants") && site.column === "attachments_json");

export function attachmentIds(raw: unknown, table: string): ReadonlySet<string> | null {
	const ids = new Set<string>();
	const site = sites.find((item) => item.table === table);
	if (site !== undefined && !rewriteJsonDocument(raw, site, (root, id) => {
		if (root === "assets") ids.add(id);
		return id;
	}).parsed) return null;
	return ids;
}

export function readChatAssetIds(db: Database, schema: "main" | typeof BACKUP_SCHEMA, chatId?: string, ownedRowIds?: ReadonlyMap<string, readonly string[]>): Set<string> {
	const ids = new Set<string>();
	for (const { table, column } of sites) {
		const chatFilter = chatId === undefined ? "" : table === "messages" ? " AND chat_id = ?" : ` AND message_id IN (SELECT id FROM ${schema}.messages WHERE chat_id = ?)`;
		const params: SQLQueryBindings[] = chatId === undefined ? [] : [chatId];
		const selected = ownedRowIds?.get(table);
		if (selected?.length === 0) continue;
		if (selected) params.push(JSON.stringify(selected));
		const scope = selected ? " AND id IN (SELECT value FROM json_each(?))" : "";
		for (const row of db.query<{ payload: string }, SQLQueryBindings[]>(`SELECT DISTINCT ${q(column)} payload FROM ${schema}.${q(table)} WHERE ${q(column)} IS NOT NULL${chatFilter}${scope}`).all(...params)) {
			for (const id of attachmentIds(row.payload, table) ?? []) ids.add(id);
		}
	}
	return ids;
}
