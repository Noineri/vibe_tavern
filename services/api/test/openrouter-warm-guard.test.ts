import { expect, test } from "bun:test";
import { COAUTHOR_TRANSPORT, GENERATION_MODE, PROVIDER_AUTH_KIND } from "@vibe-tavern/domain";
import { estimateOpenRouterCache } from "../src/domain/chat/openrouter-cache-state.js";
import { decideOpenRouterWarm, type OpenRouterWarmDecision, type OpenRouterWarmGuardInput } from "../src/domain/chat/openrouter-warm-guard.js";
import { deriveOpenRouterCachePolicy } from "../src/domain/providers/openrouter-cache-policy.js";
import { OPENROUTER_ENDPOINTS_REFRESH } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { parseOpenRouterEndpoints } from "../src/domain/providers/openrouter-endpoints-parser.js";

const now = Date.parse("2026-12-09T12:04:30.000Z");
const model = "anthropic/claude-sonnet-5";
const tag = "anthropic";
const transport = COAUTHOR_TRANSPORT.chatCompletions;
const prices = { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003", input_cache_write: "0.00000375", request: "0.00001" };

function input(pricing: Partial<Record<keyof typeof prices, string>> = prices): OpenRouterWarmGuardInput {
  const catalog = parseOpenRouterEndpoints({ data: { id: model, endpoints: [
    { tag, provider_name: "Anthropic", service_tier: null, supports_implicit_caching: false, pricing },
  ] } });
  const facts = {
    requestId: "foreground", sentAt: "2026-12-09T12:00:00.000Z", branchId: "branch", providerProfileId: "profile", keyRevision: "rev",
    cacheModel: model, cachePolicy: "claude", cacheRequestTtl: "5m", cachePrefixIdentity: "digest", cacheRouteTag: tag,
    cacheReadTokens: 0, cacheWriteTokens: 30_000, cacheEventAt: Date.parse("2026-12-09T12:00:00.000Z"),
  } as const;
  return {
    now,
    binding: {
      chatId: "chat", branchId: "branch", providerProfileId: "profile", keyRevision: "rev", model, prefixIdentity: "digest",
      connection: { endpoint: "https://openrouter.ai/api/v1", providerPreset: "openai_compat", generationMode: GENERATION_MODE.chat, authKind: PROVIDER_AUTH_KIND.apiKey },
      billingAuthScheme: "openrouter", preference: { routeTag: tag, cache: { enabled: true, ttl: "5m" }, warmingEnabled: true, warmingLimitUsd: "0.25", warmingLimitMinutes: "30" },
    },
    prefix: {
      chatId: "chat", estimate: estimateOpenRouterCache([facts], "branch", now),
      reportedRoute: { provider: "Anthropic", serviceTier: "default", endpointTag: null, pinMismatch: null },
      usage: { inputTokens: 30_020, cacheReadTokens: facts.cacheReadTokens, cacheWriteTokens: facts.cacheWriteTokens, reusablePrefixTokensLowerBound: 30_000 },
    },
    route: {
      refresh: { [OPENROUTER_ENDPOINTS_REFRESH]: true, loading: false, error: null, snapshot: { lastSuccessAt: new Date(now).toISOString(), catalog } },
      pricesFreshSince: now - 1_000,
      cachePolicy: deriveOpenRouterCachePolicy({ model, endpoint: catalog.endpoints[0], transport }),
      priceBasis: "openrouter-usd-billing-token",
      maxPriceSupported: true,
    },
    warmBody: { transport, cacheTtl: "5m", maxTokens: 1, inputTokensUpperBound: 30_040, outputTokensUpperBound: 1,
      hasReasoning: false, hasTools: false, hasMedia: false, requestTimeUpperBoundMs: 5_000 },
    allowance: { foregroundCompletedAt: now - 250_000, settledWarmChargesUsd: "0", outstandingReservationsUsd: "0", keySpendLimit: null },
  };
}

type Denied = Extract<OpenRouterWarmDecision, { admissible: false }>;
const denied = (reason: Denied["reason"]): Denied => ({ admissible: false, reason });

test("admits a paid 30k-token read only after reserving a complete early rewrite", () => {
  const ctx = input();
  expect(decideOpenRouterWarm(ctx)).toEqual({
    admissible: true,
    expectedHitCostUsd: "0.009145",
    savingIfOneRpHitUsd: "0.081",
    savingWithoutNextTurnUsd: "0",
    reservationUsd: "0.112675",
    wire: { model, service_tier: "default", provider: {
      only: [tag], allow_fallbacks: false, max_price: { prompt: "3", completion: "15", request: "0.00001" },
    } },
  });
  expect(decideOpenRouterWarm({ ...ctx, allowance: { ...ctx.allowance, outstandingReservationsUsd: "0.112675", settledWarmChargesUsd: "0.025" } }))
    .toEqual(denied("spend-limit"));
  expect(decideOpenRouterWarm({ ...ctx, allowance: { ...ctx.allowance, outstandingReservationsUsd: "0.112675", settledWarmChargesUsd: "0.02465" } }).admissible)
    .toBe(true);
});

test("does not claim savings without another RP hit or amortize against multiple hypothetical hits", () => {
  const ctx = input();
  expect(decideOpenRouterWarm(ctx)).toMatchObject({ savingWithoutNextTurnUsd: "0", expectedHitCostUsd: "0.009145" });
  for (const request of ["0.071865", "0.0718650000000000000001"]) {
    expect(decideOpenRouterWarm(input({ ...prices, request }))).toEqual(denied("no-economic-benefit"));
  }
  expect(decideOpenRouterWarm(input({ ...prices, request: "0.0718649999999999999999" })).admissible).toBe(true);
});

test("reserves all input at the higher rate when ordinary uncached input costs more than writing", () => {
  expect(decideOpenRouterWarm(input({ ...prices, input_cache_write: "0.000001" }))).toMatchObject({ reservationUsd: "0.090145" });
});

test("price caps are secondary and omitted only when unsupported; zero request tariff is known", () => {
  const ctx = input({ ...prices, request: "0" });
  expect(decideOpenRouterWarm(ctx)).toMatchObject({ wire: { provider: { max_price: { request: "0" } } } });
  expect(decideOpenRouterWarm({ ...ctx, route: { ...ctx.route, maxPriceSupported: false } })).toMatchObject({
    admissible: true, reservationUsd: "0.112665", wire: { provider: { only: [tag], allow_fallbacks: false } },
  });
  expect(decideOpenRouterWarm({ ...ctx, route: { ...ctx.route, maxPriceSupported: false }, allowance: { ...ctx.allowance, settledWarmChargesUsd: "0.25" } }))
    .toEqual(denied("spend-limit"));
});

test("uses exact fractional saved limits and refuses unsettled costs instead of taking their catalogue quote", () => {
  const ctx = input();
  for (const [warmingLimitUsd, admissible] of [["0.112675", true], ["0.1126749999999999999999", false], ["0.10", false]] as const) {
    expect(decideOpenRouterWarm({ ...ctx, binding: { ...ctx.binding, preference: { ...ctx.binding.preference, warmingLimitUsd } } }).admissible).toBe(admissible);
  }
  expect(decideOpenRouterWarm({ ...ctx, allowance: { ...ctx.allowance, settledWarmChargesUsd: null } })).toEqual(denied("unknown-spend"));
  expect(decideOpenRouterWarm({ ...ctx, allowance: { ...ctx.allowance, outstandingReservationsUsd: "-0.01" } })).toEqual(denied("unknown-spend"));
  expect(decideOpenRouterWarm({ ...ctx, allowance: { ...ctx.allowance, settledWarmChargesUsd: "0.25" } })).toEqual(denied("spend-limit"));
});

test("respects a known key remainder without treating unknown or unlimited as exhausted", () => {
  const ctx = input();
  for (const remainingUsd of ["0", "-0.00001", "0.1126749999999999999999"]) {
    expect(decideOpenRouterWarm({ ...ctx, allowance: { ...ctx.allowance, keySpendLimit: { state: "limited", remainingUsd, limitUsd: "1", reset: null } } }))
      .toEqual(denied("key-limit"));
  }
  for (const state of ["unknown", "unlimited"] as const) {
    expect(decideOpenRouterWarm({ ...ctx, allowance: { ...ctx.allowance, keySpendLimit: { state, remainingUsd: null, limitUsd: null, reset: null } } }).admissible).toBe(true);
  }
});

test("refuses stale, failed, unverified, or incomplete route tariffs", () => {
  const ctx = input();
  const refresh = ctx.route.refresh!;
  for (const route of [
    { ...ctx.route, pricesFreshSince: now + 1 },
    { ...ctx.route, refresh: { ...refresh, error: "fetch-failed" } as const },
    { ...ctx.route, refresh: { loading: false, error: null, snapshot: refresh.snapshot } },
  ]) {
    expect(decideOpenRouterWarm({ ...ctx, route })).toEqual(denied("unverified-route"));
  }
  for (const key of Object.keys(prices) as (keyof typeof prices)[]) {
    expect(decideOpenRouterWarm(input({ ...prices, [key]: undefined }))).toEqual(denied("unknown-price"));
  }
});

test("only a matched live 5m sliding entry can be warmed", () => {
  const ctx = input();
  const estimate = ctx.prefix.estimate!;
  for (const provenance of [
    { ...estimate.provenance, policy: "gemini" } as const,
    { ...estimate.provenance, ttl: "1h" } as const,
    { ...estimate.provenance, branchId: "other" },
    { ...estimate.provenance, providerProfileId: "other" },
    { ...estimate.provenance, keyRevision: "rotated" },
    { ...estimate.provenance, model: "other/model" },
    { ...estimate.provenance, routeTag: "other" },
    { ...estimate.provenance, prefixIdentity: "changed" },
  ]) {
    expect(decideOpenRouterWarm({ ...ctx, prefix: { ...ctx.prefix, estimate: { ...estimate, provenance } } })).toEqual(denied("unmatched-cache"));
  }
  for (const prefix of [
    { ...ctx.prefix, chatId: "other" },
    { ...ctx.prefix, estimate: { ...estimate, state: "expired" } as const },
    { ...ctx.prefix, estimate: null },
  ]) {
    expect(decideOpenRouterWarm({ ...ctx, prefix })).toEqual(denied("unmatched-cache"));
  }
  expect(decideOpenRouterWarm({ ...ctx, route: { ...ctx.route, cachePolicy: { kind: "observational" } } })).toEqual(denied("unsupported-cache-policy"));
  if (ctx.route.cachePolicy.kind !== "explicit") throw new Error("fixture must have explicit cache policy");
  expect(decideOpenRouterWarm({ ...ctx, route: { ...ctx.route, cachePolicy: { ...ctx.route.cachePolicy, sliding: false } } }))
    .toEqual(denied("unsupported-cache-policy"));
});

test("does not treat the outbound stamp as a route echo or overlook a contradictory receipt", () => {
  const ctx = input();
  const route = ctx.prefix.reportedRoute!;
  for (const reportedRoute of [null, { ...route, provider: null }, { ...route, provider: "Different Provider" }, { ...route, serviceTier: null },
    { ...route, serviceTier: "flex" }, { ...route, endpointTag: "other" }, { ...route, pinMismatch: true }]) {
    expect(decideOpenRouterWarm({ ...ctx, prefix: { ...ctx.prefix, reportedRoute } })).toEqual(denied("unmatched-cache"));
  }
  const refresh = ctx.route.refresh!;
  const snapshot = refresh.snapshot!;
  const other = { ...snapshot.catalog.endpoints[0]!, tag: "claude-on-aws" };
  const catalog = { ...snapshot.catalog, endpoints: [...snapshot.catalog.endpoints, other] };
  expect(decideOpenRouterWarm({ ...ctx, route: { ...ctx.route, refresh: { ...refresh, snapshot: { ...snapshot, catalog } } } })).toEqual(denied("unmatched-cache"));
});

test("today's estimate, counts, fresh catalogue and API key without the paid-path proofs cannot admit", () => {
  const ctx = input();
  expect(decideOpenRouterWarm({ ...ctx, binding: { ...ctx.binding, billingAuthScheme: null },
    prefix: { ...ctx.prefix, reportedRoute: null }, route: { ...ctx.route, priceBasis: null } }).admissible).toBe(false);
  expect(decideOpenRouterWarm({ ...ctx, route: { ...ctx.route, priceBasis: null } })).toEqual(denied("unknown-price"));
  for (const billingAuthScheme of [null] as const) {
    expect(decideOpenRouterWarm({ ...ctx, binding: { ...ctx.binding, billingAuthScheme } })).toEqual(denied("unsupported-auth"));
  }
  expect(decideOpenRouterWarm({ ...ctx, binding: { ...ctx.binding, billingAuthScheme: "byok" } }).admissible).toBe(true);
  const connection = ctx.binding.connection;
  expect(decideOpenRouterWarm({ ...ctx, binding: { ...ctx.binding, connection: { ...connection, authKind: PROVIDER_AUTH_KIND.chatgptPlan } } }))
    .toEqual(denied("unsupported-auth"));
  expect(decideOpenRouterWarm({ ...ctx, binding: { ...ctx.binding, connection: { ...connection, endpoint: "https://openrouter.example/api/v1" } } }))
    .toEqual(denied("unverified-route"));
});

test("only bounded text-only Chat Completions with max_tokens 1 can be admitted", () => {
  const ctx = input();
  for (const patch of [
    { maxTokens: 0 }, { hasReasoning: true }, { hasTools: true }, { hasMedia: true }, { hasReasoning: null },
    { transport: COAUTHOR_TRANSPORT.responses }, { outputTokensUpperBound: 2 }, { outputTokensUpperBound: null },
  ]) {
    expect(decideOpenRouterWarm({ ...ctx, warmBody: { ...ctx.warmBody, ...patch } })).toEqual(denied("unsupported-body"));
  }
  for (const inputTokensUpperBound of [null, 29_999, 30_000.1, Infinity]) {
    expect(decideOpenRouterWarm({ ...ctx, warmBody: { ...ctx.warmBody, inputTokensUpperBound } })).toEqual(denied("unbounded-input"));
  }
});

test("requires consistent measured token facts and a prefix-attributable lower bound", () => {
  const ctx = input();
  const usage = ctx.prefix.usage;
  for (const patch of [
    { cacheReadTokens: null }, { cacheWriteTokens: null }, { inputTokens: null }, { inputTokens: 29_999 },
    { cacheReadTokens: 200 }, { reusablePrefixTokensLowerBound: null }, { reusablePrefixTokensLowerBound: 30_001 },
  ]) {
    expect(decideOpenRouterWarm({ ...ctx, prefix: { ...ctx.prefix, usage: { ...usage, ...patch } } })).toEqual(denied("unproven-tokens"));
  }
  expect(decideOpenRouterWarm({ ...ctx, prefix: { ...ctx.prefix, usage: { ...usage, cacheReadTokens: 30_000, cacheWriteTokens: 0 } } }).admissible)
    .toBe(true);
});

test("uses the original foreground completion and requires time for a read before expiry", () => {
  const ctx = input();
  const binding = { ...ctx.binding, preference: { ...ctx.binding.preference, warmingLimitMinutes: "5" } };
  expect(decideOpenRouterWarm({ ...ctx, binding }).admissible).toBe(true);
  expect(decideOpenRouterWarm({ ...ctx, binding, allowance: { ...ctx.allowance, foregroundCompletedAt: now - 295_000 } })).toEqual(denied("time-limit"));
  expect(decideOpenRouterWarm({ ...ctx, warmBody: { ...ctx.warmBody, requestTimeUpperBoundMs: 30_000 } })).toEqual(denied("time-limit"));
  expect(decideOpenRouterWarm({ ...ctx, warmBody: { ...ctx.warmBody, requestTimeUpperBoundMs: null } })).toEqual(denied("time-limit"));
  for (const preference of [{ ...binding.preference, warmingEnabled: false }, { ...binding.preference, warmingLimitMinutes: "1.5" }, { ...binding.preference, warmingLimitUsd: undefined }]) {
    expect(decideOpenRouterWarm({ ...ctx, binding: { ...binding, preference } })).toEqual(denied("invalid-preference"));
  }
});
