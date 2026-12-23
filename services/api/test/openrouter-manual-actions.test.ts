import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, type OpenRouterRequest } from "@vibe-tavern/db";
import { branchHistoryStamp, OpenRouterManualActions, type OpenRouterManualActionsDeps } from "../src/domain/chat/openrouter-manual-actions.js";
import { OPENROUTER_ENDPOINTS_REFRESH } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { parseOpenRouterEndpoints } from "../src/domain/providers/openrouter-endpoints-parser.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { snapshotOpenRouterWarmAuthority } from "../src/domain/chat/openrouter-warm-authority.js";

const now = Date.parse("2026-12-09T12:04:30Z");
const model = "google/gemini-4-carbon";
const tag = "google-ai-studio/flex";

/** The offered action, never the named absence (ORR-108): this fixture's stubbed scope always
 * resolves, so every read below that wants the offer narrows here. */
async function offerOf(actions: OpenRouterManualActions, chatId: string, branchId: string) {
  const action = await actions.getManualReplay(chatId, branchId);
  if (!action || !("intent" in action)) throw new Error("Expected the offered action");
  return action;
}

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
    // Zero window: every click treats the stub as a fresh lookup, matching the stub below.
    catalogueValidMs: 0,
    resolveCurrent: async (scope) => scope.branchId === branchId ? { profile: (await stores.providers.getById(profile.id))!, keySpendLimit: null } : null,
    authority: async () => authority, lastMessage: (id) => stores.messages.getLastMessage(id), selectedVariant: (id) => stores.messages.getSelectedVariant(id), blocked: () => blocked,
    resolveFetch: async () => undefined, catalogue: async () => ({ [OPENROUTER_ENDPOINTS_REFRESH]: true, loading: false, error: null,
      snapshot: { lastSuccessAt: new Date(now).toISOString(), catalog } }), changed: () => {},
    // Fixed stamp: the tests below pin the authority/profile/message inputs; the stamp tests override
    // this with the real store derivation over the light stamp read — the same getBranchHistoryStamps
    // query the production binding reads, exactly the three hashed columns and no message content —
    // to pin the history input alone.
    historyStamp: async () => "fixture-stamp",
    dispatch: async () => ({ outcome: "hit", row: { cost: "0.001", cacheReadTokens: 42 } as OpenRouterRequest }),
  };
  return { chatId, branchId, deps, stores, profile, runtime, authority: (value: string) => { authority = value; }, blocked: (value: boolean) => { blocked = value; } };
}

test("concurrent first reads share the same action", async () => {
  const h = await setup();
  const actions = new OpenRouterManualActions(h.deps);
  const reads = await Promise.all(Array.from({ length: 8 }, () => offerOf(actions, h.chatId, h.branchId)));
  expect(reads.every((item) => item?.intent.actionId === reads[0]?.intent.actionId && !!item)).toBe(true);
  actions.dispose();
});

test("concurrent chats both dispatch once although the shared key limit lies far below any price", async () => {
  const h = await setup();
  const second = await h.runtime.character.createFromScratch({ name: "Second", description: "Fixture", firstMessage: "Hello" });
  const secondChat = await h.stores.chats.getById(second.activeChatId);
  if (!secondChat?.activeBranchId) throw new Error("Missing second branch");
  await h.runtime.chatRuntime.prepareLiveTurn(second.activeChatId, "Question", model);
  await h.runtime.chatRuntime.appendAssistantReply(second.activeChatId, "Answer", 1);
  const current = await h.deps.resolveCurrent({ chatId: h.chatId, branchId: h.branchId });
  if (!current) throw new Error("Missing profile");
  // A key limit of zero lies far below any price; the manual lane no longer consults it (owner ruling 2026-12-18).
  h.deps.resolveCurrent = async () => ({ ...current, keySpendLimit: { state: "limited", remainingUsd: "0", limitUsd: "1", reset: null } });
  const parked = Promise.withResolvers<{ outcome: "hit"; row: OpenRouterRequest }>();
  let dispatches = 0;
  const bothDispatched = Promise.withResolvers<void>();
  h.deps.dispatch = async () => {
    if (++dispatches === 2) bothDispatched.resolve();
    return parked.promise;
  };
  const actions = new OpenRouterManualActions(h.deps);
  const first = await offerOf(actions, h.chatId, h.branchId);
  const other = await offerOf(actions, second.activeChatId, secondChat.activeBranchId);
  if (!first || !other) throw new Error("Expected both actions");
  const [a, b] = await Promise.all([actions.startManualReplay(h.chatId, first.intent), actions.startManualReplay(second.activeChatId, other.intent)]);
  if (!a || !b) throw new Error("Expected both claims");
  await bothDispatched.promise;
  expect(dispatches).toBe(2);
  parked.resolve({ outcome: "hit", row: { cost: "0.001", cacheReadTokens: 42 } as OpenRouterRequest });
  expect(await a.done).toEqual({ outcome: "hit", costUsd: "0.001", cachedTokens: 42 });
  expect(await b.done).toEqual({ outcome: "hit", costUsd: "0.001", cachedTokens: 42 });
  actions.dispose();
});

test("offers a stable cold action, dispatches fresh preparation, reports charges and rotates its id", async () => {
  const h = await setup();
  const actions = new OpenRouterManualActions(h.deps);
  const first = await offerOf(actions, h.chatId, h.branchId);
  if (!first) throw new Error("Expected action");
  expect((await offerOf(actions, h.chatId, h.branchId))?.intent).toEqual(first.intent);
  const started = await actions.startManualReplay(h.chatId, first.intent);
  if (!started) throw new Error("Expected start");
  expect(await actions.startManualReplay(h.chatId, first.intent)).toBeUndefined();
  expect(await started.done).toEqual({ outcome: "hit", costUsd: "0.001", cachedTokens: 42 });
  const next = await offerOf(actions, h.chatId, h.branchId);
  expect(next?.intent.actionId).not.toBe(first.intent.actionId);
  expect(next?.lastResult?.cachedTokens).toBe(42);
  expect(await actions.startManualReplay(h.chatId, first.intent)).toBeUndefined();
  actions.dispose();
});

test("rejects stale authority and concurrent foreground work", async () => {
  const h = await setup();
  const actions = new OpenRouterManualActions(h.deps);
  const first = await offerOf(actions, h.chatId, h.branchId);
  if (!first) throw new Error("Expected action");
  h.authority("changed");
  expect(await actions.startManualReplay(h.chatId, first.intent)).toBeUndefined();
  const next = await offerOf(actions, h.chatId, h.branchId);
  expect(next?.intent.actionId).not.toBe(first.intent.actionId);
  h.blocked(true);
  expect(await actions.getManualReplay(h.chatId, h.branchId)).toBeUndefined();
  actions.dispose();
});

test("revalidates authority after the catalogue lookup before preparing or sending", async () => {
  const h = await setup();
  const catalogue = h.deps.catalogue;
  h.deps.catalogue = async (...args) => { const result = await catalogue(...args); h.authority("changed"); return result; };
  let calls = 0;
  h.deps.dispatch = async () => { calls++; return undefined; };
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await offerOf(actions, h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const started = await actions.startManualReplay(h.chatId, offer.intent);
  if (!started) throw new Error("Expected start");
  // Bare not-sent, exact: a changed authority is an older cause no notSentReason names (ORR-108).
  expect(await started.done).toEqual({ outcome: "not-sent", costUsd: null, cachedTokens: null });
  expect(calls).toBe(0);
  actions.dispose();
});

test("a provider error carries the provider's answer, a request not sent carries no statistics", async () => {
  const h = await setup();
  const actions = new OpenRouterManualActions(h.deps);
  const offered = await offerOf(actions, h.chatId, h.branchId);
  if (!offered) throw new Error("Expected action");
  h.deps.dispatch = async () => ({ outcome: "provider-error", providerError: { status: 503, message: "Provider capacity exceeded" } });
  const refused = await actions.startManualReplay(h.chatId, offered.intent);
  if (!refused) throw new Error("Expected start");
  const refusal = { outcome: "provider-error", costUsd: null, cachedTokens: null,
    providerError: { status: 503, message: "Provider capacity exceeded" } } as const;
  expect(await refused.done).toEqual(refusal);
  expect((await offerOf(actions, h.chatId, h.branchId))?.lastResult).toEqual(refusal);
  const next = await offerOf(actions, h.chatId, h.branchId);
  if (!next) throw new Error("Expected the rotated action");
  h.deps.dispatch = async () => undefined;
  const unsent = await actions.startManualReplay(h.chatId, next.intent);
  if (!unsent) throw new Error("Expected start");
  expect(await unsent.done).toEqual({ outcome: "not-sent", costUsd: null, cachedTokens: null });
  actions.dispose();
});

// Rewritten from "abort settles promptly but keeps the flight busy until a late charged dispatch
// completes" (it pinned busy-until-settle and a late charged result on the action): the deadline now
// releases ownership whatever the transport does, and a late settlement writes nothing on the action.
test("the deadline releases ownership while the transport stays parked and a late settlement writes nothing", async () => {
  const h = await setup();
  const parked = Promise.withResolvers<{ outcome: "hit"; row: OpenRouterRequest }>();
  const entered = Promise.withResolvers<void>();
  let abort: (() => void) | undefined;
  let notifications = 0;
  h.deps.changed = () => { notifications++; };
  h.deps.clock.schedule = (_at, run) => { abort = run; return () => {}; };
  h.deps.dispatch = async () => { entered.resolve(); return parked.promise; };
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await offerOf(actions, h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const started = await actions.startManualReplay(h.chatId, offer.intent);
  if (!started) throw new Error("Expected start");
  await entered.promise;
  abort?.();
  expect((await started.done).outcome).toBe("unknown");
  // Ownership released at the deadline although the transport is still parked: the action is free.
  expect(actions.busy(h.chatId)).toBe(false);
  expect(actions.ownPending(h.chatId)).toBe(false);
  const readBack = await offerOf(actions, h.chatId, h.branchId);
  expect(readBack?.intent.actionId).not.toBe(offer.intent.actionId);
  expect(readBack?.lastResult).toEqual({ outcome: "unknown", costUsd: null, cachedTokens: null });
  const settled = notifications;
  parked.resolve({ outcome: "hit", row: { cost: "0.002", cacheReadTokens: 7 } as OpenRouterRequest });
  await parked.promise;
  await Promise.resolve();
  await Promise.resolve();
  // The late settlement writes nothing on any action; the ledger keeps the charge alone.
  expect(notifications).toBe(settled);
  expect((await offerOf(actions, h.chatId, h.branchId))?.lastResult).toEqual({ outcome: "unknown", costUsd: null, cachedTokens: null });
  actions.dispose();
});

test("the user's cancel before dispatch returns not sent at once and nothing is ever sent", async () => {
  const h = await setup();
  const entered = Promise.withResolvers<void>();
  const parked = Promise.withResolvers<Awaited<ReturnType<typeof h.deps.catalogue>>>();
  let dispatches = 0;
  h.deps.dispatch = async () => { dispatches++; return undefined; };
  h.deps.catalogue = async () => { entered.resolve(); return parked.promise; };
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await offerOf(actions, h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const started = await actions.startManualReplay(h.chatId, offer.intent);
  if (!started) throw new Error("Expected start");
  await entered.promise;
  const answer = actions.cancelManualReplay(h.chatId, offer.intent);
  expect(answer).toEqual({ actionId: offer.intent.actionId, outcome: "not-sent" });
  // The button frees at once, before the parked preparation even resumes.
  expect(actions.busy(h.chatId)).toBe(false);
  expect(actions.ownPending(h.chatId)).toBe(false);
  expect(await started.done).toEqual({ outcome: "not-sent", costUsd: null, cachedTokens: null });
  const readBack = await offerOf(actions, h.chatId, h.branchId);
  expect(readBack?.intent.actionId).not.toBe(offer.intent.actionId);
  expect(readBack?.lastResult).toEqual({ outcome: "not-sent", costUsd: null, cachedTokens: null });
  parked.resolve(null); // the parked preparation runs on and still dispatches nothing
  await Promise.resolve();
  await Promise.resolve();
  expect(dispatches).toBe(0);
  actions.dispose();
});

test("the user's cancel after dispatch returns cancelled at once and a late charge writes nothing on the action", async () => {
  const h = await setup();
  const parked = Promise.withResolvers<{ outcome: "hit"; row: OpenRouterRequest }>();
  const entered = Promise.withResolvers<void>();
  let notifications = 0;
  h.deps.changed = () => { notifications++; };
  h.deps.dispatch = async () => { entered.resolve(); return parked.promise; };
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await offerOf(actions, h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const started = await actions.startManualReplay(h.chatId, offer.intent);
  if (!started) throw new Error("Expected start");
  await entered.promise;
  const answer = actions.cancelManualReplay(h.chatId, offer.intent);
  expect(answer).toEqual({ actionId: offer.intent.actionId, outcome: "cancelled" });
  // The button frees at once while the transport is still parked.
  expect(actions.busy(h.chatId)).toBe(false);
  expect(actions.ownPending(h.chatId)).toBe(false);
  expect(await started.done).toEqual({ outcome: "cancelled", costUsd: null, cachedTokens: null });
  const readBack = await offerOf(actions, h.chatId, h.branchId);
  expect(readBack?.intent.actionId).not.toBe(offer.intent.actionId);
  expect(readBack?.lastResult).toEqual({ outcome: "cancelled", costUsd: null, cachedTokens: null });
  const settled = notifications;
  parked.resolve({ outcome: "hit", row: { cost: "0.002", cacheReadTokens: 7 } as OpenRouterRequest });
  await parked.promise;
  await Promise.resolve();
  await Promise.resolve();
  // The late charge stays in the ledger alone: no write, no notification on the action.
  expect(notifications).toBe(settled);
  expect((await offerOf(actions, h.chatId, h.branchId))?.lastResult).toEqual({ outcome: "cancelled", costUsd: null, cachedTokens: null });
  actions.dispose();
});

test("a cancel whose intent matches nothing leaves the running action untouched", async () => {
  const h = await setup();
  const parked = Promise.withResolvers<{ outcome: "hit"; row: OpenRouterRequest }>();
  const entered = Promise.withResolvers<void>();
  h.deps.dispatch = async () => { entered.resolve(); return parked.promise; };
  const actions = new OpenRouterManualActions(h.deps);
  const stray = { actionId: "no-such-action", requestId: "x", branchId: h.branchId, profileId: h.profile.id, model, route: tag };
  expect(actions.cancelManualReplay(h.chatId, stray)).toBeUndefined(); // no pending action at all
  const offer = await offerOf(actions, h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const started = await actions.startManualReplay(h.chatId, offer.intent);
  if (!started) throw new Error("Expected start");
  await entered.promise;
  expect(actions.cancelManualReplay(h.chatId, { ...offer.intent, actionId: "another-action" })).toBeUndefined();
  expect(actions.cancelManualReplay(h.chatId, { ...offer.intent, branchId: "another-branch" })).toBeUndefined();
  // The running action is untouched by every mismatched cancel.
  expect(actions.ownPending(h.chatId)).toBe(true);
  expect(actions.busy(h.chatId)).toBe(true);
  expect(actions.cancelManualReplay(h.chatId, offer.intent)).toEqual({ actionId: offer.intent.actionId, outcome: "cancelled" });
  parked.resolve({ outcome: "hit", row: { cost: "0.002", cacheReadTokens: 7 } as OpenRouterRequest });
  actions.dispose();
});

test("preparation timeout releases the claim and notifies without waiting for a stuck refresh", async () => {
  const h = await setup();
  const entered = Promise.withResolvers<void>();
  const parked = Promise.withResolvers<Awaited<ReturnType<typeof h.deps.catalogue>>>();
  let abort: (() => void) | undefined;
  let notifications = 0;
  h.deps.changed = () => { notifications++; };
  h.deps.clock.schedule = (_at, run) => { abort = run; return () => {}; };
  h.deps.catalogue = async () => { entered.resolve(); return parked.promise; };
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await offerOf(actions, h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const started = await actions.startManualReplay(h.chatId, offer.intent);
  if (!started) throw new Error("Expected start");
  await entered.promise;
  abort?.();
  // Bare not-sent, exact: the deadline is an older cause no notSentReason names (ORR-108).
  expect(await started.done).toEqual({ outcome: "not-sent", costUsd: null, cachedTokens: null });
  expect(actions.ownPending(h.chatId)).toBe(false);
  expect(notifications).toBeGreaterThanOrEqual(2);
  expect((await offerOf(actions, h.chatId, h.branchId))?.intent.actionId).not.toBe(offer.intent.actionId);
  actions.dispose();
});

test("an OFF change during preparation leaves the accepted action valid", async () => {
  const h = await setup();
  const catalogue = h.deps.catalogue;
  h.deps.catalogue = async (...args) => {
    await h.stores.providers.update(h.profile.id, { openRouterModelPreferences: { [model]: { routeTag: tag, warmingEnabled: false } } });
    return catalogue(...args);
  };
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await offerOf(actions, h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const started = await actions.startManualReplay(h.chatId, offer.intent);
  if (!started) throw new Error("Expected start");
  expect((await started.done).outcome).toBe("hit");
  actions.dispose();
});

// The attachment scope condition was removed (ORR-107, owner ruling 2026-12-23: the warm is the
// request the generation sends, attachments included) — this unit layer has no attachment input
// left to pin. The same boundary — the readiness read and the click with an attachment on the
// branch, through the real path — is pinned by B1.8 in openrouter-cache-replay-service.test.ts.
test("editing the selected persona changes prompt authority and invalidates the action", async () => {
  const h = await setup();
  h.deps.authority = (chatId) => snapshotOpenRouterWarmAuthority(h.stores, chatId);
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await offerOf(actions, h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const persona = (await h.stores.personas.listAll()).find((item) => item.defaultForNewChats);
  if (!persona) throw new Error("Expected default persona");
  await h.stores.personas.update(persona.id, { description: "Changed persona" });
  expect(await actions.startManualReplay(h.chatId, offer.intent)).toBeUndefined();
  expect((await offerOf(actions, h.chatId, h.branchId))?.intent.actionId).not.toBe(offer.intent.actionId);
  actions.dispose();
});

test("bounded action storage evicts idle entries, never a pending entry", async () => {
  const h = await setup();
  const message = await h.stores.messages.getLastMessage(h.branchId);
  const current = await h.deps.resolveCurrent({ chatId: h.chatId, branchId: h.branchId });
  if (!message || !current) throw new Error("Expected fixture scope");
  h.deps.resolveCurrent = async () => current;
  h.deps.lastMessage = async (branchId) => ({ ...message, branchId, chatId: branchId });
  const parked = Promise.withResolvers<Awaited<ReturnType<typeof h.deps.catalogue>>>();
  h.deps.catalogue = () => parked.promise;
  const actions = new OpenRouterManualActions(h.deps);
  const pending = await offerOf(actions, "chat-0", "chat-0");
  if (!pending) throw new Error("Expected action");
  const started = await actions.startManualReplay("chat-0", pending.intent);
  if (!started) throw new Error("Expected start");
  const idle = await offerOf(actions, "chat-1", "chat-1");
  for (let i = 2; i <= 24; i++) expect(await actions.getManualReplay(`chat-${i}`, `chat-${i}`)).toBeDefined();
  expect((await offerOf(actions, "chat-0", "chat-0"))?.intent.actionId).toBe(pending.intent.actionId);
  expect((await offerOf(actions, "chat-1", "chat-1"))?.intent.actionId).not.toBe(idle?.intent.actionId);
  actions.cancel("chat-0");
  expect((await started.done).outcome).toBe("not-sent");
  actions.dispose();
});

// The binding's history stamp (owner ruling 2026-12-18): a store-level write to an
// EARLIER message — the path the adapter's invalidation never sees — re-mints the
// action, while an unrelated preset or persona edit through the real authority
// leaves the same action standing.
test("an earlier-message edit re-mints through the history stamp; an unrelated preset edit does not", async () => {
  const h = await setup();
  h.deps.historyStamp = async (branchId) => branchHistoryStamp(await h.stores.messages.getBranchHistoryStamps(branchId));
  h.deps.authority = (chatId) => snapshotOpenRouterWarmAuthority(h.stores, chatId);
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await offerOf(actions, h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const history = await h.stores.messages.getMessages(h.branchId);
  const greeting = history.find((message) => message.id !== offer.intent.requestId && message.role !== "user");
  const earlier = greeting ?? history[0];
  if (!earlier || earlier.id === offer.intent.requestId) throw new Error("Expected an earlier message to edit");
  await h.stores.messages.editMessage(earlier.id, "Edited earlier message");
  expect(await actions.startManualReplay(h.chatId, offer.intent)).toBeUndefined();
  const reminted = await offerOf(actions, h.chatId, h.branchId);
  if (!reminted) throw new Error("Expected the re-minted action");
  expect(reminted.intent.actionId).not.toBe(offer.intent.actionId);
  // An unrelated preset create + edit touches no input the chat's assembly reads.
  const unrelated = await h.stores.presets.create({ name: "Unrelated preset" });
  await h.stores.presets.update(unrelated.id, { systemPrompt: "Unrelated preset prompt" });
  expect((await offerOf(actions, h.chatId, h.branchId))?.intent.actionId).toBe(reminted.intent.actionId);
  actions.dispose();
});

// A mutation that lands while a preparation is parked at its catalogue lookup ends
// the request not sent: the post-lookup revalidation reads the moved binding and
// dispatches nothing (owner ruling 2026-12-18).
test("an earlier-message edit while the preparation is parked ends the request not sent", async () => {
  const h = await setup();
  h.deps.historyStamp = async (branchId) => branchHistoryStamp(await h.stores.messages.getBranchHistoryStamps(branchId));
  let dispatches = 0;
  h.deps.dispatch = async () => { dispatches++; return undefined; };
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const catalogue = h.deps.catalogue;
  h.deps.catalogue = async (...args) => { entered.resolve(); await gate.promise; return catalogue(...args); };
  const actions = new OpenRouterManualActions(h.deps);
  const offer = await offerOf(actions, h.chatId, h.branchId);
  if (!offer) throw new Error("Expected action");
  const started = await actions.startManualReplay(h.chatId, offer.intent);
  if (!started) throw new Error("Expected start");
  await entered.promise; // the preparation is parked at its catalogue lookup
  const history = await h.stores.messages.getMessages(h.branchId);
  const earlier = history.find((message) => message.id !== offer.intent.requestId);
  if (!earlier) throw new Error("Expected an earlier message to edit");
  await h.stores.messages.editMessage(earlier.id, "Edited while parked");
  gate.resolve();
  expect(await started.done).toEqual({ outcome: "not-sent", costUsd: null, cachedTokens: null });
  expect(dispatches).toBe(0);
  actions.dispose();
});

// ORR-106 — no assistant-reply condition (owner ruling 2026-12-23): an empty branch stands in
// the scope with a null requestId, and the binding's JSON cannot collide `undefined` with a
// message — a message landing on (or leaving) the branch moves the binding and re-mints.
test("an empty branch stands in the scope with a null requestId and a landing message re-mints", async () => {
  const h = await setup();
  const tail = await h.stores.messages.getLastMessage(h.branchId);
  if (!tail) throw new Error("Expected the fixture tail");
  h.deps.lastMessage = async () => null;
  const actions = new OpenRouterManualActions(h.deps);
  const empty = await offerOf(actions, h.chatId, h.branchId);
  if (!empty) throw new Error("Expected an action for the empty branch");
  expect(empty.intent.requestId).toBeNull();
  // The empty branch's offer is stable while the branch stays empty.
  expect((await offerOf(actions, h.chatId, h.branchId))?.intent).toEqual(empty.intent);
  h.deps.lastMessage = (id) => h.stores.messages.getLastMessage(id);
  const reminted = await offerOf(actions, h.chatId, h.branchId);
  if (!reminted) throw new Error("Expected the re-minted action");
  expect(reminted.intent.actionId).not.toBe(empty.intent.actionId);
  expect(reminted.intent.requestId).toBe(tail.id);
  // And back: the branch emptied again moves the binding once more.
  h.deps.lastMessage = async () => null;
  const emptied = await offerOf(actions, h.chatId, h.branchId);
  if (!emptied) throw new Error("Expected the emptied-branch action");
  expect(emptied.intent.actionId).not.toBe(reminted.intent.actionId);
  expect(emptied.intent.requestId).toBeNull();
  actions.dispose();
});

// ORR-108 — the absence the scope read can name rides out of getManualReplay with the other
// answers: the resolver's own two conditions, and the authority read's `no-character`. The quota
// route itself cannot produce the no-character state through a fixture — deleting a character
// cascades its chat row away (chats.character_id ON DELETE CASCADE), so the route 404s first —
// and these two pins are the mapping fixtures on the real scope code.
test("a chat without prompt authority offers the named absence instead of silence", async () => {
  const h = await setup();
  h.deps.authority = async () => null;
  const actions = new OpenRouterManualActions(h.deps);
  expect(await actions.getManualReplay(h.chatId, h.branchId)).toEqual({ unavailable: "no-character" });
  actions.dispose();
});

test("the scope read's own absence rides out of getManualReplay", async () => {
  const h = await setup();
  h.deps.resolveCurrent = async () => ({ unavailable: "non-rp-chat" });
  const actions = new OpenRouterManualActions(h.deps);
  expect(await actions.getManualReplay(h.chatId, h.branchId)).toEqual({ unavailable: "non-rp-chat" });
  actions.dispose();
});
