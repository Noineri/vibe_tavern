import {
  COAUTHOR_TRANSPORT, OPENROUTER_KEY_LIMIT_STATE, compareOpenRouterMoney, isOpenRouterMoney, isPositiveOpenRouterDecimal,
  isRecord, multiplyOpenRouterMoney, resolveOpenRouterWarmingLimits, sumOpenRouterMoney,
  type OpenRouterKeySpendLimit, type OpenRouterModelPreference,
} from "@vibe-tavern/domain";
import type { OpenRouterRequest } from "@vibe-tavern/db";
import type { OpenRouterPreparedReplay } from "../../infrastructure/ai/provider-execution-types.js";
import { deriveOpenRouterCachePolicy } from "../providers/openrouter-cache-policy.js";
import type { OpenRouterEndpoint, OpenRouterEndpointPriceKey } from "../providers/openrouter-endpoints-parser.js";
import { resolveOpenRouterRouting, type OpenRouterRoutingInput } from "../providers/openrouter-routing.js";
import type { OpenRouterPinWire } from "../providers/provider-transport.js";

export type OpenRouterWarmRouteEcho = Pick<OpenRouterRequest, "provider" | "serviceTier" | "endpointTag" | "pinMismatch">;

export interface OpenRouterWarmAllowance {
  /** Completion of the last foreground answer, never the latest warm. */
  foregroundCompletedAt: number;
  /** Confirmed warm charges for this episode. Null if unresolved without a reservation. */
  settledWarmChargesUsd: string | null;
  outstandingReservationsUsd: string | null;
  /** The settled warm charges of the key the reading does not yet reflect, pooled across every
   * chat and profile sharing the credential (owner ruling 2026-12-18). Null when one of them has
   * no cost — unknown spend is not counted as zero. Absent with no key budget at all. */
  settledKeySpendUsd?: string | null;
  /** The freshest reading of the key among the profiles sharing it. Unknown is not a zero cap. */
  keySpendLimit: OpenRouterKeySpendLimit | null;
}

export function isWarmCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function warmFitsTime(now: number, completedAt: number, minutes: string, duration: number | null, warmUntil?: number): boolean {
  if (!isWarmCount(now) || !isWarmCount(completedAt) || completedAt > now || !isWarmCount(duration) || duration === 0) return false;
  const end = BigInt(now) + BigInt(duration);
  const episodeEnd = BigInt(completedAt) + BigInt(minutes) * 60_000n;
  return warmUntil === undefined ? end <= episodeEnd : isWarmCount(warmUntil) && end < BigInt(warmUntil) && end < episodeEnd;
}

export function resolvePaidWarmRoute(input: OpenRouterRoutingInput & { now: number; pricesFreshSince: number }) {
  const pin = resolveOpenRouterRouting(input);
  const snapshot = input.refresh?.snapshot;
  const refreshedAt = snapshot ? Date.parse(snapshot.lastSuccessAt) : NaN;
  const rows = snapshot?.catalog.endpoints;
  const endpoint = rows?.find((row) => row.tag === input.tag);
  if (!endpoint || !rows || pin.kind !== "pin" || !isWarmCount(input.now) || !isWarmCount(refreshedAt)
    || !isWarmCount(input.pricesFreshSince) || refreshedAt < input.pricesFreshSince || refreshedAt > input.now) return null;
  return { wire: pin.wire, endpoint, rows };
}

export function matchesPaidWarmEcho(echo: OpenRouterWarmRouteEcho | null, route: NonNullable<ReturnType<typeof resolvePaidWarmRoute>>): boolean {
  const { wire, endpoint, rows } = route;
  if (!echo || echo.pinMismatch === true || echo.provider !== endpoint.providerName || echo.serviceTier !== wire.service_tier) return false;
  if (echo.endpointTag !== null) return echo.endpointTag === endpoint.tag;
  // Without an echoed tag, another endpoint with the same provider and tier makes the echo ambiguous.
  return !rows.some((row) => {
    if (row === endpoint || row.providerName !== echo.provider) return false;
    const tier = row.serviceTier;
    return tier === undefined || ![null, "flex", "priority", "ultrafast"].includes(tier) || (tier ?? "default") === echo.serviceTier;
  });
}

export function warmReservationDenial(allowance: OpenRouterWarmAllowance, capUsd: string | null, reservationUsd: string): "unknown-spend" | "spend-limit" | "key-limit" | null {
  const { settledWarmChargesUsd, outstandingReservationsUsd, settledKeySpendUsd, keySpendLimit } = allowance;
  if (!isOpenRouterMoney(settledWarmChargesUsd) || !isOpenRouterMoney(outstandingReservationsUsd)) return "unknown-spend";
  const unsettledUsd = sumOpenRouterMoney([outstandingReservationsUsd, reservationUsd]);
  if (capUsd !== null && compareOpenRouterMoney(sumOpenRouterMoney([settledWarmChargesUsd, unsettledUsd]), capUsd) > 0) return "spend-limit";
  // The key check counts the key's own settled spend between readings (owner ruling 2026-12-18):
  // a settled charge with no cost makes the sum unknown, and an unknown sum refuses the automatic
  // request — unknown spend is never counted as zero. With no reading of the key at all the key
  // check stays silent (the absent-balance ruling was given for the manual request; A1.5).
  if (keySpendLimit?.state === OPENROUTER_KEY_LIMIT_STATE.limited) {
    if (!isOpenRouterMoney(settledKeySpendUsd)) return "unknown-spend";
    if (!isPositiveOpenRouterDecimal(keySpendLimit.remainingUsd)
      || compareOpenRouterMoney(sumOpenRouterMoney([settledKeySpendUsd ?? "0", unsettledUsd]), keySpendLimit.remainingUsd) > 0) return "key-limit";
  }
  return null;
}

export interface OpenRouterReplayAdmissionInput {
  now: number;
  binding: { chatId: string; branchId: string; providerProfileId: string; keyRevision: string; model: string;
    connection: NonNullable<OpenRouterRoutingInput["connection"]>; preference?: OpenRouterModelPreference };
  capture: OpenRouterPreparedReplay;
  captureRequestId: string;
  foreground: OpenRouterWarmRouteEcho & Pick<OpenRouterRequest, "requestId" | "chatId" | "branchId" | "providerProfileId" | "keyRevision"
    | "generationId" | "purpose" | "cost" | "inputTokens">;
  route: { refresh: OpenRouterRoutingInput["refresh"]; pricesFreshSince: number };
  allowance: OpenRouterWarmAllowance & { attemptsUsed: number; requestTimeUpperBoundMs: number };
  /** The resolved fallback for the input-token number (owner ruling 2026-12-18): the actual input
   * tokens of the previous identical prepared body, or the server tokenizer pre-estimate with the
   * context budget's margin. Consulted only when the foreground receipt reports no number; a
   * local estimate never overrides a reported one. */
  inputTokensFallback?: { tokens: number; estimated: boolean } | null;
}

export type OpenRouterReplayDecision =
  | { admissible: true; reservationUsd: string; wire: OpenRouterPinWire; inputTokensUpperBound: number; outputTokensUpperBound: number;
      /** True when the input bound is the local pre-estimate: the classification must then never
       * reject the provider's reported counts for exceeding it (owner ruling 2026-12-18). */
      inputTokensEstimated: boolean }
  | { admissible: false; reason: "invalid-preference" | "unverified-route" | "unsupported-cache-policy" | "unmatched-replay" | "unsupported-body"
    | "unbounded-input" | "time-limit" | "attempt-limit" | "unknown-price" | "unknown-spend" | "spend-limit" | "key-limit" };

const deny = (reason: Extract<OpenRouterReplayDecision, { admissible: false }>["reason"]): OpenRouterReplayDecision => ({ admissible: false, reason });

function highestPrices(endpoint: OpenRouterEndpoint, inputTokens: number): OpenRouterEndpoint["pricing"] {
  const highest = { ...endpoint.pricing };
  for (const override of endpoint.pricingOverrides ?? []) {
    if (override.minPromptTokens !== undefined && inputTokens <= override.minPromptTokens) continue;
    for (const [key, quote] of Object.entries(override.pricing)) {
      const field = key as OpenRouterEndpointPriceKey;
      const current = highest[field];
      if (current === undefined || compareOpenRouterMoney(quote, current) > 0) highest[field] = quote;
    }
  }
  return highest;
}

function estimateOutputBound(settings: OpenRouterPreparedReplay["settings"]): number | null {
  // The Chat Completions contract notes that some providers enforce a 16-token floor.
  // The wire stays at one. Allow for a separately configured thinking budget in the estimate, without changing it.
  const documentedFloor = 16;
  const budgetFields = [["reasoning", "max_tokens"], ["thinking", "budget_tokens"]] as const;
  let bound = documentedFloor;
  for (const [field, key] of budgetFields) {
    const config = settings[field];
    if (config === undefined) continue;
    if (!isRecord(config)) return null;
    const budget = config[key];
    if (budget === undefined) continue;
    if (!isWarmCount(budget)) return null;
    bound += budget;
  }
  return isWarmCount(bound) ? bound : null;
}

/** The manual warm's admission result: the wire only — `null` is Auto (ORR-109), a request that
 * names no endpoint. The manual lane reserves nothing and bounds nothing (owner ruling
 * 2026-12-18); OpenRouterReplayDecision's reservationUsd, inputTokensUpperBound and
 * outputTokensUpperBound keep serving the automatic lane. The output estimate survives inside
 * admission solely as the sanity check on malformed reasoning settings — its number never leaves,
 * because it never bounds the provider's answer. */
export type OpenRouterManualDecision =
  | { admissible: true; wire: OpenRouterPinWire | null }
  | { admissible: false; reason: "unverified-route" | "unmatched-replay" | "unsupported-body" };

const denyManual = (reason: Extract<OpenRouterManualDecision, { admissible: false }>["reason"]): OpenRouterManualDecision =>
  ({ admissible: false, reason });

/** Admit the freshly assembled manual swipe on authority and wire shape alone; a manual request has no
 * foreground receipt. The manual warm is a deliberate paid action of the user, like an ordinary
 * generation (owner ruling 2026-12-18): no input bound, no output bound, no allowance, no price read —
 * OpenRouter's own error answers insufficient funds, and the metering ledger keeps recording actual charges.
 * A pinned route verifies its pin against the catalogue exactly as before; without one the warm is
 * admitted as Auto (ORR-109): no catalogue and no endpoint are read — the endpoint's `max_tokens`
 * support is not checked there, because the request names no endpoint and OpenRouter's own error
 * answers a refusal the way it answers insufficient funds (owner ruling of 2026-12-18). The binding
 * check and the malformed-reasoning-settings check stay in both arms. */
export function decideOpenRouterManual(input: {
  now: number;
  binding: OpenRouterReplayAdmissionInput["binding"];
  /** The click's verified catalogue; absent on an Auto click, which consults none. */
  route?: OpenRouterReplayAdmissionInput["route"];
  settings: OpenRouterPreparedReplay["settings"];
}): OpenRouterManualDecision {
  const { now, binding, route, settings } = input;
  const tag = binding.preference?.routeTag;
  // The output estimate stays as the admission-side sanity check on malformed reasoning settings (a
  // non-numeric budget is unsendable); its number no longer leaves admission and never bounds the
  // provider's answer — the manual lane classifies on the answer's shape and the reported counts.
  const outputTokensUpperBound = estimateOutputBound(settings);
  // Auto (ORR-109): no catalogue, no endpoint — the two checks that survive are the binding's and
  // the malformed-reasoning-settings one above.
  if (!tag) {
    if (!binding.chatId || !binding.branchId || !binding.providerProfileId || !binding.keyRevision) return denyManual("unmatched-replay");
    if (outputTokensUpperBound === null) return denyManual("unsupported-body");
    return { admissible: true, wire: null };
  }
  // The pinned arm always arrives with the click's verified catalogue; the absent-route shape is
  // the Auto one, handled above — a zero window with no refresh keeps the types honest and can
  // only answer the same `unverified-route` refusal.
  const pin = resolvePaidWarmRoute({ refresh: route?.refresh, pricesFreshSince: route?.pricesFreshSince ?? 0, now,
    model: binding.model, tag, connection: binding.connection });
  if (!pin) return denyManual("unverified-route");
  if (!binding.chatId || !binding.branchId || !binding.providerProfileId || !binding.keyRevision) return denyManual("unmatched-replay");
  if (!pin.endpoint.supportedParameters?.includes("max_tokens") || outputTokensUpperBound === null) return denyManual("unsupported-body");
  return { admissible: true, wire: pin.wire };
}

function replayReservation(endpoint: OpenRouterEndpoint, inputTokens: number, outputTokensUpperBound: number): string | null {
  const quote = highestPrices(endpoint, inputTokens);
  if (!isOpenRouterMoney(endpoint.pricing.prompt) || !isOpenRouterMoney(endpoint.pricing.completion) || !quote.prompt || !quote.completion) return null;
  const maxOutputRate = quote.internal_reasoning && compareOpenRouterMoney(quote.internal_reasoning, quote.completion) > 0 ? quote.internal_reasoning : quote.completion;
  const defaultWrite = quote.input_cache_write ?? "0";
  const longWrite = quote.input_cache_write_1h ?? "0";
  const possibleWrite = compareOpenRouterMoney(defaultWrite, longWrite) >= 0 ? defaultWrite : longWrite;
  // Budget the full uncached input and a possible additional write surcharge. A missing flat fee on a
  // token-priced quote is not a reason to synthesize a request rate in the catalogue or a charge in the ledger.
  return sumOpenRouterMoney([multiplyOpenRouterMoney(sumOpenRouterMoney([quote.prompt, possibleWrite]), inputTokens),
    multiplyOpenRouterMoney(maxOutputRate, outputTokensUpperBound), quote.request ?? "0"]);
}

/** Observational replay admission is about authority and budget, not proof of an existing cache entry.
 * It serves the automatic replay lane; the manual warm is admitted by `decideOpenRouterManual`. */
export function decideOpenRouterReplay(input: OpenRouterReplayAdmissionInput): OpenRouterReplayDecision {
  const { now, binding, capture, captureRequestId, foreground, route, allowance, inputTokensFallback } = input;
  const preference = binding.preference;
  const limits = resolveOpenRouterWarmingLimits(preference);
  if (!preference?.routeTag || preference.warmingEnabled !== true || !limits) return deny("invalid-preference");
  const pin = resolvePaidWarmRoute({ ...route, now, model: binding.model, tag: preference.routeTag, connection: binding.connection });
  if (!pin) return deny("unverified-route");
  if (!binding.chatId || !binding.branchId || !binding.providerProfileId || !binding.keyRevision || !captureRequestId || !capture.replayIdentity
    // The report's step 7: a manual hit's series anchors on the click's own warm-purpose row — no
    // generation id, the capture's requestId IS its row id; a chat-purpose foreground still must
    // carry its generation id.
    || (foreground.purpose !== "chat" && foreground.purpose !== "warm")
    || (foreground.purpose === "chat" && !foreground.generationId) || foreground.requestId !== captureRequestId || foreground.chatId !== binding.chatId
    || foreground.branchId !== binding.branchId || foreground.providerProfileId !== binding.providerProfileId || foreground.keyRevision !== binding.keyRevision
    || capture.providerProfileId !== binding.providerProfileId || capture.keyRevision !== binding.keyRevision || capture.model !== binding.model
    || capture.routeTag !== preference.routeTag || capture.serviceTier !== pin.wire.service_tier || !matchesPaidWarmEcho(foreground, pin)) return deny("unmatched-replay");
  if (!isOpenRouterMoney(foreground.cost)) return deny("unknown-spend");
  const { endpoint } = pin;
  if (!deriveOpenRouterCachePolicy({ model: binding.model, endpoint, transport: COAUTHOR_TRANSPORT.chatCompletions }).replayReadBenefit) return deny("unsupported-cache-policy");
  const outputTokensUpperBound = estimateOutputBound(capture.settings);
  if (!endpoint.supportedParameters?.includes("max_tokens") || outputTokensUpperBound === null) return deny("unsupported-body");
  // The input-token number in the owner's order (owner ruling 2026-12-18): the foreground receipt's
  // own statistics first; when they are missing, the resolved fallback (the previous identical
  // prepared body's reported count, then the tokenizer pre-estimate with the context margin).
  const reportedInputTokens = foreground.inputTokens;
  const inputBound = isWarmCount(reportedInputTokens) && reportedInputTokens > 0
    ? { tokens: reportedInputTokens, estimated: false }
    : inputTokensFallback && isWarmCount(inputTokensFallback.tokens) && inputTokensFallback.tokens > 0
      ? inputTokensFallback
      : null;
  if (!inputBound) return deny("unbounded-input");
  const inputTokens = inputBound.tokens;
  if (!isWarmCount(allowance.requestTimeUpperBoundMs) || allowance.requestTimeUpperBoundMs === 0
    || (limits && !warmFitsTime(now, allowance.foregroundCompletedAt, limits.minutes, allowance.requestTimeUpperBoundMs))) return deny("time-limit");
  if (limits && (!isWarmCount(allowance.attemptsUsed) || (limits.caps.attempts !== null && allowance.attemptsUsed >= limits.caps.attempts))) return deny("attempt-limit");

  const reservationUsd = replayReservation(endpoint, inputTokens, outputTokensUpperBound);
  if (reservationUsd === null) return deny("unknown-price");
  const denial = warmReservationDenial(allowance, limits?.caps.usd ?? null, reservationUsd);
  return denial ? deny(denial) : { admissible: true, reservationUsd, wire: pin.wire, inputTokensUpperBound: inputTokens, outputTokensUpperBound, inputTokensEstimated: inputBound.estimated };
}
