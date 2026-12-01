/** MCE-2g: real app middleware, settings adapter, owned service and isolated stores.
 * HTTP/heartbeat delivery are injected; the small source double covers only
 * future fallback notices and hostile outputs at the typed adapter boundary. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { EventBus } from "@vibe-tavern/domain";
import { modelCatalogStatusSchema, modelOracleNoticeSchema, type ModelCatalogStatus, type ModelOracleNotice } from "@vibe-tavern/api-contracts";
import { ModelOracleAdapter } from "../src/api/adapters/model-oracle-adapter.js";
import { SettingsAdapter } from "../src/api/adapters/settings-adapter.js";
import { createModelOracleFeature } from "../src/api/routes/model-oracle.js";
import { ModelOracleService } from "../src/domain/providers/model-oracle-service.js";
import { MODEL_CATALOG_URL } from "../src/domain/providers/model-catalog-mirror.js";
import type { ProviderFetch } from "../src/domain/providers/provider-fetch-factory.js";
import { createApp } from "../src/server/app-factory.js";
import { FeatureRegistry } from "../src/shared/feature-registry.js";
import { makeRuntimeApi } from "./routes-test-builders.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";
import fixture from "./fixtures/model-catalog.json";

type Source = Pick<ModelOracleService, "getStatus" | "refresh" | "subscribe">;
const BASE = "/api/settings/model-oracle";
const TOKEN = "oracle-test-mobile-token";
const MODEL = "deepseek/deepseek-v4.1-flash-1017";
const COLD: ModelCatalogStatus = { loading: false, snapshot: null, error: null };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function request(app: Hono, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${TOKEN}`);
  return app.request(path, { ...init, headers });
}

function refresh(app: Hono, body: unknown = {}, signal?: AbortSignal) {
  return request(app, `${BASE}/refresh`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
}

async function mount(source: Source, stores?: StoreContainer) {
  const api = new ModelOracleAdapter(source);
  const beats = new Map<() => void, { delay: number; stopped: ReturnType<typeof deferred<void>> }>();
  const feature = createModelOracleFeature({
    api, heartbeatMs: 1234,
    scheduleHeartbeat: (send, delay) => {
      const stopped = deferred<void>();
      beats.set(send, { delay, stopped });
      return () => { beats.delete(send); stopped.resolve(); };
    },
  });
  const features = new FeatureRegistry();
  features.register(feature);
  cleanups.push(() => features.deactivateAll());
  let token: string | null = TOKEN;
  const app = await createApp({
    runtime: makeRuntimeApi(stores ? { settings: new SettingsAdapter(stores) } : {}),
    mobileAccessToken: () => token, enforceMobileAuth: true,
    configureFeatures: (router) => features.activateAll({ events: new EventBus(), router }),
  });
  return { app, api, feature, features, beats, setToken: (value: string | null) => { token = value; } };
}

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "vt-oracle-api-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const stores = await createStoreContainer(":memory:", root);
  cleanups.push(() => stores.db.$client.close());
  let respond = async (): Promise<Response> => Response.json(fixture);
  const calls: Array<{ url: string; init: Parameters<ProviderFetch>[1] }> = [];
  const transport: ProviderFetch = Object.assign(async (input: Parameters<ProviderFetch>[0], init: Parameters<ProviderFetch>[1]) => {
    calls.push({ url: String(input), init });
    return respond();
  }, { preconnect() {} });
  const service = await ModelOracleService.create({
    stores, dataDir: root, transport, freshnessMs: 86_400_000,
    now: () => new Date("2026-11-29T12:00:00.000Z"),
  });
  cleanups.push(() => service.dispose());
  // Observe admission, not the implementation: both HTTP calls still enter the
  // same real service and its single-flight promise, with no sleeps/polling.
  let onRefresh = () => {};
  const source: Source = {
    getStatus: () => service.getStatus(),
    refresh: () => { onRefresh(); return service.refresh(); },
    subscribe: (listener) => service.subscribe(listener),
  };
  const mounted = await mount(source, stores);
  return {
    ...mounted, stores, service, calls,
    respondWith: (fn: typeof respond) => { respond = fn; },
    observeRefresh: (fn: () => void) => { onRefresh = fn; },
  };
}

function noticeSource(overrides: Partial<Source> = {}) {
  const listeners = new Set<(notice: ModelOracleNotice) => void>();
  const source: Source = {
    getStatus: () => structuredClone(COLD), refresh: async () => structuredClone(COLD),
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    ...overrides,
  };
  return { source, listeners, emit: (notice: ModelOracleNotice) => { for (const listener of listeners) listener(notice); } };
}

async function connect(app: Hono, init: RequestInit = {}, queryToken = false) {
  const path = `${BASE}/events${queryToken ? `?token=${TOKEN}` : ""}`;
  const response = queryToken ? await app.request(path, init) : await request(app, path, init);
  return readConnection(response);
}

async function readConnection(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.getReader();
  cleanups.push(() => reader.cancel());
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async () => {
    while (!buffer.includes("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Oracle SSE ended before its expected frame");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const end = buffer.indexOf("\n\n");
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    if (frame.startsWith(":")) return { comment: frame };
    const data: unknown = JSON.parse(frame.split("\n").find((line) => line.startsWith("data:"))!.slice(5));
    return { event: frame.split("\n").find((line) => line.startsWith("event:"))?.slice(6).trim(), data };
  };
  expect(await next()).toEqual({ event: "ready", data: {} });
  return { reader, next };
}

async function drain(reader: Pick<ReadableStreamDefaultReader<unknown>, "read">) {
  while (!(await reader.read()).done) { /* Consume admitted frames until terminal closure. */ }
}

async function seed(stores: StoreContainer, preset = "openrouter") {
  const profile = await stores.providers.create(makeProviderProfileRow({
    providerPreset: preset, endpoint: "https://private-provider.example/v1", apiKey: "private-provider-secret",
    defaultModel: MODEL,
  }));
  await stores.providers.saveCachedModels(profile.id, [{
    modelSlug: MODEL, modelName: "Vendor label", contextLength: 12345, capabilities: { vision: false },
  }]);
  return profile;
}

describe("oracle settings API: real app, adapter and owned service", () => {
  test("GET status is authenticated, schema-valid and never authorizes network", async () => {
    const h = await harness();
    const response = await request(h.app, `${BASE}/status`);
    expect(response.status).toBe(200);
    expect(modelCatalogStatusSchema.parse(await response.json())).toEqual(COLD);
    expect(h.calls).toEqual([]);
    expect(h.features.isActive("model-oracle")).toBe(true);
  });

  test("all operations inherit mobile auth, including token rotation and disabled access", async () => {
    const h = await harness();
    for (const [suffix, method] of [["status", "GET"], ["events", "GET"], ["refresh", "POST"]]) {
      for (const authorization of [undefined, "Bearer wrong-token"]) {
        const response = await h.app.request(`${BASE}/${suffix}`, { method, headers: authorization ? { Authorization: authorization } : {} });
        expect(response.status).toBe(401);
      }
    }
    const client = await connect(h.app, {}, true);
    await client.reader.cancel();
    h.setToken("rotated-token");
    expect((await request(h.app, `${BASE}/status`)).status).toBe(401);
    h.setToken(null);
    expect((await request(h.app, `${BASE}/status`)).status).toBe(401);
    expect(h.calls).toEqual([]);
  });

  test("all operations inherit browser-origin, Fetch Metadata and rebinding guards", async () => {
    const h = await harness();
    for (const [suffix, method] of [["status", "GET"], ["events", "GET"], ["refresh", "POST"]]) {
      for (const headers of [new Headers({ Origin: "https://foreign.example" }), new Headers({ "Sec-Fetch-Site": "cross-site" })]) {
        expect((await request(h.app, `${BASE}/${suffix}`, { method, headers })).status).toBe(403);
      }
      expect((await request(h.app, `http://rebind.example${BASE}/${suffix}`, { method })).status).toBe(403);
    }
    expect((await request(h.app, `${BASE}/status`, { headers: { Origin: "http://localhost" } })).status).toBe(200);
    expect(h.calls).toEqual([]);
  });

  test("explicit load with automation off publishes ordered status/cache notices and only updates cloud facts", async () => {
    const h = await harness();
    const cloud = await seed(h.stores);
    const local = await seed(h.stores, "llamacpp");
    const localBefore = await h.stores.providers.getCachedModels(local.id);
    const client = await connect(h.app);
    const response = await refresh(h.app);
    expect(response.status).toBe(200);
    const status = modelCatalogStatusSchema.parse(await response.json());
    expect(status).toMatchObject({ loading: false, snapshot: { modelCount: 5 }, error: null });
    expect(await client.next()).toEqual({ event: "model.oracle", data: { kind: "status", status: { ...COLD, loading: true } } });
    expect(await client.next()).toEqual({ event: "model.oracle", data: { kind: "cache-changed", providerProfileIds: [cloud.id] } });
    expect(await client.next()).toEqual({ event: "model.oracle", data: { kind: "status", status } });
    expect((await h.stores.providers.getCachedModels(cloud.id))[0]).toMatchObject({ contextLength: 12345, capabilities: { vision: false, reasoning: true } });
    expect(await h.stores.providers.getCachedModels(local.id)).toEqual(localBefore);
    expect((await h.stores.providers.getById(cloud.id))!.defaultModel).toBe(MODEL);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url).toBe(MODEL_CATALOG_URL);
    expect(new Headers(h.calls[0]!.init?.headers).get("Authorization")).toBeNull();
    expect(JSON.stringify(status)).not.toContain("private-provider");
    expect((await request(h.app, `${BASE}/status`)).status).toBe(200);
    expect(h.calls).toHaveLength(1);
  });

  test("refresh rejects override fields and malformed JSON before entering the service", async () => {
    const h = await harness();
    for (const body of [null, [], { useProxy: false }, { apiKey: "request-secret" }, { modelId: MODEL }, { prompt: "private prompt" }]) {
      expect((await refresh(h.app, body)).status).toBe(400);
    }
    const response = await request(h.app, `${BASE}/refresh`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{",
    });
    expect(response.status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  test("concurrent POSTs share the entire real refresh and GET can observe loading without new HTTP", async () => {
    const h = await harness();
    const entered = deferred<void>();
    const bothAdmitted = deferred<void>();
    const release = deferred<Response>();
    cleanups.push(() => { release.resolve(Response.json(fixture)); });
    h.respondWith(() => { entered.resolve(); return release.promise; });
    let admissions = 0;
    h.observeRefresh(() => { if (++admissions === 2) bothAdmitted.resolve(); });
    const first = refresh(h.app);
    await entered.promise;
    const second = refresh(h.app);
    await bothAdmitted.promise;
    expect(await (await request(h.app, `${BASE}/status`)).json()).toEqual({ ...COLD, loading: true });
    expect(h.calls).toHaveLength(1);
    release.resolve(Response.json(fixture));
    const [a, b] = await Promise.all([first, second]);
    expect(await a.json()).toEqual(await b.json());
    expect(h.calls).toHaveLength(1);
  });

  test("transport and malformed-catalog failures retain last-good facts and never expose raw failures", async () => {
    const h = await harness();
    const cloud = await seed(h.stores);
    const good = modelCatalogStatusSchema.parse(await (await refresh(h.app)).json());
    const saved = await h.stores.providers.getCachedModels(cloud.id);
    const client = await connect(h.app);
    h.respondWith(async () => { throw new Error("private-provider-secret https://private-provider.example prompt text"); });
    const failed = modelCatalogStatusSchema.parse(await (await refresh(h.app)).json());
    expect(failed).toEqual({ ...good, error: "fetch-failed" });
    expect(modelOracleNoticeSchema.parse((await client.next()).data)).toMatchObject({ kind: "status", status: { loading: true } });
    const notice = modelOracleNoticeSchema.parse((await client.next()).data);
    expect(notice).toEqual({ kind: "status", status: failed });
    expect(JSON.stringify(notice)).not.toContain("private-provider");
    h.respondWith(async () => Response.json({ privateEndpoint: "https://private-provider.example", data: "invalid" }));
    expect(await (await refresh(h.app)).json()).toEqual({ ...good, error: "invalid-catalog" });
    expect(await h.stores.providers.getCachedModels(cloud.id)).toEqual(saved);
    const before = h.calls.length;
    expect(JSON.stringify(await (await request(h.app, `${BASE}/status`)).json())).not.toContain("private-provider");
    expect(h.calls).toHaveLength(before);
  });

  test("actual settings PATCH controls the saved proxy policy; request query cannot bypass missing default", async () => {
    const h = await harness();
    const response = await request(h.app, "/api/settings/ui", {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modelCatalogUseProxy: true, modelCatalogAutoRefresh: false }),
    });
    expect(response.status).toBe(200);
    const result = await request(h.app, `${BASE}/refresh?useProxy=false`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    expect(await result.json()).toEqual({ ...COLD, error: "missing-default-proxy" });
    expect(h.calls).toEqual([]);
    await request(h.app, "/api/settings/ui", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ modelCatalogUseProxy: false }),
    });
    expect(modelCatalogStatusSchema.parse(await (await refresh(h.app)).json()).error).toBeNull();
    expect(h.calls).toHaveLength(1);
  });

  test("SSE disconnection and a closed POST waiter do not cancel an admitted shared load", async () => {
    const h = await harness();
    const entered = deferred<void>();
    const release = deferred<Response>();
    cleanups.push(() => { release.resolve(Response.json(fixture)); });
    h.respondWith(() => { entered.resolve(); return release.promise; });
    const client = await connect(h.app);
    const waiter = new AbortController();
    const pending = refresh(h.app, {}, waiter.signal);
    await entered.promise;
    await client.reader.cancel();
    waiter.abort();
    release.resolve(Response.json(fixture));
    expect(modelCatalogStatusSchema.parse(await (await pending).json()).snapshot?.modelCount).toBe(5);
    expect(h.calls).toHaveLength(1);
    expect(h.service.findCatalogEntry(MODEL)).toBeDefined();
  });
});

describe("oracle notice transport: validation and subscription lifetime", () => {
  test("forwards validated first-fallback payloads, drops hostile extras/levels and does not replay history", async () => {
    const source = noticeSource();
    const h = await mount(source.source);
    const fallback: ModelOracleNotice = {
      kind: "effort-fallback", eventId: "fallback-1", providerProfileId: "profile-1", modelId: MODEL,
      requested: "max", accepted: "future_ULTRA",
    };
    source.emit(fallback); // No connected browser: this is not persisted history.
    const client = await connect(h.app);
    const hostile = { ...fallback, eventId: "with-secret", apiKey: "private-provider-secret" };
    source.emit(hostile);
    source.emit({ ...fallback, eventId: "invalid-level", accepted: "raw provider error with spaces" });
    source.emit(fallback);
    const frame = await client.next();
    expect(frame.event).toBe("model.oracle");
    expect(modelOracleNoticeSchema.parse(frame.data)).toEqual(fallback);
    expect(JSON.stringify(frame.data)).not.toContain("private-provider-secret");
  });

  test("ready precedes a burst emitted during handshake; queued writes preserve every notice", async () => {
    const source = noticeSource();
    const h = await mount(source.source);
    // The response exists before its queued handshake has been consumed.
    const response = await request(h.app, `${BASE}/events`);
    for (let i = 0; i < 20; i++) source.emit({ kind: "cache-changed", providerProfileIds: [`profile-${i}`] });
    const client = await readConnection(response);
    for (let i = 0; i < 20; i++) {
      expect(await client.next()).toEqual({ event: "model.oracle", data: { kind: "cache-changed", providerProfileIds: [`profile-${i}`] } });
    }
  });

  test("heartbeat uses the injected cadence and is cancelled with its connection", async () => {
    const source = noticeSource();
    const h = await mount(source.source);
    const client = await connect(h.app);
    const [tick, job] = [...h.beats.entries()][0]!;
    expect(job.delay).toBe(1234);
    tick();
    expect(await client.next()).toEqual({ comment: ": ping" });
    await client.reader.cancel();
    await job.stopped.promise;
    expect(h.beats.size).toBe(0);
    tick(); // Late timer delivery is inert after abort.
  });

  test("response cancellation and request abort close only their own connections", async () => {
    const source = noticeSource();
    const h = await mount(source.source);
    const a = await connect(h.app);
    const firstJob = [...h.beats.values()][0]!;
    const controller = new AbortController();
    const b = await connect(h.app, { signal: controller.signal });
    expect(source.listeners.size).toBe(1); // One feature-level service subscription.
    expect(h.beats.size).toBe(2);
    await a.reader.cancel();
    await firstJob.stopped.promise;
    expect(h.beats.size).toBe(1);
    source.emit({ kind: "status", status: COLD });
    expect(await b.next()).toEqual({ event: "model.oracle", data: { kind: "status", status: COLD } });
    controller.abort();
    await drain(b.reader);
    expect(h.beats.size).toBe(0);
    expect(source.listeners.size).toBe(1);
  });

  test("pre-aborted requests leave no held stream or heartbeat", async () => {
    const h = await mount(noticeSource().source);
    const controller = new AbortController();
    controller.abort();
    const response = await request(h.app, `${BASE}/events`, { signal: controller.signal });
    const reader = response.body!.getReader();
    cleanups.push(() => reader.cancel());
    await drain(reader);
    expect(h.beats.size).toBe(0);
  });

  test("feature disposal closes an unread handshake, removes its subscription and rejects new operations", async () => {
    const source = noticeSource();
    const h = await mount(source.source);
    const response = await request(h.app, `${BASE}/events`);
    const reader = response.body!.getReader();
    cleanups.push(() => reader.cancel());
    h.features.deactivateAll();
    await drain(reader);
    expect(source.listeners.size).toBe(0);
    expect(h.beats.size).toBe(0);
    for (const [suffix, method] of [["status", "GET"], ["events", "GET"], ["refresh", "POST"]]) {
      expect((await request(h.app, `${BASE}/${suffix}`, { method })).status).toBe(503);
    }
    source.emit({ kind: "status", status: COLD });
  });

  test("unexpected source exceptions and malformed status are reduced to safe adapter errors", async () => {
    const secret = "private-provider-secret https://private-provider.example";
    const h = await mount(noticeSource({
      getStatus: () => ({ ...COLD, error: null, apiKey: secret }),
      refresh: async () => { throw new Error(secret); },
    }).source);
    expect(() => h.api.getModelCatalogStatus()).toThrow("Model catalog status is unavailable.");
    await expect(h.api.refreshModelCatalog()).rejects.toThrow("Model catalog refresh is unavailable.");
    const response = await refresh(h.app);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({ error: { kind: "Internal", message: "Model catalog refresh is unavailable." } });
    expect(body).not.toContain(secret);
  });
});
