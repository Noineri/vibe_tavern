import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brandId, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import { characters, chatBranches, chats, createStoreContainer, OpenRouterRequestStore, type ProviderProfile } from "@vibe-tavern/db";
import { OpenRouterCacheObservationCollector, OPENROUTER_CACHE_OBSERVATIONS_MAX, OPENROUTER_CACHE_OBSERVATIONS_PER_CHAT } from "../src/domain/chat/openrouter-cache-observation-collector.js";
import { OpenRouterMetering, withOpenRouterChatMetering } from "../src/domain/chat/openrouter-metering.js";
import { dispatchWarmFlight } from "../src/domain/chat/openrouter-warm-dispatch.js";
import { realClock, type ManualDispatch, type ReplayEpisode } from "../src/domain/chat/openrouter-warm-episode-types.js";
import { fingerprintOpenRouterRequest } from "../src/domain/chat/openrouter-prefix-fingerprint.js";
import { getOpenRouterEndpointsMirror, setOpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-lookup.js";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { prepareOpenRouterRpFetch } from "../src/infrastructure/ai/openrouter-rp-routing.js";
import { serializeOpenRouterWarmRequest } from "../src/infrastructure/ai/openrouter-warm-request.js";
import type { OpenRouterPinWire } from "../src/domain/providers/provider-transport.js";
import { testFetch } from "./test-fetch-seam.js";

// The observation collector (implicit-cache report step 1): dispatch order is begin order, each
// receipt pairs with its own request exactly once however late or out of order it settles, warm
// rows carry their lane's kind, retention is bounded, and no prompt text is retained — asserted
// on the serialized state. Feeding runs through OpenRouterMetering and the real seams: the
// wrapped fetch of prepareOpenRouterRpFetch with a fake transport, and dispatchWarmFlight.

const COMPLETIONS = "https://openrouter.ai/api/v1/chat/completions";
const MODEL = "anthropic/test";
const TAG = "anthropic";
const SECRET_PROMPT = "PROMPT-TEXT-THAT-MUST-NOT-BE-RETAINED";

const originalFetch = globalThis.fetch;
const originalMirror = getOpenRouterEndpointsMirror();
beforeEach(() => { globalThis.fetch = originalFetch; setOpenRouterEndpointsMirror(originalMirror); });
afterAll(() => { globalThis.fetch = originalFetch; setOpenRouterEndpointsMirror(originalMirror); });

class ThrowingCollector extends OpenRouterCacheObservationCollector {
  override begin(): void { throw new Error("collector begin exploded"); }
  override complete(): void { throw new Error("collector complete exploded"); }
}

async function setup(collector?: OpenRouterCacheObservationCollector) {
  const root = await mkdtemp(join(tmpdir(), "vt-cache-observations-"));
  const stores = await createStoreContainer(":memory:", root);
  const start = Date.parse("2026-01-01T00:00:00Z");
  const timestamp = new Date(start).toISOString();
  stores.db.insert(characters).values({ id: "character", name: "Observations", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chats).values({ id: "chat", characterId: "character", activeBranchId: "branch", title: "Observations", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chatBranches).values({ id: "branch", chatId: "chat", label: "Branch", createdAt: timestamp }).run();
  const profile = await stores.providers.create({ name: "Observations", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1",
    apiKey: "fixture", defaultModel: MODEL, openRouterModelPreferences: { [MODEL]: { routeTag: TAG, cache: { enabled: true, ttl: "5m" } } } });
  if (!profile.keyRevision) throw new Error("The fixture must have a stored key revision");
  const requests = new OpenRouterRequestStore(stores.db);
  setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
  return { root, stores, profile, requests, start,
    meter: new OpenRouterMetering(requests, undefined, collector), collector };
}

const chatAttempt = (profile: ProviderProfile, sentAt: number, purpose: "chat" | "warm" = "chat") =>
  ({ sentAt, freeAttempt: false, providerProfileId: profile.id, keyRevision: profile.keyRevision!,
    chatId: "chat", branchId: "branch", purpose, model: MODEL }) as const;

function endpointsPayload() {
  return { data: { id: MODEL, endpoints: [{ tag: TAG, provider_name: "Anthropic", service_tier: null, supports_implicit_caching: false,
    pricing: { prompt: "0.000002", completion: "0.00001" } }] } };
}

function completionReply(id: string, promptTokens: number) {
  return Response.json({ id, object: "chat.completion", created: 0, model: MODEL, provider: "Anthropic", service_tier: "default",
    choices: [{ index: 0, message: { role: "assistant", content: "Reply" }, finish_reason: "stop" }],
    usage: { prompt_tokens: promptTokens, completion_tokens: 1, total_tokens: promptTokens + 1, cost: "0.01" } });
}

/** The real wiring: withOpenRouterChatMetering puts the collector's fingerprint key beside the
 * dispatch callback, the boundary computes the fingerprint from the parsed body, and the metering
 * feeds the collector. Returns the send half of the wrapped fetch against the given transport. */
async function wiredBoundarySend(h: Awaited<ReturnType<typeof setup>>, transport: ReturnType<typeof testFetch>) {
  const input = withOpenRouterChatMetering(h.meter, { generationBranch: () => brandId<ChatBranchId>("branch") }, brandId<ChatId>("chat"), {
    profile: h.profile, model: MODEL, rpRouting: true,
    prompt: { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: {} },
  });
  if (!input.openRouterFingerprintKey) throw new Error("The wiring must carry the fingerprint key");
  const prepared = await prepareOpenRouterRpFetch(input, transport);
  const fetch = prepared.fetch;
  if (!fetch) throw new Error("Missing wrapped transport");
  return { fingerprintKey: input.openRouterFingerprintKey, send: (messages: unknown[]) =>
    fetch(COMPLETIONS, { method: "POST", body: JSON.stringify({ model: MODEL, messages }) }).then((response) => response.text()) };
}

test("receipts settling out of order land on their own requests, in dispatch order, exactly once", async () => {
  const h = await setup(new OpenRouterCacheObservationCollector("pairing-key"));
  // The first dispatch's response is parked: its receipt cannot settle until released, so the
  // second dispatch settles first — the streams finish out of order.
  const releaseFirst = Promise.withResolvers<void>();
  let calls = 0;
  const transport = testFetch((url) => {
    if (String(url).endsWith("/endpoints")) return Response.json(endpointsPayload());
    if (++calls === 1) {
      return new Response(new ReadableStream<Uint8Array>({ async pull(controller) {
        await releaseFirst.promise;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ id: "generation-first", provider: "Anthropic", service_tier: "default",
          choices: [{ message: { content: "Reply" } }], usage: { prompt_tokens: 11, cost: "0.001" } })));
        controller.close();
      } }), { headers: { "content-type": "application/json" } });
    }
    return completionReply("generation-second", 22);
  });
  const { send } = await wiredBoundarySend(h, transport);
  const parkedReply = send([{ role: "user", content: `${SECRET_PROMPT} first` }]);
  await send([{ role: "user", content: `${SECRET_PROMPT} second` }]);
  releaseFirst.resolve();
  await parkedReply;

  const observations = h.collector!.observations("chat", "branch");
  expect(observations.map((observation) => [observation.sequence, observation.receipt?.inputTokens])).toEqual([[0, 11], [1, 22]]);
  expect(observations.every((observation) => observation.receipt?.ok === true)).toBe(true);
  // Each receipt landed once: the ledger rows carry the same one-to-one pairing.
  const rows = h.requests.listByChat("chat");
  expect(rows.map((row) => [row.generationId, row.inputTokens]).sort()).toEqual([["generation-first", 11], ["generation-second", 22]]);
  expect(observations.map((observation) => observation.requestId).sort()).toEqual(rows.map((row) => row.requestId).sort());
  expect(JSON.stringify(observations)).not.toContain(SECRET_PROMPT);
});

test("the serialized observation state holds hashes, numbers, ids and model names — nothing else", async () => {
  const h = await setup(new OpenRouterCacheObservationCollector("state-key"));
  const { send } = await wiredBoundarySend(h, testFetch((url) => {
    if (String(url).endsWith("/endpoints")) return Response.json(endpointsPayload());
    return completionReply("wired-generation", 3000);
  }));
  await send([{ role: "system", content: "Stable system" }, { role: "user", content: SECRET_PROMPT }]);
  const observations = h.collector!.observations("chat", "branch");
  const serialized = JSON.stringify(observations);
  expect(serialized).not.toContain(SECRET_PROMPT);
  expect(serialized).not.toContain("Stable system");
  expect(JSON.parse(serialized)).toEqual([{
    requestId: expect.any(String), sequence: 0, chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL,
    providerProfileId: h.profile.id, keyRevision: h.profile.keyRevision, routeTag: TAG, sentAt: expect.any(Number),
    fingerprint: { version: expect.any(Number), head: [expect.stringMatching(/^[0-9a-f]{32}$/), expect.stringMatching(/^[0-9a-f]{32}$/)], messages: 2,
      headBytes: expect.any(Number), headMessageBytes: [expect.any(Number), expect.any(Number)], settings: expect.stringMatching(/^[0-9a-f]{64}$/) },
    completedAt: expect.any(Number),
    // The pinned route's tier was verified, so the receipt carries the explicit false.
    receipt: { ok: true, inputTokens: 3000, provider: "Anthropic", serviceTier: "default", pinMismatch: false },
  }]);
});

test("a failed response carries no usage and is not a proven success", async () => {
  const h = await setup(new OpenRouterCacheObservationCollector("refusal-key"));
  const { send } = await wiredBoundarySend(h, testFetch((url) => {
    if (String(url).endsWith("/endpoints")) return Response.json(endpointsPayload());
    return Response.json({ error: { message: "refused" } }, { status: 400 });
  }));
  await send([{ role: "user", content: SECRET_PROMPT }]);
  const [observation] = h.collector!.observations("chat", "branch");
  expect(observation?.receipt).toEqual({ ok: false });
  expect(observation?.completedAt).toEqual(expect.any(Number));
  expect(h.requests.listByChat("chat")[0]).toMatchObject({ cost: "0", inputTokens: null });
});

test("a collector that throws cannot fail the request or the ledger write", async () => {
  const h = await setup(new ThrowingCollector("throwing-key"));
  const { send } = await wiredBoundarySend(h, testFetch((url) => {
    if (String(url).endsWith("/endpoints")) return Response.json(endpointsPayload());
    return completionReply("wired-generation", 3000);
  }));
  const reply = await send([{ role: "user", content: SECRET_PROMPT }]);
  expect(reply).toContain("wired-generation");
  expect(h.requests.listByChat("chat")).toHaveLength(1);
  expect(h.requests.listByChat("chat")[0]).toMatchObject({ generationId: "wired-generation", inputTokens: 3000, cost: "0.01" });
  expect(h.collector!.observations("chat", "branch")).toEqual([]);
});

test("a request that never settles stays pending and is never paired", async () => {
  const h = await setup(new OpenRouterCacheObservationCollector("pending-key"));
  const first = h.meter.begin(chatAttempt(h.profile, h.start));
  const second = h.meter.begin(chatAttempt(h.profile, h.start + 1));
  second.settle({ sentAt: h.start + 1, inputTokens: 5 }, { ok: true });
  const pending = h.collector!.pending("chat", "branch");
  expect(pending.map((observation) => [observation.sequence, observation.requestId])).toEqual([[0, first.requestId]]);
  expect(pending[0]?.receipt).toBeUndefined();
  expect(pending[0]?.completedAt).toBeUndefined();
  // The settled neighbour kept its own receipt.
  const settled = h.collector!.observations("chat", "branch").find((observation) => observation.requestId === second.requestId);
  expect(settled?.receipt).toEqual({ ok: true, inputTokens: 5 });
  // Completing the pending row pairs it with its own receipt only.
  h.collector!.complete(first.requestId, { ok: true, inputTokens: 9 });
  expect(h.collector!.pending("chat", "branch")).toEqual([]);
  expect(h.collector!.observations("chat", "branch").find((observation) => observation.requestId === first.requestId)?.receipt).toEqual({ ok: true, inputTokens: 9 });
});

test("a duplicate complete changes nothing", async () => {
  const h = await setup(new OpenRouterCacheObservationCollector("idempotent-key"));
  const begun = h.meter.begin(chatAttempt(h.profile, h.start));
  h.collector!.complete(begun.requestId, { ok: true, inputTokens: 7 });
  h.collector!.complete(begun.requestId, { ok: true, inputTokens: 99 });
  const [observation] = h.collector!.observations("chat", "branch");
  expect(observation?.receipt).toEqual({ ok: true, inputTokens: 7 });
  // A receipt for a request that was never begun pairs with nothing.
  expect(() => h.collector!.complete("never-begun", { ok: true })).not.toThrow();
  expect(h.collector!.observations("chat", "branch")).toHaveLength(1);
});

test("manual and automatic warm flights carry their purpose and kind, fingerprinted from the body they send", async () => {
  const h = await setup(new OpenRouterCacheObservationCollector("warm-key"));
  const wire: OpenRouterPinWire = { model: MODEL, provider: { only: [TAG], allow_fallbacks: false }, service_tier: "default" };
  const candidate = { replayIdentity: "warm-identity", providerProfileId: h.profile.id, keyRevision: h.profile.keyRevision!,
    model: MODEL, routeTag: TAG, serviceTier: "default" as const, messagesBytes: JSON.stringify([{ role: "user", content: SECRET_PROMPT }]), settings: { max_tokens: 1 } };
  const flight = (episode: ManualDispatch | ReplayEpisode, id: string, tokens: number) => dispatchWarmFlight({
    flights: new Map(), clock: realClock, meter: h.meter, canAttempt: () => true, manualEligible: () => true,
    stopEpisode: () => undefined, record: () => undefined, episode,
    fetcher: testFetch(async () => completionReply(id, tokens)), profile: h.profile,
    decision: { wire }, now: h.start, timeoutMs: 5_000, classify: () => "unknown",
  });
  const replayForegroundBegun = h.meter.begin(chatAttempt(h.profile, h.start + 10));
  const foreground = h.meter.receipt(replayForegroundBegun.requestId);
  if (!foreground) throw new Error("The fixture foreground row must exist");
  const manual: ManualDispatch = {
    chatId: "chat", branchId: "branch", lane: "manual", attempts: 0, controller: new AbortController(),
    capture: { candidate, requestId: "warm-capture-source" },
    foreground: { providerProfileId: h.profile.id, keyRevision: h.profile.keyRevision! },
  };
  await flight(manual, "manual-warm-generation", 40);
  const replay: ReplayEpisode = {
    chatId: "chat", branchId: "branch", lane: "replay", capture: { candidate, requestId: replayForegroundBegun.requestId },
    foreground, foregroundCompletedAt: h.start + 10, settled: "0", attempts: 0, attempted: false, leaseBound: false,
    controller: new AbortController(), nextAt: h.start + 1_000,
  };
  await flight(replay, "automatic-warm-generation", 41);
  const [chat, manualWarm, automaticWarm] = h.collector!.observations("chat", "branch");
  expect(chat).toMatchObject({ purpose: "chat" });
  expect(manualWarm).toMatchObject({ purpose: "warm", warmKind: "manual", model: MODEL, routeTag: TAG, receipt: { ok: true, inputTokens: 40 } });
  expect(automaticWarm).toMatchObject({ purpose: "warm", warmKind: "automatic", model: MODEL, routeTag: TAG, receipt: { ok: true, inputTokens: 41 } });
  // The warm fingerprint is the one shared derivation over the exact body the flight sent —
  // never a second one.
  const expected = fingerprintOpenRouterRequest(h.collector!.fingerprintKey, JSON.parse(serializeOpenRouterWarmRequest(candidate, wire)) as Record<string, unknown>);
  expect(manualWarm?.fingerprint).toEqual(expected);
  expect(automaticWarm?.fingerprint).toEqual(expected);
  expect(JSON.stringify(h.collector!.observations("chat", "branch"))).not.toContain(SECRET_PROMPT);
});

test("the retention caps hold under many requests", () => {
  const collector = new OpenRouterCacheObservationCollector("caps-key");
  const begin = (chatId: string, index: number) => collector.begin({ requestId: `${chatId}-${index}`, chatId, branchId: "branch",
    purpose: "chat", model: MODEL, providerProfileId: "profile", keyRevision: "key", routeTag: null, sentAt: index,
    fingerprint: fingerprintOpenRouterRequest(collector.fingerprintKey, { messages: [{ role: "user", content: `turn ${index}` }] }) });
  begin("chat-a", 0);
  // The collector numbers the observations itself, in begin order.
  expect(collector.observations("chat-a", "branch")[0]?.sequence).toBe(0);
  // Per-chat window: 20 dispatches on one chat retain only the latest few, in sequence order.
  for (let index = 1; index < 20; index++) begin("chat-a", index);
  const retained = collector.observations("chat-a", "branch");
  expect(retained).toHaveLength(OPENROUTER_CACHE_OBSERVATIONS_PER_CHAT);
  expect(retained.map((observation) => observation.sequence)).toEqual(Array.from({ length: OPENROUTER_CACHE_OBSERVATIONS_PER_CHAT },
    (_, index) => index + 20 - OPENROUTER_CACHE_OBSERVATIONS_PER_CHAT));
  // An evicted request's receipt pairs with nothing.
  collector.complete("chat-a-0", { ok: true });
  expect(collector.observations("chat-a", "branch").some((observation) => observation.requestId === "chat-a-0")).toBe(false);
  // Global cap: flooding many chats pushes the earliest chats' observations out entirely —
  // beyond what the per-chat window alone would keep — and the total stays within the cap.
  const floodedChats = 40;
  for (let chat = 0; chat < floodedChats; chat++) for (let index = 0; index < 10; index++) begin(`flood-${chat}`, index);
  let total = 0;
  for (let chat = 0; chat < floodedChats; chat++) total += collector.observations(`flood-${chat}`, "branch").length;
  expect(total).toBeLessThanOrEqual(OPENROUTER_CACHE_OBSERVATIONS_MAX);
  expect(collector.observations("flood-0", "branch")).toHaveLength(0);
  expect(collector.observations(`flood-${floodedChats - 1}`, "branch")).toHaveLength(OPENROUTER_CACHE_OBSERVATIONS_PER_CHAT);
});
