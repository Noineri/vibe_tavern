import { create } from "zustand";
import { coauthorToolOutputSchema, coauthorSkillReadOutputSchema, coauthorLoreBundleOutputSchema, coauthorTrackerTemplateOutputSchema, coauthorSearchOutputSchema, coauthorContextReadOutputSchema, type CoauthorCardBaseline, type CoauthorTarget, type CoauthorLoreBundle, type CoauthorTrackerTemplateOutput, type ContextSearchResultItem } from "@vibe-tavern/api-contracts";
import type { AppMessage } from "../api/types.js";

/**
 * Co-Author turn store (CA-9.2) — ephemeral, per-chat accumulation of the
 * active co-author turn's tool calls, fed by the tool SSE events parsed in
 * `sse-parser.ts` (CA-9.1) and wired in `use-chat-controller.executeStreamAction`.
 *
 * WHY A SEPARATE STORE (not chat-store generation state): live tool events
 * arrive before their assistant/tool message rows are committed, while the
 * Reviewing overlay needs a stable turn-scoped proposal throughout generation
 * and after the turn-end snapshot refresh. Committed snapshots now persist the
 * assistant tool calls and tool-result rows (and hydrate this same store on the
 * non-streaming path), but keeping the live accumulation outside snapshot-store
 * still prevents a refresh from interrupting in-flight activity and gives CA-11
 * one provider-neutral Apply source.
 *
 * Lifecycle: keyed by chatId; turn start clears only this projection, not the
 * server review. BR-4d restores canonical reviews on entry/settlement and owns
 * explicit Apply/Reject deletion. Chat switches retain this per-chat memory.
 */

/** Lifecycle of a single tool call within a co-author turn. */
export type CoauthorToolStatus = "streaming" | "done" | "error";

/**
 * One tool call's accumulated state. The `tool-result` event finalizes the
 * entry with the proposal fields (summary/proposed/target/...); earlier events
 * (tool-call/tool-input-start) populate a `streaming` placeholder so the card
 * can render "AI is editing…" while args stream.
 */
export interface CoauthorToolActivity {
  toolCallId: string;
  toolName: string;
  status: CoauthorToolStatus;
  /** Opaque tool-call args — the operation INPUT (edits / content / profileMd /
   * index+content for greetings). Captured from the streaming `onToolCall` event
   * and from the persisted assistant `toolCalls` entry on reload, so a later
   * operation card (CED-6) can render a scoped SEARCH/REPLACE or section-write
   * preview instead of only the cumulative `proposed`. `undefined` for
   * historical rows whose carrier assistant call is missing. */
  args?: unknown;
  /** From CoauthorToolOutput — populated on tool-result. */
  summary?: string;
  target?: CoauthorTarget;
  proposed?: string;
  greetingIndex?: number;
  isAdd?: boolean;
  /** CTX-S6: present iff this is a `read_skill_file` activity (the model read a
   *  skill file on demand). Read activities carry NO `target`/`proposed`, so
   *  they never enter proposal aggregation and are not persisted as drafts —
   *  they render only as glanceable tool activity (the path read). */
  readPath?: string;
  /** CTX-L3: present iff this is a `lore_bundle` activity. The complete
   *  cumulative lore draft (every lorebook + entry proposed this turn so far).
   *  A lore activity carries NO `target`/`proposed` (those are profile/greeting
   *  arms); aggregation routes on `loreBundle` instead, taking the latest
   *  cumulative graph. Rendered as the structured lore review surface. */
  loreBundle?: CoauthorLoreBundle;
  /** CT-7b: present iff this is a `set_tracker_template` proposal. */
  trackerTemplate?: CoauthorTrackerTemplateOutput["trackerTemplate"];
  /** Field-baseline Apply (owner decision 2026-12-23, the same rule the lore
   *  draft follows): the digests of the card the co-author's turn started
   *  from, attached server-side to every proposal-carrying tool result. The
   *  proposal keeps it and hands it back in the Apply request's
   *  `cardBaseline`, where Apply writes only the fields the proposal changed
   *  and refuses a field changed on both sides. Present on the
   *  profile/greeting and tracker-template arms; a lore activity carries none
   *  (the lore bundle has its own baselines inside its nodes). Absent on a
   *  proposal saved before the decision — the Apply request carries none too,
   *  exactly as before. */
  cardBaseline?: CoauthorCardBaseline;
  /** CE-D2: present iff this is a `search_context` activity (the model ran an
   *  indexed library search). A read — carries NO `target`/`proposed`, never
   *  enters proposal aggregation or draft persistence; renders as the search
   *  card (query + located item locators). Only the RESULT rows live here —
   *  the query label is derived by the card from `args` (single narrowing
   *  point, mirroring every other tool's operation preview). */
  search?: { results: ContextSearchResultItem[] };
  /** CE-D2: present iff this is a `read_context_item` activity (the model read
   *  the full content of one entity located via search). The body is NOT
   *  carried (it can be large) — only the locator for the card label. */
  contextRead?: { type: string; title: string };
}

/** Selected-variant metadata is the real chat-snapshot wire shape. Some older
 * callers/tests still provide the same fields flattened on AppMessage, so keep
 * those as the first-choice compatibility source. */
function selectedVariant(message: AppMessage) {
  // `variants` is required on the current AppMessage wire type, but legacy
  // snapshots and lightweight callers may omit it; keep extraction total.
  const variants = message.variants ?? [];
  const selectedIndex = message.selectedVariantIndex;
  if (typeof selectedIndex === "number") {
    return variants.find((variant) => variant.variantIndex === selectedIndex)
      ?? variants[selectedIndex];
  }
  return variants.find((variant) => variant.isSelected);
}

function messageToolCalls(message: AppMessage) {
  if (message.toolCalls && message.toolCalls.length > 0) return message.toolCalls;
  return selectedVariant(message)?.toolCalls ?? [];
}

function messageToolCallId(message: AppMessage): string | null | undefined {
  return message.toolCallId ?? selectedVariant(message)?.toolCallId;
}

/**
 * Rebuild the latest turn's proposals from a committed non-streaming response.
 * Streaming turns fill the same store incrementally through SSE callbacks;
 * non-streaming turns only expose tool results after snapshot commit.
 */
export function extractPersistedCoauthorActivities(
  messages: ReadonlyArray<AppMessage>,
): CoauthorToolActivity[] {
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
  for (const message of turnMessages) {
    for (const toolCall of messageToolCalls(message)) {
      // Legacy alias: `edit_profile` was renamed to `write_profile` (whole-
      // document write). Historical committed turns still carry the old name;
      // normalize on reload so the activity store always reflects the canonical
      // tool name the current label/render map expects.
      const name = toolCall.name === "edit_profile" ? "write_profile" : toolCall.name;
      toolCallInfoById.set(toolCall.id, { name, args: toolCall.args });
    }
  }

  const activities: CoauthorToolActivity[] = [];
  for (const message of turnMessages) {
    if (message.role !== "tool") continue;
    const toolCallId = messageToolCallId(message) ?? message.id;
    const info = toolCallInfoById.get(toolCallId);
    let rawOutput: unknown;
    try {
      rawOutput = JSON.parse(message.content);
    } catch (error) {
      rawOutput = { parseError: error instanceof Error ? error.message : String(error) };
    }
    // CTX-S6: a read_skill_file result is {path, content} — NOT a proposal, so
    // it must not be flagged as an error (the proposal-schema parse below
    // would). Recognize it first so the card renders as a normal done read.
    if (info?.name === "read_skill_file") {
      const read = coauthorSkillReadOutputSchema.safeParse(rawOutput);
      activities.push({
        toolCallId,
        toolName: info.name,
        args: info.args,
        status: read.success ? "done" : "error",
        ...(read.success ? { readPath: read.data.path } : { summary: message.content }),
      });
      continue;
    }
    // CTX-L3/CE-B1: a lore_bundle is a distinct proposal arm. Its wire
    // discriminator, rather than a parallel tool-name list, recognizes every
    // current and future lore tool before the profile/greeting parse.
    const lore = coauthorLoreBundleOutputSchema.safeParse(rawOutput);
    if (lore.success) {
      activities.push({
        toolCallId,
        toolName: info?.name ?? "",
        args: info?.args,
        status: "done",
        summary: lore.data.summary,
        loreBundle: lore.data.bundle,
      });
      continue;
    }
    // CT-7b: `set_tracker_template` produces a structured proposal rather than
    // the profile/greeting string shape. Recognize its canonical output before
    // the generic proposal parser so persisted review rows remain actionable.
    if (info?.name === "set_tracker_template") {
      const trackerTemplate = coauthorTrackerTemplateOutputSchema.safeParse(rawOutput);
      activities.push({
        toolCallId,
        toolName: info.name,
        args: info.args,
        status: trackerTemplate.success ? "done" : "error",
        ...(trackerTemplate.success
          ? {
              summary: trackerTemplate.data.summary,
              trackerTemplate: trackerTemplate.data.trackerTemplate,
              ...(trackerTemplate.data.cardBaseline ? { cardBaseline: trackerTemplate.data.cardBaseline } : {}),
            }
          : { summary: message.content }),
      });
      continue;
    }
    // CE-D2: a search_context result is {results: [...locator rows]} — NOT a
    // proposal, so the proposal-schema parse below would flag it an error (the
    // reported bug: a SUCCESSFUL search rendered as a red error card).
    // Recognize it first so the card renders as a done search. The query label
    // is derived by the card from the persisted tool-call args.
    if (info?.name === "search_context") {
      const search = coauthorSearchOutputSchema.safeParse(rawOutput);
      activities.push({
        toolCallId,
        toolName: info.name,
        args: info.args,
        status: search.success ? "done" : "error",
        ...(search.success ? { search: { results: search.data.results } } : { summary: message.content }),
      });
      continue;
    }
    // CE-D2: a read_context_item result is {type,id,title,content} — a READ of
    // one located entity, not a proposal. The body is intentionally dropped
    // here (large); only the locator reaches the card, mirroring the
    // read_skill_file precedent.
    if (info?.name === "read_context_item") {
      const ctxRead = coauthorContextReadOutputSchema.safeParse(rawOutput);
      activities.push({
        toolCallId,
        toolName: info.name,
        args: info.args,
        status: ctxRead.success ? "done" : "error",
        ...(ctxRead.success ? { contextRead: { type: ctxRead.data.type, title: ctxRead.data.title } } : { summary: message.content }),
      });
      continue;
    }
    const output = coauthorToolOutputSchema.safeParse(rawOutput);
    activities.push({
      toolCallId,
      toolName: info?.name ?? "",
      args: info?.args,
      status: output.success ? "done" : "error",
      ...(output.success
        ? {
            summary: output.data.summary,
            target: output.data.target,
            proposed: output.data.proposed,
            greetingIndex: output.data.greetingIndex,
            isAdd: output.data.isAdd,
            // The card baseline rides the proposal back to the Apply request
            // (absent on a pre-decision result — the request carries none too).
            ...(output.data.cardBaseline ? { cardBaseline: output.data.cardBaseline } : {}),
          }
        : { summary: message.content }),
    });
  }
  return activities;
}

interface CoauthorTurnState {
  turnsByChat: Record<string, CoauthorToolActivity[]>;
  /** Insert or merge (by toolCallId) an activity for a chat. */
  upsertActivity: (chatId: string, activity: CoauthorToolActivity) => void;
  /** Drop only the local projection (turn start or confirmed review resolution). */
  clearTurn: (chatId: string) => void;
  /** Read the activities for a chat (empty array if none). */
  getActivities: (chatId: string) => CoauthorToolActivity[];
}

export const useCoauthorTurnStore = create<CoauthorTurnState>((set, get) => ({
  turnsByChat: {},
  upsertActivity: (chatId, activity) => {
    set((s) => {
      const list = s.turnsByChat[chatId] ?? [];
      const idx = list.findIndex((a) => a.toolCallId === activity.toolCallId);
      // Merge by index so a streaming placeholder is finalized in place by the
      // later tool-result event (preserves order; later fields win on conflict).
      const next =
        idx === -1
          ? [...list, activity]
          : list.map((a, i) => (i === idx ? { ...a, ...activity } : a));
      return { turnsByChat: { ...s.turnsByChat, [chatId]: next } };
    });
  },
  clearTurn: (chatId) => {
    set((s) => {
      if (!s.turnsByChat[chatId]) return s;
      const next = { ...s.turnsByChat };
      delete next[chatId];
      return { turnsByChat: next };
    });
  },
  getActivities: (chatId) => get().turnsByChat[chatId] ?? [],
}));

// Debug helper — mirrors the window.__ exposure pattern in chat-store /
// snapshot-store. Lets a live Playwright session (or the dev console) read the
// ephemeral turn store to diagnose "diffs not showing": if the accordion
// in the chat bubble AND the reviewing overlay are BOTH empty, the activity
// never reached this store (SSE/tool-result not parsed, or cleared), which
// localizes the bug above the render layer.
if (typeof window !== "undefined") {
  window.__useCoauthorTurnStore = useCoauthorTurnStore;
}
