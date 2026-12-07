import { COAUTHOR_TRANSPORT, GENERATION_MODE, PROVIDER_AUTH_KIND, PROVIDER_PROFILE_GENERATION_DEFAULTS, resolveProviderAuthorization, type CoauthorTransport, type GenerationMode, type OpenRouterModelPreferences, type ProviderAuthorization, type StoredProviderProfileWithAuthorization, type ProviderProxyMode, type ModelFavoriteScope, type ModelSettingsOverlay, type ProviderGenerationFormat, type PhraseRepPen, type ThinkingMode } from '@vibe-tavern/domain';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { ModelCapabilities } from '@vibe-tavern/domain';
import { providerProfiles, cachedModels, providerModelFavorites, providerModelSettings } from '../db-schema.js';
import type { AppDb } from '../db-connection.js';
import { resolveStoreRuntime, type StoreClock, type StoreIdGenerator } from '../persistence.js';
import { mapCachedModelRow, type CachedModel } from './provider-cache-row.js';
import { authorizationColumns, readAuthorization } from './provider-oauth-store.js';
import { generateKeyRevision, parseOpenRouterModelPreferences, serializeOpenRouterModelPreferences, stripOpenRouterWarmingOptIn, updateProviderWithCredentialCheck } from './provider-openrouter-storage.js';

export type { CachedModel } from './provider-cache-row.js';

/** Safe JSON parse that returns [] on missing/invalid data (handles pre-migration state). */
function safeParseJson<T>(value: string | null | undefined): T {
  if (!value) return [] as T;
  try { return JSON.parse(value) as T; }
  catch { return [] as T; }
}

// ─── Return types ─────────────────────────────────────────────────────────────

/** Store-level profile with non-secret authorization and the persisted RP list order. */
/** Store-level profile with non-secret authorization, persisted RP list order, and server-internal OpenRouter metadata. */
export type ProviderProfile = StoredProviderProfileWithAuthorization & {
  sortOrder?: number;
  openRouterModelPreferences?: OpenRouterModelPreferences;
  keyRevision?: string;
};

export interface FavoriteModel {
  id: string;
  providerProfileId: string;
  modelId: string;
  scope: ModelFavoriteScope;
  label: string | null;
  contextLength: number | null;
  createdAt: string;
}

/** Per-model settings overlay row. `settings` is the parsed {@link ModelSettingsOverlay};
 *  absent fields mean "inherit the profile base" (see resolveEffectiveSettings). */
export interface ProviderModelSettings {
  id: string;
  providerProfileId: string;
  modelId: string;
  settings: ModelSettingsOverlay;
  createdAt: string;
  updatedAt: string;
}

// ─── Input types ──────────────────────────────────────────────────────────────

export interface CreateProviderData {
  name: string;
  providerPreset: string;
  coauthorTransport?: CoauthorTransport;
  /** Generation mode (LS-2a) — see StoredProviderProfileRecord. Defaults to 'chat'. */
  generationMode?: GenerationMode;
  endpoint: string;
  apiKey?: string | null;
  authorization?: ProviderAuthorization;
  defaultModel?: string | null;
  contextBudget?: number | null;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  topA?: number;
  typicalP?: number;
  tfsZ?: number;
  adaptiveTarget?: number;
  adaptiveDecay?: number;
  dynatempRange?: number;
  dynatempExponent?: number;
  topNSigma?: number;
  smoothingFactor?: number;
  repeatLastN?: number;
  mirostat?: number;
  mirostatTau?: number;
  mirostatEta?: number;
  dryMultiplier?: number;
  dryBase?: number;
  dryAllowedLength?: number;
  dryPenaltyLastN?: number;
  drySequenceBreakers?: string[];
  xtcThreshold?: number;
  xtcProbability?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  repetitionPenalty?: number;
  unifiedLinear?: number;
  unifiedQuad?: number;
  unifiedConf?: number;
  repetitionPenaltySlope?: number;
  phraseRepPen?: PhraseRepPen;
  thinkingMode?: ThinkingMode;
  stopSequences?: string[];
  bannedStrings?: string[];
  logitBias?: Array<{ tokenId: number; bias: number; text?: string; sourceText?: string; model?: string }>;
  seed?: string | null;
  reasoningEffort?: string;
  showReasoning?: boolean;
  streamResponse?: boolean;
  customSamplers?: boolean;
  pinContextBudget?: boolean;
  /** Token padding (LS-1d) — see StoredProviderProfileRecord. */
  tokenPadding?: number;
  /** Per-model binding toggle — when true, sampler/context edits route to a per-model overlay. */
  bindPerModel?: boolean;
  /** Sparse per-model OpenRouter preferences; independent of bindPerModel and sampler overlays. */
  openRouterModelPreferences?: OpenRouterModelPreferences;
  /** Model-list display prefs (MODEL_LIST_FILTERS) — pure UI, no backend logic. */
  modelFreeOnly?: boolean;
  modelGroupByOwner?: boolean;
  /** Optional vision model for image description fallback. */
  visionModel?: string | null;
  /** Last-applied sampler set (LOCAL_SUPPORT_PLAN LS-5a). Nullable — null clears the pointer ("no set"). */
  samplerSetId?: string | null;
  /** LS-10: the provider-side generation format (the format block). Nullable — null clears back to the preset fallback. */
  generationFormat?: ProviderGenerationFormat | null;
  /** Per-provider proxy selection policy. */
  proxyMode?: ProviderProxyMode;
  proxyId?: string | null;
}

export type UpdateProviderData = Partial<CreateProviderData>;

export interface CachedModelData {
  modelSlug: string;
  modelName: string;
  contextLength?: number | null;
  capabilities?: ModelCapabilities;
}

export interface FavoriteModelData {
  modelId: string;
  label?: string | null;
  contextLength?: number | null;
}

// ─── Store ────────────────────────────────────────────────────────────────────

export class ProviderStore {
  private readonly db: AppDb;
  private readonly clock: StoreClock;
  private readonly idGen: StoreIdGenerator;

  constructor(db: AppDb, options?: { clock?: StoreClock; idGenerator?: StoreIdGenerator }) {
    this.db = db;
    const runtime = resolveStoreRuntime(options);
    this.clock = runtime.clock;
    this.idGen = runtime.idGenerator;
  }

  // ─── Read operations ───────────────────────────────────────────────────────

  async getById(id: string): Promise<ProviderProfile | null> {
    const row = await this.db.select().from(providerProfiles).where(eq(providerProfiles.id, id)).get();
    return row ? this.mapRow(row) : null;
  }

  async listAll(): Promise<ProviderProfile[]> {
    const rows = await this.db.select().from(providerProfiles).orderBy(asc(providerProfiles.sortOrder), asc(providerProfiles.createdAt)).all();
    return rows.map((row) => this.mapRow(row));
  }

  async getActive(): Promise<ProviderProfile | null> {
    const row = await this.db.select().from(providerProfiles).where(eq(providerProfiles.isActive, 1)).get();
    return row ? this.mapRow(row) : null;
  }

  // ─── Write operations ──────────────────────────────────────────────────────

  async create(data: CreateProviderData): Promise<ProviderProfile> {
    const id = this.idGen.next('prov');
    const now = this.clock.now();

    // Append at end: sort_order = current max + 1 (see PromptPresetStore.create).
    const maxRow = await this.db
      .select({ maxSort: sql<number>`COALESCE(MAX(${providerProfiles.sortOrder}), -1)` })
      .from(providerProfiles)
      .get();
    const nextSortOrder = (maxRow?.maxSort ?? -1) + 1;

    const [row] = await this.db
      .insert(providerProfiles)
      .values({
        id,
        name: data.name,
        sortOrder: nextSortOrder,
        providerPreset: data.providerPreset,
        coauthorTransport: data.coauthorTransport ?? COAUTHOR_TRANSPORT.chatCompletions,
        generationMode: data.generationMode ?? GENERATION_MODE.chat,
        endpoint: data.endpoint,
        apiKey: data.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan ? null : (data.apiKey ?? null),
        ...authorizationColumns(resolveProviderAuthorization(data.authorization)),
        keyRevision: generateKeyRevision(),
        defaultModel: data.defaultModel ?? null,
        contextBudget: data.contextBudget ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.contextBudget,
        maxTokens: data.maxTokens ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.maxTokens,
        temperature: data.temperature ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.temperature,
        topP: data.topP ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.topP,
        topK: data.topK ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.topK,
        minP: data.minP ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.minP,
        topA: data.topA ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.topA,
        typicalP: data.typicalP ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.typicalP,
        tfsZ: data.tfsZ ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.tfsZ,
        adaptiveTarget: data.adaptiveTarget ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.adaptiveTarget,
        adaptiveDecay: data.adaptiveDecay ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.adaptiveDecay,
        dynatempRange: data.dynatempRange ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.dynatempRange,
        dynatempExponent: data.dynatempExponent ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.dynatempExponent,
        topNSigma: data.topNSigma ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.topNSigma,
        smoothingFactor: data.smoothingFactor ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.smoothingFactor,
        repeatLastN: data.repeatLastN ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.repeatLastN,
        mirostat: data.mirostat ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.mirostat,
        mirostatTau: data.mirostatTau ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.mirostatTau,
        mirostatEta: data.mirostatEta ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.mirostatEta,
        dryMultiplier: data.dryMultiplier ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.dryMultiplier,
        dryBase: data.dryBase ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.dryBase,
        dryAllowedLength: data.dryAllowedLength ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.dryAllowedLength,
        dryPenaltyLastN: data.dryPenaltyLastN ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.dryPenaltyLastN,
        drySequenceBreakersJson: data.drySequenceBreakers?.length ? JSON.stringify(data.drySequenceBreakers) : null,
        xtcThreshold: data.xtcThreshold ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.xtcThreshold,
        xtcProbability: data.xtcProbability ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.xtcProbability,
        frequencyPenalty: data.frequencyPenalty ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.frequencyPenalty,
        presencePenalty: data.presencePenalty ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.presencePenalty,
        repetitionPenalty: data.repetitionPenalty ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.repetitionPenalty,
        unifiedLinear: data.unifiedLinear ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.unifiedLinear,
        unifiedQuad: data.unifiedQuad ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.unifiedQuad,
        unifiedConf: data.unifiedConf ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.unifiedConf,
        repetitionPenaltySlope: data.repetitionPenaltySlope ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.repetitionPenaltySlope,
        phraseRepPen: data.phraseRepPen ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.phraseRepPen,
        thinkingMode: data.thinkingMode ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.thinkingMode,
        stopSequencesJson: data.stopSequences ? JSON.stringify(data.stopSequences) : null,
        bannedStringsJson: data.bannedStrings?.length ? JSON.stringify(data.bannedStrings) : null,
        logitBiasJson: data.logitBias?.length ? JSON.stringify(data.logitBias) : null,
        seed: data.seed ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.seed,
        reasoningEffort: data.reasoningEffort ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.reasoningEffort,
        showReasoning: data.showReasoning ? 1 : 0,
        streamResponse: data.streamResponse !== undefined ? (data.streamResponse ? 1 : 0) : (PROVIDER_PROFILE_GENERATION_DEFAULTS.streamResponse ? 1 : 0),
        customSamplers: data.customSamplers ? 1 : 0,
        pinContextBudget: data.pinContextBudget ?? PROVIDER_PROFILE_GENERATION_DEFAULTS.pinContextBudget,
        tokenPadding: data.tokenPadding ?? 0,
        bindPerModel: data.bindPerModel ?? false,
        openRouterModelPreferencesJson: data.openRouterModelPreferences !== undefined ? serializeOpenRouterModelPreferences(data.openRouterModelPreferences) : '{}',
        modelFreeOnly: data.modelFreeOnly ?? false,
        modelGroupByOwner: data.modelGroupByOwner ?? false,
        proxyMode: data.proxyMode ?? 'inherit',
        proxyId: data.proxyId ?? null,
        visionModel: data.visionModel ?? null,
        samplerSetId: data.samplerSetId ?? null,
        generationFormatJson: data.generationFormat ? JSON.stringify(data.generationFormat) : '',
        isActive: 0,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return this.mapRow(row!);
  }

  async update(id: string, data: UpdateProviderData): Promise<ProviderProfile> {
    const now = this.clock.now();

    const values: Partial<typeof providerProfiles.$inferInsert> = { updatedAt: now };

    if (data.name !== undefined) values.name = data.name;
    if (data.providerPreset !== undefined) values.providerPreset = data.providerPreset;
    if (data.coauthorTransport !== undefined) values.coauthorTransport = data.coauthorTransport;
    if (data.generationMode !== undefined) values.generationMode = data.generationMode;
    if (data.endpoint !== undefined) values.endpoint = data.endpoint;
    if (data.authorization !== undefined) Object.assign(values, authorizationColumns(data.authorization));
    if (data.defaultModel !== undefined) values.defaultModel = data.defaultModel;
    if (data.contextBudget !== undefined) values.contextBudget = data.contextBudget;
    if (data.maxTokens !== undefined) values.maxTokens = data.maxTokens;
    if (data.temperature !== undefined) values.temperature = data.temperature;
    if (data.topP !== undefined) values.topP = data.topP;
    if (data.topK !== undefined) values.topK = data.topK;
    if (data.minP !== undefined) values.minP = data.minP;
    if (data.topA !== undefined) values.topA = data.topA;
    if (data.typicalP !== undefined) values.typicalP = data.typicalP;
    if (data.tfsZ !== undefined) values.tfsZ = data.tfsZ;
    if (data.adaptiveTarget !== undefined) values.adaptiveTarget = data.adaptiveTarget;
    if (data.adaptiveDecay !== undefined) values.adaptiveDecay = data.adaptiveDecay;
    if (data.dynatempRange !== undefined) values.dynatempRange = data.dynatempRange;
    if (data.dynatempExponent !== undefined) values.dynatempExponent = data.dynatempExponent;
    if (data.topNSigma !== undefined) values.topNSigma = data.topNSigma;
    if (data.smoothingFactor !== undefined) values.smoothingFactor = data.smoothingFactor;
    if (data.repeatLastN !== undefined) values.repeatLastN = data.repeatLastN;
    if (data.mirostat !== undefined) values.mirostat = data.mirostat;
    if (data.mirostatTau !== undefined) values.mirostatTau = data.mirostatTau;
    if (data.mirostatEta !== undefined) values.mirostatEta = data.mirostatEta;
    if (data.dryMultiplier !== undefined) values.dryMultiplier = data.dryMultiplier;
    if (data.dryBase !== undefined) values.dryBase = data.dryBase;
    if (data.dryAllowedLength !== undefined) values.dryAllowedLength = data.dryAllowedLength;
    if (data.dryPenaltyLastN !== undefined) values.dryPenaltyLastN = data.dryPenaltyLastN;
    if (data.drySequenceBreakers !== undefined) values.drySequenceBreakersJson = data.drySequenceBreakers.length ? JSON.stringify(data.drySequenceBreakers) : null;
    if (data.xtcThreshold !== undefined) values.xtcThreshold = data.xtcThreshold;
    if (data.xtcProbability !== undefined) values.xtcProbability = data.xtcProbability;
    if (data.frequencyPenalty !== undefined) values.frequencyPenalty = data.frequencyPenalty;
    if (data.presencePenalty !== undefined) values.presencePenalty = data.presencePenalty;
    if (data.repetitionPenalty !== undefined) values.repetitionPenalty = data.repetitionPenalty;
    if (data.unifiedLinear !== undefined) values.unifiedLinear = data.unifiedLinear;
    if (data.unifiedQuad !== undefined) values.unifiedQuad = data.unifiedQuad;
    if (data.unifiedConf !== undefined) values.unifiedConf = data.unifiedConf;
    if (data.repetitionPenaltySlope !== undefined) values.repetitionPenaltySlope = data.repetitionPenaltySlope;
    if (data.phraseRepPen !== undefined) values.phraseRepPen = data.phraseRepPen;
    if (data.thinkingMode !== undefined) values.thinkingMode = data.thinkingMode;
    if (data.stopSequences !== undefined) values.stopSequencesJson = JSON.stringify(data.stopSequences);
    if (data.bannedStrings !== undefined) values.bannedStringsJson = data.bannedStrings.length ? JSON.stringify(data.bannedStrings) : null;
    if (data.logitBias !== undefined) values.logitBiasJson = data.logitBias.length ? JSON.stringify(data.logitBias) : null;
    if (data.seed !== undefined) values.seed = data.seed;
    if (data.reasoningEffort !== undefined) values.reasoningEffort = data.reasoningEffort;
    if (data.showReasoning !== undefined) values.showReasoning = data.showReasoning ? 1 : 0;
    if (data.streamResponse !== undefined) values.streamResponse = data.streamResponse ? 1 : 0;
    if (data.customSamplers !== undefined) values.customSamplers = data.customSamplers ? 1 : 0;
    if (data.pinContextBudget !== undefined) values.pinContextBudget = data.pinContextBudget;
    if (data.tokenPadding !== undefined) values.tokenPadding = data.tokenPadding;
    if (data.bindPerModel !== undefined) values.bindPerModel = data.bindPerModel;
    if (data.openRouterModelPreferences !== undefined) values.openRouterModelPreferencesJson = serializeOpenRouterModelPreferences(data.openRouterModelPreferences);
    if (data.modelFreeOnly !== undefined) values.modelFreeOnly = data.modelFreeOnly;
    if (data.modelGroupByOwner !== undefined) values.modelGroupByOwner = data.modelGroupByOwner;
    if (data.proxyMode !== undefined) values.proxyMode = data.proxyMode;
    if (data.proxyId !== undefined) values.proxyId = data.proxyId;
    if (data.visionModel !== undefined) values.visionModel = data.visionModel ?? null;
    if (data.samplerSetId !== undefined) values.samplerSetId = data.samplerSetId ?? null;
    if (data.generationFormat !== undefined) values.generationFormatJson = data.generationFormat ? JSON.stringify(data.generationFormat) : '';

    // A previously saved API key remains dormant during plan use; rotate keyRevision only on real credential changes.
    if (data.apiKey !== undefined || data.authorization !== undefined) {
      return this.mapRow(updateProviderWithCredentialCheck(this.db, id, values, { apiKey: data.apiKey, authorization: data.authorization }));
    }
    // Fast path: no credential fields supplied, so keyRevision stays untouched.
    const [row] = await this.db
      .update(providerProfiles)
      .set(values)
      .where(eq(providerProfiles.id, id))
      .returning();

    if (!row) {
      throw new Error(`ProviderProfile '${id}' not found after update`);
    }
    return this.mapRow(row);
  }

  async delete(id: string): Promise<void> {
    await this.db.delete(providerProfiles).where(eq(providerProfiles.id, id)).run();
  }

  /** Null out `sampler_set_id` on every profile pointing at the given set
   *  (LOCAL_SUPPORT_PLAN LS-5e): the sampler-set delete path clears dangling
   *  references BEFORE removing the set row (plain column, no FK — see the
   *  samplerSetId comment in db-schema). Idempotent. */
  async clearSamplerSetReference(setId: string): Promise<void> {
    await this.db.update(providerProfiles)
      .set({ samplerSetId: null })
      .where(eq(providerProfiles.samplerSetId, setId))
      .run();
  }

  async activate(id: string): Promise<void> {
    // Synchronous callback (ASYNC_TRANSACTION_AUDIT step 4): drizzle-orm 0.38.4
    // + bun:sqlite commits at the end of the callback's synchronous prefix, so
    // an async callback's post-await throw is never rolled back. Keeping this
    // synchronous means a throw rolls the whole tx back.
    //
    // Validate the target BEFORE clearing the old active flag: a stale id
    // would otherwise update zero rows on the second statement without
    // throwing — silently leaving NO provider active (the old flag already
    // cleared by the first statement). Checking inside the tx means a stale
    // id throws before any write runs, so the currently-active provider is
    // preserved. (provider-profile-service converts this throw to a 404.)
    this.db.transaction((tx) => {
      const target = tx.select({ id: providerProfiles.id }).from(providerProfiles)
        .where(eq(providerProfiles.id, id)).get();
      if (!target) {
        throw new Error(`ProviderProfile '${id}' not found for activation`);
      }
      tx.update(providerProfiles).set({ isActive: 0 }).run();
      tx.update(providerProfiles).set({ isActive: 1 }).where(eq(providerProfiles.id, id)).run();
    });
  }

  async duplicate(id: string): Promise<ProviderProfile> {
    const original = await this.db.select().from(providerProfiles).where(eq(providerProfiles.id, id)).get();
    if (!original) {
      throw new Error(`ProviderProfile '${id}' not found`);
    }

    const newId = this.idGen.next('prov');
    const now = this.clock.now();

    // Append at end (see create()).
    const maxRow = await this.db
      .select({ maxSort: sql<number>`COALESCE(MAX(${providerProfiles.sortOrder}), -1)` })
      .from(providerProfiles)
      .get();
    const nextSortOrder = (maxRow?.maxSort ?? -1) + 1;

    const [row] = await this.db
      .insert(providerProfiles)
      .values({
        id: newId,
        name: `${original.name} (copy)`,
        sortOrder: nextSortOrder,
        providerPreset: original.providerPreset,
        coauthorTransport: original.coauthorTransport,
        generationMode: original.generationMode,
        endpoint: original.endpoint,
        apiKey: original.authKind === PROVIDER_AUTH_KIND.apiKey ? original.apiKey : null,
        ...authorizationColumns(readAuthorization(original)),
        keyRevision: generateKeyRevision(),
        defaultModel: original.defaultModel,
        contextBudget: original.contextBudget,
        maxTokens: original.maxTokens,
        temperature: original.temperature,
        topP: original.topP,
        topK: original.topK,
        minP: original.minP,
        topA: original.topA,
        typicalP: original.typicalP,
        tfsZ: original.tfsZ,
        adaptiveTarget: original.adaptiveTarget,
        adaptiveDecay: original.adaptiveDecay,
        dynatempRange: original.dynatempRange,
        dynatempExponent: original.dynatempExponent,
        topNSigma: original.topNSigma,
        smoothingFactor: original.smoothingFactor,
        repeatLastN: original.repeatLastN,
        mirostat: original.mirostat,
        mirostatTau: original.mirostatTau,
        mirostatEta: original.mirostatEta,
        dryMultiplier: original.dryMultiplier,
        dryBase: original.dryBase,
        dryAllowedLength: original.dryAllowedLength,
        dryPenaltyLastN: original.dryPenaltyLastN,
        drySequenceBreakersJson: original.drySequenceBreakersJson,
        xtcThreshold: original.xtcThreshold,
        xtcProbability: original.xtcProbability,
        frequencyPenalty: original.frequencyPenalty,
        presencePenalty: original.presencePenalty,
        repetitionPenalty: original.repetitionPenalty,
        unifiedLinear: original.unifiedLinear,
        unifiedQuad: original.unifiedQuad,
        unifiedConf: original.unifiedConf,
        repetitionPenaltySlope: original.repetitionPenaltySlope,
        phraseRepPen: original.phraseRepPen,
        thinkingMode: original.thinkingMode,
        stopSequencesJson: original.stopSequencesJson,
        bannedStringsJson: original.bannedStringsJson,
        logitBiasJson: original.logitBiasJson,
        seed: original.seed,
        reasoningEffort: original.reasoningEffort,
        showReasoning: original.showReasoning,
        streamResponse: original.streamResponse,
        customSamplers: original.customSamplers,
        pinContextBudget: original.pinContextBudget,
        tokenPadding: original.tokenPadding,
        bindPerModel: original.bindPerModel,
        openRouterModelPreferencesJson: serializeOpenRouterModelPreferences(stripOpenRouterWarmingOptIn(parseOpenRouterModelPreferences(original.openRouterModelPreferencesJson))),
        modelFreeOnly: original.modelFreeOnly,
        modelGroupByOwner: original.modelGroupByOwner,
        proxyMode: original.proxyMode,
        proxyId: original.proxyId,
        visionModel: original.visionModel,
        samplerSetId: original.samplerSetId,
        generationFormatJson: original.generationFormatJson,
        isActive: 0,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return this.mapRow(row!);
  }

  async reorder(updates: Array<{ id: string; sortOrder: number }>): Promise<ProviderProfile[]> {
    const now = this.clock.now();
    // Synchronous callback (ASYNC_TRANSACTION_AUDIT step 4): see activate.
    // A failure partway through the reorder rolls the earlier updates back —
    // the prior complete order survives.
    this.db.transaction((tx) => {
      for (const u of updates) {
        tx
          .update(providerProfiles)
          .set({ sortOrder: u.sortOrder, updatedAt: now })
          .where(eq(providerProfiles.id, u.id))
          .run();
      }
    });
    return this.listAll();
  }

  // ─── Cached models ─────────────────────────────────────────────────────────

  async saveCachedModels(providerId: string, models: CachedModelData[]): Promise<void> {
    // Dedup by modelSlug BEFORE the delete: cached_models has a unique index
    // on (provider_profile_id, model_slug), so a duplicate slug in the input
    // would violate it on the bulk insert — AFTER the old cache was already
    // deleted, leaving the provider with no cached models. Normalizing first
    // keeps the replace whole. First occurrence wins.
    const seen = new Set<string>();
    const unique: CachedModelData[] = [];
    for (const m of models) {
      if (seen.has(m.modelSlug)) continue;
      seen.add(m.modelSlug);
      unique.push(m);
    }

    // Synchronous callback (ASYNC_TRANSACTION_AUDIT step 4): see activate.
    // A failure on the bulk insert rolls the delete back too — the prior
    // cached-model set survives instead of being wiped to empty.
    this.db.transaction((tx) => {
      tx.delete(cachedModels).where(eq(cachedModels.providerProfileId, providerId)).run();
      if (unique.length > 0) {
        const values = unique.map((model) => ({
          id: this.idGen.next('cmod'),
          providerProfileId: providerId,
          modelSlug: model.modelSlug,
          modelName: model.modelName,
          contextLength: model.contextLength ?? null,
          capabilitiesJson: JSON.stringify(model.capabilities ?? {}),
          fetchedAt: this.clock.now(),
        }));
        tx.insert(cachedModels).values(values).run();
      }
    });
  }

  async getCachedModels(providerId: string): Promise<CachedModel[]> {
    const rows = await this.db
      .select()
      .from(cachedModels)
      .where(eq(cachedModels.providerProfileId, providerId))
      .all();
    return rows.map(mapCachedModelRow);
  }

  // ─── Favorite models ───────────────────────────────────────────────────────

  async listFavoriteModels(providerId: string, scope: ModelFavoriteScope): Promise<FavoriteModel[]> {
    const rows = await this.db
      .select()
      .from(providerModelFavorites)
      .where(and(
        eq(providerModelFavorites.providerProfileId, providerId),
        eq(providerModelFavorites.scope, scope),
      ))
      .all();
    return rows.map((row) => this.mapFavoriteModelRow(row));
  }

  async addFavoriteModel(providerId: string, scope: ModelFavoriteScope, model: FavoriteModelData): Promise<FavoriteModel> {
    const now = this.clock.now();
    const existing = await this.db
      .select()
      .from(providerModelFavorites)
      .where(and(
        eq(providerModelFavorites.providerProfileId, providerId),
        eq(providerModelFavorites.modelId, model.modelId),
        eq(providerModelFavorites.scope, scope),
      ))
      .get();

    if (existing) {
      const [row] = await this.db
        .update(providerModelFavorites)
        .set({
          label: model.label ?? existing.label,
          contextLength: model.contextLength ?? existing.contextLength,
        })
        .where(eq(providerModelFavorites.id, existing.id))
        .returning();
      return this.mapFavoriteModelRow(row!);
    }

    const [row] = await this.db
      .insert(providerModelFavorites)
      .values({
        id: this.idGen.next('fm'),
        providerProfileId: providerId,
        modelId: model.modelId,
        scope,
        label: model.label ?? null,
        contextLength: model.contextLength ?? null,
        createdAt: now,
      })
      .returning();
    return this.mapFavoriteModelRow(row!);
  }

  async removeFavoriteModel(providerId: string, scope: ModelFavoriteScope, modelId: string): Promise<void> {
    await this.db
      .delete(providerModelFavorites)
      .where(and(
        eq(providerModelFavorites.providerProfileId, providerId),
        eq(providerModelFavorites.modelId, modelId),
        eq(providerModelFavorites.scope, scope),
      ))
      .run();
  }

  // ─── Per-model settings overlay ───────────────────────────────────────────

  /** Parse a stored settingsJson row. Returns `{}` (empty overlay = inherit all base) on missing/invalid JSON. */
  private parseSettingsJson(value: string): ModelSettingsOverlay {
    try {
      const parsed = JSON.parse(value) as unknown;
      return (parsed && typeof parsed === 'object' ? parsed : {}) as ModelSettingsOverlay;
    } catch {
      return {};
    }
  }

  private mapModelSettingsRow(row: typeof providerModelSettings.$inferSelect): ProviderModelSettings {
    return {
      id: row.id,
      providerProfileId: row.providerProfileId,
      modelId: row.modelId,
      settings: this.parseSettingsJson(row.settingsJson),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /** Get a single model's overlay, or `null` if the model has no bound settings yet (inherit base). */
  async getModelSettings(providerId: string, modelId: string): Promise<ProviderModelSettings | null> {
    const row = await this.db
      .select()
      .from(providerModelSettings)
      .where(and(
        eq(providerModelSettings.providerProfileId, providerId),
        eq(providerModelSettings.modelId, modelId),
      ))
      .get();
    return row ? this.mapModelSettingsRow(row) : null;
  }

  /** List every model overlay for a profile (used to populate the binding UI). */
  async listModelSettings(providerId: string): Promise<ProviderModelSettings[]> {
    const rows = await this.db
      .select()
      .from(providerModelSettings)
      .where(eq(providerModelSettings.providerProfileId, providerId))
      .all();
    return rows.map((row) => this.mapModelSettingsRow(row));
  }

  /** Insert or update (upsert) a model's overlay. Idempotent on `(providerId, modelId)`. */
  async upsertModelSettings(providerId: string, modelId: string, settings: ModelSettingsOverlay): Promise<ProviderModelSettings> {
    const now = this.clock.now();
    const settingsJson = JSON.stringify(settings);
    const existing = await this.db
      .select()
      .from(providerModelSettings)
      .where(and(
        eq(providerModelSettings.providerProfileId, providerId),
        eq(providerModelSettings.modelId, modelId),
      ))
      .get();

    if (existing) {
      const [row] = await this.db
        .update(providerModelSettings)
        .set({ settingsJson, updatedAt: now })
        .where(eq(providerModelSettings.id, existing.id))
        .returning();
      return this.mapModelSettingsRow(row!);
    }

    const [row] = await this.db
      .insert(providerModelSettings)
      .values({
        id: this.idGen.next('pms'),
        providerProfileId: providerId,
        modelId,
        settingsJson,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return this.mapModelSettingsRow(row!);
  }

  /** Delete a model's overlay (the model reverts to the profile base). No-op if none exists. */
  async deleteModelSettings(providerId: string, modelId: string): Promise<void> {
    await this.db
      .delete(providerModelSettings)
      .where(and(
        eq(providerModelSettings.providerProfileId, providerId),
        eq(providerModelSettings.modelId, modelId),
      ))
      .run();
  }

  // ─── Row mappers ───────────────────────────────────────────────────────────

  private mapRow(row: typeof providerProfiles.$inferSelect): ProviderProfile {
    const authorization = readAuthorization(row);
    return {
      id: row.id,
      name: row.name,
      sortOrder: row.sortOrder,
      providerPreset: row.providerPreset,
      coauthorTransport: row.coauthorTransport,
      generationMode: row.generationMode,
      endpoint: row.endpoint,
      apiKey: authorization.authKind === PROVIDER_AUTH_KIND.apiKey ? row.apiKey : null,
      authorization,
      keyRevision: row.keyRevision || 'rev_legacy',
      defaultModel: row.defaultModel,
      contextBudget: row.contextBudget,
      pinContextBudget: row.pinContextBudget,
      tokenPadding: row.tokenPadding,
      bindPerModel: row.bindPerModel,
      openRouterModelPreferences: parseOpenRouterModelPreferences(row.openRouterModelPreferencesJson),
      modelFreeOnly: row.modelFreeOnly,
      modelGroupByOwner: row.modelGroupByOwner,
      maxTokens: row.maxTokens,
      temperature: row.temperature,
      topP: row.topP,
      topK: row.topK,
      minP: row.minP,
      topA: row.topA,
      typicalP: row.typicalP,
      tfsZ: row.tfsZ,
      adaptiveTarget: row.adaptiveTarget,
      adaptiveDecay: row.adaptiveDecay,
      dynatempRange: row.dynatempRange,
      dynatempExponent: row.dynatempExponent,
      topNSigma: row.topNSigma,
      smoothingFactor: row.smoothingFactor,
      repeatLastN: row.repeatLastN,
      mirostat: row.mirostat,
      mirostatTau: row.mirostatTau,
      mirostatEta: row.mirostatEta,
      dryMultiplier: row.dryMultiplier,
      dryBase: row.dryBase,
      dryAllowedLength: row.dryAllowedLength,
      dryPenaltyLastN: row.dryPenaltyLastN,
      drySequenceBreakers: safeParseJson<string[]>(row.drySequenceBreakersJson),
      xtcThreshold: row.xtcThreshold,
      xtcProbability: row.xtcProbability,
      frequencyPenalty: row.frequencyPenalty,
      presencePenalty: row.presencePenalty,
      repetitionPenalty: row.repetitionPenalty,
      unifiedLinear: row.unifiedLinear,
      unifiedQuad: row.unifiedQuad,
      unifiedConf: row.unifiedConf,
      repetitionPenaltySlope: row.repetitionPenaltySlope,
      phraseRepPen: row.phraseRepPen,
      thinkingMode: row.thinkingMode,
      stopSequences: row.stopSequencesJson ? JSON.parse(row.stopSequencesJson) : [],
      bannedStrings: safeParseJson<string[]>(row.bannedStringsJson),
      logitBias: safeParseJson<Array<{ tokenId: number; bias: number; text?: string; sourceText?: string; model?: string }>>(row.logitBiasJson),
      seed: row.seed,
      reasoningEffort: row.reasoningEffort,
      showReasoning: row.showReasoning === 1,
      streamResponse: row.streamResponse === 1,
      customSamplers: row.customSamplers === 1,
      proxyMode: row.proxyMode as ProviderProxyMode,
      proxyId: row.proxyId ?? null,
      isActive: row.isActive === 1,
      visionModel: row.visionModel ?? null,
      samplerSetId: row.samplerSetId ?? null,
      generationFormat: parseGenerationFormat(row.generationFormatJson),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private mapFavoriteModelRow(row: typeof providerModelFavorites.$inferSelect): FavoriteModel {
    return {
      id: row.id,
      providerProfileId: row.providerProfileId,
      modelId: row.modelId,
      scope: row.scope as ModelFavoriteScope,
      label: row.label,
      contextLength: row.contextLength,
      createdAt: row.createdAt,
    };
  }
}

/** Parse the LS-10 provider generation-format JSON column, defending against
 *  malformed rows (empty string = unset = the preset fallback applies). */
function parseGenerationFormat(text: string): ProviderGenerationFormat | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as { mode?: unknown };
    if (record.mode !== 'auto' && record.mode !== 'manual') return null;
    return parsed as ProviderGenerationFormat;
  } catch {
    return null;
  }
}
