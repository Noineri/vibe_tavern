/**
 * Provider execution contract types for the Vercel AI SDK migration.
 *
 * These types define the normalized boundary between the application and
 * provider adapters. FW-AI2 will implement adapters that conform to this
 * contract. The existing ProviderManager.generateReply() path remains
 * unchanged until FW-AI2 swaps it.
 */

import type { AssemblePromptResponse, CoauthorTransport, ImageDescriptionSetting, ModelCapabilities, ProviderResponseTrace } from "@vibe-tavern/domain";
import type { ProviderType } from "@vibe-tavern/domain";
import type { StoredProviderProfileRecord } from "@vibe-tavern/domain";
import type { OpenRouterPrefixFingerprint } from "../../domain/chat/openrouter-prefix-fingerprint.js";
import type { ImageDescriptionProfileLookup } from "../../domain/providers/image-description-target.js";
import type { OpenAiPlanInvocation } from "../../domain/providers/siwc/openai-plan-invocation.js";
import type { ProviderErrorCategory } from "@vibe-tavern/api-contracts";
import type { ProviderMetadata, ToolSet } from "ai";
import type { VoiceTranscriber } from "./stt-gate.js";
import type { ModelPolicySnapshot } from "../../domain/providers/model-oracle-runtime.js";
import type { OpenRouterPinWire } from "../../domain/providers/provider-transport.js";

// ---------------------------------------------------------------------------
// Provider profile reference (subset needed for generation)
// ---------------------------------------------------------------------------

/** Lightweight profile reference passed into the execution boundary. */
/**
 * @deprecated Use StoredProviderProfileRecord from @vibe-tavern/domain instead.
 * Kept for backward compatibility with existing non-streaming path.
 */
export interface ProviderProfileRef {
  id: string;
  type: ProviderType;
  endpoint: string;
  apiKey: string;
}

// ---------------------------------------------------------------------------
// Generation input
// ---------------------------------------------------------------------------

/** Model selection and generation parameters. */
export interface GenerationModelSettings {
  model: string;
  maxOutputTokens?: number | null;
  temperature?: number | null;
  topP?: number | null;
  minP?: number | null;
  topK?: number | null;
  topA?: number | null;
  typicalP?: number | null;
  tfsZ?: number | null;
  repeatLastN?: number | null;
  mirostat?: number | null;
  mirostatTau?: number | null;
  mirostatEta?: number | null;
  dryMultiplier?: number | null;
  dryBase?: number | null;
  dryAllowedLength?: number | null;
  drySequenceBreakers?: string[] | null;
  xtcThreshold?: number | null;
  xtcProbability?: number | null;
  frequencyPenalty?: number | null;
  presencePenalty?: number | null;
  repetitionPenalty?: number | null;
  stopSequences?: string[] | null;
  seed?: number | string | null;
  reasoningEffort?: string | null;
}

/** Full input to the provider execution boundary. */
export interface GenerationInput {
  profile: ProviderProfileRef;
  settings: GenerationModelSettings;
  prompt: AssemblePromptResponse;
  signal?: AbortSignal;
}

/**
 * The ONE composed ChatGPT-plan transport for this process, installed by the
 * SO-24 adapter at startup (the `setProviderFetchFactory` startup pattern):
 * that adapter owns the credential vault, token manager, and account cancel
 * registry, so it is the only composition that can build the invocation.
 * Execution boundaries read it through {@link getActiveOpenAiPlanInvocation}
 * when a call carries no explicit `ProviderExecutionInput.plan`; an explicit
 * per-call transport wins. Unset (harnesses, tests, pre-composition) keeps
 * SO-31's fail-closed custody: a plan profile without an authorized transport
 * never executes — not on an API key, not on another account.
 */
let activeOpenAiPlanInvocation: OpenAiPlanInvocation | undefined;

/** Install (or clear, with `undefined`) the process plan transport. */
export function setActiveOpenAiPlanInvocation(invocation: OpenAiPlanInvocation | undefined): void {
  activeOpenAiPlanInvocation = invocation;
}

/** The currently installed process plan transport, if any. */
export function getActiveOpenAiPlanInvocation(): OpenAiPlanInvocation | undefined {
  return activeOpenAiPlanInvocation;
}

// ---------------------------------------------------------------------------
// Generation result
// ---------------------------------------------------------------------------

export interface OpenRouterObservation {
  sentAt: number;
  firstResponseAt?: number;
  generationId?: string;
  provider?: string;
  serviceTier?: string;
  endpointTag?: string;
  cost?: string;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  isByok?: boolean;
  cachePolicy?: "claude" | "gemini";
  cacheRequestTtl?: "5m" | "1h";
  cachePrefixIdentity?: string;
  cacheRouteTag?: string;
  cacheEventAt?: number;
  pinMismatch?: boolean;
}

/** The optional `outcome` says whether the provider answered the request with a successful HTTP
 * response — the observation payload alone cannot tell a refusal's synthetic receipt (cost "0")
 * from a free answer that genuinely cost nothing. Call sites that settle without it (store-level
 * callers, tests) leave the receipt's success unproven. */
export type OpenRouterReceiptSink = (observation: OpenRouterObservation, outcome?: { ok: boolean }) => void;

/** An in-memory candidate, not proof of the provider's automatic cache breakpoint. */
export interface OpenRouterPreparedWarmCandidate {
  readonly prefixIdentity: string;
  readonly prefixBytes: string;
  readonly messagesBytes: string;
  readonly boundary: number;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly routeTag: string;
  readonly serviceTier: string;
  readonly limitUsd: string | null;
  readonly limitMinutes: string;
  readonly limitAttempts: number | null;
}

/** Observational replay has its own identity and never invents cache-entry metadata. */
export interface OpenRouterPreparedReplay {
  readonly replayIdentity: string;
  readonly providerProfileId: string;
  readonly keyRevision: string;
  readonly model: string;
  readonly routeTag: string;
  readonly serviceTier: OpenRouterPinWire["service_tier"];
  readonly messagesBytes: string;
  readonly settings: Readonly<Record<string, unknown>>;
}

export type OpenRouterForegroundCandidate = OpenRouterPreparedWarmCandidate | OpenRouterPreparedReplay;

/** Non-streaming generation result. */
export interface GenerationResult {
  /** The generated text content. */
  text: string;
  openRouterObservations?: OpenRouterObservation[];
  /** Reasoning/thinking content if the model returns it. */
  reasoning?: string;
  /** Usage metadata if the provider returns it. */
  usage?: GenerationUsage;
  /** Snapshot of what was sent to the provider. */
  sentConfig?: SentConfigSnapshot;
  /** Raw response bodies, headers, and metadata for every model step. */
  providerResponse: ProviderResponseTrace;
  /** Accumulated tool calls from all steps in this generation turn. */
  toolCalls?: ExtractedToolCall[];
  /** Accumulated tool results from all steps in this generation turn. */
  toolResults?: ExtractedToolResult[];
}

/** Cached model identity and facts passed from the orchestrator to execution. */
export interface CachedModelEntry {
  modelSlug: string;
  capabilities?: ModelCapabilities;
}

export interface ExtractedToolCall {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** Replay-critical provider metadata, renamed for ModelMessage providerOptions. */
  providerOptions?: ProviderMetadata;
}

export interface ExtractedToolResult {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  result: unknown;
  isError: boolean;
}

export interface GenerationUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** Snapshot of what was actually sent to the provider for a generation call. */
export interface SentConfigSnapshot {
  /** Whether any system-role messages were sent in the message array. */
  systemRole: "system" | undefined;
  /** Sampler config that was spread into streamText()/generateText(). */
  samplerConfig: Record<string, unknown>;
  /** Number of messages sent to the provider, preserving prompt trace order. */
  messageCount: number;
  /** Optional human-readable description snapshot for vision fallback attachments. */
  visionDescriptions?: Array<{
    attachmentId: string;
    name: string;
    type: "image" | "video" | "audio";
    description: string;
  }>;
}

// ---------------------------------------------------------------------------
// Streaming execution types (FW-AI2)
// ---------------------------------------------------------------------------

/** Single chunk emitted by the streaming executor. */
export type ProviderStreamChunk =
  | { type: "text-delta"; delta: string }
  | { type: "reasoning-delta"; textDelta: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; args: Record<string, unknown>; providerOptions?: ProviderMetadata }
  | { type: "tool-input-start"; toolCallId: string; toolName: string }
  | { type: "tool-input-delta"; toolCallId: string; inputTextDelta: string }
  | { type: "tool-result"; toolCallId: string; toolName: string; output: unknown; isError?: boolean };

/** Final metadata resolved when the stream completes. */
export interface ProviderStreamFinish {
  // "tool-calls" covers the SDK's own "model emitted tool calls" terminal state; for Co-Author
  // the loop continues until the model stops calling tools, so a normal turn ends in "stop".
  finishReason: "stop" | "length" | "content-filter" | "tool-calls" | "error" | "cancelled";
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

/** Result returned by the streaming executor. */
export interface ProviderStreamResult {
  openRouterObservations?: OpenRouterObservation[];
  stream: AsyncIterable<ProviderStreamChunk>;
  finished: Promise<ProviderStreamFinish>;
  text: Promise<string>;
  /** Final reasoning text collected from the stream (resolved after stream ends). */
  reasoning: Promise<string | undefined>;
  /** Snapshot of what was sent to the provider. */
  sentConfig?: SentConfigSnapshot;
  /** Live trace object populated as the provider stream is consumed. */
  providerResponse: ProviderResponseTrace;
}

/** Input to the streaming executor. */
export interface ProviderExecutionInput {
  profile: StoredProviderProfileRecord;
  model: string;
  /** Explicit RP-only use of saved OpenRouter routing preferences. */
  rpRouting?: boolean;
  /** Called at the official OpenRouter transport boundary, once per attempt. The attempt carries
   * the keyed prefix fingerprint the boundary computed from the parsed body (implicit-cache
   * report step 1), plus the route the request pinned. */
  openRouterDispatch?: (attempt: { sentAt: number; freeAttempt: boolean; warmCandidate?: OpenRouterForegroundCandidate;
    fingerprint?: OpenRouterPrefixFingerprint; routeTag?: string | null }) => OpenRouterReceiptSink;
  /** The collector-owned HMAC key the dispatch fingerprint is computed with, set beside
   * `openRouterDispatch` by `withOpenRouterChatMetering`. Absent — store-level callers without
   * the boundary — computes no fingerprint. */
  openRouterFingerprintKey?: string;
  /** Explicit per-call transport. Omitted callers stay on their protocol adapter. */
  transport?: CoauthorTransport;
  /** The authorized ChatGPT-plan transport for THIS call (SO-32): SO-31's
   *  invocation seam (token supplier, account cancel registry, shared wire
   *  sanitizer) for the profile's local plan binding. Both executors forward
   *  it into `resolveModel`'s plan options; an explicit transport wins over
   *  the process composition ({@link getActiveOpenAiPlanInvocation}). A plan
   *  profile with neither fails closed — never an API key. */
  plan?: OpenAiPlanInvocation;
  prompt: AssemblePromptResponse;
  signal?: AbortSignal;
  prefill?: string;
  /** Set on the continue-fallback path (mutually exclusive with prefill; prepareSdkMessages throws when both are set — that guard is the single authority). */
  continuationFallback?: boolean;
  /** Override the profile's maxOutputTokens for this specific call (e.g. summarization). */
  overrideMaxTokens?: number;
  /** Override the profile's temperature for this specific call (e.g. cooling the sampler for summary generation). */
  overrideTemperature?: number;
  /** AI SDK tools to pass to streamText(). AI SDK handles validation, execution, and multi-turn loop. */
  tools?: ToolSet;
  /** Max multi-step tool-calling rounds per generation. */
  maxSteps?: number;
  /** Cached models for the active provider, used for vision capability lookup. */
  cachedModels?: CachedModelEntry[];
  /** Frozen reasoning-effort policy and capability authority captured for this call. */
  policySnapshot?: ModelPolicySnapshot;
  /** Vision model slug from the provider profile, used for image description fallback.
  *  Legacy assignment: still in force while the global image-description
  *  setting is unset (the SQL NULL sentinel); an adopted setting replaces it
  *  for automatic describes with its exact frozen target (NI-31). */
  visionModel?: string | null;
  /** Adopted global image-description setting (NI-31,
  *  NETWORK_AND_IMAGE_SETTINGS_PLAN Wave 3). Absent or null = legacy unset:
  *  the profile's own visionModel keeps today's exact behavior. A record
  *  (mode + target) routes automatic describes through
  *  image-description-target.ts — the exact pair, all three modes, no
  *  overwrite, fail-closed on a stale target. */
  imageDescriptionSetting?: ImageDescriptionSetting;
  /** Narrow store seam resolving the adopted target's profile record (NI-31).
  *  Callers pass their providers store directly (its `getById` is the whole
  *  interface). Absent with an adopted target pair fails closed: no describe
  *  request, no redirect. */
  imageDescriptionProfiles?: ImageDescriptionProfileLookup;
  /** Asset loader for reading attachment files. */
  assetLoader?: (assetId: string) => Promise<Buffer | null>;
  /** Callback to persist attachment descriptions back to the user message. */
  onAttachmentDescriptions?: (descriptions: Array<{ attachmentId: string; description: string }>) => Promise<void>;
  /** System prompt for the vision describe model. Resolved from preset or default MD. */
  visionDescribePrompt?: string;
  /** STT transcriber bound to the voice-message profile (STT_PLAN ST-6):
  *  transcribes voice-note audio attachments into `description` transcripts
  *  before prompt assembly. Absent = no STT profile configured — an
  *  undescribed voice note then fails with VoiceTranscribeUnavailableError
  *  at assembly (the honest configuration error). */
  voiceTranscriber?: VoiceTranscriber;
}

/** Streaming executor function signature. */
export type ProviderExecutor = (input: ProviderExecutionInput) => Promise<ProviderStreamResult>;

// ---------------------------------------------------------------------------
// Provider error categories
// ---------------------------------------------------------------------------

/**
 * Re-exported from {@link @vibe-tavern/api-contracts} so backend call sites that
 * already import it from this module keep compiling. The canonical definition
 * lives in the shared wire-types module because the category now crosses the
 * RPC boundary (SSE `error` event + JSON error body).
 */
export type { ProviderErrorCategory };

// The STT transcription seam type lives in stt-gate (infrastructure/ai);
// re-exported here so ProviderExecutionInput consumers import it from the
// same boundary module as the rest of the input types.
export type { VoiceTranscriber } from "./stt-gate.js";

/** Normalized error thrown by the execution boundary. */
export class ProviderExecutionError extends Error {
  openRouterObservations?: OpenRouterObservation[];
  readonly category: ProviderErrorCategory;
  readonly providerType: ProviderType;
  readonly statusCode?: number;
  readonly cause?: unknown;

  constructor(
    message: string,
    category: ProviderErrorCategory,
    providerType: ProviderType,
    options?: { statusCode?: number; cause?: unknown },
  ) {
    super(message);
    this.name = "ProviderExecutionError";
    this.category = category;
    this.providerType = providerType;
    this.statusCode = options?.statusCode;
    this.cause = options?.cause;
  }
}
