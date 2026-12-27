import { opaquePathSegment } from "./path-segment.js";
import type { ChatId, ChatMode, ObjectiveMode, ObjectiveTaskStatus, SceneTrackerConfig, ChatBranchId, MessageVariantId } from "@vibe-tavern/domain";
import { chatSummaryBudgetSchema, type ChatSummaryBudget, type EstimateChatSummaryBudgetInput, type CoauthorApplyRequest, type CoauthorCorrection, type RegenerateOverride, type ManualSummaryRunState, type ManualSummaryStopResponse } from "@vibe-tavern/api-contracts";
import type { AppSnapshot, AppPromptTrace, ChatListItem, ChatSummaryRecord, AutoSummaryConfig, InsightsConfigPatch, InsightsCompletionPatchResponse, InsightsCompletionTarget, ScenePreviewResponse, SceneTargetResponse, SceneStatusResponse, SceneBackfillMode, SceneBackfillStatusResponse, ContextPreviewResponse, DiceMode } from "./types.js";
import { client } from "./client.js";
import { unwrapRpc, unwrapError, errorFromBody, type RpcErrorBody, type RpcResponse } from "./unwrap.js";
import { coauthorApplyError } from "./coauthor-lore-conflict.js";
import { markUserMessageSaved } from "./provider-stream-error.js";
import { DiceApiError } from "./dice-api.js";
import { sendStream, regenerateStream, generateReplyStream, continueStream, type StreamOpts } from "./stream.js";
import type { attachmentSchema } from "@vibe-tavern/api-contracts";
import type { z } from "zod";

/** Wire attachment shape — the SAME contract the stream path uses
 *  (z.infer of the shared attachmentSchema: audio + purpose + durationMs
 *  included, ST-6). */
export type WireAttachment = z.infer<typeof attachmentSchema>;
import { getGatewayBaseUrl } from "./client.js";
import { appendTokenQuery } from "../lib/mobile-token.js";
import { readCoauthorEditorState } from "../lib/coauthor-editor-snapshot.js";
import { useSnapshotStore } from "../stores/snapshot-store.js";

export type CreateMessageVariantInput = {
  readonly content: string;
  readonly sourceVariantIds: readonly MessageVariantId[];
  readonly modelId?: string;
  readonly promptPresetId?: string;
  readonly finishReason?: string;
};

export async function fetchChat(chatId: ChatId): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].$get({ param: { chatId } });
  return unwrapRpc(response);
}

export async function createChat(characterId: string, mode?: ChatMode): Promise<AppSnapshot> {
  const response = await client.api.chats.$post({ json: { characterId, mode } });
  return unwrapRpc(response);
}

/** List a character's co-author chats (Co-Author mode entry screen). */
export async function listCoauthorChats(characterId: string): Promise<ChatListItem[]> {
  const response = await client.api.characters[":characterId"]["coauthor-chats"].$get({ param: { characterId } });
  return await unwrapRpc(response);
}

/**
 * Apply a co-author turn's aggregated proposed state to the underlying card
 * (CA-7). Returns the merged snapshot plus any `corrections` the backend
 * applied (e.g. an empty name restored from the card) — surfaced as a toast,
 * not silently masked (plan R3). A refused lore draft (owner 2026-12-23:
 * HTTP 422, `lore_draft_conflict`) answers the typed
 * `CoauthorLoreConflictError` — see `coauthor-lore-conflict.ts`.
 */
export async function applyCoauthorDraft(
  chatId: ChatId,
  body: CoauthorApplyRequest,
): Promise<{ snapshot: AppSnapshot; corrections: CoauthorCorrection[] }> {
  const response = await client.api.chats[":chatId"].coauthor.apply.$post({ param: { chatId }, json: body });
  if (!response.ok) {
    throw await coauthorApplyError(response);
  }
  const data = await unwrapRpc(response);
  const corrections = data.corrections ?? [];
  return { snapshot: data, corrections };
}

export async function deleteChat(chatId: ChatId): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].$delete({ param: { chatId } });
  // The backend returns the refreshed chats list (ChatListResponse) so the
  // sidebar can drop the deleted chat deterministically instead of relying on
  // a racy fire-and-forget bootstrap (ghost-chat fix).
  return unwrapRpc(response);
}

export async function clearChat(chatId: ChatId): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].clear.$post({ param: { chatId } });
  return unwrapRpc(response);
}

export async function renameChat(chatId: ChatId, title: string): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].title.$patch({ param: { chatId }, json: { title } });
  return unwrapRpc(response);
}

export async function setGreetingIndex(chatId: ChatId, greetingIndex: number): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"]["greeting-index"].$patch({ param: { chatId }, json: { greetingIndex } });
  return unwrapRpc(response);
}

export async function setCoauthorContextLinks(chatId: ChatId, links: Array<{ targetType: "character" | "persona" | "lorebook" | "script"; targetId: string }>): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"]["coauthor-context-links"].$patch({ param: { chatId }, json: { links } });
  return unwrapRpc(response);
}

export async function setCoauthorModule(chatId: ChatId, moduleId: string | null): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"]["coauthor-module"].$patch({ param: { chatId }, json: { moduleId } });
  return unwrapRpc(response);
}

export async function setChatPersona(chatId: ChatId, personaId: string): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"]["set-persona"].$post({ param: { chatId }, json: { personaId } });
  return unwrapRpc(response);
}

export async function setChatPromptPreset(chatId: ChatId, promptPresetId: string): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"]["set-prompt-preset"].$post({ param: { chatId }, json: { promptPresetId } });
  return unwrapRpc(response);
}

// ─── Messages (non-stream) ──────────────────────────────────────────────

export async function sendChatMessage(
  chatId: ChatId,
  input: { content: string; attachments?: WireAttachment[]; diceMode?: DiceMode; pendingRevision?: number; experienceAttachmentId?: string; experienceQueueRevision?: number; experienceSessionRevision?: number; storyCardCommit?: { stagedRevision: number }; prefill?: string },
  options?: { signal?: AbortSignal },
): Promise<AppSnapshot> {
  const state = useSnapshotStore.getState();
  const coauthorEditorState = state.activeChat?.id === chatId && state.activeChat.mode === "coauthor" && state.character
    ? readCoauthorEditorState(chatId, state.character.id)
    : undefined;
  const response = await client.api.chats[":chatId"].messages.$post(
    { param: { chatId }, json: { ...input, ...(coauthorEditorState ? { coauthorEditorState } : {}) } },
    { init: { signal: options?.signal } },
  );
  if (!response.ok) {
    throw await sendChatMessageError(response);
  }
  return unwrapRpc(response);
}

/** Non-stream send error. A dice commit conflict arrives as HTTP 409 with a
 *  structured `error.details.code` (`stale_revision` / `unresolved_choose`) —
 *  surface it as a typed {@link DiceApiError} so the send path can refresh
 *  pending and KEEP the draft instead of erroring out. Every other failure
 *  maps through the shared {@link errorFromBody} unchanged, marked when the
 *  body says the user message was already stored (`userMessageSaved` — inside
 *  `error`, or top-level on the typed 422 gates; owner 2026-10-02). The body
 *  is read once. DICE-F3. */
async function sendChatMessageError(response: RpcResponse): Promise<Error> {
  const body = (await response.json().catch(() => null)) as
    | (RpcErrorBody & { userMessageSaved?: unknown; error?: { userMessageSaved?: unknown } })
    | null;
  if (response.status === 409) {
    const conflict = body?.error as { message?: string; details?: { code?: string } } | undefined;
    const code = conflict?.details?.code;
    if (typeof code === "string") {
      return new DiceApiError(response.status, conflict?.message ?? "Dice commit conflict", code);
    }
    return new Error(conflict?.message ?? `Request failed: ${response.status}`);
  }
  const error = errorFromBody(body, response.status);
  const inner = typeof body?.error === "object" ? body.error : undefined;
  return body?.userMessageSaved === true || inner?.userMessageSaved === true ? markUserMessageSaved(error) : error;
}

export async function regenerateChatMessage(
  chatId: ChatId,
  messageId: string,
  options?: { signal?: AbortSignal; override?: RegenerateOverride },
): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].messages[":messageId"].regenerate.$post(
    { param: { chatId, messageId }, json: options?.override },
    { init: { signal: options?.signal } },
  );
  return unwrapRpc(response);
}

export async function generateReply(
  chatId: ChatId,
  options?: { signal?: AbortSignal },
): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"]["generate-reply"].$post(
    { param: { chatId } },
    { init: { signal: options?.signal } },
  );
  return unwrapRpc(response);
}

export async function continueChatMessage(
  chatId: ChatId,
  messageId: string,
  options?: { signal?: AbortSignal },
): Promise<AppSnapshot> {
  // LS-4a: no body — the continuation text resolves server-side from the
  // target message's selected variant.
  const response = await client.api.chats[":chatId"].messages[":messageId"].continue.$post(
    { param: { chatId, messageId } },
    { init: { signal: options?.signal } },
  );
  return unwrapRpc(response);
}

export async function editChatMessage(
  chatId: ChatId,
  messageId: string,
  content: string,
  expectedVariantId?: MessageVariantId,
): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].messages[":messageId"].$patch({
    param: { chatId, messageId },
    json: {
      content,
      ...(expectedVariantId === undefined ? {} : { expectedVariantId }),
    },
  });
  return unwrapRpc(response);
}

export async function createMessageVariant(
  chatId: ChatId,
  messageId: string,
  input: CreateMessageVariantInput,
): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].messages[":messageId"].variants.$post({
    param: { chatId, messageId },
    json: { ...input, sourceVariantIds: [...input.sourceVariantIds] },
  });
  return unwrapRpc(response);
}

export async function deleteChatMessage(chatId: ChatId, messageId: string): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].messages[":messageId"].$delete({ param: { chatId, messageId } });
  return unwrapRpc(response);
}

export async function selectMessageVariant(chatId: ChatId, messageId: string, variantIndex: number): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].messages[":messageId"].variants[":variantIndex"].select.$post({
    param: { chatId, messageId, variantIndex: String(variantIndex) },
  });
  return unwrapRpc(response);
}

/** TPE-1 (AN-1): set (or clear) a variant's TTS narration annotation —
 *  the annotated copy the narrators prefer over the raw content. */
export async function setVariantTtsAnnotation(
  chatId: ChatId,
  messageId: string,
  variantIndex: number,
  text: string | null,
): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].messages[":messageId"].variants[":variantIndex"]["tts-annotation"].$put({
    param: { chatId, messageId, variantIndex: String(variantIndex) },
    json: { text },
  });
  return unwrapRpc(response);
}

export async function deleteMessageVariant(chatId: ChatId, messageId: string, variantIndex: number): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].messages[":messageId"].variants[":variantIndex"].$delete({
    param: { chatId, messageId, variantIndex: String(variantIndex) },
  });
  return unwrapRpc(response);
}

export async function updateAttachmentDescription(
  chatId: string,
  messageId: string,
  attachmentId: string,
  description: string,
): Promise<{ ok: boolean }> {
  const baseUrl = getGatewayBaseUrl();
  const response = await fetch(
    appendTokenQuery(`${baseUrl}/api/chats/${chatId}/messages/${messageId}/attachments/${opaquePathSegment(attachmentId)}/description`),
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description }),
    },
  );
  if (!response.ok) throw new Error(`Failed to update description: ${response.status}`);
  return response.json();
}

/** IG-18 / CA-2b: set prompt visibility for a generated-image slot or text
 *  file. The server keeps the image-slot identity gate and validates the kind.
 *  Returns the route's { ok: true } envelope. */
export async function updateAttachmentIncludeInPrompt(
  chatId: string,
  messageId: string,
  attachmentId: string,
  includeInPrompt: boolean,
): Promise<{ ok: boolean }> {
  const baseUrl = getGatewayBaseUrl();
  const response = await fetch(
    appendTokenQuery(`${baseUrl}/api/chats/${chatId}/messages/${messageId}/attachments/${opaquePathSegment(attachmentId)}/include-in-prompt`),
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ includeInPrompt }),
    },
  );
  if (!response.ok) throw await unwrapError(response);
  return response.json();
}

/** MR-9: rewrite the generation prompt on a generated-image slot
 *  attachment (the accordion editor's save; server validates: slots only,
 *  non-empty). Returns the route's { ok: true } envelope. */
export async function updateAttachmentPrompt(
  chatId: string,
  messageId: string,
  attachmentId: string,
  prompt: string,
): Promise<{ ok: boolean }> {
  const baseUrl = getGatewayBaseUrl();
  const response = await fetch(
    appendTokenQuery(`${baseUrl}/api/chats/${chatId}/messages/${messageId}/attachments/${opaquePathSegment(attachmentId)}/prompt`),
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt }),
    },
  );
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Failed to update prompt: ${response.status}`);
  }
  return response.json();
}

export async function deleteAttachment(
  chatId: string,
  messageId: string,
  attachmentId: string,
): Promise<{ ok: boolean }> {
  const baseUrl = getGatewayBaseUrl();
  const response = await fetch(
    appendTokenQuery(`${baseUrl}/api/chats/${chatId}/messages/${messageId}/attachments/${opaquePathSegment(attachmentId)}`),
    { method: "DELETE" },
  );
  if (!response.ok) throw new Error(`Failed to delete attachment: ${response.status}`);
  return response.json();
}

export async function regenerateAttachmentDescription(
  chatId: string,
  messageId: string,
  attachmentId: string,
  options?: { signal?: AbortSignal },
): Promise<{ description: string }> {
  const baseUrl = getGatewayBaseUrl();
  const response = await fetch(
    appendTokenQuery(`${baseUrl}/api/chats/${chatId}/messages/${messageId}/attachments/${opaquePathSegment(attachmentId)}/regenerate-description`),
    { method: "POST", signal: options?.signal },
  );
  if (!response.ok) throw new Error(`Failed to regenerate description: ${response.status}`);
  return response.json();
}

// ─── Streams ────────────────────────────────────────────────────────────

export { sendStream as sendChatMessageStream, regenerateStream as regenerateChatMessageStream, generateReplyStream as generateReplyStream, continueStream as continueChatMessageStream };
export type { StreamOpts };
export { isChatGenerationRunning, subscribeChatGeneration, stopChatGeneration } from "./chat-generation-api.js";

// ─── Branches ───────────────────────────────────────────────────────────

export async function forkBranch(chatId: ChatId, fromMessageId?: string): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].fork.$post({ param: { chatId }, json: { fromMessageId } });
  return unwrapRpc(response);
}

export async function activateBranch(chatId: ChatId, branchId: import("@vibe-tavern/domain").ChatBranchId): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].branches[":branchId"].activate.$post({ param: { chatId, branchId } });
  return unwrapRpc(response);
}

export async function renameBranch(chatId: ChatId, branchId: import("@vibe-tavern/domain").ChatBranchId, label: string): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].branches[":branchId"].$patch({ param: { chatId, branchId }, json: { label } });
  return unwrapRpc(response);
}

export async function deleteBranch(chatId: ChatId, branchId: import("@vibe-tavern/domain").ChatBranchId): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].branches[":branchId"].$delete({ param: { chatId, branchId } });
  return unwrapRpc(response);
}

// ─── Summaries & Memory ─────────────────────────────────────────────────

export async function summarizeChat(
  chatId: ChatId,
  input: { providerProfileId: string; model?: string; maxMessages: number },
  options?: { signal?: AbortSignal },
): Promise<{ summary: string; snapshot: AppSnapshot }> {
  const response = await client.api.chats[":chatId"].summary.$post(
    { param: { chatId }, json: input },
    { init: { signal: options?.signal } },
  );
  return unwrapRpc(response);
}

export async function saveChatSummary(chatId: ChatId, summary: string): Promise<{ summary: string; snapshot: AppSnapshot }> {
  const response = await client.api.chats[":chatId"].summary.$put({ param: { chatId }, json: { summary } });
  return unwrapRpc(response);
}

export async function updateChatDynamicPrompt(chatId: ChatId, content: string): Promise<AppSnapshot> {
  // The route PATCH /api/chats/:chatId/dynamic-prompt is defined in
  // services/api/src/api/routes/chat.ts; hc<AppType> infers it from the
  // hono route tree. The $patch verb is a Hono RPC convention.
  const response = await client.api.chats[":chatId"]["dynamic-prompt"].$patch({ param: { chatId }, json: { content } });
  return unwrapRpc(response);
}

export async function listChatSummaries(chatId: ChatId): Promise<ChatSummaryRecord[]> {
  const response = await client.api.chats[":chatId"].summaries.$get({ param: { chatId } });
  return unwrapRpc(response);
}

export async function estimateChatSummaryBudget(
  chatId: ChatId, input: EstimateChatSummaryBudgetInput, signal: AbortSignal,
): Promise<ChatSummaryBudget> {
  const response = await client.api.chats[":chatId"].summaries.budget.$post(
    { param: { chatId }, json: input }, { init: { signal } },
  );
  return chatSummaryBudgetSchema.parse(await unwrapRpc(response));
}

export async function getManualSummaryRun(chatId: ChatId): Promise<ManualSummaryRunState> {
  return unwrapRpc(await client.api.chats[":chatId"].summaries.generate.$get({ param: { chatId } }));
}

export async function stopManualSummaryRun(chatId: ChatId): Promise<ManualSummaryStopResponse> {
  return unwrapRpc(await client.api.chats[":chatId"].summaries.generate.stop.$post({ param: { chatId } }));
}

// SUM-3b: manual reorder of the chat's summary list (active branch).
export async function reorderChatSummaries(chatId: ChatId, orderedIds: string[]): Promise<ChatSummaryRecord[]> {
  const response = await client.api.chats[":chatId"].summaries.reorder.$put({ param: { chatId }, json: { orderedIds } });
  return unwrapRpc(response);
}

export async function createChatSummary(
  chatId: ChatId,
  input: {
    label?: string;
    content?: string;
    summarizedFrom: number;
    summarizedTo: number;
    includeInContext?: boolean;
    excludeSummarized?: boolean;
    source?: "manual" | "auto";
    sortOrder?: number;
  },
): Promise<{ summary: ChatSummaryRecord; snapshot: AppSnapshot }> {
  const response = await client.api.chats[":chatId"].summaries.$post({ param: { chatId }, json: input });
  return unwrapRpc(response);
}

export async function updateChatSummary(
  chatId: ChatId,
  summaryId: string,
  input: Partial<Pick<ChatSummaryRecord, "label" | "content" | "summarizedFrom" | "summarizedTo" | "includeInContext" | "excludeSummarized" | "sortOrder">>,
): Promise<{ summary: ChatSummaryRecord; snapshot: AppSnapshot }> {
  const response = await client.api.chats[":chatId"].summaries[":summaryId"].$patch({ param: { chatId, summaryId }, json: input });
  return unwrapRpc(response);
}

export async function deleteChatSummary(chatId: ChatId, summaryId: string): Promise<{ ok: boolean; snapshot: AppSnapshot }> {
  const response = await client.api.chats[":chatId"].summaries[":summaryId"].$delete({ param: { chatId, summaryId } });
  return unwrapRpc(response);
}

export async function generateChatSummary(
  chatId: ChatId,
  input: {
    providerProfileId: string;
    model?: string;
    summarizedFrom: number;
    summarizedTo: number;
    targetSummaryId?: string;
    label?: string;
    includeInContext?: boolean;
    excludeSummarized?: boolean;
    /** SUMMARY_PRIOR_CONTEXT_PLAN: include preceding summaries as continuity. */
    includePriorSummaries?: boolean;
    /** SUMMARY_PRIOR_CONTEXT_PLAN: cap on how many preceding summaries to include. */
    maxPriorSummaries?: number;
    /** SUM-2: per-call sampler overrides. Absent = inherit from the provider profile (so summaries can be cooled below RP temperature). */
    temperature?: number;
    /** SUM-2: per-call output-token limit. Absent = inherit from the provider profile. */
    maxOutputTokens?: number;
    /** SUM-2: per-call assembler history budget. Absent = inherit from the provider profile. */
    contextBudget?: number;
  },
  options?: { signal?: AbortSignal },
): Promise<{ summary: string; chatSummary: ChatSummaryRecord; snapshot: AppSnapshot }> {
  const response = await client.api.chats[":chatId"].summaries.generate.$post(
    { param: { chatId }, json: input },
    { init: { signal: options?.signal } },
  );
  return unwrapRpc(response);
}

export async function updateMemorySettings(
  chatId: ChatId,
  input: { messageHistoryLimit?: number; autoSummaryConfig?: Partial<AutoSummaryConfig> },
): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"]["memory-settings"].$patch({ param: { chatId }, json: input });
  return unwrapRpc(response);
}

export async function updateInsightsConfig(
  chatId: ChatId,
  input: { insightsConfig?: InsightsConfigPatch },
): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"]["insights-config"].$patch({ param: { chatId }, json: input });
  return unwrapRpc(response);
}

// ─── Insights — Objective Tracker (INS-5) ────────────────────────────────
// Manual actions return via RPC. Automatic work remains fire-and-forget and is
// delivered by the scoped completion-refresh join rather than SSE.

export async function refreshInsightsCompletion(
  chatId: ChatId,
  target: InsightsCompletionTarget,
  options?: { signal?: AbortSignal },
): Promise<InsightsCompletionPatchResponse> {
  const response = await client.api.chats[":chatId"].insights["completion-refresh"].$post(
    { param: { chatId }, json: { target } },
    { init: { signal: options?.signal } },
  );
  return unwrapRpc(response);
}

/** Non-persisting Scene preview (SCN-11): trial-run the generate pipeline with a
 *  DRAFT config against the target variant's selected assistant reply; returns
 *  the would-be scene state WITHOUT committing. Cancellable via the signal. */
export async function previewScene(
  chatId: ChatId,
  body: { target: { branchId: string; messageId: string; variantId: string }; config: SceneTrackerConfig },
  options?: { signal?: AbortSignal },
): Promise<ScenePreviewResponse> {
  const response = await client.api.chats[":chatId"].insights.scene.preview.$post(
    { param: { chatId }, json: body },
    { init: { signal: options?.signal } },
  );
  return unwrapRpc(response);
}

/** Generate (or regenerate) a Scene record for the target variant via the LLM
 *  (SCN-12). Both the missing-record Generate and the existing-record Update
 *  actions hit this — the service overwrites the prior record ONLY on success.
 *  Returns the refreshed message so the header swaps the record in place. */
export async function generateScene(
  chatId: ChatId,
  body: { target: { branchId: string; messageId: string; variantId: string } },
  options?: { signal?: AbortSignal },
): Promise<SceneTargetResponse> {
  const response = await client.api.chats[":chatId"].insights.scene.generate.$post(
    { param: { chatId }, json: body },
    { init: { signal: options?.signal } },
  );
  return unwrapRpc(response);
}

/** Manual structured edit of the target variant's scene state (no LLM)
 *  (SCN-12). `sceneState` is validated strictly against the chat's current DSL
 *  on the server; nothing persists on validation failure (the action throws). */
export async function editScene(
  chatId: ChatId,
  body: { target: { branchId: string; messageId: string; variantId: string }; sceneState: Record<string, unknown> },
): Promise<SceneTargetResponse> {
  const response = await client.api.chats[":chatId"].insights.scene.edit.$post(
    { param: { chatId }, json: body },
  );
  return unwrapRpc(response);
}

/** Delete the target variant's Scene record (SCN-12). Returns the refreshed
 *  message (record cleared). Ownership is keyed by immutable variant id. */
export async function deleteScene(
  chatId: ChatId,
  body: { target: { branchId: string; messageId: string; variantId: string } },
): Promise<SceneTargetResponse> {
  const response = await client.api.chats[":chatId"].insights.scene.delete.$post(
    { param: { chatId }, json: body },
  );
  return unwrapRpc(response);
}

/** Explicitly cancel the active Scene generation for the target variant
 *  (SCN-12). Synchronous ack — the output is discarded, the coordinator slot
 *  freed, and the prior valid record (if any) preserved. Never persists. */
export async function cancelScene(
  chatId: ChatId,
  body: { target: { branchId: string; messageId: string; variantId: string } },
): Promise<{ target: InsightsCompletionTarget & { chatId: string } }> {
  const response = await client.api.chats[":chatId"].insights.scene.cancel.$post(
    { param: { chatId }, json: body },
  );
  return unwrapRpc(response);
}

/** Server-authoritative Scene status for the target variant (SCN-12): drives
 *  reload/multi-tab hydration of the header loading state + edit preflight. */
export async function getSceneStatus(
  chatId: ChatId,
  body: { target: { branchId: string; messageId: string; variantId: string } },
): Promise<SceneStatusResponse> {
  const response = await client.api.chats[":chatId"].insights.scene.status.$post(
    { param: { chatId }, json: body },
  );
  return unwrapRpc(response);
}

/** Start a Scene history backfill run for the chat's active branch (SCN-15).
 *  `mode` defaults to `fill-missing` on the server. Idempotent: if an active run
 *  already exists it reattaches and returns its status instead of starting a
 *  duplicate. Returns the run's status; the client polls via getSceneBackfillStatus. */
export async function startSceneBackfill(
  chatId: ChatId,
  mode?: SceneBackfillMode,
): Promise<SceneBackfillStatusResponse> {
  const response = await client.api.chats[":chatId"].insights.scene.backfill.start.$post(
    { param: { chatId }, json: mode ? { mode } : {} },
  );
  return unwrapRpc(response);
}

/** Poll a backfill run's status (SCN-15). Drives progress/current-target/
 *  cancel/retry/resume + reload reattachment via the persisted runId. */
export async function getSceneBackfillStatus(
  chatId: ChatId,
  runId: string,
): Promise<SceneBackfillStatusResponse> {
  const response = await client.api.chats[":chatId"].insights.scene.backfill[":runId"].status.$post(
    { param: { chatId, runId } },
  );
  return unwrapRpc(response);
}

/** Request cancellation of a backfill run (SCN-15). Durable flag + aborts the
 *  owned in-memory controller; the active item is never persisted. Completed
 *  records are preserved. */
export async function cancelSceneBackfill(
  chatId: ChatId,
  runId: string,
): Promise<SceneBackfillStatusResponse> {
  const response = await client.api.chats[":chatId"].insights.scene.backfill[":runId"].cancel.$post(
    { param: { chatId, runId } },
  );
  return unwrapRpc(response);
}

/** Retry a backfill run's failed + unprocessed items (SCN-15). Succeeded items
 *  are never regenerated. No-op on a fully-succeeded run. */
export async function retrySceneBackfill(
  chatId: ChatId,
  runId: string,
): Promise<SceneBackfillStatusResponse> {
  const response = await client.api.chats[":chatId"].insights.scene.backfill[":runId"].retry.$post(
    { param: { chatId, runId } },
  );
  return unwrapRpc(response);
}

export async function generateObjectiveTasks(
  chatId: ChatId,
  input: { providerProfileId?: string; model?: string },
  options?: { signal?: AbortSignal },
): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective.generate.$post(
    { param: { chatId }, json: input },
    { init: { signal: options?.signal } },
  );
  return unwrapRpc(response);
}

export async function checkObjectiveCompletion(
  chatId: ChatId,
  input: { providerProfileId?: string; model?: string },
  options?: { signal?: AbortSignal },
): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective.check.$post(
    { param: { chatId }, json: input },
    { init: { signal: options?.signal } },
  );
  return unwrapRpc(response);
}

export async function addObjectiveTask(chatId: ChatId, description: string): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective.tasks.$post({ param: { chatId }, json: { description } });
  return unwrapRpc(response);
}

export async function updateObjectiveTask(chatId: ChatId, taskId: string, input: { description?: string; status?: ObjectiveTaskStatus }): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective.tasks[":taskId"].$patch({ param: { chatId, taskId: opaquePathSegment(taskId) }, json: input });
  return unwrapRpc(response);
}

export async function reorderObjectiveTasks(chatId: ChatId, taskIds: string[]): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective.tasks.reorder.$put({ param: { chatId }, json: { taskIds } });
  return unwrapRpc(response);
}

export async function deleteObjectiveTask(chatId: ChatId, taskId: string): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective.tasks[":taskId"].$delete({ param: { chatId, taskId: opaquePathSegment(taskId) } });
  return unwrapRpc(response);
}

export async function setObjectiveDescription(chatId: ChatId, objectiveDescription: string): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective.description.$put({ param: { chatId }, json: { objectiveDescription } });
  return unwrapRpc(response);
}

export async function setObjectiveMode(chatId: ChatId, mode: ObjectiveMode): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective.mode.$put({ param: { chatId }, json: { mode } });
  return unwrapRpc(response);
}

export async function updateObjectiveLongTermGoal(chatId: ChatId, input: { description?: string; status?: ObjectiveTaskStatus }): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective["long-term"].$patch({ param: { chatId }, json: input });
  return unwrapRpc(response);
}

export async function addObjectiveShortTermGoal(chatId: ChatId, description: string): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective["short-term"].$post({ param: { chatId }, json: { description } });
  return unwrapRpc(response);
}

export async function updateObjectiveShortTermGoal(chatId: ChatId, goalId: string, input: { description?: string; status?: ObjectiveTaskStatus }): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective["short-term"][":goalId"].$patch({ param: { chatId, goalId: opaquePathSegment(goalId) }, json: input });
  return unwrapRpc(response);
}

export async function deleteObjectiveShortTermGoal(chatId: ChatId, goalId: string): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective["short-term"][":goalId"].$delete({ param: { chatId, goalId: opaquePathSegment(goalId) } });
  return unwrapRpc(response);
}

export async function selectObjectiveShortTermGoal(chatId: ChatId, goalId: string): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective["short-term"].select.$put({ param: { chatId }, json: { goalId } });
  return unwrapRpc(response);
}

export async function updateObjectiveConfig(chatId: ChatId, input: {
  autoCheckFrequency?: number;
  contextWindow?: number;
  injectionDepth?: number;
  generatePrompt?: string;
  checkPrompt?: string;
  injectPrompt?: string;
  useChatModel?: boolean;
  providerProfileId?: string | null;
  model?: string | null;
}): Promise<AppSnapshot> {
  const response = await client.api.chats[":chatId"].insights.objective.config.$put({ param: { chatId }, json: input });
  return unwrapRpc(response);
}

// ─── Export ─────────────────────────────────────────────────────────────

export async function exportChatJsonl(chatId: ChatId): Promise<string> {
  const response = await client.api.chats[":chatId"]["export.jsonl"].$get({ param: { chatId } });
  if (!response.ok) throw new Error(`Request failed: ${response.status}`);
  return response.text();
}

export async function exportPromptTrace(traceId: string): Promise<Record<string, unknown>> {
  const response = await client.api["prompt-traces"][":traceId"].export.$get({ param: { traceId } });
  return unwrapRpc(response);
}

/**
 * Lazy-load the prompt-trace history for a chat, optionally scoped server-side
 * to a branch and/or message. Replaces the old promptTraceHistory snapshot
 * field (removed in TL-A2): the full history only crosses the wire when the
 * Trace tab is opened, not on every snapshot.
 */
export async function fetchTraceHistory(
  chatId: ChatId,
  opts?: { messageId?: string; branchId?: string },
): Promise<AppPromptTrace[]> {
  const response = await client.api.chats[":chatId"].traces.$get({
    param: { chatId },
    query: { messageId: opts?.messageId, branchId: opts?.branchId },
  });
  return unwrapRpc(response);
}

/**
 * Lazy branch-scoped live context preview (decoupled from navigation/
 * mutation responses so switching chats or branches never blocks on prompt
 * assembly). The server echoes the immutable { chatId, branchId } target so
 * the caller can reject a result that no longer matches the active branch.
 */
export async function fetchContextPreview(
  chatId: ChatId,
  branchId: ChatBranchId,
  signal?: AbortSignal,
): Promise<ContextPreviewResponse> {
  const response = await client.api.chats[":chatId"].branches[":branchId"]["context-preview"].$post(
    { param: { chatId, branchId } },
    { init: { signal } },
  );
  return unwrapRpc(response);
}
