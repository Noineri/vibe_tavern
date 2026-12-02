import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { ProviderProbeResponse, ProviderProxyMode } from "@vibe-tavern/domain";
import { GENERATION_MODE, MODEL_FAVORITE_SCOPE, PROVIDER_AUTH_KIND, PROVIDER_PROFILE_GENERATION_DEFAULTS, PROVIDER_TYPE, tag } from "@vibe-tavern/domain";
import { saveProviderWithAuthorizationSchema } from "@vibe-tavern/api-contracts";
import { getT } from "../i18n/locale-helpers.js";
import { computeHydration } from "./hydrate-provider.js";
import { computeSavePatch, computeOverlayPatch, computeBindingIdentityPatch, connectionToSavePatch, validateSavePatch, buildFavoriteModelSwitchPatch } from "./save-provider-patch.js";
import { resolveActiveModelEffectiveProfile, type ModelSettingsOverlayRow } from "../lib/effective-provider-profile.js";
import { useProviderStore } from "../stores/provider-store.js";
import { useProviderDataStore } from "../stores/provider-data-store.js";
import type { FavoriteProviderModelRecord, ProviderProfileRecord, TestChatResponse } from "../api/types.js";
import type { FormState } from "../components/modals/ProviderModal.js";
import { normalizeOpenAiCompatibleBaseUrl } from "../openai-compatible.js";
import { NEW_PROFILE_CONTEXT_BUDGET } from "../lib/new-profile-defaults.js";
import {
  loadProviderProfilesAction,
  loadFavoriteModelsAction,
  fetchProviderProfileAction,
  fetchProviderModelsAction,
  saveProviderProfileAction,
  updateProviderProfileAction,
  deleteProviderProfileAction,
  activateProviderProfileAction,
  testProviderProfileAction,
  testProviderDraftAction,
  testProfileChatAction,
  testProviderChatAction,
  fetchModelsByEndpointAction,
  toggleFavoriteModelAction,
  getProviderModelSettingsAction,
  loadProviderModelSettingsAction,
  upsertProviderModelSettingsAction,
} from "../stores/api-actions/provider-actions.js";

export function useProviderProfiles() {
  const connection = useProviderStore((s) => s.connection);
  const patchConnection = useProviderStore((s) => s.patchConnection);
  const setConnection = useProviderStore((s) => s.setConnection);
  
  const providerProfiles = useProviderDataStore((s) => s.profiles);
  const favoritesByProfile = useProviderDataStore((s) => s.favoritesByProfile);
  const modelSettingsByProfile = useProviderDataStore((s) => s.modelSettingsByProfile);

  // selectedProviderProfileId is local UI state, not server data
  const [selectedProviderProfileId, setSelectedProviderProfileId] = useState("");

  // Favorites
  const favoritesProfileId = connection.activeProviderProfileId || selectedProviderProfileId || null;
  
  useEffect(() => {
    if (favoritesProfileId) {
      void loadFavoriteModelsAction(favoritesProfileId, MODEL_FAVORITE_SCOPE.rp);
    }
  }, [favoritesProfileId]);

  const favoriteModelsByProfile = useMemo<Record<string, FavoriteProviderModelRecord[]>>(() => {
    if (!favoritesProfileId) return {};
    return { [favoritesProfileId]: favoritesByProfile[favoritesProfileId] ?? [] };
  }, [favoritesByProfile, favoritesProfileId]);

  // --- Derived values ---
  const activeProviderProfile = useMemo(
    () => providerProfiles.find((profile) => profile.isActive) ?? null,
    [providerProfiles],
  );
  const activeModelId = activeProviderProfile?.defaultModel ?? connection.model ?? null;

  // Per-model binding overlay rows for the ACTIVE profile
  // (RP_QUICK_SWITCH_MODEL_SETTINGS_REPORT step 2): chat-side displays resolve
  // the active model's effective settings through them. Binding OFF needs no
  // rows — the base IS the effective set. The absent-key guard keeps the many
  // mounts of this hook (AppShell, input areas, modals) on one fetch per
  // profile; the upsert action keeps a loaded cache fresh.
  const bindingProfileId = activeProviderProfile?.bindPerModel ? activeProviderProfile.id : null;
  useEffect(() => {
    if (bindingProfileId && !(bindingProfileId in modelSettingsByProfile)) {
      void loadProviderModelSettingsAction(bindingProfileId);
    }
  }, [bindingProfileId, modelSettingsByProfile]);

  const activeModelSettings = useMemo<ModelSettingsOverlayRow[]>(
    () => (bindingProfileId ? modelSettingsByProfile[bindingProfileId] ?? [] : []),
    [bindingProfileId, modelSettingsByProfile],
  );

  /** The settings the ACTIVE model generates with — overlay-resolved through
   *  the same domain derivation the generation boundary uses when the profile
   *  binds per model, the base record otherwise (see
   *  resolveActiveModelEffectiveProfile). This is the read source for
   *  chat-side displays (token counter, context-memory meter). */
  const activeModelEffectiveProfile = useMemo(
    () => activeProviderProfile
      ? resolveActiveModelEffectiveProfile(activeProviderProfile, activeModelId, activeModelSettings)
      : null,
    [activeProviderProfile, activeModelId, activeModelSettings],
  );

  const startupProbeProfileIdsRef = useRef(new Set<string>());
  const canRefreshModels = Boolean(connection.activeProviderProfileId || selectedProviderProfileId);
  const canConnect = Boolean(connection.providerLabel.trim() && connection.baseUrl.trim());
  const canSendViaActiveProfile = activeProviderProfile !== null && Boolean(activeProviderProfile.defaultModel);

  // --- Hydration: sync active profile into connection state ---
  function hydrateActiveProviderProfile(profiles: ProviderProfileRecord[]): void {
    const plan = computeHydration(profiles, startupProbeProfileIdsRef.current);
    if (!plan.profileId || !plan.connectionPatch) return;

    // 1. Patch connection state (base fields)
    patchConnection(plan.connectionPatch);

    // 2. Patch cached models (separate for clarity)
    if (plan.cachedModels) {
      patchConnection({ models: plan.cachedModels });
    }

    // 3. Network probe (first hydration only). MCE-6a: no vision auto-write —
    // cached capability facts never order a visionModel PATCH.
    if (plan.shouldProbe) {
      startupProbeProfileIdsRef.current.add(plan.profileId);
      void probeHydratedProviderProfile(plan.profileId);
    }
  }

  async function probeHydratedProviderProfile(providerProfileId: string): Promise<void> {
    try {
      const result = await testProviderProfileAction(providerProfileId);
      setConnection((current) => {
        if (current.activeProviderProfileId !== providerProfileId) return current;
        if (result.success) {
          return { ...current, status: "connected", error: "" };
        }
        return {
          ...current,
          status: "error",
          error: result.error ?? getT()("connection_probe_failed"),
        };
      });
    } catch (error) {
      setConnection((current) => {
        if (current.activeProviderProfileId !== providerProfileId) return current;
        return {
          ...current,
          status: "error",
          error: error instanceof Error ? error.message : getT()("connection_probe_failed"),
        };
      });
    }
  }

  // --- Effects ---

  useEffect(() => {
    // Initial load
    void loadProviderProfilesAction();
  }, []);

  // Auto-hydrate when profiles load/refresh
  useEffect(() => {
    if (providerProfiles.length > 0) {
      hydrateActiveProviderProfile(providerProfiles);
    }
  }, [providerProfiles]);

  // Keep selectedProviderProfileId valid
  useEffect(() => {
    setSelectedProviderProfileId((current) => {
      if (current && providerProfiles.some((profile) => profile.id === current)) {
        return current;
      }
      return providerProfiles[0]?.id ?? "";
    });
  }, [providerProfiles]);

  // --- Handlers ---

  async function handleConnect(): Promise<void> {
    if (!canConnect) {
      return;
    }

    setConnection((current) => ({
      ...current,
      baseUrl: normalizeOpenAiCompatibleBaseUrl(current.baseUrl),
      status: "connecting",
      error: "",
    }));

    try {
      const savedId = selectedProviderProfileId || connection.activeProviderProfileId || undefined;
      const patch = connectionToSavePatch(connection);

      const saved = savedId
        ? await updateProviderProfileAction(savedId, patch)
        : await saveProviderProfileAction(patch);

      setSelectedProviderProfileId(saved.id);
      patchConnection({
        providerLabel: saved.name,
        baseUrl: normalizeOpenAiCompatibleBaseUrl(saved.endpoint),
        apiKey: "",
        model: saved.defaultModel ?? connection.model,
        visionModel: saved.visionModel ?? connection.visionModel,
        activeProviderProfileId: saved.id,
        hasStoredApiKey: saved.hasStoredApiKey,
        error: "",
      });

      await handleTestSavedProviderProfile(saved.id);
    } catch (error) {
      patchConnection({
        status: "error",
        error: error instanceof Error ? error.message : getT()("provider_save_connect_failed"),
      });
    }
  }

  async function handleLoadProviderProfile(): Promise<void> {
    if (!selectedProviderProfileId) {
      return;
    }

    try {
      const profile = await fetchProviderProfileAction(selectedProviderProfileId);
      patchConnection({
        providerLabel: profile.name,
        baseUrl: normalizeOpenAiCompatibleBaseUrl(profile.endpoint),
        apiKey: "",
        model: profile.defaultModel ?? "",
        visionModel: profile.visionModel ?? "",
        activeProviderProfileId: profile.id,
        hasStoredApiKey: profile.hasStoredApiKey,
        models: [],
        status: "idle",
        error: "",
        providerType: profile.providerPreset || PROVIDER_TYPE.openaiCompat,
        providerPreset: "",
        temperature: profile.temperature,
        topP: profile.topP,
        minP: profile.minP,
        topK: profile.topK,
        
        repetitionPenalty: profile.repetitionPenalty ?? 1.1,
        frequencyPenalty: profile.frequencyPenalty ?? 0.0,
        presencePenalty: profile.presencePenalty ?? 0.0,
        maxTokens: profile.maxTokens,
        stopSequences: profile.stopSequences,
        seed: profile.seed ?? null,
        reasoningEffort: profile.reasoningEffort,
        showReasoning: profile.showReasoning,
        streamResponse: profile.streamResponse,
      });
    } catch (error) {
      patchConnection({
        status: "error",
        error: error instanceof Error ? error.message : getT()("provider_load_profile_failed"),
      });
    }
  }

  async function handleSaveProviderProfile(): Promise<void> {
    const patch = connectionToSavePatch(connection);
    const validationError = validateSavePatch(patch);
    if (validationError) {
      patchConnection({
        status: "error",
        error: getT()("provider_name_url_required"),
      });
      return;
    }

    const existingId = selectedProviderProfileId && providerProfiles.some((profile) => profile.id === selectedProviderProfileId)
      ? selectedProviderProfileId
      : "";

    try {
      const patch = connectionToSavePatch(connection);

      const saved = existingId
        ? await updateProviderProfileAction(existingId, patch)
        : await saveProviderProfileAction(patch);

      setSelectedProviderProfileId(saved.id);
      patchConnection({
        providerLabel: saved.name,
        baseUrl: normalizeOpenAiCompatibleBaseUrl(saved.endpoint),
        apiKey: "",
        model: saved.defaultModel ?? connection.model,
        visionModel: saved.visionModel ?? connection.visionModel,
        activeProviderProfileId: saved.id,
        hasStoredApiKey: saved.hasStoredApiKey,
        error: "",
      });
    } catch (error) {
      patchConnection({
        status: "error",
        error: error instanceof Error ? error.message : getT()("provider_save_failed"),
      });
    }
  }

  async function handleActivateProviderProfile(providerProfileId: string): Promise<void> {
    if (!providerProfileId) {
      return;
    }
    try {
      await activateProviderProfileAction(providerProfileId);
      const profile = await fetchProviderProfileAction(providerProfileId);
      patchConnection({
        providerLabel: profile.name,
        baseUrl: normalizeOpenAiCompatibleBaseUrl(profile.endpoint),
        apiKey: "",
        model: profile.defaultModel ?? "",
        visionModel: profile.visionModel ?? "",
        activeProviderProfileId: profile.id,
        hasStoredApiKey: profile.hasStoredApiKey,
        status: "connected",
        error: "",
      });
    } catch (error) {
      patchConnection({
        status: "error",
        error: error instanceof Error ? error.message : getT()("provider_activate_failed"),
      });
    }
  }

  async function handleDeleteProviderProfile(providerProfileId?: string): Promise<void> {
    const targetId = providerProfileId || selectedProviderProfileId;
    if (!targetId) {
      return;
    }

    try {
      await deleteProviderProfileAction(targetId);
      if (connection.activeProviderProfileId === targetId) {
        patchConnection({
          activeProviderProfileId: null,
          hasStoredApiKey: false,
          status: "idle",
          models: [],
        });
      }
      setSelectedProviderProfileId("");
    } catch (error) {
      patchConnection({
        status: "error",
        error: error instanceof Error ? error.message : getT()("provider_delete_failed"),
      });
    }
  }

  async function handleCreateProviderProfile(): Promise<ProviderProfileRecord | null> {
    try {
      const saved = await saveProviderProfileAction({
        name: getT()("new_profile"),
        providerPreset: PROVIDER_TYPE.openaiCompat,
        endpoint: "",
        temperature: PROVIDER_PROFILE_GENERATION_DEFAULTS.temperature,
        topP: PROVIDER_PROFILE_GENERATION_DEFAULTS.topP,
        minP: PROVIDER_PROFILE_GENERATION_DEFAULTS.minP,
        topK: PROVIDER_PROFILE_GENERATION_DEFAULTS.topK,
        topA: PROVIDER_PROFILE_GENERATION_DEFAULTS.topA,
        frequencyPenalty: PROVIDER_PROFILE_GENERATION_DEFAULTS.frequencyPenalty,
        presencePenalty: PROVIDER_PROFILE_GENERATION_DEFAULTS.presencePenalty,
        repetitionPenalty: PROVIDER_PROFILE_GENERATION_DEFAULTS.repetitionPenalty,
        maxTokens: PROVIDER_PROFILE_GENERATION_DEFAULTS.maxTokens,
        contextBudget: NEW_PROFILE_CONTEXT_BUDGET,
        stopSequences: [...PROVIDER_PROFILE_GENERATION_DEFAULTS.stopSequences],
        seed: PROVIDER_PROFILE_GENERATION_DEFAULTS.seed,
        reasoningEffort: PROVIDER_PROFILE_GENERATION_DEFAULTS.reasoningEffort,
        showReasoning: PROVIDER_PROFILE_GENERATION_DEFAULTS.showReasoning,
        streamResponse: PROVIDER_PROFILE_GENERATION_DEFAULTS.streamResponse,
        customSamplers: PROVIDER_PROFILE_GENERATION_DEFAULTS.customSamplers,
        proxyMode: "inherit",
        proxyId: null,
      });
      return saved;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : getT()("provider_create_failed"));
      return null;
    }
  }

  async function handleDuplicateProviderProfile(id: string): Promise<ProviderProfileRecord | null> {
    const existing = providerProfiles.find((p) => p.id === id);
    if (!existing) return null;
    const authorization = existing.authorization;
    try {
      const saved = await saveProviderProfileAction({
        name: `${existing.name} (copy)`,
        ...(authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan && {
          authorization: { authKind: authorization.authKind, planBinding: authorization.planBinding },
          generationMode: GENERATION_MODE.chat,
        }),
        providerPreset: existing.providerPreset,
        endpoint: existing.endpoint,
        defaultModel: existing.defaultModel,
        visionModel: existing.visionModel,
        temperature: existing.temperature,
        topP: existing.topP,
        minP: existing.minP,
        topK: existing.topK,
        topA: existing.topA,
        frequencyPenalty: existing.frequencyPenalty,
        presencePenalty: existing.presencePenalty,
        repetitionPenalty: existing.repetitionPenalty,
        maxTokens: existing.maxTokens,
        stopSequences: existing.stopSequences,
        seed: existing.seed,
        reasoningEffort: existing.reasoningEffort,
        showReasoning: existing.showReasoning,
        streamResponse: existing.streamResponse,
        customSamplers: existing.customSamplers,
        proxyMode: existing.proxyMode,
        proxyId: existing.proxyId,
      });
      return saved;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : getT()("provider_duplicate_failed"));
      return null;
    }
  }

  async function handleTestDraftConnection(endpoint: string, apiKey: string, providerType?: string, proxyMode?: ProviderProxyMode, proxyId?: string | null, providerProfileId?: string): Promise<ProviderProbeResponse> {
    return testProviderDraftAction({ endpoint, apiKey, providerType, proxyMode, proxyId, providerProfileId });
  }

  async function handleTestProfileConnection(providerProfileId: string): Promise<ProviderProbeResponse> {
    return testProviderProfileAction(providerProfileId);
  }

  async function handleTestChat(
    profileId: string | null,
    baseUrl: string,
    apiKey: string,
    model: string,
    providerType?: string,
    proxyMode?: ProviderProxyMode,
    proxyId?: string | null,
  ): Promise<TestChatResponse> {
    if (profileId) {
      return testProfileChatAction(profileId, model);
    }
    return testProviderChatAction(baseUrl, apiKey, model, providerType, proxyMode, proxyId);
  }

  const handleFetchModelsForProfile = useCallback(async (providerProfileId: string): Promise<Array<{ id: string; label: string; contextLength?: number }>> => {
    const response = await fetchProviderModelsAction(providerProfileId);
    return response.models;
  }, []);

  async function handleLoadFavoriteProviderModels(providerProfileId: string): Promise<FavoriteProviderModelRecord[]> {
    await loadFavoriteModelsAction(providerProfileId, MODEL_FAVORITE_SCOPE.rp);
    return useProviderDataStore.getState().favoritesByProfile[providerProfileId] ?? [];
  }

  async function handleToggleFavoriteProviderModel(
    providerProfileId: string,
    model: { id: string; label?: string | null; contextLength?: number | null },
  ): Promise<void> {
    const current = favoriteModelsByProfile[providerProfileId] ?? [];
    const isFavorite = current.some((favorite) => favorite.modelId === model.id);
    await toggleFavoriteModelAction(
      providerProfileId,
      model.id,
      model.label,
      model.contextLength,
      isFavorite,
      MODEL_FAVORITE_SCOPE.rp,
    );
  }

  async function handleSelectFavoriteProviderModel(
    providerProfileId: string,
    modelId: string,
    modelContextLength?: number | null,
  ): Promise<void> {
    // RP_QUICK_SWITCH_MODEL_SETTINGS_REPORT step 1: the quick switch sets the
    // model — it must not clobber the profile base with a stale context-length
    // snapshot. With per-model binding ON and a saved overlay for the chosen
    // model, the overlay owns that model's generation values (model-only
    // patch). Otherwise the context budget follows the ONE shared auto-fill
    // rule from the model's LIVE context length (resolved by the caller from
    // the provider's current model list); a pinned budget is never written,
    // and an unknown context length keeps the profile's already-set budget
    // (report step 3). The patch stays in the pure helper so the invariants
    // are unit-tested without rendering this React hook.
    const profile = providerProfiles.find((p) => p.id === providerProfileId);
    let overlayOwned = false;
    if (profile?.bindPerModel) {
      try {
        overlayOwned = (await getProviderModelSettingsAction(providerProfileId, modelId)) !== null;
      } catch {
        overlayOwned = false; // lookup failure → base path (auto-fill rule)
      }
    }
    const patch = buildFavoriteModelSwitchPatch({
      modelId,
      contextLength: modelContextLength,
      currentBudget: profile?.contextBudget ?? null,
      pinContextBudget: profile?.pinContextBudget ?? false,
      overlayOwned,
    });
    const saved = await updateProviderProfileAction(providerProfileId, patch);
    patchConnection({
      providerLabel: saved.name,
      baseUrl: normalizeOpenAiCompatibleBaseUrl(saved.endpoint),
      apiKey: "",
      model: saved.defaultModel ?? modelId,
      activeProviderProfileId: saved.id,
      hasStoredApiKey: saved.hasStoredApiKey,
      status: "connected",
      error: "",
    });
  }

  async function handleFetchModelsByEndpoint(
    baseUrl: string,
    apiKey?: string,
    _useCache?: boolean,
    providerType?: string,
    proxyMode?: ProviderProxyMode,
    proxyId?: string | null,
  ): Promise<Array<{ id: string; label: string; contextLength?: number }>> {
    const response = await fetchModelsByEndpointAction(baseUrl, apiKey, providerType, proxyMode, proxyId);
    return response.models;
  }

  async function handleRefreshProfiles(): Promise<void> {
    await loadProviderProfilesAction();
  }

  async function handleSaveProviderProfileFromForm(
    form: FormState,
    saveConnection = false,
  ): Promise<ProviderProfileRecord | null> {
    const patch = computeSavePatch(form);
    const parsed = saveProviderWithAuthorizationSchema.safeParse(patch);
    if (!parsed.success || validateSavePatch(patch)) return null;
    const { authorization, ...fields } = parsed.data;
    const plan = authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan;
    // An autosave of model/tuning fields must never rebind authorization.
    const authPatch = saveConnection || !form.id ? { authorization } : {};
    const basePatch = { ...fields, ...authPatch };

    // Binding routing (plan §Wave 4; owner ruling 2026-09-27 — the editor
    //  follows the profile's ACTIVE model, no manual binding dropdown):
    //  - Overlay mode (bindPerModel && editingModelId): identity fields → base
    //    (partial PATCH), sampler/context + the sampler-set POINTER → the model's
    //    overlay. The base's own sampler columns and base set pointer stay put
    //    (the overlay is the bound model's override).
    //  - Base mode (binding OFF, or the active model is not a favorite): full
    //    PATCH — byte-identical to today's behavior (identity + sampler +
    //    bindPerModel + the set pointer all on base).
    //  - bindPerModel toggle is an identity-level field → always on the base.
    const isInOverlayMode = form.bindPerModel && form.editingModelId != null;

    try {
      let saved: ProviderProfileRecord | null;
      if (isInOverlayMode) {
        // Identity-only base write (partial PATCH — updateProviderProfileSchema
        // is providerCoreSchema.partial(), so omitted sampler fields are not
        // touched on the base).
        const identityPatch = {
          ...computeBindingIdentityPatch(patch), ...authPatch,
          ...(plan && { coauthorTransport: fields.coauthorTransport, generationMode: fields.generationMode }),
        };
        saved = form.id
          ? await updateProviderProfileAction(form.id, identityPatch)
          : await saveProviderProfileAction(basePatch);
        // For a brand-new profile in overlay mode there's nothing sensible to
        // overlay yet (no base to merge over + no favorites to pick from), so
        // we fall back to the full base save and skip the overlay write.
        if (form.id && !(plan && saveConnection)) {
          await upsertProviderModelSettingsAction(
            form.id,
            form.editingModelId!,
            computeOverlayPatch(form),
          );
        }
      } else {
        saved = form.id
          ? await updateProviderProfileAction(form.id, basePatch)
          : await saveProviderProfileAction(basePatch);
      }
      tag("handleSave").debug('saved result:', { id: saved?.id, defaultModel: saved?.defaultModel, visionModel: saved?.visionModel, overlayMode: isInOverlayMode });
      if (saved && !form.id && !plan) {
        await activateProviderProfileAction(saved.id);
      }
      return saved;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : getT()("provider_save_failed"));
      return null;
    }
  }

  async function handleConnectSavedProfile(): Promise<void> {
    if (!selectedProviderProfileId) {
      return;
    }

    await handleTestSavedProviderProfile(selectedProviderProfileId);
  }

  async function handleTestSavedProviderProfile(providerProfileId: string): Promise<void> {
    if (!providerProfileId) {
      return;
    }

    try {
      const result = await testProviderProfileAction(providerProfileId);
      if (result.success) {
        const countHint = typeof result.modelCount === "number"
          ? ` Provider advertises ${result.modelCount} models — press Refresh models to load them.`
          : "";
        toast.success(`Connection verified.${countHint}`);
      } else {
        toast.error(result.error ?? getT()("connection_probe_failed"));
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : getT()("connection_probe_failed"));
    }
  }

  async function handleRefreshProviderModels(): Promise<void> {
    const providerProfileId = connection.activeProviderProfileId || selectedProviderProfileId;
    if (!providerProfileId) {
      return;
    }

    setConnection((current) => ({
      ...current,
      status: "connecting",
      error: "",
    }));

    try {
      const [profile, response] = await Promise.all([
        fetchProviderProfileAction(providerProfileId),
        fetchProviderModelsAction(providerProfileId),
      ]);
      const models = response.models;
      setConnection((current) => ({
        ...current,
        providerLabel: profile.name,
        baseUrl: normalizeOpenAiCompatibleBaseUrl(profile.endpoint),
        apiKey: "",
        activeProviderProfileId: profile.id,
        hasStoredApiKey: profile.hasStoredApiKey,
        status: "connected",
        error: "",
        models,
        model:
          current.model && models.some((entry) => entry.id === current.model)
            ? current.model
            : profile.defaultModel && models.some((entry) => entry.id === profile.defaultModel)
            ? profile.defaultModel
            : models[0]?.id ?? current.model,
      }));
    } catch (error) {
      patchConnection({
        status: connection.activeProviderProfileId ? "connected" : "error",
        error: error instanceof Error ? error.message : getT()("provider_refresh_models_failed"),
      });
    }
  }

  return {
    providerProfiles,
    selectedProviderProfileId,
    setSelectedProviderProfileId,
    favoriteModelsByProfile,
    activeProviderProfile,
    activeModelEffectiveProfile,
    canRefreshModels,
    canConnect,
    canSendViaActiveProfile,
    handleConnect,
    handleLoadProviderProfile,
    handleSaveProviderProfile,
    handleActivateProviderProfile,
    handleDeleteProviderProfile,
    handleCreateProviderProfile,
    handleDuplicateProviderProfile,
    handleTestDraftConnection,
    handleTestProfileConnection,
    handleTestChat,
    handleFetchModelsForProfile,
    handleLoadFavoriteProviderModels,
    handleToggleFavoriteProviderModel,
    handleSelectFavoriteProviderModel,
    handleFetchModelsByEndpoint,
    handleRefreshProfiles,
    handleSaveProviderProfileFromForm,
    handleConnectSavedProfile,
    handleTestSavedProviderProfile,
    handleRefreshProviderModels,
  };
}
