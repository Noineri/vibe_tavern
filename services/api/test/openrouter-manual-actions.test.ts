import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, type OpenRouterRequest } from "@vibe-tavern/db";
import { OpenRouterManualActions, type OpenRouterManualActionsDeps } from "../src/domain/chat/openrouter-manual-actions.js";
import { OPENROUTER_ENDPOINTS_REFRESH } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { parseOpenRouterEndpoints } from "../src/domain/providers/openrouter-endpoints-parser.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { snapshotOpenRouterWarmAuthority } from "../src/domain/chat/openrouter-warm-authority.js";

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
    authority: async () => authority, lastMessage: (id) => stores.messages.getLastMessage(id), selectedVariant: (id) => stores.messages.getSelectedVariant(id), blocked: () => blocked,
    resolveFetch: async () => undefined, refresh: async () => ({ [OPENROUTER_ENDPOINTS_REFRESH]: true, loading: false, error: null,
      snapshot: { lastSuccessAt: new Date(now).toISOString(), catalog } }), reservations: () => "0", changed: () => {},
    dispatch: async () => ({ outcome: "hit", row: { cost: "0.001", cacheReadTokens: 42 } as OpenRouterRequest }),
  };
  return { chatId, branchId, deps, stores, profile, runtime, authority: (value: string) => { authority = value; }, blocked: (value: boolean) => { blocked = value; } };
}

test("concurrent first reads share the same action", async () => {
  const h = await setup();
  const actions = new OpenRouterManualActions(h.deps);
  const reads = await Promise.all(Array.from({ length: 8 }, () => actions.getManualReplay(h.chatId, h.branchId)));
  expect(reads.every((item) => item?.intent.actionId === reads[0]?.intent.actionId && !!item)).toBe(true);
  actions.dispose();
});

test("concurrent chats recheck shared key reservations immediately before dispatch", async () => {
  const h = await setup();
  const second = await h.runtime.character.createFromScratch({ name: "Second", description: "Fixture", firstMessage: "Hello" });
  const secondChat = await h.stores.chats.getById(second.activeChatId);
  if (!secondChat?.activeBranchId) throw new Error("Missing second branch");
  await h.runtime.chatRuntime.prepareLiveTurn(second.activeChatId, "Question", model);
  await h.runtime.chatRuntime.appendAssistantReply(second.activeChatId, "Answer", 1);
  const current = await h.deps.resolveCurrent({ chatId: h.chatId, branchId: h.branchId });
  if (!current) throw new Error("Missing profile");
  h.deps.resolveCurrent = async () => ({ ...current, keySpendLimit: { state: "limited", remainingUsd: "0.01", limitUsd: "1", reset: null } });
  const selectedVariant = h.deps.selectedVariant;
  const visits = new Map<string, number>();
  const bothFinalReads = Promise.withResolvers<void>();
  let finalReads = 0;
  h.deps.selectedVariant = async (id) => {
    const variant = await selectedVariant(id);
    const count = (visits.get(id) ?? 0) + 1;
    visits.set(id, count);
    if (count === 6) {
      if (++finalReads === 2) bothFinalReads.resolve();
      await bothFinalReads.promise;
    }
    return variant;
  };
  let reserved = "0";
  const reads: string[] = [];
  let dispatches = 0;
  let readsAtDispatch = 0;
  const entered = Promise.withResolvers<void>();
  const parked = Promise.withResolvers<{ outcome: "hit" }>();
  h.deps.reservations = () => { reads.push(reserved); return reserved; };
  h.deps.dispatch = async () => { dispatches++; readsAtDispatch = reads.length; reserved = "0.01"; entered.resolve(); return parked.promise; };
  const actions = new OpenRouterManualActions(h.deps);
  const first = await actions.getManualReplay(h.chatId, h.branchId);
  const other = await actions.getManualReplay(second.activeChatId, secondChat.activeBranchId);
  if (!first || !other) throw new Error("Expected both actions");
  const [a, b] = await Promise.all([actions.startManualReplay(h.chatId, first.intent), actions.startManualReplay(second.activeChatId, other.intent)]);
  if (!a || !b) throw new Error("Expected both claims");
  await entered.promise;
  const declined = await Promise.race([a.done, b.done]);
  expect(declined.outcome).toBe("not-sent");
  expect(dispatches).toBe(1);
  expect(reads.slice(0, 2)).toEqual(["0", "0"]);
  expect(readsAtDispatch).toBeGreaterThanOrEqual(3);
  parked.resolve({ outcome: "hit" });
  await Promise.all([a.done, b.done]);
  actions.dispose();
});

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

test("preparation timeout releases the claim and notifies without waiting for a stuck refresh", async () => {
  const h = await setup();
  const entered = Promise.withResolvers<void>();
  const parked = Promise.withResolvers<Awaited<ReturnType<typeof h.deps.refresh>>>();
  let abort: (() => void) | undefined;
  let notifications = 0;
  h.deps.changed = () => { notifications++; };
  h.deps.clock.schedule = (_at, run) => { abort = run; return () => {}; };
  h.deps.refresh = async () => { entered.resolve(); return parked.promise; };
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await actions.getManualReplay(h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const started = await actions.startManualReplay(h.chatId, offer.intent);
  if (!started) throw new Error("Expected start");
  await entered.promise;
  abort?.();
  expect((await started.done).outcome).toBe("not-sent");
  expect(actions.ownPending(h.chatId)).toBe(false);
  expect(notifications).toBeGreaterThanOrEqual(2);
  expect((await actions.getManualReplay(h.chatId, h.branchId))?.intent.actionId).not.toBe(offer.intent.actionId);
  actions.dispose();
});

test("an OFF change during preparation leaves the accepted action valid", async () => {
  const h = await setup();
  const refresh = h.deps.refresh;
  h.deps.refresh = async (...args) => {
    await h.stores.providers.update(h.profile.id, { openRouterModelPreferences: { [model]: { routeTag: tag, warmingEnabled: false } } });
    return refresh(...args);
  };
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await actions.getManualReplay(h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const started = await actions.startManualReplay(h.chatId, offer.intent);
  if (!started) throw new Error("Expected start");
  expect((await started.done).outcome).toBe("hit");
  actions.dispose();
});

test("editing the selected persona changes prompt authority and invalidates the action", async () => {
  const h = await setup();
  h.deps.authority = (chatId) => snapshotOpenRouterWarmAuthority(h.stores, chatId);
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await actions.getManualReplay(h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const persona = (await h.stores.personas.listAll()).find((item) => item.defaultForNewChats);
  if (!persona) throw new Error("Expected default persona");
  await h.stores.personas.update(persona.id, { description: "Changed persona" });
  expect(await actions.startManualReplay(h.chatId, offer.intent)).toBeUndefined();
  expect((await actions.getManualReplay(h.chatId, h.branchId))?.intent.actionId).not.toBe(offer.intent.actionId);
  actions.dispose();
});

test("bounded action storage evicts idle entries, never a pending entry", async () => {
  const h = await setup();
  const message = await h.stores.messages.getLastMessage(h.branchId);
  const current = await h.deps.resolveCurrent({ chatId: h.chatId, branchId: h.branchId });
  if (!message || !current) throw new Error("Expected fixture scope");
  h.deps.resolveCurrent = async () => current;
  h.deps.lastMessage = async (branchId) => ({ ...message, branchId, chatId: branchId });
  const parked = Promise.withResolvers<Awaited<ReturnType<typeof h.deps.refresh>>>();
  h.deps.refresh = () => parked.promise;
  const actions = new OpenRouterManualActions(h.deps);
  const pending = await actions.getManualReplay("chat-0", "chat-0");
  if (!pending) throw new Error("Expected action");
  const started = await actions.startManualReplay("chat-0", pending.intent);
  if (!started) throw new Error("Expected start");
  const idle = await actions.getManualReplay("chat-1", "chat-1");
  for (let i = 2; i <= 24; i++) expect(await actions.getManualReplay(`chat-${i}`, `chat-${i}`)).toBeDefined();
  expect((await actions.getManualReplay("chat-0", "chat-0"))?.intent.actionId).toBe(pending.intent.actionId);
  expect((await actions.getManualReplay("chat-1", "chat-1"))?.intent.actionId).not.toBe(idle?.intent.actionId);
  actions.cancel("chat-0");
  expect((await started.done).outcome).toBe("not-sent");
  actions.dispose();
});
