/**
 * Non-streaming provider executor using Vercel AI SDK generateText().
 *
 * Makes a single non-streaming API call and returns the complete response.
 * Avoids SSE stream collection issues with providers that don't terminate
 * their streaming responses correctly (e.g. nanoGPT).
 */

import { generateText, isStepCount } from "ai";
import type { ProviderMetadata } from "ai";
import type { ExtractedToolCall, ExtractedToolResult, GenerationResult } from "./provider-execution-types.js";
import type { OpenRouterObservation, ProviderExecutionInput } from "./provider-execution-types.js";
import { resolveModel, resolveCompletionFormatHandoff, toSdkMessages, prepareSdkMessages, prepareProviderTools } from "./provider-executor-utils.js";
import { buildSamplerConfig } from "./sampler-mapper.js";
import { COAUTHOR_TRANSPORT, normalizeProviderType } from "@vibe-tavern/domain";
import { wrapProviderExecutionError } from "./provider-error-wrapper.js";
import { serializeProviderResponseTrace } from "./provider-response-trace.js";
import { cancelled } from "../../shared/errors.js";
import { logSendDebug } from "../../shared/send-debug-log.js";
import { resolveProviderFetchForProfile } from "../../domain/providers/provider-fetch-factory.js";
import { prepareOpenRouterRpFetch } from "./openrouter-rp-routing.js";
import { associateFlexEvidence, type FlexDispatchEvidence } from "./openrouter-flex-retry.js";
import { prepareAttachmentMedia } from "./attachment-media.js";

/** Loose `step.content` part shape — we only consume `tool-error` parts. */
type NonstreamingToolContentPart = {
  type: string;
  toolCallId?: string;
  toolName?: string;
  input?: unknown;
  error?: unknown;
};

interface NonstreamingToolStep {
  toolCalls?: ReadonlyArray<{
    toolCallId: string;
    toolName: string;
    input?: unknown;
    providerMetadata?: ProviderMetadata;
  }>;
  // AI SDK v6: toolResults holds SUCCESSFUL executions only. A failed execute()
  // surfaces as a `tool-error` part in `content`, NOT a toolResults entry.
  // Reading only toolResults orphaned failed calls (their toolCall was recorded
  // but no result), which broke the next turn's history reconstruction with
  // "Tool result is missing for tool call X" — see extractNonstreamingToolInteractions.
  toolResults?: ReadonlyArray<{
    toolCallId: string;
    toolName: string;
    input?: unknown;
    output: unknown;
  }>;
  content?: ReadonlyArray<NonstreamingToolContentPart>;
}

/** Normalize AI SDK completed steps without dropping provider replay metadata. */
export function extractNonstreamingToolInteractions(
  steps: ReadonlyArray<NonstreamingToolStep>,
): { toolCalls: ExtractedToolCall[]; toolResults: ExtractedToolResult[] } {
  const toolCalls: ExtractedToolCall[] = [];
  const toolResults: ExtractedToolResult[] = [];

  for (const step of steps) {
    for (const tc of step.toolCalls ?? []) {
      toolCalls.push({
        toolCallId: tc.toolCallId,
        toolName: tc.toolName,
        args: tc.input && typeof tc.input === "object" && !Array.isArray(tc.input)
          ? tc.input as Record<string, unknown>
          : {},
        ...(tc.providerMetadata ? { providerOptions: tc.providerMetadata } : {}),
      });
    }
    for (const tr of step.toolResults ?? []) {
      toolResults.push({
        toolCallId: tr.toolCallId,
        toolName: tr.toolName,
        args: tr.input && typeof tr.input === "object" && !Array.isArray(tr.input)
          ? tr.input as Record<string, unknown>
          : {},
        result: tr.output,
        isError: false,
      });
    }
    // AI SDK v6: a failed execute() is a `tool-error` part in step.content, not
    // a toolResults entry. Synthesize an error result so the call is not
    // orphaned (its toolCall was already recorded above). Without this, the
    // next turn's history reconstruction throws "Tool result is missing for
    // tool call X" and the chat deadlocks after any failed tool call.
    for (const part of step.content ?? []) {
      if (part.type !== "tool-error") continue;
      const id = part.toolCallId;
      if (!id) continue;
      if (toolResults.some((r) => r.toolCallId === id)) continue; // already has a (success) result
      const matchedCall = toolCalls.find((c) => c.toolCallId === id);
      toolResults.push({
        toolCallId: id,
        toolName: part.toolName ?? matchedCall?.toolName ?? "",
        args: matchedCall?.args ?? {},
        result: part.error instanceof Error
          ? { error: part.error.message }
          : { error: part.error != null ? String(part.error) : "tool execution error" },
        isError: true,
      });
    }
  }

  return { toolCalls, toolResults };
}

export async function nonstreamingProviderExecute(
  input: ProviderExecutionInput,
): Promise<GenerationResult> {
  let evidence: FlexDispatchEvidence | undefined;
  let observations: OpenRouterObservation[] | undefined;
  try {
    const providerFetch = await resolveProviderFetchForProfile(input.profile);
    // LS-3b/c: thread the preset's generation format (TC mode only) to the
    // completion seam — manual sequences render through it; auto resolves per
    // protocol capability (backend template on llama-server, default else).
    const format = resolveCompletionFormatHandoff(input.profile, input.prompt.completionFormat);
    const inference = await prepareOpenRouterRpFetch(input, providerFetch);
    evidence = inference.evidence;
    observations = inference.observations;
    const model = resolveModel(input.profile, input.model, input.transport, inference.fetch, format, { policySnapshot: input.policySnapshot, plan: input.plan });
    const { messages, visionGate, hasAttachments, visionDescriptions } = await prepareAttachmentMedia(toSdkMessages(input.prompt), input, providerFetch);

    const { conversationMessages } = await prepareSdkMessages(messages, {
      prefill: input.prefill,
      continuationFallback: input.continuationFallback,
      providerType: normalizeProviderType(input.profile.providerPreset),
      ...(hasAttachments ? { visionGate, assetLoader: input.assetLoader } : {}),
    });

    // Responses rejects OpenAI-compatible advanced sampler/provider options.
    // Co-Author keeps only its explicit output-token limit on this transport.
    const samplerConfig = input.transport === COAUTHOR_TRANSPORT.responses
      ? { maxOutputTokens: input.profile.maxTokens }
      : buildSamplerConfig(input.profile, input.model);
    if (input.overrideMaxTokens != null) {
      samplerConfig.maxOutputTokens = input.overrideMaxTokens;
    }
    // SUM-2: per-call temperature override (e.g. summary generation cools the
    // sampler). Applied after buildSamplerConfig so it wins over the profile.
    if (input.overrideTemperature != null) {
      samplerConfig.temperature = input.overrideTemperature;
    }
    // See stream-provider-executor.ts: stateless multi-step on the Responses
    // transport requires `store: false` so the SDK serializes each complete
    // function_call + function_call_output pair into every follow-up request.
    // Default store:true assumes previousResponseId chaining we don't do.
    const responsesProviderOptions =
      input.transport === COAUTHOR_TRANSPORT.responses ? { openai: { store: false } } : undefined;
    const providerTools = prepareProviderTools(input.tools);
    logSendDebug("provider.nonstream.samplerConfig", {
      providerType: input.profile.providerPreset,
      samplerConfig,
    });
    const sentConfig = {
      systemRole: conversationMessages.some((m) => m.role === "system") ? "system" as const : undefined,
      samplerConfig: samplerConfig as Record<string, unknown>,
      messageCount: conversationMessages.length,
      ...(visionDescriptions?.length ? { visionDescriptions } : {}),
    };
    logSendDebug("provider.nonstream.sentConfig", sentConfig);

    const result = await generateText({
      model,
      messages: conversationMessages,
      allowSystemInMessages: true,
      abortSignal: input.signal,
      ...(inference.flex ? { maxRetries: 0 } : {}),
      // v7 excludes response bodies by default; opt back in so the provider-response-trace
      // (serializeProviderResponseStep) keeps capturing bodies as it did on v6.
      include: { responseBody: true },
      ...samplerConfig,
      ...(responsesProviderOptions ? { providerOptions: responsesProviderOptions } : {}),
      ...(providerTools ? { tools: providerTools } : {}),
      toolCallConcurrency: 1,
      ...(providerTools && input.maxSteps ? { stopWhen: isStepCount(input.maxSteps) } : {}),
    });

    logSendDebug("provider.nonstream.result", {
      textLength: result.text.length,
      textPreview: result.text.slice(0, 200),
      reasoningLength: result.reasoningText?.length ?? undefined,
      reasoningPartsCount: result.reasoning.length ?? undefined,
      finishReason: result.finishReason,
      usage: result.usage
        ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, totalTokens: result.usage.totalTokens }
        : null,
      providerMetadata: result.providerMetadata
        ? JSON.stringify(result.providerMetadata).slice(0, 500)
        : null,
      stepsCount: result.steps.length ?? undefined,
    });

    // AI SDK v6 completed tool calls carry provider replay metadata separately
    // from their parsed input. Preserve both through the same persisted history
    // path used by streaming calls; Gemini 3 requires thoughtSignature on replay.
    const {
      toolCalls: extractedToolCalls,
      toolResults: extractedToolResults,
    } = extractNonstreamingToolInteractions(result.steps ?? []);

    const providerResponse = serializeProviderResponseTrace(
      "nonstream",
      result.steps.map((step) => ({
        response: step.response,
        providerMetadata: step.providerMetadata,
        finishReason: step.finishReason,
        rawFinishReason: step.rawFinishReason,
        usage: step.usage,
      })),
    );

    return {
      text: result.text,
      reasoning: result.reasoningText ?? undefined,
      usage: result.usage
        ? {
            inputTokens: result.usage.inputTokens,
            outputTokens: result.usage.outputTokens,
            totalTokens: result.usage.totalTokens,
          }
        : undefined,
      sentConfig,
      providerResponse,
      openRouterObservations: inference.observations,
      toolCalls: extractedToolCalls.length > 0 ? extractedToolCalls : undefined,
      toolResults: extractedToolResults.length > 0 ? extractedToolResults : undefined,
    };
  } catch (error) {
    if (input.signal?.aborted) throw Object.assign(cancelled(), { openRouterObservations: observations });
    // Normalize at the execution boundary: classify once into ProviderExecutionError
    // so the category, providerType, and statusCode travel as structured data
    // (the SSE/HTTP emit sites and the global error handler read them).
    const wrapped = wrapProviderExecutionError(error, input.profile.providerPreset);
    wrapped.openRouterObservations = observations;
    associateFlexEvidence(wrapped, evidence);
    throw wrapped;
  }
}
