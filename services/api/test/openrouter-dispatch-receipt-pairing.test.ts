import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { characters, chatBranches, chats, createStoreContainer, OpenRouterRequestStore, type ProviderProfile } from "@vibe-tavern/db";
import { OpenRouterMetering } from "../src/domain/chat/openrouter-metering.js";
import { dispatchWarmFlight } from "../src/domain/chat/openrouter-warm-dispatch.js";
import { realClock, type ManualDispatch } from "../src/domain/chat/openrouter-warm-episode-types.js";
import { getOpenRouterEndpointsMirror, setOpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-lookup.js";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { prepareOpenRouterRpFetch } from "../src/infrastructure/ai/openrouter-rp-routing.js";
import type { OpenRouterPinWire } from "../src/domain/providers/provider-transport.js";
import { testFetch } from "./test-fetch-seam.js";

// Characterization of the dispatch↔receipt pairing (implicit-cache report step 1, tests before
// changes): every dispatch through the final provider request boundary pairs with exactly one
// ledger row, `begin` mints the row and `settle` fills it, and a warm flight settles its own row
// in dispatchWarmFlight. These pins hold before and after the observation collector lands.

const COMPLETIONS = "https://openrouter.ai/api/v1/chat/completions";
const MODEL = "anthropic/test";
const TAG = "anthropic";

const originalFetch = globalThis.fetch;
const originalMirror = getOpenRouterEndpointsMirror();
beforeEach(() => { globalThis.fetch = originalFetch; setOpenRouterEndpointsMirror(originalMirror); });
afterAll(() => { globalThis.fetch = originalFetch; setOpenRouterEndpointsMirror(originalMirror); });

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "vt-dispatch-pairing-"));
  const stores = await createStoreContainer(":memory:", root);
  const start = Date.parse("2026-01-01T00:00:00Z");
  const timestamp = new Date(start).toISOString();
  stores.db.insert(characters).values({ id: "character", name: "Pairing", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chats).values({ id: "chat", characterId: "character", activeBranchId: "branch", title: "Pairing", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chatBranches).values({ id: "branch", chatId: "chat", label: "Branch", createdAt: timestamp }).run();
  const profile = await stores.providers.create({ name: "Pairing", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1",
    apiKey: "fixture", defaultModel: MODEL, openRouterModelPreferences: { [MODEL]: { routeTag: TAG, cache: { enabled: true, ttl: "5m" } } } });
  if (!profile.keyRevision) throw new Error("The fixture must have a stored key revision");
  const requests = new OpenRouterRequestStore(stores.db);
  const mirror = new OpenRouterEndpointsMirror(root);
  setOpenRouterEndpointsMirror(mirror);
  return { root, stores, profile, requests, meter: new OpenRouterMetering(requests), start };
}

const chatDispatch = (meter: OpenRouterMetering, profile: ProviderProfile, model: string) =>
  ({ sentAt: Date.now(), freeAttempt: false, providerProfileId: profile.id, keyRevision: profile.keyRevision!,
    chatId: "chat", branchId: "branch", purpose: "chat", model }) as const;

function endpointsPayload() {
  return { data: { id: MODEL, endpoints: [{ tag: TAG, provider_name: "Anthropic", service_tier: null, supports_implicit_caching: false,
    pricing: { prompt: "0.000002", completion: "0.00001" } }] } };
}

function completionReply(id: string) {
  return Response.json({ id, object: "chat.completion", created: 0, model: MODEL,
    provider: "Anthropic", service_tier: "default",
    choices: [{ index: 0, message: { role: "assistant", content: "Reply" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3000, completion_tokens: 1, total_tokens: 3001, cost: "0.01" } });
}

test("one dispatch through the wrapped RP fetch is one ledger row settled once", async () => {
  const h = await setup();
  const transport = testFetch((url) => {
    if (String(url).endsWith("/endpoints")) return Response.json(endpointsPayload());
    return completionReply("generation-1");
  });
  const prepared = await prepareOpenRouterRpFetch({ profile: h.profile, model: MODEL, rpRouting: true,
    prompt: { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: {} },
    openRouterDispatch: ({ sentAt, freeAttempt }) => h.meter.dispatch({ ...chatDispatch(h.meter, h.profile, MODEL), sentAt, freeAttempt }) }, transport);
  await (await prepared.fetch!(COMPLETIONS, { method: "POST", body: JSON.stringify({ model: MODEL, messages: [{ role: "system", content: "Stable" }, { role: "user", content: "Turn" }] }) })).text();
  const rows = h.requests.listByChat("chat");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ requestId: expect.any(String), purpose: "chat", providerProfileId: h.profile.id,
    keyRevision: h.profile.keyRevision, chatId: "chat", branchId: "branch", generationId: "generation-1",
    provider: "Anthropic", inputTokens: 3000, cost: "0.01", freeAttempt: false });
});

test("each call through the dispatch closure is its own row with its own request id", async () => {
  const h = await setup();
  let calls = 0;
  const transport = testFetch((url) => {
    if (String(url).endsWith("/endpoints")) return Response.json(endpointsPayload());
    return completionReply(`generation-${++calls}`);
  });
  const prepared = await prepareOpenRouterRpFetch({ profile: h.profile, model: MODEL, rpRouting: true,
    prompt: { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: {} },
    openRouterDispatch: ({ sentAt, freeAttempt }) => h.meter.dispatch({ ...chatDispatch(h.meter, h.profile, MODEL), sentAt, freeAttempt }) }, transport);
  const send = () => prepared.fetch!(COMPLETIONS, { method: "POST", body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "Turn" }] }) })
    .then((response) => response.text());
  await send();
  await send();
  const rows = h.requests.listByChat("chat");
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((row) => row.requestId)).size).toBe(2);
  expect(rows.map((row) => row.generationId).sort()).toEqual(["generation-1", "generation-2"]);
});

test("a begun row settles once, repeated settle calls add no row, an unsettled row keeps nulls", async () => {
  const h = await setup();
  const begun = h.meter.begin({ ...chatDispatch(h.meter, h.profile, MODEL), sentAt: h.start });
  expect(h.requests.listByChat("chat")).toHaveLength(1);
  begun.settle({ sentAt: h.start, generationId: "generation-settled", inputTokens: 12, cacheReadTokens: 4, cost: "0.001" });
  begun.settle({ sentAt: h.start, generationId: "generation-settled", inputTokens: 12, cacheReadTokens: 4, cost: "0.001" });
  const rows = h.requests.listByChat("chat");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ requestId: begun.requestId, generationId: "generation-settled", inputTokens: 12, cacheReadTokens: 4, cost: "0.001" });
  const pending = h.meter.begin({ ...chatDispatch(h.meter, h.profile, MODEL), sentAt: h.start + 1 });
  expect(h.requests.get(pending.requestId)).toMatchObject({ generationId: null, cost: null, inputTokens: null });
});

test("a warm flight begins and settles its own warm row", async () => {
  const h = await setup();
  const wire: OpenRouterPinWire = { model: MODEL, provider: { only: [TAG], allow_fallbacks: false }, service_tier: "default" };
  const episode: ManualDispatch = {
    chatId: "chat", branchId: "branch", lane: "manual", attempts: 0, controller: new AbortController(),
    capture: { candidate: { replayIdentity: "warm-identity", providerProfileId: h.profile.id, keyRevision: h.profile.keyRevision!,
      model: MODEL, routeTag: TAG, serviceTier: "default", messagesBytes: JSON.stringify([{ role: "user", content: "Warm turn" }]), settings: {} },
      requestId: "warm-capture-source" },
    foreground: { providerProfileId: h.profile.id, keyRevision: h.profile.keyRevision! },
  };
  const outcome = await dispatchWarmFlight({
    flights: new Map(), clock: realClock, meter: h.meter,
    canAttempt: () => true, manualEligible: () => true, stopEpisode: () => undefined, record: () => undefined,
    episode, fetcher: testFetch(async () => completionReply("warm-generation")), profile: h.profile,
    decision: { wire }, now: h.start, timeoutMs: 5_000, classify: () => "unknown",
  });
  expect(outcome?.receipt).toMatchObject({ generationId: "warm-generation", inputTokens: 3000 });
  const rows = h.requests.listByChat("chat");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ requestId: outcome?.row?.requestId, purpose: "warm", generationId: "warm-generation",
    inputTokens: 3000, cost: "0.01", chatId: "chat", branchId: "branch", providerProfileId: h.profile.id, keyRevision: h.profile.keyRevision });
});
