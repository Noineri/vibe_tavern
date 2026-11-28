import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Attachment } from "@vibe-tavern/domain";
import { cn } from "../../../lib/cn.js";
import { composerCls } from "../../../lib/field-tokens.js";
import { Icons } from "../icons.js";
import { AutoTextarea } from "../auto-textarea.js";
import { CustomTooltip } from "../Tooltip.js";
import { useT } from "../../../i18n/context.js";
import { useAgentMention } from "./use-agent-mention.js";
import type { MentionAutocompleteItem } from "../mention-autocomplete-query.js";
import { AgentContextPills, type AgentContextPillItem } from "./AgentContextPills.js";
import { AgentModelPills, AgentModelCaption } from "./AgentModelPills.js";
import { AttachmentPreview } from "../../chat/AttachmentPreview.js";
import { AttachmentOverflowWarning } from "../../chat/attachment-overflow-warning.js";
import { AttachmentVisionWarning } from "../../chat/attachment-vision-warning.js";
import { useAgentComposerAttachments, type AgentComposerMetrics } from "./use-agent-composer-attachments.js";

/**
 * Experience-copilot input area (ER-11c, desktop). Props-driven and CONTROLLED:
 * the shell (ER-11d) owns the provider/model selection and the send/cancel
 * wiring; this component owns only the local draft text state.
 *
 * Fork of `CoauthorInputArea`, stripped of the co-author-only module switch,
 * context token counter, and (RP) chat-pipeline send. The provider/model
 * pills live in `AgentModelPills` (AP-26 extraction), rendered into the
 * bottom row with the same controlled binding this component receives.
 *
 * CA-4e2: draft attachments share the composer's local-state contract (the
 * shared `useAgentComposerAttachments` layer, used by BOTH composer arms).
 */
export interface AgentInputAreaProps {
  isSending: boolean;
  onSend: (content: string, attachments: Attachment[]) => void;
  onCancel: () => void;
  providerProfileId: string | null;
  model?: string;
  onProviderChange: (profileId: string, model?: string) => void;
  /** DR-8 (mockup §11): the profile-model caption rendered above the
   *  pills row while the effective profile answers on its own model. Absent
   *  — no caption (today's composer, byte-identical). Shared by BOTH
   *  composer arms (the mobile area reuses this props interface). */
  modelCaption?: string | null;
  /** Outside-set draft text (UX 2026-08-16 remark 6): the tester/playground
   *  "send to copilot" button COPIES the digest into the chat input instead of
   *  dispatching the turn — the user presses send themselves. Applied whenever
   *  a new object arrives (replaces the current draft). */
  prefill?: { text: string };
  /** Optional read-only host binding; never a second source of draft text. */
  bindDraft?: (read: () => string) => () => void;
  /** CX-6: catalog for the @-mention popover (shared MentionAutocompleteItem
   *  shape). Default [] — absent means the picker is inert. */
  mentionCatalog?: readonly MentionAutocompleteItem[];
  /** CX-6: currently pinned context (rendered as removable pills in the
   *  attached row above the input card, DR-15). Default [] — absent renders
   *  no pills. */
  pinnedContext?: readonly AgentContextPillItem[];
  /** CX-6: fired when an item is picked from the @-popover (the @query is
   *  ALREADY stripped from the draft). */
  onPinContext?: (item: MentionAutocompleteItem) => void;
  /** CX-6: fired when a pill's × is clicked. */
  onUnpinContext?: (targetType: string, targetId: string) => void;
  /** SC-18 / DR-15: an optional host row in the attached strip above the
   *  input card (the sidechat's attached-variant chips — after the
   *  pinned-context pills, before the draft attachments). Default absent —
   *  no row. */
  topSlot?: ReactNode;
  /** AP-6: true while the thread's live awaiting ask exists (computed by the
   *  pane via `selectAgentLiveAsk`) — the next send ANSWERS the ask, so the
   *  card carries the accent border and the answering placeholder. The
   *  composer stays dumb: no store reads, just the prop. While true, an answer
   *  cannot carry attachments (CA-4a1): the paperclip is disabled, paste/drop
   *  add nothing, and the drafted attachments stay for the next message. */
  answeringAsk?: boolean;
  /** CA-4e2: the thread meter's numbers for the attachment overflow estimate.
   *  Default null — no metrics yet → no overflow warning. */
  contextMetrics?: AgentComposerMetrics | null;
}

/** Both composer arms expose the same live reader and exact cleanup. No
 * keystroke writes to a global text cache, prefill or another local draft. */
export function useAgentComposerDraftReader(draft: string, bind: AgentInputAreaProps["bindDraft"]) {
  const current = useRef(draft);
  current.current = draft;
  useLayoutEffect(() => bind?.(() => current.current), [bind]);
}

export function AgentInputArea(props: AgentInputAreaProps) {
  const {
    isSending,
    onSend,
    onCancel,
    providerProfileId,
    model,
    onProviderChange,
    modelCaption,
    prefill,
    bindDraft,
    mentionCatalog,
    pinnedContext,
    onPinContext,
    onUnpinContext,
    topSlot,
    answeringAsk = false,
    contextMetrics = null,
  } = props;

  const [draft, setDraft] = useState("");
  useAgentComposerDraftReader(draft, bindDraft);
  // CX-6: the @-popover anchors to the input CARD (not the textarea —
  // AutoTextarea forwards no ref).
  const cardRef = useRef<HTMLDivElement | null>(null);

  const attachment = useAgentComposerAttachments({ providerProfileId, model, contextMetrics, locked: answeringAsk });
  const { attachments } = attachment;

  const mention = useAgentMention({
    draft,
    setDraft,
    catalog: mentionCatalog ?? [],
    onPick: (item) => onPinContext?.(item),
    anchorEl: cardRef.current,
  });

  // UX 2026-08-16 remark 6 — see `prefill` above. Object identity is the
  // trigger: the Shell mints a fresh object per copy click.
  useEffect(() => {
    if (prefill) setDraft(prefill.text);
  }, [prefill]);

  const { t } = useT();

  const canSend =
    (answeringAsk ? draft.trim().length > 0 : draft.trim().length > 0 || attachments.length > 0) && !isSending;

  const handleSend = () => {
    const content = draft.trim();
    if (answeringAsk) {
      // CA-4a1: an answer carries text only — the drafted attachments stay.
      if (!content || isSending) return;
      setDraft("");
      onSend(content, []);
      return;
    }
    if ((!content && attachments.length === 0) || isSending) return;
    setDraft("");
    attachment.clear();
    onSend(content, attachments);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
    // AP-19: Escape while the turn streams cancels it (the controller's
    // quiet abort — no error card). The mention picker's own Escape wins
    // while its popover is open: the hook handles that key before this
    // fallback ever runs, and a not-streaming Escape falls through untouched.
    if (e.key === "Escape" && isSending) {
      e.preventDefault();
      onCancel();
    }
  };

  return (
    <div
      className="relative z-10 shrink-0 border-t border-border bg-surface px-4 pt-2.5 pb-3.5"
      onDragOver={attachment.handleDragOver}
      onDragLeave={attachment.handleDragLeave}
      onDrop={attachment.handleDrop}
    >
      {attachment.attachmentVisionWarning && <AttachmentVisionWarning />}
      {attachment.attachmentOverflow.overflow && <AttachmentOverflowWarning {...attachment.attachmentOverflow} />}
      {/* DR-15 (mockup §9): everything attached to the next message in ONE
          wrapping row directly above the card — pinned-context pills, the
          host's chips (topSlot), then the draft attachments; nothing inside
          the card but the textarea, the own-model caption and the pills row.
          `empty:hidden` keeps the strip gap-free when nothing is attached
          (the host slot's emptiness is only knowable after render, so the
          row is not conditionally mounted). */}
      <div data-testid="agent-attached-row" className="mb-2 flex flex-wrap items-center gap-1.5 empty:hidden">
        <AgentContextPills items={pinnedContext ?? []} onUnpin={(tt, id) => onUnpinContext?.(tt, id)} />
        {topSlot}
        {/* CF13: the composed string is base + these appends — `w-full` and
            the card-interior paddings are `!`-overridden so the chip group
            slots inline and wraps (6px rhythm like the rest of the row). */}
        {attachments.length > 0 && (
          <AttachmentPreview attachments={attachments} onRemove={attachment.remove} className="!w-auto !p-0 !gap-1.5 flex-wrap" />
        )}
      </div>
      <div ref={cardRef} className={cn("relative rounded-lg border bg-input-bg transition-colors duration-150", answeringAsk ? "border-accent focus-within:border-accent" : "border-border focus-within:border-border2")}>
        {attachment.isDragOver && (
          <div className="pointer-events-none absolute inset-0 z-[100] flex items-center justify-center rounded-lg border-2 border-dashed border-accent bg-accent/5">
            <span className="flex items-center gap-2 font-ui text-[calc(var(--ui-fs)+1px)] font-medium text-accent">
              <Icons.target /> {t("drop_image_here")}
            </span>
          </div>
        )}
        <input type="file" ref={attachment.fileInputRef} className="hidden" accept={attachment.accept} multiple onChange={attachment.onFileInputChange} />
        <AutoTextarea
          bare
          scrollbarSize="thin"
          className={cn(composerCls, "w-full !min-h-[55px] !px-4 !pt-[13px] !pb-2 !text-[calc(var(--ui-fs)+1px)] !leading-tight")}
          maxRows={12}
          minRows={3}
          data-testid="copilot-chat-input"
          placeholder={t(answeringAsk ? "agent_input_answering_placeholder" : "agent_input_placeholder")}
          value={draft}
          onChange={mention.handleChange}
          onSelect={mention.handleSelect}
          onClick={mention.handleClick}
          onBlur={mention.handleBlur}
          onPaste={attachment.handlePaste}
          onKeyDown={(e) => mention.handleKeyDown(e, handleKeyDown)}
        />

        {/* DR-8 (mockup §11): the own-model caption line — directly above
            the pills row (the attachments moved to the attached row above
            the card, DR-15), aligned with the row's padding. */}
        {modelCaption != null && (
          <div className="px-3 pt-2">
            <AgentModelCaption label={modelCaption} />
          </div>
        )}

        <div className="relative flex items-center gap-2 pt-1.5 pb-[9px] pl-3 pr-3">
          <AgentModelPills providerProfileId={providerProfileId} model={model} onProviderChange={onProviderChange} />

          <div className="ml-auto flex items-center gap-[9px]">
            <CustomTooltip content={t("attach_image")}>
              <button
                type="button"
                aria-label={t("attach_image")}
                className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-t3 transition-colors hover:bg-s2 hover:text-t1 disabled:opacity-45"
                onClick={() => attachment.fileInputRef.current?.click()}
                disabled={answeringAsk || attachments.length >= 5}
              >
                <Icons.paperclip />
              </button>
            </CustomTooltip>
            {isSending ? (
              <CustomTooltip content={t("agent_cancel")}>
                <button
                  type="button"
                  data-testid="copilot-cancel-btn"
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-[5px] border border-danger text-danger-text transition-colors duration-150 hover:bg-danger-dim"
                  onClick={onCancel}
                  aria-label={t("agent_cancel")}
                >
                  <Icons.close />
                </button>
              </CustomTooltip>
            ) : (
              <CustomTooltip content={t("agent_send")}>
                <button
                  type="button"
                  data-testid="copilot-send-btn"
                  className={cn(
                    "flex h-8 w-8 cursor-pointer items-center justify-center rounded-[5px] bg-accent text-on-accent transition-all duration-150 hover:brightness-110",
                    "disabled:cursor-default disabled:opacity-45 disabled:filter-none",
                  )}
                  disabled={!canSend}
                  onClick={handleSend}
                  aria-label={t("agent_send")}
                >
                  <Icons.Caret direction="r" />
                </button>
              </CustomTooltip>
            )}
          </div>
        </div>
      </div>
      {mention.popover}
    </div>
  );
}
