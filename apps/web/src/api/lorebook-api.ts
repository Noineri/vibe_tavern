import type { LoreEntryRecord, LorebookRecord, LorebookLinkRecord } from "./types.js";
import { client } from "./client.js";
import { unwrapRpc, unwrapError } from "./unwrap.js";
import { z } from "zod";
import {
  importLorebookSchema,
  type BulkContentResponse,
  type BulkLorebookActionRequest,
  type BulkLoreEntryActionRequest,
  type LorebookExportResult,
} from "@vibe-tavern/api-contracts";

// ─── Lorebook CRUD ──────────────────────────────────────────────────────

export async function listAllLorebooks(): Promise<LorebookRecord[]> {
  return unwrapRpc(await client.api.lorebooks.all.$get());
}

/** Lorebooks participating in a chat, resolved by the backend's prompt-pipeline binding rules. */
export async function listParticipatingLorebooks(chatId: string): Promise<LorebookRecord[]> {
  return unwrapRpc(await client.api.lorebooks.participating.$get({ query: { chatId } }));
}

export async function listLorebooks(scopeType: string, ownerId?: string): Promise<LorebookRecord[]> {
  const response = await client.api.lorebooks.$get({ query: { scopeType, ownerId } });
  return unwrapRpc(response);
}

export async function createLorebook(body: { name: string; description?: string; scopeType: string; links?: Array<{ targetType: "character" | "persona"; targetId: string }>; chatId?: string }): Promise<LorebookRecord> {
  const response = await client.api.lorebooks.$post({ json: body });
  return unwrapRpc(response);
}

export async function updateLorebookMeta(lorebookId: string, body: { name?: string; description?: string; scanDepth?: number; tokenBudget?: number; tokenBudgetPercent?: number | null; tokenBudgetCap?: number; recursiveScanning?: boolean; useGroupScoring?: boolean; caseSensitive?: boolean; matchWholeWords?: boolean; enabled?: boolean; scopeType?: string; maxRecursionSteps?: number; includeNames?: boolean; minActivations?: number; minActivationsDepthMax?: number; overflowAlert?: boolean; characterStrategy?: number }): Promise<LorebookRecord> {
  const response = await client.api.lorebooks[":lorebookId"].$patch({ param: { lorebookId }, json: body });
  return unwrapRpc(response);
}

export async function deleteLorebook(lorebookId: string): Promise<void> {
  const response = await client.api.lorebooks[":lorebookId"].$delete({ param: { lorebookId } });
  if (!response.ok) throw await unwrapError(response);
}

/** Delete / enable / disable a bounded chunk of lorebooks (POST /api/lorebooks/bulk). */
export async function bulkMutateLorebooks(
  body: BulkLorebookActionRequest,
): Promise<BulkContentResponse> {
  const response = await client.api.lorebooks.bulk.$post({ json: body });
  return unwrapRpc(response);
}

export async function duplicateLorebook(lorebookId: string, overrides?: { name?: string; scopeType?: string; characterId?: string | null; personaId?: string | null }): Promise<{ lorebook: LorebookRecord; links: LorebookLinkRecord[] }> {
  const response = await client.api.lorebooks[":lorebookId"].duplicate.$post({ param: { lorebookId }, json: overrides ?? {} });
  return unwrapRpc(response);
}

export async function exportLorebookSt(lorebookId: string): Promise<LorebookExportResult> {
  const response = await client.api.lorebooks[":lorebookId"].export.$get({ param: { lorebookId } });
  return unwrapRpc(response);
}

export async function getLorebookLinks(lorebookId: string): Promise<LorebookLinkRecord[]> {
  const response = await client.api.lorebooks[":lorebookId"].links.$get({ param: { lorebookId } });
  return unwrapRpc(response);
}

export async function setLorebookLinks(lorebookId: string, links: Array<{ targetType: "character" | "persona"; targetId: string }>): Promise<LorebookLinkRecord[]> {
  const response = await client.api.lorebooks[":lorebookId"].links.$put({ param: { lorebookId }, json: { links } });
  return unwrapRpc(response);
}

// ─── Lore Entries ───────────────────────────────────────────────────────

/** Mutate a bounded chunk of entries belonging to one lorebook. */
export async function bulkMutateLoreEntries(
  lorebookId: string,
  body: BulkLoreEntryActionRequest,
): Promise<BulkContentResponse> {
  const response = await client.api.lorebooks[":lorebookId"].entries.bulk.$post({
    param: { lorebookId },
    json: body,
  });
  return unwrapRpc(response) as Promise<BulkContentResponse>;
}

export async function listLoreEntries(lorebookId: string): Promise<LoreEntryRecord[]> {
  const response = await client.api.lorebooks[":lorebookId"].entries.$get({ param: { lorebookId } });
  return unwrapRpc(response);
}

export async function createLoreEntry(lorebookId: string, entry: Partial<LoreEntryRecord>): Promise<LoreEntryRecord> {
  const response = await client.api.lorebooks[":lorebookId"].entries.$post({ param: { lorebookId }, json: entry });
  return unwrapRpc(response);
}

export async function updateLoreEntry(lorebookId: string, entryId: string, entry: Partial<LoreEntryRecord>): Promise<LoreEntryRecord> {
  const response = await client.api.lorebooks[":lorebookId"].entries[":entryId"].$patch({ param: { lorebookId, entryId }, json: entry });
  return unwrapRpc(response);
}

export async function deleteLoreEntry(lorebookId: string, entryId: string): Promise<void> {
  const response = await client.api.lorebooks[":lorebookId"].entries[":entryId"].$delete({ param: { lorebookId, entryId } });
  if (!response.ok) throw await unwrapError(response);
}

export async function reorderLoreEntries(lorebookId: string, updates: Array<{ id: string; sortOrder: number; position?: string }>): Promise<LoreEntryRecord[]> {
  const response = await client.api.lorebooks[":lorebookId"].entries.reorder.$patch({ param: { lorebookId }, json: { updates } });
  return unwrapRpc(response);
}

export async function testLoreActivation(lorebookId: string, text: string): Promise<{ activatedIds: string[]; totalEntries: number }> {
  const response = await client.api.lorebooks[":lorebookId"]["test-activation"].$post({ param: { lorebookId }, json: { text } });
  return unwrapRpc(response);
}

export async function importLorebookEntries(lorebookId: string, body: z.input<typeof importLorebookSchema>): Promise<{ lorebookId?: string; imported: number; skipped: number; warnings: string[] }> {
  const response = await client.api.lorebooks[":lorebookId"].import.$post({ param: { lorebookId }, json: body });
  return unwrapRpc(response);
}
