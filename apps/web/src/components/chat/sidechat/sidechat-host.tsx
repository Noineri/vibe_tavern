/**
 * The `sidechat-ooc` agent host (SIDECHAT_PLAN, Wave 4 / SC-13b) — the
 * out-of-character discussion beside an RP chat as the THIRD registered host
 * of the generic `AgentShell`, and the FIRST chat-owned one (module-load
 * registration, like `script-agent-host.tsx`; SC-14's panel imports this
 * module for the descriptor and the owner selector).
 *
 * Everything the shell deliberately does not know lives here: the chat+branch
 * owner (the snapshot store's active chat + active branch), the transport
 * (the experience client's thread-keyed members — the server dispatches the
 * thread routes by the thread's kind — composed with the SC-0c chat client's
 * owner-keyed members), the branch plan owner, the chat profile assignment,
 * the kind's tool toggles (six since SC-23e), the RP-model default binding,
 * the five meter
 * segment labels, and the search/read tool captions.
 *
 * Chat-only host: no `renderEditorPane` (the shell renders the mini-app
 * assistant's chat pane); the objective proposal card (SC-13c) renders
 * `recordType: "objective"`, the AS-5 fallback covers every other type.
 */
import { DIRECTOR_MESSAGE_RECORD_TYPES, SIDECHAT_OOC_TOOL_KEYS } from "@vibe-tavern/api-contracts";
import type { AgentThreadOwner } from "@vibe-tavern/domain";
import { agentThreadRuns } from "../../../api/agent-run-api.js";
import { captureSidechatQuoteDestination, openSidechatAgent, ownsQuoteDestination, registerSidechatComposerDraft, selectSidechatOwner } from "../../../lib/agent-host-navigation.js";
import { createAgentComposerDispatch } from "../../../lib/agent-composer-dispatch.js";
import { validateSidechatQuoteContent } from "../../../lib/sidechat-quote.js";
import { getT } from "../../../i18n/locale-helpers.js";
import {
  chatOwnerTriple,
  agentOwnerKey,
  registerAgentHost,
  type AgentComposerContentAdapter,
  type AgentComposerContentCallbacks,
  type AgentComposerContentRefusal,
  type AgentDefaultModelContext,
  type AgentHostContext,
  type AgentPlanOwnerContext,
} from "../../../lib/agent-host-registry.js";
import type { AgentToolActivity } from "../../../stores/agent-turn-store.js";
import { parseAgentToolOutput } from "../../../lib/agent-tool-output.js";
import {
  activateExperienceCopilotSession,
  answerCopilotAsk,
  deleteCopilotTurn,
  editCopilotMessage,
  listExperienceCopilotMessages,
  renameExperienceCopilotSession,
  setExperienceCopilotContextLinks,
  streamExperienceCopilot,
} from "../../../api/experience-copilot-api.js";
import {
  deleteAgentChatSession,
  getAgentChatActive,
  listAgentChatSessions,
  listAgentThreadEvents,
  startAgentChatSession,
} from "../../../api/agent-chat-api.js";
import { getAgentEventDetail, getAgentFeedPage } from "../../../api/agent-feed-api.js";
import { getSidechatSearchPage } from "../../../api/sidechat-search-api.js";
import { SIDECHAT_AGENT_KIND } from "../../../api/agent-kind-served-modes.js";
import { useChatStore } from "../../../stores/chat-store.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { useSidechatQuoteStore, type SidechatQuoteRefusalReason } from "../../../stores/sidechat-quote-store.js";
import { useSidechatMobileStore } from "../../../stores/sidechat-mobile-store.js";
import {
  readPendingVariantAttachments,
  useSidechatVariantAttachmentsStore,
} from "../../../stores/sidechat-variant-attachments-store.js";
import { Icons } from "../../shared/icons.js";
import { ObjectiveProposalCard } from "./ObjectiveProposalCard.js";
import { DirectorMessageProposalCard } from "./director-message-proposal-card.js";
import { STORY_PLAN_RECORD_TYPE, StoryPlanProposalCard } from "./StoryPlanProposalCard.js";
import { TRACKER_SCENE_RECORD_TYPE, TrackerSceneProposalCard } from "./TrackerSceneProposalCard.js";
import { STORY_DECK_RECORD_TYPE, StoryDeckProposalCard } from "./StoryDeckProposalCard.js";
import { SidechatVariantChips } from "./SidechatVariantChips.js";
import { SidechatQuoteDrafts } from "../../shared/agent-shell/SidechatQuoteDrafts.js";

/** One host slot; the pane, not a second selector here, owns ask mode. */
export function SidechatComposerTopSlot({ ctx }: { ctx: AgentHostContext }) {
  const scope = useSidechatQuoteStore((state) => state.scope);
  const triple = chatOwnerTriple(ctx.owner);
  const destination = scope?.ownerKey === agentOwnerKey(ctx.owner) && scope.threadId === ctx.threadId ? scope : null;
  return <>
    <SidechatVariantChips chatId={triple.chatId} branchId={triple.branchId} />
    <SidechatQuoteDrafts scope={destination} answeringAsk={ctx.answeringAsk} isSending={ctx.isSending} />
  </>;
}

/**
 * The sidechat's thread owner for the active chat + active branch (SC-14's
 * panel builds its shell owner through this — the host module is the pair).
 * Null while either is missing (no chat open yet) — the panel renders nothing
 * then. Mode-agnostic on purpose: whether the chat's mode is served is the
 * `selectSidechatServedChatModes` selector's answer, never a second
 * hard-coded mode check here.
 */
export { selectSidechatOwner } from "../../../lib/agent-host-navigation.js";

function currentQuoteOwnerKey(): string | null {
  const snapshot = useSnapshotStore.getState();
  const owner = selectSidechatOwner(snapshot.activeChat, snapshot.activeBranch);
  return owner === null ? null : agentOwnerKey(owner);
}

let quoteOwnerRevision = 0;
const quoteOwnerListeners = new Set<() => void>();

// App-lifetime canonical ownership, not pane lifetime: a hidden/unmounted
// phone pane must not retain an old owner's quotes through A-B-A navigation.
useSnapshotStore.subscribe((snapshot, previous) => {
  if (snapshot.activeChat?.id === previous.activeChat?.id && snapshot.activeBranch?.id === previous.activeBranch?.id) return;
  const state = useSidechatQuoteStore.getState();
  if (state.scope !== null && state.scope.ownerKey !== currentQuoteOwnerKey()) state.clear(state.scope);
  quoteOwnerRevision++;
  for (const notify of quoteOwnerListeners) notify();
});

/** Stateless normal-send adapter. Only prepare() acquires a batch; only its
 * own durable receipt can consume it. No source lookup, editor or text cache. */
function sidechatComposerContent(ctx: AgentHostContext): AgentComposerContentAdapter {
  const ownerKey = agentOwnerKey(ctx.owner);
  const threadId = ctx.threadId;
  const refusal = (reason: SidechatQuoteRefusalReason): AgentComposerContentRefusal => {
    const message = reason === "scope" ? getT()("sidechat_quote_source_changed")
      : reason === "waiting" ? getT()("sidechat_quote_waiting_session")
      : reason === "too-long" ? getT()("sidechat_quote_too_long") : null;
    return { ok: false, reason, message };
  };
  const read = () => {
    const state = useSidechatQuoteStore.getState();
    // Quote ownership must not gate the existing ordinary-send path.
    // A retained delivery still owns its lock even after all chips are removed.
    if (state.quotes.length === 0 && state.delivery === null) return { ok: true as const, plain: true as const };
    const destination = captureSidechatQuoteDestination();
    if (destination === null || agentOwnerKey(destination.owner) !== ownerKey) return refusal("scope");
    if (threadId === null) return refusal("waiting");
    const scope = state.scope;
    if (scope === null || scope.ownerKey !== ownerKey || scope.threadId !== threadId) return refusal("scope");
    if (state.delivery !== null) return refusal(state.delivery.status === "sending" ? "busy" : "unconfirmed");
    return { ok: true as const, plain: false as const, state, scope, destination };
  };
  const plainContent = (typedText: string, hasAttachments: boolean) => {
    const content = typedText.trim();
    return content.length > 0 || hasAttachments ? { ok: true as const, content } : refusal("empty");
  };
  return Object.freeze({
    getSnapshot: useSidechatQuoteStore.getState,
    subscribe: (notify: () => void) => useSidechatQuoteStore.subscribe(notify),
    inspect: (typedText: string, hasAttachments: boolean) => {
      const source = read();
      if (!source.ok) return source;
      if (source.plain) return plainContent(typedText, hasAttachments);
      const result = validateSidechatQuoteContent(source.state.quotes, typedText);
      return result.ok ? result : refusal(result.reason);
    },
    prepare: (typedText: string, hasAttachments: boolean, { onSubmitted, onSaved }: AgentComposerContentCallbacks = {}) => {
      const source = read();
      if (!source.ok) return source;
      if (source.plain) {
        const result = plainContent(typedText, hasAttachments);
        return result.ok ? { ...result, dispatch: null } : result;
      }
      // beginDispatch owns the ONE send serialization and synchronous lock.
      const result = source.state.beginDispatch(source.scope, typedText);
      if (!result.ok) return refusal(result.reason);
      const batch = result.dispatch;
      const isCurrent = () => ownsQuoteDestination(source.destination, source.scope)
        && useSidechatQuoteStore.getState().delivery?.dispatch === batch;
      // Store listeners can change canonical ownership synchronously.
      if (!isCurrent()) {
        useSidechatQuoteStore.getState().refuse(batch);
        return refusal("scope");
      }
      const dispatch = createAgentComposerDispatch({
        content: batch.content, isCurrent, onSubmitted,
        onSaved: (messageId) => {
          // Confirmation subscribers may synchronously change session A-B-A.
          if (useSidechatQuoteStore.getState().confirmSaved(batch, messageId)
            && ownsQuoteDestination(source.destination, source.scope)) onSaved?.(messageId);
        },
        onRefused: () => { useSidechatQuoteStore.getState().refuse(batch); },
        onUnknown: () => { useSidechatQuoteStore.getState().markUnknown(batch); },
      });
      return { ok: true as const, content: batch.content, dispatch };
    },
  });
}

/** Read one non-empty trimmed string field off an opaque tool-call args object. */
function readArgsField(args: unknown, field: string): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const value = (args as Record<string, unknown>)[field];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * The sidechat's `search_context` / `read_context_item` captions (owner 6) —
 * the machine-shaped result envelopes must never render as raw JSON titles
 * (live `summarizeToolOutput` or the persisted tool-result text on reload).
 * `search_context`: while streaming with a query, shows the pending caption;
 * once settled with `{ results }`, shows query + count. `read_context_item`:
 * the title comes from the output. Errors and anything unparseable return
 * undefined so the shell falls back to the localized tool label.
 */
function sidechatToolCaption(activity: AgentToolActivity): {
  titleKey: "sidechat_search_caption" | "sidechat_search_pending_caption" | "sidechat_read_caption";
  titleParams: Record<string, string | number>;
} | undefined {
  if (activity.status === "error") return undefined;
  if (activity.toolName === "search_context") {
    const query = readArgsField(activity.args, "query");
    if (query === undefined) return undefined;
    if (activity.status === "streaming") {
      return { titleKey: "sidechat_search_pending_caption", titleParams: { query } };
    }
    const record = parseAgentToolOutput(activity);
    const results = record !== undefined ? record.results : undefined;
    if (!Array.isArray(results)) return undefined;
    return { titleKey: "sidechat_search_caption", titleParams: { query, count: results.length } };
  }
  if (activity.toolName === "read_context_item") {
    const record = parseAgentToolOutput(activity);
    if (record === undefined) return undefined;
    const title = readArgsField(record, "title");
    if (title === undefined) return undefined;
    return { titleKey: "sidechat_read_caption", titleParams: { title } };
  }
  return undefined;
}

/**
 * The sidechat's first model default (owner 2, corrected SC-7): the RP chat's
 * active provider profile (`isActive`) with its `defaultModel` — the very
 * pair SC-7's route returns (`providers.getActive()` + `defaultModel`), read
 * without a fetch (the hook is synchronous and pure, and a fetched default
 * loses the race to the shell's first-profile fallback). A saved binding
 * still wins (SC-0e: the hook consults this ONLY with no usable saved pair).
 * No active profile (or no default model on it) → undefined (the shell's
 * first-available fallback). Must stay pure.
 */
function sidechatDefaultModelBinding(ctx: AgentDefaultModelContext): {
  providerProfileId: string;
  modelName?: string | null;
} | undefined {
  const active = ctx.profiles.find((profile) => profile.isActive);
  if (active === undefined) return undefined;
  return {
    providerProfileId: active.id,
    ...(typeof active.defaultModel === "string" && active.defaultModel !== "" ? { modelName: active.defaultModel } : {}),
  };
}

/**
 * SC-16: copy a sidechat assistant reply into the RP composer. Empty draft →
 * `setDraft(text)`; non-empty → append on a new line. Nothing is sent (no
 * transport call, no turn state touched). Fresh `getState()` reads — the
 * handler runs outside render (the render-closure rule). The mobile tab
 * returns to `"chat"` unconditionally: the store is mobile-only (desktop
 * never reads it) and `setTab` no-ops when already on `"chat"`.
 */
function copySidechatReplyToComposer(text: string): void {
  const { draft, setDraft } = useChatStore.getState();
  setDraft(draft.length === 0 ? text : `${draft}\n${text}`);
  useSidechatMobileStore.getState().setTab("chat");
}

/**
 * Storage key prefix for the per-chat open state (chat id appended) — the ONE
 * spelling both surfaces share (SC-14's desktop panel, SC-15's mobile tabs).
 * Defined in `sidechat-open-store.ts` (SC-18a: the store is the actual
 * reader/writer) and re-exported here so the pair's owner module stays the
 * import path both surfaces already use. Default closed; read through the
 * store (re-reads on chat switch, never cross-writes).
 */
export { SIDECHAT_OPEN_KEY_PREFIX } from "../../../stores/sidechat-open-store.js";

registerAgentHost({
  open: openSidechatAgent,
  kind: SIDECHAT_AGENT_KIND,
  i18n: {
    title: "agent_title",
    // AP-17: the kind heading for the strip/modal (mockup section 3, the
    // RU sidechat kind label).
    kindLabel: "agent_kind_sidechat",
    placeholder: "sidechat_input_placeholder",
    loading: "agent_loading",
    // DR-7 (owner 2026-10-27, mock §3): the OOC empty state's title reads the
    // kind label «Сайдчат»/"Sidechat" — the panel HEADER keeps the generic
    // agent title above.
    emptyTitle: "agent_kind_sidechat",
    emptySub: "sidechat_empty_hint",
  },
  // AP-17: the empty-session starter prompts (mockup §3, sidechat row) —
  // rendered by AP-18 as click-to-fill composer chips, never sent directly.
  starterPromptKeys: [
    "agent_starter_sidechat_recap",
    "agent_starter_sidechat_feelings",
    "agent_starter_sidechat_twists",
    "agent_starter_sidechat_pacing",
  ],
  // The toggleable tool keys of the sidechat profiles — the wire contract's
  // six keys since SC-23e (the single source for toggleable-tool names), so
  // the shared profile modal never branches on the kind.
  toolKeys: SIDECHAT_OOC_TOOL_KEYS,
  // SC-0g: the sidechat's profile choice is chat-owned (the modal's "use
  // here" writes the (chat, kind) row, "use by default" the kind default).
  profileAssignment: { target: "chat" },
  characterAttachmentMode: "file",
  // Chat-only host: no editor pane (absent = the shell's chat pane, the
  // mini-app assistant's chat pane) and no buffers to edit.
  bufferSpecs: [],
  bindComposerDraft: (ctx, read) => registerSidechatComposerDraft(ctx.owner, ctx.threadId, read),
  composerContent: sidechatComposerContent,
  sessionLifecycle: {
    ownership: {
      getSnapshot: () => quoteOwnerRevision,
      subscribe(notify) {
        quoteOwnerListeners.add(notify);
        return () => { quoteOwnerListeners.delete(notify); };
      },
    },
    onOwner(owner) {
      const key = agentOwnerKey(owner);
      const state = useSidechatQuoteStore.getState();
      if (key === currentQuoteOwnerKey() && state.scope?.ownerKey !== key) state.activate(key, null);
    },
    onResolved(owner, threadId) {
      const key = agentOwnerKey(owner);
      if (key === currentQuoteOwnerKey()) useSidechatQuoteStore.getState().activate(key, threadId);
    },
    allowAutoCreate(owner) {
      const state = useSidechatQuoteStore.getState();
      return state.scope?.ownerKey !== agentOwnerKey(owner) || state.scope.threadId !== null || state.quotes.length === 0;
    },
  },
  // The transport seam — the experience client's thread-keyed members (the
  // server dispatches the thread routes by the thread's kind) composed with
  // the SC-0c chat client's owner-keyed members (chat owners route to the
  // SC-0b routes, narrowed back to chat+branch+kind in one line each).
  transport: {
    runs: agentThreadRuns,
    sendStream: streamExperienceCopilot,
    answerAsk: answerCopilotAsk,
    // AP-10: the turn-delete REST call — the experience client's
    // thread-keyed member (the server dispatches the thread routes by the
    // thread's kind, like every other thread-keyed member above).
    deleteTurn: deleteCopilotTurn,
    // AP-31: the assistant-edit REST call — the experience client's
    // thread-keyed member (the same thread routes as the delete above).
    editMessage: editCopilotMessage,
    getActiveThread: (owner) => {
      const triple = chatOwnerTriple(owner);
      return getAgentChatActive(triple.chatId, triple.branchId, triple.agentKind);
    },
    listMessages: listExperienceCopilotMessages,
    // SC-19b: only the sidechat host wires the events read — the two
    // built-in hosts omit it and render exactly as today (no separators).
    listEvents: listAgentThreadEvents,
    // AFP-12: the additive paged feed/detail reads — the shared
    // thread-scoped client fns by IDENTITY (no wrapper), so the windowed
    // consumer (AFP-13) never falls back to a full-thread fetch.
    feed: { page: getAgentFeedPage, detail: getAgentEventDetail },
    // SQC-4: only sidechat opts into bounded search; the function stays live.
    search: getSidechatSearchPage,
    startSession: (owner, title?) => {
      const triple = chatOwnerTriple(owner);
      return startAgentChatSession(triple.chatId, triple.branchId, triple.agentKind, title);
    },
    listSessions: (owner) => {
      const triple = chatOwnerTriple(owner);
      return listAgentChatSessions(triple.chatId, triple.branchId, triple.agentKind);
    },
    activateSession: activateExperienceCopilotSession,
    renameSession: renameExperienceCopilotSession,
    deleteSession: (owner, threadId) => {
      const triple = chatOwnerTriple(owner);
      return deleteAgentChatSession(triple.chatId, triple.branchId, triple.agentKind, threadId);
    },
    setContextLinks: setExperienceCopilotContextLinks,
  },
  // SC-18: the pending variant chips ride the next turn as `attachedVariants`
  // (plain pairs — the `selected` marker is chip copy only, never the wire).
  // Chat-only host: no editor pane, so no bridge session — the base is always
  // `{}` and the chips are the whole options object when any are pending.
  buildSendOptions: (ctx) => {
    const base = ctx.bridge.session?.buildSendOptions() ?? {};
    const triple = chatOwnerTriple(ctx.owner);
    const pending = readPendingVariantAttachments(triple.chatId, triple.branchId);
    const promptAttachments = (ctx.contextLinks ?? [])
      .filter((link) => link.targetType === "prompt_preset")
      .map((link) => ({ presetId: link.targetId }));
    return {
      ...base,
      ...(pending.length ? { attachedVariants: pending.map((chip) => ({ messageId: chip.messageId, variantId: chip.variantId })) } : {}),
      ...(promptAttachments.length ? { promptAttachments } : {}),
    };
  },
  // SC-18: a successful send clears the pending chips, a failed (or
  // cancelled) send keeps them for a retry.
  onSendSettled: (ctx, ok) => {
    if (!ok) return;
    const triple = chatOwnerTriple(ctx.owner);
    useSidechatVariantAttachmentsStore.getState().clearVariantAttachments(triple.chatId, triple.branchId);
  },
  // SC-18 / DR-15: the pending chips row above the composer's input card
  // (the shell's attached row renders it after the pinned-context pills).
  composerTopSlot: (ctx) => <SidechatComposerTopSlot ctx={ctx} />,
  // SC-0i: the sidechat's plan is branch-owned (the shell's plan section
  // reads/writes the branch route through this owner).
  planOwner: (ctx: AgentPlanOwnerContext) => {
    const triple = chatOwnerTriple(ctx.owner);
    return { kind: "chatBranch", chatId: triple.chatId, branchId: triple.branchId };
  },
  toolCaption: (activity) => sidechatToolCaption(activity),
  defaultModelBinding: (ctx) => sidechatDefaultModelBinding(ctx),
  // SC-0j + DR-4b: the kind-provided meter segment labels — the SC-9 segment
  // keys with their i18n keys (the meter resolves each through `useT`).
  // `story_plan` (DR-4b) meters the <story_plan> context section.
  meterSegmentLabels: {
    context: "sidechat_meter_context",
    story_plan: "sidechat_meter_story_plan",
    rp_summaries: "sidechat_meter_rp_summaries",
    rp_messages: "sidechat_meter_rp_messages",
    digest: "sidechat_meter_digest",
    discussion: "sidechat_meter_discussion",
  },
  // SC-13c: the objective proposal card renders `recordType: "objective"`
  // in place; DR-10a adds the story-plan card for the `propose_plan` tool's
  // record type and DR-10b the tracker-scene card for
  // `propose_tracker_template`'s (the record-type strings' home is the
  // proposal domain — the card modules pin the web-side spellings). DMT-33
  // adds ONE card for BOTH Director message record types, keyed off the
  // SHARED contract constants (the DMT-11 schema module — the one source,
  // no local literals). DK-8 adds the story-deck card for `propose_deck`'s
  // record type. Every other recordType still falls back to the AS-5 card.
  recordProposalRenderers: {
    objective: ObjectiveProposalCard,
    [STORY_PLAN_RECORD_TYPE]: StoryPlanProposalCard,
    [TRACKER_SCENE_RECORD_TYPE]: TrackerSceneProposalCard,
    [DIRECTOR_MESSAGE_RECORD_TYPES.messageEdit]: DirectorMessageProposalCard,
    [DIRECTOR_MESSAGE_RECORD_TYPES.messageVariant]: DirectorMessageProposalCard,
    [STORY_DECK_RECORD_TYPE]: StoryDeckProposalCard,
  },
  // AP-2: RP colors without RP sizes for the sidechat's bubbles.
  messageMarkup: "rp-colors",
  // SC-16: «В поле ввода РП» under each assistant reply — the RP row's copy
  // icon (`Icons.Copy`, the action-row language) with the composer handler.
  messageActions: [
    {
      labelKey: "sidechat_copy_to_composer",
      icon: Icons.Copy,
      onSelect: copySidechatReplyToComposer,
      testId: "sidechat-copy-to-composer",
    },
  ],
});
