/**
 * Shared utilities for stream and non-streaming provider executors.
 *
 * Contains the common message parsing, model resolution, and message
 * preparation logic that was previously duplicated across
 * stream-provider-executor.ts and nonstreaming-provider-executor.ts.
 */

import { asSchema, jsonSchema } from "ai";
import { validation } from "../../shared/errors.js";
import type { AssistantContent, LanguageModel, ModelMessage, ToolCallPart, ToolContent, ToolSet } from "ai";
import type { JSONSchema7 } from "@ai-sdk/provider";
import { COAUTHOR_TRANSPORT, GENERATION_MODE, PROVIDER_AUTH_KIND, PROVIDER_PLAN_BINDING_KIND, PROVIDER_TYPE, normalizeProviderType, resolveNativeTextCompletion, resolveProviderAuthorization, type CoauthorTransport, type GenerationMode, type ProviderType, log } from "@vibe-tavern/domain";
import { resolveProtocol } from "../../domain/providers/protocol-registry.js";
import { openRouterHeadersForEndpoint } from "../../domain/providers/provider-transport.js";
import type { ProviderFetch } from "../../domain/providers/provider-fetch-factory.js";
import type { CompletionFormatHandoff } from "../../domain/providers/protocol-types.js";
import { generationFormatToTemplate, DEFAULT_COMPLETION_TEMPLATE } from "../../domain/providers/completion-prompt.js";
import { builtinFormatTemplateBySelection } from "@vibe-tavern/domain";
import type { GenerationFormat, StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import { assertApiKeyTransportAvailable } from "../../domain/providers/provider-plan-authority.js";
import type { OpenAiPlanInvocation } from "../../domain/providers/siwc/openai-plan-invocation.js";
import { getActiveOpenAiPlanInvocation } from "./provider-execution-types.js";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAiPlanResponsesModel } from "./openai-plan-model-wrapper.js";
import type { ModelPolicySnapshot } from "../../domain/providers/model-oracle-runtime.js";
import type { ReasoningEffortModelProfile } from "./reasoning-effort-model.js";
import { wrapModelWithReasoningEffort } from "./reasoning-effort-middleware.js";
import type { VisionGateConfig } from "./vision-gate.js";
import { resolveMultimodalContent, unseenImagePolicy } from "./vision-gate.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A validated SDK message with a known role. Content shape is role-bound:
 *  string for system/user/assistant; an array of tool-result parts for tool.
 *  `toolCalls` rides only on assistant messages and is folded into `content`
 *  as `ToolCallPart[]` when mapped to an SDK `AssistantModelMessage` (the SDK
 *  has no top-level `toolCalls` field — calls live inside `content`). */
export type SdkMessage =
  | { role: "system"; content: string; attachments?: import("@vibe-tavern/domain").Attachment[] }
  | { role: "user"; content: string; attachments?: import("@vibe-tavern/domain").Attachment[] }
  | { role: "assistant"; content: string; attachments?: import("@vibe-tavern/domain").Attachment[]; toolCalls?: ToolCallPart[] }
  | { role: "tool"; content: unknown[]; attachments?: import("@vibe-tavern/domain").Attachment[] };

/** Result of preparing messages for provider execution. */
export interface PreparedMessages {
  /**
   * Top-level system prompt is intentionally unused for chat generation.
   * System messages remain in `conversationMessages` to preserve the exact
   * role/order shown in prompt traces.
   */
  systemPrompt?: undefined;
  /** Prompt messages in trace order, mapped to SDK `ModelMessage[]`. */
  conversationMessages: ModelMessage[];
}

const JSON_SCHEMA_TYPES = new Set([
  "array",
  "boolean",
  "integer",
  "null",
  "number",
  "object",
  "string",
]);

function isJsonSchemaType(value: unknown): value is string {
  return typeof value === "string" && JSON_SCHEMA_TYPES.has(value);
}

/**
 * Re-express JSON Schema's array-valued `type` union as `anyOf` recursively.
 *
 * Zod 4 emits nullable primitives as `type: ["boolean", "null"]`. That is
 * valid JSON Schema and OpenAI accepts it, but protobuf-backed Gemini gateways
 * commonly translate OpenAI-compatible tools into `FunctionDeclaration.parameters`,
 * whose `Schema.type` field is singular. The gateway then rejects the whole
 * request before generation with "Proto field is not repeating, cannot start
 * list". `anyOf` is valid JSON Schema AND a repeated Gemini Schema field, so it
 * preserves null semantics across both protocol families.
 */
function normalizeArrayValuedSchemaTypes(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeArrayValuedSchemaTypes);
  }
  if (!value || typeof value !== "object") return value;

  const normalized = Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, normalizeArrayValuedSchemaTypes(child)]),
  ) as Record<string, unknown>;
  const schemaTypes = normalized.type;
  if (!Array.isArray(schemaTypes) || schemaTypes.length === 0 || !schemaTypes.every(isJsonSchemaType)) {
    return normalized;
  }

  delete normalized.type;
  const typeAlternatives = schemaTypes.map((type) => ({ type }));
  if (Array.isArray(normalized.anyOf)) {
    const existingAllOf = Array.isArray(normalized.allOf) ? normalized.allOf : [];
    normalized.allOf = [...existingAllOf, { anyOf: typeAlternatives }];
  } else {
    normalized.anyOf = typeAlternatives;
  }
  return normalized;
}

function normalizeToolJsonSchema(schema: JSONSchema7): JSONSchema7 {
  return normalizeArrayValuedSchemaTypes(schema) as JSONSchema7;
}

/**
 * Prepare function-tool schemas for the provider wire without changing their
 * runtime validators or execute handlers. Provider-defined tools carry their
 * own wire contract and therefore pass through untouched.
 */
export function prepareProviderTools(tools: ToolSet | undefined): ToolSet | undefined {
  if (!tools) return undefined;

  const prepared: ToolSet = {};
  for (const [name, definition] of Object.entries(tools)) {
    if (definition.type === "provider") {
      prepared[name] = definition;
      continue;
    }

    const sourceSchema = asSchema(definition.inputSchema);
    const inputSchema = jsonSchema(
      Promise.resolve(sourceSchema.jsonSchema).then(normalizeToolJsonSchema),
      sourceSchema.validate ? { validate: sourceSchema.validate } : {},
    );
    prepared[name] = { ...definition, inputSchema };
  }
  return prepared;
}

// ---------------------------------------------------------------------------
// resolveModel
// ---------------------------------------------------------------------------

/**
 * Resolve a Vercel AI SDK Responses model for the Co-Author Responses transport.
 *
 * Uses `@ai-sdk/openai` directly (not `@ai-sdk/openai-compatible`) because
 * `responses()` is only available on the OpenAI-specific provider. The base URL
 * and API key come from the stored provider profile so aggregator/3rd-party
 * endpoints that proxy the Responses API work too.
 */
function resolveResponsesModel(
  profile: { endpoint: string; apiKey: string | null },
  model: string,
  fetch?: ProviderFetch,
): LanguageModel {
  const endpoint = (profile.endpoint || "").replace(/\/+$/, "");
  const apiKey = profile.apiKey ?? "";
  const baseURL = endpoint || "https://api.openai.com/v1";
  const openRouterHeaders = openRouterHeadersForEndpoint(baseURL);
  const provider = createOpenAI({
    apiKey: apiKey || "not-needed",
    baseURL,
    ...(openRouterHeaders ? { headers: openRouterHeaders } : {}),
    // Inject the proxy-aware fetch so the Responses transport honors the
    // profile's proxy policy; omit when direct to keep the SDK's default fetch.
    ...(fetch ? { fetch } : {}),
  });
  return provider.responses(model);
}

export interface ResolveModelOptions {
  /** Frozen reasoning policy authority captured before generation starts. */
  policySnapshot?: ModelPolicySnapshot;
  /** The authorized ChatGPT-plan transport (SO-31's invocation seam: token
   * supplier, account cancel registry, shared wire sanitizer). Required to
   * execute a plan profile; never supplied for API-key profiles — a plan
   * profile without it stays fail-closed exactly as SO-14 pinned. */
  plan?: OpenAiPlanInvocation;
}

/**
 * The execution transport a profile's own authorization names: a ChatGPT-plan
 * binding takes the pinned Responses transport, an ordinary API-key profile
 * keeps the protocol adapter. The ONE derivation for the ordinary entry
 * points that do not thread an explicit transport — the same fill twin of
 * {@link resolveModel}'s plan-transport guard that `chat-adapter.ts` (SO-32,
 * the RP execution transport) and `experience-copilot-provider-deps.ts`
 * (SO-33, the agent dep) carry inline; SO-34's assistant/structured/vision
 * consumers read it from here instead of copying it a third time.
 */
export function resolveProfileExecutionTransport(
  profile: ReasoningEffortModelProfile & Pick<StoredProviderProfileWithAuthorization, "authorization">,
): CoauthorTransport {
  return resolveProviderAuthorization(profile.authorization).authKind === PROVIDER_AUTH_KIND.chatgptPlan
    ? COAUTHOR_TRANSPORT.responses
    : COAUTHOR_TRANSPORT.chatCompletions;
}

/**
 * Resolve a Vercel AI SDK language model for an explicit execution transport,
 * wrapped with the shared reasoning-effort policy middleware.
 *
 * The default remains the existing protocol adapter so RP, summaries, vision,
 * AI assistants, and provider tests cannot inherit a profile's Co-Author-only
 * preference by accident. Only a caller that explicitly threads `responses`
 * reaches the Responses resolver.
 *
 * A ChatGPT-plan profile takes the dedicated plan Responses path: the strict
 * plan model policy at the pinned endpoint, credentials materialized per
 * request through the authorized {@link ResolveModelOptions.plan} transport.
 * The route never falls back to another billing path — without the authorized
 * transport, or for a helper link before the wave-4 helper exists, it fails
 * closed.
 */
export function resolveModel(
  profile: ReasoningEffortModelProfile & Pick<StoredProviderProfileWithAuthorization, "authorization">,
  model: string,
  transport: CoauthorTransport = COAUTHOR_TRANSPORT.chatCompletions,
  fetch?: ProviderFetch,
  format?: CompletionFormatHandoff,
  options?: ResolveModelOptions,
): LanguageModel {
  const authorization = resolveProviderAuthorization(profile.authorization);
  const providerType = normalizeProviderType(profile.providerPreset);
  const resolvedTransport = options?.policySnapshot?.transport ?? transport;
  const innerModel = (() => {
    if (authorization.authKind === PROVIDER_AUTH_KIND.chatgptPlan) {
      // The dedicated plan Responses path. SO-32: an explicit per-call
      // transport wins; otherwise the process composition (installed by the
      // SO-24 adapter) fills the binding for ordinary RP/summary/assistant
      // entry points. With neither, the SO-14 authority guard is the one
      // source of this fail-closed failure — it always throws for a plan
      // profile, and the throw below is its compiler-visible continuation.
      const invocation = options?.plan ?? getActiveOpenAiPlanInvocation();
      if (invocation === undefined) {
        assertApiKeyTransportAvailable(profile);
        throw validation("ChatGPT plan execution is not available without an authorized plan transport.", { code: "chatgpt-plan-not-ready" });
      }
      const binding = authorization.planBinding;
      if (binding.kind === PROVIDER_PLAN_BINDING_KIND.helper && !invocation.helperTransportFetch) {
        throw validation("ChatGPT plan execution over a helper link is not available on this runtime.", { code: "chatgpt-plan-helper-not-ready" });
      }
      if (resolvedTransport !== COAUTHOR_TRANSPORT.responses) {
        throw validation("ChatGPT plan authorization requires the Responses transport.", { code: "chatgpt-plan-transport" });
      }
      const transportFetch = binding.kind === PROVIDER_PLAN_BINDING_KIND.local
        ? invocation.transportFetch(binding.accountId, fetch)
        : invocation.helperTransportFetch?.(binding.linkId);
      if (!transportFetch) throw validation("The authorized ChatGPT helper is unavailable.", { code: "chatgpt-plan-helper-not-ready" });
      return createOpenAiPlanResponsesModel({ model, transportFetch });
    }
    assertApiKeyTransportAvailable(profile);
    if (resolvedTransport === COAUTHOR_TRANSPORT.responses) {
      if (providerType !== PROVIDER_TYPE.openaiCompat) {
        throw new Error(`Responses transport is available only for OpenAI-compatible providers; '${profile.providerPreset}' uses '${providerType}'.`);
      }
      return resolveResponsesModel(profile, model, fetch);
    }
    return resolveProtocol(providerType).resolveModel(profile, model, fetch, format);
  })();
  return wrapModelWithReasoningEffort({
    model: innerModel,
    profile,
    modelId: model,
    transport: resolvedTransport,
    policySnapshot: options?.policySnapshot,
  });
}

// ---------------------------------------------------------------------------
// Completion format handoff (LS-3b/c)
// ---------------------------------------------------------------------------

/**
 * Resolve the LS-3/LS-10 completion-format handoff for one generation call:
 * the EFFECTIVE generation format (threaded from assembly via
 * `AssemblePromptResponse.completionFormat` — already the decision-(c)
 * resolution: the profile's format when set, else the preset fallback)
 * mapped onto the seam's template source. Chat-mode profiles get `undefined`
 * — the chat model ignores the format entirely.
 *
 * Mapping (LS-9/LS-10 owner rule — authorship decides the implied stops):
 *  - manual sequences → `{ kind: "manual" }` (the user owns the template —
 *    nothing is auto-stopped beyond their own stops);
 *  - auto + a builtin/custom `selection` → `{ kind: "vt-template" }` (the
 *    sequences were inlined by the assembly resolver — VT-curated bucket,
 *    its markers auto-stop);
 *  - auto otherwise → `{ kind: "auto" }` (backend template on llama-server,
 *    documented default elsewhere, native serializer on KoboldCPP).
 */
export function resolveCompletionFormatHandoff(
  profile: { providerPreset?: string | null; generationMode?: GenerationMode },
  completionFormat: GenerationFormat | null | undefined,
): CompletionFormatHandoff | undefined {
  // LS-6a: native-TC presets (koboldcpp) are ALWAYS text completion — the
  // format threads even though no generation-mode flip exists there.
  if (profile.generationMode !== GENERATION_MODE.completion && !resolveNativeTextCompletion(profile.providerPreset).supported) return undefined;
  if (completionFormat?.mode === "manual") {
    return { completionFormat: { kind: "manual", template: generationFormatToTemplate(completionFormat) } };
  }
  // LS-10: auto + a builtin/custom selection renders THAT template through
  // the seam (the assembly resolver already inlined the sequences); a custom
  // id that failed to resolve falls back to plain auto inside the adapters.
  if (completionFormat && completionFormat.mode === "auto") {
    const selection = completionFormat.selection;
    if (selection && selection !== "backend") {
      const template = generationFormatToTemplate(completionFormat);
      // A custom payload that never got inlined (no sequences at all) must not
      // render an all-empty template — degrade to plain auto semantics.
      if (template.userPrefix || template.assistantPrefix || template.systemPrefix) {
        return { completionFormat: { kind: "vt-template", template } };
      }
    }
  }
  return { completionFormat: { kind: "auto" } };
}

// ---------------------------------------------------------------------------
// toSdkMessages
// ---------------------------------------------------------------------------

/**
 * Convert an AssemblePromptResponse into validated Vercel AI SDK message format.
 *
 * Filters out entries with non-string role/content or unknown roles.
 * Returns an empty array for missing/invalid payloads.
 */
export function toSdkMessages(
  prompt: { finalPayload?: unknown },
): SdkMessage[] {
  const payload = prompt.finalPayload as { messages?: unknown } | undefined;
  const records = Array.isArray(payload?.messages) ? payload.messages : [];

  return records
    .map((record: unknown) => {
      if (!record || typeof record !== "object") return null;
      const r = record as { role?: unknown; content?: unknown; toolCalls?: unknown };
      if (typeof r.role !== "string") return null;
      if (r.role !== "system" && r.role !== "user" && r.role !== "assistant" && r.role !== "tool") {
        log.tag("sdk-msgs").warn("FILTERED out role=%s", r.role);
        return null;
      }
      
      const isTool = r.role === "tool";
      if (isTool && !Array.isArray(r.content)) return null;
      if (!isTool && typeof r.content !== "string") return null;

      const attachments = Array.isArray((r as { attachments?: unknown }).attachments)
        ? (r as { attachments?: import("@vibe-tavern/domain").Attachment[] }).attachments
        : undefined;

      // Build per-role so the discriminated `SdkMessage` union narrows without
      // casts. `role` is already narrowed to the four valid literals above, so
      // branching on it lets TS pick the right union arm. Tool content is an
      // array (validated) but its element shape is not checked at this layer —
      // the SDK receives it as `ToolContent`; element shape is the prompt
      // assembler's contract (see coauthor-prompt.ts).
      if (r.role === "tool") {
        const msg: SdkMessage = { role: "tool", content: r.content as unknown[] };
        if (attachments?.length) msg.attachments = attachments;
        return msg;
      }
      if (r.role === "assistant") {
        const msg: SdkMessage = { role: "assistant", content: r.content as string };
        if (attachments?.length) msg.attachments = attachments;
        if (Array.isArray(r.toolCalls) && r.toolCalls.length > 0) {
          msg.toolCalls = r.toolCalls as ToolCallPart[];
        }
        return msg;
      }
      const msg: SdkMessage = { role: r.role, content: r.content as string };
      if (attachments?.length) msg.attachments = attachments;
      return msg;
    })
    .filter((m): m is SdkMessage => m !== null);
}

// ---------------------------------------------------------------------------
// prepareSdkMessages
// ---------------------------------------------------------------------------

/** Trailing user instruction appended by `prepareSdkMessages` when the caller
 *  opts into `continuationFallback`. A history ending in assistant→user is
 *  accepted by every chat backend, unlike a trailing assistant prefill. */
export const CONTINUATION_USER_INSTRUCTION = "You are continuing an assistant reply that stops mid-text. Continue it from exactly where it stopped. Do not repeat any part of the existing reply; output only the continuation text.";

/**
 * Prepare prompt messages for provider execution.
 *
 * For most providers, preserve the exact role/order assembled in the prompt
 * trace — system messages stay in their original positions so that e.g. an
 * author's note after the latest user message remains the final instruction
 * seen by the model.
 *
 * For Google Generative AI, system messages must all be at the start of the
 * conversation. We merge all system messages into a single leading system
 * message, preserving their relative order, followed by the non-system
 * messages in their original order.
 */
export async function prepareSdkMessages(
  messages: SdkMessage[],
  options: {
    prefill?: string;
    continuationFallback?: boolean;
    providerType: ProviderType;
    visionGate?: VisionGateConfig;
    assetLoader?: (assetId: string) => Promise<Buffer | null>;
  },
): Promise<PreparedMessages> {
  const capabilities = resolveProtocol(options.providerType).capabilities;
  if (options.continuationFallback && options.prefill) {
    throw new Error("prepareSdkMessages: continuationFallback and prefill are mutually exclusive");
  }
  // Pair each policy with its original input occurrence. Google reorders these
  // pairs, never re-derives indexes; synthetic continuation/prefill arrive later.
  const inputMessages = messages.map((message, index) => ({ message, policy: unseenImagePolicy(messages, index) }));
  let conversationMessages: typeof inputMessages;

  if (options.providerType === "google") {
    // Google requires system messages only at the beginning.
    // Merge all system messages into one, keep non-system in original order.
    const systemParts: string[] = [];
    const nonSystem: typeof inputMessages = [];

    for (const entry of inputMessages) {
      const msg = entry.message;
      if (msg.role === "system") {
        systemParts.push(msg.content);
      } else {
        nonSystem.push(entry);
      }
    }

    conversationMessages = systemParts.length > 0
      ? [{ message: { role: "system", content: systemParts.join("\n\n") }, policy: "error" }, ...nonSystem]
      : nonSystem;
  } else {
    conversationMessages = [...inputMessages];
  }

  if (options.continuationFallback) {
    conversationMessages.push({ message: { role: "user", content: CONTINUATION_USER_INSTRUCTION }, policy: "error" });
  } else if (options.prefill && capabilities.prefill) {
    conversationMessages.push({ message: { role: "assistant", content: options.prefill }, policy: "error" });
  }

  // Map to SDK `ModelMessage[]`. Attachments only ever live on user
  // messages by design (see `toSdkMessages` + executor filtering), so only
  // user content can become multimodal `UserContent` after vision resolution.
  const conversationModelMessages: ModelMessage[] = await Promise.all(
    conversationMessages.map(async ({ message: msg, policy }): Promise<ModelMessage> => {
      if (msg.attachments?.length && options.visionGate && options.assetLoader) {
        const parts = await resolveMultimodalContent(msg, options.visionGate, options.assetLoader, { unseenImagePolicy: policy });
        return { role: "user", content: parts };
      }
      switch (msg.role) {
        case "system":
          return { role: "system", content: msg.content };
        case "assistant": {
          // AssistantModelMessage has NO top-level `toolCalls` field — tool calls
          // live INSIDE `content` as `ToolCallPart[]` (AssistantContent). The
          // prior code attached them as a stray top-level field, which the SDK
          // silently ignored — so co-author turns lost their cross-turn tool-call
          // context in the assembled history. RP is unaffected (no tool calls).
          if (msg.toolCalls?.length) {
            const parts: AssistantContent = [...msg.toolCalls];
            if (msg.content) parts.push({ type: "text", text: msg.content });
            return { role: "assistant", content: parts };
          }
          return { role: "assistant", content: msg.content };
        }
        case "user":
          return { role: "user", content: msg.content };
        case "tool":
          // `msg.content` is an array whose element shape is the prompt
          // assembler's contract (ToolResultPart-shaped); validated there, not
          // re-checked at this provider boundary. Narrow once to ToolContent.
          return { role: "tool", content: msg.content as ToolContent };
      }
    }),
  );

  return { systemPrompt: undefined, conversationMessages: conversationModelMessages };
}
