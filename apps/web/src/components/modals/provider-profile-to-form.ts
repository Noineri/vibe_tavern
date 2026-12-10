/**
 * Hydrates the Provider modal's editable form from a stored profile. Pure.
 * Extracted from `ProviderModal.tsx` (arch-gate baseline: extract, never trim);
 * a new profile's context budget starts at {@link NEW_PROFILE_CONTEXT_BUDGET}.
 */
import { GENERATION_MODE, normalizeProviderType, PROVIDER_AUTH_KIND, PROVIDER_PROFILE_GENERATION_DEFAULTS as D, PROVIDER_TYPE } from "@vibe-tavern/domain";
import type { GenerationMode, OpenRouterModelPreference, OpenRouterModelPreferences, ProviderAuthorization, ProviderGenerationFormat, ProviderProxyMode } from "@vibe-tavern/domain";
import type { ProviderProfileRecord } from "../../api/types.js";
import { NEW_PROFILE_CONTEXT_BUDGET } from "../../lib/new-profile-defaults.js";
import { NOVELAI_SAMPLER_FORM_DEFAULTS, type ProviderSamplerValues } from "../../lib/provider-sampler-values.js";
import { normalizeOpenAiCompatibleBaseUrl } from "../../openai-compatible.js";
import { PROVIDER_PRESETS } from "../../provider-presets.js";

export interface FormState extends ProviderSamplerValues {
  id: string;
  name: string;
  providerPreset: string;
  baseUrl: string;
  apiKey: string;
  hasStoredApiKey: boolean;
  /** A plan draft can be selected before choosing its exact account or link. */
  authorization?: ProviderAuthorization | { authKind: typeof PROVIDER_AUTH_KIND.chatgptPlan; planBinding: null };
  model: string;
  visionModel: string;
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
  maxTokens: number;
  contextBudget: number;
  pinContextBudget: boolean;
  /** Token padding (LS-1d) — safety margin subtracted from the context budget. */
  tokenPadding: number;
  /** Generation mode (LS-2a): chat (default) vs raw text completion. Profile-level. */
  generationMode: GenerationMode;
  /** Profile-level toggle: when true, the binding dropdown (Wave 5) is enabled
   *  and saves route sampler writes to the selected model's overlay instead of
   *  the profile base. Persisted on the profile (Wave 1 column). */
  bindPerModel: boolean;
  /** Model-list display prefs (MODEL_LIST_FILTERS) — persisted on the profile. */
  modelFreeOnly: boolean;
  modelGroupByOwner: boolean;
  /** The model currently selected in the binding dropdown, or null when no
   *  model is picked (or binding is OFF). Drives overlay save routing + the
   *  "Editing: <model>" badge. Not persisted on the profile — UI-only state. */
  editingModelId: string | null;
  stopSequences: string[];
  bannedStrings: string[];
  logitBias: Array<{ tokenId: number; bias: number; text?: string; sourceText?: string; model?: string }>;
  seed: string | null;
  reasoningEffort: string;
  showReasoning: boolean;
  streamResponse: boolean;
  customSamplers: boolean;
  proxyMode: ProviderProxyMode;
  proxyId: string | null;
  /** Last-applied named sampler set (LOCAL_SUPPORT_PLAN LS-5a) — the sampler
   *  panel's dropdown pre-selection + dirty-dot baseline. Profile-level: never
   *  routes to a model overlay. null = "no set". */
  samplerSetId: string | null;
  /** LS-10: the provider-side generation format (the format block under the
   *  Chat/Text switch). Null = unset — the active preset's format keeps
   *  applying as the fallback source (supervisor decision (c)). */
  generationFormat: ProviderGenerationFormat | null;
  /** Per-model OpenRouter preferences (route pin, cache, warning, warming), independent of sampler overlays. */
  openRouterModelPreferences?: OpenRouterModelPreferences;
  /** Model IDs whose OpenRouter preferences were edited in this form session. */
  dirtyOpenRouterModels?: readonly string[];
}

function tryParseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export function isOfficialOpenRouterApiBaseUrl(endpoint: string): boolean {
  const url = tryParseUrl(normalizeOpenAiCompatibleBaseUrl(endpoint));
  return !!url
    && url.protocol === "https:"
    && url.hostname === "openrouter.ai"
    && !url.port
    && !url.username
    && !url.password
    && !url.search
    && !url.hash
    && url.pathname === "/api/v1";
}

export function isOfficialOpenRouterChatRoute(route: {
  endpoint: string;
  providerPreset: string;
  generationMode?: GenerationMode;
  authorization?: { authKind: string } | null;
}): boolean {
  const authKind = route.authorization?.authKind ?? PROVIDER_AUTH_KIND.apiKey;
  return isOfficialOpenRouterApiBaseUrl(route.endpoint)
    && normalizeProviderType(route.providerPreset) === PROVIDER_TYPE.openaiCompat
    && (route.generationMode ?? GENERATION_MODE.chat) === GENERATION_MODE.chat
    && authKind === PROVIDER_AUTH_KIND.apiKey;
}

function cloneOpenRouterModelPreference(entry: OpenRouterModelPreference): OpenRouterModelPreference {
  return {
    ...entry,
    ...(entry.cache ? { cache: { ...entry.cache } } : {}),
  };
}

export function cloneOpenRouterModelPreferences(
  preferences?: OpenRouterModelPreferences,
): OpenRouterModelPreferences {
  if (!preferences) return {};
  const cloned: OpenRouterModelPreferences = {};
  for (const [modelId, entry] of Object.entries(preferences)) {
    if (!modelId) continue;
    cloned[modelId] = cloneOpenRouterModelPreference(entry);
  }
  return cloned;
}

export function readOpenRouterModelPreference(
  source: { openRouterModelPreferences?: OpenRouterModelPreferences } | null | undefined,
  modelId: string | null | undefined,
): OpenRouterModelPreference | undefined {
  const key = modelId?.trim() ?? "";
  if (!key) return undefined;
  return source?.openRouterModelPreferences?.[key];
}

export type OpenRouterPreferenceFormCarrier = Pick<
  FormState,
  "openRouterModelPreferences" | "dirtyOpenRouterModels"
>;

export function patchOpenRouterModelPreference<T extends OpenRouterPreferenceFormCarrier>(
  form: T,
  modelId: string,
  patch: Partial<OpenRouterModelPreference>,
): T {
  const key = modelId.trim();
  if (!key) return form;
  const current = form.openRouterModelPreferences?.[key];
  const nextEntry = cloneOpenRouterModelPreference({
    ...current,
    ...patch,
    ...(patch.cache !== undefined ? { cache: { ...patch.cache } } : {}),
  });
  const dirty = form.dirtyOpenRouterModels ?? [];
  return {
    ...form,
    openRouterModelPreferences: {
      ...cloneOpenRouterModelPreferences(form.openRouterModelPreferences),
      [key]: nextEntry,
    },
    dirtyOpenRouterModels: dirty.includes(key) ? dirty : [...dirty, key],
  };
}

export function extractDirtyOpenRouterModelPreferences(
  form: Pick<FormState, "openRouterModelPreferences" | "dirtyOpenRouterModels">,
): OpenRouterModelPreferences | undefined {
  const dirty = form.dirtyOpenRouterModels;
  if (!dirty || dirty.length === 0) return undefined;
  const patch: OpenRouterModelPreferences = {};
  for (const rawModelId of dirty) {
    const key = rawModelId.trim();
    if (!key) continue;
    const entry = form.openRouterModelPreferences?.[key];
    patch[key] = entry ? cloneOpenRouterModelPreference(entry) : {};
  }
  return Object.keys(patch).length > 0 ? patch : undefined;
}

export function clearDirtyOpenRouterModels(
  form: FormState,
  savedModels?: readonly string[],
): FormState {
  const current = form.dirtyOpenRouterModels;
  if (!current || current.length === 0) return form;
  if (!savedModels) {
    return { ...form, dirtyOpenRouterModels: [] };
  }
  const cleared = new Set(savedModels.map((id) => id.trim()));
  return {
    ...form,
    dirtyOpenRouterModels: current.filter((id) => !cleared.has(id.trim())),
  };
}

export function applySavedOpenRouterModelPreferences(
  form: FormState,
  savedProfile: Pick<ProviderProfileRecord, "openRouterModelPreferences">,
  savedModels?: readonly string[],
): FormState {
  const nextPreferences = cloneOpenRouterModelPreferences(savedProfile.openRouterModelPreferences);
  const nextDirty = savedModels
    ? (form.dirtyOpenRouterModels ?? []).filter((id) => !savedModels.includes(id))
    : [];
  for (const modelId of nextDirty) {
    const draftEntry = form.openRouterModelPreferences?.[modelId];
    if (draftEntry !== undefined) {
      nextPreferences[modelId] = cloneOpenRouterModelPreference(draftEntry);
    }
  }
  return {
    ...form,
    openRouterModelPreferences: nextPreferences,
    dirtyOpenRouterModels: nextDirty,
  };
}

export function profileToForm(p: ProviderProfileRecord): FormState {
  const preset = PROVIDER_PRESETS.find((f) => f.id === p.providerPreset)
    ?? PROVIDER_PRESETS.find((f) => f.type === p.providerPreset && f.baseUrl === p.endpoint);
  const authorization = p.authorization;
  return {
    id: p.id, name: p.name, providerPreset: preset?.id ?? "",
    ...(authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan && {
      authorization: { authKind: authorization.authKind, planBinding: authorization.planBinding },
    }),
    baseUrl: p.endpoint, apiKey: "", hasStoredApiKey: p.hasStoredApiKey,
    model: p.defaultModel ?? "", visionModel: p.visionModel ?? "", temperature: p.temperature, topP: p.topP,
    minP: p.minP, topK: p.topK, topA: p.topA,
    typicalP: p.typicalP ?? D.typicalP,
    tfsZ: p.tfsZ ?? D.tfsZ,
    adaptiveTarget: p.adaptiveTarget ?? D.adaptiveTarget,
    adaptiveDecay: p.adaptiveDecay ?? D.adaptiveDecay,
    dynatempRange: p.dynatempRange ?? D.dynatempRange,
    dynatempExponent: p.dynatempExponent ?? D.dynatempExponent,
    topNSigma: p.topNSigma ?? D.topNSigma,
    smoothingFactor: p.smoothingFactor ?? D.smoothingFactor,
    repeatLastN: p.repeatLastN ?? D.repeatLastN,
    dryPenaltyLastN: p.dryPenaltyLastN ?? D.dryPenaltyLastN,
    mirostat: p.mirostat ?? D.mirostat,
    mirostatTau: p.mirostatTau ?? D.mirostatTau,
    mirostatEta: p.mirostatEta ?? D.mirostatEta,
    dryMultiplier: p.dryMultiplier ?? D.dryMultiplier,
    dryBase: p.dryBase ?? D.dryBase,
    dryAllowedLength: p.dryAllowedLength ?? D.dryAllowedLength,
    drySequenceBreakers: p.drySequenceBreakers ?? [...D.drySequenceBreakers],
    xtcThreshold: p.xtcThreshold ?? D.xtcThreshold,
    xtcProbability: p.xtcProbability ?? D.xtcProbability,
    frequencyPenalty: p.frequencyPenalty,
    presencePenalty: p.presencePenalty,
    repetitionPenalty: p.repetitionPenalty,
    ...NOVELAI_SAMPLER_FORM_DEFAULTS, // NAI-1a convoy: wire fields arrive in NAI-1b
    maxTokens: p.maxTokens, contextBudget: p.contextBudget ?? NEW_PROFILE_CONTEXT_BUDGET, pinContextBudget: p.pinContextBudget ?? D.pinContextBudget,
    tokenPadding: p.tokenPadding ?? 0,
    generationMode: p.generationMode ?? GENERATION_MODE.chat,
    bindPerModel: p.bindPerModel ?? false,
    modelFreeOnly: p.modelFreeOnly ?? false,
    modelGroupByOwner: p.modelGroupByOwner ?? false,
    editingModelId: null,
    stopSequences: p.stopSequences,
    bannedStrings: p.bannedStrings ?? [...D.bannedStrings],
    logitBias: p.logitBias ?? [...D.logitBias],
    seed: p.seed ?? D.seed, showReasoning: p.showReasoning,
    reasoningEffort: p.reasoningEffort,
    streamResponse: p.streamResponse,
    customSamplers: p.customSamplers ?? D.customSamplers,
    proxyMode: p.proxyMode ?? "inherit",
    proxyId: p.proxyId ?? null,
    samplerSetId: p.samplerSetId ?? D.samplerSetId,
    generationFormat: p.generationFormat ?? null,
    openRouterModelPreferences: cloneOpenRouterModelPreferences(p.openRouterModelPreferences),
    dirtyOpenRouterModels: [],
  };
}
