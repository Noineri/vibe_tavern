import type { ModelCapabilities, StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import { PROVIDER_AUTH_KIND, normalizeProviderType, resolveProviderAuthorization } from "@vibe-tavern/domain";
import type { ProviderProfileService } from "./provider-profile-service.js";
import { listProviderModels } from "./provider-gateway.js";
import { resolveProviderFetchForProfile } from "./provider-fetch-factory.js";
import { enrichModelRecords } from "./model-enrichment-service.js";
import { getActiveOpenAiPlanCatalog, listSavedProfilePlanModels } from "./siwc/openai-plan-models.js";
import { logSendDebug } from "../../shared/send-debug-log.js";

/** Provider types whose model-list API requires authentication. */
const AUTH_REQUIRED_FOR_MODEL_LIST = new Set(["anthropic", "google", "google_interactions"]);

export class ProviderOrchestrator {
  constructor(
    private readonly providerProfileService: ProviderProfileService,
  ) {}

  /**
   * Fetches models from the provider API, caches them in the DB.
   * Falls back to cached models or the profile's defaultModel on error.
   *
   * A ChatGPT-plan profile (SO-35) takes the authorized catalog path: the
   * composed plan transport lists the authenticated `models[]` catalog, and
   * a refused state THROWS the typed refusal instead of falling back — a
   * not-ready binding must never masquerade as a one-row catalog or a
   * `defaultModel` guess, and the existing cache stays untouched.
   */
  async refreshProfileModels(profile: StoredProviderProfileWithAuthorization): Promise<Array<{ id: string; label: string; contextLength?: number; capabilities?: ModelCapabilities }>> {
    const authorization = resolveProviderAuthorization(profile.authorization);
    if (authorization.authKind === PROVIDER_AUTH_KIND.chatgptPlan) {
      const fetch = await resolveProviderFetchForProfile(profile);
      const models = await listSavedProfilePlanModels(profile, getActiveOpenAiPlanCatalog(), fetch);
      const normalized = enrichModelRecords(models, profile.providerPreset);
      await this.providerProfileService.setCachedProviderModels(profile.id, normalized);
      return normalized;
    }
    const providerType = normalizeProviderType(profile.providerPreset);
    try {
      const fetch = await resolveProviderFetchForProfile(profile);
      // `novelai_oa` rides the openaiCompat type, whose model list stays
      // keyless for every other preset — NovelAI's must not be fetched without
      // a key (NOVELAI_PROVIDER_PLAN NAI-2a).
      const requiresAuthForModels = profile.providerPreset === "novelai_oa"
        || AUTH_REQUIRED_FOR_MODEL_LIST.has(providerType);
      const models = await listProviderModels({
        baseUrl: profile.endpoint,
        apiKey: profile.apiKey ?? "",
        providerType,
        requiresAuthForModels,
        ...(fetch ? { fetch } : {}),
      });
      // MCE-2e: the ONE shared enrichment merge (static map + vendor
      // response + cached catalog facts) — not a local three-Boolean
      // projection that would drop effort/provenance facts.
      const normalized = enrichModelRecords(models, profile.providerPreset);

      await this.providerProfileService.setCachedProviderModels(profile.id, normalized);
      return normalized;
    } catch (error) {
      const cached = await this.providerProfileService.getCachedProviderModels(profile.id);
      if (cached?.models.length) {
        return cached.models;
      }

      const fallbackModel = profile.defaultModel?.trim();
      if (fallbackModel) {
        // Deliberately NOT enriched: a capability-free fallback row keeps the
        // automatic capability lookup (model-cache-service) retrying the
        // vendor sweep after a transient failure instead of pinning a
        // one-row cache from static facts alone.
        const fallback = [{ id: fallbackModel, label: fallbackModel }];
        await this.providerProfileService.setCachedProviderModels(profile.id, fallback);
        return fallback;
      }

      throw error;
    }
  }
}
