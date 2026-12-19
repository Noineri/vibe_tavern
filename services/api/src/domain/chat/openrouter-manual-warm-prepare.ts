import { createHash } from "node:crypto";
import { COAUTHOR_TRANSPORT, GENERATION_MODE, isRecord, normalizeProviderType } from "@vibe-tavern/domain";
import type { AssemblePromptResponse, ChatId, MessageId, StoredProviderProfileRecord } from "@vibe-tavern/domain";
import { generateText } from "ai";
import type { ToolSet } from "ai";
import { isOfficialOpenRouterApiBaseUrl, type OpenRouterPinWire } from "../providers/provider-transport.js";
import type { OpenRouterPreparedReplay } from "../../infrastructure/ai/provider-execution-types.js";
import { prepareSdkMessages, resolveCompletionFormatHandoff, resolveModel, toSdkMessages } from "../../infrastructure/ai/provider-executor-utils.js";
import { buildSamplerConfig } from "../../infrastructure/ai/sampler-mapper.js";
import { reusableWarmText, warmRequestSettings } from "../../infrastructure/ai/openrouter-warm-request.js";
import { applyOpenRouterCacheMarkers } from "../../infrastructure/ai/openrouter-cache-markers.js";
import { deriveOpenRouterCachePolicy } from "../providers/openrouter-cache-policy.js";
import type { OpenRouterEndpoint } from "../providers/openrouter-endpoints-parser.js";
import { resolveEffectivePrefill } from "./continue-fallback.js";
import { regenerationPromptOptions, type RegenerationPromptOptions } from "./live-chat-regeneration-prompt.js";
import { withTokenContext } from "./live-chat-token-context.js";

/** Prepare a text-only swipe with the real provider serializer, never a network transport. */
export async function prepareOpenRouterManualWarm(input: {
  chatId: ChatId;
  messageId: MessageId;
  profile: StoredProviderProfileRecord & { keyRevision?: string | null };
  wire: OpenRouterPinWire;
  endpoint: OpenRouterEndpoint;
  chatRuntime: { assemblePromptPreview(chatId: ChatId, options: RegenerationPromptOptions & { readOnly: true }):
    Promise<AssemblePromptResponse & { tools?: ToolSet; coauthorModuleId?: string }> };
}): Promise<OpenRouterPreparedReplay | undefined> {
  const { chatId, messageId, profile, wire, endpoint, chatRuntime } = input;
  const model = profile.defaultModel;
  if (!model || model !== wire.model || !profile.keyRevision || profile.providerPreset !== "openrouter"
    || !isOfficialOpenRouterApiBaseUrl(profile.endpoint) || profile.generationMode !== GENERATION_MODE.chat) return undefined;
  const provider = { profile, model };
  const prompt = await withTokenContext(provider, () => chatRuntime.assemblePromptPreview(chatId, {
    ...regenerationPromptOptions({ chatId, messageId, profile, model }, provider), readOnly: true,
  }));
  const prefill = resolveEffectivePrefill(profile, prompt.prefill ?? undefined);
  const messages = toSdkMessages(prompt);
  // A compatible text prefill no longer refuses the warm (owner ruling 2026-12-18):
  // a manual warm matches an ordinary regeneration of the swipe as closely as
  // possible, and the regeneration sends its prefill — `prepareSdkMessages` below
  // carries it exactly the way it carries it there, as the trailing assistant
  // message. Nothing is dropped on the agent's own initiative to make a warm
  // possible: `reusableWarmText` below stays the arbiter of what may be sent, so
  // anything the serialized request carries that it refuses leaves the warm unsent.
  if (prompt.tools && Object.keys(prompt.tools).length > 0 || prompt.coauthorModuleId
    || messages.some((message) => message.attachments?.length || message.role === "tool"
      || message.role === "assistant" && message.toolCalls?.length)) return undefined;
  const { conversationMessages } = await prepareSdkMessages(messages, { prefill, providerType: normalizeProviderType(profile.providerPreset) });
  let body: string | undefined;
  const capture: typeof fetch = Object.assign(async (_url: string | URL | Request, init?: RequestInit) => {
    if (typeof init?.body !== "string") throw new Error("Expected serialized chat request");
    body = init.body;
    throw new Error("Offline request captured");
  }, { preconnect: () => { throw new Error("Offline transport cannot preconnect"); } });
  const format = resolveCompletionFormatHandoff(profile, prompt.completionFormat);
  const sdkModel = resolveModel(profile, model, COAUTHOR_TRANSPORT.chatCompletions, capture, format);
  try {
    await generateText({ model: sdkModel, messages: conversationMessages, allowSystemInMessages: true,
      maxRetries: 0, ...buildSamplerConfig(profile, model) });
  } catch (error) {
    if (body === undefined) throw error;
  }
  if (body === undefined) throw new Error("Provider did not serialize a chat request");
  const request: unknown = JSON.parse(body);
  if (!isRecord(request) || !reusableWarmText(request, true)) return undefined;
  const policy = deriveOpenRouterCachePolicy({ model, endpoint, transport: COAUTHOR_TRANSPORT.chatCompletions });
  const marked = applyOpenRouterCacheMarkers(request, policy, profile.openRouterModelPreferences?.[model]?.cache);
  const output = marked?.request ?? request;
  const messagesBytes = JSON.stringify(output.messages);
  const settings = warmRequestSettings(output);
  const identity = { providerProfileId: profile.id, keyRevision: profile.keyRevision, model,
    routeTag: wire.provider.only[0], serviceTier: wire.service_tier };
  const replayIdentity = createHash("sha256").update(JSON.stringify([identity, messagesBytes, settings])).digest("hex");
  return { ...identity, replayIdentity, messagesBytes, settings, manualOnly: true };
}
