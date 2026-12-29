/**
 * Structural store/thread/request/event contracts for the generic agent stream
 * loop (`agent-stream.ts`), extracted verbatim to keep `agent-stream.ts` below
 * the arch-gate line cap. Re-exported from `agent-stream.ts` so every existing
 * importer path remains unchanged.
 */

import type { streamText, LanguageModel } from "ai";
import type { ProviderProfile, CopilotContextMetrics } from "@vibe-tavern/db";
import type { Attachment, AttachmentPatch, PromptAttachment, ProviderAuthorization } from "@vibe-tavern/domain";
import type { AgentVisionAssets } from "./agent-attachments.js";
import type { CompletedAgentTurn } from "./agent-own-model.js";
import type { AgentTurnDeleteTurn } from "./agent-regenerate.js";
import type { AgentTurnAnswer } from "./agent-split-turn.js";
import type { AgentTurnAppendInput } from "./agent-turn-persist.js";
import type { ProviderFetch } from "../providers/provider-fetch-factory.js";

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
  hasMessageAttachmentAssetReference?(assetId: string): Promise<boolean>;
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
