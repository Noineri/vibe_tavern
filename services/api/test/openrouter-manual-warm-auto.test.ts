// ORR-109 — the warm goes where Auto routes it. The owner's principle of 2026-12-23 (verbatim in
// the plan repository): a manual warm is an ordinary user request to the chosen model with the
// current prompt and the answer limited to one token; an ordinary request can be sent under
// OpenRouter Auto, where it goes wherever OpenRouter routes it, with no endpoint named. The pins
// run on the production wiring — the factory the app runs, the real manual actions, the real
// preparation and the real dispatch flight — against a captured fake transport:
// 1. a model without a pinned route is offered the action with the empty route, in both absence
//    shapes (a null routeTag and no preference object at all);
// 2. a click sends exactly one request — no catalogue lookup; a body with no provider, no
//    service_tier and no cache_control, with max_tokens 1 and stream false — and the flight's
//    ledger row has an ordinary Auto row's shape (no endpoint tag, the answered tier);
// 3. the receipt classifies on the reported counts alone, whatever provider it names — above zero
//    a hit, at zero a miss;
// 4. the unit-level admission: Auto admits with a null wire and no catalogue; a broken binding and
//    a malformed reasoning budget still refuse;
// 5. a manual hit under Auto starts no warming series — nothing automatic follows the click.
// No live provider and no network probe: every request lands on the fake transport.
import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, OpenRouterRequestStore } from "@vibe-tavern/db";
import { EventBus, GENERATION_MODE, PROVIDER_AUTH_KIND } from "@vibe-tavern/domain";
import { createOpenRouterCacheWarmService } from "../src/domain/chat/openrouter-cache-warm-factory.js";
import { OpenRouterMetering } from "../src/domain/chat/openrouter-metering.js";
import { decideOpenRouterManual, type OpenRouterReplayAdmissionInput } from "../src/domain/chat/openrouter-replay-admission.js";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS } from "../src/server/server-runtime.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { testFetch } from "./test-fetch-seam.js";
import { guardModelDiscovery } from "./model-discovery-guard.js";

guardModelDiscovery("openrouter.ai");

const api = "https://openrouter.ai/api/v1";
// An implicit-only Gemini model: a pinned manual hit on it starts a warming series (pinned in
// openrouter-cache-replay-service.test.ts), so "no series under Auto" below is the route gate's
// verdict, not the model's.
const model = "google/gemini-4-carbon";
const origin = Date.parse("2040-01-01T00:00:00Z");

class AutoClock {
  private at = origin;
  private jobs = new Map<number, { at: number; run: () => void | Promise<void> }>();
  private ticket = 0;
  now = (): number => this.at;
  schedule = (at: number, run: () => void | Promise<void>): (() => void) => {
    const id = this.ticket++;
    this.jobs.set(id, { at, run });
    return () => { this.jobs.delete(id); };
  };
  jump(to: number): Promise<unknown> {
    this.at = to;
    const due = [...this.jobs.entries()].filter(([, job]) => job.at <= this.at);
    for (const [id, job] of due) this.jobs.delete(id);
    const runs = due.map(([, job]) => Promise.resolve(job.run()));
    return Promise.all(runs);
  }
}

/** One macrotask of separation, the suite's `drain`: lets the armReplay continuation's store reads
 * settle before the clock moves on. */
const drain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function setup(preferences?: { routeTag: null }) {
  const root = await mkdtemp(join(tmpdir(), "vt-warm-auto-"));
  const stores = await createStoreContainer(":memory:", root);
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
  const created = await runtime.character.createFromScratch({ name: "Fixture", description: "Fixture", firstMessage: "Hello" });
  const chatId = created.activeChatId;
  const chat = await stores.chats.getById(chatId);
  if (!chat?.activeBranchId) throw new Error("Missing fixture branch");
  const branchId = chat.activeBranchId;
  await runtime.chatRuntime.prepareLiveTurn(chatId, "Question", model);
  // The Auto shapes: an explicit null routeTag, or no preference object at all — both are the
  // empty route the scope reads (ORR-109). `undefined` preferences omit the record entirely.
  const profile = await stores.providers.create({ name: "Fixture", providerPreset: "openrouter", endpoint: api, apiKey: "fixture",
    defaultModel: model, openRouterModelPreferences: preferences === undefined ? undefined : { [model]: preferences } });
  await stores.providers.saveCachedModels(profile.id, [{ modelSlug: model, modelName: "Fixture", capabilities: { vision: false } }]);
  const clock = new AutoClock();
  const mirror = new OpenRouterEndpointsMirror(root, () => new Date(clock.now()));
  const events = new EventBus();
  const meter = new OpenRouterMetering(new OpenRouterRequestStore(stores.db), events);
  const lookups: string[] = [];
  const warms: { body: Record<string, unknown>; bytes: string }[] = [];
  const reply = (id: string, cached: number, provider: string) => Response.json({ id, provider, service_tier: "default",
    choices: [{ finish_reason: "length", message: { role: "assistant", content: "Reply" } }],
    usage: { prompt_tokens: 5000, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 5 },
      prompt_tokens_details: { cached_tokens: cached }, cost: "0.0009" } });
  let onWarm = (): Response => reply(`warm-${warms.length}`, 4500, "Whatever Provider");
  const transport = testFetch(async (url, init) => {
    const path = String(url);
    // A catalogue lookup would mean the Auto click consulted the route catalogue; recorded and
    // answered harmlessly, and the pins below expect the list to stay empty.
    if (path.endsWith("/endpoints")) { lookups.push(path); return Response.json({ data: { id: model, endpoints: [] } }); }
    expect(path).toBe(`${api}/chat/completions`);
    expect(init?.method).toBe("POST");
    // No foreground generation runs in this fixture: every completions POST is a warm flight.
    const body: unknown = JSON.parse(String(init?.body));
    if (typeof body !== "object" || body === null || (body as Record<string, unknown>).max_tokens !== 1) {
      throw new Error("Expected the one-token warm body");
    }
    const record = body as Record<string, unknown>;
    warms.push({ body: record, bytes: String(init?.body) });
    return onWarm();
  });
  const service = createOpenRouterCacheWarmService(meter, mirror, stores, () => stores.providers.getById(profile.id),
    { clock, resolveFetch: async () => transport, chatRuntime: runtime.chatRuntime, manualCatalogueValidMs: OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS });
  /** The offered action, never an absence: these fixtures' Auto profiles always offer. */
  const offer = async () => {
    const action = await service.getManualReplay(chatId, branchId);
    if (!action || !("intent" in action)) throw new Error("Expected the offered Auto action");
    return action;
  };
  return { stores, profile, chatId, branchId, clock, meter, events, service, lookups, warms, offer,
    onWarm: (fn: typeof onWarm) => { onWarm = fn; } };
}

test("a model without a pinned route is offered the action with the empty route, in both Auto shapes", async () => {
  const shapes: ({ routeTag: null } | undefined)[] = [{ routeTag: null }, undefined];
  for (const preferences of shapes) {
    const h = await setup(preferences);
    try {
      const action = await h.offer();
      expect(action.intent.route).toBe("");
      expect(action.intent.model).toBe(model);
      // The offer is stable across reads: the empty route binds like a tag does.
      expect((await h.offer()).intent).toEqual(action.intent);
    } finally { h.service.dispose(); }
  }
});

test("a click sends one Auto request: no catalogue, no provider, no service tier, no markers, one token", async () => {
  const h = await setup({ routeTag: null });
  try {
    const action = await h.offer();
    const started = await h.service.startManualReplay(h.chatId, action.intent);
    if (!started) throw new Error("Expected the started action");
    // The classified outcome is the reported hit: the fake provider answered with a positive
    // cached count, and no pin echo stood in the way.
    expect(await started.done).toEqual({ outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 });
    // Exactly one request, and the catalogue was never consulted (ORR-109).
    expect(h.warms).toHaveLength(1);
    expect(h.lookups).toEqual([]);
    const body = h.warms[0]!.body;
    expect(body.model).toBe(model);
    expect(body.max_tokens).toBe(1);
    expect(body.stream).toBe(false);
    // The ordinary Auto request names no endpoint: no provider restriction, no service tier, no
    // cache markers — the pinned wire's three extras are all absent.
    expect(body.provider).toBeUndefined();
    expect(body.service_tier).toBeUndefined();
    expect(body.cache_control).toBeUndefined();
    // The ledger row the flight began has exactly an ordinary Auto row's shape: the unpinned route
    // facts the ledger keeps — no endpoint tag, the answered tier — beside the reported statistics
    // (the pinned route's tag is nowhere on it; the store's row mapping omits a NULL column's key,
    // so the read normalizes through ?? null).
    const rows = h.meter.cacheReceipts(h.chatId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.endpointTag ?? null).toBeNull();
    expect(rows[0]).toMatchObject({ purpose: "warm", serviceTier: "default", cost: "0.0009", cacheReadTokens: 4500 });
  } finally { h.service.dispose(); }
});

test("the receipt classifies on the reported counts alone, whatever provider it names", async () => {
  const h = await setup({ routeTag: null });
  try {
    const first = await h.offer();
    const started = await h.service.startManualReplay(h.chatId, first.intent);
    if (!started) throw new Error("Expected the started action");
    expect(await started.done).toEqual({ outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 });
    // The rotated action clicks again; this answer names another provider no catalogue knows and
    // reports zero cached tokens — a miss, read as reported (ORR-109).
    h.onWarm(() => Response.json({ id: "warm-second", provider: "Some Other Provider", service_tier: "default",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Reply" } }],
      usage: { prompt_tokens: 5000, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 }, cost: "0.0009" } }));
    const next = await h.offer();
    expect(next.intent.actionId).not.toBe(first.intent.actionId);
    const second = await h.service.startManualReplay(h.chatId, next.intent);
    if (!second) throw new Error("Expected the second started action");
    expect(await second.done).toEqual({ outcome: "miss", costUsd: "0.0009", cachedTokens: 0 });
    expect(h.warms).toHaveLength(2);
  } finally { h.service.dispose(); }
});

test("the admission admits Auto with a null wire and no catalogue; a broken binding and a malformed budget refuse", () => {
  const binding = (preference: OpenRouterReplayAdmissionInput["binding"]["preference"]): OpenRouterReplayAdmissionInput["binding"] => ({
    chatId: "chat", branchId: "branch", providerProfileId: "profile", keyRevision: "rev", model,
    connection: { endpoint: api, providerPreset: "openrouter", generationMode: GENERATION_MODE.chat, authKind: PROVIDER_AUTH_KIND.apiKey },
    preference,
  });
  // No catalogue at all: the Auto decision reads no catalogue and no endpoint.
  expect(decideOpenRouterManual({ now: origin, binding: binding({ routeTag: null }), route: undefined, settings: {} }))
    .toEqual({ admissible: true, wire: null });
  // A broken binding still refuses under Auto: no key revision, no credential to charge.
  expect(decideOpenRouterManual({ now: origin, binding: { ...binding({ routeTag: null }), keyRevision: "" }, settings: {} }))
    .toEqual({ admissible: false, reason: "unmatched-replay" });
  // A malformed reasoning budget still refuses under Auto: a non-numeric budget is unsendable.
  expect(decideOpenRouterManual({ now: origin, binding: binding({ routeTag: null }), settings: { reasoning: "high" } }))
    .toEqual({ admissible: false, reason: "unsupported-body" });
});

test("a manual hit under Auto starts no series — nothing automatic follows the click", async () => {
  const h = await setup({ routeTag: null });
  try {
    // A live lease is what lets a pinned hit arm a series at all; under Auto nothing may start.
    h.service.setVisible(h.chatId, h.branchId, "tab", true);
    const action = await h.offer();
    const started = await h.service.startManualReplay(h.chatId, action.intent);
    if (!started) throw new Error("Expected the started action");
    expect(await started.done).toEqual({ outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 });
    await drain(); // the series-mint continuation stands before the clock moves on
    h.onWarm(() => { throw new Error("no automatic warm may follow an Auto hit"); });
    // Well past a replay interval, lease renewed at every step: only the click's own request.
    for (let at = 60_000; at <= 660_000; at += 60_000) {
      await h.clock.jump(origin + at);
      h.service.setVisible(h.chatId, h.branchId, "tab", true);
    }
    await drain();
    expect(h.warms).toHaveLength(1);
    // And the ledger holds the click's row alone — no automatic row ever began.
    expect(h.meter.cacheReceipts(h.chatId)).toHaveLength(1);
  } finally { h.service.dispose(); }
});
