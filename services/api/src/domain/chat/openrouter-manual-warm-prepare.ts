import { createHash } from "node:crypto";
import { COAUTHOR_TRANSPORT, effectiveContextBudget, GENERATION_MODE, isRecord, normalizeProviderType } from "@vibe-tavern/domain";
import type { AssemblePromptResponse, ChatId, StoredProviderProfileRecord } from "@vibe-tavern/domain";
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

/** The branch's last message, read at the fresh scope: an assistant reply warms the swipe of
 * that message, any other branch state — or no message at all — warms the ordinary reply's
 * prompt. The request follows the branch at dispatch, never the intent. Both fields are the
 * store row's plain strings (the store leaves brands to the API boundary); only the id rides
 * further, and `regenerationPromptOptions` brands it at the assembly edge. */
export type ManualWarmAnchor = { id: string; role: string } | null;
/** The assemblePromptPreview options the ordinary reply passes (`live-chat-reply-prompt.ts`),
 * without the pending trace: no exclusion, the same budget numbers `regenerationPromptOptions`
 * derives. */
export type ManualWarmReplyPromptOptions = { model: string; contextBudget: number | null; responseReserve: number };

/** Prepare the warm request with the real provider serializer, never a network transport. The
 * prompt follows the branch's last message: an assistant reply keeps today's swipe prompt byte
 * for byte; otherwise the ordinary reply's prompt. The request stays text-only until ORR-107 —
 * the refusals below and `reusableWarmText` reject everything else. */
export async function prepareOpenRouterManualWarm(input: {
  chatId: ChatId;
  message: ManualWarmAnchor;
  profile: StoredProviderProfileRecord & { keyRevision?: string | null };
  wire: OpenRouterPinWire;
  endpoint: OpenRouterEndpoint;
  chatRuntime: { assemblePromptPreview(chatId: ChatId, options: (RegenerationPromptOptions | ManualWarmReplyPromptOptions) & { readOnly: true }):
    Promise<AssemblePromptResponse & { tools?: ToolSet; coauthorModuleId?: string }> };
}): Promise<OpenRouterPreparedReplay | undefined> {
  const { chatId, message, profile, wire, endpoint, chatRuntime } = input;
  const model = profile.defaultModel;
  if (!model || model !== wire.model || !profile.keyRevision || profile.providerPreset !== "openrouter"
    || !isOfficialOpenRouterApiBaseUrl(profile.endpoint) || profile.generationMode !== GENERATION_MODE.chat) return undefined;
  const provider = { profile, model };
  const prompt = await withTokenContext(provider, () => chatRuntime.assemblePromptPreview(chatId, message?.role === "assistant"
    ? { ...regenerationPromptOptions({ chatId, messageId: message.id, profile, model }, provider), readOnly: true }
    : { model, contextBudget: effectiveContextBudget(profile.contextBudget, profile.tokenPadding), responseReserve: profile.maxTokens, readOnly: true }));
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
    || messages.some((item) => item.attachments?.length || item.role === "tool"
      || item.role === "assistant" && item.toolCalls?.length)) return undefined;
  // A chat request needs a conversation message after the system one. When the assembled
  // conversation carries no user or assistant message — an empty branch; a greeting-only chat,
  // whose swipe's prompt is the system message alone — one user message with the text "."
  // follows the assembled prompt, before the prefill. It stands after everything the cache
  // holds, so it changes no prefix. This condition is the supervisor's reading of the owner's
  // line of 2026-12-23 (a warm must be possible even when no message was ever sent), offered
  // to her veto.
  if (!messages.some((item) => item.role === "user" || item.role === "assistant")) {
    messages.push({ role: "user", content: "." });
  }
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
  return { ...identity, replayIdentity, messagesBytes, settings };
}
