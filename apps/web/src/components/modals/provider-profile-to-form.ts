/**
 * Hydrates the Provider modal's editable form from a stored profile. Pure.
 * Extracted from `ProviderModal.tsx` (arch-gate baseline: extract, never trim);
 * a new profile's context budget starts at {@link NEW_PROFILE_CONTEXT_BUDGET}.
 */
import { GENERATION_MODE, PROVIDER_AUTH_KIND, PROVIDER_PROFILE_GENERATION_DEFAULTS as D } from "@vibe-tavern/domain";
import type { GenerationMode, ProviderAuthorization, ProviderGenerationFormat, ProviderProxyMode } from "@vibe-tavern/domain";
import type { ProviderProfileRecord } from "../../api/types.js";
import { NEW_PROFILE_CONTEXT_BUDGET } from "../../lib/new-profile-defaults.js";
import { NOVELAI_SAMPLER_FORM_DEFAULTS, type ProviderSamplerValues } from "../../lib/provider-sampler-values.js";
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
  };
}
