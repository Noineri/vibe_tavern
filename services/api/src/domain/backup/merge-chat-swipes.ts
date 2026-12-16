import { createHash } from "node:crypto";
import { canonicalJsonString } from "@vibe-tavern/db";
import { attachmentIds } from "./merge-chat-asset-refs.js";
import type { Database } from "bun:sqlite";
import { BACKUP_SCHEMA } from "./backup-merge-analysis.js";

type Row = Record<string, unknown>;
export type Swipe = { readonly source: string; readonly target: string; readonly index: number | null };

/** Trace IDs must be stable when their owning variant was remapped: the
 * ordinary random collision rewrite would copy the same trace on every merge. */
export function planSwipeTraces(db: Database, variants: ReadonlyMap<string, string>) {
	const result = new Map<string, { target: string; present: boolean }>();
	if (variants.size === 0) return result;
	const rows = db.query<Row & { id: string; variant_id: string }, [string]>(`SELECT * FROM ${BACKUP_SCHEMA}.prompt_traces WHERE variant_id IN (SELECT key FROM json_each(?))`).all(JSON.stringify(Object.fromEntries(variants)));
	for (const row of rows) {
		const variantId = variants.get(row.variant_id)!;
		const chunks = db.query<{ chunk_id: string }, [string]>(`SELECT chunk_id FROM ${BACKUP_SCHEMA}.prompt_trace_chunk_refs WHERE trace_id = ? ORDER BY chunk_id`).all(row.id);
		const target = `merge-swipe-trace-${createHash("sha256").update(canonicalJsonString([variantId, row, chunks])).digest("hex")}`;
		const existing = db.query<{ variant_id: string }, [string]>("SELECT variant_id FROM prompt_traces WHERE id = ?").get(target);
		if (existing && existing.variant_id !== variantId) throw new Error("Imported trace ID has a different swipe owner");
		result.set(row.id, { target, present: existing !== null });
	}
	return result;
}

function payload(row: Row): string {
	return canonicalJsonString(Object.fromEntries(Object.entries(row).filter(([key]) =>
		!["id", "variant_index", "is_selected", "created_at"].includes(key))));
}

/** Prove a native assistant slot and plan its variants without changing its selection. */
export function compareSwipes(local: Row, incoming: Row, current: readonly Row[], backup: readonly Row[], assetsMatch: (row: Row, table: string) => boolean, assetDigests?: ReadonlyMap<string, string>) {
	if (local.role !== "assistant" || incoming.role !== "assistant" || typeof local.id !== "string") return null;
	const stable = (row: Row) => canonicalJsonString(Object.fromEntries(Object.entries(row).filter(([key]) => key !== "content" && key !== "updated_at")));
	if (stable(local) !== stable(incoming) || !assetsMatch(incoming, "messages")) return null;
	const selected = (rows: readonly Row[], message: Row) => {
		const active = rows.filter((row) => row.is_selected === 1);
		return active.length === 1 && active[0].content === message.content ? active[0] : null;
	};
	const localSelected = selected(current, local), incomingSelected = selected(backup, incoming);
	if (!localSelected || !incomingSelected) return null;
	const byId = new Map(current.map((row) => [row.id, row]));
	const swipes: Swipe[] = [];
	let common = 0;
	let next = current.reduce((max, row) => Math.max(max, Number(row.variant_index)), -1) + 1;
	for (const row of [...backup].sort((a, b) => Number(a.variant_index) - Number(b.variant_index))) {
		if (typeof row.id !== "string") return null;
		const assets = attachmentIds(row.attachments_json, "message_variants");
		if (assets === null) return null;
		const digest = createHash("sha256").update(canonicalJsonString([local.id, row.id, payload(row),
			[...assets].sort().map((id) => [id, assetDigests?.get(id) ?? null])])).digest("hex");
		const generated = `merge-swipe-${digest}`;
		const exact = byId.get(row.id);
		const same = exact !== undefined && payload(exact) === payload(row) && assetsMatch(row, "message_variants");
		if (same || byId.has(generated)) {
			common++;
			swipes.push({ source: row.id, target: same ? row.id : generated, index: null });
			continue;
		}
		// A changed response under the same immutable generation ID, without
		// new generation provenance, is an edit rather than a missing swipe.
		if (exact && exact.content !== row.content && ["model_id", "preset_name", "reasoning", "tool_call_id", "tool_calls_json"].every((key) => exact[key] === row[key])) return null;
		swipes.push({ source: row.id, target: generated, index: next++ });
	}
	if (common === 0) return null;
	const response = (row: Row) => canonicalJsonString([row.content, row.attachments_json, row.tool_calls_json, row.tool_call_id]);
	return { swipes, sameResponse: response(localSelected) === response(incomingSelected) && assetsMatch(incomingSelected, "message_variants") };
}
