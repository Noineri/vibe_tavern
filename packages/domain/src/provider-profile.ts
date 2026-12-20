import type { CoauthorTransport } from "./coauthor-transport-capabilities.js";
import type { ProviderGenerationFormat } from "./generation-format.js";
import { isPositiveOpenRouterDecimal, normalizeOpenRouterMoney } from "./openrouter-money.js";
import type { ProviderAuthorization } from "./provider-auth.js";
import type { PhraseRepPen, ThinkingMode } from "./sampler-params.js";
import { isRecord } from "./is-record.js";

/** Generation mode (LOCAL_SUPPORT_PLAN LS-2a): how the server talks to the
 *  provider backend for this profile's generations.
 *  - `chat`       — chat-completions messages (default; every protocol).
 *  - `completion` — raw text completion: one flat prompt string to the
 *    OpenAI-style `/completions` endpoint (llama-server, LM Studio,
 *    ooba/TabbyAPI/Aphrodite via the generic openai_compat protocol).
 *
 *  The flip is SILENT and fully backward-compatible (owner 2026-09-09):
 *  switching modes changes only how FUTURE generations are sent — chat
 *  history, messages, presets, settings are never rewritten or migrated,
 *  and flipping back is instant. KoboldCPP native is always text completion
 *  (its own adapter serializes the flat prompt) and carries no toggle. */
export const GENERATION_MODE = {
  chat: "chat",
  completion: "completion",
} as const;

export type GenerationMode = typeof GENERATION_MODE[keyof typeof GENERATION_MODE];

/**
 * Canonical provider profile type — single source of truth.
 *
 * Matches ProviderStore.ProviderProfile from @vibe-tavern/db exactly.
 * All layers (DB, services, AI executors, client) use this type directly.
 * No adapters or field renames between layers.
 *
 * Client-facing code should derive via:
 *   ClientProviderProfile = Omit<StoredProviderProfileRecord, 'apiKey'> & { hasStoredApiKey: boolean }
 */
/** Per-provider proxy selection policy.
 *  - `inherit` — follow the global default proxy (or direct when no default).
 *  - `direct` — bypass the global default for this provider.
 *  - `proxy`  — use the provider's selected named proxy (`proxyId`). */
export const PROXY_MODE = {
  inherit: "inherit",
  direct: "direct",
  proxy: "proxy",
} as const;

export type ProviderProxyMode = typeof PROXY_MODE[keyof typeof PROXY_MODE];

export const MODEL_FAVORITE_SCOPE = {
  rp: "rp",
  coauthor: "coauthor",
  copilot: "copilot",
} as const;

export type ModelFavoriteScope = typeof MODEL_FAVORITE_SCOPE[keyof typeof MODEL_FAVORITE_SCOPE];

export const OPENROUTER_CACHE_TTL = {
  fiveMinutes: "5m",
  oneHour: "1h",
} as const;

export type OpenRouterCacheTtl = typeof OPENROUTER_CACHE_TTL[keyof typeof OPENROUTER_CACHE_TTL];

/** Google's Gemini 4 cache is implicit only, including when a route quotes cache writes.
 *  One predicate for the server and the settings pane: the cache policy (services/api) and the
 *  warming surfaces read this module, never a local copy of the model-family match. */
export function isImplicitOnlyGemini(model: string): boolean {
  return /^google\/gemini-4(?:[.:-]|$)/.test(model);
}

/** The whole Gemini family — any slug starting with google/gemini, not just
 *  Gemini 4. The Cache settings' injection-order hint reads this; Gemini 4's
 *  cache facts stay with {@link isImplicitOnlyGemini}, the single Gemini 4
 *  source. That hint's family-wide scope is the agent's reading of the report's
 *  step 8 (named so the owner can overrule it), not a documented Gemini
 *  boundary: moving system instructions to the top is how Gemini treats every
 *  model. */
export function isGeminiModel(model: string): boolean {
  return model.startsWith("google/gemini");
}

// Older saved preferences omit the count; their effective limit is the default.
export const OPENROUTER_WARMING_DEFAULT_ATTEMPTS = 3;
export const OPENROUTER_WARMING_DEFAULT_INTERVAL_SECONDS = 270;

export interface OpenRouterWarmingCaps {
  usd: string | null;
  attempts: number | null;
}

/** Absent fields leave OpenRouter behavior unchanged; null routeTag selects Auto. */
export interface OpenRouterModelPreference {
  routeTag?: string | null;
  cache?: { enabled: boolean; ttl: OpenRouterCacheTtl };
  expiryWarningEnabled?: boolean;
  warmingEnabled?: boolean;
  warmingLimitUsd?: string;
  warmingLimitMinutes?: string;
  warmingLimitAttempts?: number | null;
  warmingIntervalSeconds?: number;
  warmingCaps?: OpenRouterWarmingCaps;
}

export function isOpenRouterWarmingAttemptCap(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 99;
}

export function isOpenRouterWarmingInterval(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value * 1000) && Number.isInteger(value) && value > 0;
}

export function isOpenRouterWarmingDuration(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value) * 60_000);
}

/** A malformed cap is distinct from an explicitly unset cap. */
export function normalizeOpenRouterWarmingCaps(value: unknown): OpenRouterWarmingCaps | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 2) return undefined;
  const { usd, attempts } = value;
  if ((usd !== null && !isPositiveOpenRouterDecimal(usd)) || (attempts !== null && !isOpenRouterWarmingAttemptCap(attempts))) return undefined;
  return { usd: usd === null ? null : normalizeOpenRouterMoney(usd), attempts };
}

/** Single effective read for episode admission and the saved-settings surfaces. No consent is implied. */
export function resolveOpenRouterWarmingLimits(value: unknown): { intervalSeconds: number; minutes: string; caps: OpenRouterWarmingCaps } | undefined {
  if (!isRecord(value) || !isOpenRouterWarmingDuration(value.warmingLimitMinutes)) return undefined;
  const intervalSeconds = value.warmingIntervalSeconds === undefined ? OPENROUTER_WARMING_DEFAULT_INTERVAL_SECONDS : value.warmingIntervalSeconds;
  if (!isOpenRouterWarmingInterval(intervalSeconds)) return undefined;
  const caps = value.warmingCaps === undefined
    ? normalizeOpenRouterWarmingCaps({ usd: value.warmingLimitUsd, attempts: value.warmingLimitAttempts ?? OPENROUTER_WARMING_DEFAULT_ATTEMPTS })
    : normalizeOpenRouterWarmingCaps(value.warmingCaps);
  return caps ? { intervalSeconds, minutes: value.warmingLimitMinutes, caps } : undefined;
}

export type OpenRouterModelPreferences = Record<string, OpenRouterModelPreference>;

export interface StoredProviderProfileRecord {
  id: string;
  name: string;
  providerPreset: string;
  /** Co-Author-only OpenAI-compatible transport preference; RP ignores this field. */
  coauthorTransport: CoauthorTransport;
  /** Generation mode (LS-2a) — see {@link GENERATION_MODE}. Profile-level
   *  (never a per-model overlay field): the mode is a property of the
   *  connection, not of a bound model. */
  generationMode: GenerationMode;
  endpoint: string;
  apiKey: string | null;
  defaultModel: string | null;
  contextBudget: number | null;
  pinContextBudget: boolean;
  /** Token padding (LOCAL_SUPPORT_PLAN LS-1d): tokens subtracted from the
   *  effective context budget as a safety margin for chat-template overhead
   *  the estimator cannot see. 0 = disabled. Consumed via
   *  {@link effectiveContextBudget}. */
  tokenPadding: number;
  /** When true, the modal routes sampler/context edits to a per-model overlay
   *  (see {@link ModelSettingsSettings}) instead of the profile base. The active
   *  model's overlay merges over the base at generation time via
   *  {@link resolveEffectiveSettings}. */
  bindPerModel: boolean;
  /** Saved RP routing preferences keyed by the actual model, independent of sampler overlays. */
  openRouterModelPreferences?: OpenRouterModelPreferences;
  /** Model-list display prefs (MODEL_LIST_FILTERS) — pure UI, no backend logic. */
  modelFreeOnly: boolean;
  modelGroupByOwner: boolean;
  maxTokens: number;
  temperature: number;
  topP: number;
  topK: number;
  minP: number;
  topA: number;
  typicalP: number;
  tfsZ: number;
  /** Adaptive-p (llama.cpp/KoboldCPP): target probability; −1 = disabled. */
  adaptiveTarget: number;
  /** Adaptive-p decay rate (0.0–0.99); applies only when adaptiveTarget ≥ 0. */
  adaptiveDecay: number;
  /** DynaTemp range (llama-server); 0 = disabled (upstream default). */
  dynatempRange: number;
  /** DynaTemp exponent (llama-server); applies only when dynatempRange > 0. */
  dynatempExponent: number;
  /** Top n-sigma (llama-server); 0 = disabled (upstream default). */
  topNSigma: number;
  /** Smoothing factor (llama-server); 0 = disabled (upstream default). */
  smoothingFactor: number;
  repeatLastN: number;
  mirostat: number;
  mirostatTau: number;
  mirostatEta: number;
  dryMultiplier: number;
  dryBase: number;
  dryAllowedLength: number;
  drySequenceBreakers: string[];
  /** DRY penalty window (llama-server); −1 = disabled (field omitted from the request — llama-server rejects −1), 0 = zero window (DRY inert), > 0 = real window. */
  dryPenaltyLastN: number;
  /** Antislop phrase banning (KoboldCPP only, native `banned_strings` request field). Exact-match strings; leading/trailing spaces are significant (" purr" ≠ "purr"). Empty = nothing sent. */
  bannedStrings: string[];
  xtcThreshold: number;
  xtcProbability: number;
  frequencyPenalty: number;
  presencePenalty: number;
  repetitionPenalty: number;
  /** Unified Linear (NovelAI native); 1 = off (not applied). */
  unifiedLinear: number;
  /** Unified Quad (NovelAI native); 0 = off. */
  unifiedQuad: number;
  /** Unified Conf (NovelAI native); 0 = off. */
  unifiedConf: number;
  /** Repetition penalty slope (NovelAI native `repetition_penalty_slope`); 0 = off. */
  repetitionPenaltySlope: number;
  /** Phrase repetition penalty (NovelAI native `phrase_rep_pen`); "off" = not applied. */
  phraseRepPen: PhraseRepPen;
  /** Thinking toggle (NovelAI `/oa/v1` `enable_thinking`); "auto" = not sent. */
  thinkingMode: ThinkingMode;
  stopSequences: string[];
  logitBias: Array<{ tokenId: number; bias: number; text?: string; sourceText?: string; model?: string }>;
  seed: string | null;
  reasoningEffort: string;
  showReasoning: boolean;
  streamResponse: boolean;
  customSamplers: boolean;
  /** Per-provider proxy selection policy (see {@link PROXY_MODE}). */
  proxyMode: ProviderProxyMode;
  /** Selected named proxy when `proxyMode === "proxy"`; null otherwise. */
  proxyId: string | null;
  isActive: boolean;
  /** Optional vision model slug from the same provider profile, used for image description fallback. */
  visionModel: string | null;
  /** Last-applied named sampler set (LOCAL_SUPPORT_PLAN LS-5a): the provider
   *  sampler panel's dropdown pre-selection + dirty-dot baseline. Null = no set
   *  applied. Set deletion clears the pointer (copy-on-select — the values live
   *  on the profile, the set is an inert template). */
  samplerSetId: string | null;
  /** LS-10: the provider-side generation format (the format block in provider
   *  settings). Null = unset — the active preset's format keeps applying as the
   *  fallback source (supervisor decision (c) 2026-09-09; preset formats are
   *  NOT migrated). */
  generationFormat: ProviderGenerationFormat | null;
  createdAt: string;
  updatedAt: string;
}

/** A persisted profile carries a non-secret binding when it opts into plan authorization. */
export type StoredProviderProfileWithAuthorization = StoredProviderProfileRecord & {
  authorization?: ProviderAuthorization;
};

/**
 * Effective context budget for generation: the profile's `contextBudget` minus
 * its `tokenPadding` (LS-1d), floored at 0. Null budget passes through as null
 * ("auto" — the backend's model context length rules). Padding is a
 * profile-level knob (NOT a per-model overlay field): the chat template
 * overhead it compensates for is a property of the connection, not the model.
 */
export function effectiveContextBudget(
  contextBudget: number | null | undefined,
  tokenPadding: number | null | undefined,
): number | null {
  if (contextBudget == null) return null;
  const padding = tokenPadding ?? 0;
  return Math.max(0, contextBudget - (Number.isFinite(padding) ? padding : 0));
}

// ─── Per-model settings overlay ───────────────────────────────────────────────

/**
 * The sampler/context fields that can be overridden PER MODEL when a profile's
 * `bindPerModel` is ON. Every field is optional — absent (NOT `undefined`)
 * means "inherit the profile base". JSON serialization guarantees this: a
 * freshly built overlay round-trips through `JSON.stringify` with undefined
 * keys stripped, so consumers can spread the overlay over the base directly.
 *
 * Identity / view fields (`name`, `endpoint`, `apiKey`, `defaultModel`,
 * `visionModel`, `providerPreset`, `isActive`, `bindPerModel`, `customSamplers`,
 * timestamps, `id`) are deliberately NOT here — they always live on the base.
 * `samplerSetId` IS here (owner ruling 2026-09-27: the applied sampler set is
 * per-model — the LLM twin of the imagegen overlay's set pointer, IG-CF15);
 * an overlay without it inherits the base pointer.
 */
export type ModelSettingsOverlay = Partial<
  Pick<
    StoredProviderProfileRecord,
    | 'contextBudget'
    | 'pinContextBudget'
    | 'maxTokens'
    | 'temperature'
    | 'topP'
    | 'topK'
    | 'minP'
    | 'topA'
    | 'typicalP'
    | 'tfsZ'
    | 'adaptiveTarget'
    | 'adaptiveDecay'
    | 'dynatempRange'
    | 'dynatempExponent'
    | 'topNSigma'
    | 'smoothingFactor'
    | 'repeatLastN'
    | 'mirostat'
    | 'mirostatTau'
    | 'mirostatEta'
    | 'dryMultiplier'
    | 'dryBase'
    | 'dryAllowedLength'
    | 'drySequenceBreakers'
    | 'dryPenaltyLastN'
    | 'bannedStrings'
    | 'xtcThreshold'
    | 'xtcProbability'
    | 'frequencyPenalty'
    | 'presencePenalty'
    | 'repetitionPenalty'
    | 'unifiedLinear'
    | 'unifiedQuad'
    | 'unifiedConf'
    | 'repetitionPenaltySlope'
    | 'phraseRepPen'
    | 'thinkingMode'
    | 'stopSequences'
    | 'logitBias'
    | 'seed'
    | 'reasoningEffort'
    | 'showReasoning'
    | 'streamResponse'
    | 'customSamplers'
    | 'samplerSetId'
  >
>;

/**
 * Generation-field defaults a brand-new RP provider profile starts from
 * (COAUTHOR_OWN_GENERATION_SETTINGS_PLAN CG-1).
 *
 * Single derivation of the sampler/context fallbacks: `ProviderStore.create`
 * consumes this constant for its per-field `??` defaults (the values were
 * inline there before), and `COAUTHOR_GENERATION_DEFAULTS`
 * (coauthor-generation-settings.ts) derives from it. The db-schema column
 * `DEFAULT`s mirror these values for raw SQL inserts only — this constant is
 * the authoritative source for code paths.
 *
 * Field set = the {@link ModelSettingsOverlay} pick (identity fields are not
 * generation settings and never appear here). Array fields hold the READ-back
 * default: `ProviderStore.create` stores them as NULL json columns and its
 * row mapper yields `[]`.
 */
export const PROVIDER_PROFILE_GENERATION_DEFAULTS: Required<ModelSettingsOverlay> = {
  contextBudget: null,
  pinContextBudget: false,
  maxTokens: 2000,
  temperature: 1.0,
  topP: 1.0,
  topK: 0,
  minP: 0,
  topA: 0,
  typicalP: 1.0,
  tfsZ: 1.0,
  adaptiveTarget: -1,
  adaptiveDecay: 0.9,
  dynatempRange: 0,
  dynatempExponent: 1.0,
  topNSigma: 0,
  smoothingFactor: 0,
  repeatLastN: 0,
  mirostat: 0,
  mirostatTau: 5.0,
  mirostatEta: 0.1,
  dryMultiplier: 0,
  dryBase: 1.75,
  dryAllowedLength: 2,
  dryPenaltyLastN: -1,
  drySequenceBreakers: [],
  xtcThreshold: 0.1,
  xtcProbability: 0,
  frequencyPenalty: 0,
  presencePenalty: 0,
  repetitionPenalty: 1.0,
  unifiedLinear: 1,
  unifiedQuad: 0,
  unifiedConf: 0,
  repetitionPenaltySlope: 0,
  phraseRepPen: "off",
  thinkingMode: "auto",
  stopSequences: [],
  bannedStrings: [],
  logitBias: [],
  seed: null,
  reasoningEffort: "auto",
  showReasoning: false,
  streamResponse: true,
  customSamplers: false,
  samplerSetId: null,
};

/**
 * Merge a per-model overlay over the profile base. Pure (no I/O).
 *
 * Returns `base` unchanged (same reference) when `overlay` is `null`/`undefined`
 * — so callers with no overlay pay nothing. When an overlay is present, returns
 * a NEW profile object with every present overlay field overriding the base;
 * arrays/objects (`stopSequences`, `logitBias`, `drySequenceBreakers`,
 * `bannedStrings`) are replaced wholesale (NOT deep-merged) — the overlay owns
 * them entirely.
 *
 * Contract: an ABSENT field means "inherit base" (NOT an explicit `undefined`
 * field). The settingsJson round-trip via JSON.stringify/parse guarantees this
 * — undefined keys are dropped at serialization, so spreading the parsed
 * overlay over the base overrides only the keys the user actually set.
 *
 * The result keeps the base `id`, `name`, `endpoint`, `defaultModel`, etc.
 * (identity is never overridden — those keys are not in {@link ModelSettingsOverlay}).
 * This is the single place the generation boundary calls to derive effective settings.
 */
export function resolveEffectiveSettings(
  base: StoredProviderProfileRecord,
  overlay: ModelSettingsOverlay | null | undefined,
): StoredProviderProfileRecord {
  if (!overlay) return base;
  return { ...base, ...overlay };
}

// ────────────────────────────────────────────────────────────────────────────
// Lifecycle event
// ────────────────────────────────────────────────────────────────────────────

export const PROVIDER_PROFILE_CHANGE_KIND = {
  upsert: "upsert",
  delete: "delete",
} as const;

export type ProviderProfileChangeKind =
  typeof PROVIDER_PROFILE_CHANGE_KIND[keyof typeof PROVIDER_PROFILE_CHANGE_KIND];

/**
 * A profile was created, edited or deleted.
 *
 * Exists so features that cache per-profile state (currently the quota poller)
 * can invalidate it without the providers module importing them — the
 * dependency arrow points one way, and it points at the bus.
 *
 * The three booleans are what actually invalidate downstream state: a preset or
 * endpoint change may mean a different VENDOR, an API-key change means a
 * different ACCOUNT. All three are false on a create and on a cosmetic edit.
 */
export interface ProviderProfileChangedEvent {
  readonly profileId: string;
  readonly changeKind: ProviderProfileChangeKind;
  readonly presetChanged: boolean;
  readonly endpointChanged: boolean;
  readonly apiKeyChanged: boolean;
}

declare module "./event-bus.js" {
  interface EventMap {
    "provider.profile.changed": ProviderProfileChangedEvent;
  }
}
