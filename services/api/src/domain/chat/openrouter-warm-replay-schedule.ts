import { compareOpenRouterMoney, isRecord, resolveOpenRouterWarmingLimits, type OpenRouterWarmingCaps } from "@vibe-tavern/domain";
import { FLEX_BUDGET_MS } from "../../infrastructure/ai/openrouter-flex-retry.js";
import type { OpenRouterObservation } from "../../infrastructure/ai/provider-execution-types.js";
import { isWarmCount, matchesPaidWarmEcho, type OpenRouterManualDecision, type OpenRouterReplayDecision, type resolvePaidWarmRoute } from "./openrouter-replay-admission.js";

export type SavedWarmLimits = NonNullable<ReturnType<typeof resolveOpenRouterWarmingLimits>>;
export type ObservedReplayOutcome = "hit" | "miss" | "unknown";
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

/** Shared receipt interpretation: one bounded completion whose cache echo matches the verified pin.
 * `inputTokensUpperBound` is the only lane difference — null means the lane has no local input estimate. */
function replayClassifier(outputTokensUpperBound: number, inputTokensUpperBound: number | null, pin: NonNullable<ReturnType<typeof resolvePaidWarmRoute>>) {
  return (value: unknown, receipt: OpenRouterObservation): ObservedReplayOutcome => {
    if (!boundedWarmCompletion(value, outputTokensUpperBound, true) || !isWarmCount(receipt.cacheReadTokens)
      || !isWarmCount(receipt.inputTokens) || receipt.cacheReadTokens > receipt.inputTokens
      || (inputTokensUpperBound !== null && receipt.inputTokens > inputTokensUpperBound)
      || !matchesPaidWarmEcho({ provider: receipt.provider ?? null, serviceTier: receipt.serviceTier ?? null,
        endpointTag: receipt.endpointTag ?? null, pinMismatch: receipt.pinMismatch ?? null }, pin)) return "unknown";
    return receipt.cacheReadTokens > 0 ? "hit" : "miss";
  };
}

export function classifyReplay(decision: ApprovedReplay, pin: NonNullable<ReturnType<typeof resolvePaidWarmRoute>>) {
  return replayClassifier(decision.outputTokensUpperBound, decision.inputTokensUpperBound, pin);
}

/** The manual lane keeps every check of classifyReplay except the input-token bound, which was the byte
 * estimate deleted with the manual money gates (owner ruling 2026-12-18): a provider statistic is no
 * longer rejected because a local estimate says otherwise. The output bound stays. */
export function classifyManualReplay(decision: ApprovedManualReplay, pin: NonNullable<ReturnType<typeof resolvePaidWarmRoute>>) {
  return replayClassifier(decision.outputTokensUpperBound, null, pin);
}
