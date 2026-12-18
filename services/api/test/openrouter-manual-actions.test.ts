import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, type OpenRouterRequest } from "@vibe-tavern/db";
import { OpenRouterManualActions, type OpenRouterManualActionsDeps } from "../src/domain/chat/openrouter-manual-actions.js";
import { OPENROUTER_ENDPOINTS_REFRESH } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { parseOpenRouterEndpoints } from "../src/domain/providers/openrouter-endpoints-parser.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";

const now = Date.parse("2026-12-09T12:04:30Z");
const model = "google/gemini-4-carbon";
const tag = "google-ai-studio/flex";

async function setup() {
  const stores = await createStoreContainer(":memory:", await mkdtemp(join(tmpdir(), "vt-manual-actions-")));
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
  const created = await runtime.character.createFromScratch({ name: "Fixture", description: "Fixture", firstMessage: "Hello" });
  const chatId = created.activeChatId;
  const chat = await stores.chats.getById(chatId);
  if (!chat?.activeBranchId) throw new Error("Missing branch");
  const branchId = chat.activeBranchId;
  const profile = await stores.providers.create({ name: "Fixture", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1",
    apiKey: "fixture", defaultModel: model, openRouterModelPreferences: { [model]: { routeTag: tag } } });
  await runtime.chatRuntime.prepareLiveTurn(chatId, "Question", model);
  await runtime.chatRuntime.appendAssistantReply(chatId, "Answer", 1);
  let authority = "first";
  let blocked = false;
  const catalog = parseOpenRouterEndpoints({ data: { id: model, endpoints: [{ tag, provider_name: "Google AI Studio", service_tier: "flex",
    supported_parameters: ["max_tokens"], pricing: { prompt: "0.000002", completion: "0.00001" } }] } });
  const deps: OpenRouterManualActionsDeps = {
    chatRuntime: runtime.chatRuntime, clock: { now: () => now, schedule: () => () => {} },
    resolveCurrent: async (scope) => scope.branchId === branchId ? { profile: (await stores.providers.getById(profile.id))!, keySpendLimit: null } : null,
    authority: async () => authority, lastMessage: (id) => stores.messages.getLastMessage(id), blocked: () => blocked,
    resolveFetch: async () => undefined, refresh: async () => ({ [OPENROUTER_ENDPOINTS_REFRESH]: true, loading: false, error: null,
      snapshot: { lastSuccessAt: new Date(now).toISOString(), catalog } }), reservations: () => "0", changed: () => {},
    dispatch: async () => ({ outcome: "hit", row: { cost: "0.001", cacheReadTokens: 42 } as OpenRouterRequest }),
  };
  return { chatId, branchId, deps, authority: (value: string) => { authority = value; }, blocked: (value: boolean) => { blocked = value; } };
}

test("offers a stable cold action, dispatches fresh preparation, reports charges and rotates its id", async () => {
  const h = await setup();
  const actions = new OpenRouterManualActions(h.deps);
  const first = await actions.getManualReplay(h.chatId, h.branchId);
  if (!first) throw new Error("Expected action");
  expect((await actions.getManualReplay(h.chatId, h.branchId))?.intent).toEqual(first.intent);
  const started = await actions.startManualReplay(h.chatId, first.intent);
  if (!started) throw new Error("Expected start");
  expect(await actions.startManualReplay(h.chatId, first.intent)).toBeUndefined();
  expect(await started.done).toEqual({ outcome: "hit", costUsd: "0.001", cachedTokens: 42 });
  const next = await actions.getManualReplay(h.chatId, h.branchId);
  expect(next?.intent.actionId).not.toBe(first.intent.actionId);
  expect(next?.lastResult?.cachedTokens).toBe(42);
  expect(await actions.startManualReplay(h.chatId, first.intent)).toBeUndefined();
  actions.dispose();
});

test("rejects stale authority and concurrent foreground work", async () => {
  const h = await setup();
  const actions = new OpenRouterManualActions(h.deps);
  const first = await actions.getManualReplay(h.chatId, h.branchId);
  if (!first) throw new Error("Expected action");
  h.authority("changed");
  expect(await actions.startManualReplay(h.chatId, first.intent)).toBeUndefined();
  const next = await actions.getManualReplay(h.chatId, h.branchId);
  expect(next?.intent.actionId).not.toBe(first.intent.actionId);
  h.blocked(true);
  expect(await actions.getManualReplay(h.chatId, h.branchId)).toBeUndefined();
  actions.dispose();
});

test("revalidates authority after catalogue refresh before preparing or sending", async () => {
  const h = await setup();
  const refresh = h.deps.refresh;
  h.deps.refresh = async (...args) => { const result = await refresh(...args); h.authority("changed"); return result; };
  let calls = 0;
  h.deps.dispatch = async () => { calls++; return undefined; };
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await actions.getManualReplay(h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const started = await actions.startManualReplay(h.chatId, offer.intent);
  if (!started) throw new Error("Expected start");
  expect((await started.done).outcome).toBe("not-sent");
  expect(calls).toBe(0);
  actions.dispose();
});

test("abort settles promptly but keeps the flight busy until a late charged dispatch completes", async () => {
  const h = await setup();
  const parked = Promise.withResolvers<{ outcome: "hit"; row: OpenRouterRequest }>();
  const entered = Promise.withResolvers<void>();
  let abort: (() => void) | undefined;
  h.deps.clock.schedule = (_at, run) => { abort = run; return () => {}; };
  h.deps.dispatch = async () => { entered.resolve(); return parked.promise; };
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await actions.getManualReplay(h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const started = await actions.startManualReplay(h.chatId, offer.intent);
  if (!started) throw new Error("Expected start");
  await entered.promise;
  abort?.();
  expect((await started.done).outcome).toBe("unknown");
  expect(actions.busy(h.chatId)).toBe(true);
  parked.resolve({ outcome: "hit", row: { cost: "0.002", cacheReadTokens: 7 } as OpenRouterRequest });
  await parked.promise;
  await Promise.resolve();
  await Promise.resolve();
  expect((await actions.getManualReplay(h.chatId, h.branchId))?.lastResult).toEqual({ outcome: "hit", costUsd: "0.002", cachedTokens: 7 });
  actions.dispose();
});
