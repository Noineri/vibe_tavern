/**
 * Pure save-patch computation for provider profile form → API PATCH payload.
 *
 * computeSavePatch:  FormState → patch object for updateProviderProfileAction  (no side effects)
 *
 * This is the WRITE counterpart to computeHydration (the READ path).
 * Every mutable field in FormState maps 1:1 to a field in the patch.
 * If a field appears in FormState but NOT in the patch, it will silently be dropped on save.
 *
 * Usage:
 *   const patch = computeSavePatch(form);
 *   await updateProviderProfileAction(form.id, patch);
 */

import type { ConnectionState } from "../components/layout/app-shell-types.js";
import { extractDirtyOpenRouterModelPreferences, isOfficialOpenRouterChatRoute } from "../components/modals/provider-profile-to-form.js";
import type { FormState } from "../components/modals/ProviderModal.js";
import type { ProviderSamplerValues } from "../lib/provider-sampler-values.js";
import { resolveModelContextBudget, RP_UNKNOWN_CONTEXT_BUDGET } from "../lib/context-autofill.js";
import { normalizeOpenAiCompatibleBaseUrl } from "../openai-compatible.js";
import { CHATGPT_PLAN_ENDPOINT, COAUTHOR_TRANSPORT, PROVIDER_AUTH_KIND, PROVIDER_TYPE, GENERATION_MODE, type CoauthorTransport, type GenerationMode, type ModelSettingsOverlay, type OpenRouterModelPreferences, type PhraseRepPen, type ProviderProxyMode, type ProviderGenerationFormat, type ThinkingMode, tag } from "@vibe-tavern/domain";

const saveLog = tag("save");

// ─── Types ────────────────────────────────────────────────────────────────────

/** Fields that go into updateProviderProfileAction / saveProviderProfileAction. */
export interface ProviderSavePatch {
  name: string;
  providerPreset: string;
  coauthorTransport?: CoauthorTransport;
  endpoint: string;
  apiKey: string | undefined;
  defaultModel: string | null;
  visionModel: string | null;
  contextBudget: number | null;
  pinContextBudget: boolean;
  /** Token padding (LS-1d) — safety margin subtracted from the context budget. */
  tokenPadding: number;
  /** Generation mode (LS-2a): chat (default) vs raw text completion. */
  generationMode: GenerationMode;
  bindPerModel: boolean;
  modelFreeOnly: boolean;
  modelGroupByOwner: boolean;
  temperature: number;
  topP: number;
  minP: number;
  topK: number;
  topA: number;
  typicalP: number;
  tfsZ: number;
  adaptiveTarget: number;
  adaptiveDecay: number;
  dynatempRange: number;
  dynatempExponent: number;
  topNSigma: number;
  smoothingFactor: number;
  repeatLastN: number;
  mirostat: number;
  mirostatTau: number;
  mirostatEta: number;
  dryMultiplier: number;
  dryBase: number;
  dryAllowedLength: number;
  drySequenceBreakers: string[];
  dryPenaltyLastN: number;
  xtcThreshold: number;
  xtcProbability: number;
  frequencyPenalty: number;
  presencePenalty: number;
  repetitionPenalty: number;
  unifiedLinear: number;
  unifiedQuad: number;
  unifiedConf: number;
  repetitionPenaltySlope: number;
  phraseRepPen: PhraseRepPen;
  thinkingMode: ThinkingMode;
  maxTokens: number;
  stopSequences: string[];
  bannedStrings: string[];
  logitBias: Array<{ tokenId: number; bias: number; text?: string; sourceText?: string; model?: string }>;
  seed: string | null;
  reasoningEffort: string;
  showReasoning: boolean;
  streamResponse: boolean;
  customSamplers: boolean;
  proxyMode?: ProviderProxyMode;
  proxyId?: string | null;
  /** Last-applied named sampler set (LOCAL_SUPPORT_PLAN LS-5a). Profile-level —
   *  never routes to a model overlay. Optional: computeSavePatch always sets it
   *  (from the form), connectionToSavePatch OMITS it (a legacy connection save
   *  must not wipe the pointer — omitted fields are untouched by the partial
   *  PATCH). null clears the pointer ("no set"). */
  samplerSetId?: string | null;
  /** LS-10: the provider-side generation format (the format block). Same
   *  omission rule as samplerSetId — a legacy connection save must not wipe
   *  it. null clears back to the preset fallback. */
  generationFormat?: ProviderGenerationFormat | null;
  /** Dirty per-model OpenRouter preferences only; omitted when none edited or profile is non-OR. */
  openRouterModelPreferences?: OpenRouterModelPreferences;
}

// ─── Pure computation ─────────────────────────────────────────────────────────

/**
 * Convert a FormState into the exact patch object sent to the API.
 * Zero side effects.  All fields explicit — if FormState gains a new field,
 * TypeScript will error here until it's mapped.
 */
export function computeSavePatch(form: FormState): ProviderSavePatch & Pick<FormState, "authorization"> {
  const plan = form.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan;
  const apiKeyInput = plan ? "" : form.apiKey.trim();
  const endpoint = plan ? CHATGPT_PLAN_ENDPOINT : form.baseUrl.trim();
  const generationMode = plan ? GENERATION_MODE.chat : form.generationMode;
  const dirtyOpenRouterPreferences = extractDirtyOpenRouterModelPreferences(form);
  const openRouterModelPreferences = dirtyOpenRouterPreferences && isOfficialOpenRouterChatRoute({
    endpoint,
    providerPreset: form.providerPreset,
    generationMode,
    authorization: form.authorization,
  })
    ? dirtyOpenRouterPreferences
    : undefined;

  const patch = {
    name: form.name.trim(),
    providerPreset: form.providerPreset,
    ...(form.authorization && { authorization: form.authorization }),
    ...(plan && { coauthorTransport: COAUTHOR_TRANSPORT.responses }),
    endpoint,
    apiKey: apiKeyInput || undefined,
    defaultModel: form.model.trim() || null,
    visionModel: form.visionModel.trim() || null,
    contextBudget: form.contextBudget || null,
    pinContextBudget: form.pinContextBudget,
    tokenPadding: form.tokenPadding,
    generationMode,
    bindPerModel: form.bindPerModel,
    modelFreeOnly: form.modelFreeOnly,
    modelGroupByOwner: form.modelGroupByOwner,
    temperature: form.temperature,
    topP: form.topP,
    minP: form.minP,
    topK: form.topK,
    topA: form.topA,
    typicalP: form.typicalP,
    tfsZ: form.tfsZ,
    adaptiveTarget: form.adaptiveTarget,
    adaptiveDecay: form.adaptiveDecay,
    dynatempRange: form.dynatempRange,
    dynatempExponent: form.dynatempExponent,
    topNSigma: form.topNSigma,
    smoothingFactor: form.smoothingFactor,
    repeatLastN: form.repeatLastN,
    mirostat: form.mirostat,
    mirostatTau: form.mirostatTau,
    mirostatEta: form.mirostatEta,
    dryMultiplier: form.dryMultiplier,
    dryBase: form.dryBase,
    dryAllowedLength: form.dryAllowedLength,
    drySequenceBreakers: form.drySequenceBreakers,
    dryPenaltyLastN: form.dryPenaltyLastN,
    xtcThreshold: form.xtcThreshold,
    xtcProbability: form.xtcProbability,
    frequencyPenalty: form.frequencyPenalty,
    presencePenalty: form.presencePenalty,
    repetitionPenalty: form.repetitionPenalty,
    unifiedLinear: form.unifiedLinear,
    unifiedQuad: form.unifiedQuad,
    unifiedConf: form.unifiedConf,
    repetitionPenaltySlope: form.repetitionPenaltySlope,
    phraseRepPen: form.phraseRepPen,
    thinkingMode: form.thinkingMode,
    maxTokens: form.maxTokens,
    stopSequences: form.stopSequences,
    bannedStrings: form.bannedStrings,
    logitBias: form.logitBias,
    seed: form.seed,
    reasoningEffort: form.reasoningEffort,
    showReasoning: form.showReasoning,
    streamResponse: form.streamResponse,
    customSamplers: form.customSamplers,
    proxyMode: form.proxyMode ?? "inherit",
    proxyId: form.proxyMode === "proxy" ? form.proxyId ?? null : null,
    samplerSetId: form.samplerSetId,
    generationFormat: form.generationFormat,
    ...(openRouterModelPreferences ? { openRouterModelPreferences } : {}),
  } satisfies ProviderSavePatch & Pick<FormState, "authorization">;

  saveLog.debug("computeSavePatch:", {
    id: form.id,
    defaultModel: patch.defaultModel,
    visionModel: patch.visionModel,
    fields: Object.keys(patch).join(","),
  });

  return patch;
}

/**
 * Validate a save patch by checking required fields.
 * Returns null if valid, or an error message string.
 */
export function validateSavePatch(patch: ProviderSavePatch): string | null {
  if (!patch.name) return "Name is required";
  if (!patch.endpoint) return "Endpoint is required";
  return null;
}

/**
 * The identity-only base patch for OVERLAY-mode saves (bindPerModel ON + a
 * bound model): what still goes to the profile BASE while the sampler/context
 * fields (and, since the 2026-09-27 owner ruling, the sampler-set POINTER)
 * route to the model's overlay (computeOverlayPatch). The base's own sampler
 * columns and its base set pointer stay put — the base pointer remains the
 * binding-off / non-favorite fallback.
 *
 * Deliberately EXCLUDES: every sampler field, maxTokens/contextBudget, the set
 * pointer, and the LS-10 generation format block stays INCLUDED (profile-level
 * chrome that must survive overlay saves).
 */
export function computeBindingIdentityPatch(patch: ProviderSavePatch): Partial<ProviderSavePatch> {
  return {
    name: patch.name,
    providerPreset: patch.providerPreset,
    endpoint: patch.endpoint,
    apiKey: patch.apiKey,
    defaultModel: patch.defaultModel,
    visionModel: patch.visionModel,
    bindPerModel: patch.bindPerModel,
    proxyMode: patch.proxyMode,
    proxyId: patch.proxyId,
    generationFormat: patch.generationFormat,
    ...(patch.openRouterModelPreferences ? { openRouterModelPreferences: patch.openRouterModelPreferences } : {}),
  };
}

/**
 * Build the per-model overlay payload from a form in overlay-edit mode.
 *
 * Emits a {@link ModelSettingsOverlay}: the sampler/context field set that a
 * bound model may override. IDENTITY FIELDS (name, endpoint, apiKey,
 * defaultModel, visionModel, providerPreset) are NEVER included — a model's
 * overlay cannot rename or rebind the profile. The backend's
 * `modelSettingsOverlaySchema` (Wave 2) also strips any identity fields that
 * sneak through, but keeping them out at the source makes the intent explicit
 * and keeps the payload small.
 *
 * Every field below maps 1:1 to the overlay's optional fields. An absent field
 * on the overlay means "inherit the profile base" at generation time (see
 * `resolveEffectiveSettings`). We always emit every field the form owns — the
 * merge is field-wise, so this is a full snapshot of the bound model's sampler
 * config, not a delta.
 *
 * Pure — no side effects. Caller persists via
 * `upsertProviderModelSettingsAction(profileId, modelId, computeOverlayPatch(form))`.
 */
export function computeOverlayPatch(form: ProviderSamplerValues): ModelSettingsOverlay {
  const overlay: ModelSettingsOverlay = {
    temperature: form.temperature,
    topP: form.topP,
    minP: form.minP,
    topK: form.topK,
    topA: form.topA,
    typicalP: form.typicalP,
    tfsZ: form.tfsZ,
    adaptiveTarget: form.adaptiveTarget,
    adaptiveDecay: form.adaptiveDecay,
    dynatempRange: form.dynatempRange,
    dynatempExponent: form.dynatempExponent,
    topNSigma: form.topNSigma,
    smoothingFactor: form.smoothingFactor,
    repeatLastN: form.repeatLastN,
    mirostat: form.mirostat,
    mirostatTau: form.mirostatTau,
    mirostatEta: form.mirostatEta,
    dryMultiplier: form.dryMultiplier,
    dryBase: form.dryBase,
    dryAllowedLength: form.dryAllowedLength,
    drySequenceBreakers: form.drySequenceBreakers,
    dryPenaltyLastN: form.dryPenaltyLastN,
    xtcThreshold: form.xtcThreshold,
    xtcProbability: form.xtcProbability,
    frequencyPenalty: form.frequencyPenalty,
    presencePenalty: form.presencePenalty,
    repetitionPenalty: form.repetitionPenalty,
    unifiedLinear: form.unifiedLinear,
    unifiedQuad: form.unifiedQuad,
    unifiedConf: form.unifiedConf,
    repetitionPenaltySlope: form.repetitionPenaltySlope,
    phraseRepPen: form.phraseRepPen,
    thinkingMode: form.thinkingMode,
    maxTokens: form.maxTokens,
    contextBudget: form.contextBudget || null,
    pinContextBudget: form.pinContextBudget,
    stopSequences: form.stopSequences,
    bannedStrings: form.bannedStrings,
    logitBias: form.logitBias,
    seed: form.seed,
    reasoningEffort: form.reasoningEffort,
    showReasoning: form.showReasoning,
    streamResponse: form.streamResponse,
    customSamplers: form.customSamplers,
    // Per-model sampler-set pointer (owner ruling 2026-09-27, IG-CF15 LLM twin):
    // the set this model last applied is THIS model's provenance, not the
    // profile's. Absent/null = inherit the base pointer.
    samplerSetId: form.samplerSetId ?? null,
  };
  return overlay;
}

/**
 * Convert a ConnectionState into the exact patch object sent to the API.
 * Used by handleConnect / handleSaveProviderProfile (legacy connection-based saves).
 *
 * Zero side effects. Every field from ConnectionState that maps to a profile field
 * is included — if one is missing, TypeScript will catch it.
 */
export function connectionToSavePatch(conn: ConnectionState): ProviderSavePatch {
  const apiKeyInput = conn.apiKey.trim();

  const patch: ProviderSavePatch = {
    name: conn.providerLabel.trim(),
    providerPreset: conn.providerType || PROVIDER_TYPE.openaiCompat,
    endpoint: normalizeOpenAiCompatibleBaseUrl(conn.baseUrl),
    apiKey: apiKeyInput.length > 0 ? apiKeyInput : undefined,
    defaultModel: conn.model.trim() || null,
    visionModel: conn.visionModel.trim() || null,
    // samplerSetId deliberately OMITTED — the legacy connection-based save
    // path must not touch the sampler-set pointer (partial PATCH semantics).
    contextBudget: conn.maxTokens || null,
    pinContextBudget: false,  // not in ConnectionState yet
    tokenPadding: 0,  // not in ConnectionState yet — padding is modal-only
    generationMode: GENERATION_MODE.chat,  // not in ConnectionState — the TC flip is modal-only
    bindPerModel: false,  // not in ConnectionState yet
    modelFreeOnly: false,  // not in ConnectionState yet
    modelGroupByOwner: false,  // not in ConnectionState yet
    temperature: conn.temperature,
    topP: conn.topP,
    minP: conn.minP,
    topK: conn.topK,
    topA: conn.topA ?? 0,
    typicalP: 1,
    tfsZ: 1,
    adaptiveTarget: -1,
    adaptiveDecay: 0.9,
    dynatempRange: 0,
    dynatempExponent: 1,
    topNSigma: 0,
    smoothingFactor: 0,
    repeatLastN: 0,
    mirostat: 0,
    mirostatTau: 5,
    mirostatEta: 0.1,
    dryMultiplier: 0,
    dryBase: 1.75,
    dryAllowedLength: 2,
    dryPenaltyLastN: -1,
    drySequenceBreakers: [],
    xtcThreshold: 0.1,
    xtcProbability: 0,
    frequencyPenalty: conn.frequencyPenalty,
    presencePenalty: conn.presencePenalty,
    repetitionPenalty: conn.repetitionPenalty,
    unifiedLinear: 1,
    unifiedQuad: 0,
    unifiedConf: 0,
    repetitionPenaltySlope: 0,
    phraseRepPen: "off",
    thinkingMode: "auto",
    maxTokens: conn.maxTokens,
    stopSequences: conn.stopSequences,
    bannedStrings: [],
    logitBias: [],
    seed: conn.seed,
    reasoningEffort: conn.reasoningEffort,
    showReasoning: conn.showReasoning,
    streamResponse: conn.streamResponse,
    customSamplers: conn.customSamplers,
  };

  saveLog.debug("connectionToSavePatch:", {
    name: patch.name,
    defaultModel: patch.defaultModel,
    visionModel: patch.visionModel,
    fields: Object.keys(patch).join(","),
  });

  return patch;
}

/** Input for {@link buildFavoriteModelSwitchPatch}. */
export interface FavoriteModelSwitchInput {
  /** The model being selected as the profile's new `defaultModel`. */
  modelId: string;
  /** LIVE context length for the model, resolved by the caller from the
   *  provider's current model list — never the favorite's star-time snapshot
   *  (`FavoriteProviderModelRecord.contextLength`). Unknown/absent keeps an
   *  already-set budget and fills the RP fallback only when no budget is set
   *  at all (via the shared rule). */
  contextLength: number | null | undefined;
  /** The profile base's current `contextBudget` (null = none). An unknown
   *  LIVE context length leaves it untouched; the RP unknown-context
   *  fallback (16 000) fills only when no budget is set at all
   *  (RP_QUICK_SWITCH_MODEL_SETTINGS_REPORT step 3). */
  currentBudget: number | null | undefined;
  /** Whether the profile has its context budget pinned. When `true`, `contextBudget` is never overwritten. */
  pinContextBudget: boolean;
  /** Per-model binding ON and the chosen model HAS a saved overlay: the
   *  overlay owns the model's generation values, so the switch writes the
   *  model and nothing else (RP_QUICK_SWITCH_MODEL_SETTINGS_REPORT step 1). */
  overlayOwned: boolean;
}

/** Result of a favorite-model switch: always a new `defaultModel`, plus an
 *  optional `contextBudget` overwrite when the budget is not pinned and no
 *  overlay owns the model's settings. */
export interface FavoriteModelSwitchPatch {
  defaultModel: string;
  contextBudget?: number;
}

/**
 * Build the profile PATCH for switching the active model from the chat-input
 * starred-models dropdown. Pure — the caller performs the actual save.
 *
 * Always sets `defaultModel`. Two ownership rules decide everything else
 * (RP_QUICK_SWITCH_MODEL_SETTINGS_REPORT step 1):
 *  - `overlayOwned` → the chosen model's saved overlay is the source of its
 *    generation values, so the base is left untouched (model-only patch).
 *  - otherwise the context budget follows the ONE shared auto-fill rule
 *    (`resolveModelContextBudget` in lib/context-autofill.ts — the same
 *    derivation the ProviderModelSelector sites use): a pinned budget is
 *    never written; a known LIVE context length is written; an unknown one
 *    keeps an already-set budget and fills the RP unknown-context fallback
 *    (16 000) only when no budget is set at all.
 *
 * The builder's former private copy of that rule (stale favorite snapshot +
 * `> 0` guard, silently skipping unknown models) was removed when this unit
 * moved the path onto the shared rule.
 */
export function buildFavoriteModelSwitchPatch(input: FavoriteModelSwitchInput): FavoriteModelSwitchPatch {
  const patch: FavoriteModelSwitchPatch = { defaultModel: input.modelId };
  if (input.overlayOwned) return patch;
  const contextBudget = resolveModelContextBudget({
    pinned: input.pinContextBudget,
    contextLength: input.contextLength,
    currentBudget: input.currentBudget,
    unknownContextBudget: RP_UNKNOWN_CONTEXT_BUDGET,
  });
  if (contextBudget !== undefined) patch.contextBudget = contextBudget;
  return patch;
}
