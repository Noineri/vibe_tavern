import { openRouterModelPreferenceSchema } from "@vibe-tavern/api-contracts";
import {
  COAUTHOR_TRANSPORT, OPENROUTER_CACHE_TTL, PROVIDER_AUTH_KIND,
  compareOpenRouterMoney, isOpenRouterMoney, multiplyOpenRouterMoney,
  openRouterPricePerMillion, resolveOpenRouterWarmingLimits, subtractOpenRouterMoney, sumOpenRouterMoney,
  type OpenRouterModelPreference, type ProviderAuthKind,
} from "@vibe-tavern/domain";
import type { OpenRouterCachePolicy } from "../providers/openrouter-cache-policy.js";
import type { OpenRouterEndpointsRefresh, OpenRouterEndpointsStatus } from "../providers/openrouter-endpoints-mirror.js";
import type { OpenRouterRoutingInput } from "../providers/openrouter-routing.js";
import type { OpenRouterPinWire } from "../providers/provider-transport.js";
import type { estimateOpenRouterCache } from "./openrouter-cache-state.js";

import { isWarmCount, matchesPaidWarmEcho, resolvePaidWarmRoute, warmFitsTime, warmReservationDenial,
  type OpenRouterWarmAllowance, type OpenRouterWarmRouteEcho } from "./openrouter-replay-admission.js";

export interface OpenRouterWarmGuardInput {
  now: number;
  binding: {
    chatId: string;
    branchId: string;
    providerProfileId: string;
    keyRevision: string;
    model: string;
    /** Identity of the reusable bytes in the prepared warm request. */
    prefixIdentity: string;
    connection: Omit<NonNullable<OpenRouterRoutingInput["connection"]>, "authKind"> & { authKind: ProviderAuthKind | null };
    billingAuthScheme: "openrouter" | "byok" | null;
    preference: OpenRouterModelPreference | undefined;
  };
  prefix: {
    /** Chat scope of the receipts from which the estimate was derived. */
    chatId: string;
    estimate: ReturnType<typeof estimateOpenRouterCache>;
    /** Echo evidence for the write and any renewal supporting this deadline, never from the outbound stamp. */
    reportedRoute: OpenRouterWarmRouteEcho | null;
    usage: {
      inputTokens: number | null;
      cacheReadTokens: number | null;
      cacheWriteTokens: number | null;
      /** Measured cached tokens conservatively attributable to these exact reusable bytes, not aggregate usage. */
      reusablePrefixTokensLowerBound: number | null;
    };
  };
  route: {
    refresh: OpenRouterEndpointsStatus | OpenRouterEndpointsRefresh | null;
    /** Earliest acceptable observation from the authorized admission refresh (epoch ms). */
    pricesFreshSince: number;
    /** ORR-51 policy for the selected endpoint in this very refresh, not a cached policy from the foreground turn. */
    cachePolicy: OpenRouterCachePolicy;
    /** USD for native billable units; receipt counts and bounds share that basis, cache rates replace prompt rates,
     * and there are no unmodeled billable components. An endpoint listing alone does not establish this. */
    priceBasis: "openrouter-usd-billing-token" | null;
    maxPriceSupported: boolean;
  };
  /** All shape and bound facts apply to the final warm body, not the preceding RP invocation. */
  warmBody: {
    transport: string;
    cacheTtl: string | null;
    maxTokens: number | null;
    hasReasoning: boolean | null;
    hasTools: boolean | null;
    hasMedia: boolean | null;
    inputTokensUpperBound: number | null;
    outputTokensUpperBound: number | null;
    /** Upper time allowance the dispatcher will enforce for a completed read. */
    requestTimeUpperBoundMs: number | null;
  };
  allowance: OpenRouterWarmAllowance & { attemptsUsed?: number };
}

type WarmDenial = "invalid-preference" | "unsupported-auth" | "unsupported-body" | "unverified-route" | "unsupported-cache-policy"
  | "unmatched-cache" | "unproven-tokens" | "unbounded-input" | "time-limit" | "unknown-price" | "no-economic-benefit"
  | "unknown-spend" | "spend-limit" | "key-limit" | "attempt-limit";

interface WarmProviderMaxPrice {
  /** Per million tokens for prompt and completion; per request for request. */
  prompt: string;
  completion: string;
  request: string;
}

export type OpenRouterWarmDecision =
  | { admissible: false; reason: WarmDenial }
  | { admissible: true; expectedHitCostUsd: string; savingIfOneRpHitUsd: string; savingWithoutNextTurnUsd: "0";
      reservationUsd: string; wire: OpenRouterPinWire & { provider: { max_price?: WarmProviderMaxPrice } } };

const deny = (reason: WarmDenial): OpenRouterWarmDecision => ({ admissible: false, reason });

/**
 * Pure paid-admission decision; ORR-62 owns the authorized refresh, fact production, reservation, dispatch and settlement.
 * Missing verified receipt echo, billing auth scheme or billing-token basis always denies admission.
 * Billing basis no longer gates admission (owner ruling 2026-12-10); catalogue rates remain the arithmetic basis, an approximation under BYOK.
 * A quote is not a receipt, and max_price is a second routing check, not a bound on cache tariffs, native usage or final charges.
 */
export function decideOpenRouterWarm(input: OpenRouterWarmGuardInput): OpenRouterWarmDecision {
  const { now, binding, prefix, route, warmBody, allowance } = input;
  const parsed = openRouterModelPreferenceSchema.safeParse(binding.preference);
  if (!parsed.success) return deny("invalid-preference");
  const { routeTag, cache, warmingEnabled } = parsed.data;
  const limits = resolveOpenRouterWarmingLimits(parsed.data);
  if (warmingEnabled !== true || !routeTag || cache?.enabled !== true || !limits) return deny("invalid-preference");
  if (binding.connection.authKind !== PROVIDER_AUTH_KIND.apiKey || binding.billingAuthScheme === null) return deny("unsupported-auth");
  if (warmBody.transport !== COAUTHOR_TRANSPORT.chatCompletions || warmBody.cacheTtl !== OPENROUTER_CACHE_TTL.fiveMinutes
    || warmBody.maxTokens !== 1 || warmBody.outputTokensUpperBound !== 1
    || warmBody.hasReasoning !== false || warmBody.hasTools !== false || warmBody.hasMedia !== false) return deny("unsupported-body");

  const { refresh, pricesFreshSince, cachePolicy } = route;
  const pin = resolvePaidWarmRoute({ now, pricesFreshSince, model: binding.model, tag: routeTag,
    connection: { ...binding.connection, authKind: binding.connection.authKind }, refresh: refresh ?? undefined });
  if (!pin) return deny("unverified-route");
  if (cachePolicy.kind !== "explicit" || cachePolicy.provider !== "claude" || cachePolicy.mode !== "request-level" || !cachePolicy.sliding
    || !cachePolicy.ttls.includes(OPENROUTER_CACHE_TTL.fiveMinutes) || !cachePolicy.ttls.includes(cache.ttl)) return deny("unsupported-cache-policy");

  const { estimate, reportedRoute: echo } = prefix;
  const provenance = estimate?.provenance;
  const warmUntil = estimate ? Date.parse(estimate.warmUntil) : NaN;
  if (!provenance || estimate?.state !== "warm" || !isWarmCount(warmUntil) || warmUntil <= now
    || !binding.chatId || prefix.chatId !== binding.chatId || !binding.branchId || provenance.branchId !== binding.branchId
    || !binding.providerProfileId || provenance.providerProfileId !== binding.providerProfileId
    || !binding.keyRevision || provenance.keyRevision !== binding.keyRevision || provenance.model !== binding.model || provenance.routeTag !== routeTag
    || !binding.prefixIdentity || provenance.prefixIdentity !== binding.prefixIdentity
    || provenance.policy !== cachePolicy.provider || provenance.ttl !== warmBody.cacheTtl) return deny("unmatched-cache");
  if (!matchesPaidWarmEcho(echo, pin)) return deny("unmatched-cache");

  const { inputTokens, cacheReadTokens, cacheWriteTokens, reusablePrefixTokensLowerBound: reusable } = prefix.usage;
  if (!isWarmCount(inputTokens) || !isWarmCount(cacheReadTokens) || !isWarmCount(cacheWriteTokens) || !isWarmCount(reusable) || reusable === 0
    || cacheReadTokens > inputTokens || cacheWriteTokens > inputTokens - cacheReadTokens
    || reusable > cacheReadTokens + cacheWriteTokens) return deny("unproven-tokens");
  const { inputTokensUpperBound, outputTokensUpperBound } = warmBody;
  if (!isWarmCount(inputTokensUpperBound) || inputTokensUpperBound < reusable) return deny("unbounded-input");
  if (!warmFitsTime(now, allowance.foregroundCompletedAt, limits.minutes, warmBody.requestTimeUpperBoundMs, warmUntil)) return deny("time-limit");
  const attempts = allowance.attemptsUsed;
  if (attempts !== undefined && (!isWarmCount(attempts) || (limits.caps.attempts !== null && attempts >= limits.caps.attempts))) return deny("attempt-limit");

  const { prompt, completion, request, input_cache_read: read, input_cache_write: write } = pin.endpoint.pricing;
  if (route.priceBasis !== "openrouter-usd-billing-token" || !isOpenRouterMoney(prompt) || !isOpenRouterMoney(completion) || !isOpenRouterMoney(request)
    || !isOpenRouterMoney(read) || !isOpenRouterMoney(write) || read !== cachePolicy.cacheReadPrice || write !== cachePolicy.writePrice5m) return deny("unknown-price");
  if (compareOpenRouterMoney(prompt, read) <= 0) return deny("no-economic-benefit");
  const outputCost = multiplyOpenRouterMoney(completion, outputTokensUpperBound);
  const expectedHitCostUsd = sumOpenRouterMoney([
    multiplyOpenRouterMoney(read, reusable), multiplyOpenRouterMoney(prompt, inputTokensUpperBound - reusable), outputCost, request,
  ]);
  // Count only the input discount against plain uncached RP, not a speculative rewrite avoided or multiple future hits.
  const savingIfOneRpHitUsd = multiplyOpenRouterMoney(subtractOpenRouterMoney(prompt, read), reusable);
  if (compareOpenRouterMoney(expectedHitCostUsd, savingIfOneRpHitUsd) >= 0) return deny("no-economic-benefit");

  const highestInput = compareOpenRouterMoney(prompt, write) >= 0 ? prompt : write;
  const reservationUsd = sumOpenRouterMoney([multiplyOpenRouterMoney(highestInput, inputTokensUpperBound), outputCost, request]);
  const denial = warmReservationDenial(allowance, limits.caps.usd, reservationUsd);
  if (denial) return deny(denial);

  const maxPrice = route.maxPriceSupported === true ? { prompt: openRouterPricePerMillion(prompt), completion: openRouterPricePerMillion(completion), request } : undefined;
  return {
    admissible: true, expectedHitCostUsd, savingIfOneRpHitUsd, savingWithoutNextTurnUsd: "0", reservationUsd,
    wire: { ...pin.wire, provider: { ...pin.wire.provider, ...(maxPrice ? { max_price: maxPrice } : {}) } },
  };
}
