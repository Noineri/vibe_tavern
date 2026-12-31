import { memo, useEffect, useRef, useState } from "react";
import { cn } from "../../../lib/cn.js";
import { Markdown } from "../../../lib/markdown.js";
import { AgentStreamingMarkdown } from "./agent-streaming-markdown.js";
import { AgentDigestSeparator } from "./AgentTimelineSeparator.js";
import { AgentEditMessage } from "./AgentEditMessage.js";
import { Icons } from "../icons.js";
import { CustomTooltip } from "../Tooltip.js";
import { useIsMobile } from "../../../hooks/use-mobile.js";
import { useT } from "../../../i18n/context.js";
import type { ExperienceCopilotMessageWire } from "@vibe-tavern/api-contracts";
import type { AgentMessageAction, AgentMessageMarkup } from "../../../lib/agent-host-registry.js";
import { AttachmentGrid } from "../../chat/AttachmentGrid.js";
import { PENDING_USER_MESSAGE_ID } from "./agent-synthetic-message.js";
import { AgentFileAttachment, PendingFileAttachmentChip } from "./agent-file-attachment.js";
import { AgentPromptAttachment, PendingPromptAttachmentChip } from "./agent-prompt-attachment.js";
import { agentLightboxActions } from "./agent-lightbox-actions.js";
import { useAgentAttachmentActions } from "./agent-attachment-actions-context.js";
import { useOptionalAgentFeedRowUiState } from "./agent-feed-ui-state.js";
import { agentFeedMessageUnitId } from "./agent-feed-window.js";
import { SidechatQuoteSource } from "../../chat/sidechat/sidechat-quote-source.js";

/**
 * One experience-copilot message bubble (ER-11c). Props-driven presentation:
 * the shell owns the message list; this component renders a single wire message
 * with role-based chrome (flat assistant text vs the right-aligned user
 * bubble, AP-4), plus the CM-9 compaction digest as a timeline separator
 * (role === "digest" → the shared `AgentDigestSeparator` frame, AP-34).
 *
 * Fork of `CoauthorMessageBlock`, simplified for the copilot's wire shape: a
 * message is just `{ id, threadId, role, content, toolCallsJson, toolCallId,
 * createdAt }`. The co-author-only fields (greeting variants, author identity
 * from the active chat, macro resolution) have no copilot counterpart, so this
 * block is self-contained rather than delegating to the RP `MessageBlock`.
 */
export interface AgentMessageBlockProps {
  message: ExperienceCopilotMessageWire;
  /** AP-2: the host's message markup — `rp-colors` renders the `agent-rp`
   *  Markdown variant (RP colors, no RP sizes), `plain` the `agent-plain`
   *  variant (plain typography). Resolved by the list from the host
   *  descriptor; required, so a caller that forgets it is a compile break. */
  messageMarkup: AgentMessageMarkup;
  /** For digest messages: the number of flow messages the digest covers (derived
   *  by the list via `orderMessagesWithDigests`). Null for non-digest messages
   *  and for a digest with no attributable count. */
  coveredCount?: number | null;
  /** SC-16: the host's message actions — rendered as a row under ASSISTANT
   *  messages only (user bubbles never carry them). Absent/empty = the message
   *  renders exactly as before (the fragment adds no DOM). The list passes
   *  this only for persisted messages — pending/streaming messages render no
   *  row (the RP row hides its actions while generating). */
  messageActions?: AgentMessageAction[];
  /** AP-11: the turn's actions (copy / regenerate / delete) — EITHER role.
   *  On assistant bubbles they merge with the host actions in the SAME row
   *  (host first); on user bubbles they render alone under the bubble. The
   *  list derives them per message (last turn, digest cover, streaming) —
   *  absent/empty = exactly as before (SC-16's assistant-only rule covered
   *  HOST actions; turn actions are new). */
  turnActions?: AgentMessageAction[];
  /** AP-12: the row belongs to the LAST user message (from
   *  `buildAgentTurnRow`'s `canEditLast`) — the block prepends its own
   *  «Изменить» opener to the user row. Gated with `onEditLast`: no submit
   *  path, no edit button. */
  canEditLast?: boolean;
  /** AP-32: the row is an editable assistant text row (from
   *  `buildAgentTurnRow`'s `canEditAssistant` — the AP-30 rule derived once
   *  from the delete boundaries) — the block prepends its own «Изменить»
   *  opener to the assistant row. Gated with `onEditAssistant`: no submit
   *  path, no edit button. */
  canEditAssistant?: boolean;
  /** AP-32: save an in-place assistant edit (the controller's
   *  `handleEditAssistant` — AP-31: true = saved + settle refetch ran, the
   *  editor closes; false = guard/error, NO refetch, the editor stays open
   *  with the typed draft and the handler's error toast is the surface). */
  onEditAssistant?: (messageId: string, content: string) => Promise<boolean>;
  /** AP-12: submit an inline edit (delete the last exchange, then send —
   *  the controller's `handleEditLast`). The editor closes immediately on
   *  submit; the normal pending-user flow runs after. */
  onEditLast?: (content: string) => void;
  /** AP-12: follows the controller's `isSending` — both editor buttons
   *  disable, and a stream started from another row's action closes an
   *  open editor (editing is impossible while streaming). */
  isBusy?: boolean;
  /** LAG-4: the bubble's text is the LIVE stream (grows per flush) — the
   *  body renders through the block-split path (agent-streaming-markdown.tsx:
   *  the completed blocks through one memoized `Markdown` whose string is
   *  byte-stable across tail-growing flushes; only the open tail re-parses).
   *  Absent/false = the normal single-`Markdown` path — every persisted
   *  message, so the settle handover renders byte-identically to before
   *  this unit (AP-29). */
  isStreaming?: boolean;
  /** Explicit persisted/current sidechat authority from the history producer;
   * never supplied to optimistic/live rows, even a closed streaming chunk. */
  quoteSource?: { label: string; isCurrent: () => boolean };
  /** Optimistic preset chips rendered on the pending user row before settlement. */
  pendingPromptPresets?: readonly { presetId: string; displayName: string }[];
  /** Optimistic character snapshot chips rendered on the pending user row before save. */
  pendingCharacterFiles?: readonly { characterId: string; fileName: string }[];
}

export const AgentMessageBlock = memo(function AgentMessageBlock({
  message,
  messageMarkup,
  coveredCount = null,
  messageActions,
  turnActions,
  canEditLast = false,
  onEditLast,
  canEditAssistant = false,
  onEditAssistant,
  isBusy = false,
  isStreaming = false,
  quoteSource,
  pendingPromptPresets,
  pendingCharacterFiles,
}: AgentMessageBlockProps) {
  // AP-12: block-local editing state — the draft itself lives in
  // `AgentEditMessage` (local useState; the agent shell has no chat store
  // seam). Unconditional hooks: the digest/empty early returns below must
  // stay AFTER them.
  // AFP-4: when a feed session provider wraps the tree, "editor open" is the
  // retained entry's `draft` field (keyed `msg:<id>`) and its VALUE is the
  // retained text — a dirty inline draft survives virtual unmount and a
  // settle refetch never replaces it with server text. Without a provider
  // the local fallback below is byte-identical to the pre-AFP-4 path.
  const row = useOptionalAgentFeedRowUiState(agentFeedMessageUnitId(message.id));
  const retainedDraft = row?.entry.draft;
  const setRetainedDraft = row?.setDraft;
  const [editingLocal, setEditingLocal] = useState(false);
  const editing = row !== null ? retainedDraft !== undefined : editingLocal;
  const editingRef = useRef(editing); editingRef.current = editing;
  const openEditor = () => {
    editingRef.current = true;
    if (setRetainedDraft !== undefined) setRetainedDraft(message.content);
    else setEditingLocal(true);
  };
  const closeEditor = () => {
    editingRef.current = false;
    if (setRetainedDraft !== undefined) setRetainedDraft(undefined);
    else setEditingLocal(false);
  };
  useEffect(() => {
    if (!isBusy) return;
    setEditingLocal(false);
    // AP-12 busy rule: a stream started elsewhere closes an open editor —
    // the retained draft drops with it (a later remount never resurrects it).
    setRetainedDraft?.(undefined);
  }, [isBusy, setRetainedDraft]);
  // The retained editor's draft binding (present exactly while the retained
  // editor is open under a provider).
  const retainedDraftBinding = row !== null && retainedDraft !== undefined
    ? { value: retainedDraft, onChange: (value: string) => { setRetainedDraft?.(value); } }
    : undefined;
  // CA-4g2: the lightbox's actions for PERSISTED user rows — the agent
  // builder over the CA-4f context. The pending row renders view-only (the
  // menu-less rule of every pending surface), so no actions there.
  const attachmentCtx = useAgentAttachmentActions();

  if (message.role === "digest") {
    // AP-34: the digest is a timeline separator (the shared frame in
    // `AgentTimelineSeparator.tsx`) — no card chrome of its own. Turn/host
    // actions never ride it: digests are not deletable rows (the folded
    // floor the builder derives), so the row props below stay ignored here,
    // exactly as the old card ignored them.
    return <AgentDigestSeparator message={message} coveredCount={coveredCount} />;
  }

  const isUser = message.role === "user";
  const attachments = message.attachments;
  const hasAttachments = attachments !== undefined && attachments.length > 0;
  const promptAttachments = isUser ? message.promptAttachments ?? [] : [];
  const pendingPresets = isUser ? pendingPromptPresets ?? [] : [];
  const pendingCharacters = isUser ? pendingCharacterFiles ?? [] : [];

  // Tool-call carrier assistant turns have empty `content`; their activity is
  // surfaced inline by the message list (`CopilotActivityCard`), so render
  // nothing here (a zero-height bubble would be visually orphaned). CA-4f: a
  // message WITH attachments is never hidden — an attachment-only user row
  // still renders its chips.
  if (message.content.trim().length === 0 && !hasAttachments && promptAttachments.length === 0 && pendingPresets.length === 0 && pendingCharacters.length === 0) return null;
  const promptAttachmentGrid = promptAttachments.length > 0 || pendingPresets.length > 0 || pendingCharacters.length > 0 ? (
    <div className="mt-2 flex flex-wrap gap-2">
      {pendingCharacters.map((char, index) => <PendingFileAttachmentChip key={`pending-char-${char.characterId}-${index}`} name={char.fileName} />)}
      {promptAttachments.map((attachment, index) => <AgentPromptAttachment key={`${attachment.presetId}-${index}`} attachment={attachment} />)}
      {pendingPresets.map((preset, index) => <PendingPromptAttachmentChip key={`pending-${preset.presetId}-${index}`} label={preset.displayName} />)}
    </div>
  ) : null;

  // CA-4f: the sent-attachment grid under the text. The grid gets NO
  // `messageId` — that prop turns on the RP lightbox's chat-route controls;
  // the message id reaches the file mount through the `renderFile` closure
  // instead. The PENDING row renders the menu-less chips, exactly like the
  // other pending surfaces.
  const attachmentGrid = hasAttachments ? (
    <AttachmentGrid
      attachments={attachments}
      renderFile={message.id === PENDING_USER_MESSAGE_ID
        ? undefined
        : (att) => <AgentFileAttachment key={att.id || att.assetId} attachment={att} messageId={message.id} />}
      imageActions={attachmentCtx !== null && message.id !== PENDING_USER_MESSAGE_ID
        ? agentLightboxActions(attachmentCtx, message.id)
        : undefined}
    />
  ) : undefined;

  // SC-16: host actions stay assistant-only — user messages never carry them.
  // AP-11: turn actions ride either role; on assistant bubbles they merge
  // with the host actions in the SAME row (host first).
  // AP-32: the assistant «Изменить» opener leads the row ahead of copy —
  // the same renderer-constructed shape as the user's opener below
  // (eligibility from the builder's `canEditAssistant`; the `turnRow` gate
  // mirrors AP-12's — no row, no opener).
  const hostRow = !isUser && messageActions !== undefined && messageActions.length > 0 ? messageActions : undefined;
  const turnRow = turnActions !== undefined && turnActions.length > 0 ? turnActions : undefined;
  const assistantEditAction: AgentMessageAction | undefined =
    !isUser && canEditAssistant && onEditAssistant !== undefined && turnRow !== undefined
      ? {
        labelKey: "edit",
        icon: Icons.Edit,
        onSelect: openEditor,
        testId: "copilot-assistant-edit",
      }
      : undefined;
  const actions = hostRow !== undefined || turnRow !== undefined || assistantEditAction !== undefined
    ? [...(assistantEditAction !== undefined ? [assistantEditAction] : []), ...(hostRow ?? []), ...(turnRow ?? [])]
    : undefined;

  // AP-4: the shared message body — the inner text container keeps `min-w-0`,
  // the `overflow-wrap:anywhere` / `[&_.md-pre]:[overflow-wrap:normal]` pair,
  // and the AP-2 Markdown variant below. Only the chrome around it differs
  // per role: the user keeps the bubble, the assistant renders flat.
  // Page translation (owner follow-up 2026-10-24): `index.html` opts the
  // whole page out (`translate="no"`) and roleplay bodies opt back in —
  // the agent shell does the same here. This ONE body element carries every
  // assistant AND user message (the streaming reply goes through this block
  // too), so `translate="yes"` sits on it, never on the chrome around it
  // (the MessageActionRow buttons stay untranslated — already our language).
  // AP-2: the host markup resolves to the Markdown variant ONCE here — the
  // streaming arm below consumes it pre-resolved (one derivation).
  const markdownVariant = messageMarkup === "rp-colors" ? "agent-rp" : "agent-plain";
  const renderedText = isStreaming ? <AgentStreamingMarkdown text={message.content} variant={markdownVariant} />
    : <Markdown text={message.content} variant={markdownVariant} />;
  const body = (
    <div translate="yes" className="font-ui text-[calc(var(--ui-fs)-1px)] leading-[1.5] text-msg-t1 [overflow-wrap:anywhere] [&_.md-pre]:[overflow-wrap:normal]">
      {/* overflow-wrap:anywhere — long unbreakable inline tokens (inline
       * code, paths, ids) wrap instead of spilling past the bubble edge.
       * Reset inside .md-pre: fenced LANGUAGE code keeps its own
       * horizontal-only scroll with preserved indentation on the shared
       * thin ScrollArea lane (lib/markdown contract, CNR-8c; text/plain
       * and unlabeled blocks wrap). AP-2: no em override here — the
       * agent-rp / agent-plain Markdown variants own `em` (RP colors vs
       * plain typography). LAG-4: a live streaming bubble swaps in the
       * block-split renderer; every other body renders the single-`Markdown`
       * path exactly as before. */}
      {quoteSource !== undefined && !editing && !isStreaming && (isUser || message.role === "assistant") && message.content.trim() ? (
        <SidechatQuoteSource version={message} label={quoteSource.label}
          source={{ kind: "sidechat", threadId: message.threadId, messageId: message.id }}
          isCurrent={() => !editingRef.current && quoteSource.isCurrent()}>{renderedText}</SidechatQuoteSource>
      ) : renderedText}
    </div>
  );

  // AP-4 (mockup §1): user messages keep the right-aligned `bg-user-bg`
  // bubble, no avatar, `max-w-[85%]`. AP-11: with turn actions the row
  // becomes a right-aligned column (bubble above, action row below — the
  // parent's `items-end` is the alignment, mirroring mockup §1); without
  // them the shape below is byte-identical to the bubble-only row.
  if (isUser && turnRow === undefined) {
    return (
      <div className="flex flex-row-reverse" data-role={message.role}>
        <div
          className={cn(
            // min-w-0: the bubble is a flex item, so its automatic min-width is
            // the content's min-content — for a code block that is the LONGEST
            // line, which beat max-w-[85%] and blew the chat sideways (fix:
            // code-block overflow). min-w-0 lets the bubble shrink; .md-pre then
            // gets a bounded containing block and scrolls INTERNALLY as designed.
            "max-w-[85%] min-w-0 rounded-lg bg-user-bg px-3.5 py-2.5",
          )}
        >
          {body}
          {attachmentGrid}
          {promptAttachmentGrid}
        </div>
      </div>
    );
  }

  // AP-12: the «Изменить» opener — constructed HERE (not in the row
  // builder): its `onSelect` flips the block-local editing state above,
  // which only this renderer can do. Eligibility still comes from the
  // builder (`canEditLast`); the reuses-the-existing-keys rule holds
  // (`edit` label, `copilot-turn-edit` testid family).
  const editAction: AgentMessageAction | undefined =
    canEditLast && onEditLast !== undefined && turnRow !== undefined
      ? {
        labelKey: "edit",
        icon: Icons.Edit,
        onSelect: openEditor,
        testId: "copilot-turn-edit",
      }
      : undefined;

  // AP-12: while editing, the editor swaps the WHOLE user arm (bubble +
  // row) in place — the action row hides, the save/cancel pair replaces
  // it; nothing else in the feed moves.
  if (isUser && editing && onEditLast !== undefined) {
    return (
      <div className="flex min-w-0 flex-col items-end group" data-role={message.role}>
        <AgentEditMessage
          initialText={message.content}
          retainedDraft={retainedDraftBinding}
          isBusy={isBusy}
          onSubmit={(content) => { closeEditor(); onEditLast(content); }}
          onCancel={closeEditor}
        />
        {attachmentGrid}
        {promptAttachmentGrid}
      </div>
    );
  }

  // AP-32: while editing, the editor swaps the assistant BODY in place —
  // full width, the assistant's flat look (`layout="assistant"`, not the
  // user bubble), «Сохранить» (`save`) + «Отмена» (`cancel_edit`); the
  // action row hides. The caption, the reasoning toggle and the turn's
  // anchored accordion/cards live in the list OUTSIDE this block, so they
  // stay where they are while editing and after saving. Save awaits the
  // AP-31 handler: success closes (the settle refetch shows the stored
  // text — nothing regenerates); failure keeps the draft open with the
  // typed text (the handler's error toast is the surface; the local draft
  // is untouched, so no state to restore).
  if (!isUser && editing && onEditAssistant !== undefined) {
    return (
      <div className="min-w-0" data-role={message.role}>
        <AgentEditMessage
          layout="assistant"
          submitLabelKey="save"
          initialText={message.content}
          retainedDraft={retainedDraftBinding}
          isBusy={isBusy}
          onSubmit={(content) => {
            void onEditAssistant(message.id, content).then((ok) => { if (ok) closeEditor(); });
          }}
          onCancel={closeEditor}
        />
      </div>
    );
  }

  // AP-11: the user bubble WITH turn actions — the right-aligned column.
  // AP-12: the «Изменить» opener leads the row on the last user message.
  const userRowActions: AgentMessageAction[] =
    editAction !== undefined && turnRow !== undefined ? [editAction, ...turnRow] : (turnRow ?? []);
  if (isUser) {
    return (
      <div className="flex min-w-0 flex-col items-end group" data-role={message.role}>
        <div
          className={cn(
            "max-w-[85%] min-w-0 rounded-lg bg-user-bg px-3.5 py-2.5",
          )}
        >
          {body}
          {attachmentGrid}
          {promptAttachmentGrid}
        </div>
        <MessageActionRow actions={userRowActions} text={message.content} />
      </div>
    );
  }

  // AP-4 (mockup §1): assistant messages render flat — no avatar, no bubble
  // chrome, full row width. The per-turn caption («✦ {host title}») above the
  // turn's first visible text is the list's concern (it owns the turn
  // boundaries); this block stays caption-agnostic.
  return (
    <div
      className={cn(
        // min-w-0: the row is a flex item of the feed column — without it a
        // wide code block's min-content width beats the row and blows the
        // chat sideways (the same code-block overflow fix the user bubble
        // above carries).
        "min-w-0",
        actions !== undefined && "group",
      )}
      data-role={message.role}
    >
      {body}
      {actions !== undefined && <MessageActionRow actions={actions} text={message.content} />}
    </div>
  );
});

/**
 * SC-16: the message-action row under one bubble (AP-11: assistant bubbles
 * merge host + turn actions, user bubbles carry turn actions alone).
 * Correspondence map against the RP row (`MessageShell.tsx`):
 * - desktop row: `DesktopMessageActions`' container
 *   (`relative flex items-center gap-px mt-1.5 opacity-0 transition-opacity
 *   duration-150 group-hover:opacity-100`) — plus `focus-within:opacity-100`
 *   (NAMED deviation: the owner quote settles desktop reveal as "hover AND
 *   keyboard focus within the message"; the RP row has hover only).
 * - desktop button: the LS-4a Continue button (icon-only + `CustomTooltip`,
 *   `aria-label`, the same px/py/font-text hover chrome) — no `disabled`
 *   arm (the block carries no sending flag; the list passes actions for
 *   persisted bubbles only).
 * - mobile button: `MobileMessageActions`' icon button (`h-11 w-11` = 44px
 *   hit area, `[&_svg]:h-5 [&_svg]:w-5`, `title` + `aria-label`) — always
 *   visible (no opacity gate), same as the RP mobile row.
 * Alignment: none (AP-4) — the feed is flat, with no avatar column to align
 * to, so the row sits at the text edge with no left offset (the `pl-[38px]`
 * avatar-column offset is gone: w-7 = 28px + gap-2.5 = 10px no longer exists
 * in the block above). The row renders INSIDE the `.group` message row
 * (after the body) so the desktop `group-hover:opacity-100` fires — as a
 * sibling of the row it never did (group-hover matches descendants only).
 */
function MessageActionRow({ actions, text }: { actions: AgentMessageAction[]; text: string }) {
  const { t } = useT();
  const isMobile = useIsMobile();
  if (isMobile) {
    return (
      <div data-testid="copilot-message-actions">
        <div className="mt-1 flex items-center gap-1">
          {actions.map((action) => {
            const label = t(action.labelKey);
            const Icon = action.icon;
            return (
              <CustomTooltip key={action.testId} content={label}>
                <button
                  type="button"
                  aria-label={label}
                  data-testid={action.testId}
                  className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-lg text-t3 active:bg-s2 [&_svg]:h-5 [&_svg]:w-5"
                  onClick={() => action.onSelect(text)}
                >
                  <Icon />
                </button>
              </CustomTooltip>
            );
          })}
        </div>
      </div>
    );
  }
  return (
    <div data-testid="copilot-message-actions">
      <div className="relative mt-1.5 flex items-center gap-px opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100">
        {actions.map((action) => {
          const label = t(action.labelKey);
          const Icon = action.icon;
          return (
            <CustomTooltip key={action.testId} content={label}>
              <button
                type="button"
                aria-label={label}
                data-testid={action.testId}
                className="flex cursor-pointer items-center gap-1 rounded px-[7px] py-[3px] font-ui text-[calc(var(--ui-fs)-3px)] text-t3 transition-colors duration-100 hover:bg-s2 hover:text-t2"
                onClick={() => action.onSelect(text)}
              >
                <Icon />
              </button>
            </CustomTooltip>
          );
        })}
      </div>
    </div>
  );
}
