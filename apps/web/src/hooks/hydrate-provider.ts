/**
 * Pure hydration logic for provider profile → connection state.
 *
 * computeHydration:  profiles + current state → hydration plan  (no side effects)
 * The plan's only consumer is use-provider-profiles' hydrateActiveProviderProfile,
 * which applies it: patch connection state, load cached models, probe.
 *
 * MCE-6a: hydration NEVER plans a vision-model write. Cached capability facts —
 * even a newly enriched mixed list — must not assign a vision model by
 * themselves; an explicit stored assignment passes through the patch untouched.
 */

import type { ConnectionState } from "../components/layout/app-shell-types.js";
import type { ProviderProfileRecord } from "../api/types.js";
import { normalizeOpenAiCompatibleBaseUrl } from "../openai-compatible.js";
import { PROVIDER_AUTH_KIND, PROVIDER_TYPE, tag } from "@vibe-tavern/domain";

const hydrateLog = tag("hydrate");

// ─── Types ────────────────────────────────────────────────────────────────────

export interface HydrationPlan {
  /** The active profile that will be hydrated. null if none found. */
  profileId: string | null;

  /** Patch to apply to ConnectionState. null if no active profile. */
  connectionPatch: Partial<ConnectionState> | null;

  /** Cached models to load into connection (separate from main patch for clarity). */
  cachedModels: Array<{
    id: string;
    label: string;
    contextLength?: number;
    capabilities?: { thinking?: boolean; tools?: boolean; vision?: boolean };
  }> | null;

  /** Whether a network probe should be fired for this profile. */
  shouldProbe: boolean;
}

// ─── Pure computation ─────────────────────────────────────────────────────────

/**
 * Given all provider profiles and the set of already-probed profile IDs,
 * compute what needs to happen.  Zero side effects.
 */
export function computeHydration(
  profiles: ProviderProfileRecord[],
  alreadyProbedIds: Set<string>,
): HydrationPlan {
  const activeProfile = profiles.find((p) => p.isActive) ?? null;

  if (!activeProfile) {
    return { profileId: null, connectionPatch: null, cachedModels: null, shouldProbe: false };
  }

  const connectionPatch: Partial<ConnectionState> = {
    providerLabel: activeProfile.name,
    baseUrl: normalizeOpenAiCompatibleBaseUrl(activeProfile.endpoint),
    apiKey: "",
    model: activeProfile.defaultModel ?? "",
    visionModel: activeProfile.visionModel ?? "",
    activeProviderProfileId: activeProfile.id,
    hasStoredApiKey: activeProfile.hasStoredApiKey,
    models: [],
    status: activeProfile.defaultModel ? "connected" : "idle",
    error: "",
    providerType: activeProfile.providerPreset || PROVIDER_TYPE.openaiCompat,
    providerPreset: "",
    temperature: activeProfile.temperature,
    topP: activeProfile.topP,
    minP: activeProfile.minP,
    topK: activeProfile.topK,
    topA: activeProfile.topA,
    frequencyPenalty: activeProfile.frequencyPenalty,
    presencePenalty: activeProfile.presencePenalty,
    repetitionPenalty: activeProfile.repetitionPenalty,
    maxTokens: activeProfile.maxTokens,
    stopSequences: activeProfile.stopSequences,
    seed: activeProfile.seed ?? null,
    reasoningEffort: activeProfile.reasoningEffort,
    showReasoning: activeProfile.showReasoning,
    streamResponse: activeProfile.streamResponse,
  };

  // Cached models (capability facts feed badges and the vision editor only —
  // MCE-6a: they never assign a vision model by themselves)
  const cached = activeProfile.cachedModels;
  const cachedModels = cached && cached.models.length > 0 ? cached.models : null;

  // Probe on first hydration only (skip if already probed or no model)
  const shouldProbe = activeProfile.authorization?.authKind !== PROVIDER_AUTH_KIND.chatgptPlan
    && !!activeProfile.defaultModel && !alreadyProbedIds.has(activeProfile.id);

  hydrateLog.debug("computeHydration:", {
    profileId: activeProfile.id,
    name: activeProfile.name,
    defaultModel: activeProfile.defaultModel,
    visionModel_patch: connectionPatch.visionModel,
    cachedModelsCount: cachedModels?.length ?? 0,
    shouldProbe,
  });

  return { profileId: activeProfile.id, connectionPatch, cachedModels, shouldProbe };
}
