/**
 * Generic agent turn stream (AGENT_SHELL_PLAN, Wave 1 / AS-2c) — the
 * kind-AGNOSTIC streaming loop carved out of `experience-copilot-stream.ts`
 * (ER-6): thread load, turn-input persistence (content mode + the wait-tool
 * answer-mode marker rewrite — the split-turn mechanism itself lives in the
 * sibling `agent-split-turn.ts` since SC-23e), digest-boundary pre-split, provider
 * stream consumption via `streamText`, the SSE event relay (`text-delta`,
 * `reasoning-delta`, `tool-call`, `tool-result`, `finish`, `error`, `abort`),
 * TF-3 ordered turn persistence, AP-28 turn-reasoning persistence (the turn's
 * reasoning rides onto the first assistant row the turn writes), CM-4 context
 * metrics, and the CM-6 fire-and-forget auto-compaction trigger. Everything KIND-SPECIFIC — context
 * loading, agent-profile resolution, prompt assembly, tool-set building — is
 * injected through {@link AgentStreamSeams}; the experience wiring in the old
 * module supplies them (a second kind's turn runs the same loop with its own
 * assembly + tools).
 *
 * Same seams pattern as `AgentCompactionSeams` (AS-2b): the mechanism lives
 * here, the knowledge lives in the kind. This file must stay free of kind
 * knowledge — no kind imports, no buffer names in code.
 */

import { streamText, isStepCount } from "ai";
import type { LanguageModel, ToolCallPart, ToolResultPart, StopCondition } from "ai";
import type { ToolSet } from "ai";
import type { ProviderProfile, CopilotContextMetrics } from "@vibe-tavern/db";
import { isRecordProposal } from "@vibe-tavern/api-contracts";
import { buildContextMetrics, type AgentTokenAccounting } from "./agent-context-metrics.js";
import type { ProviderFetch } from "../providers/provider-fetch-factory.js";
import { resolveProviderFetchForProfile } from "../providers/provider-fetch-factory.js";
import { createMappedStream, mapFinish } from "../../infrastructure/ai/stream-helpers.js";
import type { ProviderStreamChunk } from "../../infrastructure/ai/provider-execution-types.js";
import { classifyProviderError } from "../../infrastructure/ai/provider-error-classifier.js";
import { extractProviderErrorMessage } from "../../infrastructure/ai/provider-error-message.js";
import { logSendDebug } from "../../shared/send-debug-log.js";
import { createAgentTransportTrace } from "../../shared/agent-transport-trace.js";
import { notFound, validation } from "../../shared/errors.js";
import { promptVisibleAttachments, PROVIDER_AUTH_KIND, type Attachment, type AttachmentPatch, type PromptAttachment, type ProviderAuthorization } from "@vibe-tavern/domain";
import { prepareAgentModelMessages, type AgentVisionAssets } from "./agent-attachments.js";
import { captureAgentPlanSelection, resolveTurnOwnModel, type AgentOwnModelBinding, type CompletedAgentTurn } from "./agent-own-model.js";
import { resolveDigestBoundary, type AgentHistoryMessage } from "./agent-prompt.js";
import { storeMessagesToHistory } from "./agent-history-conversion.js";
export { storeMessagesToHistory } from "./agent-history-conversion.js";
import {
  applyAgentTurnAnswer,
  DEFAULT_WAIT_STOP_CONDITIONS,
  type AgentTurnAnswer,
  type AgentPermissionContinuation,
} from "./agent-split-turn.js";
// DMT-23 extraction: the assembled-prompt → SDK fold moved verbatim to the
// sibling `agent-model-messages.ts` (the loop file sat at the arch-gate cap —
// extraction is the sanctioned remedy); the re-export keeps every historical
// `agent-stream.js` importer (agent-attachments, the compaction services)
// stable.
export type { AgentPromptMessage } from "./agent-model-messages.js";
import { toModelMessages, type AgentPromptMessage } from "./agent-model-messages.js";
import { applyAgentTurnRegenerate, type AgentTurnDeleteTurn } from "./agent-regenerate.js";
import {
  persistTurn,
  createReasoningCapture,
  captureReasoningDelta,
  closeReasoningBurst,
  type AgentTurnAppendInput,
  type AgentTurnSegment,
} from "./agent-turn-persist.js";

// ─── Store / thread / request shapes (structural subsets) ────────────────────

/** Structural view of a stored agent thread row sufficient for the generic
 *  loop. The concrete per-kind thread type satisfies this without adapters. */
export interface AgentStreamThread {
  readonly id: string;
  /** The anchoring entity id for the thread's plans, or null for a draft. */
  readonly scriptId: string | null;
  /** Pinned-context links (resolved per turn by the kind's assembly seam). */
  readonly contextLinks: readonly unknown[];
}

/** Structural view of a stored message row the loop reads. The concrete
 *  per-kind message type satisfies this without adapters; `content` and the
 *  tool columns round-trip the persisted tool payload shapes above. */
export interface AgentStreamStoredMessage {
  id: string;
  role: string;
  content: string;
  attachments?: Attachment[];
  promptAttachments?: PromptAttachment[];
  toolCallId: string | null;
  toolCallsJson: string | null;
}

/** The `appendMessage` input shape the loop writes (user rows, assistant text
 *  rows, tool-call runs, tool-result rows) — owned by the turn-persist sibling
 *  (`agent-turn-persist.ts`) since AP-28; aliased here so the loop's store
 *  contract reads one vocabulary. */
export type AgentStreamAppendInput = AgentTurnAppendInput;

/** Structural store subset the generic loop needs (method syntax keeps param
 *  bivariance, so the concrete per-kind store satisfies this without
 *  adapters). */
export interface AgentStreamStore<THREAD extends AgentStreamThread = AgentStreamThread> {
  getById(threadId: string): Promise<THREAD | null>;
  listMessages(threadId: string): Promise<readonly AgentStreamStoredMessage[]>;
  /** A returned identity names the committed row; legacy no-ID appends remain valid. */
  appendMessage(threadId: string, input: AgentTurnAppendInput): Promise<Pick<AgentStreamStoredMessage, "id"> | void>;
  updateMessageAttachment?(messageId: string, attachmentId: string, patch: AttachmentPatch): Promise<Attachment | null>;
  setToolResultOutput(
    threadId: string,
    toolCallId: string,
    payload: { toolName: string; output: unknown },
  ): Promise<unknown>;
  updateContextMetrics(
    threadId: string,
    metrics: CopilotContextMetrics,
    providerProfileId: string,
    model: string,
  ): Promise<unknown>;
}

/** Answer to a pending wait-tool request (TAG-5 ask_user; the SC-23e
 *  permission decision family) — {@link AgentTurnAnswer} in the split-turn
 *  module, where the mechanism lives. */

/** The turn request fields the generic loop reads itself; the kind's own
 *  request interface EXTENDS this (extra fields ride along opaquely into the
 *  seams). */
export interface AgentTurnRequest {
  readonly threadId: string;
  readonly content?: string;
  readonly attachments?: Attachment[];
  readonly answer?: AgentTurnAnswer;
  /** AP-9 regenerate mode: rerun the last turn with NO new user row — the
   *  loop trims the replaced turn's rows (through the deletion seam below)
   *  before the history/context load and appends no input row. Exactly one
   *  of `content` / `answer` / `regenerate` is present (wire-enforced; the
   *  input branch also guards direct domain callers). */
  readonly regenerate?: boolean;
  readonly providerProfileId: string;
  readonly model?: string;
}

/** SSE-shaped chunk the route emits verbatim through `streamSSE`. */
export interface AgentStreamEvent {
  event: string;
  data: string;
}

/** Provider/model resolution deps — shared by every kind (the adapter layer
 *  supplies them over the same stores). */
export interface AgentStreamDeps<THREAD extends AgentStreamThread = AgentStreamThread> {
  readonly store: AgentStreamStore<THREAD>;
  readonly getProviderProfile: (id: string) => Promise<ProviderProfile | null>;
  readonly getEffectiveProviderProfile: (id: string, model: string) => Promise<ProviderProfile>;
  readonly resolveModel: (
    profile: {
      providerPreset: string;
      endpoint: string;
      apiKey: string | null;
      /** SO-33: the non-secret plan authorization the host's EFFECTIVE
       *  profile carries (the store projects it on every row); the deps
       *  builder derives the plan Responses transport from THIS binding —
       *  the profile this turn resolved, never the RP active profile's.
       *  Absent = an ordinary API-key profile. */
      authorization?: ProviderAuthorization;
    },
    model: string,
    fetch?: ProviderFetch,
  ) => LanguageModel;
  readonly resolveVisionAssets?: (profile: ProviderProfile) => Promise<AgentVisionAssets>;
  /** The AI SDK streaming function. Defaults to the real `streamText` from "ai".
   *  Injectable so tests substitute a fake WITHOUT `mock.module("ai")` — under
   *  bun:test that mock is process-global and permanent. */
  readonly streamText?: typeof streamText;
  /** AP-28: the wall clock (ms) the reasoning-burst durations are measured
   *  against. Defaults to `Date.now` (the RP loop's convention); injectable so
   *  tests drive deterministic durations without sleeps. */
  readonly nowMs?: () => number;
  /** CM-6 fire-and-forget auto-compaction trigger, called AFTER the turn's
   *  metrics are persisted. Never awaited; absent → no auto-compaction. */
  readonly autoCompact?: (threadId: string, completedTurn?: CompletedAgentTurn) => Promise<void>;
  /** AP-9: the thread's row-deletion seam — the AP-8 store sibling
   *  (`deleteCopilotTurn`) over the real db, supplied by each kind's wiring
   *  (the ONE row-deletion path; the regenerate mechanism never deletes rows
   *  on its own). Absent (tests, legacy harnesses) → regenerate mode is
   *  refused by the sibling, never silently trimmed. */
  readonly deleteTurn?: AgentTurnDeleteTurn;
}

// ─── Assembled-prompt shape (seam result) ────────────────────────────────────
// (`AgentPromptMessage` — the message shape the folds consume — moved to the
// sibling `agent-model-messages.ts` with the SDK fold; re-exported above.)

/** Structural view of a kind's assembly result the loop reads (system length
 *  for the debug line, the messages for the model call, and the segmented
 *  token accounting for CM-4 metrics — the accounting shape lives beside its
 *  metrics builder in `agent-context-metrics.ts`). */
export interface AgentAssembledPrompt {
  readonly systemMessage: string;
  readonly messages: ReadonlyArray<AgentPromptMessage>;
  readonly tokenAccounting: AgentTokenAccounting;
  readonly compactionSummary?: string;
}

// ─── Seams ───────────────────────────────────────────────────────────────────

/** Input the kind's assembly seam receives. */
export interface AgentAssembleSeamInput<
  REQ extends AgentTurnRequest,
  THREAD extends AgentStreamThread,
  CTX,
  PROFILE,
> {
  readonly thread: THREAD;
  readonly request: REQ;
  readonly kindContext: CTX;
  readonly agentProfile: PROFILE;
  /** The model-window history AFTER the digest-boundary pre-split and the
   *  new user-message push (answer mode pushes nothing). */
  readonly history: readonly AgentHistoryMessage[];
  readonly model: string;
}

/** Input the kind's tool-builder seam receives. */
export interface AgentBuildToolsSeamInput<
  REQ extends AgentTurnRequest,
  THREAD extends AgentStreamThread,
  CTX,
  PROFILE,
  ASM extends AgentAssembledPrompt,
> {
  readonly thread: THREAD;
  readonly request: REQ;
  readonly kindContext: CTX;
  readonly agentProfile: PROFILE;
  readonly assembled: ASM;
}

/** The KIND-SPECIFIC seams injected into the generic loop — everything that
 *  cannot live in the kind-agnostic core without dragging kind knowledge (or
 *  an import of the kind's subsystem) into `domain/agent/`. */
export interface AgentStreamSeams<
  REQ extends AgentTurnRequest = AgentTurnRequest,
  THREAD extends AgentStreamThread = AgentStreamThread,
  CTX = unknown,
  PROFILE = unknown,
  ASM extends AgentAssembledPrompt = AgentAssembledPrompt,
> {
  /** Debug-log channel prefix (e.g. "api.experience-copilot"); the event
   *  suffixes (`.tool-call`, `.prompt-assembled`, …) are appended here. */
  readonly logChannelPrefix: string;
  /** Error label for a missing thread (the notFound entity name). */
  readonly threadLabel: string;
  /** The kind's limits: context budget + response reserve (CM-4 metric
   *  fields) and the wire-level tool-loop ceiling for `stopWhen`. */
  readonly limits: {
    readonly contextBudgetTokens: number;
    readonly responseReserveTokens: number;
    readonly toolLoopCeiling: number;
  };
  /** Extra kind-context facts for the `prompt-assembled` debug line (e.g. the
   *  trust flag); merged as-is. */
  readonly assembleDebugFields?: (kindContext: CTX) => Record<string, unknown>;
  /** Load the kind's turn context, in parallel with the stored history. */
  readonly loadContext: (thread: THREAD) => Promise<CTX>;
  /** Kind-resolved immutable snapshots for the current user row. */
  readonly userPromptAttachments?: (context: CTX) => PromptAttachment[];
  /** Resolve the kind's agent profile (base prompt + tool toggles + budget).
   *  DR-2 (M1): resolved at the TOP of the turn (before the provider/model
   *  resolution) so its own model can take precedence — see
   *  {@link resolveOwnModel}. */
  readonly resolveProfile: (thread: THREAD) => Promise<PROFILE>;
  /** DR-2 (M1): read the RESOLVED profile's own-model binding, or null when
   *  the profile carries none (same as sidechat — the existing chain). The
   *  loop calls it ONCE per turn with the profile `resolveProfile` returned
   *  for THIS turn, before resolving the provider: a non-null binding takes
   *  precedence over the request's pair (the kind binding the client
   *  derived); a DANGLING provider id falls through to the request's pair
   *  inside the loop, never errors. Absent (tests, legacy harnesses) →
   *  every kind resolves exactly as before this seam existed. */
  readonly resolveOwnModel?: (profile: PROFILE) => Promise<AgentOwnModelBinding | null>;
  readonly readStoredKindModel?: (profile: PROFILE) => Promise<AgentOwnModelBinding | null>;
  /** Assemble the prompt (kind-owned; loads its own plans/attached context). */
  readonly assemble: (
    input: AgentAssembleSeamInput<REQ, THREAD, CTX, PROFILE>,
  ) => Promise<ASM>;
  /** Build the tool set (kind-owned; seeded from the same context the
   *  assembly saw). */
  readonly buildTools: (
    input: AgentBuildToolsSeamInput<REQ, THREAD, CTX, PROFILE, ASM>,
  ) => ToolSet;
  /** SC-23e: the kind's wait-tool stop conditions — the stopWhen entries
   *  beside the tool-loop ceiling. Absent → the mechanism default
   *  (`hasToolCall("ask_user")` alone), so the pre-SC-23e kinds keep their
   *  exact legacy stop behavior. A kind with a permission tool composes its
   *  own entries from the mechanism's condition helpers (the marker-aware
   *  `hasAwaitingPermissionMarker` — the turn stops on the AWAITING MARKER,
   *  never on a call that answers unknown). */
  readonly waitStopConditions?: readonly StopCondition<ToolSet>[];
  /** SC-23e: the kind's granted-execution seam — re-run one wait tool's REAL
   *  execution when the user allows its permission request, returning the
   *  result the awaiting row stores. Called with the loop's loaded THREAD row
   * (chat-owned ids come from the row, never the request) plus the tool's
   * name, its ORIGINAL recorded input, the toolCallId, and — since DMT-23 —
   * the permission continuation data (`AgentPermissionContinuation`: the
   * recorded awaiting output + the optional approved instruction) and the
   * turn's own cancellation signal (the same `signal` the loop streams
   * under). The loop embeds NO tool-name switches: WHICH tools a kind serves
   * and whether one accepts the instruction override stay the kind's
   * dispatch. Absent → the kind serves no permission tools; an allow answer
   * is refused by the split-turn module, never silently skipped. */
  readonly runWaitTool?: (
    thread: THREAD,
    toolName: string,
    toolInput: unknown,
    toolCallId: string,
    continuation: AgentPermissionContinuation,
    signal?: AbortSignal,
  ) => Promise<unknown>;
}

// ─── History conversion (store ↔ prompt ↔ SDK) ───────────────────────────────
// Both folds live in siblings: `storeMessagesToHistory` in
// `agent-history-conversion.ts` (dev extraction; carries the prompt-attachments
// pass-through) and `toModelMessages` in `agent-model-messages.ts` (DMT-23
// extraction). Re-export seams above keep `agent-stream.js` importers stable.

// ─── Turn persistence (TF-3) lives in the sibling `agent-turn-persist.ts` ────
// (AP-28 extraction: the segment vocabulary + the persist walk + the reasoning
// capture moved out when this file hit the arch-gate size cap; the loop below
// records segments, feeds the capture, and calls `persistTurn`.)

// ─── The generic turn loop ───────────────────────────────────────────────────

/** Content mode includes an attachment-only user turn (CA-4b1). */
export function isAgentContentTurn(request: Pick<AgentTurnRequest, "content" | "attachments">): boolean {
  return request.content !== undefined || Boolean(request.attachments?.length);
}

/**
 * Stream one agent turn through the generic mechanism: load the thread and the
 * kind context, persist the turn's input (content or answer mode), pre-split
 * at the digest boundary, resolve the kind's profile, assemble the prompt and
 * build the tools through the seams, stream via `streamText`, relay SSE events,
 * persist the ordered turn, and record the context metrics. After the stream
 * completes, the auto-compaction hook fires (never awaited).
 *
 * @throws {@link notFound} when the thread or provider profile does not exist
 *   (surfaces via the global error handler, before any SSE headers are sent).
 */
export async function* streamAgentTurn<
  REQ extends AgentTurnRequest,
  THREAD extends AgentStreamThread,
  CTX,
  PROFILE,
  ASM extends AgentAssembledPrompt,
>(
  request: REQ,
  deps: AgentStreamDeps<THREAD>,
  seams: AgentStreamSeams<REQ, THREAD, CTX, PROFILE, ASM>,
  signal?: AbortSignal,
): AsyncGenerator<AgentStreamEvent> {
  const debug = (event: string, data: Record<string, unknown>) => {
    logSendDebug(`${seams.logChannelPrefix}.${event}`, data);
    trace?.record(`debug.${event}`, data);
  };

  const trace = createAgentTransportTrace({
    threadId: request.threadId,
    operation: request.regenerate ? "regenerate" : request.answer ? "answer" : "send",
    content: request.content,
  });
  const persistStore = trace ? {
    appendMessage: async (threadId: string, input: AgentTurnAppendInput) => {
      const row = await deps.store.appendMessage(threadId, input);
      trace.record("persisted.row", { threadId, input, row });
      return row;
    },
  } : deps.store;
  try {
  // ── 1. Load thread ──
  const thread = await deps.store.getById(request.threadId);
  if (!thread) {
    throw notFound(seams.threadLabel, `Copilot thread '${request.threadId}' was not found.`);
  }

  // ── 2. Resolve provider + model ──
  // (Runs BEFORE the history/context load since AP-9: the regenerate trim
  // below is a destructive write and, exactly like content mode's input
  // persistence, must never happen for a request whose provider inputs do
  // not resolve. The two loads are independent — swapping them is
  // behavior-neutral for the other modes' success paths.)
  // DR-2 (M1): the kind's agent profile resolves FIRST (hoisted from the old
  // step 6 — a pure read, so the move is behavior-neutral for the loads
  // below) so its OWN model, when one is stored, can take precedence over
  // the request's pair (see `agent-own-model.ts` for the one-line chain);
  // with no stored own model every kind resolves exactly as before.
  const agentProfile = await seams.resolveProfile(thread);
  const ownModel = await resolveTurnOwnModel(agentProfile, deps, seams.resolveOwnModel);
  const providerProfileId = ownModel?.providerProfileId ?? request.providerProfileId;
  const profile = await deps.getProviderProfile(providerProfileId);
  if (!profile) {
    throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
  }
  // The own binding owns the WHOLE pair: its null model means the OWN
  // provider's default, never the request's model on the own provider.
  const modelName =
    ownModel !== null
      ? ownModel.modelName ?? profile.defaultModel ?? "gpt-4o-mini"
      : request.model ?? profile.defaultModel ?? "gpt-4o-mini";
  const effectiveProfile = await deps.getEffectiveProviderProfile(providerProfileId, modelName);
  const auth = effectiveProfile.authorization;
  const planBinding = auth?.authKind === PROVIDER_AUTH_KIND.chatgptPlan ? auth.planBinding : null;
  const stillSelected = planBinding && deps.autoCompact
    ? await captureAgentPlanSelection({
      own: ownModel, profile: agentProfile, providerProfileId, model: modelName, deps,
      readOwn: seams.resolveOwnModel, readKind: seams.readStoredKindModel,
      getAgentProfile: async () => {
        const current = await deps.store.getById(request.threadId);
        return current ? seams.resolveProfile(current) : null;
      },
    }).catch(() => {
      debug("auto-compact.selection-unavailable", { providerProfileId });
      return null;
    })
    : null;

  // ── 3. AP-9 regenerate: trim the replaced turn BEFORE the loads ──
  // The regenerated turn's input is the thread state as-is: the rows after
  // the thread's last user row (the replaced turn's own rows) are deleted
  // through the AP-8 store sibling, the user row stays (it is the input the
  // rerun runs against). The trim must precede the load below — this turn's
  // history, the sidechat's merged-timeline counts, and its per-turn RP sync
  // (a fresh rp_sync for RP written since the replaced answer) must all see
  // the trimmed rows. Resolution and every refusal (the digest floor, the
  // failed-turn shape, an empty thread) live in the sibling module.
  if (request.regenerate === true) {
    await applyAgentTurnRegenerate({
      threadId: request.threadId,
      listMessages: () => deps.store.listMessages(request.threadId),
      ...(deps.deleteTurn !== undefined ? { deleteTurn: deps.deleteTurn } : {}),
    });
  }

  // ── 4. Load history (prior turns) + the kind context ──
  const [priorMessages, context] = await Promise.all([
    deps.store.listMessages(request.threadId),
    seams.loadContext(thread),
  ]);

  // ── 5. Persist this turn's input ──
  // Content mode: append the user's message row NOW so it survives a crash.
  // Answer mode (TAG-5 split-turn, style B; the permission family since
  // SC-23e): NO user row — the answer replaces the awaiting marker of the
  // referenced wait-tool result row, and the turn resumes as a continuation
  // of the stopped turn. The application (validation against THIS thread's
  // rows, the row rewrite, and the permission allow's executor re-run) lives
  // in the split-turn module; the rewrite is validated first (the row must
  // still be awaiting in THIS thread) so a stale or foreign toolCallId can
  // never overwrite another tool's result.
  let appendedUserRow: Awaited<ReturnType<AgentStreamStore["appendMessage"]>> = undefined;
  const userPromptAttachments = isAgentContentTurn(request) ? seams.userPromptAttachments?.(context) : undefined;
  if (request.answer) {
    await applyAgentTurnAnswer({
      threadId: request.threadId,
      answer: request.answer,
      priorMessages,
      store: deps.store,
      // SC-23e: the permission allow re-runs the tool's granted execution
      // through the KIND's executor seam (absent → the kind serves no
      // permission tools and an allow is refused there, never silently
      // skipped). DMT-23: the seam forwards the split-turn module's
      // permission continuation (the recorded awaiting output + the optional
      // approved instruction) and the loop's own cancellation signal beside
      // the run's THREAD row — no tool-name knowledge crosses this seam.
      ...(seams.runWaitTool !== undefined
        ? {
            runWaitTool: (
              toolName: string,
              toolInput: unknown,
              toolCallId: string,
              continuation: AgentPermissionContinuation,
            ) => seams.runWaitTool!(thread, toolName, toolInput, toolCallId, continuation, signal),
          }
        : {}),
    });
  } else if (isAgentContentTurn(request)) {
    signal?.throwIfAborted();
    appendedUserRow = await deps.store.appendMessage(request.threadId, {
      role: "user",
      content: request.content ?? "",
      ...(request.attachments?.length ? { attachments: request.attachments } : {}),
      ...(userPromptAttachments?.length ? { promptAttachments: userPromptAttachments } : {}),
    });
    // Persistence, not assistant completion or Stop, acknowledges this input.
    // Legacy no-ID stores cannot authorize a receipt from another saved row.
    if (appendedUserRow && appendedUserRow.id.trim().length > 0) {
      yield { event: "user-message-saved", data: JSON.stringify({ messageId: appendedUserRow.id }) };
    }
  } else if (request.regenerate === true) {
    // AP-9 regenerate mode: NO input row — the trimmed thread state (the
    // last user row + the surviving context) IS the turn's input, exactly
    // like answer mode pushes nothing. The trim already ran in step 3.
  } else {
    // The wire schema enforces exactly-one-of content/answer/regenerate;
    // this guards direct domain callers (tests, future internal callers).
    throw validation("A copilot turn requires either `content`, `answer`, or `regenerate`.");
  }

  // ── Pre-split at the digest boundary (CM-5) ──────────────────────────────
  // A digest REPLACES older messages in the MODEL window only. Before assembly,
  // resolve the boundary: the LAST digest is re-placed at the front (so the
  // assembler's CM-3 lifting renders it as a system section) and every message
  // strictly before its anchor is dropped. Zero-digest threads pass through
  // unchanged (byte-identical assembly preserved). Computed AFTER the input
  // branch (TAG-5): an answered ask row must already carry its answer here, so
  // the model window ends on the answered tool-result, never the marker.
  const boundary = resolveDigestBoundary(priorMessages);
  const priorHistory: AgentHistoryMessage[] = [
    ...(boundary.lastDigest ? storeMessagesToHistory([boundary.lastDigest]) : []),
    ...storeMessagesToHistory(boundary.kept),
  ];

  // ── 6. The kind's agent profile resolved at step 2 (DR-2 hoist) ──
  // `agentProfile` is already in scope — resolved before the provider so its
  // own model (M1) could take precedence over the request's pair.

  // ── 7. Assemble the prompt (kind-owned) ──
  // Content mode: the new user message is appended to the prior history for
  // assembly; it was NOT in priorHistory (which is the pre-turn stored set).
  // Answer mode (TAG-5) and regenerate mode (AP-9): NO user message is pushed
  // — answer mode's history already ends with the answered tool-result (the
  // turn's input), regenerate's ends with the surviving user row.
  const visibleAttachments = promptVisibleAttachments(request.attachments ?? []);
  const history: AgentHistoryMessage[] = isAgentContentTurn(request)
    ? [...priorHistory, { role: "user", content: request.content ?? "", ...(visibleAttachments.length ? { attachments: visibleAttachments } : {}), ...(userPromptAttachments?.length ? { promptAttachments: userPromptAttachments } : {}) }]
    : priorHistory;
  const assembled = await seams.assemble({
    thread,
    request,
    kindContext: context,
    agentProfile,
    history,
    model: modelName,
  });

  trace?.record("assembled", { model: modelName, providerProfileId, messages: assembled.messages, priorMessages });
  debug("prompt-assembled", {
    threadId: request.threadId,
    systemMessageLength: assembled.systemMessage.length,
    messageCount: assembled.messages.length,
    ...(seams.assembleDebugFields ? seams.assembleDebugFields(context) : {}),
    ...(assembled.compactionSummary ? { compaction: assembled.compactionSummary } : {}),
  });

  // ── 8. Build the tool set (kind-owned) ──
  const tools: ToolSet = seams.buildTools({
    thread,
    request,
    kindContext: context,
    agentProfile,
    assembled,
  });

  // ── 9. Resolve the model + start streaming ──
  const baseProviderFetch = await resolveProviderFetchForProfile(effectiveProfile);
  const providerFetch = trace ? trace.wrapFetch(baseProviderFetch) : baseProviderFetch;
  const aiModel = deps.resolveModel(effectiveProfile, modelName, providerFetch);

  const stream = deps.streamText ?? streamText;
  let result: ReturnType<typeof streamText>;
  try {
    const modelMessages = await prepareAgentModelMessages(assembled.messages, {
      profile: effectiveProfile, model: modelName, store: deps.store, priorMessages,
      appendedRow: appendedUserRow, currentAttachments: request.attachments,
      resolveVisionAssets: deps.resolveVisionAssets, providerFetch, signal, convert: toModelMessages,
    });
    trace?.record("model.messages", { model: modelName, messages: modelMessages });
    result = stream({
      model: aiModel,
      messages: modelMessages,
      allowSystemInMessages: true,
      abortSignal: signal,
      tools,
      toolCallConcurrency: 1,
      // TAG-5 split-turn (style B), generalized by SC-23e: a turn ENDS on a
      // "waits for the user" tool — the kind's stop conditions (absent →
      // the mechanism default, `ask_user` alone, so the pre-SC-23e kinds keep
      // their byte-identical legacy stop). The SDK ships the exact
      // primitives — `hasToolCall(name)` for the ask family, the marker-aware
      // condition for the permission family (stops on the AWAITING marker,
      // never on a call that answers unknown). The tool still EXECUTES — its
      // awaiting marker streams to the client and persists via persistTurn —
      // then the loop halts and the turn finishes normally (a finish event,
      // never an error). The user's decision arrives later as a NEW stream
      // request in `answer` mode, which rewrites the marker row (step 4).
      stopWhen: [
        isStepCount(seams.limits.toolLoopCeiling),
        ...(seams.waitStopConditions ?? DEFAULT_WAIT_STOP_CONDITIONS),
      ],
      // Retry-storm guard (owner 2026-11-13): the AI SDK's DEFAULT maxRetries
      // is 2 — a retryable upstream hiccup (429/5xx/reset) silently re-fires
      // the ENTIRE prompt up to 3 times, and each attempt can fan out across
      // proxy rotation accounts with identical giant bodies. That mechanical
      // back-to-back burst is the prime suspect in the TOS ban of a fresh
      // Antigravity account (sidechat usage 2026-11-12: the model visibly
      // received the request twice). One attempt only — errors surface
      // immediately and the user retries deliberately through the UI.
      maxRetries: 0,
    });
  } catch (err) {
    // Setup error (streamText() failed before iteration began).
    const message = extractProviderErrorMessage(err);
    const category = classifyProviderError(err);
    debug("setup-error", { message, category });
    yield { event: "error", data: JSON.stringify({ message, category }) };
    return;
  }

  // ── 10. Normalize + drain the stream, emitting SSE events ──
  // `state.providerResponse.steps` collects PER-STEP usage from finish-step
  // parts — the metrics path reads the LAST step's input (see CM-4 block below).
  const { stream: mapped, state: mappedState } = createMappedStream(result.stream);

  let textAccumulator = "";
  let reasoningAccumulator = "";
  // AP-28: burst-aware twin of `reasoningAccumulator` (the capture lives in
  // the turn-persist sibling) — the flat accumulator keeps feeding the SSE
  // relay, the capture feeds persistence.
  const reasoningCapture = createReasoningCapture();
  const nowMs = deps.nowMs ?? Date.now;
  // TF-3: the turn's pieces in ARRIVAL order. Consecutive text-deltas coalesce
  // into one open text segment; a tool-call chunk closes the open text segment
  // (the next text-delta opens a new one), so the stored rows preserve the
  // model's real sequence: text → tool-call → tool-result → text → …
  const segments: AgentTurnSegment[] = [];
  const appendTextDelta = (delta: string) => {
    const last = segments[segments.length - 1];
    if (last && last.kind === "text") last.text += delta;
    else segments.push({ kind: "text", text: delta });
  };

  try {
    for await (const chunk of mapped as AsyncIterable<ProviderStreamChunk>) {
      trace?.record("mapped.chunk", chunk);
      if (signal?.aborted) {
        yield { event: "abort", data: JSON.stringify({ partialLength: textAccumulator.length }) };
        await persistTurn(persistStore, request.threadId, segments, reasoningCapture, nowMs);
        return;
      }
      // AP-28: a non-reasoning chunk closes the open reasoning burst (the
      // mapped stream drops SDK reasoning-start/end markers, so at this seam
      // "the first non-reasoning chunk" is exactly the burst's end).
      if (chunk.type !== "reasoning-delta" && reasoningCapture.openStartMs !== null) {
        closeReasoningBurst(reasoningCapture, nowMs());
      }
      if (chunk.type === "text-delta" && chunk.delta) {
        textAccumulator += chunk.delta;
        appendTextDelta(chunk.delta);
        yield { event: "text-delta", data: JSON.stringify({ delta: chunk.delta }) };
      } else if (chunk.type === "reasoning-delta") {
        reasoningAccumulator += chunk.textDelta;
        captureReasoningDelta(reasoningCapture, chunk.textDelta, nowMs());
        yield { event: "reasoning-delta", data: JSON.stringify({ delta: chunk.textDelta }) };
      } else if (chunk.type === "tool-call") {
        // Replay metadata (Gemini 3 thoughtSignature, aggregator per-call
        // metadata) rides `chunk.providerOptions` — carried onto the segment
        // when present; absent stays absent (never an empty object), so a
        // resumed turn can send the call back signed.
        segments.push({
          kind: "toolCall",
          toolCallId: chunk.toolCallId,
          toolName: chunk.toolName,
          args: chunk.args,
          ...(chunk.providerOptions ? { providerOptions: chunk.providerOptions } : {}),
        });
        debug("tool-call", { threadId: request.threadId, toolCallId: chunk.toolCallId, toolName: chunk.toolName });
        yield {
          event: "tool-call",
          data: JSON.stringify({ toolCallId: chunk.toolCallId, toolName: chunk.toolName, args: chunk.args }),
        };
      } else if (chunk.type === "tool-result") {
        const isError = chunk.isError ?? false;
        // Provider-local IDs (e.g. call_0) may repeat across steps/turns.
        // Assign review identity ONCE before SSE + persistence; keep native
        // call/result pairing and provider metadata entirely unchanged.
        const output = !isError && isRecordProposal(chunk.output)
          ? { ...chunk.output, id: `proposal_${crypto.randomUUID()}` }
          : chunk.output;
        segments.push({
          kind: "toolResult",
          toolCallId: chunk.toolCallId,
          toolName: chunk.toolName,
          output,
          isError,
        });
        debug("tool-result", { threadId: request.threadId, toolCallId: chunk.toolCallId, toolName: chunk.toolName, isError });
        yield {
          event: "tool-result",
          data: JSON.stringify({ toolCallId: chunk.toolCallId, toolName: chunk.toolName, output, isError }),
        };
      }
      // tool-input-start / tool-input-delta are progressive tool-arg streaming
      // (the model writing the document); the chat stream forwards them too,
      // but they are informational and the agent frontend has no separate use
      // for them yet, so they are intentionally NOT forwarded here.
    }
  } catch (err) {
    if (signal?.aborted) {
      yield { event: "abort", data: JSON.stringify({ partialLength: textAccumulator.length }) };
      await persistTurn(persistStore, request.threadId, segments, reasoningCapture, nowMs);
      return;
    }
    const message = extractProviderErrorMessage(err);
    const category = classifyProviderError(err);
    debug("provider-error", { threadId: request.threadId, message, category });
    yield { event: "error", data: JSON.stringify({ message, category }) };
    // Still persist whatever was accumulated so far (partial turn).
    await persistTurn(persistStore, request.threadId, segments, reasoningCapture, nowMs);
    return;
  }

  if (signal?.aborted) {
    yield { event: "abort", data: JSON.stringify({ partialLength: textAccumulator.length }) };
    await persistTurn(persistStore, request.threadId, segments, reasoningCapture, nowMs);
    return;
  }

  // ── 11. Finalize: resolve finish metadata + persist the turn ──
  let finishReason = "stop";
  let usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined;
  try {
    const finish = await mapFinish(result, signal);
    finishReason = finish.finishReason;
    usage = finish.usage;
  } catch {
    finishReason = "error";
  }

  await persistTurn(persistStore, request.threadId, segments, reasoningCapture, nowMs);

  if (reasoningAccumulator) {
    yield { event: "reasoning-done", data: JSON.stringify({}) };
  }

  // ── Context metrics (CM-4) ─────────────────────────────────────────────────
  // Built by the extracted CM-4 helper (estimate-vs-provider honesty there);
  // persisting is best-effort here — a failure logs and never fails the turn.
  const contextMetrics = buildContextMetrics({
    traceSteps: mappedState.providerResponse.steps,
    usage,
    tokenAccounting: assembled.tokenAccounting,
    limits: seams.limits,
  });
  let metricsSaved = false;
  try {
    await deps.store.updateContextMetrics(
      request.threadId,
      contextMetrics,
      providerProfileId,
      modelName,
    );
    metricsSaved = true;
  } catch (err) {
    debug("metrics-persist-failed", {
      threadId: request.threadId,
      message: extractProviderErrorMessage(err),
    });
  }

  // ── CM-6 fire-and-forget auto-compaction ──────────────────────────────────
  // Trigger AFTER the metrics (and thus lastProviderProfileId/lastModel) are
  // persisted. Deliberately NOT awaited — the compaction service runs under
  // its own per-thread lock and must never block or fail the stream.
  const completed = metricsSaved && !signal?.aborted
    && (finishReason === "stop" || finishReason === "length" || finishReason === "tool-calls");
  const plan = planBinding && { binding: planBinding, stillSelected };
  if (!plan || completed) {
    void deps.autoCompact?.(request.threadId, completed ? { providerProfileId, model: modelName, plan } : undefined);
  }

  yield {
    event: "finish",
    data: JSON.stringify({ finishReason, usage, modelId: modelName, metrics: contextMetrics }),
  };
  } catch (error) {
    trace?.record("turn.error", { message: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    trace?.record("turn.end", {});
    await trace?.flush();
  }
}
