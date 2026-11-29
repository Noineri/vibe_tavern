import { APICallError, type LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { COAUTHOR_TRANSPORT, NATIVE_REASONING_EFFORT_ORDER, PROVIDER_TYPE, REASONING_EFFORT,
  isEnabledReasoningEffort, isRecord, normalizeProviderType, type KnownNativeReasoningEffort } from "@vibe-tavern/domain";
import type { ModelOracleRuntime, ModelPolicySnapshot } from "../../domain/providers/model-oracle-runtime.js";
import type { ModelEffortScope } from "../../domain/providers/model-effort-cache.js";
import type { ReasoningWirePlan } from "./reasoning-effort-model.js";

function nativeEffort(value: unknown): KnownNativeReasoningEffort | undefined {
  return NATIVE_REASONING_EFFORT_ORDER.find(effort => effort === value);
}

function wireField(body: unknown, responses: boolean): unknown {
  if (typeof body === "string") {
    try { body = JSON.parse(body); }
    catch { return undefined; }
  }
  if (!isRecord(body)) return undefined;
  return responses ? (isRecord(body.reasoning) ? body.reasoning.effort : undefined) : body.reasoning_effort;
}

function provenRefusal(error: unknown, sent: KnownNativeReasoningEffort, responses: boolean): boolean {
  if (!APICallError.isInstance(error) || error.isRetryable || (error.statusCode !== 400 && error.statusCode !== 422)) return false;
  if (!isRecord(error.data) || !isRecord(error.data.error)) return false;
  const detail = error.data.error;
  return detail.param === (responses ? "reasoning.effort" : "reasoning_effort")
    && (detail.code === "unsupported_value" || detail.code === "invalid_enum_value")
    && wireField(error.requestBodyValues, responses) === sent;
}

function nextEffort(scope: ModelEffortScope, plan: ReasoningWirePlan, refused: KnownNativeReasoningEffort): KnownNativeReasoningEffort | undefined {
  const reported = plan.resolution?.provenance.orderedLadder;
  const ladder = reported?.length ? reported : NATIVE_REASONING_EFFORT_ORDER;
  const higher = !reported?.length && scope.requested === REASONING_EFFORT.max ? false
    : !reported?.length && scope.requested === REASONING_EFFORT.lowest ? true
    : scope.direction === "higher";
  const rank = NATIVE_REASONING_EFFORT_ORDER.indexOf(refused);
  return higher
    ? ladder.find(effort => NATIVE_REASONING_EFFORT_ORDER.indexOf(effort) > rank)
    : ladder.findLast(effort => NATIVE_REASONING_EFFORT_ORDER.indexOf(effort) < rank);
}

/** One retry budget per acquired model, closed once any operation returns output or a stream. */
export function createEffortFallback(runtime: ModelOracleRuntime) {
  let admitted = false;
  let retrySpent = false;
  let replacement: KnownNativeReasoningEffort | undefined;

  return async function attempt<T extends { request?: { body?: unknown } }>(input: {
    policy: ModelPolicySnapshot | undefined;
    plan: ReasoningWirePlan;
    params: LanguageModelV4CallOptions;
    run: (params: LanguageModelV4CallOptions) => PromiseLike<T>;
    onSuccess: (result: T, learn: () => Promise<void>) => Promise<T>;
  }): Promise<T> {
    const { policy, plan, params, run, onSuccess } = input;
    const responses = policy?.transport === COAUTHOR_TRANSPORT.responses;
    const slot = plan.action === "apply" && (responses ? plan.providerOptions?.openai?.reasoningEffort : plan.reasoning);
    const base = nativeEffort(slot);
    if (!policy?.providerProfileId || !isEnabledReasoningEffort(policy.requested) || !base
        || normalizeProviderType(policy.providerPreset) !== PROVIDER_TYPE.openaiCompat
        || !runtime.effortCache || !runtime.learnEffortFallback) {
      const result = await run(params);
      admitted = true;
      return result;
    }

    const scope: ModelEffortScope = {
      providerProfileId: policy.providerProfileId, modelId: policy.modelId, transport: policy.transport,
      configuration: policy.configuration, requested: policy.requested, direction: policy.direction,
    };
    const learned = runtime.effortCache.lookup(scope);
    const first = replacement ?? nativeEffort(learned?.accepted) ?? base;
    const withEffort = (effort: KnownNativeReasoningEffort): LanguageModelV4CallOptions => responses ? {
      ...params, providerOptions: { ...params.providerOptions, openai: { ...params.providerOptions?.openai, reasoningEffort: effort } },
    } : { ...params, reasoning: effort };

    let result: T;
    try {
      result = await run(first === base ? params : withEffort(first));
    } catch (error) {
      if (params.abortSignal?.aborted || !provenRefusal(error, first, responses)) throw error;
      if (learned?.accepted === first) {
        // The in-memory eviction is synchronous, regardless of persistence.
        void runtime.effortCache.forget(learned).catch(() => console.warn("[model-oracle] Stale effort eviction could not be persisted."));
      }
      if (admitted || retrySpent) throw error;
      const next = nextEffort(scope, plan, first);
      if (!next) throw error;
      retrySpent = true;
      replacement = next;
      result = await run(withEffort(next));
    }
    admitted = true;
    const accepted = replacement;
    if (!accepted || wireField(result.request?.body, responses) !== accepted) return result;
    return onSuccess(result, async () => {
      if (!params.abortSignal?.aborted && replacement === accepted) {
        // Clear the retry's learning authority once, keeping the admitted value
        // on subsequent tool steps (the cache updates synchronously).
        replacement = undefined;
        await runtime.learnEffortFallback?.(scope, accepted);
      }
    });
  };
}
