import type { OpenRouterEndpointsLookup, OpenRouterEndpointsStatusDto } from "@vibe-tavern/api-contracts";
import { OpenRouterEndpointsMirror, type OpenRouterEndpointsStatus } from "../../domain/providers/openrouter-endpoints-mirror.js";
import { deriveOpenRouterCachePolicy } from "../../domain/providers/openrouter-cache-policy.js";
import { refreshOpenRouterEndpoints } from "../../domain/providers/openrouter-endpoints-lookup.js";
import { resolveOpenRouterProfilePin } from "../../domain/providers/openrouter-routing.js";
import type { ProviderRuntimeApi } from "../contract/runtime-api.js";
import type { ClientProviderProfileRecord } from "../../runtime/session/session-runtime-dto.js";
import { notFound } from "../../shared/errors.js";
import type { StoreContainer } from "@vibe-tavern/db";
import { COAUTHOR_TRANSPORT, PROXY_MODE, PROVIDER_AUTH_KIND, resolveProviderAuthorization, type CoauthorTransport, type ModelFavoriteScope, type ModelSettingsOverlay, type ProviderProxyMode } from "@vibe-tavern/domain";
import type { UpsertCoauthorConnectionSettingsValue } from "@vibe-tavern/api-contracts";
import { generateText } from "ai";
import { resolveModel } from "../../infrastructure/ai/provider-executor-utils.js";
import { getActiveOpenAiPlanInvocation } from "../../infrastructure/ai/provider-execution-types.js";
import { describeOpenAiPlanCatalogFailure, getActiveOpenAiPlanCatalog, listSavedProfilePlanModels, requireReadyPlanBinding } from "../../domain/providers/siwc/openai-plan-models.js";
import type { ProviderProfileService } from "../../domain/providers/provider-profile-service.js";
import {
	probeProviderConnection,
	testProviderChat,
	listProviderModels,
	normalizeOpenAiCompatibleBaseUrl,
	type ProviderModelOption,
} from "../../domain/providers/provider-gateway.js";
import { resolveProviderFetchForProfile } from "../../domain/providers/provider-fetch-factory.js";
import { enrichModelRecords, type EnrichedModelRecord } from "../../domain/providers/model-enrichment-service.js";
import { validateProviderProxyPolicy } from "../../domain/providers/proxy-service.js";

/**
 * Re-attach the display-only vendor fields onto the enriched projection
 * (MODEL_CAPABILITY_ORACLE_REPORT MCE-6c). The shared enrichment merge
 * persists capability/context facts only — the vendor's pricing, description
 * and webSearch/premium extension flags never enter the narrow cache rows —
 * but the picker's wire contract still carries them (ProviderModal renders
 * the webSearch/premium badges off this response), so replacing the vendor
 * options with the narrow cache shape would be a wire regression. The id is
 * the enrichment's identity: display fields re-attach per vendor option,
 * flags ride beside the merged shared facts, and a vendor option missing
 * from the merge's input simply contributes nothing.
 */
function withDisplayOnlyVendorFacts(
	normalized: readonly EnrichedModelRecord[],
	vendorOptions: readonly ProviderModelOption[],
): ProviderModelOption[] {
	const vendorById = new Map(vendorOptions.map((option) => [option.id, option]));
	return normalized.map((record) => {
		const vendor = vendorById.get(record.id);
		const webSearch = vendor?.capabilities?.webSearch;
		const premium = vendor?.capabilities?.premium;
		const hasExtensionFlags = webSearch !== undefined || premium !== undefined;
		const capabilities = record.capabilities ?? (hasExtensionFlags ? {} : undefined);
		return {
			...record,
			...(vendor?.pricing !== undefined ? { pricing: vendor.pricing } : {}),
			...(vendor?.description !== undefined ? { description: vendor.description } : {}),
			...(capabilities !== undefined ? {
				capabilities: {
					...capabilities,
					...(webSearch !== undefined ? { webSearch } : {}),
					...(premium !== undefined ? { premium } : {}),
				},
			} : {}),
		};
	});
}

/**
 * Attach the server-derived cache policy facts to every endpoint (ORR-53).
 *
 * The single derivation lives in `openrouter-cache-policy.ts` (ORR-51); the
 * lookup projects its result per route so the picker form only renders the
 * facts and never re-derives policy from raw route fields. Pure and
 * deterministic — a cached snapshot re-projects to the identical DTO.
 */
function attachOpenRouterCachePolicies(modelId: string, status: OpenRouterEndpointsStatus): OpenRouterEndpointsStatusDto {
  if (!status.snapshot) return { loading: status.loading, snapshot: null, error: status.error };
  return {
    loading: status.loading,
    error: status.error,
    snapshot: {
      lastSuccessAt: status.snapshot.lastSuccessAt,
      catalog: {
        modelId: status.snapshot.catalog.modelId,
        endpoints: status.snapshot.catalog.endpoints.map((endpoint) => {
          const { replayReadBenefit: _replayReadBenefit, ...policy } = deriveOpenRouterCachePolicy({ model: modelId, endpoint, transport: COAUTHOR_TRANSPORT.chatCompletions });
          const { pricingOverrides: _reservationOverrides, pricing: { internal_reasoning: _reservationReasoning, ...pricing }, ...publicEndpoint } = endpoint;
          return {
            ...publicEndpoint,
            pricing,
            cachePolicy: policy.kind === "explicit" ? { ...policy, ttls: [...policy.ttls] } : policy,
          };
        }),
      },
    },
  };
}

export class ProviderAdapter implements ProviderRuntimeApi {
	constructor(
		private readonly stores: StoreContainer,
		private readonly providerProfileService: ProviderProfileService,
		private readonly endpointsMirror?: OpenRouterEndpointsMirror,
		private readonly endpointsNow: () => number = Date.now,
	) {}

	private readonly endpointAttempts = new Map<string, number>();

	lookupOpenRouterEndpoints = async (body: OpenRouterEndpointsLookup): Promise<OpenRouterEndpointsStatusDto> => {
		if (!this.endpointsMirror) throw new Error("OpenRouter endpoint mirror is unavailable.");
		const mirror = this.endpointsMirror;
		const profile = body.context === "saved" ? await this.getRequiredStoredProfile(body.profileId) : null;
		let transport: typeof fetch | undefined;
		try {
			transport = profile ? await resolveProviderFetchForProfile(profile) : await this.resolveDraftFetch(body.context === "draft" ? body.proxyMode : undefined, body.context === "draft" ? body.proxyId : undefined);
		} catch {
			return { ...attachOpenRouterCachePolicies(body.modelId, await mirror.getStatus(body.modelId)), error: "proxy-unavailable" };
		}
		const now = this.endpointsNow();
		const previous = this.endpointAttempts.get(body.modelId);
		if (previous !== undefined && now - previous < 2_000) return attachOpenRouterCachePolicies(body.modelId, await mirror.getStatus(body.modelId));
		this.endpointAttempts.set(body.modelId, now);
		return attachOpenRouterCachePolicies(body.modelId, await refreshOpenRouterEndpoints(mirror, body.modelId, transport));
	};

	listProviderProfiles = () => this.providerProfileService.listProviderProfiles();
	reorderProviderProfiles = (updates: Array<{ id: string; sortOrder: number }>) => this.providerProfileService.reorderProviderProfiles(updates);

	fetchProviderProfile = async (providerProfileId: string): Promise<ClientProviderProfileRecord> => {
		const profile = await this.providerProfileService.getProviderProfileForClient(providerProfileId);
		if (!profile) {
			throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
		}
		return profile;
	};

	activateProviderProfile = (providerProfileId: string) =>
		this.providerProfileService.activateProviderProfile(providerProfileId);

	updateProviderProfile = (providerProfileId: string, body: Record<string, unknown>) =>
		this.providerProfileService.updateProviderProfile(providerProfileId, body);

	saveProviderDraft = (body: Record<string, unknown>) =>
		this.providerProfileService.saveProviderProfile(body);

	/** Resolve the proxy-aware fetch for a draft policy carried by an unsaved
	 *  Test Connection / Fetch Models / Test Chat call. */
	private resolveDraftFetch = async (
		proxyMode: ProviderProxyMode | undefined,
		proxyId: string | null | undefined,
	): ReturnType<typeof resolveProviderFetchForProfile> => {
		const policy = await validateProviderProxyPolicy(
			proxyMode ?? PROXY_MODE.inherit,
			proxyId,
			this.stores.proxies,
		);
		return resolveProviderFetchForProfile(policy);
	};

	testProviderDraft = async (body: { endpoint?: string; apiKey?: string; providerType?: string; proxyMode?: ProviderProxyMode; proxyId?: string | null; providerProfileId?: string } | null) => {
		const endpoint = (body?.endpoint ?? "").trim();
		let apiKey = (body?.apiKey ?? "").trim();
		if (!apiKey && body?.providerProfileId) {
			const profile = await this.getRequiredProviderProfile(body.providerProfileId);
			// A stored key may only be reused for the endpoint it was saved with.
			// This preserves write-only key UX for a proxy-only draft edit without
			// allowing a caller to send the secret to an arbitrary replacement URL.
			if (endpoint === profile.endpoint.trim()) apiKey = profile.apiKey?.trim() ?? "";
		}
		const fetch = await this.resolveDraftFetch(body?.proxyMode, body?.proxyId);
		return probeProviderConnection({ baseUrl: endpoint, apiKey, providerType: body?.providerType, ...(fetch ? { fetch } : {}) });
	};

	testProviderProfile = async (providerProfileId: string) => {
		const profile = await this.getRequiredStoredProfile(providerProfileId);
		const authorization = resolveProviderAuthorization(profile.authorization);
		if (authorization.authKind === PROVIDER_AUTH_KIND.chatgptPlan) {
			// SO-35: the plan route has no anonymous probe — a not-ready binding
			// is refused with the typed state before any request; a ready one is
			// probed through the authorized models listing (the plan twin of the
			// keyless /models probe), never an unauthenticated OpenAI call.
			const catalog = await requireReadyPlanBinding(authorization.planBinding, getActiveOpenAiPlanCatalog());
			const fetch = await resolveProviderFetchForProfile(profile);
			const outcome = await catalog.listModels(authorization.planBinding, fetch);
			if (!outcome.ok) return { success: false, error: describeOpenAiPlanCatalogFailure(outcome.reason) };
			return { success: true, modelCount: outcome.models.length };
		}
		const fetch = await resolveProviderFetchForProfile(profile);
		return probeProviderConnection({
			baseUrl: profile.endpoint,
			apiKey: profile.apiKey ?? "",
			providerType: profile.providerPreset,
			...(fetch ? { fetch } : {}),
		});
	};

	deleteProviderProfile = (providerProfileId: string) =>
		this.providerProfileService.deleteProviderProfile(providerProfileId);

	fetchProviderModels = async (providerProfileId: string) => {
		const profile = await this.getRequiredStoredProfile(providerProfileId);
		const authorization = resolveProviderAuthorization(profile.authorization);
		if (authorization.authKind === PROVIDER_AUTH_KIND.chatgptPlan) {
			// SO-35: a plan profile's Fetch Models is the authorized catalog
			// through the actual selected route — the readiness refusal (typed,
			// zero requests) or the `models[]` listing mapped into the SAME
			// enrichment merge and cache write; favorites and the selected
			// model are never touched, and no model is picked automatically.
			const fetch = await resolveProviderFetchForProfile(profile);
			const planModels = await listSavedProfilePlanModels(profile, getActiveOpenAiPlanCatalog(), fetch);
			const planNormalized = enrichModelRecords(planModels, profile.providerPreset);
			await this.providerProfileService.setCachedProviderModels(providerProfileId, planNormalized);
			return { models: withDisplayOnlyVendorFacts(planNormalized, planModels) };
		}
		const fetch = await resolveProviderFetchForProfile(profile);
		const models = await listProviderModels({
			baseUrl: profile.endpoint,
			apiKey: profile.apiKey ?? "",
			providerType: profile.providerPreset,
			requiresAuthForModels: profile.providerPreset === "anthropic" || profile.providerPreset === "google" || profile.providerPreset === "unsloth" || profile.providerPreset === "novelai_oa" || profile.providerPreset === "novelai",
			...(fetch ? { fetch } : {}),
		});

		// Persist to DB cache so send path has capability data.
		// MCE-2e: the ONE shared enrichment merge (static map + vendor
		// response + cached catalog facts). MCE-6c: the returned wire list is
		// the same enriched projection the cache persists — the picker's
		// refresh result must show the enriched facts the acceptance failure
		// (2026-11-30) could not — with the display-only vendor fields
		// (pricing, description, extension flags) re-attached, never the
		// narrow cache-row shape.
		const normalized = enrichModelRecords(models, profile.providerPreset);
		await this.providerProfileService.setCachedProviderModels(providerProfileId, normalized);

		return { models: withDisplayOnlyVendorFacts(normalized, models) };
	};

	listFavoriteProviderModels = (providerProfileId: string, scope: ModelFavoriteScope) =>
		this.providerProfileService.listFavoriteProviderModels(providerProfileId, scope);

	addFavoriteProviderModel = (
		providerProfileId: string,
		body: { modelId: string; label?: string | null; contextLength?: number | null; scope: ModelFavoriteScope },
	) => this.providerProfileService.addFavoriteProviderModel(providerProfileId, body);

	removeFavoriteProviderModel = (providerProfileId: string, body: { modelId: string; scope: ModelFavoriteScope }) =>
		this.providerProfileService.removeFavoriteProviderModel(providerProfileId, body);

	listProviderModelSettings = (providerProfileId: string) =>
		this.providerProfileService.listProviderModelSettings(providerProfileId);

	getProviderModelSettings = (providerProfileId: string, modelId: string) =>
		this.providerProfileService.getProviderModelSettings(providerProfileId, modelId);

	upsertProviderModelSettings = (
		providerProfileId: string,
		modelId: string,
		settings: ModelSettingsOverlay,
	) => this.providerProfileService.upsertProviderModelSettings(providerProfileId, modelId, settings);

	deleteProviderModelSettings = (providerProfileId: string, modelId: string) =>
		this.providerProfileService.deleteProviderModelSettings(providerProfileId, modelId);

	// ── Co-Author per-connection generation set (CG-1) ──
	// Fail-closed like the sibling overlay endpoints: an unknown provider id is a
	// 404 BEFORE any store access; a known connection with no saved set is `null`
	// (the domain resolver applies the Co-Author defaults), never an RP fallback.

	reorderCoauthorProviderProfiles = async (updates: Array<{ id: string; sortOrder: number }>) => {
		await Promise.all(updates.map((update) => this.getRequiredStoredProfile(update.id)));
		await this.stores.coauthorSettings.reorder(updates);
	};

	getCoauthorConnectionSettings = async (providerProfileId: string) => {
		await this.getRequiredStoredProfile(providerProfileId);
		return this.stores.coauthorSettings.getByProviderId(providerProfileId);
	};

	upsertCoauthorConnectionSettings = (
		providerProfileId: string,
		body: UpsertCoauthorConnectionSettingsValue,
	) => {
		// Validation happens in the route (zValidator); re-checking the profile here
		// keeps the adapter fail-closed regardless of the caller.
		return this.getRequiredStoredProfile(providerProfileId).then(() =>
			this.stores.coauthorSettings.upsert(providerProfileId, body),
		);
	};

	fetchModelsByEndpoint = async (
		baseUrl: string,
		apiKey?: string,
		providerType?: string,
		proxyMode?: ProviderProxyMode,
		proxyId?: string | null,
	) => {
		const normalized = normalizeOpenAiCompatibleBaseUrl(baseUrl);
		// `novelai_oa` rides the openaiCompat type, whose draft-edit model list
		// stays keyless for every other preset — NovelAI's must not be fetched
		// without a key. The preset id is not on this path (the client sends
		// `preset.type`), so the base URL is the only novelai signal available.
		const requiresAuth = providerType === "anthropic"
			|| providerType === "google"
			|| providerType === "unsloth"
			|| providerType === "novelai_oa"
			|| providerType === "novelai"
			|| /text\.novelai\.net/.test(normalized);
		const fetch = await this.resolveDraftFetch(proxyMode, proxyId);
		return listProviderModels({
			baseUrl: normalized,
			apiKey: apiKey ?? "",
			providerType,
			requiresAuthForModels: requiresAuth,
			...(fetch ? { fetch } : {}),
		});
	};

	testProviderChatByEndpoint = async (opts: {
		baseUrl: string;
		apiKey: string;
		model: string;
		providerType?: string;
		proxyMode?: ProviderProxyMode;
		proxyId?: string | null;
	}) => {
		const fetch = await this.resolveDraftFetch(opts.proxyMode, opts.proxyId);
		return testProviderChat({ ...opts, ...(fetch ? { fetch } : {}) });
	};

	testProviderChatByProfile = async (providerProfileId: string, model: string, transport?: CoauthorTransport) => {
		const profile = await this.getRequiredStoredProfile(providerProfileId);
		const fetch = await resolveProviderFetchForProfile(profile);
		const routing = await resolveOpenRouterProfilePin({
			profile,
			model,
			transport,
			mirror: this.endpointsMirror,
			fetch,
		});
		if (routing.kind === "unavailable") {
			return { success: false, error: routing.error };
		}
		const authorization = resolveProviderAuthorization(profile.authorization);
		if (authorization.authKind === PROVIDER_AUTH_KIND.chatgptPlan) {
			// SO-35: the provider test chat runs through the actual selected
			// route — gated by the typed readiness refusal (zero requests when
			// refused), then the SO-31 plan transport. The thread options carry
			// the process invocation explicitly so the test seam shows its
			// custody; resolveModel's SO-14 guard stays the fail-closed backstop.
			await requireReadyPlanBinding(authorization.planBinding, getActiveOpenAiPlanCatalog());
			try {
				const result = await generateText({
					model: resolveModel(profile, model, COAUTHOR_TRANSPORT.responses, fetch, undefined, { plan: getActiveOpenAiPlanInvocation() }),
					prompt: "Hi",
					maxOutputTokens: 64,
				});
				return { success: true, reply: result.text || "(empty response)" };
			} catch (error) {
				return { success: false, error: error instanceof Error ? error.message : String(error) };
			}
		}
		if (transport !== COAUTHOR_TRANSPORT.responses) {
			return testProviderChat({
				baseUrl: profile.endpoint,
				apiKey: profile.apiKey ?? "",
				model,
				providerType: profile.providerPreset,
				...(routing.kind === "pin" ? { openRouterPin: routing.wire } : {}),
				...(fetch ? { fetch } : {}),
			});
		}
		try {
			const result = await generateText({
				model: resolveModel(profile, model, COAUTHOR_TRANSPORT.responses, fetch),
				prompt: "Hi",
				maxOutputTokens: 64,
			});
			return { success: true, reply: result.text || "(empty response)" };
		} catch (error) {
			return { success: false, error: error instanceof Error ? error.message : String(error) };
		}
	};

	private async getRequiredProviderProfile(providerProfileId: string) {
		const profile = await this.providerProfileService.getProviderProfile(providerProfileId);
		if (!profile) {
			throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
		}
		return profile;
	}

	/** Existence check for local Co-Author settings and plan-aware provider
	 * operations. Settings never open a provider transport; operations that
	 * do check the exact binding's readiness before a plan request. Keep the
	 * API-key guard on draft probes via `getRequiredProviderProfile`. */
	private async getRequiredStoredProfile(providerProfileId: string) {
		const profile = await this.stores.providers.getById(providerProfileId);
		if (!profile) {
			throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
		}
		return profile;
	}
}
