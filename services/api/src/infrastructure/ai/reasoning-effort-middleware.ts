import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import type { JSONObject, LanguageModelV4CallOptions, LanguageModelV4FinishReason, LanguageModelV4StreamPart, SharedV4ProviderOptions } from "@ai-sdk/provider";
import { COAUTHOR_TRANSPORT, REASONING_EFFORT } from "@vibe-tavern/domain";
import { getModelOracleRuntime, type ModelPolicySnapshot } from "../../domain/providers/model-oracle-runtime.js";
import { resolveReasoningWirePlan, type ReasoningEffortModelContext } from "./reasoning-effort-model.js";
import { createEffortFallback } from "./reasoning-effort-fallback.js";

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

function successfulFinish(reason: LanguageModelV4FinishReason): boolean {
  return reason.unified === "stop" || reason.unified === "length" || reason.unified === "tool-calls";
}

function learnOnStreamCompletion(learn: () => Promise<void>): TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart> {
  let finished = false;
  let failed = false;
  let hasOutput = false;
  return new TransformStream({
    transform(part, controller) {
      if (part.type === "error") failed = true;
      if (part.type === "text-delta" || part.type === "reasoning-delta" || part.type === "tool-call") hasOutput = true;
      if (part.type === "finish") finished = successfulFinish(part.finishReason);
      controller.enqueue(part);
    },
    async flush() {
      if (finished && hasOutput && !failed) await learn();
    },
  });
}

function createReasoningEffortMiddleware(context: ReasoningEffortModelContext): LanguageModelMiddleware {
  const profile = { ...context.profile };
  const runtime = getModelOracleRuntime();
  const attempt = createEffortFallback(runtime);
  let snapshot: Promise<ModelPolicySnapshot | undefined> | undefined;
  async function prepare(params: LanguageModelV4CallOptions) {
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
    if (plan.action === "none") return { params, plan, policy: policySnapshot };
    const projected = {
      ...params,
      ...(plan.reasoning !== undefined ? { reasoning: plan.reasoning } : {}),
      ...(plan.providerOptions !== undefined
        ? { providerOptions: mergeProviderOptions(params.providerOptions, plan.providerOptions) }
        : {}),
    };
    return { params: projected, plan, policy: policySnapshot };
  }
  return {
    specificationVersion: "v4",
    async wrapGenerate({ params, model }) {
      return attempt({
        ...await prepare(params), run: options => model.doGenerate(options),
        async onSuccess(result, learn) {
          if (successfulFinish(result.finishReason) && result.content.length) await learn();
          return result;
        },
      });
    },
    async wrapStream({ params, model }) {
      return attempt({
        ...await prepare(params), run: options => model.doStream(options),
        async onSuccess(result, learn) {
          return { ...result, stream: result.stream.pipeThrough(learnOnStreamCompletion(learn)) };
        },
      });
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
