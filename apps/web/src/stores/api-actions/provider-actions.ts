import { activateProviderProfile, addFavoriteProviderModel, deleteProviderProfile, fetchModelsByEndpoint, fetchProviderProfile, fetchProviderProfileModels, getCoauthorConnectionSettings, getProviderModelSettings, listFavoriteProviderModels, listProviderModelSettings, listProviderProfiles, lookupOpenRouterEndpoints, removeFavoriteProviderModel, saveProviderProfile, setOpenRouterWarmingIntent, testProfileChat, testProviderChat, testProviderDraft, testProviderProfile, updateProviderProfile, upsertCoauthorConnectionSettings, upsertProviderModelSettings, reorderProviderProfiles, reorderCoauthorProviderProfiles } from "../../api/provider-api.js";
import type { CoauthorConnectionSettingsRecord, FavoriteProviderModelRecord, ProviderModelSettingsRecord, ProviderProfileRecord, TestChatResponse } from "../../api/types.js";
import type { CoauthorTransport, ModelFavoriteScope, ModelSettingsOverlay, OpenRouterModelPreferences, ProviderProbeResponse, ProviderProxyMode } from "@vibe-tavern/domain";
import type { OpenRouterEndpointsLookup, UpsertCoauthorConnectionSettingsValue } from "@vibe-tavern/api-contracts";
import { useProviderDataStore, type OpenRouterEndpointsEntry } from "../provider-data-store.js";
import { getProviderOAuthStatus } from "../../api/provider-api.js";

// ---------------------------------------------------------------------------
// Provider Actions
// ---------------------------------------------------------------------------

let latestOAuthRead: symbol | undefined;

/** Only the latest non-aborted overview may replace the shared connection state. */
export async function refreshProviderOAuthStatusAction(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  const ticket = Symbol();
  latestOAuthRead = ticket;
  try {
    const status = await getProviderOAuthStatus(signal);
    if (!signal?.aborted && latestOAuthRead === ticket) useProviderDataStore.getState().setOAuthStatus(status);
  } catch (error) {
    if (!signal?.aborted && latestOAuthRead === ticket) useProviderDataStore.getState().setOAuthStatus(null);
    throw error;
  }
}

let profilesMutationEpoch = 0;

function mergeUpdatedProfileInStore(updated: ProviderProfileRecord): void {
  useProviderDataStore.setState((state) => {
    if (!state.profiles.some((candidate) => candidate.id === updated.id)) return state;
    return {
      profiles: state.profiles.map((candidate) => {
        if (candidate.id !== updated.id) return candidate;
        return {
          ...updated,
          ...(updated.cachedModels === undefined && candidate.cachedModels !== undefined
            ? { cachedModels: candidate.cachedModels }
            : {}),
        };
      }),
    };
  });
}

export async function loadProviderProfilesAction(): Promise<void> {
  const epoch = profilesMutationEpoch;
  const profiles = await listProviderProfiles();
  if (profilesMutationEpoch !== epoch) return;
  useProviderDataStore.getState().setProfiles(profiles);
}

export async function loadFavoriteModelsAction(profileId: string, scope: ModelFavoriteScope): Promise<void> {
  const favorites = await listFavoriteProviderModels(profileId, scope);
  useProviderDataStore.getState().setFavorites(profileId, scope, favorites);
}

export async function fetchProviderProfileAction(profileId: string, signal?: AbortSignal): Promise<ProviderProfileRecord> {
  return await fetchProviderProfile(profileId, signal);
}

const modelCacheReads = new Map<string, symbol>();

/** Read cached profiles only; never discover models or replace profile selections and settings. */
export async function refreshProviderModelCachesAction(
  profileIds: readonly string[],
  { signal, readProfile = fetchProviderProfileAction }: { signal?: AbortSignal; readProfile?: typeof fetchProviderProfileAction } = {},
): Promise<void> {
  if (signal?.aborted) return;
  const before = useProviderDataStore.getState().profiles;
  const reads = before.filter((profile) => profileIds.includes(profile.id)).map(async (profile) => {
    const ticket = Symbol();
    modelCacheReads.set(profile.id, ticket);
    try {
      const updated = await readProfile(profile.id, signal);
      if (signal?.aborted || modelCacheReads.get(profile.id) !== ticket || updated.id !== profile.id) return;
      useProviderDataStore.setState((state) => {
        const current = state.profiles.find((candidate) => candidate.id === profile.id);
        if (!current || current.endpoint !== updated.endpoint || current.providerPreset !== updated.providerPreset) return state;
        const cache = updated.cachedModels;
        if (current.cachedModels && cache && current.cachedModels.cachedAt > cache.cachedAt) return state;
        if (!cache && current.cachedModels !== profile.cachedModels) return state;
        return { profiles: state.profiles.map((candidate) => candidate === current ? { ...current, cachedModels: cache } : candidate) };
      });
    } finally {
      if (modelCacheReads.get(profile.id) === ticket) modelCacheReads.delete(profile.id);
    }
  });
  await Promise.all(reads);
}

export async function fetchProviderModelsAction(profileId: string) {
  const response = await fetchProviderProfileModels(profileId);
  // MCE-6e: the manual refresh IS the canonical cache update — the server
  // already persisted the same enriched rows, so project the returned
  // canonical fields (id/label/context/capabilities) into the profile's
  // cachedModels. The picker's next read (and any mounted consumer) then sees
  // the fresh facts instead of a frozen pre-refresh copy. The vendor's
  // display-only fields (pricing, description, webSearch/premium extension
  // flags) stay out of the canonical record — the same boundary the server
  // draws when it persists enriched rows (model-enrichment-service
  // sharedCapabilities) — and a cache the profile no longer has cannot be
  // resurrected (the row must still exist).
  const cacheModels: NonNullable<ProviderProfileRecord["cachedModels"]>["models"] = response.models.map((model) => {
    const row: NonNullable<ProviderProfileRecord["cachedModels"]>["models"][number] = { id: model.id, label: model.label };
    if (model.contextLength !== undefined) row.contextLength = model.contextLength;
    const capabilities = model.capabilities;
    if (capabilities) {
      row.capabilities = {
        ...(capabilities.reasoning !== undefined ? { reasoning: capabilities.reasoning } : {}),
        ...(capabilities.tools !== undefined ? { tools: capabilities.tools } : {}),
        ...(capabilities.vision !== undefined ? { vision: capabilities.vision } : {}),
        ...(capabilities.reasoningEffort !== undefined ? { reasoningEffort: capabilities.reasoningEffort } : {}),
        ...(capabilities.sources !== undefined ? { sources: capabilities.sources } : {}),
      };
    }
    return row;
  });
  useProviderDataStore.setState((state) => {
    const current = state.profiles.find((profile) => profile.id === profileId);
    if (!current) return state;
    const cache: NonNullable<ProviderProfileRecord["cachedModels"]> = { cachedAt: new Date().toISOString(), models: cacheModels };
    // Same monotonic guard as refreshProviderModelCachesAction: never replace
    // a canonical record stamped newer than this refresh (clock-skew safety).
    if (current.cachedModels && current.cachedModels.cachedAt >= cache.cachedAt) return state;
    return { profiles: state.profiles.map((profile) => profile === current ? { ...current, cachedModels: cache } : profile) };
  });
  return response;
}

export async function saveProviderProfileAction(
  input: Parameters<typeof saveProviderProfile>[0]
): Promise<ProviderProfileRecord> {
  const result = await saveProviderProfile(input);
  profilesMutationEpoch++;
  mergeUpdatedProfileInStore(result);
  void loadProviderProfilesAction();
  return result;
}

export async function updateProviderProfileAction(
  id: string,
  patch: Parameters<typeof updateProviderProfile>[1]
): Promise<ProviderProfileRecord> {
  const result = await updateProviderProfile(id, patch);
  profilesMutationEpoch++;
  mergeUpdatedProfileInStore(result);
  void loadProviderProfilesAction();
  return result;
}

/** Save only dirty OpenRouter model preferences and project the confirmed profile record immediately. */
export async function saveOpenRouterModelPreferencesAction(
  profileId: string,
  openRouterModelPreferences: OpenRouterModelPreferences,
): Promise<ProviderProfileRecord> {
  if (Object.keys(openRouterModelPreferences).length === 0) {
    const existing = useProviderDataStore.getState().profiles.find((candidate) => candidate.id === profileId);
    if (!existing) throw new Error(`Provider profile '${profileId}' was not found.`);
    return existing;
  }
  const updated = await updateProviderProfile(profileId, { openRouterModelPreferences });
  profilesMutationEpoch++;
  mergeUpdatedProfileInStore(updated);
  return updated;
}

/**
 * Flip one model's warming switch through the explicit warming-intent
 * endpoint — the ONLY writer of `warmingEnabled` (ORR-63). Projects the
 * confirmed profile record immediately, like the generic preference saver.
 */
export async function saveOpenRouterWarmingIntentAction(
  profileId: string,
  model: string,
  warmingEnabled: boolean,
): Promise<ProviderProfileRecord> {
  const updated = await setOpenRouterWarmingIntent(profileId, model, warmingEnabled);
  profilesMutationEpoch++;
  mergeUpdatedProfileInStore(updated);
  return updated;
}

export async function deleteProviderProfileAction(id: string): Promise<void> {
  await deleteProviderProfile(id);
  profilesMutationEpoch++;
  void loadProviderProfilesAction();
}

export async function reorderProviderProfilesAction(updates: Array<{ id: string; sortOrder: number }>): Promise<void> {
  await reorderProviderProfiles(updates);
  profilesMutationEpoch++;
  void loadProviderProfilesAction();
}

export async function reorderCoauthorProviderProfilesAction(updates: Array<{ id: string; sortOrder: number }>): Promise<void> {
  await reorderCoauthorProviderProfiles(updates);
  useProviderDataStore.setState((state) => ({
    coauthorSettingsByProfile: Object.fromEntries(Object.entries(state.coauthorSettingsByProfile).map(([id, record]) => [
      id,
      (() => {
        const update = updates.find((candidate) => candidate.id === id);
        if (!update) return record;
        return record ? { ...record, sortOrder: update.sortOrder } : {
          providerProfileId: id, modelName: null, settings: {}, sortOrder: update.sortOrder, createdAt: "", updatedAt: "",
        };
      })(),
    ])),
  }));
}

export async function activateProviderProfileAction(id: string): Promise<void> {
  await activateProviderProfile(id);
  profilesMutationEpoch++;
  void loadProviderProfilesAction();
}

export async function toggleFavoriteModelAction(
  profileId: string,
  modelId: string,
  label: string | null | undefined,
  contextLength: number | null | undefined,
  removing: boolean,
  scope: ModelFavoriteScope,
): Promise<void> {
  if (removing) {
    await removeFavoriteProviderModel(profileId, modelId, scope);
  } else {
    await addFavoriteProviderModel(profileId, { modelId, label, contextLength, scope });
  }
  await loadFavoriteModelsAction(profileId, scope);
}

// ---------------------------------------------------------------------------
// Per-model settings overlay (binding) Actions
// ---------------------------------------------------------------------------

/** Fetch every overlay row for a profile and cache it in the data store —
 *  the chat-side effective-settings display resolves the ACTIVE model's
 *  values through this cache (RP_QUICK_SWITCH_MODEL_SETTINGS_REPORT step 2;
 *  the Wave 5 cache this wrapper used to defer). */
export async function loadProviderModelSettingsAction(profileId: string): Promise<ProviderModelSettingsRecord[]> {
  const records = await listProviderModelSettings(profileId);
  useProviderDataStore.getState().setModelSettings(profileId, records);
  return records;
}

/** Fetch a single model's overlay, or `null` when no overlay exists (base
 *  passthrough). Used by Wave 5 to re-hydrate the form when the user picks a
 *  binding target. */
export async function getProviderModelSettingsAction(profileId: string, modelId: string): Promise<ProviderModelSettingsRecord | null> {
  return await getProviderModelSettings(profileId, modelId);
}

/** Upsert (create-or-replace) a model's overlay. Called from the modal save
 *  handler when the form is in overlay-edit mode
 *  (`form.bindPerModel && form.editingModelId`). Returns the persisted record. */
export async function upsertProviderModelSettingsAction(
  profileId: string,
  modelId: string,
  settings: ModelSettingsOverlay,
): Promise<ProviderModelSettingsRecord> {
  const record = await upsertProviderModelSettings(profileId, modelId, settings);
  // Keep a LOADED display cache fresh (absent key = never loaded — the loader
  // fetches on demand, so there is nothing to patch).
  useProviderDataStore.setState((state) => {
    const cached = state.modelSettingsByProfile[profileId];
    if (!cached) return {};
    return {
      modelSettingsByProfile: {
        ...state.modelSettingsByProfile,
        [profileId]: [...cached.filter((row) => row.modelId !== modelId), record],
      },
    };
  });
  return record;
}

// ---------------------------------------------------------------------------
// Co-Author per-connection generation set (CG-1) Actions
// ---------------------------------------------------------------------------

/** Load the connection's Co-Author row into the store (once per profile — the
 *  cache makes the binding hook's repeat mounts free). null = the connection
 *  has no saved set (Co-Author defaults apply); callers that need to re-write
 *  the row use the returned record as the read side of a read-modify-write. */
export async function loadCoauthorConnectionSettingsAction(profileId: string): Promise<CoauthorConnectionSettingsRecord | null> {
  const cached = useProviderDataStore.getState().coauthorSettingsByProfile[profileId];
  if (cached !== undefined) return cached;
  const record = await getCoauthorConnectionSettings(profileId);
  useProviderDataStore.getState().setCoauthorSettings(profileId, record);
  return record;
}

/** PUT the connection's whole Co-Author set (the route replaces the record)
 *  and cache the result so binding subscribers see the new model immediately. */
export async function upsertCoauthorConnectionSettingsAction(
  profileId: string,
  body: UpsertCoauthorConnectionSettingsValue,
): Promise<CoauthorConnectionSettingsRecord> {
  const record = await upsertCoauthorConnectionSettings(profileId, body);
  useProviderDataStore.getState().setCoauthorSettings(profileId, record);
  return record;
}

// ---------------------------------------------------------------------------
// Test/Probe Actions (no state side effects)
// ---------------------------------------------------------------------------

export async function testProviderProfileAction(id: string): Promise<ProviderProbeResponse> {
  return await testProviderProfile(id);
}

export async function testProviderDraftAction(
  input: { endpoint: string; apiKey: string; providerType?: string; proxyMode?: ProviderProxyMode; proxyId?: string | null; providerProfileId?: string }
): Promise<ProviderProbeResponse> {
  return await testProviderDraft(input);
}

export async function testProfileChatAction(
  profileId: string,
  model: string,
  transport?: CoauthorTransport,
): Promise<TestChatResponse> {
  return await testProfileChat(profileId, model, transport);
}

export async function testProviderChatAction(
  baseUrl: string,
  apiKey: string,
  model: string,
  providerType?: string,
  proxyMode?: ProviderProxyMode,
  proxyId?: string | null,
): Promise<TestChatResponse> {
  return await testProviderChat(baseUrl, apiKey, model, providerType, proxyMode, proxyId);
}

const openRouterEndpointReads = new Map<string, symbol>();

/**
 * Look up OpenRouter endpoints for a model under an explicit request key
 * (profile/draft endpoint, model, and proxy revision), dropping aborted or
 * out-of-order responses while retaining last-good snapshots across errors.
 */
export async function lookupOpenRouterEndpointsAction(input: {
  requestKey: string;
  lookup: OpenRouterEndpointsLookup;
  signal?: AbortSignal;
  readEndpoints?: typeof lookupOpenRouterEndpoints;
}): Promise<OpenRouterEndpointsEntry | null> {
  if (input.signal?.aborted) return null;
  const previous = useProviderDataStore.getState().openRouterEndpointsByKey[input.requestKey];
  const ticket = Symbol();
  openRouterEndpointReads.set(input.requestKey, ticket);
  useProviderDataStore.getState().setOpenRouterEndpoints(input.requestKey, {
    pending: true,
    snapshot: previous?.snapshot ?? null,
    error: previous?.error ?? null,
  });
  try {
    const status = await (input.readEndpoints ?? lookupOpenRouterEndpoints)(input.lookup, input.signal);
    if (input.signal?.aborted || openRouterEndpointReads.get(input.requestKey) !== ticket) {
      return null;
    }
    const currentSnapshot = useProviderDataStore.getState().openRouterEndpointsByKey[input.requestKey]?.snapshot
      ?? previous?.snapshot
      ?? null;
    const modelMatches = !status.snapshot || status.snapshot.catalog.modelId === input.lookup.modelId;
    const nextEntry: OpenRouterEndpointsEntry = modelMatches
      ? {
          pending: status.loading,
          snapshot: status.snapshot ?? (status.loading || status.error !== null ? currentSnapshot : null),
          error: status.error,
        }
      : {
          pending: false,
          snapshot: currentSnapshot,
          error: "invalid-catalog",
        };
    useProviderDataStore.getState().setOpenRouterEndpoints(input.requestKey, nextEntry);
    return nextEntry;
  } catch {
    if (input.signal?.aborted || openRouterEndpointReads.get(input.requestKey) !== ticket) {
      return null;
    }
    const currentSnapshot = useProviderDataStore.getState().openRouterEndpointsByKey[input.requestKey]?.snapshot
      ?? previous?.snapshot
      ?? null;
    const failedEntry: OpenRouterEndpointsEntry = {
      pending: false,
      snapshot: currentSnapshot,
      error: "request-failed",
    };
    useProviderDataStore.getState().setOpenRouterEndpoints(input.requestKey, failedEntry);
    return failedEntry;
  } finally {
    if (openRouterEndpointReads.get(input.requestKey) === ticket) {
      openRouterEndpointReads.delete(input.requestKey);
    }
  }
}

export async function fetchModelsByEndpointAction(
  baseUrl: string,
  apiKey?: string,
  providerType?: string,
  proxyMode?: ProviderProxyMode,
  proxyId?: string | null,
) {
  return await fetchModelsByEndpoint(baseUrl, apiKey, providerType, proxyMode, proxyId);
}
