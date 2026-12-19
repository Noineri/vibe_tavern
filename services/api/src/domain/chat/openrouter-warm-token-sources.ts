import { isRecord } from "@vibe-tavern/domain";
import { openRouterWarmPromptBodyEquals, type OpenRouterPreparedReplayBody } from "./openrouter-warm-episode-types.js";
import { countTokens } from "../../infrastructure/ai/tokenizer-service.js";

// The input-token number an automatic warm reservation needs, in the owner's source order
// (owner ruling 2026-12-18): the provider's statistics for the completed request first — the
// foreground receipt, read at the call site; then the actual input tokens of the previous request
// with the identical prepared body; then, when there is none, the project's existing server
// tokenizer over the prepared messages, with the margin the context budget's own use applies.
// Never bytes: the pre-estimate counts tokens over the role-labelled text, the same shape the
// context budget counts its history pieces in. A local estimate never overrides a reported number.

/** Prepared bodies this process dispatched, keyed by their ledger row id, oldest first. Bounded:
 * the previous identical request is always a recent one, and nothing resumes from memory on boot. */
const MAX_TRACKED_BODIES = 64;

export interface OpenRouterWarmTokenSource {
  /** Records the prepared body a dispatch sent, with the ledger row it settled into. */
  record(requestId: string, body: OpenRouterPreparedReplayBody): void;
  /** The most recent recorded request with an identical prepared body whose ledger row reported
   * input tokens; null when none of them reported a usable count. */
  previousIdenticalInputTokens(body: OpenRouterPreparedReplayBody, receipt: (requestId: string) => { inputTokens: number | null } | null): number | null;
  clear(): void;
}

export function createOpenRouterWarmTokenSource(): OpenRouterWarmTokenSource {
  const dispatched = new Map<string, OpenRouterPreparedReplayBody>();
  return {
    record(requestId: string, body: OpenRouterPreparedReplayBody): void {
      dispatched.set(requestId, body);
      while (dispatched.size > MAX_TRACKED_BODIES) {
        const oldest = dispatched.keys().next();
        if (oldest.done) break;
        dispatched.delete(oldest.value);
      }
    },
    previousIdenticalInputTokens(body: OpenRouterPreparedReplayBody, receipt: (requestId: string) => { inputTokens: number | null } | null): number | null {
      // Newest first: the previous identical request, not the oldest one. Equality is the same
      // prepared-body comparison the deferral uses.
      for (const [requestId, dispatchedBody] of [...dispatched.entries()].reverse()) {
        if (!openRouterWarmPromptBodyEquals(dispatchedBody, body)) continue;
        const tokens = receipt(requestId)?.inputTokens;
        if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0) return tokens;
      }
      return null;
    },
    clear(): void { dispatched.clear(); },
  };
}

/** The server tokenizer pre-estimate for a new prompt's prepared messages: the estimator the
 * context budget already uses, over the same role-labelled piece shape the budget counts its
 * history in. Never bytes. Null when the prepared body is not plain role/content text. */
export function estimateOpenRouterWarmInputTokens(messagesBytes: string, model: string | undefined): number | null {
  let parsed: unknown;
  try { parsed = JSON.parse(messagesBytes); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  let total = 0;
  for (const message of parsed) {
    if (!isRecord(message) || typeof message.role !== "string" || typeof message.content !== "string") return null;
    total += countTokens(`${message.role.toUpperCase()}: ${message.content}`, model);
  }
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}
