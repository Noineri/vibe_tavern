import { createHash } from "node:crypto";
import { isRecord, resolveOpenRouterWarmingLimits } from "@vibe-tavern/domain";
import type { OpenRouterPinWire } from "../../domain/providers/provider-transport.js";
import type { OpenRouterPreparedReplay, ProviderExecutionInput } from "./provider-execution-types.js";

const WARM_REQUEST_FIELDS = new Set([
  "model", "messages", "provider", "service_tier", "cache_control", "stream", "stream_options", "max_tokens", "max_completion_tokens",
  "temperature", "top_p", "top_k", "min_p", "typical_p", "frequency_penalty", "presence_penalty", "repetition_penalty", "stop", "seed",
]);
const REPLAY_THINKING_FIELDS = new Set(["reasoning", "reasoning_effort", "include_reasoning", "thinking"]);

export function reusableWarmText(request: Record<string, unknown>, allowThinking: boolean): request is Record<string, unknown> & { messages: unknown[] } {
  return Object.keys(request).every((key) => WARM_REQUEST_FIELDS.has(key) || (allowThinking && REPLAY_THINKING_FIELDS.has(key)))
    && Array.isArray(request.messages) && request.messages.length > 0
    && request.messages.every((message) => isRecord(message) && ["system", "user", "assistant"].includes(String(message.role))
      && typeof message.content === "string" && Object.keys(message).every((key) => key === "role" || key === "content"));
}

export function warmRequestSettings(request: Record<string, unknown>): Readonly<Record<string, unknown>> {
  const { messages: _messages, stream: _stream, stream_options: _streamOptions, max_tokens: _maxTokens, max_completion_tokens: _maxCompletionTokens, ...settings } = request;
  return settings;
}

export function prepareOpenRouterReplay(input: ProviderExecutionInput, request: Record<string, unknown>, wire: OpenRouterPinWire): OpenRouterPreparedReplay | undefined {
  const { profile, model } = input;
  const preference = profile.openRouterModelPreferences?.[model];
  const keyRevision = "keyRevision" in profile && typeof profile.keyRevision === "string" ? profile.keyRevision : undefined;
  if (!keyRevision || !preference?.warmingEnabled || !resolveOpenRouterWarmingLimits(preference)
    || input.prefill || input.continuationFallback || input.tools || input.prompt.scriptInjections.length
    || !reusableWarmText(request, true)) return undefined;
  const messagesBytes = JSON.stringify(request.messages);
  const settings = warmRequestSettings(request);
  const identity = { providerProfileId: profile.id, keyRevision, model, routeTag: wire.provider.only[0], serviceTier: wire.service_tier };
  // The metering dispatch binds this process-local candidate to the server-owned chat and branch.
  const replayIdentity = createHash("sha256").update(JSON.stringify([identity, messagesBytes, settings])).digest("hex");
  return { ...identity, replayIdentity, messagesBytes, settings };
}

export function serializeOpenRouterWarmRequest(candidate: { settings: Readonly<Record<string, unknown>>; messagesBytes: string }, wire: OpenRouterPinWire): string {
  const envelope = JSON.stringify({ ...candidate.settings, ...wire, max_tokens: 1, stream: false });
  // Use the foreground messages exactly, without persisting or rebuilding their serialized text.
  return `${envelope.slice(0, -1)},"messages":${candidate.messagesBytes}}`;
}
