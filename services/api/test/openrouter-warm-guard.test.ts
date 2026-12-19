import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer } from "@vibe-tavern/db";
import { COAUTHOR_TRANSPORT, GENERATION_MODE, PROVIDER_AUTH_KIND } from "@vibe-tavern/domain";
import { estimateOpenRouterCache } from "../src/domain/chat/openrouter-cache-state.js";
import { decideOpenRouterWarm, type OpenRouterWarmDecision, type OpenRouterWarmGuardInput } from "../src/domain/chat/openrouter-warm-guard.js";
import { decideOpenRouterManual, decideOpenRouterReplay, type OpenRouterReplayAdmissionInput } from "../src/domain/chat/openrouter-replay-admission.js";
import { deriveOpenRouterCachePolicy } from "../src/domain/providers/openrouter-cache-policy.js";
import { OPENROUTER_ENDPOINTS_REFRESH, type OpenRouterEndpointsRefresh } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { parseOpenRouterEndpoints } from "../src/domain/providers/openrouter-endpoints-parser.js";
import { prepareManualDispatch } from "../src/domain/chat/openrouter-manual-dispatch.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";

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
    expect(decideOpenRouterWarm({ ...ctx, allowance: { ...ctx.allowance, settledKeySpendUsd: "0", keySpendLimit: { state: "limited", remainingUsd, limitUsd: "1", reset: null } } }))
      .toEqual(denied("key-limit"));
  }
  // The key's own settled spend between readings rides the same check: a charge of unknown cost
  // in the window refuses as unknown spend, never as zero (owner ruling 2026-12-18).
  expect(decideOpenRouterWarm({ ...ctx, allowance: { ...ctx.allowance, settledKeySpendUsd: null, keySpendLimit: { state: "limited", remainingUsd: "1", limitUsd: "1", reset: null } } }))
    .toEqual(denied("unknown-spend"));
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

test("sliding admission uses optional canonical caps, not older saved placeholders", () => {
  const ctx = input();
  const preference = { ...ctx.binding.preference, warmingLimitUsd: undefined, warmingCaps: { usd: null, attempts: null } };
  expect(decideOpenRouterWarm({ ...ctx, binding: { ...ctx.binding, preference } }).admissible).toBe(true);
  expect(decideOpenRouterWarm({ ...ctx, allowance: { ...ctx.allowance, attemptsUsed: 2 }, binding: { ...ctx.binding,
    preference: { ...preference, warmingCaps: { usd: null, attempts: 2 } } } })).toEqual(denied("attempt-limit"));
});

const carbonRates = { prompt: "0.000002", completion: "0.00001", internal_reasoning: "0.00001", input_cache_read: "0.0000001", input_cache_write: "0.0000001875" };

function replayInput(pricing: object = carbonRates, model = "google/gemini-4-carbon", tag = "google-ai-studio/flex", serviceTier: "default" | "flex" = "flex"): OpenRouterReplayAdmissionInput {
  const providerName = serviceTier === "flex" ? "Google AI Studio" : "OpenAI";
  const catalog = parseOpenRouterEndpoints({ data: { id: model, endpoints: [{ tag, provider_name: providerName, service_tier: serviceTier === "default" ? null : serviceTier,
    supports_implicit_caching: false, supported_parameters: ["max_tokens", "reasoning"], pricing }] } });
  const { chatId, branchId, providerProfileId, keyRevision, connection } = input().binding;
  const requestId = "matched-foreground";
  const refresh: OpenRouterEndpointsRefresh = { [OPENROUTER_ENDPOINTS_REFRESH]: true, loading: false, error: null,
    snapshot: { lastSuccessAt: new Date(now).toISOString(), catalog } };
  return {
    now, binding: { chatId, branchId, providerProfileId, keyRevision, model, connection: { ...connection, authKind: PROVIDER_AUTH_KIND.apiKey },
      preference: { routeTag: tag, warmingEnabled: true, warmingLimitMinutes: "30", warmingCaps: { usd: null, attempts: null } } },
    capture: { replayIdentity: "replay", providerProfileId, keyRevision, model, routeTag: tag, serviceTier, messagesBytes: '[{"role":"user","content":"text"}]',
      settings: { model, reasoning: { effort: "low" } } },
    captureRequestId: requestId,
    foreground: { requestId, chatId, branchId, providerProfileId, keyRevision, generationId: "upstream", purpose: "chat", cost: "0.01", inputTokens: 5000,
      provider: providerName, serviceTier, endpointTag: null, pinMismatch: null },
    route: { pricesFreshSince: now - 1, refresh },
    allowance: { foregroundCompletedAt: now - 270_000, requestTimeUpperBoundMs: 120_000, attemptsUsed: 0,
      settledWarmChargesUsd: "0", outstandingReservationsUsd: "0", keySpendLimit: null },
  };
}

test("manual admission carries the wire only, without a bound, allowance or price", () => {
  const ctx = replayInput();
  const manual = { now: ctx.now, binding: ctx.binding, route: ctx.route, settings: ctx.capture.settings };
  const decision = decideOpenRouterManual(manual);
  expect(decision).toMatchObject({ admissible: true, wire: { model: ctx.binding.model, service_tier: "flex",
    provider: { only: ["google-ai-studio/flex"], allow_fallbacks: false } } });
  // The manual lane reserves and bounds nothing (owner ruling 2026-12-18); no key limit, balance or
  // price can deny it, and no local output estimate bounds the provider's answer.
  expect(decision).not.toHaveProperty("reservationUsd");
  expect(decision).not.toHaveProperty("inputTokensUpperBound");
  expect(decision).not.toHaveProperty("outputTokensUpperBound");
  expect(decideOpenRouterManual({ ...manual, route: { ...ctx.route, pricesFreshSince: now + 1 } })).toEqual({ admissible: false, reason: "unverified-route" });
});

test("manual dispatch prepares offline and revalidates only the authority", async () => {
  const ctx = replayInput();
  const stores = await createStoreContainer(":memory:", await mkdtemp(join(tmpdir(), "vt-manual-dispatch-")));
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
  const created = await runtime.character.createFromScratch({ name: "Fixture", description: "Fixture", firstMessage: "Hello" });
  const chatId = created.activeChatId;
  const chat = await stores.chats.getById(chatId);
  if (!chat?.activeBranchId) throw new Error("Missing fixture branch");
  const row = await stores.providers.create({ name: "Fixture", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1",
    apiKey: "fixture", defaultModel: ctx.binding.model, openRouterModelPreferences: { [ctx.binding.model]: ctx.binding.preference! } });
  const profile = await stores.providers.getById(row.id);
  if (!profile) throw new Error("Missing fixture profile");
  await runtime.chatRuntime.prepareLiveTurn(chatId, "Unicode: café", ctx.binding.model);
  const reply = await runtime.chatRuntime.appendAssistantReply(chatId, "excluded", 1);
  const base = { chatId, branchId: chat.activeBranchId, messageId: reply.messageId, profile, chatRuntime: runtime.chatRuntime,
    route: ctx.route, now, revalidate: async () => ({ now }) };
  const approved = await prepareManualDispatch(base);
  expect(approved).toBeDefined();
  if (!approved) throw new Error("Expected admitted manual dispatch");
  expect(approved.candidate.messagesBytes).not.toContain("excluded");
  expect(approved.decision).toMatchObject({ admissible: true, wire: { service_tier: "flex" } });
  expect(approved.decision).not.toHaveProperty("outputTokensUpperBound");
  expect(await prepareManualDispatch({ ...base, revalidate: async () => null })).toBeUndefined();
  let revalidated = false;
  expect(await prepareManualDispatch({ ...base, route: { ...ctx.route, pricesFreshSince: now + 1 }, revalidate: async () => {
    revalidated = true;
    return { now };
  } })).toBeUndefined();
  expect(revalidated).toBe(false);
});

test("first Carbon Flex replay needs no TTL, prior cache hit, write, or request fee", () => {
  const ctx = replayInput();
  expect(decideOpenRouterReplay(ctx)).toEqual({ admissible: true, reservationUsd: "0.0110975", inputTokensUpperBound: 5000, outputTokensUpperBound: 16,
    inputTokensEstimated: false,
    wire: { model: ctx.binding.model, service_tier: "flex", provider: { only: ["google-ai-studio/flex"], allow_fallbacks: false } } });
  const byok = { ...ctx.foreground, isByok: true, cacheReadTokens: 0, cacheWriteTokens: 0 };
  expect(decideOpenRouterReplay({ ...ctx, foreground: byok }).admissible).toBe(true);
  expect(decideOpenRouterReplay(replayInput({ ...carbonRates, input_cache_write: undefined }))).toMatchObject({ admissible: true, reservationUsd: "0.01016" });
  expect(decideOpenRouterReplay(replayInput({ ...carbonRates, input_cache_read: "0" })).admissible).toBe(true);
  expect(decideOpenRouterReplay(replayInput({ ...carbonRates, request: "0.00003", internal_reasoning: "0.00002" }))).toMatchObject({ reservationUsd: "0.0112875" });
  expect(decideOpenRouterReplay({ ...ctx, capture: { ...ctx.capture, settings: { model: ctx.binding.model, reasoning: { max_tokens: 32 } } } }))
    .toMatchObject({ outputTokensUpperBound: 48, reservationUsd: "0.0114175" });
});

test("replay includes applicable conditional rates on a non-Google route", () => {
  const base = replayInput({ prompt: "0.000005", completion: "0.00003", input_cache_read: "0.0000005", input_cache_write: "0.00000625",
    overrides: [{ min_prompt_tokens: 272000, prompt: "0.00001", completion: "0.000045", input_cache_write: "0.0000125" }] }, "openai/gpt-5.6", "openai", "default");
  expect(decideOpenRouterReplay(base)).toMatchObject({ admissible: true, reservationUsd: "0.05673" });
  expect(decideOpenRouterReplay({ ...base, foreground: { ...base.foreground, inputTokens: 280_000 } })).toMatchObject({ admissible: true, reservationUsd: "6.30072" });
});

test("replay enforces time and the key limit even with blank local caps", () => {
  const ctx = replayInput();
  const setCaps = (usd: string | null, attempts: number | null) => ({ ...ctx.binding, preference: { ...ctx.binding.preference, warmingCaps: { usd, attempts } } });
  expect(decideOpenRouterReplay({ ...ctx, binding: setCaps("0.0110974999999999", null) })).toEqual({ admissible: false, reason: "spend-limit" });
  expect(decideOpenRouterReplay({ ...ctx, binding: setCaps("0.0110975", null) }).admissible).toBe(true);
  expect(decideOpenRouterReplay({ ...ctx, binding: setCaps(null, 1), allowance: { ...ctx.allowance, attemptsUsed: 1 } })).toEqual({ admissible: false, reason: "attempt-limit" });
  expect(decideOpenRouterReplay({ ...ctx, allowance: { ...ctx.allowance, attemptsUsed: 99 } }).admissible).toBe(true);
  expect(decideOpenRouterReplay({ ...ctx, allowance: { ...ctx.allowance, requestTimeUpperBoundMs: 1_800_000 } })).toEqual({ admissible: false, reason: "time-limit" });
  expect(decideOpenRouterReplay({ ...ctx, allowance: { ...ctx.allowance, settledKeySpendUsd: "0", keySpendLimit: { state: "limited", remainingUsd: "0", limitUsd: "1", reset: null } } })).toEqual({ admissible: false, reason: "key-limit" });
  expect(decideOpenRouterReplay({ ...ctx, allowance: { ...ctx.allowance, settledKeySpendUsd: "0.0110975", keySpendLimit: { state: "limited", remainingUsd: "0.0110975", limitUsd: "1", reset: null } } })).toEqual({ admissible: false, reason: "key-limit" });
  expect(decideOpenRouterReplay({ ...ctx, allowance: { ...ctx.allowance, settledKeySpendUsd: null, keySpendLimit: { state: "limited", remainingUsd: "1", limitUsd: "1", reset: null } } })).toEqual({ admissible: false, reason: "unknown-spend" });
  expect(decideOpenRouterReplay({ ...ctx, allowance: { ...ctx.allowance, settledWarmChargesUsd: null } })).toEqual({ admissible: false, reason: "unknown-spend" });
});

test("replay refuses stale prices, incomplete or mismatched bindings and receipts", () => {
  const ctx = replayInput();
  expect(decideOpenRouterReplay({ ...ctx, route: { ...ctx.route, pricesFreshSince: now + 1 } })).toEqual({ admissible: false, reason: "unverified-route" });
  expect(decideOpenRouterReplay({ ...ctx, captureRequestId: "former" })).toEqual({ admissible: false, reason: "unmatched-replay" });
  for (const patch of [{ branchId: "old" }, { serviceTier: "default" }, { provider: null }, { endpointTag: "google-ai-studio" }, { keyRevision: "rotated" }, { generationId: null }]) {
    expect(decideOpenRouterReplay({ ...ctx, foreground: { ...ctx.foreground, ...patch } })).toEqual({ admissible: false, reason: "unmatched-replay" });
  }
  expect(decideOpenRouterReplay({ ...ctx, foreground: { ...ctx.foreground, inputTokens: null } })).toEqual({ admissible: false, reason: "unbounded-input" });
  expect(decideOpenRouterReplay(replayInput({ ...carbonRates, completion: undefined }))).toEqual({ admissible: false, reason: "unknown-price" });
});

test("manual replay bypasses only automatic limits, not the current key allowance or receipt binding", () => {
  const ctx = replayInput();
  const binding = { ...ctx.binding, preference: { routeTag: ctx.capture.routeTag, warmingEnabled: false } };
  expect(decideOpenRouterReplay({ ...ctx, binding }, "manual").admissible).toBe(true);
  expect(decideOpenRouterReplay({ ...ctx, binding }, "auto")).toEqual({ admissible: false, reason: "invalid-preference" });
  const allowance = { ...ctx.allowance, settledKeySpendUsd: "0", keySpendLimit: { state: "limited" as const, remainingUsd: "0", limitUsd: "1", reset: null } };
  expect(decideOpenRouterReplay({ ...ctx, binding, allowance }, "manual")).toEqual({ admissible: false, reason: "key-limit" });
  expect(decideOpenRouterReplay({ ...ctx, binding, foreground: { ...ctx.foreground, keyRevision: "rotated" } }, "manual"))
    .toEqual({ admissible: false, reason: "unmatched-replay" });
});
