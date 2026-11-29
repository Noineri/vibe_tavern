import type { ModelCapabilities } from "@vibe-tavern/domain";
import type { StoreContainer } from "@vibe-tavern/db";
import { listProviderModels } from "./provider-gateway.js";
import { resolveProviderFetchForProfile } from "./provider-fetch-factory.js";
import { enrichModelRecords } from "./model-enrichment-service.js";

export interface CachedModel {
	modelSlug: string;
	modelName: string;
	contextLength: number | null;
	capabilities?: ModelCapabilities;
}

/**
 * Resolves cached provider models, refreshing from the remote API if:
 * - cache is empty, or
 * - the active model lacks capability data.
 *
 * MCE-2e: the refresh projection routes through the ONE shared enrichment
 * merge (static map + vendor response + cached catalog facts), so the saved
 * cache and the returned rows keep effort/provenance facts instead of the
 * old three-Boolean projection; the cached early return stays a pure cache
 * read.
 */
export async function resolveCachedModels(
	stores: StoreContainer,
	profile: {
		id: string;
		endpoint: string;
		apiKey: string | null;
		providerPreset: string;
		defaultModel: string | null;
		proxyMode: import("@vibe-tavern/domain").ProviderProxyMode;
		proxyId: string | null;
	},
): Promise<CachedModel[]> {
	let cached = await stores.providers.getCachedModels(profile.id);

	if (cached.length > 0 && profile.defaultModel) {
		const activeModel = cached.find((m) => m.modelSlug === profile.defaultModel);
		if (activeModel?.capabilities) return cached;
	}

	try {
		const providerType = profile.providerPreset;
		const fetch = await resolveProviderFetchForProfile(profile);
		// `novelai_oa` rides the openaiCompat type, whose model list stays keyless
		// for every other preset — NovelAI's must not be fetched without a key
		// (NOVELAI_PROVIDER_PLAN NAI-2b).
		const models = await listProviderModels({
			baseUrl: profile.endpoint,
			apiKey: profile.apiKey ?? "",
			providerType,
			requiresAuthForModels: providerType === "anthropic" || providerType === "google" || providerType === "novelai_oa" || providerType === "novelai",
			...(fetch ? { fetch } : {}),
		});
		const normalized = enrichModelRecords(models, profile.providerPreset).map((record) => ({
			modelSlug: record.id,
			modelName: record.label,
			contextLength: record.contextLength ?? null,
			capabilities: record.capabilities,
		}));
		await stores.providers.saveCachedModels(profile.id, normalized);
		cached = await stores.providers.getCachedModels(profile.id);
	} catch {
		// Refresh failed — use whatever cache we have
	}

	return cached;
}
