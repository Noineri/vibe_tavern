/**
 * @module infrastructure/ai/reasoning-effort-model
 *
 * Single SDK-model reasoning-effort policy and wire serializer (MCE-4b).
 *
 * Installed at shared model acquisition via Vercel AI SDK `wrapLanguageModel`
 * middleware (`transformParams`). All profile-owned reasoning serialization runs
 * here regardless of executor (`streamText`, `generateText`, `Output.object`,
 * RP, Co-Author Chat/Responses, agents, sidechat, assistants), independent of
 * `customSamplers`.
 */

import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import type {
  JSONObject,
  LanguageModelV4CallOptions,
  SharedV4ProviderOptions,
} from "@ai-sdk/provider";
import {
  COAUTHOR_TRANSPORT,
  GENERATION_MODE,
  MODEL_CAPABILITY_SOURCE,
  MODEL_ORACLE_DEFAULTS,
  NATIVE_REASONING_EFFORT_ORDER,
  PROVIDER_TYPE,
  REASONING_EFFORT,
  REASONING_EFFORT_INCOMPATIBLE_REASON,
  REASONING_EFFORT_MATCH,
  REASONING_EFFORT_RESOLUTION_KIND,
  isEnabledReasoningEffort,
  normalizeProviderType,
  resolveReasoningEffort,
  type EnabledReasoningEffort,
  type GenerationMode,
  type KnownNativeReasoningEffort,
  type ModelCapabilities,
  type ModelReasoningEffortDetails,
  type ProviderType,
  type ReasoningEffortFallbackDirection,
  type ReasoningEffortResolution,
} from "@vibe-tavern/domain";

import { enrichModelFacts } from "../../domain/providers/model-enrichment-service.js";
import {
  getModelOracleRuntime,
  type ModelPolicySnapshot,
} from "../../domain/providers/model-oracle-runtime.js";
import { ProviderExecutionError } from "./provider-execution-types.js";

type SdkReasoningValue = Exclude<LanguageModelV4CallOptions["reasoning"], undefined>;

/** Profile fields consumed by reasoning-effort resolution at model acquisition. */
export interface ReasoningEffortModelProfile {
  id?: string;
  providerPreset: string;
  endpoint: string;
  apiKey: string | null;
  generationMode?: GenerationMode;
  reasoningEffort?: string | null;
}

/** Input needed to resolve or wrap an SDK language model with reasoning policy. */
export interface ReasoningEffortModelContext {
  profile: ReasoningEffortModelProfile;
  modelId: string;
  transport?: string;
  policySnapshot?: ModelPolicySnapshot;
}

/** Pure wire-level decision produced for one generation request. */
export type ReasoningWirePlan =
  | { readonly action: "none"; readonly resolution?: ReasoningEffortResolution }
  | {
      readonly action: "apply";
      readonly reasoning?: SdkReasoningValue;
      readonly providerOptions?: SharedV4ProviderOptions;
      readonly resolution?: ReasoningEffortResolution;
    };

/**
 * Raised before dispatching an HTTP call when the requested reasoning choice
 * cannot be represented honestly for the target model, protocol, or direction.
 */
export class ReasoningEffortIncompatibleError extends ProviderExecutionError {
  readonly requested: string;
  readonly reason: string;

  constructor(
    message: string,
    providerType: ProviderType,
    options: { requested: string; reason: string },
  ) {
    super(message, "invalid_request", providerType);
    this.name = "ReasoningEffortIncompatibleError";
    this.requested = options.requested;
    this.reason = options.reason;
  }
}

const UNKNOWN_ENABLED_WIRE_BASELINE: Record<EnabledReasoningEffort, KnownNativeReasoningEffort> = {
  lowest: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  max: "max",
};

function hasOwnNonCatalogValue(
  sources: Partial<Record<string, string>> | undefined,
  field: string,
): boolean {
  return sources?.[field] !== MODEL_CAPABILITY_SOURCE.catalog;
}

/**
 * Aggregator catalog metadata (OpenRouter `supported_efforts` / `mandatory`)
 * describes aggregator routes rather than direct Anthropic/Google APIs
 * (Verdict line 142). Retain only static/vendor-authoritative facts here.
 */
function authoritativeCapabilitiesForDirectNativeProtocol(
  capabilities: ModelCapabilities | undefined,
): ModelCapabilities | undefined {
  if (!capabilities) return undefined;
  const keepReasoning = capabilities.reasoning !== undefined
    && hasOwnNonCatalogValue(capabilities.sources, "reasoning");
  const details = capabilities.reasoningEffort;
  const keptDetails: ModelReasoningEffortDetails | undefined = details
    ? {
        ...(details.supportedEfforts !== undefined && hasOwnNonCatalogValue(details.sources, "supportedEfforts")
          ? { supportedEfforts: details.supportedEfforts }
          : {}),
        ...(details.defaultEffort !== undefined && hasOwnNonCatalogValue(details.sources, "defaultEffort")
          ? { defaultEffort: details.defaultEffort }
          : {}),
        ...(details.defaultEnabled !== undefined && hasOwnNonCatalogValue(details.sources, "defaultEnabled")
          ? { defaultEnabled: details.defaultEnabled }
          : {}),
        ...(details.mandatory !== undefined && hasOwnNonCatalogValue(details.sources, "mandatory")
          ? { mandatory: details.mandatory }
          : {}),
      }
    : undefined;

  const hasDetails = keptDetails !== undefined && Object.keys(keptDetails).length > 0;
  if (!keepReasoning && !hasDetails) return undefined;
  return {
    ...(keepReasoning ? { reasoning: capabilities.reasoning } : {}),
    ...(hasDetails ? { reasoningEffort: keptDetails } : {}),
  };
}

function formatIncompatibleError(
  resolution: Extract<ReasoningEffortResolution, { kind: "incompatible" }>,
  context: { providerType: ProviderType; providerPreset: string; modelId: string },
): ReasoningEffortIncompatibleError {
  const target = `${context.providerPreset}/${context.modelId || "(default)"}`;
  switch (resolution.reason) {
    case REASONING_EFFORT_INCOMPATIBLE_REASON.reasoningUnsupported:
      return new ReasoningEffortIncompatibleError(
        `Model '${target}' does not support reasoning effort ('${resolution.requested}').`,
        context.providerType,
        { requested: resolution.requested, reason: resolution.reason },
      );
    case REASONING_EFFORT_INCOMPATIBLE_REASON.reasoningMandatory:
      return new ReasoningEffortIncompatibleError(
        `Model '${target}' requires reasoning and cannot disable it ('off').`,
        context.providerType,
        { requested: resolution.requested, reason: resolution.reason },
      );
    case REASONING_EFFORT_INCOMPATIBLE_REASON.noEnabledEfforts:
      return new ReasoningEffortIncompatibleError(
        `Model '${target}' supports only disabling reasoning and has no enabled effort levels for '${resolution.requested}'.`,
        context.providerType,
        { requested: resolution.requested, reason: resolution.reason },
      );
    case REASONING_EFFORT_INCOMPATIBLE_REASON.noCandidateInDirection:
      return new ReasoningEffortIncompatibleError(
        `Effort '${resolution.requested}' is unavailable for '${target}' with no candidate in fallback direction '${resolution.direction}'.`,
        context.providerType,
        { requested: resolution.requested, reason: resolution.reason },
      );
    case REASONING_EFFORT_INCOMPATIBLE_REASON.unrecognizedEffort:
      return new ReasoningEffortIncompatibleError(
        `Unrecognized reasoning effort value '${resolution.requested}' for '${target}'.`,
        context.providerType,
        { requested: resolution.requested, reason: resolution.reason },
      );
  }
}

// ---------------------------------------------------------------------------
// Direct Anthropic rules (matches installed @ai-sdk/anthropic@4.0.105)
// ---------------------------------------------------------------------------

type AnthropicReasoningClassification =
  | { readonly family: "either-or"; readonly supportsDisable: true; readonly ladder: readonly KnownNativeReasoningEffort[] }
  | { readonly family: "adaptive"; readonly supportsDisable: boolean; readonly ladder: readonly KnownNativeReasoningEffort[] }
  | { readonly family: "budget"; readonly supportsDisable: true };

const ANTHROPIC_ADAPTIVE_LADDER: readonly KnownNativeReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const ANTHROPIC_EITHER_OR_45_LADDER: readonly KnownNativeReasoningEffort[] = ["low", "medium", "high"];
const ANTHROPIC_EITHER_OR_46_LADDER: readonly KnownNativeReasoningEffort[] = ["low", "medium", "high", "max"];

function classifyAnthropicModel(modelId: string): AnthropicReasoningClassification {
  const lower = modelId.toLowerCase();
  // Mirror @ai-sdk/anthropic runtimeRules non-disableable adaptive models first.
  if (
    lower.includes("claude-opus-5-5")
    || lower.includes("claude-sonnet-5-5")
    || lower.includes("claude-fable-5")
  ) {
    return { family: "adaptive", supportsDisable: false, ladder: ANTHROPIC_ADAPTIVE_LADDER };
  }
  // VT owner ruling (2026-10-04): either/or effort-only preserves sampling.
  if (/opus-4-[5-6]|sonnet-4-[6-9]/i.test(modelId)) {
    return {
      family: "either-or",
      supportsDisable: true,
      ladder: /opus-4-5/i.test(modelId) ? ANTHROPIC_EITHER_OR_45_LADDER : ANTHROPIC_EITHER_OR_46_LADDER,
    };
  }
  const isLegacyExplicit =
    !lower.includes("claude-")
    || /claude-(?:instant(?:-|$)|v?2(?=$|[-.:])|3(?=$|[-.]))/i.test(modelId)
    || lower.includes("claude-sonnet-4-5")
    || lower.includes("claude-haiku-4-5")
    || lower.includes("claude-opus-4-1")
    || /claude-(?:sonnet|opus)-4(?:-|@)/i.test(modelId);
  if (!isLegacyExplicit) {
    return { family: "adaptive", supportsDisable: true, ladder: ANTHROPIC_ADAPTIVE_LADDER };
  }
  return { family: "budget", supportsDisable: true };
}

function resolveAnthropicPlan(input: {
  modelId: string;
  requested: string;
  direction: ReasoningEffortFallbackDirection;
  capabilities: ModelCapabilities | undefined;
}): ReasoningWirePlan {
  const authoritative = authoritativeCapabilitiesForDirectNativeProtocol(input.capabilities);
  if (authoritative?.reasoning === false) {
    if (input.requested === REASONING_EFFORT.off) return { action: "none" };
    throw new ReasoningEffortIncompatibleError(
      `Anthropic model '${input.modelId || "(default)"}' does not support reasoning effort ('${input.requested}').`,
      PROVIDER_TYPE.anthropic,
      { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.reasoningUnsupported },
    );
  }

  const classification = classifyAnthropicModel(input.modelId);
  if (classification.family === "budget") {
    if (input.requested === REASONING_EFFORT.off) {
      return { action: "apply", reasoning: "none" };
    }
    if (!isEnabledReasoningEffort(input.requested)) {
      throw new ReasoningEffortIncompatibleError(
        `Unrecognized reasoning effort '${input.requested}'.`,
        PROVIDER_TYPE.anthropic,
        { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.unrecognizedEffort },
      );
    }
    if (authoritative?.reasoningEffort?.supportedEfforts) {
      const resolved = resolveReasoningEffort({
        requested: input.requested,
        capabilities: authoritative,
        direction: input.direction,
      });
      if (resolved.kind === REASONING_EFFORT_RESOLUTION_KIND.incompatible) {
        throw formatIncompatibleError(resolved, {
          providerType: PROVIDER_TYPE.anthropic,
          providerPreset: "anthropic",
          modelId: input.modelId,
        });
      }
      if (
        resolved.kind === REASONING_EFFORT_RESOLUTION_KIND.resolved
        && resolved.match !== REASONING_EFFORT_MATCH.disableToken
        && resolved.match !== REASONING_EFFORT_MATCH.reasoningUnsupported
      ) {
        return { action: "apply", reasoning: resolved.nativeEffort, resolution: resolved };
      }
    }
    return { action: "apply", reasoning: UNKNOWN_ENABLED_WIRE_BASELINE[input.requested] };
  }

  const nativeCapabilities: ModelCapabilities = {
    reasoning: true,
    reasoningEffort: {
      supportedEfforts: classification.supportsDisable
        ? [...classification.ladder, "none"]
        : [...classification.ladder],
      ...(classification.supportsDisable ? {} : { mandatory: true }),
    },
  };
  const resolved = resolveReasoningEffort({
    requested: input.requested,
    capabilities: authoritative?.reasoningEffort?.supportedEfforts ? authoritative : nativeCapabilities,
    direction: input.direction,
  });
  if (resolved.kind === REASONING_EFFORT_RESOLUTION_KIND.incompatible) {
    throw formatIncompatibleError(resolved, {
      providerType: PROVIDER_TYPE.anthropic,
      providerPreset: "anthropic",
      modelId: input.modelId,
    });
  }
  if (resolved.kind === REASONING_EFFORT_RESOLUTION_KIND.auto) return { action: "none" };
  if (resolved.kind === REASONING_EFFORT_RESOLUTION_KIND.resolved && resolved.match === REASONING_EFFORT_MATCH.disableToken) {
    return { action: "apply", reasoning: "none", resolution: resolved };
  }
  const effort = resolved.kind === REASONING_EFFORT_RESOLUTION_KIND.resolved
    ? resolved.nativeEffort
    : isEnabledReasoningEffort(input.requested)
      ? UNKNOWN_ENABLED_WIRE_BASELINE[input.requested]
      : undefined;
  if (!effort) {
    throw new ReasoningEffortIncompatibleError(
      `Anthropic model '${input.modelId}' cannot satisfy reasoning choice '${input.requested}'.`,
      PROVIDER_TYPE.anthropic,
      { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.noCandidateInDirection },
    );
  }
  if (classification.family === "either-or") {
    return {
      action: "apply",
      providerOptions: { anthropic: { effort } },
      resolution: resolved,
    };
  }
  return { action: "apply", reasoning: effort, resolution: resolved };
}

// ---------------------------------------------------------------------------
// Direct Google Classic & Interactions rules (@ai-sdk/google@4.0.121)
// ---------------------------------------------------------------------------

function isGoogleLevelModel(modelId: string): boolean {
  const isGemini = /(^|[/.])gemini-/i.test(modelId);
  if (!isGemini) return false;
  const isGemini1 = /(^|[/.])gemini-1(?:[.-]|$)/i.test(modelId);
  const isGemini2 = /(^|[/.])gemini-2(?:[.-]|$)/i.test(modelId);
  const isRobotics = /(^|[/.])gemini-robotics-er-1\.5(?:[.-]|$)/i.test(modelId);
  const isGemini3ProImage = modelId.includes("gemini-3-pro-image");
  return !(isGemini1 || isGemini2 || isRobotics || isGemini3ProImage);
}

function getGoogleLevelLadder(modelId: string): readonly KnownNativeReasoningEffort[] {
  const isHydrogen = /(^|[/.])gemini-4-hydrogen(?:-|$)/i.test(modelId);
  if (isHydrogen) return ["low", "medium", "high", "xhigh"];

  const modelName = /(?:^|[/.])(gemini-[^/]*)$/i.exec(modelId)?.[1]?.toLowerCase() ?? "";
  let minLevel: "minimal" | "low" = "minimal";
  if (modelName === "gemini-flash-latest") {
    minLevel = "low";
  } else {
    const proMatch = /^gemini-(\d+)(?:\.\d+)?-pro(?:$|-)/.exec(modelName);
    if (proMatch && Number(proMatch[1]) >= 3) {
      minLevel = "low";
    } else {
      const flashMatch = /^gemini-(\d+)\.(\d+)-flash(?:$|-(?!lite(?:-|$)))/.exec(modelName);
      if (flashMatch) {
        const major = Number(flashMatch[1]);
        const minor = Number(flashMatch[2]);
        if (major > 3 || (major === 3 && minor >= 7)) minLevel = "low";
      }
    }
  }
  return minLevel === "low"
    ? ["low", "medium", "high"]
    : ["minimal", "low", "medium", "high"];
}

function resolveGooglePlan(input: {
  providerType: typeof PROVIDER_TYPE.google | typeof PROVIDER_TYPE.googleInteractions;
  modelId: string;
  requested: string;
  direction: ReasoningEffortFallbackDirection;
  capabilities: ModelCapabilities | undefined;
}): ReasoningWirePlan {
  const authoritative = authoritativeCapabilitiesForDirectNativeProtocol(input.capabilities);
  if (authoritative?.reasoning === false) {
    if (input.requested === REASONING_EFFORT.off) return { action: "none" };
    throw new ReasoningEffortIncompatibleError(
      `Google model '${input.modelId}' does not support reasoning effort ('${input.requested}').`,
      input.providerType,
      { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.reasoningUnsupported },
    );
  }

  if (input.providerType === PROVIDER_TYPE.googleInteractions) {
    if (input.requested === REASONING_EFFORT.off) {
      throw new ReasoningEffortIncompatibleError(
        `Google Interactions API does not support disabling thinking for '${input.modelId}'.`,
        input.providerType,
        { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.reasoningMandatory },
      );
    }
    const ladder = getGoogleLevelLadder(input.modelId);
    const resolved = resolveReasoningEffort({
      requested: input.requested,
      capabilities: { reasoning: true, reasoningEffort: { supportedEfforts: ladder, mandatory: true } },
      direction: input.direction,
    });
    if (resolved.kind === REASONING_EFFORT_RESOLUTION_KIND.incompatible) {
      throw formatIncompatibleError(resolved, {
        providerType: input.providerType,
        providerPreset: input.providerType,
        modelId: input.modelId,
      });
    }
    if (resolved.kind !== REASONING_EFFORT_RESOLUTION_KIND.resolved) {
      throw new ReasoningEffortIncompatibleError(
        `Google Interactions API cannot resolve reasoning effort '${input.requested}' for '${input.modelId}'.`,
        input.providerType,
        { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.noCandidateInDirection },
      );
    }
    return {
      action: "apply",
      providerOptions: { google: { thinkingLevel: resolved.nativeEffort } },
      resolution: resolved,
    };
  }

  if (isGoogleLevelModel(input.modelId)) {
    const ladder = getGoogleLevelLadder(input.modelId);
    const resolved = resolveReasoningEffort({
      requested: input.requested,
      capabilities: { reasoning: true, reasoningEffort: { supportedEfforts: ladder, mandatory: true } },
      direction: input.direction,
    });
    if (resolved.kind === REASONING_EFFORT_RESOLUTION_KIND.incompatible) {
      throw formatIncompatibleError(resolved, {
        providerType: input.providerType,
        providerPreset: input.providerType,
        modelId: input.modelId,
      });
    }
    if (
      resolved.kind !== REASONING_EFFORT_RESOLUTION_KIND.resolved
      || resolved.match === REASONING_EFFORT_MATCH.disableToken
      || resolved.match === REASONING_EFFORT_MATCH.reasoningUnsupported
    ) {
      throw new ReasoningEffortIncompatibleError(
        `Google level model '${input.modelId}' cannot resolve reasoning effort '${input.requested}'.`,
        input.providerType,
        { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.noCandidateInDirection },
      );
    }
    return { action: "apply", reasoning: resolved.nativeEffort, resolution: resolved };
  }

  // Gemini budget format (`2.5-flash`, `2.5-pro`, `gemini-3-pro-image`, etc.)
  const minBudget = input.modelId.toLowerCase().includes("2.5-pro") ? 128 : 0;
  if (input.requested === REASONING_EFFORT.off) {
    if (minBudget > 0) {
      throw new ReasoningEffortIncompatibleError(
        `Google model '${input.modelId}' enforces a minimum thinking budget (${minBudget} tokens) and cannot disable thinking.`,
        input.providerType,
        { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.reasoningMandatory },
      );
    }
    return { action: "apply", reasoning: "none" };
  }
  if (!isEnabledReasoningEffort(input.requested)) {
    throw new ReasoningEffortIncompatibleError(
      `Unrecognized reasoning effort '${input.requested}'.`,
      input.providerType,
      { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.unrecognizedEffort },
    );
  }
  return { action: "apply", reasoning: UNKNOWN_ENABLED_WIRE_BASELINE[input.requested] };
}

// ---------------------------------------------------------------------------
// OpenAI Responses table inspection (matches @ai-sdk/openai)
// ---------------------------------------------------------------------------

type OpenAiResponsesModelInfo =
  | { readonly recognized: false }
  | { readonly recognized: true; readonly isReasoningModel: false }
  | { readonly recognized: true; readonly isReasoningModel: true; readonly efforts: readonly string[] };

const GPT6_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const GPT6_CONFIGURABLE_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const GPT5_ALL_EFFORTS = [
  ["minimal", "low", "medium", "high"],
  ["none", "low", "medium", "high"],
  ["none", "low", "medium", "high", "xhigh"],
  ["none", "low", "medium", "high", "xhigh", "max"],
] as const;

function inspectOpenAiResponsesModel(modelId: string): OpenAiResponsesModelInfo {
  const oMatch = /^o(\d+)(?:-|$)/i.exec(modelId);
  const gptMatch = /^gpt-(\d+)(?:\.(\d+))?(?:-(.+))?$/i.exec(modelId);
  const isGpt4o = /^gpt-4o(?:-|$)/i.test(modelId);
  if (!oMatch && !gptMatch && !isGpt4o) {
    return { recognized: false };
  }
  const major = gptMatch ? Number(gptMatch[1]) : 0;
  const minor = gptMatch?.[2] !== undefined ? Number(gptMatch[2]) : undefined;
  const variant = gptMatch?.[3]?.toLowerCase();
  const isGptChat = gptMatch !== null && minor === undefined && (variant?.startsWith("chat") ?? false);
  const isReasoning = oMatch !== null || (gptMatch !== null && major >= 5 && !isGptChat);

  if (!isReasoning) {
    return { recognized: true, isReasoningModel: false };
  }
  if (oMatch) {
    return { recognized: true, isReasoningModel: true, efforts: ["low", "medium", "high"] };
  }
  if (major >= 6) {
    const isConfigurable = /^gpt-(?:6-sol|6-luna|6\.1-terra)$/i.test(modelId);
    return {
      recognized: true,
      isReasoningModel: true,
      efforts: isConfigurable ? GPT6_CONFIGURABLE_EFFORTS : GPT6_EFFORTS,
    };
  }
  const minorValue = minor ?? 0;
  const efforts = minorValue === 0
    ? GPT5_ALL_EFFORTS[0]
    : minorValue === 1
      ? GPT5_ALL_EFFORTS[1]
      : minorValue < 6
        ? GPT5_ALL_EFFORTS[2]
        : GPT5_ALL_EFFORTS[3];
  return { recognized: true, isReasoningModel: true, efforts };
}

function resolveResponsesPlan(input: {
  providerPreset: string;
  modelId: string;
  requested: string;
  direction: ReasoningEffortFallbackDirection;
  capabilities: ModelCapabilities | undefined;
}): ReasoningWirePlan {
  const resolution = resolveReasoningEffort({
    requested: input.requested,
    capabilities: input.capabilities,
    direction: input.direction,
  });
  if (resolution.kind === REASONING_EFFORT_RESOLUTION_KIND.incompatible) {
    throw formatIncompatibleError(resolution, {
      providerType: PROVIDER_TYPE.openaiCompat,
      providerPreset: input.providerPreset,
      modelId: input.modelId,
    });
  }
  if (resolution.kind === REASONING_EFFORT_RESOLUTION_KIND.auto) return { action: "none" };
  if (
    resolution.kind === REASONING_EFFORT_RESOLUTION_KIND.resolved
    && resolution.match === REASONING_EFFORT_MATCH.reasoningUnsupported
  ) {
    return { action: "none" };
  }

  const sdkInfo = inspectOpenAiResponsesModel(input.modelId);
  const needsForceReasoning = !sdkInfo.recognized || !sdkInfo.isReasoningModel;

  let wireEffort: string;
  let finalResolution: ReasoningEffortResolution | undefined = resolution;

  if (resolution.kind === REASONING_EFFORT_RESOLUTION_KIND.resolved) {
    wireEffort = resolution.nativeEffort;
  } else if (sdkInfo.recognized) {
    if (!sdkInfo.isReasoningModel) {
      if (input.requested === REASONING_EFFORT.off) return { action: "none" };
      throw new ReasoningEffortIncompatibleError(
        `Model '${input.providerPreset}/${input.modelId}' does not support reasoning effort ('${input.requested}').`,
        PROVIDER_TYPE.openaiCompat,
        { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.reasoningUnsupported },
      );
    }
    const sdkResolution = resolveReasoningEffort({
      requested: input.requested,
      capabilities: { reasoning: true, reasoningEffort: { supportedEfforts: sdkInfo.efforts } },
      direction: input.direction,
    });
    if (sdkResolution.kind === REASONING_EFFORT_RESOLUTION_KIND.incompatible) {
      throw formatIncompatibleError(sdkResolution, {
        providerType: PROVIDER_TYPE.openaiCompat,
        providerPreset: input.providerPreset,
        modelId: input.modelId,
      });
    }
    if (sdkResolution.kind === REASONING_EFFORT_RESOLUTION_KIND.unknown && input.requested === REASONING_EFFORT.off) {
      throw new ReasoningEffortIncompatibleError(
        `OpenAI model '${input.modelId}' does not support disabling reasoning ('off').`,
        PROVIDER_TYPE.openaiCompat,
        { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.reasoningMandatory },
      );
    }
    if (sdkResolution.kind === REASONING_EFFORT_RESOLUTION_KIND.resolved) {
      if (sdkResolution.match === REASONING_EFFORT_MATCH.reasoningUnsupported) {
        return { action: "none", resolution: sdkResolution };
      }
      wireEffort = sdkResolution.nativeEffort;
      finalResolution = sdkResolution;
    } else if (isEnabledReasoningEffort(input.requested)) {
      wireEffort = UNKNOWN_ENABLED_WIRE_BASELINE[input.requested];
    } else {
      throw new ReasoningEffortIncompatibleError(
        `Unrecognized reasoning effort '${input.requested}'.`,
        PROVIDER_TYPE.openaiCompat,
        { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.unrecognizedEffort },
      );
    }
  } else {
    if (input.requested === REASONING_EFFORT.off) {
      wireEffort = "none";
    } else if (isEnabledReasoningEffort(input.requested)) {
      wireEffort = UNKNOWN_ENABLED_WIRE_BASELINE[input.requested];
    } else {
      throw new ReasoningEffortIncompatibleError(
        `Unrecognized reasoning effort '${input.requested}'.`,
        PROVIDER_TYPE.openaiCompat,
        { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.unrecognizedEffort },
      );
    }
  }

  return {
    action: "apply",
    providerOptions: {
      openai: {
        ...(needsForceReasoning ? { forceReasoning: true } : {}),
        reasoningEffort: wireEffort,
      },
    },
    resolution: finalResolution,
  };
}

// ---------------------------------------------------------------------------
// OpenAI-compatible Chat Completions (including llamacpp/unsloth chat)
// ---------------------------------------------------------------------------

function openaiCompatNamespace(providerType: ProviderType): string {
  if (providerType === PROVIDER_TYPE.llamaCpp) return "llamacpp";
  if (providerType === PROVIDER_TYPE.unsloth) return "unsloth";
  return "openai_compat";
}

function isZaiPreset(providerPreset: string): boolean {
  return providerPreset === "zai" || providerPreset === "zai-coding";
}

function resolveOpenAiCompatChatPlan(input: {
  providerType: ProviderType;
  providerPreset: string;
  modelId: string;
  requested: string;
  direction: ReasoningEffortFallbackDirection;
  capabilities: ModelCapabilities | undefined;
}): ReasoningWirePlan {
  const resolution = resolveReasoningEffort({
    requested: input.requested,
    capabilities: input.capabilities,
    direction: input.direction,
  });

  if (resolution.kind === REASONING_EFFORT_RESOLUTION_KIND.auto) return { action: "none" };
  if (resolution.kind === REASONING_EFFORT_RESOLUTION_KIND.incompatible) {
    throw formatIncompatibleError(resolution, {
      providerType: input.providerType,
      providerPreset: input.providerPreset,
      modelId: input.modelId,
    });
  }
  if (
    resolution.kind === REASONING_EFFORT_RESOLUTION_KIND.resolved
    && resolution.match === REASONING_EFFORT_MATCH.reasoningUnsupported
  ) {
    return { action: "none", resolution };
  }

  const namespace = openaiCompatNamespace(input.providerType);

  if (resolution.kind === REASONING_EFFORT_RESOLUTION_KIND.resolved) {
    if (resolution.match === REASONING_EFFORT_MATCH.disableToken) {
      if (isZaiPreset(input.providerPreset) && resolution.nativeEffort !== "off") {
        return {
          action: "apply",
          providerOptions: { [namespace]: { thinking: { type: "disabled" } } },
          resolution,
        };
      }
      if (resolution.nativeEffort === "none") {
        return { action: "apply", reasoning: "none", resolution };
      }
      return {
        action: "apply",
        providerOptions: { [namespace]: { reasoningEffort: resolution.nativeEffort } },
        resolution,
      };
    }
    return { action: "apply", reasoning: resolution.nativeEffort, resolution };
  }

  // `unknown` (absent/empty/opaque ladder or absent disable token)
  if (input.requested === REASONING_EFFORT.off) {
    if (isZaiPreset(input.providerPreset)) {
      return {
        action: "apply",
        providerOptions: { [namespace]: { thinking: { type: "disabled" } } },
        resolution,
      };
    }
    return { action: "apply", reasoning: "none", resolution };
  }
  if (isEnabledReasoningEffort(input.requested)) {
    return { action: "apply", reasoning: UNKNOWN_ENABLED_WIRE_BASELINE[input.requested], resolution };
  }
  throw new ReasoningEffortIncompatibleError(
    `Unrecognized reasoning effort '${input.requested}'.`,
    input.providerType,
    { requested: input.requested, reason: REASONING_EFFORT_INCOMPATIBLE_REASON.unrecognizedEffort },
  );
}

// ---------------------------------------------------------------------------
// Public resolution + middleware seam
// ---------------------------------------------------------------------------

/** Resolve the deterministic reasoning-effort wire action for one model call. */
export function resolveReasoningWirePlan(context: ReasoningEffortModelContext): ReasoningWirePlan {
  const { profile, modelId, policySnapshot } = context;
  const providerPreset = policySnapshot?.providerPreset ?? profile.providerPreset;
  const providerType = normalizeProviderType(providerPreset);
  const transport = policySnapshot?.transport ?? context.transport ?? COAUTHOR_TRANSPORT.chatCompletions;
  const requested = policySnapshot ? policySnapshot.requested : (profile.reasoningEffort ?? undefined);
  const direction = policySnapshot ? policySnapshot.direction : MODEL_ORACLE_DEFAULTS.reasoningEffortFallbackDirection;

  if (requested === undefined || requested === null || requested === REASONING_EFFORT.auto) {
    return { action: "none" };
  }

  const isUnsupportedProtocol =
    providerType === PROVIDER_TYPE.koboldCpp
    || providerType === PROVIDER_TYPE.novelai
    || providerType === PROVIDER_TYPE.ollama
    || profile.generationMode === GENERATION_MODE.completion
    || providerPreset === "novelai_oa";

  if (isUnsupportedProtocol) {
    const reason = isEnabledReasoningEffort(requested) || requested === REASONING_EFFORT.off
      ? REASONING_EFFORT_INCOMPATIBLE_REASON.reasoningUnsupported
      : REASONING_EFFORT_INCOMPATIBLE_REASON.unrecognizedEffort;
    const modeNote = profile.generationMode === GENERATION_MODE.completion
      ? "text completion mode"
      : `provider '${providerPreset}'`;
    throw new ReasoningEffortIncompatibleError(
      `Reasoning effort ('${requested}') is not supported by ${modeNote}.`,
      providerType,
      { requested, reason },
    );
  }

  const facts = policySnapshot
    ? policySnapshot.facts
    : enrichModelFacts({ providerPreset, modelId, vendor: {} }, getModelOracleRuntime());
  const capabilities = facts.capabilities;

  if (providerType === PROVIDER_TYPE.anthropic) {
    return resolveAnthropicPlan({ modelId, requested, direction, capabilities });
  }

  if (providerType === PROVIDER_TYPE.google || providerType === PROVIDER_TYPE.googleInteractions) {
    return resolveGooglePlan({ providerType, modelId, requested, direction, capabilities });
  }

  if (transport === COAUTHOR_TRANSPORT.responses) {
    return resolveResponsesPlan({ providerPreset, modelId, requested, direction, capabilities });
  }

  return resolveOpenAiCompatChatPlan({
    providerType,
    providerPreset,
    modelId,
    requested,
    direction,
    capabilities,
  });
}

function isJsonObject(value: unknown): value is JSONObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mergeProviderOptions(
  base: SharedV4ProviderOptions | undefined,
  patch: SharedV4ProviderOptions,
): SharedV4ProviderOptions {
  const merged: SharedV4ProviderOptions = base ? { ...base } : {};
  for (const [namespace, value] of Object.entries(patch)) {
    const existing = merged[namespace];
    merged[namespace] = isJsonObject(existing) ? { ...existing, ...value } : value;
  }
  return merged;
}

/** Build AI SDK middleware that injects the resolved reasoning policy right before each call. */
export function createReasoningEffortMiddleware(
  context: ReasoningEffortModelContext,
): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",
    async transformParams({ params }) {
      const plan = resolveReasoningWirePlan(context);
      if (plan.action === "none") return params;
      return {
        ...params,
        ...(plan.reasoning !== undefined ? { reasoning: plan.reasoning } : {}),
        ...(plan.providerOptions !== undefined
          ? { providerOptions: mergeProviderOptions(params.providerOptions, plan.providerOptions) }
          : {}),
      };
    },
  };
}

/** Wrap a resolved SDK model with the application's reasoning-effort policy middleware. */
export function wrapModelWithReasoningEffort(
  input: ReasoningEffortModelContext & { model: LanguageModel },
): LanguageModel {
  if (typeof input.model === "string") {
    throw new Error("Cannot wrap a string model identifier with reasoning-effort middleware.");
  }
  return wrapLanguageModel({
    model: input.model,
    middleware: createReasoningEffortMiddleware(input),
  });
}
