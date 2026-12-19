import { compareOpenRouterMoney, isRecord, resolveOpenRouterWarmingLimits, type OpenRouterWarmingCaps } from "@vibe-tavern/domain";
import type { ChatOpenRouterManualWarmProviderError } from "@vibe-tavern/api-contracts";
import type { OpenRouterRequest } from "@vibe-tavern/db";
import { FLEX_BUDGET_MS } from "../../infrastructure/ai/openrouter-flex-retry.js";
import type { OpenRouterObservation } from "../../infrastructure/ai/provider-execution-types.js";
import { isWarmCount, matchesPaidWarmEcho, type OpenRouterManualDecision, type OpenRouterReplayDecision, type resolvePaidWarmRoute } from "./openrouter-replay-admission.js";

export type SavedWarmLimits = NonNullable<ReturnType<typeof resolveOpenRouterWarmingLimits>>;
export type ObservedReplayOutcome = "hit" | "miss" | "unknown";
/** One dispatched request's settlement as its lane consumes it: the classified outcome with the ledger
 * row. `provider-error` is the dispatch-level classification of a refused or error-bearing answer —
 * never produced by the replay classifier — and carries the provider's own failure answer on that branch. */
export type WarmDispatchResult =
  | { outcome: ObservedReplayOutcome; row?: OpenRouterRequest }
  | { outcome: "provider-error"; row?: OpenRouterRequest; providerError: ChatOpenRouterManualWarmProviderError };
export type ApprovedReplay = Extract<OpenRouterReplayDecision, { admissible: true }>;
export type ApprovedManualReplay = Extract<OpenRouterManualDecision, { admissible: true }>;
type EpisodeLimits = Pick<SavedWarmLimits, "minutes" | "caps">;

/** Tightening is effective before dispatch; loosening never enlarges the original episode. */
export function tightenWarmLimits(captured: EpisodeLimits, current: EpisodeLimits): EpisodeLimits {
  const { usd, attempts } = captured.caps;
  return {
    minutes: Number(captured.minutes) <= Number(current.minutes) ? captured.minutes : current.minutes,
    caps: {
      usd: usd === null ? current.caps.usd : current.caps.usd === null || compareOpenRouterMoney(usd, current.caps.usd) <= 0 ? usd : current.caps.usd,
      attempts: attempts === null ? current.caps.attempts : current.caps.attempts === null ? attempts : Math.min(attempts, current.caps.attempts),
    },
  };
}

export function warmCountReached(attempts: number, caps: OpenRouterWarmingCaps): boolean {
  return caps.attempts !== null && attempts >= caps.attempts;
}

export function replayExpiresAt(completedAt: number, minutes: string): number {
  return Math.min(Number.MAX_SAFE_INTEGER, completedAt + Number(minutes) * 60_000);
}

export function replayRequestBudget(now: number, completedAt: number, minutes: string): number {
  return Math.max(0, Math.min(FLEX_BUDGET_MS, replayExpiresAt(completedAt, minutes) - now));
}

/** Receipt shape shared by both lanes; the sliding lane still excludes billable reasoning. */
export function boundedWarmCompletion(value: unknown, outputBound: number, allowReasoning: boolean): boolean {
  if (!isRecord(value) || value.error || !Array.isArray(value.choices) || value.choices.length !== 1 || !isRecord(value.choices[0]) || !isRecord(value.usage)) return false;
  const { finish_reason, message } = value.choices[0];
  const output = value.usage.completion_tokens;
  const details = value.usage.completion_tokens_details;
  if ((finish_reason !== "stop" && finish_reason !== "length") || !isRecord(message) || message.role !== "assistant"
    || message.tool_calls || message.function_call || !isWarmCount(output) || output > outputBound) return false;
  if (details != null && !isRecord(details)) return false;
  const reasoning = details?.reasoning_tokens;
  return allowReasoning ? reasoning == null || (isWarmCount(reasoning) && reasoning <= output)
    : !message.reasoning && !message.reasoning_details && (reasoning == null || reasoning === 0);
}

/** The manual lane's answer-shape check: one choice, a stop-or-length finish, an assistant message
 * without a tool call, and a usage block whose numbers are consistent (reasoning never exceeds the
 * completion). No output bound: the bound was the output half of the deleted cost quote, and a local
 * token estimate is no grounds to reject the provider's reliable statistics (owner ruling 2026-12-18). */
function manualWarmCompletion(value: unknown): boolean {
  if (!isRecord(value) || value.error || !Array.isArray(value.choices) || value.choices.length !== 1 || !isRecord(value.choices[0]) || !isRecord(value.usage)) return false;
  const { finish_reason, message } = value.choices[0];
  const output = value.usage.completion_tokens;
  const details = value.usage.completion_tokens_details;
  if ((finish_reason !== "stop" && finish_reason !== "length") || !isRecord(message) || message.role !== "assistant"
    || message.tool_calls || message.function_call || !isWarmCount(output)) return false;
  if (details != null && !isRecord(details)) return false;
  const reasoning = details?.reasoning_tokens;
  return reasoning == null || (isWarmCount(reasoning) && reasoning <= output);
}

/** Shared receipt interpretation: the lane's answer-shape check, then the reported counts and the
 * verified pin. `inputTokensUpperBound` is null for a lane with no local input estimate. */
function replayClassifier(shape: (value: unknown) => boolean, inputTokensUpperBound: number | null, pin: NonNullable<ReturnType<typeof resolvePaidWarmRoute>>) {
  return (value: unknown, receipt: OpenRouterObservation): ObservedReplayOutcome => {
    if (!shape(value) || !isWarmCount(receipt.cacheReadTokens)
      || !isWarmCount(receipt.inputTokens) || receipt.cacheReadTokens > receipt.inputTokens
      || (inputTokensUpperBound !== null && receipt.inputTokens > inputTokensUpperBound)
      || !matchesPaidWarmEcho({ provider: receipt.provider ?? null, serviceTier: receipt.serviceTier ?? null,
        endpointTag: receipt.endpointTag ?? null, pinMismatch: receipt.pinMismatch ?? null }, pin)) return "unknown";
    return receipt.cacheReadTokens > 0 ? "hit" : "miss";
  };
}

export function classifyReplay(decision: ApprovedReplay, pin: NonNullable<ReturnType<typeof resolvePaidWarmRoute>>) {
  // A locally estimated input bound is never grounds to reject the provider's reliable statistics
  // (owner ruling 2026-12-18): only a reported bound may reject a receipt that exceeds it.
  const inputBound = decision.inputTokensEstimated ? null : decision.inputTokensUpperBound;
  return replayClassifier((value) => boundedWarmCompletion(value, decision.outputTokensUpperBound, true), inputBound, pin);
}

/** The manual lane classifies on the answer's shape and the reported counts only (owner ruling
 * 2026-12-18): the input-token bound was the byte estimate and the output bound was the output half of
 * the cost quote, both deleted with the manual money gates — a provider statistic is never rejected
 * because a local estimate says otherwise. */
export function classifyManualReplay(pin: NonNullable<ReturnType<typeof resolvePaidWarmRoute>>) {
  return replayClassifier(manualWarmCompletion, null, pin);
}
