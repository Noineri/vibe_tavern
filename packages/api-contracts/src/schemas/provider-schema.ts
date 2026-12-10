import { z } from "zod";
import { isPositiveOpenRouterDecimal, isOpenRouterWarmingAttemptCap, isOpenRouterWarmingDuration, isOpenRouterWarmingInterval, normalizeOpenRouterMoney, resolveOpenRouterWarmingLimits, COAUTHOR_TRANSPORT, GENERATION_MODE, MODEL_FAVORITE_SCOPE, OPENROUTER_CACHE_TTL, PHRASE_REP_PEN, PROVIDER_AUTH_KIND, THINKING_MODE, type OpenRouterModelPreference, type SamplerFieldId } from "@vibe-tavern/domain";
import { providerAuthorizationSchema } from "./provider-oauth-schema.js";
import { providerProxyModeSchema } from "./proxy-schema.js";
import { generationFormatSchema as generationFormatSchemaRef } from "./prompt-preset-schema.js";

/**
 * Per-sampler-field zod schema — the single source of the sampler wire surface.
 * `satisfies Record<SamplerFieldId, z.ZodTypeAny>` is the tripwire: every
 * SamplerFieldId MUST have an entry here (missing → compile error) and no key
 * may lie outside the union (typo/extra → compile error). The per-field zod
 * type is necessarily hand-assigned (number / string[] / logitBias / seed /
 * reasoningEffort differ), but the KEY SET is bound to the canonical
 * {@link SamplerFieldId} union from @vibe-tavern/domain, so it cannot drift
 * the way the former two duplicated hand-typed lists could.
 *
 * Spread into both `providerCoreSchema` and `modelSettingsOverlaySchema`
 * below. Kept as a concrete object literal (NOT widened to
 * `Record<SamplerFieldId, z.ZodTypeAny>`) so zod's inferred output type stays
 * `number` / `string[]` / etc. — spreading a widened record would erase every
 * sampler field's output type to `any`.
 */
const samplerFieldSchemas = {
  temperature: z.number().optional(),
  topP: z.number().optional(),
  topK: z.number().optional(),
  topA: z.number().optional(),
  minP: z.number().optional(),
  typicalP: z.number().optional(),
  tfsZ: z.number().optional(),
  adaptiveTarget: z.number().optional(),
  adaptiveDecay: z.number().optional(),
  dynatempRange: z.number().optional(),
  dynatempExponent: z.number().optional(),
  topNSigma: z.number().optional(),
  smoothingFactor: z.number().optional(),
  repeatLastN: z.number().optional(),
  mirostat: z.number().optional(),
  mirostatTau: z.number().optional(),
  mirostatEta: z.number().optional(),
  dryMultiplier: z.number().optional(),
  dryBase: z.number().optional(),
  dryAllowedLength: z.number().optional(),
  dryPenaltyLastN: z.number().optional(),
  drySequenceBreakers: z.array(z.string()).optional(),
  xtcThreshold: z.number().optional(),
  xtcProbability: z.number().optional(),
  frequencyPenalty: z.number().optional(),
  presencePenalty: z.number().optional(),
  repetitionPenalty: z.number().optional(),
  // NovelAI sampler fields (NOVELAI_PROVIDER_PLAN Wave 1) — numbers stay
  // z.number(); the two vocabularies are zod enums built from the domain
  // constants (PHRASE_REP_PEN / THINKING_MODE) so the wire set cannot drift
  // from the UI option lists.
  unifiedLinear: z.number().optional(),
  unifiedQuad: z.number().optional(),
  unifiedConf: z.number().optional(),
  repetitionPenaltySlope: z.number().optional(),
  phraseRepPen: z.enum([
    PHRASE_REP_PEN.off,
    PHRASE_REP_PEN.veryLight,
    PHRASE_REP_PEN.light,
    PHRASE_REP_PEN.medium,
    PHRASE_REP_PEN.aggressive,
    PHRASE_REP_PEN.veryAggressive,
  ]).optional(),
  thinkingMode: z.enum([THINKING_MODE.auto, THINKING_MODE.on, THINKING_MODE.off]).optional(),
  stopSequences: z.array(z.string()).optional(),
  bannedStrings: z.array(z.string()).optional(),
  logitBias: z.array(z.object({
    tokenId: z.number().int(),
    bias: z.number().min(-100).max(100),
    text: z.string().optional(),
    sourceText: z.string().optional(),
    model: z.string().optional(),
  })).optional(),
  seed: z.string().nullable().optional(),
  reasoningEffort: z.string().optional(),
} satisfies Record<SamplerFieldId, z.ZodTypeAny>;

export const testProviderDraftSchema = z.object({
  endpoint: z.string().optional(),
  apiKey: z.string().optional(),
  providerType: z.string().optional(),
  /** Existing profile whose write-only API key may be reused when the endpoint is unchanged. */
  providerProfileId: z.string().optional(),
  /** Draft proxy policy so unsaved Test Connection resolves exactly like a saved profile. */
  proxyMode: providerProxyModeSchema.optional(),
  proxyId: z.string().nullable().optional(),
});

const positiveDecimalString = z.string().refine(isPositiveOpenRouterDecimal, "Must be positive");
const positiveWholeMinutes = z.string().refine(isOpenRouterWarmingDuration);
const warmingAttemptCap = z.number().refine(isOpenRouterWarmingAttemptCap).nullable();

/** Sparse model edits; ON requires a time window and valid canonical or legacy caps. */
export const openRouterModelPreferenceSchema = z.object({
  routeTag: z.string().min(1).nullable().optional(),
  cache: z.object({
    enabled: z.boolean(),
    ttl: z.enum([OPENROUTER_CACHE_TTL.fiveMinutes, OPENROUTER_CACHE_TTL.oneHour]),
  }).strict().optional(),
  expiryWarningEnabled: z.boolean().optional(),
  warmingEnabled: z.boolean().optional(),
  warmingLimitUsd: positiveDecimalString.optional(),
  warmingLimitMinutes: positiveWholeMinutes.optional(),
  warmingLimitAttempts: warmingAttemptCap.optional(),
  warmingIntervalSeconds: z.number().refine(isOpenRouterWarmingInterval).optional(),
  warmingCaps: z.object({ usd: positiveDecimalString.transform(normalizeOpenRouterMoney).nullable(), attempts: warmingAttemptCap }).strict().optional(),
}).strict().refine(
  (value) => value.warmingEnabled !== true || resolveOpenRouterWarmingLimits(value) !== undefined,
  { message: "Enabling warming requires a valid time window and caps" },
) satisfies z.ZodType<OpenRouterModelPreference>;

export const openRouterModelPreferencesSchema = z.record(z.string().min(1), openRouterModelPreferenceSchema);

export const openRouterWarmingIntentSchema = z.object({ model: z.string().min(1), warmingEnabled: z.boolean() }).strict();
export const chatOpenRouterWarmingLeaseSchema = z.object({
  clientId: z.string().min(1).max(128), branchId: z.string().min(1), profileId: z.string().min(1),
  model: z.string().min(1), route: z.string().min(1), visible: z.boolean(),
  issuedAt: z.number().int().nonnegative(), expiresAt: z.number().int().nonnegative(),
}).strict();
export type ChatOpenRouterWarmingLease = z.infer<typeof chatOpenRouterWarmingLeaseSchema>;

const providerCoreSchema = z.object({
  name: z.string().min(1),
  providerPreset: z.string(),
  coauthorTransport: z.enum([COAUTHOR_TRANSPORT.chatCompletions, COAUTHOR_TRANSPORT.responses]).optional(),
  endpoint: z.string(),
  apiKey: z.string().nullable().optional(),
  defaultModel: z.string().nullable().optional(),
  contextBudget: z.number().nullable().optional(),
  pinContextBudget: z.boolean().optional(),
  /** Token padding (LS-1d): safety margin subtracted from the context budget.
   *  Profile-level (not a per-model overlay field) — see effectiveContextBudget. */
  tokenPadding: z.number().optional(),
  /** Generation mode (LS-2a): `chat` (default) vs raw text `completion`.
   *  Profile-level (not a per-model overlay field) — see GENERATION_MODE.
   *  The flip is silent: only how FUTURE generations are sent changes. */
  generationMode: z.enum([GENERATION_MODE.chat, GENERATION_MODE.completion]).optional(),
  /** When true, sampler/context edits route to a per-model overlay (see modelSettingsOverlaySchema). */
  bindPerModel: z.boolean().optional(),
  openRouterModelPreferences: openRouterModelPreferencesSchema.optional(),
  modelFreeOnly: z.boolean().optional(),
  modelGroupByOwner: z.boolean().optional(),
  maxTokens: z.number().optional(),
  // ── Sampler fields: derived from `samplerFieldSchemas` (bound to SamplerFieldId) ──
  ...samplerFieldSchemas,
  showReasoning: z.boolean().optional(),
  streamResponse: z.boolean().optional(),
  customSamplers: z.boolean().optional(),
  proxyMode: providerProxyModeSchema.optional(),
  proxyId: z.string().nullable().optional(),
  visionModel: z.string().nullable().optional(),
  /** Last-applied named sampler set (LOCAL_SUPPORT_PLAN LS-5a). Nullable — null = "no set". */
  samplerSetId: z.string().nullable().optional(),
  /** LS-10: the provider-side generation format (the format block in provider
   *  settings). Nullable — null = unset (the active preset's format keeps
   *  applying as the fallback source, supervisor decision (c) 2026-09-09). */
  generationFormat: z
    .object({
      mode: z.enum(["auto", "manual"]),
      selection: z.string().optional(),
      format: generationFormatSchemaRef.optional(),
    })
    .nullable()
    .optional(),
});

// Routes without plan authority must not silently strip a proposed authorization change.
const unsupportedAuthorization = { authorization: z.never().optional() };

export const saveProviderDraftSchema = providerCoreSchema.extend({
  id: z.string().optional(),
  ...unsupportedAuthorization,
});

export const updateProviderProfileSchema = providerCoreSchema.partial().extend(unsupportedAuthorization);

const explicitAuthorization = { authorization: providerAuthorizationSchema };

function hasOneCredentialRoute(input: { authorization: z.output<typeof providerAuthorizationSchema>; apiKey?: string | null }) {
  return input.authorization.authKind !== PROVIDER_AUTH_KIND.chatgptPlan || input.apiKey == null;
}

const mixedCredentialIssue = { path: ["apiKey"], message: "A plan authorization cannot include an API key" };

/** Use only at an authority that validates the effective profile and exact binding. */
export const saveProviderWithAuthorizationSchema = z.union([
  saveProviderDraftSchema.extend(explicitAuthorization).strict().refine(hasOneCredentialRoute, mixedCredentialIssue),
  saveProviderDraftSchema,
]);

export const updateProviderWithAuthorizationSchema = z.union([
  updateProviderProfileSchema.extend(explicitAuthorization).strict().refine(hasOneCredentialRoute, mixedCredentialIssue),
  updateProviderProfileSchema,
]);

export const modelFavoriteScopeSchema = z.enum([MODEL_FAVORITE_SCOPE.rp, MODEL_FAVORITE_SCOPE.coauthor, MODEL_FAVORITE_SCOPE.copilot]);

export const favoriteProviderModelQuerySchema = z.object({
  scope: modelFavoriteScopeSchema.default(MODEL_FAVORITE_SCOPE.rp),
});

export const favoriteProviderModelSchema = z.object({
  modelId: z.string().min(1),
  label: z.string().nullable().optional(),
  contextLength: z.number().int().nullable().optional(),
  scope: modelFavoriteScopeSchema.default(MODEL_FAVORITE_SCOPE.rp),
});

/**
 * Per-model sampler/context overlay. Mirrors `ModelSettingsOverlay` from
 * @vibe-tavern/domain — every field optional (absent = inherit the profile base).
 * Identity fields are deliberately excluded; the overlay cannot rename/rebind.
 * Used for: PUT /api/providers/:id/model-settings/:modelId body validation,
 * and (via samplerPresetPayloadSchema) clipboard copy/paste validation.
 */
export const modelSettingsOverlaySchema = z.object({
  contextBudget: z.number().nullable().optional(),
  pinContextBudget: z.boolean().optional(),
  maxTokens: z.number().optional(),
  // ── Sampler fields: the same `samplerFieldSchemas` set as providerCoreSchema ──
  ...samplerFieldSchemas,
  showReasoning: z.boolean().optional(),
  streamResponse: z.boolean().optional(),
  customSamplers: z.boolean().optional(),
  /** Per-model sampler-set pointer (owner ruling 2026-09-27 — the LLM twin of
   *  the imagegen overlay's IG-CF15 field): which named set this model last
   * applied. Absent = inherit the profile base pointer; null = no set. */
  samplerSetId: z.string().nullable().optional(),
});

/** Body for PUT /api/providers/:id/model-settings/:modelId — the overlay directly
 *  (modelId is in the URL, so the body carries only the settings fields).
 *  Reuses modelSettingsOverlaySchema: a sampler preset IS an overlay with no identity. */
export const samplerPresetPayloadSchema = modelSettingsOverlaySchema;

/**
 * Co-Author per-connection generation set (COAUTHOR_OWN_GENERATION_SETTINGS_PLAN
 * CG-1). Same field set as `modelSettingsOverlaySchema` (the sampler validators
 * are reused — no parallel per-field schemas), but the Co-Author set is stored
 * COMPLETE, so the wire shape makes the load-bearing limits required and
 * strict: positive integers for maxTokens/contextBudget (the Co-Author has no
 * "auto" budget — 128 000 is the unknown-context default applied by the domain
 * resolver, never a null on the wire) and the pin flag always carried.
 */
export const coauthorGenerationSettingsSchema = modelSettingsOverlaySchema.extend({
  maxTokens: z.number().int().positive(),
  contextBudget: z.number().int().positive(),
  pinContextBudget: z.boolean(),
});
export type CoauthorGenerationSettingsValue = z.infer<typeof coauthorGenerationSettingsSchema>;

/** Body for PUT /api/providers/:id/coauthor-settings — the connection's whole
 *  set in one write: the chosen model (null = none yet) plus the settings. */
export const upsertCoauthorConnectionSettingsSchema = z.object({
  modelName: z.string().nullable(),
  settings: coauthorGenerationSettingsSchema,
});
export type UpsertCoauthorConnectionSettingsValue = z.infer<typeof upsertCoauthorConnectionSettingsSchema>;

/** Body for PATCH /api/providers/coauthor-order. Only Co-Author order changes. */
export const reorderCoauthorProviderProfilesSchema = z.object({
  updates: z.array(z.object({ id: z.string(), sortOrder: z.number().int().nonnegative() })),
});

export const fetchModelsSchema = z.object({
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  providerType: z.string().optional(),
  /** Draft proxy policy so unsaved Fetch Models resolves exactly like a saved profile. */
  proxyMode: providerProxyModeSchema.optional(),
  proxyId: z.string().nullable().optional(),
});

export const testChatSchema = z.object({
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  model: z.string().optional(),
  providerType: z.string().optional(),
  /** Draft proxy policy so unsaved Test Chat resolves exactly like a saved profile. */
  proxyMode: providerProxyModeSchema.optional(),
  proxyId: z.string().nullable().optional(),
});

export const testChatProfileSchema = z.object({
  model: z.string(),
  transport: z.enum(["chat_completions", "responses"]).optional(),
});

export const tokenizeSchema = z.object({
  text: z.string().min(1),
  model: z.string().optional(),
});

export const reorderProviderProfilesSchema = z.object({
  updates: z.array(z.object({
    id: z.string(),
    sortOrder: z.number(),
  })),
});

// Only model identity and a proxy policy cross this boundary; upstream URLs and keys do not.
export const openRouterEndpointsLookupSchema = z.discriminatedUnion("context", [
  z.object({ context: z.literal("saved"), profileId: z.string().min(1), modelId: z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.:-]*$/) }).strict(),
  z.object({ context: z.literal("draft"), proxyMode: providerProxyModeSchema.optional(), proxyId: z.string().nullable().optional(), modelId: z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.:-]*$/) }).strict(),
]);
export const openRouterCachePolicySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("observational"),
    cacheReadPrice: z.string().optional(),
    implicitLifetime: z.enum(["variable-average-3-5m"]).optional(),
  }).strict(),
  z.object({
    kind: z.literal("explicit"),
    provider: z.enum(["claude", "gemini"]),
    mode: z.enum(["request-level", "block-before-final-user"]),
    ttls: z.array(z.enum([OPENROUTER_CACHE_TTL.fiveMinutes, OPENROUTER_CACHE_TTL.oneHour])),
    sliding: z.boolean(),
    cacheReadPrice: z.string().optional(),
    writePrice5m: z.string().optional(),
    writePrice1h: z.string().optional(),
  }).strict(),
]);
export type OpenRouterCachePolicyDto = z.infer<typeof openRouterCachePolicySchema>;

export const openRouterEndpointSchema = z.object({
  tag: z.string(), providerName: z.string(), name: z.string().optional(), modelId: z.string().optional(),
  modelName: z.string().optional(), serviceTier: z.string().nullable().optional(),
  quantization: z.string().nullable().optional(), supportedParameters: z.array(z.string()).optional(),
  supportsImplicitCaching: z.boolean().optional(),
  pricing: z.object({ prompt: z.string().optional(), completion: z.string().optional(), input_cache_read: z.string().optional(), input_cache_write: z.string().optional(), input_cache_write_1h: z.string().optional(), request: z.string().optional() }),
  /** Server-derived cache facts for this route (ORR-51 derivation, projected
   *  per endpoint so the form renders them without re-deriving policy). */
  cachePolicy: openRouterCachePolicySchema.optional(),
});
export const openRouterEndpointsStatusSchema = z.object({
  loading: z.boolean(),
  snapshot: z.object({ lastSuccessAt: z.string(), catalog: z.object({ modelId: z.string(), endpoints: z.array(openRouterEndpointSchema) }) }).nullable(),
  error: z.enum(["fetch-failed", "invalid-catalog", "cache-write-failed", "proxy-unavailable"]).nullable(),
});
export type OpenRouterEndpointsLookup = z.infer<typeof openRouterEndpointsLookupSchema>;
export type OpenRouterEndpointsStatusDto = z.infer<typeof openRouterEndpointsStatusSchema>;
