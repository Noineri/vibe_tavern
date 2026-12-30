import { useEffect, useRef } from "react";
import { cn } from "../../../lib/cn.js";
import { isTextComposing } from "../../../lib/is-text-composing.js";
import { composerCls } from "../../../lib/field-tokens.js";
import { Icons } from "../icons.js";
import { AutoTextarea } from "../auto-textarea.js";
import { useT } from "../../../i18n/context.js";
import { useAgentMention } from "./use-agent-mention.js";
import { AgentContextPills } from "./AgentContextPills.js";
import { AgentModelPills, AgentModelCaption } from "./AgentModelPills.js";
import { AttachmentPreview } from "../../chat/AttachmentPreview.js";
import { FileAttachmentPresentation } from "../../chat/file-attachment-chip.js";
import { AttachmentOverflowWarning } from "../../chat/attachment-overflow-warning.js";
import { AttachmentVisionWarning } from "../../chat/attachment-vision-warning.js";
import { useAgentComposerAttachments } from "./use-agent-composer-attachments.js";
import { AgentComposerAttachedRow, AgentComposerContentNotice, useAgentComposerContent, type AgentInputAreaProps } from "./AgentInputArea.js";

/**
 * Experience-copilot input area (ER-11c, mobile). Same props + controlled
 * contract as `AgentInputArea`; only the chrome differs (compact two-row
 * surface: provider/model pills, then the textarea + send/cancel).
 *
 * Fork of `CoauthorMobileInputArea`, with the auto-grow textarea moved onto the
 * shared `AutoTextarea` (the co-author mobile hand-rolled `<textarea rows={1}>`
 * + manual height adjustment is exactly the §9 pattern this surface must NOT
 * repeat). CA-4e2: attachments come from the same shared
 * `useAgentComposerAttachments` layer as the desktop arm; no drag-and-drop on
 * the phone (Co-Author parity).
 */
export function AgentMobileInputArea(props: AgentInputAreaProps) {
  const {
    isSending,
    onCancel,
    providerProfileId,
    model,
    onProviderChange,
    modelCaption,
    prefill,
    mentionCatalog,
    pinnedContext,
    onPinContext,
    onUnpinContext,
    pendingCharacterAttachments = [],
    onRemovePendingCharacter,
    topSlot,
    answeringAsk = false,
    contextMetrics = null,
  } = props;

  // CX-6: the @-popover anchors to the input CARD (not the textarea —
  // AutoTextarea forwards no ref).
  const cardRef = useRef<HTMLDivElement | null>(null);

  const attachment = useAgentComposerAttachments({ providerProfileId, model, contextMetrics, locked: answeringAsk });
  const { attachments } = attachment;
  const { draft, setDraft, canSend, handleSend, notice } = useAgentComposerContent(props, attachment);

  const mention = useAgentMention({
    draft,
    setDraft,
    catalog: mentionCatalog ?? [],
    onPick: (item) => onPinContext?.(item),
    anchorEl: cardRef.current,
  });

  // UX 2026-08-16 remark 6 — see `prefill` on the shared props interface. Same
  // contract as the desktop input area: fresh object → replace the draft.
  useEffect(() => {
    if (prefill) setDraft(prefill.text);
  }, [prefill, setDraft]);

  const { t } = useT();

  // E4 (MOBILE_DEFECTS_ROUND_2): NO Enter-to-send on mobile — the on-screen
  // enter key is the newline key; sending happens via the send button only.
  // The mention picker still intercepts its own keys (Enter/Tab/Arrows/Escape)
  // before any fallback; desktop (AgentInputArea) keeps Enter-to-send.

  // AP-19: the ONE fallback keydown on mobile — Escape while the turn
  // streams cancels it (the controller's quiet abort; no error card). Bare
  // Enter stays the newline key (E4 above), and the picker's own Escape
  // wins while its popover is open (the hook runs before this fallback).
  const handleCancelKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape" && isSending) {
      e.preventDefault();
      onCancel();
    }
  };

  return (
    <div className="relative z-10 shrink-0 border-t border-border bg-surface px-1.5 pb-[calc(env(safe-area-inset-bottom,0px)+8px)] pt-2">
      {attachment.attachmentVisionWarning && <AttachmentVisionWarning />}
      {attachment.attachmentOverflow.overflow && <AttachmentOverflowWarning {...attachment.attachmentOverflow} />}
      {/* DR-15 (mockup §9): everything attached to the next message in ONE
          wrapping row directly above the card — pinned-context pills, the
          host's chips (topSlot), then the draft attachments; nothing inside
          the card but the caption, the pills row and the input row.
          `empty:hidden` keeps the strip gap-free when nothing is attached
          (the host slot's emptiness is only knowable after render, so the
          row is not conditionally mounted). */}
      <AgentComposerAttachedRow bounded={props.contentAdapter !== undefined}>
        <AgentComposerContentNotice message={notice} />
        <AgentContextPills items={pinnedContext ?? []} onUnpin={(tt, id) => onUnpinContext?.(tt, id)} />
        {topSlot}
        {/* CF13: the composed string is base + these appends — `w-full` and
            the card-interior paddings are `!`-overridden so the chip group
            slots inline and wraps (6px rhythm like the rest of the row). */}
        {attachments.length > 0 && (
          <AttachmentPreview attachments={attachments} onRemove={attachment.remove} className="!w-auto !p-0 !gap-1.5 flex-wrap" />
        )}
        {pendingCharacterAttachments.map((item) => (
          <FileAttachmentPresentation
            key={item.key}
            name={item.fileName}
            status={t("character_attachment_pending")}
            onRemove={onRemovePendingCharacter ? () => onRemovePendingCharacter(item.key) : undefined}
          />
        ))}
      </AgentComposerAttachedRow>
      <div ref={cardRef} className={cn("flex flex-col gap-1.5 rounded-xl border bg-s2 p-1.5 transition-colors duration-150", answeringAsk ? "border-accent" : "border-transparent")}>
        {/* DR-8 (mockup §11): the own-model caption line — above the pills
            row (the card's flex-col gap carries the spacing; responsive
            canon: no feature hidden on mobile). */}
        {modelCaption != null && <AgentModelCaption label={modelCaption} />}

        {/* Toolbar row: provider + model pills (AP-26b: the one pills
            component's mobile variant — bottom sheets, same test ids). */}
        <div className="flex flex-wrap items-center gap-2">
          <AgentModelPills mobile providerProfileId={providerProfileId} model={model} onProviderChange={onProviderChange} />
        </div>

        {/* Input row. */}
        <div className="flex items-end gap-2">
          <input type="file" ref={attachment.fileInputRef} className="hidden" accept={attachment.accept} multiple onChange={attachment.onFileInputChange} />
          <AutoTextarea
            bare
            scrollbarSize="thin"
            containerClassName="flex-1"
            className={composerCls}
            minRows={1}
            maxRows={6}
            data-testid="copilot-chat-input"
            placeholder={t(answeringAsk ? "agent_input_answering_placeholder" : "agent_input_placeholder")}
            value={draft}
            onChange={mention.handleChange}
            onSelect={mention.handleSelect}
            onClick={mention.handleClick}
            onBlur={mention.handleBlur}
            onPaste={attachment.handlePaste}
            onKeyDown={(e) => { if (!isTextComposing(e)) mention.handleKeyDown(e, handleCancelKeyDown); }}
          />
          <div className="flex shrink-0 items-center gap-[9px]">
            <button
              type="button"
              aria-label={t("attach_image")}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-s3 text-t3 transition-colors active:bg-s2 disabled:opacity-45"
              onClick={() => attachment.fileInputRef.current?.click()}
              disabled={answeringAsk || attachments.length >= 5}
            >
              <Icons.paperclip />
            </button>
            {isSending ? (
              <button
                type="button"
                data-testid="copilot-cancel-btn"
                className="flex h-9 w-9 items-center justify-center rounded-lg border border-danger text-danger-text active:bg-danger/10"
                onClick={onCancel}
              >
                <span className="text-[calc(var(--ui-fs)-3px)] font-bold">✕</span>
              </button>
            ) : (
              <button
                type="button"
                aria-label={t("send")}
                data-testid="copilot-send-btn"
                className={cn(
                  "flex h-9 w-9 items-center justify-center rounded-lg bg-accent text-on-accent active:scale-95",
                  "disabled:opacity-45",
                )}
                disabled={!canSend}
                onClick={handleSend}
              >
                <Icons.Caret direction="r" />
              </button>
            )}
          </div>
        </div>
      </div>
      {mention.popover}
    </div>
  );
}
