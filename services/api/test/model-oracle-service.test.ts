/**
 * MCE-2f: the owned runtime, not a mirror-shaped fake. Real template-backed
 * stores and per-fixture filesystem roots; only catalog HTTP, time and timer
 * delivery are injected. The scheduler runs parked jobs explicitly, so every
 * lifecycle assertion observes a settled operation instead of sleeping.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import type { ModelOracleNotice } from "@vibe-tavern/api-contracts";
import { ModelOracleService, type ModelOracleServiceOptions } from "../src/domain/providers/model-oracle-service.js";
import { getModelOracleRuntime, replaceModelOracleRuntime } from "../src/domain/providers/model-oracle-runtime.js";
import { enrichModelRecords } from "../src/domain/providers/model-enrichment-service.js";
import { MODEL_CATALOG_URL } from "../src/domain/providers/model-catalog-mirror.js";
import { resetProviderFetchFactory, setProviderFetchFactory } from "../src/domain/providers/provider-fetch-factory.js";
import type { ProviderFetch } from "../src/domain/providers/provider-fetch-factory.js";
import { SettingsAdapter } from "../src/api/adapters/settings-adapter.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";
import { strictTestDouble } from "./strict-test-double.js";
import fixture from "./fixtures/model-catalog.json";

const INITIAL = Date.parse("2026-11-29T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const MODEL = "deepseek/deepseek-v4.1-flash-1017";
const originalBinding = getModelOracleRuntime();
const services: ModelOracleService[] = [];
const storesToClose: StoreContainer[] = [];
const roots: string[] = [];

afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  replaceModelOracleRuntime(originalBinding);
  resetProviderFetchFactory(); // The boot-projection pin binds a vendor seam.
});
afterAll(async () => {
  for (const service of services) service.dispose();
  replaceModelOracleRuntime(originalBinding);
  resetProviderFetchFactory();
  for (const stores of storesToClose) stores.db.$client.close();
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function scheduler() {
  const jobs = new Set<{ run: () => Promise<void>; delay: number }>();
  return {
    schedule: (run: () => Promise<void>, delay: number) => {
      const job = { run, delay };
      jobs.add(job);
      return () => { jobs.delete(job); };
    },
    delays: () => [...jobs].map((job) => job.delay),
    fire: async () => {
      const job = jobs.values().next().value;
      if (!job) throw new Error("No scheduled oracle work");
      jobs.delete(job);
      await job.run();
    },
  };
}

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "vt-oracle-service-"));
  roots.push(root);
  const stores = await createStoreContainer(":memory:", root);
  storesToClose.push(stores);
  let clock = INITIAL;
  let respond: (init: Parameters<ProviderFetch>[1]) => Promise<Response> = async () => Response.json(fixture);
  const calls: string[] = [];
  const transport: ProviderFetch = Object.assign(async (input: Parameters<ProviderFetch>[0], init: Parameters<ProviderFetch>[1]) => {
    calls.push(String(input));
    return respond(init);
  }, { preconnect() {} });
  const timers = scheduler();
  async function create(overrides: Partial<ModelOracleServiceOptions> = {}) {
    const service = await ModelOracleService.create({
      stores, dataDir: root, freshnessMs: DAY, now: () => new Date(clock),
      transport, schedule: timers.schedule, ...overrides,
    });
    services.push(service);
    return service;
  }
  return {
    root, stores, calls, timers, create,
    advance: (ms: number) => { clock += ms; },
    respondWith: (fn: typeof respond) => { respond = fn; },
  };
}

async function profile(stores: StoreContainer, preset = "openrouter", model: string = MODEL) {
  return stores.providers.create(makeProviderProfileRow({
    name: "Fixture", providerPreset: preset, endpoint: "https://provider.example/v1",
    apiKey: "private-fixture-key", defaultModel: model,
  }));
}

describe("owned oracle: cold/warm roots and cache composition", () => {
  test("cold construction, startup, status and model lookups authorize no HTTP", async () => {
    const h = await harness();
    const service = await h.create();
    expect(service.getStatus()).toEqual({ loading: false, snapshot: null, error: null });
    service.start();
    expect(getModelOracleRuntime()).toBe(service);
    expect(service.findCatalogEntry(MODEL)).toBeUndefined();
    expect(h.timers.delays()).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  test("manual load with automation off updates existing cloud rows and not selections/local rows", async () => {
    const h = await harness();
    const cloud = await profile(h.stores);
    const local = await profile(h.stores, "llamacpp");
    const row = { modelSlug: MODEL, modelName: "Vendor label", contextLength: 12345, capabilities: { vision: false } };
    await h.stores.providers.saveCachedModels(cloud.id, [row]);
    await h.stores.providers.saveCachedModels(local.id, [row]);
    const localBefore = await h.stores.providers.getCachedModels(local.id);
    const service = await h.create();
    service.start();
    const notices: ModelOracleNotice[] = [];
    service.subscribe((event) => notices.push(event));
    const result = await service.refresh();
    expect(result).toEqual({ loading: false, snapshot: { lastSuccessAt: new Date(INITIAL).toISOString(), modelCount: 5 }, error: null });
    const [saved] = await h.stores.providers.getCachedModels(cloud.id);
    expect(saved).toMatchObject({ modelSlug: MODEL, modelName: "Vendor label", contextLength: 12345, capabilities: { vision: false, reasoning: true } });
    expect(saved!.capabilities.reasoningEffort?.supportedEfforts).toEqual(["max", "high", "low", "none"]);
    expect((await h.stores.providers.getById(cloud.id))!.defaultModel).toBe(MODEL);
    expect(await h.stores.providers.getCachedModels(local.id)).toEqual(localBefore);
    expect(notices).toContainEqual({ kind: "cache-changed", providerProfileIds: [cloud.id] });
    expect(notices[0]).toMatchObject({ kind: "status", status: { loading: true } });
    expect(notices.at(-1)).toEqual({ kind: "status", status: result });
    expect(h.calls).toEqual([MODEL_CATALOG_URL]); // No vendor sweep.
    expect(h.timers.delays()).toEqual([]);
  });

  test("a successful refresh replaces its own catalog facts, not vendor facts", async () => {
    const h = await harness();
    const cloud = await profile(h.stores);
    await h.stores.providers.saveCachedModels(cloud.id, [{ modelSlug: MODEL, modelName: "Keep", capabilities: { vision: false } }]);
    const service = await h.create();
    service.start();
    await service.refresh();
    const before = (await h.stores.providers.getCachedModels(cloud.id))[0]!;
    h.respondWith(async () => Response.json({ data: [{ id: MODEL, context_length: 99, reasoning: { supported_efforts: ["low", "high"] }, architecture: { input_modalities: ["text", "image"] } }] }));
    h.advance(1000);
    await service.refresh();
    const after = (await h.stores.providers.getCachedModels(cloud.id))[0]!;
    expect(after.contextLength).toBe(99);
    expect(after.capabilities.vision).toBe(false);
    expect(after.capabilities.reasoningEffort?.supportedEfforts).toEqual(["low", "high"]);
    expect(before.capabilities.reasoningEffort?.supportedEfforts).toEqual(["max", "high", "low", "none"]);
    expect(after.modelSlug).toBe(before.modelSlug);
    expect(h.calls).toEqual([MODEL_CATALOG_URL, MODEL_CATALOG_URL]);
  });

  test("a later cache-write failure retains that profile's rows and still announces earlier committed changes", async () => {
    const h = await harness();
    const first = await profile(h.stores);
    const blocked = await profile(h.stores);
    await h.stores.providers.reorder([{ id: first.id, sortOrder: 0 }, { id: blocked.id, sortOrder: 1 }]);
    await h.stores.providers.saveCachedModels(first.id, [{ modelSlug: MODEL, modelName: "Keep" }]);
    await h.stores.providers.saveCachedModels(blocked.id, [{ modelSlug: MODEL, modelName: "Block" }]);
    const blockedBefore = await h.stores.providers.getCachedModels(blocked.id);
    // A real transactional write failure, not a mocked mid-pipeline method.
    h.stores.db.$client.exec(`CREATE TRIGGER reject_oracle_insert BEFORE INSERT ON cached_models
      WHEN NEW.model_name = 'Block' BEGIN SELECT RAISE(ABORT, 'fixture cache write failure'); END;`);
    const service = await h.create();
    service.start();
    const notices: ModelOracleNotice[] = [];
    service.subscribe((notice) => notices.push(notice));
    const status = await service.refresh();
    expect(status.error).toBe("cache-write-failed");
    expect(status.loading).toBe(false);
    expect(await h.stores.providers.getCachedModels(blocked.id)).toEqual(blockedBefore);
    expect((await h.stores.providers.getCachedModels(first.id))[0]?.capabilities.reasoning).toBe(true);
    expect(notices.filter((notice) => notice.kind === "cache-changed")).toEqual([
      { kind: "cache-changed", providerProfileIds: [first.id] },
    ]);
  });

  test("identical catalog loads do not churn provider rows or repeat cache-change notices", async () => {
    const h = await harness();
    const cloud = await profile(h.stores);
    await h.stores.providers.saveCachedModels(cloud.id, [{ modelSlug: MODEL, modelName: MODEL }]);
    const service = await h.create();
    service.start();
    const notices: ModelOracleNotice[] = [];
    service.subscribe((notice) => notices.push(notice));
    await service.refresh();
    const saved = await h.stores.providers.getCachedModels(cloud.id);
    h.advance(1000);
    await service.refresh();
    expect(await h.stores.providers.getCachedModels(cloud.id)).toEqual(saved);
    expect(notices.filter((notice) => notice.kind === "cache-changed")).toHaveLength(1);
  });

  test("warm construction retains both mirrors and learned mappings without network", async () => {
    const h = await harness();
    const first = await h.create();
    first.start();
    await first.refresh();
    const scope = { providerProfileId: "ghost-profile", modelId: "not-listed", transport: "responses", configuration: "fingerprint", requested: "high", direction: "higher" } as const;
    await first.effortCache.record(scope, "max");
    first.dispose();
    const warm = await h.create();
    warm.start();
    expect(warm.getStatus().snapshot?.modelCount).toBe(5);
    expect(warm.findCatalogEntry(MODEL)?.contextLength).toBe(1048576);
    expect(warm.effortCache.lookup(scope)?.accepted).toBe("max");
    expect(h.calls).toHaveLength(1);
    expect(h.timers.delays()).toEqual([]);
  });

  // MCE-6d: the failed owner acceptance (2026-11-30) left raw ZAI Coding
  // cache rows — no context length, no capability flags — on disk under a
  // previously saved matching snapshot. With auto-refresh off, only another
  // catalog GET could repair them. A warm boot must project the saved
  // mirror onto those rows with the SAME changed-only merge a refresh runs,
  // before the first profile read, with zero catalog and zero vendor
  // requests — and a second boot over repaired rows must change nothing.
  test("a saved mirror repairs pre-upgrade cache rows at boot with zero requests; a second boot is idempotent", async () => {
    const h = await harness();
    const zai = await profile(h.stores, "zai-coding", "glm-5.3-flash");
    const raw = { modelSlug: "glm-5.3-flash", modelName: "GLM-5.3 Flash", capabilities: {} };
    await h.stores.providers.saveCachedModels(zai.id, [raw]);
    // Any vendor transport resolution at boot is a defect; the mirror is
    // already on disk and discovery is never part of a projection.
    const vendorAttempts: string[] = [];
    setProviderFetchFactory({
      resolveFetch: async (policy) => {
        vendorAttempts.push(policy.proxyMode);
        throw new Error("Unexpected vendor transport resolution during boot projection");
      },
    });
    h.respondWith(async () => Response.json({ data: [...fixture.data, {
      id: "z-ai/glm-5.3-flash",
      canonical_slug: "z-ai/glm-5.3-flash-20260826",
      context_length: 1048576,
      architecture: { input_modalities: ["text", "image"] },
      supported_parameters: ["reasoning", "reasoning_effort", "tools"],
      reasoning: { mandatory: true, default_enabled: true, supported_efforts: ["max", "high", "low"], default_effort: "max" },
    }] }));
    // The earlier session: one manual load persisted the mirror.
    const first = await h.create();
    first.start();
    const savedSnapshot = (await first.refresh()).snapshot;
    expect(h.calls).toEqual([MODEL_CATALOG_URL]);
    // Rewind the rows to their pre-upgrade form; only the mirror stays saved.
    await h.stores.providers.saveCachedModels(zai.id, [raw]);
    first.dispose();

    // Restart with auto-refresh off: repair happens at construction, offline.
    const second = await h.create();
    second.start();
    const repaired = await h.stores.providers.getCachedModels(zai.id);
    expect(repaired).toHaveLength(1);
    expect(repaired[0]).toMatchObject({
      modelSlug: "glm-5.3-flash", modelName: "GLM-5.3 Flash", contextLength: 1048576,
      capabilities: { vision: true, reasoning: true, tools: true },
    });
    expect(repaired[0]!.capabilities.reasoningEffort?.supportedEfforts).toEqual(["max", "high", "low"]);
    expect(h.calls).toEqual([MODEL_CATALOG_URL]); // No catalog refetch.
    expect(vendorAttempts).toEqual([]); // No vendor sweep.
    expect(second.getStatus()).toEqual({ loading: false, snapshot: savedSnapshot, error: null });
    expect((await h.stores.providers.getById(zai.id))!.defaultModel).toBe("glm-5.3-flash");
    expect((await h.stores.uiSettings.get()).modelCatalogAutoRefresh).toBe(false);
    expect(h.timers.delays()).toEqual([]);

    // A second boot over already-repaired rows is idempotent.
    const repairedRows = await h.stores.providers.getCachedModels(zai.id);
    second.dispose();
    const third = await h.create();
    third.start();
    expect(await h.stores.providers.getCachedModels(zai.id)).toEqual(repairedRows);
    expect(h.calls).toEqual([MODEL_CATALOG_URL]);
    expect(vendorAttempts).toEqual([]);
    expect(third.getStatus().snapshot).toEqual(savedSnapshot);
  });

  test("corrupt catalog is cold and does not stop boot or opt into a fetch", async () => {
    const h = await harness();
    const zai = await profile(h.stores, "zai-coding", "glm-5.3-flash");
    await h.stores.providers.saveCachedModels(zai.id, [{ modelSlug: "glm-5.3-flash", modelName: "GLM-5.3 Flash", capabilities: {} }]);
    const rawRows = await h.stores.providers.getCachedModels(zai.id);
    for (const content of ["{invalid", JSON.stringify({ schemaVersion: 1, lastSuccessAt: "not-a-date", payload: fixture })]) {
      await Bun.write(join(h.root, "model-catalog.json"), content);
      const service = await h.create();
      service.start();
      expect(service.getStatus().snapshot).toBeNull();
      expect(h.calls).toHaveLength(0);
      // A cold/invalid snapshot projects nothing: raw rows stay raw.
      expect(await h.stores.providers.getCachedModels(zai.id)).toEqual(rawRows);
      service.dispose();
    }
  });
});

describe("owned oracle: request authority", () => {
  test("captures the supplied profile/model, direction and immutable facts, not the RP defaults", async () => {
    const h = await harness();
    const rp = await profile(h.stores);
    await h.stores.providers.activate(rp.id);
    const coauthor = await profile(h.stores);
    await h.stores.providers.saveCachedModels(rp.id, [{ modelSlug: MODEL, modelName: "RP", contextLength: 100 }]);
    await h.stores.providers.saveCachedModels(coauthor.id, [{ modelSlug: MODEL, modelName: "Co-Author", contextLength: 200 }]);
    await h.stores.uiSettings.update({ reasoningEffortFallbackDirection: "lower" });
    const service = await h.create();
    service.start();
    await service.refresh();
    const captured = makeProviderProfileRow({ id: coauthor.id, providerPreset: "openrouter", reasoningEffort: "medium" });
    const snapshot = await service.capturePolicySnapshot({ profile: captured, modelId: MODEL, transport: "responses" });
    captured.reasoningEffort = "low";
    await h.stores.uiSettings.update({ reasoningEffortFallbackDirection: "higher" });
    h.respondWith(async () => Response.json({ data: [{ id: MODEL, reasoning: { supported_efforts: ["low", "high"] } }] }));
    await service.refresh();
    expect(snapshot).toMatchObject({ providerProfileId: coauthor.id, modelId: MODEL, requested: "medium", direction: "lower", transport: "responses" });
    expect(snapshot.facts.contextLength).toBe(200);
    expect(snapshot.facts.capabilities?.reasoningEffort?.supportedEfforts).toEqual(["max", "high", "low", "none"]);
    expect(Object.isFrozen(snapshot.facts.capabilities?.reasoningEffort?.supportedEfforts)).toBe(true);
    expect(Object.isFrozen(snapshot)).toBe(true);
    const next = await service.capturePolicySnapshot({ profile: captured, modelId: MODEL, transport: "responses" });
    expect(next.direction).toBe("higher");
    expect(next.configuration).not.toBe(snapshot.configuration);
    expect(h.calls).toHaveLength(2); // Neither snapshot fetches anything.
  });

  test("snapshot preserves cached false/context facts and unknown or legacy effort ids without adding a model row", async () => {
    const h = await harness();
    const cloud = await profile(h.stores);
    await h.stores.providers.saveCachedModels(cloud.id, [{ modelSlug: MODEL, modelName: MODEL, contextLength: 42, capabilities: { reasoning: false } }]);
    const service = await h.create();
    service.start();
    await service.refresh();
    const captured = makeProviderProfileRow({ id: cloud.id, providerPreset: "openrouter", reasoningEffort: "legacy-custom", apiKey: "private-fixture-key" });
    const known = await service.capturePolicySnapshot({ profile: captured, modelId: MODEL, transport: "chat_completions" });
    expect(known.facts).toMatchObject({ contextLength: 42, capabilities: { reasoning: false } });
    const missing = await service.capturePolicySnapshot({ profile: captured, modelId: "unlisted/model", transport: "responses" });
    expect(missing.requested).toBe("legacy-custom");
    expect(missing.facts.capabilities).toBeUndefined();
    expect(await h.stores.providers.getCachedModels(cloud.id)).toHaveLength(1);
    const changed = await service.capturePolicySnapshot({ profile: { ...captured, endpoint: "https://other.example" }, modelId: MODEL, transport: "chat_completions" });
    expect(changed.configuration).not.toBe(known.configuration);
    expect(JSON.stringify(known)).not.toContain("private-fixture-key");
    expect(known.configuration).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("owned oracle: optional automation and real settings mutations", () => {
  test("opted-in cold boot schedules due work but hydration/start do not wait on it", async () => {
    const h = await harness();
    await h.stores.uiSettings.update({ modelCatalogAutoRefresh: true });
    const service = await h.create();
    service.start();
    expect(h.calls).toHaveLength(0);
    expect(h.timers.delays()).toEqual([0]);
    await h.timers.fire();
    expect(h.calls).toHaveLength(1);
    expect(service.getStatus().error).toBeNull();
    expect(h.timers.delays()).toEqual([DAY]);
  });

  test("fresh restart waits the remaining interval and an overdue restart schedules immediately", async () => {
    const h = await harness();
    const first = await h.create();
    first.start();
    await first.refresh();
    first.dispose();
    h.advance(DAY / 4);
    await h.stores.uiSettings.update({ modelCatalogAutoRefresh: true });
    const fresh = await h.create();
    fresh.start();
    expect(h.timers.delays()).toEqual([DAY * 3 / 4]);
    fresh.dispose();
    h.advance(DAY);
    const overdue = await h.create();
    overdue.start();
    expect(h.timers.delays()).toEqual([0]);
    expect(h.calls).toHaveLength(1);
  });

  test("a newer settings commit wins over an older pending initialization read", async () => {
    const h = await harness();
    const oldSettings = await h.stores.uiSettings.get();
    const entered = deferred<void>();
    const read = deferred<typeof oldSettings>();
    const settings = strictTestDouble<typeof h.stores.uiSettings>({
      subscribe: (listener) => h.stores.uiSettings.subscribe(listener),
      get: async () => { entered.resolve(); return read.promise; },
    }, "oracle initialization settings read");
    const creating = h.create({ stores: { providers: h.stores.providers, proxies: h.stores.proxies, uiSettings: settings } });
    await entered.promise;
    await h.stores.uiSettings.update({ modelCatalogAutoRefresh: true });
    read.resolve(oldSettings);
    const service = await creating;
    service.start();
    expect(h.timers.delays()).toEqual([0]);
    expect(h.calls).toHaveLength(0);
  });

  test("the actual settings adapter enables/disables scheduling, leaves saved facts usable, and honors saved proxy intent", async () => {
    const h = await harness();
    const service = await h.create();
    service.start();
    const settings = new SettingsAdapter(h.stores);
    await settings.updateUiSettings({ modelCatalogAutoRefresh: true, modelCatalogUseProxy: true });
    expect(h.timers.delays()).toEqual([0]);
    await h.timers.fire();
    expect(service.getStatus().error).toBe("missing-default-proxy");
    expect(h.calls).toHaveLength(0);
    await settings.updateUiSettings({ modelCatalogUseProxy: false });
    await service.refresh();
    await settings.updateUiSettings({ modelCatalogAutoRefresh: false });
    expect(h.timers.delays()).toEqual([]);
    expect(enrichModelRecords([{ id: MODEL }], "openrouter")[0]?.contextLength).toBe(1048576);
    await service.refresh();
    expect(h.calls).toHaveLength(2);
    expect(h.timers.delays()).toEqual([]);
  });

  test("automatic failure retains last-good data, schedules a bounded retry and can be retried manually", async () => {
    const h = await harness();
    const service = await h.create();
    service.start();
    await service.refresh();
    const good = service.getStatus().snapshot;
    await h.stores.uiSettings.update({ modelCatalogAutoRefresh: true });
    h.advance(DAY);
    h.respondWith(async () => new Response("rate limited", { status: 429 }));
    await h.timers.fire();
    expect(service.getStatus()).toEqual({ loading: false, snapshot: good, error: "fetch-failed" });
    expect(h.timers.delays()).toEqual([DAY]);
    h.respondWith(async () => Response.json(fixture));
    await service.refresh();
    expect(service.getStatus().error).toBeNull();
    expect(h.timers.delays()).toEqual([DAY]);
  });

  test("manual and automatic requests share the whole in-flight load and cache update", async () => {
    const h = await harness();
    await h.stores.uiSettings.update({ modelCatalogAutoRefresh: true });
    const entered = deferred<void>();
    const response = deferred<Response>();
    h.respondWith(async () => { entered.resolve(); return response.promise; });
    const service = await h.create();
    service.start();
    const automatic = h.timers.fire();
    await entered.promise;
    const manual = service.refresh();
    expect(service.getStatus().loading).toBe(true);
    response.resolve(Response.json(fixture));
    const result = await manual;
    await automatic;
    expect(result.loading).toBe(false);
    expect(h.calls).toHaveLength(1);
    expect(h.timers.delays()).toEqual([DAY]);
  });

  test("disabling during an admitted load does not discard its facts or schedule new work", async () => {
    const h = await harness();
    await h.stores.uiSettings.update({ modelCatalogAutoRefresh: true });
    const entered = deferred<void>();
    const response = deferred<Response>();
    h.respondWith(async () => { entered.resolve(); return response.promise; });
    const service = await h.create();
    service.start();
    const running = h.timers.fire();
    await entered.promise;
    await h.stores.uiSettings.update({ modelCatalogAutoRefresh: false });
    response.resolve(Response.json(fixture));
    await running;
    expect(service.getStatus().snapshot?.modelCount).toBe(5);
    expect(h.timers.delays()).toEqual([]);
  });
});

describe("owned oracle: stale completion, replacement and teardown", () => {
  test("replacement aborts the old owner and a late response cannot overwrite its disk/cache or the new root", async () => {
    const first = await harness();
    const second = await harness();
    const p = await profile(first.stores);
    await first.stores.providers.saveCachedModels(p.id, [{ modelSlug: MODEL, modelName: "Unchanged" }]);
    const entered = deferred<void>();
    const response = deferred<Response>();
    let signal: AbortSignal | null | undefined;
    first.respondWith(async (init) => { signal = init?.signal; entered.resolve(); return response.promise; });
    const old = await first.create();
    old.start();
    const notices: ModelOracleNotice[] = [];
    old.subscribe((event) => notices.push(event));
    const loading = old.refresh();
    await entered.promise;
    const next = await second.create();
    next.start();
    expect(signal?.aborted).toBe(true);
    const noticesBeforeLateReply = notices.length;
    response.resolve(Response.json(fixture)); // Deliberately ignore abort at the HTTP double.
    await loading;
    old.dispose(); // A late old teardown must not reset the new binding.
    expect(getModelOracleRuntime()).toBe(next);
    expect(next.getStatus().snapshot).toBeNull();
    expect(notices).toHaveLength(noticesBeforeLateReply);
    expect((await first.stores.providers.getCachedModels(p.id))[0]!.capabilities).toEqual({});
    expect(await Bun.file(join(first.root, "model-catalog.json")).exists()).toBe(false);
    expect(second.calls).toHaveLength(0);
    expect(first.timers.delays()).toEqual([]);
  });

  test("a vendor cache replaced during catalog HTTP is enriched in its current form, never resurrected", async () => {
    const h = await harness();
    const p = await profile(h.stores);
    await h.stores.providers.saveCachedModels(p.id, [{ modelSlug: "removed/model", modelName: "Old" }]);
    const entered = deferred<void>();
    const response = deferred<Response>();
    h.respondWith(async () => { entered.resolve(); return response.promise; });
    const service = await h.create();
    service.start();
    const loading = service.refresh();
    await entered.promise;
    await h.stores.providers.saveCachedModels(p.id, [{ modelSlug: MODEL, modelName: "Latest", contextLength: 43, capabilities: { tools: false } }]);
    response.resolve(Response.json(fixture));
    await loading;
    const rows = await h.stores.providers.getCachedModels(p.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ modelSlug: MODEL, modelName: "Latest", contextLength: 43, capabilities: { tools: false, reasoning: true } });
    expect(h.calls).toEqual([MODEL_CATALOG_URL]);
  });

  test("refresh reads this owner's catalog even when another runtime is bound", async () => {
    const a = await harness();
    const b = await harness();
    const first = await a.create();
    await first.refresh(); // Local owner operations need no process binding.
    const second = await b.create();
    second.start();
    const captured = makeProviderProfileRow({ providerPreset: "openrouter" });
    expect((await first.capturePolicySnapshot({ profile: captured, modelId: MODEL, transport: "responses" })).facts.contextLength).toBe(1048576);
    expect((await second.capturePolicySnapshot({ profile: captured, modelId: MODEL, transport: "responses" })).facts.contextLength).toBeUndefined();
    expect(enrichModelRecords([{ id: MODEL }], "openrouter")[0]!.contextLength).toBeUndefined();
  });

  test("disposal unsubscribes, cancels timers, restores offline lookup and refuses further refreshes", async () => {
    const h = await harness();
    await h.stores.uiSettings.update({ modelCatalogAutoRefresh: true });
    const service = await h.create();
    service.start();
    service.dispose();
    service.dispose();
    await h.stores.uiSettings.update({ modelCatalogAutoRefresh: true, modelCatalogUseProxy: false });
    expect(h.timers.delays()).toEqual([]);
    expect(getModelOracleRuntime().findCatalogEntry(MODEL)).toBeUndefined();
    await expect(service.refresh()).rejects.toThrow(/disposed/i);
    expect(h.calls).toHaveLength(0);
  });

  test("settings subscribers see committed rows, unsubscribe cleanly and cannot turn a committed save into failure", async () => {
    const h = await harness();
    const received: boolean[] = [];
    const unsubscribe = h.stores.uiSettings.subscribe((settings) => { received.push(settings.modelCatalogAutoRefresh); });
    const unsubscribeThrower = h.stores.uiSettings.subscribe(() => { throw new Error("Observer failure after commit"); });
    await h.stores.uiSettings.update({ modelCatalogAutoRefresh: true });
    unsubscribe();
    unsubscribeThrower();
    await h.stores.uiSettings.update({ modelCatalogAutoRefresh: false });
    expect(received).toEqual([true]);
    expect((await h.stores.uiSettings.get()).modelCatalogAutoRefresh).toBe(false);
  });
});
