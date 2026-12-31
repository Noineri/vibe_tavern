import { create } from "zustand";
import { agentThreadKey, type AgentKind } from "../lib/agent-host-registry.js";
import {
  decodeAgentPermissionState,
  isRecordProposal,
  isAgentPermissionToolName,
  experienceCopilotToolOutputSchema,
  coauthorSkillReadOutputSchema,
  copilotTodoListSchema,
  type ExperienceCopilotMessageWire,
  type ExperienceCopilotTarget,
  type CopilotTodoItem,
  type AgentToolActivity,
  type AgentTodoActivityResult,
  type AgentAskState,
  type RecordProposal,
} from "@vibe-tavern/api-contracts";
export type { AgentToolStatus, AgentToolActivity, AgentTodoActivityResult, AgentAskState, AgentPermissionState } from "@vibe-tavern/api-contracts";

/**
 * Agent turn store (AS-5) — the generic rename of the Experience-Copilot turn
 * store (ER-8). Ephemeral, per-thread accumulation of the active agent turn's
 * tool calls, fed by the tool SSE events parsed in `sse-parser.ts` (already
 * generic over tool events) and wired at the Wave 2 stream endpoint's client
 * (ER-10b).
 *
 * WHY A SEPARATE STORE (not the script/visual draft stores): live tool events
 * arrive before their assistant/tool message rows are committed, while the
 * reviewing overlay needs a stable turn-scoped proposal throughout generation
 * and after the turn-end snapshot refresh. Committed snapshots persist the
 * assistant tool calls and tool-result rows (and hydrate this same store on the
 * non-streaming path), but keeping the live accumulation outside the draft
 * stores still prevents a refresh from interrupting in-flight activity and gives
 * the apply aggregator (ER-9) one provider-neutral Apply source.
 *
 * Lifecycle: keyed by `agentThreadKey(kind, threadId)` → the LATEST turn's
 * activities only (each turn starts fresh). `clearTurn` is called at turn
 * start (controller), on thread switch, and on Apply/Reject (ER-9). Not
 * persisted (no `persist` middleware).
 *
 * AS-6c-ii keying (decision AS-5/Option A — the kind parameter lands here
 * atomically with the shared key helper and the selector migration, never
 * in a commit where store keys are still bare): every action takes the host
 * `kind` first and keys its maps through `agentThreadKey(kind, threadId)`
 * (lib/agent-host-registry.ts — the single source). The experience kind
 * keeps the LEGACY BARE threadId (the localStorage draft envelope persists
 * bare keys — see the helper's persistence contract); later kinds namespace
 * to `${kind}:${threadId}`.
 *
 * TAG-7 adds `todoByThread` — the SESSION-scoped live todo checklist state
 * (NOT turn-scoped), restored in PM-7 (owner ruling 2026-10-11) beside the
 * script-owned plan: it mirrors the backend's `todo_json` on the thread row
 * ("todos should live for the whole session"), so `clearTurn` deliberately
 * does NOT drop it (a turn starting must not blank the pinned panel until the
 * refetch re-seeds it). It is seeded from the thread wire (`thread.todo`) by
 * the controller and upserted by live `todo` tool events — full-rewrite
 * semantics: the newest call's list replaces the whole state. The durable
 * plan is NOT here: the plan is script-owned (`useAgentPlan` cache).
 */

/** TF-4: one ordered feed entry of the active turn — a closed-or-open TEXT
 *  segment or a reference to a tool activity (rendered by id via the
 *  activities map). Order = arrival order. */
export type AgentFeedEntry =
  | { kind: "text"; id: string; text: string; closed: boolean }
  | { kind: "activity"; id: string };

/** Minimal structural message shape the persisted-activity extraction reads
 *  (CD-1). Satisfied by `AppMessage` (whose tool calls may hide behind the
 *  variant indirection) and by the wire adapter `wireToToolSource` below (the
 *  copilot thread's `toolCallsJson`, parsed — never has variants). Structural
 *  on purpose: the extraction is a pure function over message SOURCES, not
 *  over one UI type. */
export interface AgentToolSourceMessage {
  id?: string;
  role: string;
  content: string;
  toolCalls?: ReadonlyArray<{ id: string; name: string; args?: unknown }>;
  toolCallId?: string | null;
  /** Variant indirection (AppMessage-shaped sources only). */
  variants?: ReadonlyArray<AgentToolSourceVariant>;
  selectedVariantIndex?: number | null;
}

/** The variant part of `AgentToolSourceMessage`. */
interface AgentToolSourceVariant {
  variantIndex?: number;
  isSelected?: boolean;
  toolCalls?: { id: string; name: string; args?: unknown }[];
  toolCallId?: string | null;
}

/** Selected-variant metadata is the real chat-snapshot wire shape (AppMessage
 *  sources). Some older callers/tests still provide the same fields flattened
 *  on the source message, so keep those as the first-choice compatibility
 *  source. Wire-adapter sources have no variants — the helpers degrade to the
 *  flattened fields. */
function selectedVariant(message: AgentToolSourceMessage) {
  const variants = message.variants ?? [];
  const selectedIndex = message.selectedVariantIndex;
  if (typeof selectedIndex === "number") {
    return variants.find((variant) => variant.variantIndex === selectedIndex)
      ?? variants[selectedIndex];
  }
  return variants.find((variant) => variant.isSelected);
}

function messageToolCalls(message: AgentToolSourceMessage) {
  if (message.toolCalls && message.toolCalls.length > 0) return message.toolCalls;
  return selectedVariant(message)?.toolCalls ?? [];
}

function messageToolCallId(message: AgentToolSourceMessage): string | null | undefined {
  return message.toolCallId ?? selectedVariant(message)?.toolCallId;
}

/** Rebuild a turn's activities from committed tool rows (CD-1 generalizes
 *  this from "the latest turn" to any turn slice — the message-list history
 *  renderer and the non-streaming hydration path share this one reconstruction
 *  contract). The slice's tool RESULT rows are correlated with their carrier
 *  assistant toolCall entries to recover the canonical tool name and the
 *  operation INPUT (args); when the slice contains no user row the whole slice
 *  is treated as the turn (mirroring the co-author extractor's contract).
 *
 *  Tool-row `content` on the wire is the `{toolName, output}` wrapper written
 *  by `persistTurn` (services/api …/experience-copilot-stream.ts). Legacy
 *  fixtures also feed the RAW output shape (`{target, proposed, summary}`);
 *  both are unwrapped — see `unwrapPersistedToolContent`.
 *
 *  Pure: no I/O, no React, no store reads. */
export function extractPersistedAgentActivities(
  messages: ReadonlyArray<AgentToolSourceMessage>,
): AgentToolActivity[] {
  let latestUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      latestUserIndex = i;
      break;
    }
  }

  const turnMessages = messages.slice(latestUserIndex + 1);
  // Correlate each tool RESULT with its carrier assistant toolCall entry to
  // recover both the canonical tool name and the operation INPUT (args). A
  // result without a matching call (a malformed/historical row) still renders —
  // it just carries no name/args preview.
  const toolCallInfoById = new Map<string, { name: string; args: unknown }>();
  const activities: AgentToolActivity[] = [];
  for (const message of turnMessages) {
    // Native IDs can repeat in later steps: a result belongs to the most
    // recent PRECEDING carrier, never a later call that reused its ID.
    for (const toolCall of messageToolCalls(message)) {
      toolCallInfoById.set(toolCall.id, { name: toolCall.name, args: toolCall.args });
    }
    if (message.role !== "tool") continue;
    const toolCallId = messageToolCallId(message) ?? message.id ?? "";
    const info = toolCallInfoById.get(toolCallId);
    let rawContent: unknown;
    try {
      rawContent = JSON.parse(message.content);
    } catch (error) {
      rawContent = { parseError: error instanceof Error ? error.message : String(error) };
    }
    // The real persisted shape wraps the tool output: `{toolName, output}`
    // (persistTurn). Unwrap it; a raw (unwrapped) output — the legacy fixture
    // shape — passes through unchanged.
    const { output: rawOutput, toolName: wrappedToolName } = unwrapPersistedToolContent(rawContent);
    const toolName = wrappedToolName ?? info?.name ?? "";
    const record = recordProposalWithId(rawOutput);
    if (record) {
      const id = persistedAgentActivityId(message, rawOutput);
      const projected = { ...record, id };
      activities.push({
        toolCallId: id, toolName, args: info?.args, status: "done",
        summary: id === record.id ? message.content : JSON.stringify(
          isPersistedToolResultWrapper(rawContent) ? { ...rawContent, output: projected } : projected,
        ),
      });
      continue;
    }
    // A read_skill_file result is {path, content} — NOT a proposal, so it must
    // not be flagged as an error (the proposal-schema parse below would).
    // Recognize it first so the card renders as a normal done read.
    if (toolName === "read_skill_file") {
      const read = coauthorSkillReadOutputSchema.safeParse(rawOutput);
      activities.push({
        toolCallId,
        toolName,
        args: info?.args,
        status: read.success ? "done" : "error",
        ...(read.success ? { readPath: read.data.path } : { summary: message.content }),
      });
      continue;
    }
    // A write_buffer/edit_buffer result is {target, proposed, summary} — a
    // PROPOSAL over one of the two named buffers. Parse it with the copilot
    // tool-output schema (no greetingIndex/isAdd — those are co-author-only).
    if (toolName === "write_buffer" || toolName === "edit_buffer") {
      const output = experienceCopilotToolOutputSchema.safeParse(rawOutput);
      activities.push({
        toolCallId,
        toolName,
        args: info?.args,
        status: output.success ? "done" : "error",
        ...(output.success
          ? {
              summary: output.data.summary,
              target: output.data.target,
              proposed: output.data.proposed,
            }
          : { summary: message.content }),
      });
      continue;
    }
    // A todo result is the {ok, items, activeTitle, remaining} envelope
    // (TAG-3, restored PM-7). A successful envelope carries the card payload
    // (items + the collapsed-panel summary); a failed save (ok:false) or
    // malformed shape renders as an error card with the raw content — the
    // write_buffer branch's failure shape.
    if (toolName === "todo") {
      const todo = parseTodoToolResult(rawOutput);
      activities.push({
        toolCallId,
        toolName,
        args: info?.args,
        status: todo ? "done" : "error",
        ...(todo ? { todo } : { summary: message.content }),
      });
      continue;
    }
    // A plan result is the {ok, activeTitle?, remaining?} envelope from
    // createAgentPlanTools (PM-2). The activity carries NO summary on success —
    // CopilotActivityCard labels plan cards by tool name (i18n), so the raw
    // envelope must not leak into the title. A failed save (ok:false) or a
    // malformed shape renders as an error card with the raw content — the
    // write_buffer branch's failure shape. The ok-decision mirrors the hook's
    // parseAgentPlanToolResult (apps/web/src/hooks/use-agent-plan.ts owns the
    // full parse; the store cannot import a hook module, so only the ok flag
    // is re-derived here — the controller test's live===persisted parity case
    // pins the two in agreement).
    if (toolName === "plan") {
      activities.push({
        toolCallId,
        toolName,
        args: info?.args,
        status: isPlanToolResultEnvelopeOk(rawOutput) ? "done" : "error",
        ...(isPlanToolResultEnvelopeOk(rawOutput) ? {} : { summary: message.content }),
      });
      continue;
    }
    // An ask_user row is the awaiting marker or the post-answer rewrite
    // (TAG-5): awaiting carries the question verbatim; answered/skipped carry
    // only the answer — the question/options/recommended are recovered from
    // the carrier tool-call args this extractor already correlates.
    if (toolName === "ask_user") {
      const ask = parseAgentAskState(info?.args, rawOutput);
      activities.push({
        toolCallId,
        toolName,
        args: info?.args,
        status: ask ? "done" : "error",
        ...(ask ? { ask } : { summary: message.content }),
      });
      continue;
    }
    // A permission-family row (`read_message_prompt` or the Director's
    // `request_message_swipe`, DMT-31) is the awaiting marker or the
    // post-decision rewrite (SC-23e): decoded by THE ONE shared decoder
    // (packages/api-contracts agent-permission-state.ts) that the live SSE
    // path uses, so history and live project field-for-field identically and
    // the `kind` comes from the TOOL NAME alone — never from payload fields.
    // Awaiting carries everything the card renders (for a swipe, the proposed
    // instruction in full); granted carries the receipt (the FINAL approved
    // instruction); denied carries only the status. Anything else is a
    // malformed row (error card with the raw content).
    if (isAgentPermissionToolName(toolName)) {
      const permission = decodeAgentPermissionState(toolName, rawOutput);
      activities.push({
        toolCallId,
        toolName,
        args: info?.args,
        status: permission ? "done" : "error",
        ...(permission ? { permission } : { summary: message.content }),
      });
      continue;
    }
    // run_test / run_simulate / suggest_visual_binding — non-proposal results
    // (informational digests that never enter proposal aggregation). Render a
    // graceful done-with-raw-content card.
    activities.push({
      toolCallId,
      toolName,
      args: info?.args,
      status: "done",
      summary: message.content,
    });
  }
  return activities;
}

/** The `{toolName, output}` wrapper `persistTurn` serializes into tool-row
 *  `content`. Structural (no zod): the wrapper predates any schema and only
 *  this shape matters for unwrapping. */
interface PersistedToolResultWrapper {
  toolName: unknown;
  output: unknown;
}

function isPersistedToolResultWrapper(value: unknown): value is PersistedToolResultWrapper {
  return typeof value === "object" && value !== null && "toolName" in value && "output" in value;
}

/** Unwrap the persisted `{toolName, output}` wrapper around a tool result
 *  payload. A value that is not the wrapper (the legacy raw-output fixture
 *  shape, or a JSON parse-error object) passes through as-is with no name. */
function unwrapPersistedToolContent(rawContent: unknown): { output: unknown; toolName?: string } {
  if (isPersistedToolResultWrapper(rawContent)) {
    return {
      output: rawContent.output,
      ...(typeof rawContent.toolName === "string" ? { toolName: rawContent.toolName } : {}),
    };
  }
  return { output: rawContent };
}

/** Record review references are logical activity IDs, NOT provider IDs. */
function recordProposalWithId(output: unknown): RecordProposal | null {
  return isRecordProposal(output) && typeof output.id === "string" && output.id.length > 0 ? output : null;
}

function recordProposalContent(content: string): RecordProposal | null {
  try {
    return recordProposalWithId(unwrapPersistedToolContent(JSON.parse(content)).output);
  } catch {
    return null;
  }
}

/** ONE identity rule for extraction and the AFP anchor lookup. Legacy
 * proposals copied a provider ID; their persisted primary key disambiguates
 * them without rewriting saved JSON. New review IDs survive live/history. */
export function persistedAgentActivityId(message: AgentToolSourceMessage, output?: unknown): string {
  const nativeId = messageToolCallId(message) ?? message.id ?? "";
  const proposal = output === undefined ? recordProposalContent(message.content) : recordProposalWithId(output);
  if (!proposal) return nativeId;
  return proposal.id === nativeId && message.id ? message.id : proposal.id;
}

/** Structural read of a record field as a string (undefined when absent or
 *  not a string) — shared by the todo/ask parsers below. */
function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === "string" ? value : undefined;
}

/** Structural read of a record field as a string array (undefined when absent
 *  or not an every-string array). */
function readStringArray(source: Record<string, unknown>, key: string): string[] | undefined {
  const value = source[key];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) return undefined;
  return value;
}

/** Structural success check for a `plan` tool-result envelope — the persisted
 *  twin of the hook's `parseAgentPlanToolResult` ok decision (see the plan
 *  branch in `extractPersistedAgentActivities` for why it is a
 *  twin, not an import). Pure. */
function isPlanToolResultEnvelopeOk(output: unknown): boolean {
  return typeof output === "object" && output !== null && (output as Record<string, unknown>).ok === true;
}

/** Parse a `todo` tool-call's STREAMED ARGS into the live todo list (TAG-7
 *  live-preview path, restored PM-7). The tool input is an OBJECT
 *  `{items: [...]}` (the 2026-08-21 incident fix — a bare-array root made
 *  models emit `{}` and fail validation wholesale; object roots are what
 *  tool-calling arguments are). Partial streaming args (items not yet
 *  complete) fail parse → null, which the caller silently skips: the
 *  tool-result envelope is the fallback path. Pure. */
export function parseTodoToolArgs(args: unknown): CopilotTodoItem[] | null {
  if (typeof args !== "object" || args === null) return null;
  const items = (args as Record<string, unknown>).items;
  const parsed = copilotTodoListSchema.safeParse(items);
  return parsed.success ? parsed.data : null;
}

/** Parse a `todo` tool-result envelope (TAG-7, restored PM-7) into the activity
 *  card payload. Accepts ONLY the success shape (`ok: true` + a
 *  contract-valid item list); a failed save (`ok: false, error`) or anything
 *  malformed returns null — the caller renders the error-card branch, exactly
 *  like a write_buffer whose proposal fails to parse. `remaining`/
 *  `activeTitle` are recomputed from the items when the envelope omits them,
 *  so a same-shape envelope through either path yields the identical payload.
 *  Pure. */
export function parseTodoToolResult(output: unknown): AgentTodoActivityResult | null {
  if (typeof output !== "object" || output === null) return null;
  const record = output as Record<string, unknown>;
  if (record.ok !== true) return null;
  const items = copilotTodoListSchema.safeParse(record.items);
  if (!items.success) return null;
  const remainingFromEnvelope = record.remaining;
  const remaining = typeof remainingFromEnvelope === "number" && Number.isInteger(remainingFromEnvelope) && remainingFromEnvelope >= 0
    ? remainingFromEnvelope
    : items.data.filter((item) => item.status === "pending" || item.status === "active").length;
  const activeTitle = readString(record, "activeTitle")
    ?? items.data.find((item) => item.status === "active")?.title;
  return {
    items: items.data,
    remaining,
    ...(activeTitle !== undefined ? { activeTitle } : {}),
  };
}

/** Parse an `ask_user` tool-call's state (TAG-7) from the carrier args plus
 *  the tool-result output. The output carries the STATUS: the awaiting marker
 *  (`{status:"awaiting_answer", question, options?, recommended?}` — the
 *  question echoed verbatim) or the post-answer rewrites
 *  (`{status:"answered", answer}` / `{status:"skipped"}` — no question: it
 *  lives only in the carrier args). Anything else → null (error card).
 *  BOTH extraction paths (live SSE + persisted rows) call this one function,
 *  which is what makes their payloads field-for-field identical. Pure. */
export function parseAgentAskState(args: unknown, output: unknown): AgentAskState | null {
  if (typeof output !== "object" || output === null) return null;
  const out = output as Record<string, unknown>;
  const argsRecord = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
  // options/recommended prefer the output's verbatim echo (awaiting), falling
  // back to the carrier args (answered/skipped rewrites carry neither).
  const options = readStringArray(out, "options") ?? readStringArray(argsRecord, "options");
  const recommended = readString(out, "recommended") ?? readString(argsRecord, "recommended");
  if (out.status === "awaiting_answer") {
    const question = readString(out, "question") ?? readString(argsRecord, "question");
    if (question === undefined || question === "") return null;
    return {
      question,
      ...(options !== undefined ? { options } : {}),
      ...(recommended !== undefined ? { recommended } : {}),
      status: "awaiting_answer",
    };
  }
  if (out.status === "answered") {
    const answer = readString(out, "answer");
    if (answer === undefined) return null;
    return {
      question: readString(argsRecord, "question") ?? "",
      ...(options !== undefined ? { options } : {}),
      ...(recommended !== undefined ? { recommended } : {}),
      status: "answered",
      answer,
    };
  }
  if (out.status === "skipped") {
    return {
      question: readString(argsRecord, "question") ?? "",
      ...(options !== undefined ? { options } : {}),
      ...(recommended !== undefined ? { recommended } : {}),
      status: "skipped",
    };
  }
  return null;
}

/** One historical turn's audit cards for the chat-history renderer (CD-1).
 *  `placement` is relative to the anchor FLOW message (user/assistant — tool
 *  rows are not rendered): `"before"` renders the cards above the turn's final
 *  assistant reply (matching the live turn shell's card-above-reply order);
 *  `"after"` handles a turn that ended with no assistant text (e.g. failed
 *  mid-tools) by attaching the cards below the turn's user bubble. */
export interface HistoricalAgentTurnActivities {
  anchorId: string;
  placement: "before" | "after";
  activities: AgentToolActivity[];
}

/** Adapter: the copilot wire message → the structural extraction source. The
 *  wire carries tool calls as `toolCallsJson` (a `[{type: "tool-call",
 *  toolCallId, toolName, input}]` array serialized by `persistTurn`), which is
 *  mapped to the flattened `{id, name, args}` shape the extractor correlates.
 *  Invalid JSON degrades to no tool calls (the tool rows still render, just
 *  without name/args recovery — mirroring a missing carrier assistant row). */
export function wireToToolSource(message: ExperienceCopilotMessageWire): AgentToolSourceMessage {
  let toolCalls: { id: string; name: string; args?: unknown }[] | undefined;
  if (message.toolCallsJson) {
    try {
      const parsed: unknown = JSON.parse(message.toolCallsJson);
      if (Array.isArray(parsed)) {
        toolCalls = parsed.flatMap((entry) => {
          if (typeof entry !== "object" || entry === null) return [];
          const e = entry as Record<string, unknown>;
          const id = typeof e.toolCallId === "string" ? e.toolCallId : undefined;
          const name = typeof e.toolName === "string" ? e.toolName : undefined;
          if (id === undefined || name === undefined) return [];
          return [{ id, name, args: e.input }];
        });
        if (toolCalls.length === 0) toolCalls = undefined;
      }
    } catch {
      // Invalid toolCallsJson — degrade to no carrier info (documented above).
    }
  }
  return {
    ...(message.id ? { id: message.id } : {}),
    role: message.role,
    content: message.content,
    ...(toolCalls ? { toolCalls } : {}),
    ...(message.toolCallId != null ? { toolCallId: message.toolCallId } : {}),
  };
}

/** Rebuild EVERY turn's audit activities from a thread's persisted wire
 *  messages (CD-1): history cards persist visually instead of being dropped
 *  when a new turn starts. One entry per turn that produced ≥1 tool activity;
 *  turns are delimited by user rows (a leading segment before the first user
 *  row is treated as its own turn, defensive against manual DB edits).
 *  Excludes nothing — deduping against the LIVE turn store (which holds the
 *  still-unreviewed latest turn after settle+refetch) is the caller's job, by
 *  `toolCallId` (the live block renders those cards below the list instead).
 *
 *  Pure: no I/O, no React, no store reads. */
export function extractHistoricalTurnActivities(
  messages: ReadonlyArray<ExperienceCopilotMessageWire>,
): HistoricalAgentTurnActivities[] {
  const turns: ExperienceCopilotMessageWire[][] = [];
  let current: ExperienceCopilotMessageWire[] = [];
  for (const message of messages) {
    if (message.role === "user" && current.length > 0) {
      turns.push(current);
      current = [];
    }
    current.push(message);
  }
  if (current.length > 0) turns.push(current);

  const out: HistoricalAgentTurnActivities[] = [];
  for (const turn of turns) {
    const activities = extractPersistedAgentActivities(turn.map(wireToToolSource));
    if (activities.length === 0) continue;
    // Anchor on the turn's LAST flow (rendered) message: the final assistant
    // reply when present, else the user bubble (cards render after it).
    let anchor: ExperienceCopilotMessageWire | undefined;
    for (let i = turn.length - 1; i >= 0; i--) {
      const role = turn[i]!.role;
      if (role === "user" || role === "assistant") {
        anchor = turn[i];
        break;
      }
    }
    if (!anchor) continue; // No renderable position — nothing to anchor to.
    out.push({
      anchorId: anchor.id,
      placement: anchor.role === "assistant" ? "before" : "after",
      activities,
    });
  }
  return out;
}

interface AgentTurnState {
  turnsByThread: Record<string, AgentToolActivity[]>;
  /** TF-4: ordered arrival feed per thread (text segments + activity refs). */
  feedByThread: Record<string, AgentFeedEntry[]>;
  /** TAG-7 (restored PM-7): session-scoped live todo checklist state per
   *  thread (mirrors the backend thread row's `todo_json`; see the header
   *  lifecycle note). */
  todoByThread: Record<string, CopilotTodoItem[]>;
  /** Merge native placeholders; finalized record reviews use their own IDs. */
  upsertActivity: (kind: AgentKind, threadId: string, activity: AgentToolActivity) => void;
  /** 2026-11 remount-resurrection guard: patch ONE live activity's cached
   *  record-proposal payload to the server's final row (Accept/Reject/409).
   * Surgical on purpose — clearTurn would also drop a still-streaming
   * turn's feed. A foreign toolCallId is a no-op. */
  resolveProposalActivity: (
    kind: AgentKind,
    threadId: string,
    toolCallId: string,
    proposal: RecordProposal,
  ) => void;
  /** Drop the active turn's activities for a thread (turn start / switch / Apply / Reject). */
  clearTurn: (kind: AgentKind, threadId: string) => void;
  /** Drop all ephemeral state for a deleted thread (activities, feed, and todo). */
  clearThread: (kind: AgentKind, threadId: string) => void;
  /** Read the activities for a thread (empty array if none). */
  getActivities: (kind: AgentKind, threadId: string) => AgentToolActivity[];
  /** TAG-7 (restored PM-7): full-rewrite replace of a thread's live todo
   *  checklist state (the newest `todo` call's list IS the state —
   *  Cline-style). The items are shallow-copied to detach them from the
   *  caller's parsed-JSON reference. */
  setTodo: (kind: AgentKind, threadId: string, items: readonly CopilotTodoItem[]) => void;
  /** TAG-7 (restored PM-7): read a thread's live todo checklist state (empty
   *  array if none). */
  getTodo: (kind: AgentKind, threadId: string) => CopilotTodoItem[];
  /** TF-4: append a text delta into the OPEN text segment (or open one). */
  appendTextDelta: (kind: AgentKind, threadId: string, delta: string) => void;
  /** TF-4: close the OPEN text segment (noop when none is open). */
  closeTextSegment: (kind: AgentKind, threadId: string) => void;
  /** TF-4: append an activity ref (idempotent per toolCallId). */
  appendActivityRef: (kind: AgentKind, threadId: string, toolCallId: string) => void;
}

// TF-4: monotonic feed text-segment id. Never reset (clearTurn drops the
// entries, not the counter) so ids stay unique within any rendered list.
let nextFeedTextId = 1;

export const useAgentTurnStore = create<AgentTurnState>((set, get) => ({
  turnsByThread: {},
  feedByThread: {},
  todoByThread: {},
  upsertActivity: (kind, threadId, activity) => {
    const key = agentThreadKey(kind, threadId);
    set((s) => {
      const list = s.turnsByThread[key] ?? [];
      const proposal = activity.status === "done" && activity.summary ? recordProposalContent(activity.summary) : null;
      const id = proposal?.id ?? activity.toolCallId;
      let idx = list.findIndex((a) => a.toolCallId === id);
      if (idx === -1) idx = list.findIndex((a) => a.toolCallId === activity.toolCallId);
      const previous = idx < 0 ? null : recordProposalContent(list[idx]!.summary ?? "");
      const settled = previous?.id === id && (previous.status === "applied" || previous.status === "rejected");
      const merged = { ...(idx < 0 ? {} : list[idx]), ...activity, toolCallId: id,
        ...(settled ? { summary: list[idx]!.summary } : {}),
      };
      const next = idx === -1 ? [...list, merged] : list.flatMap((a, i) =>
        i === idx ? [merged] : id !== activity.toolCallId && a.toolCallId === activity.toolCallId ? [] : [a]);
      const feed = s.feedByThread[key];
      if (id === activity.toolCallId || feed === undefined) return { turnsByThread: { ...s.turnsByThread, [key]: next } };
      // Callbacks append the native ref BEFORE upsert. Move it in place,
      // removing replay duplicates without moving text or sibling reviews.
      const seen = new Set<string>();
      const nextFeed = feed.map((entry) => entry.kind === "activity" && entry.id === activity.toolCallId
        ? { ...entry, id } : entry).filter((entry) => {
          if (entry.kind !== "activity") return true;
          if (seen.has(entry.id)) return false;
          seen.add(entry.id);
          return true;
        });
      return { turnsByThread: { ...s.turnsByThread, [key]: next }, feedByThread: { ...s.feedByThread, [key]: nextFeed } };
    });
    // ER-10 wires draft persistence (experience-copilot-draft.ts) — not yet available.
  },
  clearTurn: (kind, threadId) => {
    const key = agentThreadKey(kind, threadId);
    set((s) => {
      const hasActivities = s.turnsByThread[key] !== undefined;
      const hasFeed = s.feedByThread[key] !== undefined;
      if (!hasActivities && !hasFeed) return s;
      const nextActivities = { ...s.turnsByThread };
      delete nextActivities[key];
      const nextFeed = { ...s.feedByThread };
      delete nextFeed[key];
      return { turnsByThread: nextActivities, feedByThread: nextFeed };
    });
    // ER-10 wires draft persistence (experience-copilot-draft.ts) — not yet available.
  },
  clearThread: (kind, threadId) => {
    const key = agentThreadKey(kind, threadId);
    set((s) => {
      const hasActivities = s.turnsByThread[key] !== undefined;
      const hasFeed = s.feedByThread[key] !== undefined;
      const hasTodo = s.todoByThread[key] !== undefined;
      if (!hasActivities && !hasFeed && !hasTodo) return s;
      const nextActivities = { ...s.turnsByThread };
      delete nextActivities[key];
      const nextFeed = { ...s.feedByThread };
      delete nextFeed[key];
      const nextTodo = { ...s.todoByThread };
      delete nextTodo[key];
      return { turnsByThread: nextActivities, feedByThread: nextFeed, todoByThread: nextTodo };
    });
  },
  resolveProposalActivity: (kind, threadId, toolCallId, proposal) => {
    const key = agentThreadKey(kind, threadId);
    set((s) => {
      const list = s.turnsByThread[key];
      if (list === undefined) return s;
      const idx = list.findIndex((a) => a.toolCallId === toolCallId);
      if (idx === -1) return s;
      // The summary becomes the RAW resolved-proposal JSON — the same shape
      // the live fallback branch stores (summarizeToolOutput of the output)
      // and the shape parseAgentToolOutput passes through unwrapped, so the
      // remounted card reads the final status exactly like the refetched
      // history row would.
      const patched = list.map((a, i) =>
        i === idx ? { ...a, summary: JSON.stringify(proposal) } : a,
      );
      return { turnsByThread: { ...s.turnsByThread, [key]: patched } };
    });
  },
  getActivities: (kind, threadId) => get().turnsByThread[agentThreadKey(kind, threadId)] ?? [],
  setTodo: (kind, threadId, items) => {
    const key = agentThreadKey(kind, threadId);
    set((s) => ({ todoByThread: { ...s.todoByThread, [key]: [...items] } }));
  },
  getTodo: (kind, threadId) => get().todoByThread[agentThreadKey(kind, threadId)] ?? [],
  appendTextDelta: (kind, threadId, delta) => {
    if (delta === "") return;
    const key = agentThreadKey(kind, threadId);
    set((s) => {
      const feed = s.feedByThread[key] ?? [];
      const last = feed[feed.length - 1];
      if (last !== undefined && last.kind === "text" && !last.closed) {
        const nextEntry: AgentFeedEntry = { ...last, text: last.text + delta };
        const nextFeed = [...feed.slice(0, -1), nextEntry];
        return { feedByThread: { ...s.feedByThread, [key]: nextFeed } };
      }
      const entry: AgentFeedEntry = {
        kind: "text",
        id: `text-${nextFeedTextId++}`,
        text: delta,
        closed: false,
      };
      return { feedByThread: { ...s.feedByThread, [key]: [...feed, entry] } };
    });
  },
  closeTextSegment: (kind, threadId) => {
    const key = agentThreadKey(kind, threadId);
    set((s) => {
      const feed = s.feedByThread[key] ?? [];
      const last = feed[feed.length - 1];
      if (last === undefined || last.kind !== "text" || last.closed) return s;
      const nextEntry: AgentFeedEntry = { ...last, closed: true };
      const nextFeed = [...feed.slice(0, -1), nextEntry];
      return { feedByThread: { ...s.feedByThread, [key]: nextFeed } };
    });
  },
  appendActivityRef: (kind, threadId, toolCallId) => {
    const key = agentThreadKey(kind, threadId);
    set((s) => {
      const feed = s.feedByThread[key] ?? [];
      if (feed.some((e) => e.kind === "activity" && e.id === toolCallId)) return s;
      const entry: AgentFeedEntry = { kind: "activity", id: toolCallId };
      return { feedByThread: { ...s.feedByThread, [key]: [...feed, entry] } };
    });
  },
}));

// Debug helper — mirrors the window.__ exposure pattern in chat-store /
// snapshot-store. Lets a live Playwright session (or the dev console) read the
// ephemeral turn store to diagnose "diffs not showing": if the accordion
// in the chat bubble AND the reviewing overlay are BOTH empty, the activity
// never reached this store (SSE/tool-result not parsed, or cleared), which
// localizes the bug above the render layer.
if (typeof window !== "undefined") {
  window.__useAgentTurnStore = useAgentTurnStore;
}
