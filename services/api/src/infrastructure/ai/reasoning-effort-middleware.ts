import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import type { JSONObject, SharedV4ProviderOptions } from "@ai-sdk/provider";
import { COAUTHOR_TRANSPORT, REASONING_EFFORT } from "@vibe-tavern/domain";
import { getModelOracleRuntime, type ModelPolicySnapshot } from "../../domain/providers/model-oracle-runtime.js";
import { resolveReasoningWirePlan, type ReasoningEffortModelContext } from "./reasoning-effort-model.js";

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

function createReasoningEffortMiddleware(context: ReasoningEffortModelContext): LanguageModelMiddleware {
  const profile = { ...context.profile };
  const runtime = getModelOracleRuntime();
  let snapshot: Promise<ModelPolicySnapshot | undefined> | undefined;
  return {
    specificationVersion: "v4",
    async transformParams({ params }) {
      const requested = profile.reasoningEffort;
      // Pin one cache-only read for all SDK steps on this acquired model. Auto
      // needs no metadata and explicit snapshots already carry the authority.
      const policySnapshot = context.policySnapshot ?? (requested && requested !== REASONING_EFFORT.auto
        ? await (snapshot ??= Promise.resolve(runtime.capturePolicySnapshot?.({
          profile: { ...profile, reasoningEffort: requested },
          modelId: context.modelId,
          transport: context.transport ?? COAUTHOR_TRANSPORT.chatCompletions,
        })))
        : undefined);
      const plan = resolveReasoningWirePlan({ ...context, profile, policySnapshot });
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
