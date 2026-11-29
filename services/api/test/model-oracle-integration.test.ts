import { afterAll, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer } from "@vibe-tavern/db";
import { modelCatalogStatusSchema } from "@vibe-tavern/api-contracts";
import { EventBus } from "@vibe-tavern/domain";
import { ModelOracleAdapter } from "../src/api/adapters/model-oracle-adapter.js";
import { createModelOracleFeature } from "../src/api/routes/model-oracle.js";
import { MODEL_CATALOG_URL } from "../src/domain/providers/model-catalog-mirror.js";
import { getModelOracleRuntime, replaceModelOracleRuntime } from "../src/domain/providers/model-oracle-runtime.js";
import { ModelOracleService } from "../src/domain/providers/model-oracle-service.js";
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
