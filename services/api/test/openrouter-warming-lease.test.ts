import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, OpenRouterRequestStore } from "@vibe-tavern/db";
import { EventBus } from "@vibe-tavern/domain";
import { ProviderAdapter } from "../src/api/adapters/provider-adapter.js";
import { ChatAdapter } from "../src/api/adapters/chat-adapter.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { makeRuntimeApi } from "./routes-test-builders.js";
import { createChatEventsFeature } from "../src/domain/chat/chat-events-feature.js";
import { createOpenRouterCacheWarmService } from "../src/domain/chat/openrouter-cache-warm-factory.js";
import { OpenRouterMetering } from "../src/domain/chat/openrouter-metering.js";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { createProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { createApp } from "../src/server/app-factory.js";
import { OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS } from "../src/server/server-runtime.js";
import { FeatureRegistry } from "../src/shared/feature-registry.js";

test("warming lease requires authenticated current unexpired scope and rejects stale updates", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-warming-lease-"));
  const stores = await createStoreContainer(":memory:", root);
  const profile = await stores.providers.create({ name: "Router", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", defaultModel: "model", openRouterModelPreferences: { model: { routeTag: "route", warmingEnabled: true, warmingLimitUsd: "0.1", warmingLimitMinutes: "10" } } });
  await stores.providers.activate(profile.id);
  const character = await stores.characters.create({ name: "Character" });
  const chat = await stores.chats.createChat({ characterId: character.id, promptPresetId: null, title: "Chat" });
  const events = new EventBus();
  const features = new FeatureRegistry();
  const requests = new OpenRouterRequestStore(stores.db);
  // Runtime-injected shape (what the app runs): the 409 below flows through OpenRouterManualActions' guard set, not the capture buffer.
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: () => stores.providers.getActive() });
  const warm = createOpenRouterCacheWarmService(new OpenRouterMetering(requests), new OpenRouterEndpointsMirror(root), stores, () => stores.providers.getActive(), { chatRuntime: runtime.chatRuntime,
    manualCatalogueValidMs: OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS });
  const service = createProviderProfileService(stores.providers, stores.proxies, undefined, undefined, (id, model) => warm.revoke(id, model));
  let pause: { started: () => void; done: Promise<void> } | undefined;
  features.register(createChatEventsFeature({ chats: stores.chats, providers: stores.providers, openRouterRequests: requests, warm, resolveActive: async () => {
    const active = await stores.providers.getActive();
    if (pause) { pause.started(); await pause.done; }
    return active;
  } }));
  const app = await createApp({ runtime: makeRuntimeApi({ provider: new ProviderAdapter(stores, service) }), mobileAccessToken: "fixture-token", enforceMobileAuth: true, configureFeatures: (router) => features.activateAll({ events, router }) });
  const now = Date.now();
  const body = { clientId: "client", branchId: chat.activeBranchId, profileId: profile.id, model: "model", route: "route", visible: true, issuedAt: now, expiresAt: now + 20_000 };
  const send = (payload: object, auth = true) => app.request(`/api/chats/${chat.id}/warming-lease`, { method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer fixture-token" } : {}) }, body: JSON.stringify(payload) });
  const manual = (payload: object, auth = true) => app.request(`/api/chats/${chat.id}/warming-once`, { method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer fixture-token" } : {}) }, body: JSON.stringify(payload) });
  const intent = { actionId: crypto.randomUUID(), requestId: "absent", branchId: chat.activeBranchId, profileId: profile.id, model: "model", route: "route" };
  expect((await manual(intent, false)).status).toBe(401);
  expect((await manual({ ...intent, prompt: "not allowed" })).status).toBe(400);
  expect((await manual(intent)).status).toBe(409);
  expect((await send(body, false)).status).toBe(401);
  for (const bad of [{ ...body, branchId: "wrong" }, { ...body, issuedAt: now - 60_000, expiresAt: now - 30_000 }, { ...body, expiresAt: now - 1 }, { ...body, prompt: "not allowed" }, { ...body, apiKey: "not allowed" }, { ...body, model: "wrong" }]) {
    expect((await send(bad)).status).toBe(400);
  }
  expect((await send(body)).status).toBe(200);
  expect((await send(body)).status).toBe(400);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  pause = { started: started.resolve, done: resume.promise };
  const admission = send({ ...body, clientId: "another" });
  await started.promise;
  const off = await app.request(`/api/providers/${profile.id}/openrouter-warming`, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: "Bearer fixture-token" }, body: JSON.stringify({ model: "model", warmingEnabled: false }) });
  expect(off.status).toBe(200);
  resume.resolve();
  expect((await admission).status).toBe(400);
  warm.dispose();
});

test("chat mutations invalidate only that chat's warming lease", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-warming-mutation-"));
  const stores = await createStoreContainer(":memory:", root);
  const requests = new OpenRouterRequestStore(stores.db);
  // Runtime-injected shape (what the app runs): chat mutations now also flow through OpenRouterManualActions' cancel/notify on invalidateChat.
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: () => stores.providers.getActive() });
  const warm = createOpenRouterCacheWarmService(new OpenRouterMetering(requests), new OpenRouterEndpointsMirror(root), stores, () => stores.providers.getActive(), { chatRuntime: runtime.chatRuntime,
    manualCatalogueValidMs: OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS });
  const adapter = new ChatAdapter(stores, runtime, null!, null!, null!, null!, async () => null);
  adapter.bindOpenRouterWarm(warm);
  const character = await stores.characters.create({ name: "Mutation" });
  const chat = await stores.chats.createChat({ characterId: character.id, promptPresetId: null, title: "Chat" });
  const other = await stores.chats.createChat({ characterId: character.id, promptPresetId: null, title: "Other" });
  const message = await stores.messages.addMessage({ chatId: chat.id, branchId: chat.activeBranchId, role: "user", authorType: "user", content: "original" });
  const now = Date.now();
  const lease = { chatId: chat.id, clientId: "client", branchId: chat.activeBranchId, profileId: "profile", model: "model", route: "route", visible: true, issuedAt: now, expiresAt: now + 20_000 };
  expect(warm.updateLease(lease)).toBe(true);
  for (const mutate of [() => adapter.editMessage(chat.id, message.id, "edited"), () => adapter.activateBranch(chat.id, chat.activeBranchId), () => adapter.clearChat(chat.id)]) {
    const version = warm.leaseVersion(chat.id);
    await mutate();
    expect(warm.leaseVersion(chat.id)).not.toBe(version);
  }
  const version = warm.leaseVersion(chat.id);
  await adapter.deleteChat(other.id);
  expect(warm.updateLease({ ...lease, clientId: "other-device", issuedAt: Date.now() }, version)).toBe(true);
  const beforeDelete = warm.leaseVersion(chat.id);
  await adapter.deleteChat(chat.id);
  expect(warm.leaseVersion(chat.id)).not.toBe(beforeDelete);
  warm.dispose();
});
