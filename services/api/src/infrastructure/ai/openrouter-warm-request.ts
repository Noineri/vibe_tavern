import { createHash } from "node:crypto";
import { isRecord } from "@vibe-tavern/domain";
import type { OpenRouterPinWire } from "../../domain/providers/provider-transport.js";
import type { OpenRouterPreparedReplay, ProviderExecutionInput } from "./provider-execution-types.js";

const WARM_REQUEST_FIELDS = new Set([
  "model", "messages", "provider", "service_tier", "cache_control", "stream", "stream_options", "max_tokens", "max_completion_tokens",
  "temperature", "top_p", "top_k", "min_p", "typical_p", "frequency_penalty", "presence_penalty", "repetition_penalty", "stop", "seed",
  // The tool fields the real serializer emits for a tool-calling request (captured on the
  // openai-compatible adapter, ORR-107): `tools` (definitions) and generateText's default
  // `tool_choice: "auto"`. That body proved byte-stable across two assemblies — the same
  // messagesBytes and settings, the tools array included — so a tool request rides the warm
  // under that proof (pinned in openrouter-manual-warm-attachments.test.ts).
  "tools", "tool_choice",
]);
const REPLAY_THINKING_FIELDS = new Set(["reasoning", "reasoning_effort", "include_reasoning", "thinking"]);

/** One serialized content part the openai-compatible adapter emits for a text or an image
 *  (captured on the real adapter, ORR-107): exactly these keys and nothing else — an unknown
 *  field refuses, the same strictness the message rule has always had. */
function isWarmContentPart(part: unknown): boolean {
  if (!isRecord(part)) return false;
  const keys = Object.keys(part);
  if (part.type === "text") return keys.length === 2 && "text" in part && typeof part.text === "string";
  if (part.type === "image_url") {
    return keys.length === 2 && isRecord(part.image_url)
      && Object.keys(part.image_url).length === 1 && typeof part.image_url.url === "string";
  }
  return false;
}

/** One serialized tool-call item, exactly as the adapter emits it (ORR-107 capture):
 *  `{ id, type: "function", function: { name, arguments } }`. */
function isWarmToolCall(call: unknown): boolean {
  if (!isRecord(call) || call.type !== "function") return false;
  const keys = Object.keys(call);
  if (keys.length !== 3 || typeof call.id !== "string") return false;
  return isRecord(call.function) && Object.keys(call.function).length === 2
    && typeof call.function.name === "string" && typeof call.function.arguments === "string";
}

/** One serialized conversation message (ORR-107): `role` and `content` alone, as before, where
 *  content is the adapter's string — plus, on a user message, the content-part array the adapter
 *  emits for an attachment (every part a text or an image part, nothing else); on an assistant
 *  message, the `tool_calls` array beside a string or null content; on a tool message, its
 *  `tool_call_id`. The wire never carries the domain `attachments` field — the adapter has
 *  already turned it into parts. */
function isWarmMessage(message: unknown): boolean {
  if (!isRecord(message)) return false;
  const role = String(message.role);
  const keys = Object.keys(message);
  if (role === "user") {
    if (keys.some((key) => key !== "role" && key !== "content")) return false;
    if (typeof message.content === "string") return true;
    return Array.isArray(message.content) && message.content.every(isWarmContentPart);
  }
  if (role === "assistant") {
    if (keys.some((key) => key !== "role" && key !== "content" && key !== "tool_calls")) return false;
    if (!("content" in message)) return false;
    if (!("tool_calls" in message)) return keys.length === 2 && typeof message.content === "string";
    return keys.length === 3 && Array.isArray(message.tool_calls) && message.tool_calls.length > 0
      && message.tool_calls.every(isWarmToolCall) && (message.content === null || typeof message.content === "string");
  }
  if (role === "tool") {
    return keys.length === 3 && keys.includes("tool_call_id") && typeof message.tool_call_id === "string"
      && typeof message.content === "string";
  }
  return role === "system" && keys.length === 2 && typeof message.content === "string";
}

export function reusableWarmText(request: Record<string, unknown>, allowThinking: boolean): request is Record<string, unknown> & { messages: unknown[] } {
  return Object.keys(request).every((key) => WARM_REQUEST_FIELDS.has(key) || (allowThinking && REPLAY_THINKING_FIELDS.has(key)))
    && Array.isArray(request.messages) && request.messages.length > 0
    && request.messages.every(isWarmMessage);
}

export function warmRequestSettings(request: Record<string, unknown>): Readonly<Record<string, unknown>> {
  const { messages: _messages, stream: _stream, stream_options: _streamOptions, max_tokens: _maxTokens, max_completion_tokens: _maxCompletionTokens, ...settings } = request;
  return settings;
}

export function prepareOpenRouterReplay(input: ProviderExecutionInput, request: Record<string, unknown>, wire: OpenRouterPinWire): OpenRouterPreparedReplay | undefined {
  const { profile, model } = input;
  const keyRevision = "keyRevision" in profile && typeof profile.keyRevision === "string" ? profile.keyRevision : undefined;
  if (!keyRevision
    || input.prefill || input.continuationFallback || input.tools || input.prompt.scriptInjections.length
    || !reusableWarmText(request, true)) return undefined;
  const messagesBytes = JSON.stringify(request.messages);
  const settings = warmRequestSettings(request);
  const identity = { providerProfileId: profile.id, keyRevision, model, routeTag: wire.provider.only[0], serviceTier: wire.service_tier };
  // The metering dispatch binds this process-local candidate to the server-owned chat and branch.
  const replayIdentity = createHash("sha256").update(JSON.stringify([identity, messagesBytes, settings])).digest("hex");
  return { ...identity, replayIdentity, messagesBytes, settings };
}

/** The warm envelope: the prepared settings, the pin's wire where the lane flies pinned, and the
 * one-token answer cap. `wire: null` is Auto (ORR-109): the envelope spreads nothing — no
 * `provider`, no `service_tier`, no cache markers — exactly the body an ordinary Auto generation
 * sends, with `max_tokens: 1` and `stream: false`. */
export function serializeOpenRouterWarmRequest(candidate: { settings: Readonly<Record<string, unknown>>; messagesBytes: string }, wire: OpenRouterPinWire | null): string {
  const envelope = JSON.stringify({ ...candidate.settings, ...(wire ?? {}), max_tokens: 1, stream: false });
  // Use the foreground messages exactly, without persisting or rebuilding their serialized text.
  return `${envelope.slice(0, -1)},"messages":${candidate.messagesBytes}}`;
}
