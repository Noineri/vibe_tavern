/**
 * One strict Responses model policy for the ChatGPT plan route (plan SO-31,
 * wave 3 items 1–2).
 *
 * `createOpenAiPlanResponsesModel` builds the SDK Responses model for the
 * pinned plan endpoint over the private transport fetch (the token is
 * materialized per request by the SO-31 invocation seam — never as an API
 * key) and wraps it with the plan policy:
 *
 * 1. **Developer mapping at the SDK-compatible seam.** The installed
 *    `@ai-sdk/openai` reads `providerOptions.openai.systemMessageMode` per
 *    call (default: developer only for reasoning models, explicit system
 *    items otherwise — rejected by the plan route). The wrapper forces
 *    `systemMessageMode: "developer"` on every call, so every model rides
 *    the route with developer items, in trace order.
 * 2. **Unsupported fields and tool types are stripped** from the call
 *    options: the sampler fields the route forbids (`temperature`, `top_p`,
 *    `max_output_tokens`) never reach the SDK, the mandatory `store:false`
 *    is forced so the SDK's stateless-request behavior is exact, and only
 *    function tools and the `openai.custom` provider tool survive. A tool
 *    choice naming a stripped tool is refused before any outbound request.
 *    The transport's shared wire sanitizer ({@link ../domain/providers/siwc/openai-plan-invocation.js})
 *    enforces the same policy on the actual outgoing body as defense in
 *    depth.
 * 3. **Nonstreaming calls aggregate the required stream.** The plan route
 *    refuses `stream:false`, so `doGenerate` runs the model's streaming path
 *    and aggregates it, succeeding only when the raw `response.completed`
 *    event arrives; a `response.failed` event, an incomplete response, or a
 *    stream that ends without completion is a failure — never a silent
 *    partial.
 * 4. **Terminal plan failures halt automatic retries.** The SDK's retry
 *    predicate keys on `APICallError.isRetryable`; a terminal plan state (a
 *    usage limit above all) is re-thrown non-retryable before the retry can
 *    re-fire the request — no repeated paid provider calls, no silent replay
 *    (SO-37, wave 3 item 7). The temporary provider-failure state keeps its
 *    bounded retry.
 *
 * Streaming calls pass through with the same option policy; the route's
 * mandatory `stream:true` is applied by the SDK's streaming path.
 *
 * @module infrastructure/ai/openai-plan-model-wrapper
 */

import { createOpenAI } from "@ai-sdk/openai";
import { APICallError } from "@ai-sdk/provider";
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4FunctionTool, LanguageModelV4GenerateResult, LanguageModelV4ProviderTool, LanguageModelV4StreamPart, LanguageModelV4ToolChoice, LanguageModelV4Usage, SharedV4ProviderMetadata, SharedV4Warning } from "@ai-sdk/provider";
import { CHATGPT_PLAN_ENDPOINT, PROVIDER_TYPE } from "@vibe-tavern/domain";
import type { LanguageModel } from "ai";
import type { ProviderFetch } from "../../domain/providers/provider-fetch-factory.js";
import { ProviderExecutionError } from "./provider-execution-types.js";
import { classifyOpenAiPlanError, OPENAI_PLAN_TERMINAL_RECOVERY_CATEGORIES } from "./provider-error-classifier.js";

/** Fixed placeholder for `createOpenAI`'s required string key: the real
 * credential is materialized per request at the transport boundary, so the
 * placeholder only keeps the SDK from consulting `OPENAI_API_KEY`. */
const OPENAI_PLAN_TRANSPORT_KEY_PLACEHOLDER = "materialized-per-request-by-openai-plan-invocation";

/** Fixed, credential-free failure vocabulary for the plan model policy;
 * SO-37's classifier owns the user-facing mapping. */
export type OpenAiPlanResponsesFailureReason =
  | "tool_choice_unsupported"
  | "stream_incomplete"
  | "stream_without_completion";

export class OpenAiPlanResponsesError extends ProviderExecutionError {
  readonly reason: OpenAiPlanResponsesFailureReason;

  constructor(reason: OpenAiPlanResponsesFailureReason, message: string, options?: { cause?: unknown }) {
    // The plan route's own states (SO-37): a pre-request unsupported-tool
    // refusal is the plan route's unsupported-input state; the stream
    // failures keep their placeholder until the classifier upgrades them
    // from the kept cause's typed code.
    super(message, reason === "tool_choice_unsupported" ? "plan_unsupported" : "empty_response", PROVIDER_TYPE.openaiCompat, options);
    this.name = "OpenAiPlanResponsesError";
    this.reason = reason;
  }
}

/**
 * Re-throw a failed plan model call with the TERMINAL plan failures marked
 * non-retryable. The AI SDK's retry predicate keys on
 * `APICallError.isRetryable === true`, and a `response.failed` frame that
 * arrives BEFORE any output surfaces as exactly such a retryable APICallError
 * (the provider derives a 500 for the plan-limit code), so without this mark
 * the SDK's default two retries would silently re-fire the whole request —
 * repeated paid provider calls a plan usage limit must never cause. The
 * original message, status, and payload are preserved so downstream
 * classification is unchanged; the temporary provider-failure state keeps its
 * flag, because its prescribed recovery IS a bounded retry.
 */
function withoutAutomaticPlanRetry(error: unknown): unknown {
  const category = classifyOpenAiPlanError(error);
  if (category === undefined || !OPENAI_PLAN_TERMINAL_RECOVERY_CATEGORIES.has(category)) return error;
  if (!APICallError.isInstance(error) || error.isRetryable !== true) return error;
  return new APICallError({
    message: error.message,
    url: error.url,
    requestBodyValues: error.requestBodyValues,
    statusCode: error.statusCode,
    responseHeaders: error.responseHeaders,
    responseBody: error.responseBody,
    data: error.data,
    isRetryable: false,
    cause: error,
  });
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The tool declarations the plan route supports: VT function tools plus the
 * SDK's custom provider tool; every hosted tool type is stripped. */
function isSupportedPlanModelTool(tool: LanguageModelV4FunctionTool | LanguageModelV4ProviderTool): boolean {
  return tool.type === "function" || (tool.type === "provider" && tool.id === "openai.custom");
}

/** The v4 `error` part payload is not always an Error instance: the SDK's
 * provider stream error is a marked plain object carrying `message`, and a
 * `response.failed` frame can fall through as the raw object. Extract the
 * provider's own message when present — SO-37 reads the cause for codes. */
function streamErrorPayloadMessage(payload: unknown): string | null {
  if (!isJsonObject(payload)) return null;
  if (typeof payload.message === "string") return payload.message;
  const response = isJsonObject(payload.response) ? payload.response : undefined;
  const innerError = isJsonObject(response?.error) ? response.error : undefined;
  return typeof innerError?.message === "string" ? innerError.message : null;
}

/**
 * Apply the plan policy to one call's options before they reach the SDK:
 * strip the forbidden sampler fields, force developer mapping and the
 * mandatory `store:false`, and reduce the tools to the supported subset. The
 * wire sanitizer at the transport is the second, request-level enforcement
 * of the same policy.
 */
function sanitizePlanCallOptions(options: LanguageModelV4CallOptions): LanguageModelV4CallOptions {
  const sanitized: LanguageModelV4CallOptions = { ...options };
  delete sanitized.temperature;
  delete sanitized.topP;
  delete sanitized.maxOutputTokens;

  const existingOpenaiOptions = isJsonObject(sanitized.providerOptions?.openai) ? sanitized.providerOptions.openai : undefined;
  sanitized.providerOptions = {
    ...sanitized.providerOptions,
    openai: { ...existingOpenaiOptions, systemMessageMode: "developer", store: false },
  };

  const toolChoice: LanguageModelV4ToolChoice | undefined = sanitized.toolChoice;
  if (toolChoice?.type === "tool") {
    const namedSurvivingTool = sanitized.tools?.some((tool) => isSupportedPlanModelTool(tool) && tool.name === toolChoice.toolName) ?? false;
    if (!namedSurvivingTool) {
      throw new OpenAiPlanResponsesError(
        "tool_choice_unsupported",
        `The plan route cannot force the tool '${toolChoice.toolName}' because it is not among the supported function and custom tools.`,
      );
    }
  }
  if (sanitized.tools !== undefined) {
    const keptTools = sanitized.tools.filter(isSupportedPlanModelTool);
    if (keptTools.length === 0) {
      delete sanitized.tools;
      delete sanitized.toolChoice;
    } else {
      sanitized.tools = keptTools;
    }
  }
  return sanitized;
}

/** The raw SSE chunk type behind a v4 `raw` stream part (present only when
 * the inner call is asked for raw chunks). */
function rawChunkType(rawValue: unknown): string | null {
  return isJsonObject(rawValue) && typeof rawValue.type === "string" ? rawValue.type : null;
}

type AggregatedEntry =
  | { readonly kind: "text"; readonly id: string; text: string }
  | { readonly kind: "reasoning"; readonly id: string; text: string }
  | { readonly kind: "tool-call"; readonly part: Extract<LanguageModelV4StreamPart, { type: "tool-call" }> };

/** SDK EOF can emit a finish without a provider terminal event. Never
 * forward that finish as a successful chat/agent turn. */
function requireStreamCompletion(stream: ReadableStream<LanguageModelV4StreamPart>, includeRawChunks: boolean) {
  let completed = false;
  let incomplete = false;
  let failed = false;
  let finished = false;
  const failIncomplete = (controller: TransformStreamDefaultController<LanguageModelV4StreamPart>) => {
    if (failed || finished) return;
    failed = true;
    controller.enqueue({
      type: "error",
      error: incomplete
        ? new OpenAiPlanResponsesError("stream_incomplete", "The ChatGPT plan response ended incomplete.")
        : new OpenAiPlanResponsesError("stream_without_completion", "The ChatGPT plan response ended without completion."),
    });
  };
  return stream.pipeThrough(new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
    transform(part, controller) {
      if (part.type === "raw") {
        const type = rawChunkType(part.rawValue);
        if (type === "response.completed") completed = true;
        if (type === "response.incomplete") incomplete = true;
        if (!includeRawChunks) return;
      }
      if (part.type === "error") failed = true;
      if (part.type === "finish") {
        if (!completed || failed || incomplete) {
          failIncomplete(controller);
          return;
        }
        finished = true;
      }
      controller.enqueue(part);
    },
    flush: failIncomplete,
  }));
}

/**
 * Aggregate the plan route's required stream into a nonstreaming result,
 * succeeding only through the raw `response.completed` event. A provider
 * error event, an incomplete response, or a stream that ends without
 * completion throws — never a silent partial.
 */
async function aggregatePlanStream(stream: ReadableStream<LanguageModelV4StreamPart>): Promise<LanguageModelV4GenerateResult> {
  const entries: AggregatedEntry[] = [];
  const entryById = new Map<string, AggregatedEntry>();
  let usage: LanguageModelV4Usage | undefined;
  let finishReason: LanguageModelV4GenerateResult["finishReason"] | undefined;
  let providerMetadata: SharedV4ProviderMetadata | undefined;
  let warnings: SharedV4Warning[] = [];
  let completed = false;

  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value: part } = await reader.read();
      if (done) break;
      switch (part.type) {
        case "stream-start":
          warnings = part.warnings;
          break;
        case "text-start":
        case "reasoning-start": {
          const entry: AggregatedEntry = part.type === "text-start"
            ? { kind: "text", id: part.id, text: "" }
            : { kind: "reasoning", id: part.id, text: "" };
          entries.push(entry);
          entryById.set(part.id, entry);
          break;
        }
        case "text-delta":
        case "reasoning-delta": {
          // The installed SDK emits text/reasoning deltas without a start
          // part when no output item was announced — create lazily, keeping
          // first-sight order.
          let entry: AggregatedEntry | undefined = entryById.get(part.id);
          if (entry === undefined) {
            entry = part.type === "text-delta"
              ? { kind: "text", id: part.id, text: "" }
              : { kind: "reasoning", id: part.id, text: "" };
            entries.push(entry);
            entryById.set(part.id, entry);
          }
          if (entry.kind !== "tool-call") entry.text += part.delta;
          break;
        }
        case "tool-call":
          entries.push({ kind: "tool-call", part });
          break;
        case "raw": {
          const chunkType = rawChunkType(part.rawValue);
          if (chunkType === "response.completed") completed = true;
          if (chunkType === "response.incomplete") {
            throw new OpenAiPlanResponsesError("stream_incomplete", "The plan route response ended incomplete; it is not a completed result.");
          }
          break;
        }
        case "error": {
          if (part.error instanceof Error) throw part.error;
          throw new OpenAiPlanResponsesError(
            "stream_without_completion",
            streamErrorPayloadMessage(part.error) ?? "The plan route stream failed without a completed response.",
            { cause: part.error },
          );
        }
        case "finish":
          usage = part.usage;
          finishReason = part.finishReason;
          providerMetadata = part.providerMetadata;
          break;
        default:
          break;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (!completed) {
    throw new OpenAiPlanResponsesError("stream_without_completion", "The plan route stream ended without a completed response.");
  }
  if (finishReason === undefined || usage === undefined) {
    throw new OpenAiPlanResponsesError("stream_without_completion", "The plan route stream completed without a terminal event.");
  }

  const content: LanguageModelV4GenerateResult["content"] = [];
  for (const entry of entries) {
    if (entry.kind === "tool-call") {
      content.push(entry.part);
      continue;
    }
    if (entry.text.length > 0) content.push(entry.kind === "text" ? { type: "text", text: entry.text } : { type: "reasoning", text: entry.text });
  }
  return {
    content,
    finishReason,
    usage,
    warnings,
    ...(providerMetadata !== undefined ? { providerMetadata } : {}),
  };
}

/**
 * Wrap an SDK Responses model with the strict plan policy. Exposed for the
 * wave-4 local helper, which constructs its own transport fetch and reuses
 * this exact policy; the direct route goes through
 * {@link createOpenAiPlanResponsesModel}.
 */
export function wrapOpenAiPlanResponsesModel(inner: LanguageModelV4): LanguageModel {
  return {
    specificationVersion: "v4",
    provider: inner.provider,
    modelId: inner.modelId,
    supportedUrls: inner.supportedUrls,
    doStream: async (options) => {
      try {
        const result = await inner.doStream({ ...sanitizePlanCallOptions(options), includeRawChunks: true });
        return { ...result, stream: requireStreamCompletion(result.stream, options.includeRawChunks === true) };
      } catch (error) {
        throw withoutAutomaticPlanRetry(error);
      }
    },
    doGenerate: async (options) => {
      try {
        const result = await inner.doStream({ ...sanitizePlanCallOptions(options), includeRawChunks: true });
        return await aggregatePlanStream(result.stream);
      } catch (error) {
        throw withoutAutomaticPlanRetry(error);
      }
    },
  };
}

export interface OpenAiPlanResponsesModelInput {
  /** The model identifier exactly as selected on the profile. */
  readonly model: string;
  /** The private plan transport from the SO-31 invocation seam: it
   * materializes the account's bearer token per request and enforces the
   * shared wire sanitizer on the actual outgoing body. */
  readonly transportFetch: ProviderFetch;
}

/**
 * Build the ChatGPT-plan Responses model for the pinned plan endpoint and
 * wrap it with the strict plan policy. The endpoint is pinned here regardless
 * of the profile's stored fields; the credential never appears in the model.
 */
export function createOpenAiPlanResponsesModel(input: OpenAiPlanResponsesModelInput): LanguageModel {
  const provider = createOpenAI({
    apiKey: OPENAI_PLAN_TRANSPORT_KEY_PLACEHOLDER,
    baseURL: CHATGPT_PLAN_ENDPOINT,
    fetch: input.transportFetch,
  });
  return wrapOpenAiPlanResponsesModel(provider.responses(input.model));
}
