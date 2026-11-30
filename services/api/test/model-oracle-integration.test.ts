import { afterAll, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer } from "@vibe-tavern/db";
import { modelCatalogStatusSchema, type CachedProviderModelsRecord } from "@vibe-tavern/api-contracts";
import { EventBus, type ModelCapabilities } from "@vibe-tavern/domain";
import { ModelOracleAdapter } from "../src/api/adapters/model-oracle-adapter.js";
import { ProviderAdapter } from "../src/api/adapters/provider-adapter.js";
import { createModelOracleFeature } from "../src/api/routes/model-oracle.js";
import { MODEL_CATALOG_URL } from "../src/domain/providers/model-catalog-mirror.js";
import { getModelOracleRuntime, replaceModelOracleRuntime } from "../src/domain/providers/model-oracle-runtime.js";
import { ModelOracleService } from "../src/domain/providers/model-oracle-service.js";
import { createProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { resetProviderFetchFactory, setProviderFetchFactory } from "../src/domain/providers/provider-fetch-factory.js";
import type { ProviderModelOption } from "../src/domain/providers/provider-gateway.js";
import { createApp } from "../src/server/app-factory.js";
import { FeatureRegistry } from "../src/shared/feature-registry.js";
import catalog from "./fixtures/model-catalog.json";
import { makeRuntimeApi } from "./routes-test-builders.js";
import { testFetch } from "./test-fetch-seam.js";

const initialRuntime = getModelOracleRuntime();
afterAll(() => replaceModelOracleRuntime(initialRuntime));

test("manual catalog load, persisted facts across restart and due opt-in share one merge and keep the vendor selection", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "vt-model-oracle-integration-"));
  const stores = await createStoreContainer(":memory:", dataDir);
  const profile = await stores.providers.create({ name: "Fixture", endpoint: "https://fixture.invalid/v1", providerPreset: "deepseek", defaultModel: "deepseek-flash" });
  await stores.providers.saveCachedModels(profile.id, [{ modelSlug: "deepseek-flash", modelName: "Native label", contextLength: 2048, capabilities: { vision: false } }]);
  const native = {
    id: "deepseek/deepseek-flash", context_length: 4096, architecture: { input_modalities: ["text"] },
    reasoning: { supported_efforts: ["medium"], mandatory: true },
  };
  const calls: string[] = [];
  let now = Date.parse("2026-11-29T12:00:00.000Z");
  const jobs = new Map<() => Promise<void>, number>();
  const cadence = 86_400_000;
  const options = {
    stores, dataDir, freshnessMs: cadence, now: () => new Date(now),
    transport: testFetch((input, init) => {
      calls.push(String(input));
      expect(String(input)).toBe(MODEL_CATALOG_URL);
      expect(new Headers(init?.headers).has("Authorization")).toBe(false);
      return Response.json({ data: [...catalog.data, native] });
    }),
    schedule(run: () => Promise<void>, delay: number) {
      jobs.set(run, delay);
      return () => { jobs.delete(run); };
    },
  };
  const featureRegistry = new FeatureRegistry();
  let service = await ModelOracleService.create(options);
  try {
    service.start();
    const adapter = new ModelOracleAdapter(service);
    featureRegistry.register(createModelOracleFeature({ api: adapter, heartbeatMs: 10_000 }));
    const app = await createApp({ runtime: makeRuntimeApi({}),
      configureFeatures: router => featureRegistry.activateAll({ events: new EventBus(), router }) });
    const base = "/api/settings/model-oracle";
    const cold = await app.request(`${base}/status`);
    expect(modelCatalogStatusSchema.parse(await cold.json())).toEqual({ loading: false, error: null, snapshot: null });
    expect(calls).toEqual([]);
    expect(jobs.size).toBe(0);

    const loaded = await app.request(`${base}/refresh`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const status = modelCatalogStatusSchema.parse(await loaded.json());
    expect(status).toEqual({ loading: false, error: null, snapshot: { lastSuccessAt: new Date(now).toISOString(), modelCount: catalog.data.length + 1 } });
    expect(calls).toHaveLength(1);
    expect(await stores.providers.getCachedModels(profile.id)).toMatchObject([{
      modelSlug: "deepseek-flash", modelName: "Native label", contextLength: 2048,
      capabilities: { vision: true, reasoningEffort: { supportedEfforts: ["low", "high", "max"], mandatory: true } },
    }]);
    expect((await stores.providers.getById(profile.id))?.defaultModel).toBe("deepseek-flash");

    service.dispose();
    service = await ModelOracleService.create(options);
    service.start();
    expect(service.getStatus()).toEqual(status);
    expect(service.findCatalogEntry(native.id)).toBeDefined();
    expect(await service.capturePolicySnapshot({ profile, modelId: "missing", transport: "chat_completions" })).toMatchObject({ facts: {} });
    expect(calls).toHaveLength(1);
    expect(jobs.size).toBe(0);
    now += cadence;
    await stores.uiSettings.update({ modelCatalogAutoRefresh: true });
    const scheduled = jobs.entries().next().value;
    if (!scheduled) throw new Error("Expected due catalog task");
    const [run, delay] = scheduled;
    expect(delay).toBe(0);
    jobs.delete(run);
    await run();
    expect(calls).toHaveLength(2);
    await stores.uiSettings.update({ modelCatalogAutoRefresh: false });
    expect(jobs.size).toBe(0);
    expect(service.getStatus().snapshot?.lastSuccessAt).toBe(new Date(now).toISOString());
  } finally {
    featureRegistry.deactivateAll();
    service.dispose();
    replaceModelOracleRuntime(initialRuntime);
    stores.db.$client.close();
  }
});

// MCE-6c: the saved-profile model refresh (POST /api/providers/:id/models)
// must return the same enriched projection it persists — the acceptance
// failure (2026-11-30) was a successful catalog download whose explicit
// refresh still showed raw vendor options in the picker. The real
// route/adapter/store run over an isolated vendor response of bare IDs
// (the failure's cache had no context lengths or flags) and a loaded
// catalog; display-only vendor fields survive on the wire options and the
// profile's model selection stays untouched.
test("the saved-profile model refresh returns the enriched facts it saves and keeps vendor display fields", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "vt-model-refresh-enrichment-"));
  const stores = await createStoreContainer(":memory:", dataDir);
  const profile = await stores.providers.create({
    name: "ZAI Coding", endpoint: "https://fixture.invalid/v1", providerPreset: "zai-coding", defaultModel: "glm-5.3-flash",
  });
  const overlay = { temperature: 0.7, maxTokens: 512 };
  await stores.providers.upsertModelSettings(profile.id, "glm-5.3-flash", overlay);

  // Catalog rows modeled on the owner acceptance failure (2026-11-30), in
  // the public catalog shape: `z-ai/glm-5.3-flash` declares images, tools,
  // reasoning and a 1 048 576 context; `z-ai/glm-5.3` is text-only with no
  // context length in the row.
  const zaiFailureRows = [
    {
      id: "z-ai/glm-5.3-flash",
      canonical_slug: "z-ai/glm-5.3-flash-20260826",
      context_length: 1048576,
      architecture: { input_modalities: ["text", "image"] },
      supported_parameters: ["reasoning", "reasoning_effort", "tools"],
      reasoning: { mandatory: true, default_enabled: true, supported_efforts: ["max", "high", "low"], default_effort: "max" },
    },
    {
      id: "z-ai/glm-5.3",
      architecture: { input_modalities: ["text"] },
      supported_parameters: ["tools"],
    },
  ];
  const catalogCalls: string[] = [];
  let now = Date.parse("2026-11-30T12:00:00.000Z");
  const service = await ModelOracleService.create({
    stores, dataDir, freshnessMs: 86_400_000, now: () => new Date(now),
    transport: testFetch((input) => {
      catalogCalls.push(String(input));
      return Response.json({ data: [...catalog.data, ...zaiFailureRows] });
    }),
  });
  // Isolated vendor response: bare ids plus display-only vendor fields —
  // stringified pricing and web/premium signals exactly as aggregators send
  // them (the generic OpenAI-compat reading coerces the numbers).
  const vendorCalls: string[] = [];
  setProviderFetchFactory({
    resolveFetch: async () => testFetch((input) => {
      vendorCalls.push(String(input));
      return Response.json({ data: [
        {
          id: "glm-5.3-flash",
          name: "GLM-5.3 Flash",
          description: "Vendor display description",
          pricing: { input: "0.01", output: "0.03" },
          premium_model: true,
          capabilities: { web_search: true },
        },
        { id: "glm-5.3", name: "GLM-5.3" },
      ] });
    }),
  });
  const providerProfileService = createProviderProfileService(stores.providers, stores.proxies);
  const app = await createApp({ runtime: makeRuntimeApi({ provider: new ProviderAdapter(stores, providerProfileService) }) });
  try {
    // Bind the owned mirror reader before consumers run (production boot order).
    service.start();
    // The loaded catalog: one explicit manual load, no OpenRouter traffic
    // before or during the profile refresh.
    const status = await service.refresh();
    expect(status.error).toBeNull();
    expect(status.snapshot?.modelCount).toBe(catalog.data.length + 2);
    expect(catalogCalls).toEqual([MODEL_CATALOG_URL]);

    const response = await app.request(`/api/providers/${profile.id}/models`, { method: "POST" });
    const body = await response.json() as { models: ProviderModelOption[] };

    const flashFacts: ModelCapabilities = {
      vision: true,
      reasoning: true,
      tools: true,
      reasoningEffort: {
        supportedEfforts: ["max", "high", "low"],
        defaultEffort: "max",
        defaultEnabled: true,
        mandatory: true,
        sources: { supportedEfforts: "catalog", defaultEffort: "catalog", defaultEnabled: "catalog", mandatory: "catalog" },
      },
      sources: { vision: "catalog", reasoning: "catalog", tools: "catalog", contextLength: "catalog" },
    };
    const glm53Facts: ModelCapabilities = {
      tools: true,
      vision: false,
      sources: { tools: "catalog", vision: "catalog" },
    };
    // Live response: enriched flags/context/provenance AND the display-only
    // vendor fields (pricing, description, webSearch/premium extension
    // flags) that must never become narrow cache rows. The vendor adapter
    // label-sorts the list ("GLM-5.3" < "GLM-5.3 Flash").
    expect(body.models).toEqual([
      {
        id: "glm-5.3",
        label: "GLM-5.3",
        capabilities: glm53Facts,
      },
      {
        id: "glm-5.3-flash",
        label: "GLM-5.3 Flash",
        contextLength: 1048576,
        capabilities: { ...flashFacts, webSearch: true, premium: true },
        pricing: { input: 0.01, output: 0.03 },
        description: "Vendor display description",
      },
    ]);

    // Saved profile: the store rows carry the same facts — projection of the
    // persisted rows onto the wire cached-model shape, sorted deterministically.
    const stored = (await stores.providers.getCachedModels(profile.id))
      .sort((left, right) => left.modelSlug.localeCompare(right.modelSlug))
      .map((row) => ({
        id: row.modelSlug,
        label: row.modelName,
        ...(row.contextLength !== null ? { contextLength: row.contextLength } : {}),
        capabilities: row.capabilities,
      }));
    expect(stored).toEqual([
      { id: "glm-5.3", label: "GLM-5.3", capabilities: glm53Facts },
      { id: "glm-5.3-flash", label: "GLM-5.3 Flash", contextLength: 1048576, capabilities: flashFacts },
    ]);
    // The saved profile read the client uses agrees too.
    const view = await app.request(`/api/providers/${profile.id}`);
    const record = await view.json() as { cachedModels?: CachedProviderModelsRecord };
    const cached = record.cachedModels?.models;
    if (!cached) throw new Error("Expected cached models on the profile record");
    expect([...cached].sort((left, right) => left.id.localeCompare(right.id))).toEqual([
      { id: "glm-5.3", label: "GLM-5.3", capabilities: glm53Facts },
      { id: "glm-5.3-flash", label: "GLM-5.3 Flash", contextLength: 1048576, capabilities: flashFacts },
    ]);

    // Selected/default model settings are untouched by the refresh, and the
    // profile list refresh fetched the vendor list exactly once and never
    // the catalog.
    expect(vendorCalls).toEqual(["https://fixture.invalid/v1/models"]);
    expect(catalogCalls).toEqual([MODEL_CATALOG_URL]);
    expect((await stores.providers.getById(profile.id))?.defaultModel).toBe("glm-5.3-flash");
    const settings = await stores.providers.getModelSettings(profile.id, "glm-5.3-flash");
    if (!settings) throw new Error("Expected the saved model overlay to survive");
    expect(settings.settings).toEqual(overlay);
  } finally {
    service.dispose();
    resetProviderFetchFactory();
    stores.db.$client.close();
  }
});

// MCE-6d: the failed acceptance (2026-11-30) left raw ZAI Coding cache rows
// in the DB while a valid catalog snapshot sat on disk from an earlier
// manual load; with auto-refresh off, only another catalog GET could repair
// them. A warm boot must project the saved mirror onto the pre-upgrade rows
// through the same changed-only merge a refresh uses — before the first
// authoritative profile read, with zero catalog and vendor requests, the
// selection/settings untouched — and stay idempotent on the next boot.
test("a warm boot repairs pre-upgrade cache rows from the saved mirror before the first profile read", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "vt-model-oracle-restart-"));
  const stores = await createStoreContainer(":memory:", dataDir);
  const profile = await stores.providers.create({
    name: "ZAI Coding", endpoint: "https://fixture.invalid/v1", providerPreset: "zai-coding", defaultModel: "glm-5.3-flash",
  });
  const overlay = { temperature: 0.4, maxTokens: 256 };
  await stores.providers.upsertModelSettings(profile.id, "glm-5.3-flash", overlay);
  // Pre-upgrade cache rows: bare ids, no context length, no capability flags.
  const rawRows = [
    { modelSlug: "glm-5.3", modelName: "GLM-5.3", capabilities: {} },
    { modelSlug: "glm-5.3-flash", modelName: "GLM-5.3 Flash", capabilities: {} },
  ];
  await stores.providers.saveCachedModels(profile.id, rawRows);

  // Catalog rows modeled on the owner acceptance failure (2026-11-30), in
  // the public catalog shape.
  const zaiFailureRows = [
    {
      id: "z-ai/glm-5.3-flash",
      canonical_slug: "z-ai/glm-5.3-flash-20260826",
      context_length: 1048576,
      architecture: { input_modalities: ["text", "image"] },
      supported_parameters: ["reasoning", "reasoning_effort", "tools"],
      reasoning: { mandatory: true, default_enabled: true, supported_efforts: ["max", "high", "low"], default_effort: "max" },
    },
    {
      id: "z-ai/glm-5.3",
      architecture: { input_modalities: ["text"] },
      supported_parameters: ["tools"],
    },
  ];
  const flashFacts: ModelCapabilities = {
    vision: true,
    reasoning: true,
    tools: true,
    reasoningEffort: {
      supportedEfforts: ["max", "high", "low"],
      defaultEffort: "max",
      defaultEnabled: true,
      mandatory: true,
      sources: { supportedEfforts: "catalog", defaultEffort: "catalog", defaultEnabled: "catalog", mandatory: "catalog" },
    },
    sources: { vision: "catalog", reasoning: "catalog", tools: "catalog", contextLength: "catalog" },
  };
  const glm53Facts: ModelCapabilities = {
    tools: true,
    vision: false,
    sources: { tools: "catalog", vision: "catalog" },
  };
  const catalogCalls: string[] = [];
  const vendorCalls: string[] = [];
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  const options = {
    stores, dataDir, freshnessMs: 86_400_000, now: () => new Date(now),
    transport: testFetch((input) => {
      catalogCalls.push(String(input));
      expect(String(input)).toBe(MODEL_CATALOG_URL);
      return Response.json({ data: [...catalog.data, ...zaiFailureRows] });
    }),
  };
  // Any vendor request during the boots or the profile read is a defect.
  setProviderFetchFactory({
    resolveFetch: async () => testFetch((input) => {
      vendorCalls.push(String(input));
      return Response.json({ data: [] });
    }),
  });
  const providerProfileService = createProviderProfileService(stores.providers, stores.proxies);
  const app = await createApp({ runtime: makeRuntimeApi({ provider: new ProviderAdapter(stores, providerProfileService) }) });
  let service = await ModelOracleService.create(options);
  try {
    // The earlier session: one manual load persisted the mirror.
    service.start();
    const snapshot = (await service.refresh()).snapshot;
    expect(catalogCalls).toEqual([MODEL_CATALOG_URL]);
    service.dispose();
    // Rewind the rows to the failed acceptance's on-disk state; only the
    // mirror stays saved.
    await stores.providers.saveCachedModels(profile.id, rawRows);

    // Restart with auto-refresh off: repair happens at boot, offline.
    service = await ModelOracleService.create(options);
    service.start();
    expect(catalogCalls).toEqual([MODEL_CATALOG_URL]);
    expect(vendorCalls).toEqual([]);
    expect(service.getStatus()).toEqual({ loading: false, error: null, snapshot });

    // The first authoritative profile read is already enriched...
    const view = await app.request(`/api/providers/${profile.id}`);
    const record = await view.json() as { cachedModels?: CachedProviderModelsRecord };
    const cached = record.cachedModels?.models;
    if (!cached) throw new Error("Expected cached models on the profile record");
    expect([...cached].sort((left, right) => left.id.localeCompare(right.id))).toEqual([
      { id: "glm-5.3", label: "GLM-5.3", capabilities: glm53Facts },
      { id: "glm-5.3-flash", label: "GLM-5.3 Flash", contextLength: 1048576, capabilities: flashFacts },
    ]);
    // ...the selection, the per-model settings and the preferences are
    // untouched, and still no catalog or vendor request was made.
    expect((await stores.providers.getById(profile.id))?.defaultModel).toBe("glm-5.3-flash");
    const settings = await stores.providers.getModelSettings(profile.id, "glm-5.3-flash");
    if (!settings) throw new Error("Expected the saved model overlay to survive");
    expect(settings.settings).toEqual(overlay);
    expect((await stores.uiSettings.get()).modelCatalogAutoRefresh).toBe(false);
    expect(catalogCalls).toEqual([MODEL_CATALOG_URL]);
    expect(vendorCalls).toEqual([]);

    // A second boot over the repaired rows is idempotent.
    const repaired = await stores.providers.getCachedModels(profile.id);
    service.dispose();
    service = await ModelOracleService.create(options);
    service.start();
    expect(await stores.providers.getCachedModels(profile.id)).toEqual(repaired);
    expect(catalogCalls).toEqual([MODEL_CATALOG_URL]);
    expect(vendorCalls).toEqual([]);
  } finally {
    service.dispose();
    resetProviderFetchFactory();
    stores.db.$client.close();
  }
});
