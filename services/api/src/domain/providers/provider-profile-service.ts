import { openRouterModelPreferencesSchema } from "@vibe-tavern/api-contracts";
import type { ProviderProfile, ProviderStore, ProxyStore } from "@vibe-tavern/db";
import { GENERATION_MODE, PROVIDER_TYPE, normalizeProviderType, PROVIDER_AUTH_KIND, PROVIDER_PLAN_BINDING_KIND, PROVIDER_PROFILE_CHANGE_KIND, PROXY_MODE, type EventBus, type ProviderPlanBinding, type StoredProviderProfileRecord, type StoredProviderProfileWithAuthorization, type ModelFavoriteScope, type ModelSettingsOverlay, type OpenRouterModelPreference, type OpenRouterModelPreferences } from "@vibe-tavern/domain";
import {
  toClientProviderProfile,
  resolveStoredApiKey,
  type ClientProviderProfileRecord,
  type CachedProviderModelsRecord,
  type FavoriteProviderModelRecord,
  type ProviderModelSettingsRecord,
} from "../../runtime/session/session-runtime-dto.js";
import { notFound, validation } from "../../shared/errors.js";
import { logSendDebug } from "../../shared/send-debug-log.js";
import { isOpenRouterEndpoint, normalizeOpenAiCompatibleBaseUrl, tryParseUrl } from "./provider-transport.js";
import { validateProviderProxyPolicy } from "./proxy-service.js";
import { assertApiKeyTransportAvailable, maySelectPlanBinding, resolveProfileRoute, samePlanBinding, type ProviderPlanMetadata } from "./provider-plan-authority.js";
import { admitOpenAiPlanActivity, OpenAiPlanBackgroundDeniedError, readOpenAiPlanBackgroundConsent, type OpenAiPlanActivityCause } from "./siwc/openai-plan-invocation.js";
import { getActiveOpenAiPlanCatalog, requireReadyPlanBinding } from "./siwc/openai-plan-models.js";

/** The caller must re-read its enabled feature and exact saved profile selection. */
type ProfileActivityCause = OpenAiPlanActivityCause | { selectedPlanBinding: ProviderPlanBinding };

// ─── Public contract (duck-typed — consumers import this as `type`) ──────

export interface ProviderProfileService {
  listProviderProfiles(): Promise<ClientProviderProfileRecord[]>;
  saveProviderProfile(profile: Partial<StoredProviderProfileWithAuthorization> & { openRouterModelPreferences?: OpenRouterModelPreferences }): Promise<ClientProviderProfileRecord>;
  deleteProviderProfile(id: string): Promise<void>;
  reorderProviderProfiles(updates: Array<{ id: string; sortOrder: number }>): Promise<ClientProviderProfileRecord[]>;
  activateProviderProfile(id: string): Promise<ClientProviderProfileRecord>;
  resolveActiveProviderProfile(): Promise<StoredProviderProfileRecord | null>;
  updateProviderProfile(
    id: string,
    patch: Partial<Omit<StoredProviderProfileWithAuthorization, 'id' | 'isActive' | 'createdAt' | 'updatedAt'>> & { openRouterModelPreferences?: OpenRouterModelPreferences; openRouterWarmingIntent?: { model: string; warmingEnabled: boolean } },
  ): Promise<ClientProviderProfileRecord>;
  getProviderProfile(id: string): Promise<StoredProviderProfileRecord | null>;
  /** Key quota does not apply to plan profiles, even with a dormant API key. */
  getProviderProfileForQuota(id: string): Promise<StoredProviderProfileRecord | null>;
  /** SO-36 (wave 3 item 4): resolve a profile for a caller that names its
   *  activity cause. Identical to `getProviderProfile` for API-key profiles;
   *  a plan profile is resolved without the key-transport guard and admitted
   *  per the SO-36 admission — an explicit activity cause, or, for a
   *  background cause, the binding's CURRENT background consent. A denied
   *  background cause throws `OpenAiPlanBackgroundDeniedError`; not-found is
   *  null. The blanket guard STAYS on `getProviderProfile` for every caller
   *  that does not admission-check (the SO-35 decision). The store projects
   *  the non-secret authorization at runtime, so the honest return type is
   *  the SO-11 with-authorization intersection (the SO-32/SO-35 widening). */
  getProviderProfileForActivity(id: string, cause: OpenAiPlanActivityCause): Promise<StoredProviderProfileWithAuthorization | null>;
  /** SO-36 admission for an ALREADY-RESOLVED profile (e.g. the active profile
   *  a `useChatModel` background caller resolved): returns the profile
   *  unchanged for an API-key row or an admitted cause, and throws
   *  `OpenAiPlanBackgroundDeniedError` for unconsented background plan use. */
  admitProfileActivity(profile: StoredProviderProfileWithAuthorization, cause: ProfileActivityCause): Promise<StoredProviderProfileWithAuthorization>;
  getProviderProfileForClient(id: string): Promise<ClientProviderProfileRecord | null>;
  getCachedProviderModels(providerProfileId: string): Promise<CachedProviderModelsRecord | null>;
  setCachedProviderModels(
    providerProfileId: string,
    models: CachedProviderModelsRecord["models"],
  ): Promise<CachedProviderModelsRecord>;
  listFavoriteProviderModels(providerProfileId: string, scope: ModelFavoriteScope): Promise<FavoriteProviderModelRecord[]>;
  addFavoriteProviderModel(
    providerProfileId: string,
    model: { modelId: string; label?: string | null; contextLength?: number | null; scope: ModelFavoriteScope },
  ): Promise<FavoriteProviderModelRecord>;
  removeFavoriteProviderModel(providerProfileId: string, body: { modelId: string; scope: ModelFavoriteScope }): Promise<void>;
  listProviderModelSettings(providerProfileId: string): Promise<ProviderModelSettingsRecord[]>;
  getProviderModelSettings(providerProfileId: string, modelId: string): Promise<ProviderModelSettingsRecord | null>;
  upsertProviderModelSettings(providerProfileId: string, modelId: string, settings: ModelSettingsOverlay): Promise<ProviderModelSettingsRecord>;
  deleteProviderModelSettings(providerProfileId: string, modelId: string): Promise<void>;
}

// ─── Factory ─────────────────────────────────────────────────────────────

async function withCachedModels(providers: ProviderStore, profile: ClientProviderProfileRecord): Promise<ClientProviderProfileRecord> {
  const cached = await providers.getCachedModels(profile.id);
  if (cached && cached.length > 0) {
    return {
      ...profile,
      cachedModels: {
        models: cached.map((m) => ({
          id: m.modelSlug,
          label: m.modelName,
          ...(m.contextLength != null ? { contextLength: m.contextLength } : {}),
          ...(m.capabilities ? { capabilities: m.capabilities } : {}),
        })),
        cachedAt: cached[0]!.fetchedAt,
      },
    };
  }
  return profile;
}

async function resolveProviderProxyPolicy(
  current: Pick<StoredProviderProfileRecord, "proxyMode" | "proxyId"> | null,
  input: Pick<Partial<StoredProviderProfileRecord>, "proxyMode" | "proxyId">,
  proxies: ProxyStore,
) {
  const proxyMode = input.proxyMode ?? current?.proxyMode ?? PROXY_MODE.inherit;
  const proxyId = input.proxyId !== undefined
    ? input.proxyId
    : (input.proxyMode !== undefined && proxyMode !== PROXY_MODE.proxy
      ? null
      : (current?.proxyId ?? null));
  return validateProviderProxyPolicy(proxyMode, proxyId, proxies);
}

/**
 * Announce a profile mutation on the bus.
 *
 * `events` is optional so the many tests that build this service without a bus
 * stay valid; the live composition root always passes one. Comparisons are made
 * against the pre-mutation record, so an edit that does not touch the preset,
 * endpoint or key reports all three flags false and downstream state survives.
 */
function emitProfileChanged(
  events: EventBus | undefined,
  profileId: string,
  changeKind: typeof PROVIDER_PROFILE_CHANGE_KIND[keyof typeof PROVIDER_PROFILE_CHANGE_KIND],
  before: StoredProviderProfileRecord | null,
  after: StoredProviderProfileRecord | null,
): void {
  if (!events) return;
  events.emit("provider.profile.changed", {
    profileId,
    changeKind,
    presetChanged: before !== null && after !== null && before.providerPreset !== after.providerPreset,
    endpointChanged: before !== null && after !== null && before.endpoint !== after.endpoint,
    apiKeyChanged: before !== null && after !== null && (before.apiKey ?? null) !== (after.apiKey ?? null),
  });
}

function openRouterBindingChangedModels(
  before: OpenRouterModelPreferences | undefined,
  after: OpenRouterModelPreferences | undefined,
): string[] {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const changed: string[] = [];
  const norm = (entry: OpenRouterModelPreference | undefined) => JSON.stringify({
    routeTag: entry?.routeTag ?? null,
    cache: entry?.cache ?? null,
    warmingEnabled: entry?.warmingEnabled ?? false,
  });
  for (const key of keys) {
    if (norm(before?.[key]) !== norm(after?.[key])) changed.push(key);
  }
  return changed;
}

/**
 * ORR-64: profile-level binding facts whose change must abort a live warm
 * episode. A limit-only, cadence-only, or cosmetic
 * save keeps the episode and its running spending window — receipts are never
 * discarded. Binding facts are the route identity (endpoint, preset,
 * generation mode), the credential/model binding (key, default model, auth),
 * and — per model — the route tag, cache settings, and warming flip (the
 * flip itself always arrives via the explicit intent path and revokes there).
 */
function profileBindingChanged(
  existing: StoredProviderProfileWithAuthorization,
  patch: {
    endpoint?: string;
    providerPreset?: string;
    generationMode?: string;
    defaultModel?: string | null;
    apiKey?: string | null;
    authorization?: unknown;
  },
  hasApiKeyInput: boolean,
): boolean {
  if (patch.endpoint !== undefined && patch.endpoint !== existing.endpoint) return true;
  if (patch.providerPreset !== undefined && patch.providerPreset !== existing.providerPreset) return true;
  if (patch.generationMode !== undefined && patch.generationMode !== existing.generationMode) return true;
  if (patch.defaultModel !== undefined && patch.defaultModel !== existing.defaultModel) return true;
  if (hasApiKeyInput && resolveStoredApiKey(patch.apiKey, existing.apiKey ?? null) !== (existing.apiKey ?? null)) return true;
  if (patch.authorization !== undefined
    && JSON.stringify(patch.authorization ?? null) !== JSON.stringify(existing.authorization ?? null)) return true;
  return false;
}

/** Models whose live warm episode must be revoked for this update: the
 * default model when a profile-level binding fact changed, plus every model
 * whose own route tag, cache settings, or warming flag changed. */
function collectWarmingRevocations(
  existing: StoredProviderProfileWithAuthorization,
  patch: {
    endpoint?: string;
    providerPreset?: string;
    generationMode?: string;
    defaultModel?: string | null;
    apiKey?: string | null;
    authorization?: unknown;
  },
  hasApiKeyInput: boolean,
  preferences: OpenRouterModelPreferences | undefined,
): string[] {
  const revoked = new Set<string>();
  if (profileBindingChanged(existing, patch, hasApiKeyInput) && existing.defaultModel) {
    revoked.add(existing.defaultModel);
  }
  if (preferences !== undefined) {
    for (const model of openRouterBindingChangedModels(existing.openRouterModelPreferences, preferences)) {
      revoked.add(model);
    }
  }
  return [...revoked];
}

function mergeOpenRouterPreferences(current: ProviderProfile | null, input: OpenRouterModelPreferences | undefined, route: { endpoint: string; providerPreset: string; generationMode: string; authorization: { authKind: string } }): OpenRouterModelPreferences | undefined {
  if (input === undefined) return undefined;
  const parsed = openRouterModelPreferencesSchema.safeParse(input);
  if (!parsed.success) throw validation("Invalid OpenRouter model preferences.");
  const url = tryParseUrl(normalizeOpenAiCompatibleBaseUrl(route.endpoint));
  if (!isOpenRouterEndpoint(route.endpoint) || !url || url.protocol !== "https:" || url.hostname !== "openrouter.ai"
    || url.port || url.username || url.password || url.search || url.hash || url.pathname !== "/api/v1"
    || normalizeProviderType(route.providerPreset) !== PROVIDER_TYPE.openaiCompat
    || route.generationMode !== GENERATION_MODE.chat || route.authorization.authKind !== PROVIDER_AUTH_KIND.apiKey) {
    throw validation("OpenRouter model preferences require the official OpenRouter chat endpoint and transport.");
  }
  // A stale model-scoped editor must not undo a quick OFF (Wave 6 item 3).
  // Only an explicit warming intent can change this field.
  const entries = Object.fromEntries(Object.entries(parsed.data).map(([model, entry]) => {
    const { warmingEnabled: _ignored, ...rest } = entry;
    const saved = current?.openRouterModelPreferences?.[model];
    // An explicitly empty entry resets the model; sparse fields (e.g. cadence) do not.
    const merged = Object.keys(entry).length ? { ...saved, ...rest } : {};
    return [model, { ...merged, ...(saved?.warmingEnabled !== undefined ? { warmingEnabled: saved.warmingEnabled } : {}) }];
  }));
  return { ...current?.openRouterModelPreferences, ...entries };
}

export function createProviderProfileService(providers: ProviderStore, proxies: ProxyStore, events?: EventBus, oauth?: ProviderPlanMetadata,
  revokeWarming?: (profileId: string, model: string) => void): ProviderProfileService {
  // Validation of the effective route and its write must not interleave with a second route edit.
  let routeWriteTail = Promise.resolve();
  function serializeRouteWrite<T>(write: () => Promise<T>): Promise<T> {
    const next = routeWriteTail.then(write);
    routeWriteTail = next.then(() => undefined, () => undefined);
    return next;
  }

  /** SO-36: the ONE admission path over the injected consent metadata. An
   *  API-key profile passes untouched; a plan profile needs the caller's
   *  activity cause or — for a background cause — the binding's CURRENT
   *  background consent, read fresh from the SO-12 rows (a revocation stops
   *  the next admission at once). Without the metadata the background cause
   *  fails closed. */
  async function admitProfile(profile: StoredProviderProfileWithAuthorization, cause: ProfileActivityCause): Promise<void> {
    if (typeof cause !== "string") {
      const expected = cause.selectedPlanBinding;
      const auth = profile.authorization;
      if (auth?.authKind !== PROVIDER_AUTH_KIND.chatgptPlan || !samePlanBinding(auth.planBinding, expected)
        || !(await maySelectPlanBinding(expected, oauth))) {
        throw new OpenAiPlanBackgroundDeniedError(expected);
      }
      // Preserve owner admission. Live vault/link readiness stays at transport dispatch.
      await admitOpenAiPlanActivity(auth, "activity");
      return;
    }
    if (profile.authorization?.authKind !== PROVIDER_AUTH_KIND.chatgptPlan) return;
    const readConsent = oauth ? readOpenAiPlanBackgroundConsent(oauth) : undefined;
    await admitOpenAiPlanActivity(profile.authorization, cause, readConsent);
  }

  async function projectProfile(profile: ProviderProfile): Promise<ClientProviderProfileRecord> {
    const auth = profile.authorization;
    if (auth?.authKind !== PROVIDER_AUTH_KIND.chatgptPlan) return toClientProviderProfile(profile);
    const binding = auth.planBinding;
    return binding.kind === PROVIDER_PLAN_BINDING_KIND.local
      ? toClientProviderProfile(profile, { account: await oauth?.getRegistration(binding.accountId) ?? null })
      : toClientProviderProfile(profile, { link: await oauth?.getLink(binding.linkId) ?? null });
  }

  return {
    listProviderProfiles: async () => {
      const profiles = await providers.listAll();
      return Promise.all(profiles.map(async (p) => withCachedModels(providers, await projectProfile(p))));
    },

    reorderProviderProfiles: async (updates) => {
      const profiles = await providers.reorder(updates);
      return Promise.all(profiles.map(async (p) => withCachedModels(providers, await projectProfile(p))));
    },

    saveProviderProfile: (profile) => serializeRouteWrite(async () => {
      const existing = profile.id
        ? await providers.getById(profile.id)
        : null;

      const route = await resolveProfileRoute(existing, profile, oauth);
      const plan = route.authorization.authKind === PROVIDER_AUTH_KIND.chatgptPlan;
      const preferences = mergeOpenRouterPreferences(existing, profile.openRouterModelPreferences, route);
      const proxyPolicy = await resolveProviderProxyPolicy(existing, profile, proxies);

      const hasApiKeyInput = Object.prototype.hasOwnProperty.call(profile, "apiKey");
      const apiKey = hasApiKeyInput
        ? resolveStoredApiKey(profile.apiKey, existing?.apiKey ?? null)
        : (existing?.apiKey ?? null);

      logSendDebug("provider.save", {
        operation: existing ? "update" : "create",
        profileId: profile.id ?? "(new)",
        hasApiKeyInput,
        rawApiKeyProvided: profile.apiKey !== undefined ? (typeof profile.apiKey === "string" ? `string(${profile.apiKey.length}ch)` : typeof profile.apiKey) : "(absent)",
        resolvedApiKeyLength: apiKey?.length ?? 0,
        existingApiKeyLength: existing?.apiKey?.length ?? 0,
        incomingFields: Object.keys(profile).sort().join(","),
      });

      if (existing) {
        const {
          id: _id,
          isActive: _isActive,
          createdAt: _ca,
          updatedAt: _ua,
          ...profilePatch
        } = profile;
        const patch = {
          ...profilePatch,
          ...(preferences !== undefined ? { openRouterModelPreferences: preferences } : {}),
          ...(plan ? route : {}),
          proxyMode: proxyPolicy.proxyMode,
          proxyId: proxyPolicy.proxyId,
        };
        logSendDebug("provider.save.updateData", {
          profileId: existing.id,
          updateDataApiKeyLength: typeof patch.apiKey === "string" ? patch.apiKey.length : `(type: ${typeof patch.apiKey})`,
          updateDataFields: Object.keys(patch).filter(k => (patch as Record<string, unknown>)[k] !== undefined).sort().join(","),
        });
        await providers.update(existing.id, patch);
        for (const model of collectWarmingRevocations(existing, patch, hasApiKeyInput, preferences)) {
          revokeWarming?.(existing.id, model);
        }
        const updated = (await providers.getById(existing.id))!;
        logSendDebug("provider.save.afterDb", {
          profileId: updated.id,
          dbApiKeyLength: updated.apiKey?.length ?? 0,
        });
        emitProfileChanged(events, updated.id, PROVIDER_PROFILE_CHANGE_KIND.upsert, existing, updated);
        return projectProfile(updated);
      }

      logSendDebug("provider.save.create", {
        name: profile.name ?? "New Provider",
        providerPreset: profile.providerPreset ?? "openai",
        apiKeyLength: apiKey?.length ?? 0,
      });
      const created = await providers.create({
        name: profile.name ?? "New Provider",
        ...route,
        openRouterModelPreferences: preferences,
        bindPerModel: profile.bindPerModel,
        apiKey,
        defaultModel: profile.defaultModel,
        visionModel: profile.visionModel,
        contextBudget: profile.contextBudget,
        tokenPadding: profile.tokenPadding,
        temperature: profile.temperature,
        topP: profile.topP,
        minP: profile.minP,
        topK: profile.topK,
        topA: profile.topA,
        typicalP: profile.typicalP,
        tfsZ: profile.tfsZ,
        adaptiveTarget: profile.adaptiveTarget,
        adaptiveDecay: profile.adaptiveDecay,
        dynatempRange: profile.dynatempRange,
        dynatempExponent: profile.dynatempExponent,
        topNSigma: profile.topNSigma,
        smoothingFactor: profile.smoothingFactor,
        repeatLastN: profile.repeatLastN,
        mirostat: profile.mirostat,
        mirostatTau: profile.mirostatTau,
        mirostatEta: profile.mirostatEta,
        dryMultiplier: profile.dryMultiplier,
        dryBase: profile.dryBase,
        dryAllowedLength: profile.dryAllowedLength,
        dryPenaltyLastN: profile.dryPenaltyLastN,
        drySequenceBreakers: profile.drySequenceBreakers,
        bannedStrings: profile.bannedStrings,
        xtcThreshold: profile.xtcThreshold,
        xtcProbability: profile.xtcProbability,
        frequencyPenalty: profile.frequencyPenalty,
        presencePenalty: profile.presencePenalty,
        repetitionPenalty: profile.repetitionPenalty,
        unifiedLinear: profile.unifiedLinear,
        unifiedQuad: profile.unifiedQuad,
        unifiedConf: profile.unifiedConf,
        repetitionPenaltySlope: profile.repetitionPenaltySlope,
        phraseRepPen: profile.phraseRepPen,
        thinkingMode: profile.thinkingMode,
        maxTokens: profile.maxTokens,
        stopSequences: profile.stopSequences,
        seed: profile.seed,
        reasoningEffort: profile.reasoningEffort,
        showReasoning: profile.showReasoning,
        streamResponse: profile.streamResponse,
        customSamplers: profile.customSamplers,
        proxyMode: proxyPolicy.proxyMode,
        proxyId: proxyPolicy.proxyId,
      });
      logSendDebug("provider.save.created", {
        profileId: created.id,
        dbApiKeyLength: created.apiKey?.length ?? 0,
      });
      emitProfileChanged(events, created.id, PROVIDER_PROFILE_CHANGE_KIND.upsert, null, null);
      return projectProfile(created);
    }),

    deleteProviderProfile: async (id) => {
      try {
        const existing = await providers.getById(id);
        await providers.delete(id);
        if (existing?.defaultModel) revokeWarming?.(id, existing.defaultModel);
        emitProfileChanged(events, id, PROVIDER_PROFILE_CHANGE_KIND.delete, null, null);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/not found/i.test(message)) {
          throw notFound("ProviderProfile", message);
        }
        throw error;
      }
    },

    activateProviderProfile: (id) => serializeRouteWrite(async () => {
      const target = await providers.getById(id);
      if (!target) throw notFound("ProviderProfile", `Provider profile '${id}' was not found.`);
      const catalog = getActiveOpenAiPlanCatalog();
      if (catalog && target.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan) {
        await requireReadyPlanBinding(target.authorization.planBinding, catalog);
      } else {
        assertApiKeyTransportAvailable(target);
      }
      const previous = await providers.getActive();
      try {
        await providers.activate(id);
        if (previous && previous.id !== id && previous.defaultModel) revokeWarming?.(previous.id, previous.defaultModel);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/not found/i.test(message)) {
          throw notFound("ProviderProfile", message);
        }
        throw error;
      }
      const profile = await providers.getById(id);
      if (!profile) {
        throw notFound("ProviderProfile", `Provider profile '${id}' was not found after activation.`);
      }
      return projectProfile(profile);
    }),

    resolveActiveProviderProfile: async () => {
      const profile = await providers.getActive();
      if (profile) {
        logSendDebug("provider.resolveActive", {
          profileId: profile.id,
          name: profile.name,
          providerPreset: profile.providerPreset,
          apiKeyLength: profile.apiKey?.length ?? 0,
          defaultModel: profile.defaultModel,
        });
      } else {
        logSendDebug("provider.resolveActive", { profileId: null });
      }
      return profile;
    },

    updateProviderProfile: (id, patch) => serializeRouteWrite(async () => {
      const existing = await providers.getById(id);
      if (!existing) {
        throw notFound("ProviderProfile", `Provider profile '${id}' was not found.`);
      }
      const route = await resolveProfileRoute(existing, patch, oauth);
      const plan = route.authorization.authKind === PROVIDER_AUTH_KIND.chatgptPlan;
      const { openRouterWarmingIntent, ...profilePatch } = patch;
      let preferences = mergeOpenRouterPreferences(existing, patch.openRouterModelPreferences, route);
      if (openRouterWarmingIntent) {
        const { model, warmingEnabled } = openRouterWarmingIntent;
        const entry = { ...(preferences ?? existing.openRouterModelPreferences)?.[model], warmingEnabled };
        const checked = openRouterModelPreferencesSchema.safeParse({ [model]: entry });
        if (!checked.success || !model || (warmingEnabled && !entry.routeTag)) throw validation("Invalid OpenRouter warming intent.");
        // Validate the effective route only: the generic merge result is discarded because it strips warmingEnabled.
        mergeOpenRouterPreferences(existing, checked.data, route);
        preferences = { ...existing.openRouterModelPreferences, ...preferences, [model]: entry };
      }
      const proxyPolicy = await resolveProviderProxyPolicy(existing, patch, proxies);
      const hasApiKeyInput = Object.prototype.hasOwnProperty.call(patch, "apiKey");
      const apiKey = hasApiKeyInput
        ? resolveStoredApiKey(patch.apiKey, existing.apiKey ?? null)
        : (existing.apiKey ?? null);

      logSendDebug("provider.update", {
        profileId: id,
        hasApiKeyInput,
        rawApiKeyProvided: patch.apiKey !== undefined ? (typeof patch.apiKey === "string" ? `string(${patch.apiKey.length}ch)` : typeof patch.apiKey) : "(absent)",
        resolvedApiKeyLength: apiKey?.length ?? 0,
        existingApiKeyLength: existing.apiKey?.length ?? 0,
        patchFields: Object.keys(patch).sort().join(","),
        existingVisionModel: existing.visionModel,
        patchVisionModel: patch.visionModel,
      });

      const updateData = {
        ...profilePatch,
        ...(preferences !== undefined ? { openRouterModelPreferences: preferences } : {}),
        ...(plan ? route : {}),
        proxyMode: proxyPolicy.proxyMode,
        proxyId: proxyPolicy.proxyId,
      };
      if (hasApiKeyInput) updateData.apiKey = apiKey;

      logSendDebug("provider.update.data", {
        profileId: id,
        updateDataApiKeyLength: typeof updateData.apiKey === "string" ? updateData.apiKey.length : `(type: ${typeof updateData.apiKey})`,
        updateDataFields: Object.keys(updateData).filter(k => updateData[k as keyof typeof updateData] !== undefined).sort().join(","),
        updateDataVisionModel: updateData.visionModel,
      });

      await providers.update(id, updateData);
      if (openRouterWarmingIntent) {
        if (existing.defaultModel) revokeWarming?.(id, existing.defaultModel);
        if (openRouterWarmingIntent.warmingEnabled === false && openRouterWarmingIntent.model !== existing.defaultModel) {
          revokeWarming?.(id, openRouterWarmingIntent.model);
        }
      } else {
        for (const model of collectWarmingRevocations(existing, patch, hasApiKeyInput, preferences)) {
          revokeWarming?.(id, model);
        }
      }

      const updated = (await providers.getById(id))!;
      logSendDebug("provider.update.afterDb", {
        profileId: id,
        dbApiKeyLength: updated.apiKey?.length ?? 0,
        dbVisionModel: updated.visionModel,
      });
      emitProfileChanged(events, id, PROVIDER_PROFILE_CHANGE_KIND.upsert, existing, updated);
      return projectProfile(updated);
    }),

    getProviderProfile: async (id) => {
      const profile = await providers.getById(id);
      if (profile) assertApiKeyTransportAvailable(profile);
      return profile;
    },

    getProviderProfileForQuota: async (id) => {
      const profile = await providers.getById(id);
      return profile?.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan ? null : profile;
    },

    getProviderProfileForActivity: async (id, cause) => {
      const profile = await providers.getById(id);
      if (profile === null) return null;
      await admitProfile(profile, cause);
      return profile;
    },

    admitProfileActivity: async (profile, cause) => {
      await admitProfile(profile, cause);
      return profile;
    },

    getProviderProfileForClient: async (id) => {
      const profile = await providers.getById(id);
      if (!profile) return null;
      return withCachedModels(providers, await projectProfile(profile));
    },

    getCachedProviderModels: async (providerProfileId) => {
      const models = await providers.getCachedModels(providerProfileId);
      if (!models || models.length === 0) return null;
      return {
        models: models.map((m) => ({
          id: m.modelSlug,
          label: m.modelName,
          ...(m.contextLength != null ? { contextLength: m.contextLength } : {}),
          ...(m.capabilities ? { capabilities: m.capabilities } : {}),
        })),
        cachedAt: models[0]?.fetchedAt ?? new Date().toISOString(),
      };
    },

    setCachedProviderModels: async (providerProfileId, models) => {
      await providers.saveCachedModels(providerProfileId, models.map((m) => ({
        modelSlug: m.id,
        modelName: m.label,
        contextLength: m.contextLength,
        capabilities: m.capabilities,
      })));
      return {
        models,
        cachedAt: new Date().toISOString(),
      };
    },

    listFavoriteProviderModels: async (providerProfileId, scope) => {
      const profile = await providers.getById(providerProfileId);
      if (!profile) {
        throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
      }
      const favorites = await providers.listFavoriteModels(providerProfileId, scope);
      return favorites.map(toFavoriteProviderModelRecord);
    },

    addFavoriteProviderModel: async (providerProfileId, model) => {
      const profile = await providers.getById(providerProfileId);
      if (!profile) {
        throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
      }
      const saved = await providers.addFavoriteModel(providerProfileId, model.scope, model);
      return toFavoriteProviderModelRecord(saved);
    },

    removeFavoriteProviderModel: async (providerProfileId, body) => {
      const profile = await providers.getById(providerProfileId);
      if (!profile) {
        throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
      }
      await providers.removeFavoriteModel(providerProfileId, body.scope, body.modelId);
    },

    listProviderModelSettings: async (providerProfileId) => {
      const profile = await providers.getById(providerProfileId);
      if (!profile) {
        throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
      }
      const rows = await providers.listModelSettings(providerProfileId);
      return rows.map(toModelSettingsRecord);
    },

    getProviderModelSettings: async (providerProfileId, modelId) => {
      const profile = await providers.getById(providerProfileId);
      if (!profile) {
        throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
      }
      const row = await providers.getModelSettings(providerProfileId, modelId);
      return row ? toModelSettingsRecord(row) : null;
    },

    upsertProviderModelSettings: async (providerProfileId, modelId, settings) => {
      const profile = await providers.getById(providerProfileId);
      if (!profile) {
        throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
      }
      const saved = await providers.upsertModelSettings(providerProfileId, modelId, settings);
      return toModelSettingsRecord(saved);
    },

    deleteProviderModelSettings: async (providerProfileId, modelId) => {
      const profile = await providers.getById(providerProfileId);
      if (!profile) {
        throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
      }
      await providers.deleteModelSettings(providerProfileId, modelId);
    },
  };
}

/** Map a store favorite row to its wire DTO. */
function toFavoriteProviderModelRecord(row: {
  id: string;
  providerProfileId: string;
  modelId: string;
  scope: ModelFavoriteScope;
  label: string | null;
  contextLength: number | null;
  createdAt: string;
}): FavoriteProviderModelRecord {
  return {
    id: row.id,
    providerProfileId: row.providerProfileId,
    modelId: row.modelId,
    scope: row.scope,
    label: row.label,
    contextLength: row.contextLength,
    createdAt: row.createdAt,
  };
}

/** Map a store `ProviderModelSettings` row to its DTO. */
function toModelSettingsRecord(row: {
  id: string;
  providerProfileId: string;
  modelId: string;
  settings: ModelSettingsOverlay;
  createdAt: string;
  updatedAt: string;
}): ProviderModelSettingsRecord {
  return {
    id: row.id,
    providerProfileId: row.providerProfileId,
    modelId: row.modelId,
    settings: row.settings,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
