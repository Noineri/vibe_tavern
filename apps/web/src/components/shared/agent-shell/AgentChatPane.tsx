import { useCallback, useMemo, useRef, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { toast } from "sonner";
import { copyText } from "../../../lib/clipboard.js";
import type {
  AgentThreadEventWire,
  ExperienceCopilotMessageWire,
  ExperienceCopilotThreadWire,
} from "@vibe-tavern/api-contracts";
import type { AgentPlanOwner } from "@vibe-tavern/domain";
import type { Attachment } from "@vibe-tavern/domain";
import type { AgentComposerDispatch } from "../../../lib/agent-composer-dispatch.js";
import { Icons } from "../icons.js";
import { EmptyState } from "../empty-state.js";
import { useT } from "../../../i18n/context.js";
import { agentOwnerKey, agentThreadKey, type AgentHostContext, type AgentHostDescriptor, type AgentI18nKey, type AgentKind, type AgentSendOptions } from "../../../lib/agent-host-registry.js";
import type { AgentBuiltinProfileHandoff, AgentBuiltinProfilePresentation } from "../../../lib/agent-builtin-profiles.js";
import { useAgentTurnStore } from "../../../stores/agent-turn-store.js";
import { selectAgentLiveAsk } from "../../../stores/agent-live-ask.js";
import { TranslateErrorBoundary } from "../../layout/TranslateErrorBoundary.js";
import type { AgentController } from "./use-agent-controller.js";
import type { CopilotContextController } from "../../../hooks/use-copilot-context.js";
import type { MentionAutocompleteItem } from "../mention-autocomplete-query.js";
import { AgentChatHeader } from "./AgentChatHeader.js";
import { SidechatSearch } from "./SidechatSearch.js";
import { useSidechatSearch } from "./use-sidechat-search.js";
import { agentFeedSessionKey, type UseAgentFeedResult } from "./use-agent-feed.js";
import { useAgentFeedFeedback } from "./agent-feed-scroller.js";
import { AgentContextRing } from "./AgentContextRing.js";
import { AgentTodoSection } from "./AgentTodoSection.js";
import { AgentPlanSection } from "./AgentPlanSection.js";
import { AgentMessageList } from "./AgentMessageList.js";
import { AgentFeedUiStateProvider } from "./agent-feed-ui-state.js";
import type { AgentFeedWindow } from "./agent-feed-reconcile.js";
import { DestructiveConfirmModal } from "../destructive-confirm-modal.js";
import type { AgentSessionDeleteController } from "./use-agent-session-delete.js";
import type { AgentTurnRowCallbacks } from "./use-agent-turn-actions.js";
import { AgentComposerAttachedRow, AgentInputArea } from "./AgentInputArea.js";
import { AgentMobileInputArea } from "./AgentMobileInputArea.js";
import { AgentPendingStrip } from "./AgentPendingStrip.js";
import type { AgentContextPillItem } from "./AgentContextPills.js";
import type { AgentCharacterAttachmentsController } from "./use-agent-character-attachments.js";
import { AgentAttachmentActionsContext } from "./agent-attachment-actions-context.js";

/**
 * AgentChatPane (AGENT_SHELL_POLISH AP-3b) — the agent shell's chat pane,
 * extracted VERBATIM from `AgentShell.tsx` (which sits at the arch-gate line
 * cap): loading / error / empty states, header, context meter, todo + plan
 * sections, message list, and both composers (mobile / desktop). A pure
 * move — this JSX is byte-identical to the pre-split `chatPane` block; the
 * shell builds ONE `<AgentChatPane … />` element and renders it from every
 * layout branch (mobile tabbed, mobile chat-only, desktop chat-only,
 * desktop two-pane), exactly as it rendered the old variable. Later
 * shell-polish units (AP-5/6/11/13/14/16/18) grow THIS file, not the
 * capped shell.
 *
 * PROP SURFACE = exactly what the block read in the shell: the session
 * lifecycle state (loading / error / threadId + the retry `loadSession`),
 * the host descriptor + host context (toolbar slot, meter labels, i18n
 * keys), the session switcher data + handlers, the stream controller
 * (send / answer / cancel + pending mirrors), the copilot context
 * controller (metrics / compaction), the mention catalog + pinned-context
 * pills + their handlers, the per-kind model binding, the send-options
 * dispatcher, and an optional composer-slot override. The pane derives the
 * canonical ask mode, host content adapter and slots; drafts stay local to
 * the composers. `t` comes from the same i18n context the shell uses.
 *  AFP-14: the feed arrives as EITHER the legacy `messages`+`events` pair
 *  OR the paged `pageWindows` (covered intervals — the list treats them as
 *  authoritative ranges, never full history); the composer's ask routing
 *  gates on the loaded windows reaching the thread head.
 */

/** Stable empties for the store subscriptions' fallbacks (a fresh `[]` per
 *  selector call would allocate per store write — the selectors below return
 *  PRIMITIVES (the derived ask id), so the arrays are only parser inputs). */
const EMPTY_FEED: never[] = [];
const EMPTY_ACTIVITIES: never[] = [];
// No session is manufactured for a nonpaged host; it has no search capability.
const noSearchNeighborhood: UseAgentFeedResult["loadAround"] = () => ({
  completion: Promise.resolve({ status: "cancelled", reason: "scope-changed", sessionKey: "", threadId: null, messageId: "", generation: 0, requestId: 0 }),
  cancel: () => {},
});

export interface AgentChatPaneProps {
  kind: AgentKind;
  isMobile: boolean;
  host: AgentHostDescriptor;
  hostCtx: AgentHostContext;
  sessionLoading: boolean;
  sessionError: string | null;
  threadId: string | null;
  loadSession: () => Promise<void>;
  sessions: ExperienceCopilotThreadWire[];
  /** AFP-14: readonly + optional — the legacy full list (paged hosts pass
   *  only `pageWindows`; the flattened covered rows still arrive here for
   *  the live-ask routing below, from the shell's same source). */
  messages?: readonly ExperienceCopilotMessageWire[];
  /** AFP-14: the legacy frozen events (a paged host's summaries ride inside
   *  `pageWindows`; this prop stays empty for it). */
  events?: readonly AgentThreadEventWire[];
  /** AFP-15/14: the paged feed's authoritative covered intervals — present
   *  ⇒ the list renders from these and treats the rows as covered ranges,
   *  never as full history. */
  pageWindows?: readonly AgentFeedWindow[];
  handleActivate: (targetThreadId: string) => Promise<void>;
  handleNewSession: () => Promise<void>;
  handleRenameSession: (targetThreadId: string, title: string) => Promise<void>;
  /** Optional session deletion controller (wired by all built-in hosts). */
  sessionDelete?: AgentSessionDeleteController;
  setSettingsModalOpen: Dispatch<SetStateAction<boolean>>;
  /** DR-6: the header's profile chip (the label + quick-switch menu). The
   *  SHELL builds this element (profile data + assignment writes live
   *  there); the pane only forwards it into the header's slot, exactly as
   *  it forwards the host's `leading` toolbar slot. */
  profileChip?: ReactNode;
  copilotContext: CopilotContextController;
  ctrl: AgentController;
  sendWithOptions: (dispatch: (opts?: AgentSendOptions) => void) => void;
  planOwner: AgentPlanOwner | undefined;
  /** DR-9 (P1): false unmounts the plan section for this pane. The SHELL
   *  computes the distinction — the desktop sidechat drops its story-plan
   *  section (the chat column's strip, DR-11, becomes its home), while the
   *  mobile sidechat pane keeps it; script/mini-app hosts keep their
   *  section on both viewports. Absent = today's rendering for every
   *  host — one prop from the shell, the pane stays viewport-agnostic. */
  showPlanSection?: boolean;
  inputPrefill: { text: string } | null;
  providerProfileId: string | null;
  model: string | undefined;
  handleProviderChange: (profileId: string, nextModel?: string) => void;
  /** DR-8 (mockup §11): the profile-model caption for the composers'
   *  pills row — null/absent when no own profile model is active (today's
   *  composers, byte-identical). */
  modelCaption?: string | null;
  catalog: MentionAutocompleteItem[];
  pinnedContext: AgentContextPillItem[];
  handlePinContext: (item: MentionAutocompleteItem) => void;
  handleUnpinContext: (targetType: string, targetId: string) => void;
  characterAttachments?: AgentCharacterAttachmentsController;
  composerTopSlot?: ReactNode;
  /** AP-18: starter-prompt pick from the empty session — the shell turns the
   *  text into a composer prefill (never sent); the pane focuses the composer. */
  onStarterPick?: (text: string) => void;
  /** DR-7: the ACTIVE built-in profile's own empty-state presentation (the
   *  sidechat director today) — resolved by the shell (it owns the
   *  effective-profile read); absent = the host's own title/subtitle/icon,
   * byte-identical to before this unit. The pane resolves the keys through
   * `t` and swaps the icon, exactly as it resolves the host's own keys.
   *  Built-ins only — a user profile never resolves a presentation (its
   *  title/subtitle/icon stay the host's). */
  emptyPresentation?: AgentBuiltinProfilePresentation;
  /** DR-7b: the effective profile's STARTER keys — decoupled from the
   *  presentation because a USER duplicate of a built-in inherits the
   *  SOURCE's starters while keeping the HOST's title/subtitle/icon (owner
   *  split ruling 2026-10-27). Resolved by the shell through the ONE
   *  derivation (`effectiveProfileStarterKeys`); absent falls back to the
   *  presentation's own starters (the built-in case), then the host's. */
  starterKeysOverride?: readonly AgentI18nKey[];
  /** DR-7: the OOC hand-off row config + the shell's profile-switch
   *  callback (the DR-6 write). Absent = no row. The prefill rides the SAME
   *  AP-18 starter path below (never a second send seam). */
  handoffRow?: AgentBuiltinProfileHandoff & { onActivate: () => void };
  /** CA-4f: the shell's ONE settle refresh (`AgentShell.handleTurnSettled`'s
   *  message/events reload). Sent-attachment actions refetch through it —
   *  the same path a turn delete uses, never a second one. */
  refreshMessages: () => void;
}

export function AgentChatPane({
  kind,
  isMobile,
  host,
  hostCtx,
  sessionLoading,
  sessionError,
  threadId,
  loadSession,
  sessions,
  messages = EMPTY_FEED,
  events = EMPTY_FEED,
  pageWindows,
  handleActivate,
  handleNewSession,
  handleRenameSession,
  sessionDelete,
  setSettingsModalOpen,
  profileChip,
  copilotContext,
  ctrl,
  sendWithOptions,
  planOwner,
  showPlanSection = true,
  inputPrefill,
  providerProfileId,
  model,
  handleProviderChange,
  modelCaption = null,
  catalog,
  pinnedContext,
  handlePinContext,
  handleUnpinContext,
  characterAttachments,
  composerTopSlot: composerTopSlotOverride,
  onStarterPick,
  emptyPresentation,
  starterKeysOverride,
  handoffRow,
  refreshMessages,
}: AgentChatPaneProps) {
  const { t } = useT();
  const paging = useAgentFeedFeedback();
  const ownerKey = agentOwnerKey(hostCtx.owner);
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const search = useSidechatSearch({ kind, ownerKey, threadId, search: host.transport.search,
    feed: paging?.feed ?? null, loadAround: paging?.loadAround ?? noSearchNeighborhood });
  const closeSearch = () => { search.close(); searchTrigger.current?.focus(); };

  // AFP-14: the composer's ask routing gates on the loaded feed reaching the
  // thread HEAD — the same `atThreadHead` rule the list's ask cards derive
  // from the last window (`!(hasNewer)`). The selector's own contract (the
  // card that looks answerable and the send that answers it agree) demands
  // both consumers read the same boundary; a legacy host (no windows) always
  // has the head, exactly as before this unit.
  const atThreadHead = !(pageWindows?.at(-1)?.hasNewer ?? false);
  // AP-6 / LAG-3: the answering state is the SAME live ask the AP-5 send
  // routing reads — one derivation (`selectAgentLiveAsk`), two consumers
  // (send routing at event time via `getState()` below, this visual flag at
  // render time). The subscription selects the derived ASK ID (a primitive),
  // never the feed/activity arrays: a per-flush feed write re-renders the
  // selector but the result is unchanged (while a turn streams the selector
  // short-circuits to null), so this pane — and the header, meter and
  // composers under it — does not re-render per flush; only the message
  // list does (LAG-3's contract). The event-time reads below stay
  // `getState()` (the render closure would go stale mid-stream).
  const answeringAsk = useAgentTurnStore((s) => {
    if (threadId === null || ctrl.isSending || !atThreadHead) return false;
    const key = agentThreadKey(kind, threadId);
    return (
      selectAgentLiveAsk({
        feed: s.feedByThread[key] ?? EMPTY_FEED,
        activities: s.turnsByThread[key] ?? EMPTY_ACTIVITIES,
        messages,
        pendingAskAnswer: ctrl.pendingAskAnswer,
        isSending: ctrl.isSending,
      }) !== null
    );
  });

  // AP-11: the turn-row callbacks the list merges per bubble — copy through
  // the shared clipboard helper (success toasts, the TrackerConfig icon-copy
  // precedent), regenerate + the staged delete straight from the controller.
  // The hook's action fns are stable across renders (useCallback), so the
  // row object only rebuilds when the thread's controller state does.
  const handleCopyTurn = useCallback((text: string): void => {
    void copyText(text).then((result) => {
      if (result.ok) toast.success(t("copied"));
    });
  }, [t]);
  // AP-13: the error card's retry — the controller's `handleRegenerate`
  // (no new server surface; its failure replaces the card's content).
  // Stable like the row actions above (the handler is a useCallback).
  const handleRetryTurn = useCallback((): void => {
    void ctrl.handleRegenerate();
  }, [ctrl.handleRegenerate]);
  const turnRow: AgentTurnRowCallbacks = useMemo(() => ({
    onCopy: handleCopyTurn,
    onRegenerate: () => {
      void ctrl.handleRegenerate();
    },
    onRequestDelete: (messageId: string, includeUserMessage: boolean) => {
      ctrl.requestDeleteTurn(messageId, includeUserMessage);
    },
  }), [handleCopyTurn, ctrl.handleRegenerate, ctrl.requestDeleteTurn]);

  // AP-18: a starter click prefills (via the shell's callback — the pane
  // owns no draft state) and focuses the composer so typing continues in
  // the prefilled draft. The composer is mounted under the empty state in
  // this same pane; both composer arms share the testid and only one
  // mounts per viewport (responsive dual-mode) — cf. NarrationPlaylist's
  // document.querySelector precedent for cross-component focus.
  const handleStarterPick = useCallback((text: string): void => {
    onStarterPick?.(text);
    document.querySelector<HTMLTextAreaElement>('[data-testid="copilot-chat-input"]')?.focus();
  }, [onStarterPick]);

  // AP-5: while the thread's live awaiting ask exists, a composer send
  // ANSWERS it (routes to `ctrl.handleAnswer` with the draft as the answer
  // text) instead of starting a new message. ONE routing derivation shared by
  // BOTH composer arms below (responsive dual-mode — never one viewport). The
  // turn store is read at EVENT TIME through `getState()`: its changes do not
  // re-render this pane, so a render-time capture would go stale mid-stream;
  // the ctrl fields are state-driven props, fresh by construction. The
  // selector is the ONE derivation of "is there a live ask" — the ask card's
  // interactive rule reads the same source, so the answerable card and the
  // answering send can never disagree.
  const handleComposerSend = (content: string, attachments: Attachment[], dispatch?: AgentComposerDispatch) => {
    if (ctrl.isSending) { dispatch?.refuse(); return; }
    const characterBatch = characterAttachments?.beginSubmit() ?? null;
    sendWithOptions((options) => {
      // Preparation and host option building may synchronously publish an ask.
      // Reuse the pane's canonical selector immediately before dispatch.
      const turnState = useAgentTurnStore.getState();
      const key = threadId !== null ? agentThreadKey(kind, threadId) : null;
      const liveAsk = key !== null && atThreadHead ? selectAgentLiveAsk({
        feed: turnState.feedByThread[key] ?? [],
        activities: turnState.turnsByThread[key] ?? [],
        messages, pendingAskAnswer: ctrl.pendingAskAnswer, isSending: ctrl.isSending,
      }) : null;
      if (liveAsk !== null) {
        if (characterBatch !== null) characterAttachments?.releaseSubmit(characterBatch);
        // A normal quoted send may be refused, NEVER retargeted into an answer.
        if (dispatch !== undefined) { dispatch.refuse(); return; }
        void ctrl.handleAnswer(liveAsk.toolCallId, { text: content }, options);
      } else {
        const sendOptions = {
          ...options,
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(characterBatch !== null
            ? { characterAttachments: characterBatch.items.map((item) => ({ characterId: item.characterId })) }
            : {}),
        };
        const sendPromise = dispatch !== undefined
          ? ctrl.handleSend(content, sendOptions, dispatch)
          : ctrl.handleSend(content, sendOptions);
        if (characterBatch !== null) {
          void sendPromise.finally(() => {
            characterAttachments?.releaseSubmit(characterBatch);
          });
        } else {
          void sendPromise;
        }
      }
    });
  };

  // CA-4f: one provider above the whole thread branch — the sent-attachment
  // mounts (file chips now, the lightbox actions in CA-4g2) read the thread,
  // the picker's CURRENT profile + model, and the settle refresh from here,
  // so neither the message list nor the block takes new props.
  const attachmentActions = threadId !== null
    ? { threadId, providerProfileId, ...(model !== undefined ? { model } : {}), refreshMessages }
    : null;
  const pendingUserPromptPresets = useMemo(
    () =>
      ctrl.pendingUserPromptPresetIds.map((presetId) => ({
        presetId,
        displayName: catalog.find((item) => item.targetType === "prompt_preset" && item.id === presetId)?.label ?? presetId,
      })),
    [ctrl.pendingUserPromptPresetIds, catalog],
  );
  const pendingUserCharacterFiles = useMemo(
    () =>
      ctrl.pendingUserCharacterIds.map((characterId) => ({
        characterId,
        fileName: characterAttachments?.resolveFileName(characterId) ?? `${characterId}.md`,
      })),
    [ctrl.pendingUserCharacterIds, characterAttachments],
  );
  // Move in-flight submitted presets onto the pending user row instead of
  // showing the same chip in both the composer and the pending row; the link
  // itself stays intact until the turn succeeds (cancel/failure restores it).
  const composerPinnedContext = useMemo(() => {
    if (!ctrl.isSending || ctrl.pendingUserPromptPresetIds.length === 0) return pinnedContext;
    const inFlight = new Set(ctrl.pendingUserPromptPresetIds);
    return pinnedContext.filter((item) => item.targetType !== "prompt_preset" || !inFlight.has(item.targetId));
  }, [pinnedContext, ctrl.isSending, ctrl.pendingUserPromptPresetIds]);
  const contentAdapter = useMemo(() => host.composerContent?.(hostCtx), [host.composerContent, hostCtx]);
  const composerTopSlot = composerTopSlotOverride === undefined
    ? host.composerTopSlot?.({ ...hostCtx, answeringAsk }) : composerTopSlotOverride;
  const bindDraft = useMemo(() => {
    const bind = host.bindComposerDraft;
    return bind === undefined ? undefined : (read: () => string) => bind(hostCtx, read);
  }, [host.bindComposerDraft, ownerKey, threadId]);

  return (
    <AgentFeedUiStateProvider sessionKey={agentThreadKey(kind, threadId ?? "")}>
    <AgentAttachmentActionsContext.Provider value={attachmentActions}>
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
      {sessionLoading ? (
        <div className="flex flex-1 items-center justify-center">
          <EmptyState
            icon={<Icons.Sparkles className="h-6 w-6 animate-pulse text-t3" />}
            title={t(host.i18n.loading)}
          />
        </div>
      ) : sessionError ? (
        <div className="flex flex-1 items-center justify-center">
          <EmptyState
            icon={<Icons.Close className="h-6 w-6 text-danger-text" />}
            title={t("agent_load_error")}
            sub={sessionError}
            cta={<span>{t("agent_retry")}</span>}
            onCta={() => void loadSession()}
          />
        </div>
      ) : threadId ? (
        <>
          <AgentChatHeader
            leading={host.toolbarSlot?.(hostCtx)}
            searchAction={host.transport.search !== undefined ? (
              <button ref={searchTrigger} type="button" aria-label={t("sidechat_search_title")} aria-expanded={search.isOpen}
                className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-t3 transition-colors hover:bg-s2 hover:text-t1"
                onClick={() => search.isOpen ? closeSearch() : search.open()}>
                <Icons.Search className="h-3.5 w-3.5" />
              </button>
            ) : undefined}
            profileChip={profileChip}
            contextRing={
              <AgentContextRing
                metrics={copilotContext.metrics}
                segmentLabels={host.meterSegmentLabels}
                autoCompact={copilotContext.autoCompact}
                isCompacting={copilotContext.isCompacting}
                isSending={ctrl.isSending}
                mobile={isMobile}
                onCompact={() =>
                  void copilotContext.compact().catch((err: unknown) => {
                    // Surface the server's reason (typed 400s carry a meaningful
                    // message, e.g. "Nothing to compact…") instead of a generic label.
                    const message = err instanceof Error && err.message ? err.message : "";
                    toast.error(message || t("copilot_context_compact_error"));
                  })
                }
                // The cancel resolves (never rejects — a cancel is not a failure,
                // the hook swallows its own abort), so no toast path here.
                onCancelCompact={() => copilotContext.cancelCompact()}
                onToggleAutoCompact={(enabled) =>
                  void copilotContext.setAutoCompact(enabled).catch(() => {
                    toast.error(t("copilot_context_auto_toggle_error"));
                  })
                }
              />
            }
            sessions={sessions}
            activeThreadId={threadId}
            disabled={ctrl.isSending}
            onActivate={handleActivate}
            onNew={handleNewSession}
            onRename={handleRenameSession}
            onDelete={sessionDelete?.requestDelete}
            onOpenSettings={() => setSettingsModalOpen(true)}
          />
          {host.transport.search !== undefined && search.isOpen && <SidechatSearch search={search} onClose={closeSearch} />}
          {/* TAG-8 (restored PM-7): the pinned session-checklist section sits
              DIRECTLY below the meter and DIRECTLY ABOVE the plan section
              (never scrolls with the feed); hidden until the model's first
              `todo` call; read-only — the model owns the checklist. */}
          <AgentTodoSection kind={kind} threadId={threadId} />
          {/* PM-6: the owner-scoped agent plan sits DIRECTLY below the todo
              section; hidden while the plan is empty; its editor locks while a
              turn streams. PM-7: todo (the thread's session) ABOVE plan (the
              owner's durable document) — each hides itself when empty.
              SC-0i: unmounted entirely when the host defines no plan owner. */}
          {planOwner !== undefined && showPlanSection && <AgentPlanSection owner={planOwner} locked={ctrl.isSending} />}
          {/* LAG-5 (AGENT_SHELL_RENDER_LAG_REPORT step 6): Chrome page
              translation wraps text nodes in <font> elements, and the LAG-4
              prefix+tail completion removeChild's the completed block's
              text fibers out of the reused tail paragraph — the owner's
              2026-10-30 page crash. The EXISTING TranslateErrorBoundary
              (the MessageScroller precedent — the one boundary class,
              reused) wraps ONLY this list: a recovery remounts the list,
              never the pane around it, so the composer's local draft, the
              header and the open session survive (LAG-3's isolation is
              untouched — the pane is not under the boundary). The live
              stream survives by construction: LAG-3 keeps it in
              agent-live-stream-store, so the remounted list re-renders the
              current live text and keeps streaming. Non-DOM errors still
              propagate — the boundary re-throws what it does not recognize
              as translate corruption. */}
          <TranslateErrorBoundary>
            <AgentMessageList
              kind={kind}
              threadId={threadId}
              messages={messages}
              events={events}
              pageWindows={pageWindows}
              searchNavigation={host.transport.search !== undefined ? { sessionKey: agentFeedSessionKey(kind, ownerKey, threadId), search } : undefined}
              pendingUserContent={ctrl.pendingUserContent}
              pendingUserAttachments={ctrl.pendingUserAttachments}
              pendingUserPromptPresets={pendingUserPromptPresets}
              pendingUserCharacterFiles={pendingUserCharacterFiles}
              isSending={ctrl.isSending}
              // AP-29 follow-up 2: a regenerate in flight hides the replaced
              // turn (the server already deleted it) and streams the new turn
              // as a fresh turn.
              // AP-29 follow-up 3: the recorded ids keep it hidden past the
              // settle until the refetch lands without them (no flash of the
              // replaced turn).
              isRegenerating={ctrl.isRegenerating}
              hiddenRegeneratedIds={ctrl.hiddenRegeneratedIds}
              pendingAskAnswer={ctrl.pendingAskAnswer}
              pendingPermissionAnswer={ctrl.pendingPermissionAnswer}
              emptyTitle={t(emptyPresentation !== undefined ? emptyPresentation.titleKey : host.i18n.emptyTitle)}
              emptySub={emptyPresentation !== undefined ? t(emptyPresentation.subKey) : host.i18n.emptySub !== undefined ? t(host.i18n.emptySub) : undefined}
              emptyIcon={emptyPresentation !== undefined ? <Icons.film className="h-6 w-6 text-accent" /> : undefined}
              starterKeysOverride={starterKeysOverride ?? emptyPresentation?.starterKeys}
              handoffRow={handoffRow}
              onStarterPick={onStarterPick !== undefined ? handleStarterPick : undefined}
              onAnswer={(askToolCallId, answer) => {
                sendWithOptions((options) => void ctrl.handleAnswer(askToolCallId, answer, options));
              }}
              turnRow={turnRow}
              // AP-13: the error card's live failure + retry (the failure is
              // keyed per thread in the controller; the quiet after-reload
              // card derives from the messages inside the list).
              turnFailure={ctrl.turnFailure}
              onRetryTurn={handleRetryTurn}
              // AP-12: the inline-edit submit (delete the last exchange, then
              // send) — straight from the controller (the same fire-and-forget
              // shape as the onAnswer arm above).
              onEditLast={(content) => { void ctrl.handleEditLast(content); }}
              // AP-32: the assistant's in-place save — the controller's
              // `handleEditAssistant` (AP-31) returns the outcome to the
              // block, so the promise threads through untouched (failure
              // keeps the draft open; the settle refetch shows saved text).
              onEditAssistant={(messageId, content) => ctrl.handleEditAssistant(messageId, content)}
              />
          </TranslateErrorBoundary>
          {/* AP-16: the pending-changes strip — ONE mount above BOTH composer
              arms (both sit under this pane, so a single site covers desktop
              + phone; the mockup strip is viewport-agnostic). The strip hides
              itself when nothing is pending for this thread and in the
              sidechat — no kind-switch here. */}
          <AgentPendingStrip kind={kind} threadId={threadId} />
          {isMobile ? (
            <AgentMobileInputArea
              contentAdapter={contentAdapter}
              bindDraft={bindDraft}
              answeringAsk={answeringAsk}
              isSending={ctrl.isSending}
              prefill={inputPrefill ?? undefined}
              onSend={handleComposerSend}
              onCancel={ctrl.handleCancel}
              providerProfileId={providerProfileId}
              model={model}
              onProviderChange={handleProviderChange}
              modelCaption={modelCaption}
              mentionCatalog={catalog}
              pinnedContext={composerPinnedContext}
              pendingCharacterAttachments={characterAttachments?.pendingCharacters}
              onRemovePendingCharacter={characterAttachments?.removeCharacter}
              onPinContext={handlePinContext}
              onUnpinContext={handleUnpinContext}
              topSlot={composerTopSlot}
              contextMetrics={copilotContext.metrics}
            />
          ) : (
            <AgentInputArea
              contentAdapter={contentAdapter}
              bindDraft={bindDraft}
              answeringAsk={answeringAsk}
              isSending={ctrl.isSending}
              prefill={inputPrefill ?? undefined}
              onSend={handleComposerSend}
              onCancel={ctrl.handleCancel}
              providerProfileId={providerProfileId}
              model={model}
              onProviderChange={handleProviderChange}
              modelCaption={modelCaption}
              mentionCatalog={catalog}
              pinnedContext={composerPinnedContext}
              pendingCharacterAttachments={characterAttachments?.pendingCharacters}
              onRemovePendingCharacter={characterAttachments?.removeCharacter}
              onPinContext={handlePinContext}
              onUnpinContext={handleUnpinContext}
              topSlot={composerTopSlot}
              contextMetrics={copilotContext.metrics}
            />
          )}
          {/* AP-11: the staged turn delete confirms here (mockup §3) — the
              hook owns WHICH delete awaits confirmation (`pendingDelete`);
              this modal tree is the shell's (the AgentShell modals fragment
              owns profile/settings; the pane owns the controller, so the
              controller-driven confirm lives here, beside its list). */}
          {ctrl.pendingDelete !== null && (
            <DestructiveConfirmModal
              title={t("copilot_turn_delete_title")}
              body={t(ctrl.pendingDelete.includeUserMessage ? "copilot_turn_delete_body" : "copilot_turn_delete_assistant_body")}
              confirmLabel={t("delete")}
              onConfirm={() => void ctrl.confirmDeleteTurn()}
              onCancel={ctrl.cancelDeleteTurn}
            />
          )}
        </>
      ) : (
        <>
          <div className="flex flex-1 items-center justify-center">
            <EmptyState
              icon={<Icons.Sparkles className="h-6 w-6 text-t3" />}
              title={t(host.i18n.title)}
              sub={host.i18n.subtitle !== undefined ? t(host.i18n.subtitle) : undefined}
              cta={<span>{t("agent_new_session")}</span>}
              onCta={() => void handleNewSession()}
            />
          </div>
          {contentAdapter !== undefined && <div className={`shrink-0 border-t border-border [&:has([data-agent-attached-content]:empty)]:hidden ${isMobile
            ? "px-1.5 pt-2 pb-[env(safe-area-inset-bottom,0px)]" : "px-4 pt-2.5 pb-1.5"}`}>
            <AgentComposerAttachedRow bounded>{composerTopSlot}</AgentComposerAttachedRow>
          </div>}
        </>
      )}
      {sessionDelete?.pendingDelete && (
        <DestructiveConfirmModal
          title={t("agent_delete_session_title")}
          body={
            <>
              <span>
                {t(
                  sessionDelete.pendingDelete.isLast
                    ? "agent_delete_session_last_body"
                    : sessionDelete.pendingDelete.isActive
                      ? "agent_delete_session_active_body"
                      : "agent_delete_session_body",
                  { title: sessionDelete.pendingDelete.label },
                )}
              </span>
              {sessionDelete.pendingDelete.error !== null && (
                <span className="mt-2 block text-danger-text">{sessionDelete.pendingDelete.error}</span>
              )}
            </>
          }
          confirmLabel={t("delete")}
          confirmDisabled={sessionDelete.isDeleting}
          onConfirm={() => void sessionDelete.confirmDelete()}
          onCancel={sessionDelete.cancelDelete}
        />
      )}
    </div>
    </AgentAttachmentActionsContext.Provider>
    </AgentFeedUiStateProvider>
  );
}
