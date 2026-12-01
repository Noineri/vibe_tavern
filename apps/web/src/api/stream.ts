import { getGatewayBaseUrl, getMobileToken } from "./client.js";
import { appendTokenQuery } from "../lib/mobile-token.js";
import { parseSSEStream, type ParseSSEStreamOptions } from "../lib/sse-parser.js";
import type { ProviderErrorCategory, RegenerateOverride } from "@vibe-tavern/api-contracts";
import { ProviderStreamError } from "./provider-stream-error.js";
import type { ChatGenerationStatus, DiceMode } from "./types.js";
import type { RpcErrorBody } from "./unwrap.js";
import type { z } from "zod";
import type { attachmentSchema } from "@vibe-tavern/api-contracts";
import { readCoauthorEditorState } from "../lib/coauthor-editor-snapshot.js";
import { useSnapshotStore } from "../stores/snapshot-store.js";
import type { GenerationMetadata } from "../lib/generation-metadata.js";

export interface StreamOpts {
  onGenerationContext?: ParseSSEStreamOptions["onGenerationContext"];
  onUserMessageSaved?: ParseSSEStreamOptions["onUserMessageSaved"];
  /** DMT-24b: the sidechat answer stream's swipe-run outcome tail frame
   *  (see sse-parser). The live answer path wires it; the send/regenerate/
   *  replay paths leave it unset (no toast on replay). */
  onSwipeRunOutcome?: ParseSSEStreamOptions["onSwipeRunOutcome"];
  onFinish?: ParseSSEStreamOptions["onFinish"];
  waitForStreamEnd?: boolean;
  signal?: AbortSignal;
  onEventId?: (id: string) => boolean | void;
  onStatus: (status: ChatGenerationStatus) => void;
  onChunk: (delta: string) => void;
  onReasoningChunk?: (delta: string) => void;
  onReasoningDone?: (info: { durationMs: number | null }) => void;
  onToolCall?: (info: { toolCallId: string; toolName: string; args: unknown }) => void;
  onToolInputStart?: (info: { toolCallId: string; toolName: string }) => void;
  onToolInputDelta?: (info: { toolCallId: string; delta: string }) => void;
  onToolResult?: (info: { toolCallId: string; toolName: string; output: unknown; isError: boolean }) => void;
  onCoauthorModule?: (info: { moduleId: string; skillId?: string }) => void;
  onGenerationMetadata?: (info: GenerationMetadata) => void;
}

/**
 * Unified SSE streaming helper for chat endpoints.
 * Single owner of the chat fetch + parseSSEStream path.
 */
export async function streamChatEndpoint(
  url: string,
  body: unknown,
  opts: StreamOpts,
  method: "POST" | "GET" = "POST",
): Promise<{ finishReason: string; usage?: Record<string, number>; metrics?: unknown }> {
  const baseUrl = getGatewayBaseUrl();
  const token = getMobileToken();
  opts.onStatus("preparing");

  const response = await fetch(appendTokenQuery(`${baseUrl}${url}`), {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    signal: opts.signal,
  });

  if (!response.ok) {
    opts.onStatus("failed");
    const errBody = await response.json().catch(() => null) as RpcErrorBody | null;
    const error = errBody?.error;
    if (error && typeof error === "object" && error.code === "VISION_NOT_SUPPORTED") {
      throw new Error("VISION_NOT_SUPPORTED");
    }
    // Typed 422 bodies from the chat message routes carry the discriminator in
    // a top-level `type` field — mirror unwrap.ts's sentinel mapping.
    const typed = (errBody as { type?: unknown } | null)?.type;
    if (typed === "vision_not_supported") {
      throw new Error("VISION_NOT_SUPPORTED");
    }
    if (typed === "voice_transcribe_unavailable") {
      throw new Error("VOICE_TRANSCRIBE_UNAVAILABLE");
    }
    const errorObj = typeof error === "object" ? error : undefined;
    const message =
      errorObj?.message
      || (typeof error === "string" ? error : undefined)
      || `Stream request failed: ${response.status}`;
    const category = typeof errorObj?.details?.category === "string"
      ? (errorObj.details.category as ProviderErrorCategory)
      : "unknown";
    const code = errorObj?.code ?? (errBody as { code?: string } | null)?.code;
    throw new ProviderStreamError(message, category, code, {
      httpStatus: response.status,
      partialSaved: !!errorObj && "partialSaved" in errorObj && errorObj.partialSaved === true,
      userMessageSaved: !!errorObj && "userMessageSaved" in errorObj && errorObj.userMessageSaved === true,
    });
  }

  if (response.status === 204) { opts.onStatus("idle"); return { finishReason: "not-running" }; }

  opts.onStatus("streaming");
  return parseSSEStream({
    response,
    signal: opts.signal,
    onEventId: opts.onEventId,
    onStatus: opts.onStatus,
    onChunk: opts.onChunk,
    onReasoningChunk: opts.onReasoningChunk,
    onReasoningDone: opts.onReasoningDone,
    onToolCall: opts.onToolCall,
    onToolInputStart: opts.onToolInputStart,
    onToolInputDelta: opts.onToolInputDelta,
    onToolResult: opts.onToolResult,
    onCoauthorModule: opts.onCoauthorModule,
    onGenerationMetadata: opts.onGenerationMetadata,
    onGenerationContext: opts.onGenerationContext,
    onUserMessageSaved: opts.onUserMessageSaved,
    onSwipeRunOutcome: opts.onSwipeRunOutcome,
    onFinish: opts.onFinish,
    waitForStreamEnd: opts.waitForStreamEnd,
  });
}

/** One cursor gate for every GET replay consumer. Never re-POST on reconnect. */
export function streamReplayEndpoint(url: string, after: number, opts: StreamOpts) {
  if (!Number.isSafeInteger(after) || after < 0) throw new RangeError("Invalid replay cursor");
  let cursor = after;
  return streamChatEndpoint(`${url}?after=${after}`, undefined, {
    ...opts,
    onEventId: (id) => {
      const seq = Number(id);
      if (!Number.isSafeInteger(seq) || seq <= cursor) return false;
      cursor = seq;
      return opts.onEventId?.(id);
    },
  }, "GET");
}

/** Convenience: send message stream */
export const sendStream = (
  chatId: string,
  input: { content: string; attachments?: z.infer<typeof attachmentSchema>[]; diceMode?: DiceMode; pendingRevision?: number; experienceAttachmentId?: string; experienceQueueRevision?: number; experienceSessionRevision?: number; storyCardCommit?: { stagedRevision: number }; prefill?: string },
  opts: StreamOpts,
) => {
  const state = useSnapshotStore.getState();
  const coauthorEditorState = state.activeChat?.id === chatId && state.activeChat.mode === "coauthor" && state.character
    ? readCoauthorEditorState(chatId, state.character.id)
    : undefined;
  return streamChatEndpoint(
    `/api/chats/${chatId}/messages/stream`,
    { ...input, ...(coauthorEditorState ? { coauthorEditorState } : {}) },
    opts,
  );
};

/** Convenience: regenerate message stream */
export const regenerateStream = (
  chatId: string,
  messageId: string,
  opts: StreamOpts,
  /** Optional per-request regenerate override. Undefined → legacy empty body. */
  override?: RegenerateOverride,
) => streamChatEndpoint(`/api/chats/${chatId}/messages/${messageId}/regenerate/stream`, override ?? {}, opts);

/** Convenience: generate reply stream */
export const generateReplyStream = (
  chatId: string,
  opts: StreamOpts,
) => streamChatEndpoint(`/api/chats/${chatId}/generate-reply/stream`, {}, opts);

/** Convenience: continue message stream (LS-4a) — no body; the continuation
 *  text resolves server-side from the target message's selected variant. */
export const continueStream = (
  chatId: string,
  messageId: string,
  opts: StreamOpts,
) => streamChatEndpoint(`/api/chats/${chatId}/messages/${messageId}/continue/stream`, {}, opts);
