import { createHash } from "node:crypto";
import type { ChatOpenRouterManualWarmNotSentReason } from "@vibe-tavern/api-contracts";
import { COAUTHOR_TRANSPORT, effectiveContextBudget, GENERATION_MODE, isRecord, normalizeProviderType } from "@vibe-tavern/domain";
import type { AssemblePromptResponse, ChatId, StoredProviderProfileRecord } from "@vibe-tavern/domain";
import { generateText } from "ai";
import type { ModelMessage, ToolSet } from "ai";
import { isOfficialOpenRouterApiBaseUrl, type OpenRouterPinWire } from "../providers/provider-transport.js";
import type { OpenRouterPreparedReplay } from "../../infrastructure/ai/provider-execution-types.js";
import { prepareProviderTools, prepareSdkMessages, resolveCompletionFormatHandoff, resolveModel, toSdkMessages } from "../../infrastructure/ai/provider-executor-utils.js";
import { VisionNotSupportedError } from "../../infrastructure/ai/vision-gate.js";
import { VoiceTranscribeUnavailableError } from "../../infrastructure/ai/stt-gate.js";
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

/** The media seam the warm's serialization needs to carry attachments the way the generation
 * carries them: the model's image-input capability (the same cached-catalogue fact the send path
 * reads) and the send path's asset loader. The warm runs NO describe or transcribe step (owner
 * ruling 2026-12-18: no extra attachment processing) — a stored description or transcript rides
 * as text, an image rides as pixels only when the model takes them natively, and whatever the
 * vision gate cannot deliver leaves the warm unsent. */
export type ManualWarmMedia = {
  hasVision: boolean;
  assetLoader: (assetId: string) => Promise<Buffer | null>;
};
/** The preparation's named refusal (ORR-108): the warm stays unsent and says why. The vision
 * gate's two named impossibilities and the replay allowlist's refusal of the serialized request
 * are the three; every other `undefined` stays bare — a changed authority, a missing catalogue,
 * the deadline, or the older profile-shape checks the scope has already passed. */
export type ManualWarmPreparationRefusal = { notSentReason: ChatOpenRouterManualWarmNotSentReason };

/** The route the warm flies under: a verified pin — today's pinned click — or Auto (ORR-109), the
 * ordinary request that goes where OpenRouter routes it and names no endpoint. */
export type ManualWarmRoute = { kind: "pin"; wire: OpenRouterPinWire; endpoint: OpenRouterEndpoint } | { kind: "auto" };

/** Prepare the warm request with the real provider serializer, never a network transport. The
 * prompt follows the branch's last message: an assistant reply keeps today's swipe prompt byte
 * for byte; otherwise the ordinary reply's prompt. The request is what the generation sends,
 * attachments included (ORR-107, owner ruling 2026-12-23) — the same `prepareSdkMessages` and
 * adapter serialization the send path runs; `reusableWarmText` stays the arbiter of what may be
 * sent, so anything the serialized request carries that it refuses leaves the warm unsent. */
export async function prepareOpenRouterManualWarm(input: {
  chatId: ChatId;
  message: ManualWarmAnchor;
  profile: StoredProviderProfileRecord & { keyRevision?: string | null };
  route: ManualWarmRoute;
  chatRuntime: { assemblePromptPreview(chatId: ChatId, options: (RegenerationPromptOptions | ManualWarmReplyPromptOptions) & { readOnly: true }):
    Promise<AssemblePromptResponse & { tools?: ToolSet; coauthorModuleId?: string }> };
  /** The attachment media seam (see {@link ManualWarmMedia}); resolved once per click's scope
   * profile by the caller. Absent — a branch with attachments stays unsent; nothing is stripped. */
  media?: ManualWarmMedia;
}): Promise<OpenRouterPreparedReplay | ManualWarmPreparationRefusal | undefined> {
  const { chatId, message, profile, route, chatRuntime, media } = input;
  const model = profile.defaultModel;
  // The wire's model match is the pin arm's check: the pin asserts the profile's own model, while
  // an Auto click asserts no endpoint and so has no wire to match.
  if (!model || (route.kind === "pin" && model !== route.wire.model) || !profile.keyRevision || profile.providerPreset !== "openrouter"
    || !isOfficialOpenRouterApiBaseUrl(profile.endpoint) || profile.generationMode !== GENERATION_MODE.chat) return undefined;
  const provider = { profile, model };
  const prompt = await withTokenContext(provider, () => chatRuntime.assemblePromptPreview(chatId, message?.role === "assistant"
    ? { ...regenerationPromptOptions({ chatId, messageId: message.id, profile, model }, provider), readOnly: true }
    : { model, contextBudget: effectiveContextBudget(profile.contextBudget, profile.tokenPadding), responseReserve: profile.maxTokens, readOnly: true }));
  const prefill = resolveEffectivePrefill(profile, prompt.prefill ?? undefined);
  const messages = toSdkMessages(prompt);
  // ORR-107 (owner ruling 2026-12-23: the warm is the request the generation sends, attachments
  // included): the attachment and tool refusals are gone. The serialized request below is what
  // an ordinary generation serializes — the same `prepareSdkMessages`, with the vision gate when
  // attachments ride — and `reusableWarmText` at the end stays the arbiter of what may be sent,
  // so anything the serialized request carries that it refuses leaves the warm unsent. Nothing
  // is dropped on the agent's own initiative to make a warm possible. A co-author module still
  // refuses: that is not an RP chat's request.
  if (prompt.coauthorModuleId) return undefined;
  const hasAttachments = messages.some((item) => item.attachments?.length);
  // Without the media seam the attachments cannot be serialized the way the generation
  // serializes them: the warm stays unsent rather than stripped.
  if (hasAttachments && !media) return undefined;
  // A compatible text prefill no longer refuses the warm (owner ruling 2026-12-18):
  // a manual warm matches an ordinary regeneration of the swipe as closely as
  // possible, and the regeneration sends its prefill — `prepareSdkMessages` below
  // carries it exactly the way it carries it there, as the trailing assistant
  // message.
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
  let conversationMessages: ModelMessage[];
  try {
    ({ conversationMessages } = await prepareSdkMessages(messages, {
      prefill,
      providerType: normalizeProviderType(profile.providerPreset),
      ...(hasAttachments && media
        ? { visionGate: { hasVision: media.hasVision, visionModel: null }, assetLoader: media.assetLoader }
        : {}),
    }));
  } catch (error) {
    // The gate's named impossibilities — an image the model cannot take with no stored
    // description, a voice note no transcript exists for — leave the warm unsent: the request
    // cannot be reproduced correctly, so it is not sent (owner ruling 2026-12-18). Each refusal
    // names itself (ORR-108) so the page can say what to do next.
    if (error instanceof VisionNotSupportedError) return { notSentReason: "image-not-described" };
    if (error instanceof VoiceTranscribeUnavailableError) return { notSentReason: "voice-not-transcribed" };
    throw error;
  }
  let body: string | undefined;
  const capture: typeof fetch = Object.assign(async (_url: string | URL | Request, init?: RequestInit) => {
    if (typeof init?.body !== "string") throw new Error("Expected serialized chat request");
    body = init.body;
    throw new Error("Offline request captured");
  }, { preconnect: () => { throw new Error("Offline transport cannot preconnect"); } });
  const format = resolveCompletionFormatHandoff(profile, prompt.completionFormat);
  const sdkModel = resolveModel(profile, model, COAUTHOR_TRANSPORT.chatCompletions, capture, format);
  // The generation's tool definitions ride the same way the executor passes them, so the
  // captured body carries the tools array the replay identity would hash (ORR-107; RP chats
  // resolve no tools today — the seam exists for what the generation can send).
  const providerTools = prepareProviderTools(prompt.tools);
  try {
    await generateText({ model: sdkModel, messages: conversationMessages, allowSystemInMessages: true,
      maxRetries: 0, ...buildSamplerConfig(profile, model), ...(providerTools ? { tools: providerTools } : {}) });
  } catch (error) {
    if (body === undefined) throw error;
  }
  if (body === undefined) throw new Error("Provider did not serialize a chat request");
  const request: unknown = JSON.parse(body);
  // The allowlist's refusal of the serialized request names itself too (ORR-108): the request
  // cannot be repeated exactly, so it is not sent.
  if (!isRecord(request) || !reusableWarmText(request, true)) return { notSentReason: "unsupported-request" };
  // The endpoint's cache policy and the preference's cache markers are a pinned click's own (the
  // verified endpoint's policy, the pin's markers). Under Auto no policy is derived and no marker
  // is applied — the ordinary Auto request carries none (ORR-109).
  const policy = route.kind === "pin"
    ? deriveOpenRouterCachePolicy({ model, endpoint: route.endpoint, transport: COAUTHOR_TRANSPORT.chatCompletions })
    : null;
  const marked = policy ? applyOpenRouterCacheMarkers(request, policy, profile.openRouterModelPreferences?.[model]?.cache) : null;
  const output = marked?.request ?? request;
  const messagesBytes = JSON.stringify(output.messages);
  const settings = warmRequestSettings(output);
  // Under Auto the identity names the empty route and the "default" tier — the tier OpenRouter
  // applies to a request that names none (ORR-109).
  const identity = { providerProfileId: profile.id, keyRevision: profile.keyRevision, model,
    routeTag: route.kind === "pin" ? route.wire.provider.only[0] : "",
    serviceTier: route.kind === "pin" ? route.wire.service_tier : "default" };
  const replayIdentity = createHash("sha256").update(JSON.stringify([identity, messagesBytes, settings])).digest("hex");
  return { ...identity, replayIdentity, messagesBytes, settings };
}
