/**
 * MCE-2e pins — the ONE shared enrichment service across discovery paths
 * (MODEL_CAPABILITY_ORACLE_REPORT, unit 8: "one enrichment service across
 * discovery paths").
 *
 * Boundary under test: `model-enrichment-service.ts` merges per field in the
 * order documented static map > vendor response > cached catalog facts, and
 * the three verified discovery/save projections (provider-orchestrator
 * .refreshProfileModels, provider-adapter.fetchProviderModels,
 * model-cache-service.resolveCachedModels) route their model lists through
 * it — preserving enriched return and cache values instead of re-deriving
 * the three-Boolean projection at each site.
 *
 * Catalog facts enter ONLY through the runtime seam's read-only lookup: no
 * discovery call starts a hidden catalog fetch, local adapters are excluded,
 * and a catalog refresh re-enriches already cached records merge-only (no
 * second vendor-list sweep, no id/label rewrites, no vendor-value erasure).
 *
 * Doubles: the catalog runtime is a stub over the real parser rules on the
 * committed public-shape fixture; the vendor HTTP boundary is the injected
 * transport through the existing provider-fetch factory (T2 — the protocol
 * adapter and vendor registry run real); stores and the profile service are
 * strictTestDouble fixtures (T1 DI seams). No mock.module, no DB, no sleeps.
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import type { ModelCapabilities } from "@vibe-tavern/domain";
import type { CachedModel, CachedModelData, StoreContainer } from "@vibe-tavern/db";
import type { CachedProviderModelsRecord } from "@vibe-tavern/api-contracts";

import {
	bindModelOracleRuntime,
	replaceModelOracleRuntime,
	resetModelOracleRuntime,
	type ModelOracleRuntime,
} from "../src/domain/providers/model-oracle-runtime.js";
import {
	enrichModelFacts,
	enrichModelRecords,
	type EnrichableModelRecord,
} from "../src/domain/providers/model-enrichment-service.js";
import {
	findModelCatalogEntry,
	parseModelCatalog,
	type ModelCatalogEntry,
} from "../src/domain/providers/model-catalog-parser.js";
import { ProviderOrchestrator } from "../src/domain/providers/provider-orchestrator.js";
import { ProviderAdapter } from "../src/api/adapters/provider-adapter.js";
import { resolveCachedModels } from "../src/domain/providers/model-cache-service.js";
import type { ProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import {
	resetProviderFetchFactory,
	setProviderFetchFactory,
	type ProviderFetch,
} from "../src/domain/providers/provider-fetch-factory.js";
import { strictTestDouble } from "./strict-test-double.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";

import fixture from "./fixtures/model-catalog.json";

// ─── Fixtures & helpers ────────────────────────────────────────────────────

const FIXED_ISO = "2026-11-29T12:00:00.000Z";

const FIXTURE_ROWS = parseModelCatalog(fixture);

/** Catalog runtime stub over the REAL parser matching rules. */
function catalogRuntime(rows: readonly ModelCatalogEntry[]): { runtime: ModelOracleRuntime; lookups: () => number } {
	let count = 0;
	const runtime: ModelOracleRuntime = {
		findCatalogEntry: (modelId, owner) => {
			count += 1;
			return findModelCatalogEntry(rows, modelId, owner);
		},
	};
	return { runtime, lookups: () => count };
}

/** Vendor transport double answering one OpenAI-compatible /models payload. */
function modelsFetch(payload: unknown): { fetch: ProviderFetch; calls: () => string[] } {
	const urls: string[] = [];
	const transport = Object.assign(
		async (input: Parameters<ProviderFetch>[0]) => {
			const url = input instanceof Request ? input.url : String(input);
			urls.push(url);
			return Response.json(payload);
		},
		{ preconnect() {} },
	) as ProviderFetch;
	return { fetch: transport, calls: () => urls };
}

/** Vendor transport double failing the sweep with an HTTP error. */
function failingFetch(): ProviderFetch {
	return Object.assign(
		async () => new Response("boom", { status: 500 }),
		{ preconnect() {} },
	) as ProviderFetch;
}

/** Provider-store double: a save-replace cache the reads mirror. */
function makeProvidersCache(seed: CachedModelData[] = []) {
	const saved: CachedModelData[] = [...seed];
	let saves = 0;
	const store = {
		getCachedModels: async (): Promise<CachedModel[]> => saved.map((model) => ({
			id: "cmod_1",
			providerProfileId: "p1",
			modelSlug: model.modelSlug,
			modelName: model.modelName,
			contextLength: model.contextLength ?? null,
			capabilities: model.capabilities ?? {},
			fetchedAt: FIXED_ISO,
		})),
		saveCachedModels: async (_providerId: string, models: CachedModelData[]): Promise<void> => {
			saves += 1;
			saved.length = 0;
			saved.push(...models);
		},
	};
	return { store, savedRows: () => [...saved], saves: () => saves };
}

afterEach(() => {
	resetModelOracleRuntime();
	resetProviderFetchFactory();
});

afterAll(() => {
	resetModelOracleRuntime();
	resetProviderFetchFactory();
});

// ─── The one merge: static map, vendor response, cached catalog ────────────

describe("model-enrichment-service merge", () => {
	test("static map facts fill a capability-sparse vendor record while the oracle is unbound", () => {
		const records = enrichModelRecords([{ id: "deepseek-v4-flash" }], "deepseek");
		expect(records).toEqual([{
			id: "deepseek-v4-flash",
			label: "deepseek-v4-flash",
			capabilities: {
				reasoning: true,
				tools: true,
				vision: true,
				reasoningEffort: {
					supportedEfforts: ["low", "high", "max"],
					defaultEnabled: true,
					sources: { supportedEfforts: "static", defaultEnabled: "static" },
				},
				sources: { reasoning: "static", tools: "static", vision: "static" },
			},
		}]);
	});

	test("vendor false and a known context length survive a disagreeing catalog row", () => {
		const { runtime } = catalogRuntime(FIXTURE_ROWS);
		bindModelOracleRuntime(runtime);
		const records = enrichModelRecords([{
			id: "deepseek/deepseek-v4.1-flash-1017",
			contextLength: 65536,
			capabilities: { vision: false, reasoning: true },
		}], "openrouter");
		expect(records).toEqual([{
			id: "deepseek/deepseek-v4.1-flash-1017",
			label: "deepseek/deepseek-v4.1-flash-1017",
			contextLength: 65536,
			capabilities: {
				vision: false,
				reasoning: true,
				tools: true,
				reasoningEffort: {
					supportedEfforts: ["max", "high", "low", "none"],
					defaultEffort: "high",
					defaultEnabled: true,
					mandatory: false,
					sources: { supportedEfforts: "catalog", defaultEffort: "catalog", defaultEnabled: "catalog", mandatory: "catalog" },
				},
				sources: { vision: "vendor", reasoning: "vendor", tools: "catalog", contextLength: "vendor" },
			},
		}]);
	});

	test("a verified owner scopes unqualified ids to the catalog row", () => {
		const { runtime, lookups } = catalogRuntime(FIXTURE_ROWS);
		bindModelOracleRuntime(runtime);
		const records = enrichModelRecords([{ id: "deepseek-v4.1-flash-1017", label: "DeepSeek V4.1 Flash" }], "deepseek");
		expect(lookups()).toBe(1);
		expect(records).toEqual([{
			id: "deepseek-v4.1-flash-1017",
			label: "DeepSeek V4.1 Flash",
			contextLength: 1048576,
			capabilities: {
				vision: true,
				reasoning: true,
				tools: true,
				reasoningEffort: {
					supportedEfforts: ["max", "high", "low", "none"],
					defaultEffort: "high",
					defaultEnabled: true,
					mandatory: false,
					sources: { supportedEfforts: "catalog", defaultEffort: "catalog", defaultEnabled: "catalog", mandatory: "catalog" },
				},
				sources: { vision: "catalog", reasoning: "catalog", tools: "catalog", contextLength: "catalog" },
			},
		}]);
	});

	test("presets without a verified owner never scope unqualified ids into the catalog", () => {
		const { runtime, lookups } = catalogRuntime(FIXTURE_ROWS);
		bindModelOracleRuntime(runtime);
		const records = enrichModelRecords([{ id: "gemini-4-neon" }], "togetherai");
		expect(lookups()).toBe(1);
		expect(records).toEqual([{ id: "gemini-4-neon", label: "gemini-4-neon" }]);
	});

	test("local adapters are excluded from catalog enrichment", () => {
		const { runtime, lookups } = catalogRuntime(FIXTURE_ROWS);
		bindModelOracleRuntime(runtime);
		for (const preset of ["ollama", "llamacpp", "koboldcpp", "unsloth", "vllm", "ooba", "tabby", "aphrodite", "lmstudio"]) {
			const records = enrichModelRecords([{
				id: "deepseek/deepseek-v4.1-flash-1017",
				capabilities: { vision: false },
			}], preset);
			expect(records).toEqual([{
				id: "deepseek/deepseek-v4.1-flash-1017",
				label: "deepseek/deepseek-v4.1-flash-1017",
				capabilities: { vision: false, sources: { vision: "vendor" } },
			}]);
		}
		expect(lookups()).toBe(0);
	});

	test("a generic openai_compat profile still matches full catalog ids", () => {
		const { runtime, lookups } = catalogRuntime(FIXTURE_ROWS);
		bindModelOracleRuntime(runtime);
		const records = enrichModelRecords([{ id: "google/gemini-4-neon" }], "openai_compat");
		expect(lookups()).toBe(1);
		expect(records[0]?.capabilities?.reasoningEffort?.mandatory).toBe(true);
	});

	test("enrichModelFacts is the per-record merge the projections share", () => {
		const facts = enrichModelFacts({
			providerPreset: "zai",
			modelId: "glm-4.6v",
			vendor: { capabilities: { reasoning: false } },
		});
		expect(facts).toEqual({
			capabilities: {
				reasoning: false,
				vision: true,
				sources: { reasoning: "vendor", vision: "static" },
			},
		});
	});

	test("a refreshed catalog re-enriches cached records merge-only, without a vendor sweep", () => {
		const first = parseModelCatalog({ data: [{ id: "owner/model", context_length: 2000, supported_parameters: ["reasoning", "tools"], reasoning: { supported_efforts: ["low", "high"] } }] });
		const second = parseModelCatalog({ data: [{ id: "owner/model", context_length: 9000, supported_parameters: ["reasoning", "tools"], reasoning: { supported_efforts: ["low", "medium", "high"], default_effort: "medium" } }] });

		// A cached record exactly as the first enrichment produced it: vendor
		// context length and vision, catalog tools and effort ladder.
		const cached: EnrichableModelRecord[] = [{
			id: "owner/model",
			label: "Owner Model",
			contextLength: 1000,
			capabilities: {
				vision: true,
				reasoning: true,
				tools: true,
				reasoningEffort: { supportedEfforts: ["low", "high"], sources: { supportedEfforts: "catalog" } },
				sources: { vision: "vendor", reasoning: "vendor", tools: "catalog", contextLength: "vendor" },
			},
		}];

		// Any transport resolution during re-enrichment is a defect: the merge
		// is pure and the vendor sweep must not run again.
		setProviderFetchFactory({ resolveFetch: () => { throw new Error("re-enrichment must not resolve a transport"); } });
		replaceModelOracleRuntime(catalogRuntime(second).runtime);

		const refreshed = enrichModelRecords(cached, "openrouter");
		expect(refreshed).toEqual([{
			id: "owner/model",
			label: "Owner Model",
			contextLength: 1000,
			capabilities: {
				vision: true,
				reasoning: true,
				tools: true,
				reasoningEffort: {
					supportedEfforts: ["low", "medium", "high"],
					defaultEffort: "medium",
					sources: { supportedEfforts: "catalog", defaultEffort: "catalog" },
				},
				sources: { vision: "vendor", reasoning: "vendor", tools: "catalog", contextLength: "vendor" },
			},
		}]);
	});
});

// ─── Cross-profile catalog identities (MCE-6b) ─────────────────────────────

describe("cross-profile catalog identities", () => {
	// Rows modeled on the owner acceptance failure (2026-11-30) and the
	// keyless catalog GET of the same day: `z-ai/glm-5.3-flash` declares
	// images, tools, reasoning and a context length of 1 048 576 with a
	// mandatory reasoning object; `z-ai/glm-5.3` is text-input-only. No
	// `glm-5.4` row exists under any owner in that snapshot.
	const ZAI_FAILURE_ROWS = parseModelCatalog({ data: [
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
	] });

	test("the verified zai-coding owner scopes GLM slugs through the shared owner rule", () => {
		const { runtime, lookups } = catalogRuntime(ZAI_FAILURE_ROWS);
		bindModelOracleRuntime(runtime);
		// Any transport resolution during pure enrichment is a defect: the
		// merge reads the runtime seam only and never starts discovery.
		setProviderFetchFactory({ resolveFetch: () => { throw new Error("identity matching must not resolve a transport"); } });

		const records = enrichModelRecords([
			{ id: "glm-5.3-flash", label: "GLM-5.3 Flash" },
			{ id: "glm-5.3" },
		], "zai-coding");

		expect(records).toEqual([
			{
				id: "glm-5.3-flash",
				label: "GLM-5.3 Flash",
				contextLength: 1048576,
				capabilities: {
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
				},
			},
			{
				id: "glm-5.3",
				label: "glm-5.3",
				capabilities: {
					tools: true,
					// The reported text-only modality is a known Boolean, not
					// unknown: the parser writes an explicit vision=false.
					vision: false,
					sources: { tools: "catalog", vision: "catalog" },
				},
			},
		]);
		expect(lookups()).toBe(2);
	});

	test("a vendor-documented GLM absent from the catalog stays unknown", () => {
		const { runtime, lookups } = catalogRuntime(ZAI_FAILURE_ROWS);
		bindModelOracleRuntime(runtime);
		setProviderFetchFactory({ resolveFetch: () => { throw new Error("identity matching must not resolve a transport"); } });

		// Z.AI documents GLM-5.4 (devpack overview), but the catalog has no
		// row for it — and a miss never searches another owner or infers
		// facts from the display name.
		const records = enrichModelRecords([{ id: "glm-5.4" }], "zai-coding");
		expect(records).toEqual([{ id: "glm-5.4", label: "glm-5.4" }]);
		expect(lookups()).toBe(1);
	});

	test("a preset without a verified owner never scopes the same slug into another owner", () => {
		const { runtime, lookups } = catalogRuntime(ZAI_FAILURE_ROWS);
		bindModelOracleRuntime(runtime);

		const records = enrichModelRecords([{ id: "glm-5.3-flash" }], "togetherai");
		expect(records).toEqual([{ id: "glm-5.3-flash", label: "glm-5.3-flash" }]);
		expect(lookups()).toBe(1);
	});

	test("a doc-cited vendor alias re-enters the same owner-scoped rule", () => {
		const { runtime, lookups } = catalogRuntime(FIXTURE_ROWS);
		bindModelOracleRuntime(runtime);
		setProviderFetchFactory({ resolveFetch: () => { throw new Error("identity matching must not resolve a transport"); } });

		// DeepSeek's pricing docs: "deepseek-flash" — points to the version
		// snapshot "DeepSeek-V4.1-Flash-1017", the fixture's first row. The
		// vendor's own slug stays the wire/storage id; the aliased row fills
		// only the fields the static map does not already document (static
		// facts still outrank the catalog per field).
		const records = enrichModelRecords([{ id: "deepseek-flash", label: "DeepSeek Flash" }], "deepseek");
		expect(records).toEqual([{
			id: "deepseek-flash",
			label: "DeepSeek Flash",
			contextLength: 1048576,
			capabilities: {
				vision: true,
				reasoning: true,
				tools: true,
				reasoningEffort: {
					supportedEfforts: ["low", "high", "max"],
					defaultEffort: "high",
					defaultEnabled: true,
					mandatory: false,
					sources: { supportedEfforts: "static", defaultEnabled: "static", defaultEffort: "catalog", mandatory: "catalog" },
				},
				sources: { vision: "static", reasoning: "static", tools: "static", contextLength: "catalog" },
			},
		}]);
		expect(lookups()).toBe(2);
	});
});

// ─── Discovery boundary: model-cache-service.resolveCachedModels ───────────

describe("model-cache-service discovery boundary", () => {
	test("the send-path refresh projects through the merge and preserves enriched values", async () => {
		const { runtime } = catalogRuntime(FIXTURE_ROWS);
		bindModelOracleRuntime(runtime);
		const { fetch: vendorFetch, calls: vendorCalls } = modelsFetch({
			data: [{
				id: "deepseek/deepseek-v4.1-flash-1017",
				name: "DeepSeek V4.1 Flash",
				context_length: 65536,
				architecture: { modality: "text" },
				supported_parameters: ["reasoning"],
			}],
		});
		setProviderFetchFactory({ resolveFetch: async () => vendorFetch });
		const cache = makeProvidersCache();
		const stores = strictTestDouble<StoreContainer>({ providers: cache.store }, "model cache stores (enrichment)");
		const profile = makeProviderProfileRow({
			id: "p1",
			endpoint: "https://openrouter.ai/api/v1",
			providerPreset: "openrouter",
			apiKey: "sk-test",
			defaultModel: null,
		});

		const result = await resolveCachedModels(stores, profile);

		// Exactly one vendor sweep through the one transport — no hidden catalog fetch.
		expect(vendorCalls()).toEqual(["https://openrouter.ai/api/v1/models"]);
		expect(cache.saves()).toBe(1);
		const enriched: ModelCapabilities = {
			vision: false,
			reasoning: true,
			tools: false,
			reasoningEffort: {
				supportedEfforts: ["max", "high", "low", "none"],
				defaultEffort: "high",
				defaultEnabled: true,
				mandatory: false,
				sources: { supportedEfforts: "catalog", defaultEffort: "catalog", defaultEnabled: "catalog", mandatory: "catalog" },
			},
			sources: { vision: "vendor", reasoning: "vendor", tools: "vendor", contextLength: "vendor" },
		};
		expect(cache.savedRows()).toEqual([{
			modelSlug: "deepseek/deepseek-v4.1-flash-1017",
			modelName: "DeepSeek V4.1 Flash",
			contextLength: 65536,
			capabilities: enriched,
		}]);
		expect(result).toMatchObject([{
			modelSlug: "deepseek/deepseek-v4.1-flash-1017",
			modelName: "DeepSeek V4.1 Flash",
			contextLength: 65536,
			capabilities: enriched,
		}]);
	});

	test("cached enriched rows for the active model return without a vendor sweep or catalog lookup", async () => {
		const { runtime, lookups } = catalogRuntime(FIXTURE_ROWS);
		bindModelOracleRuntime(runtime);
		const { fetch: vendorFetch, calls: vendorCalls } = modelsFetch({ data: [] });
		setProviderFetchFactory({ resolveFetch: async () => vendorFetch });
		const cache = makeProvidersCache([{
			modelSlug: "deepseek/deepseek-v4.1-flash-1017",
			modelName: "DeepSeek V4.1 Flash",
			contextLength: 65536,
			capabilities: { vision: false, reasoningEffort: { supportedEfforts: ["low"] } },
		}]);
		const stores = strictTestDouble<StoreContainer>({ providers: cache.store }, "model cache stores (early return)");
		const profile = makeProviderProfileRow({
			id: "p1",
			endpoint: "https://openrouter.ai/api/v1",
			providerPreset: "openrouter",
			apiKey: "sk-test",
			defaultModel: "deepseek/deepseek-v4.1-flash-1017",
		});

		const result = await resolveCachedModels(stores, profile);

		expect(vendorCalls()).toHaveLength(0);
		expect(cache.saves()).toBe(0);
		expect(lookups()).toBe(0);
		expect(result).toMatchObject([{
			modelSlug: "deepseek/deepseek-v4.1-flash-1017",
			modelName: "DeepSeek V4.1 Flash",
			contextLength: 65536,
			capabilities: { vision: false, reasoningEffort: { supportedEfforts: ["low"] } },
		}]);
	});
});

// ─── Discovery boundary: provider-adapter.fetchProviderModels ──────────────

describe("provider-adapter discovery boundary", () => {
	function makeAdapterFixture(cachedModelsRecorder: { saved: CachedProviderModelsRecord["models"] }, profilePreset: string, endpoint: string) {
		const providerProfileService = strictTestDouble<ProviderProfileService>({
			setCachedProviderModels: async (_providerProfileId, models) => {
				cachedModelsRecorder.saved = models;
				return { models, cachedAt: FIXED_ISO };
			},
		}, "provider profile service (adapter enrichment)");
		// SO-35 moved the profile source of fetchProviderModels to the stored
		// record (the service's getProviderProfile keeps SO-14's blanket plan
		// guard for callers that must not execute a plan profile), so the row
		// arrives through the store member; the SAME enrichment boundary under
		// test is unchanged.
		const stores = strictTestDouble<StoreContainer>(
			{
				proxies: { getDefaultProxyId: async () => null },
				providers: {
					getById: async () => makeProviderProfileRow({
						id: "p1",
						endpoint,
						providerPreset: profilePreset,
						apiKey: "sk-test",
					}),
				},
			},
			"provider adapter stores (adapter enrichment)",
		);
		return { adapter: new ProviderAdapter(stores, providerProfileService) };
	}

	test("fetchProviderModels returns the enriched projection the cache saves, with vendor display fields intact", async () => {
		const { runtime } = catalogRuntime(FIXTURE_ROWS);
		bindModelOracleRuntime(runtime);
		const { fetch: vendorFetch } = modelsFetch({
			data: [{
				id: "deepseek-v4.1-flash-1017",
				name: "DeepSeek V4.1 Flash",
				description: "Vendor display description",
				pricing: { input: "0.01", output: "0.03" },
				premium_model: true,
				capabilities: { web_search: true },
			}],
		});
		setProviderFetchFactory({ resolveFetch: async () => vendorFetch });
		const recorder = { saved: [] as CachedProviderModelsRecord["models"] };
		const { adapter } = makeAdapterFixture(recorder, "deepseek", "https://api.deepseek.com");

		const response = await adapter.fetchProviderModels("p1");

		const facts: ModelCapabilities = {
			vision: true,
			reasoning: true,
			tools: true,
			reasoningEffort: {
				supportedEfforts: ["max", "high", "low", "none"],
				defaultEffort: "high",
				defaultEnabled: true,
				mandatory: false,
				sources: { supportedEfforts: "catalog", defaultEffort: "catalog", defaultEnabled: "catalog", mandatory: "catalog" },
			},
			sources: { vision: "catalog", reasoning: "catalog", tools: "catalog", contextLength: "catalog" },
		};
		// One shared projection: the wire options carry the same enriched facts
		// the cache persists, PLUS the display-only vendor fields (pricing,
		// description, webSearch/premium extension flags) that never enter the
		// narrow cache rows.
		expect(response.models).toEqual([{
			id: "deepseek-v4.1-flash-1017",
			label: "DeepSeek V4.1 Flash",
			contextLength: 1048576,
			capabilities: { ...facts, webSearch: true, premium: true },
			pricing: { input: 0.01, output: 0.03 },
			description: "Vendor display description",
		}]);
		expect(recorder.saved).toEqual([{
			id: "deepseek-v4.1-flash-1017",
			label: "DeepSeek V4.1 Flash",
			contextLength: 1048576,
			capabilities: facts,
		}]);
	});

	test("a local preset's fetch is not catalog-enriched", async () => {
		const { runtime, lookups } = catalogRuntime(FIXTURE_ROWS);
		bindModelOracleRuntime(runtime);
		const { fetch: vendorFetch } = modelsFetch({ data: [{ id: "deepseek/deepseek-v4.1-flash-1017", name: "Local DeepSeek" }] });
		setProviderFetchFactory({ resolveFetch: async () => vendorFetch });
		const recorder = { saved: [] as CachedProviderModelsRecord["models"] };
		const { adapter } = makeAdapterFixture(recorder, "lmstudio", "http://localhost:1234/v1");

		const response = await adapter.fetchProviderModels("p1");

		expect(lookups()).toBe(0);
		expect(response.models).toEqual([{ id: "deepseek/deepseek-v4.1-flash-1017", label: "Local DeepSeek" }]);
		expect(recorder.saved).toEqual([{ id: "deepseek/deepseek-v4.1-flash-1017", label: "Local DeepSeek" }]);
	});
});

// ─── Discovery boundary: provider-orchestrator.refreshProfileModels ────────

describe("provider-orchestrator discovery boundary", () => {
	test("refreshProfileModels enriches saved and returned models through the merge", async () => {
		const { runtime } = catalogRuntime(FIXTURE_ROWS);
		bindModelOracleRuntime(runtime);
		const { fetch: vendorFetch } = modelsFetch({
			data: [{ id: "google/gemini-4-neon", name: "Gemini 4 Neon", architecture: { modality: "text+image->text" } }],
		});
		setProviderFetchFactory({ resolveFetch: async () => vendorFetch });
		let saved: CachedProviderModelsRecord["models"] = [];
		const providerProfileService = strictTestDouble<ProviderProfileService>({
			setCachedProviderModels: async (_providerProfileId, models) => {
				saved = models;
				return { models, cachedAt: FIXED_ISO };
			},
			getCachedProviderModels: async () => null,
		}, "provider profile service (orchestrator enrichment)");
		const orchestrator = new ProviderOrchestrator(providerProfileService);
		const profile = makeProviderProfileRow({
			id: "p1",
			endpoint: "https://openrouter.ai/api/v1",
			providerPreset: "openrouter",
			apiKey: "sk-test",
		});

		const models = await orchestrator.refreshProfileModels(profile);

		const expected: CachedProviderModelsRecord["models"] = [{
			id: "google/gemini-4-neon",
			label: "Gemini 4 Neon",
			capabilities: {
				vision: true,
				reasoningEffort: {
					supportedEfforts: ["xhigh", "high", "medium", "low"],
					defaultEffort: "medium",
					mandatory: true,
					sources: { supportedEfforts: "catalog", defaultEffort: "catalog", mandatory: "catalog" },
				},
				sources: { vision: "vendor" },
			},
		}];
		expect(models).toEqual(expected);
		expect(saved).toEqual(expected);
	});

	test("a failed sweep returns previously enriched cached models unchanged", async () => {
		setProviderFetchFactory({ resolveFetch: async () => failingFetch() });
		const cached: CachedProviderModelsRecord = {
			models: [{
				id: "google/gemini-4-neon",
				label: "Gemini 4 Neon",
				capabilities: {
					vision: true,
					reasoningEffort: { supportedEfforts: ["xhigh"], sources: { supportedEfforts: "catalog" } },
				},
			}],
			cachedAt: FIXED_ISO,
		};
		let saves = 0;
		const providerProfileService = strictTestDouble<ProviderProfileService>({
			setCachedProviderModels: async (_providerProfileId, models) => {
				saves += 1;
				return { models, cachedAt: FIXED_ISO };
			},
			getCachedProviderModels: async () => cached,
		}, "provider profile service (orchestrator fallback)");
		const orchestrator = new ProviderOrchestrator(providerProfileService);
		const profile = makeProviderProfileRow({
			id: "p1",
			endpoint: "https://openrouter.ai/api/v1",
			providerPreset: "openrouter",
			apiKey: "sk-test",
		});

		const models = await orchestrator.refreshProfileModels(profile);

		expect(models).toEqual(cached.models);
		expect(saves).toBe(0);
	});
});
