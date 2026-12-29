import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode, SetStateAction } from "react";
import { toast } from "sonner";
import type { AgentComposerContentAdapter } from "../../../lib/agent-host-registry.js";
import type { AgentComposerDispatch } from "../../../lib/agent-composer-dispatch.js";
import { ScrollArea } from "../scroll-area.js";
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
import { FileAttachmentPresentation } from "../../chat/file-attachment-chip.js";
import type { PendingCharacterAttachment } from "./use-agent-character-attachments.js";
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
  onSend: (content: string, attachments: Attachment[], dispatch?: AgentComposerDispatch) => void;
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
  /** Optional normal-message inspection/preparation; ask answers bypass it. */
  contentAdapter?: AgentComposerContentAdapter;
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
  /** Pending `@` character snapshots attached as one-turn markdown files (sidechat). */
  pendingCharacterAttachments?: readonly PendingCharacterAttachment[];
  onRemovePendingCharacter?: (key: string) => void;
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

const emptyComposerSnapshot = () => null;
const subscribeEmptyComposer = () => () => undefined;

/** One controlled local draft for both arms. Its read-only binding also owns
 * an edit token: batched A-B-A edits are newer input even without a render. */
export function useAgentComposerContent(props: AgentInputAreaProps, attachment: ReturnType<typeof useAgentComposerAttachments>) {
  const adapter = props.contentAdapter;
  const version = useSyncExternalStore(adapter?.subscribe ?? subscribeEmptyComposer,
    adapter?.getSnapshot ?? emptyComposerSnapshot, adapter?.getSnapshot ?? emptyComposerSnapshot);
  const [draft, setState] = useState("");
  const current = useRef<Readonly<{ text: string }>>({ text: "" });
  const mounted = useRef(false);
  const setDraft = useCallback((update: SetStateAction<string>) => {
    const text = typeof update === "function" ? update(current.current.text) : update;
    current.current = { text };
    setState(text);
  }, []);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // A new scope generation can return to the same owner/thread props.
  // Rebind the actual reader to that scope, without a second draft cache.
  useLayoutEffect(() => props.bindDraft?.(() => current.current.text), [props.bindDraft, version]);

  const files = attachment.attachments;
  const hasAnyAttachments = files.length > 0 || (props.pendingCharacterAttachments?.length ?? 0) > 0;
  const inspection = props.answeringAsk ? undefined : adapter?.inspect(draft, hasAnyAttachments);
  const notice = inspection !== undefined && !inspection.ok ? inspection.message : null;
  const canSend = !props.isSending && (props.answeringAsk ? draft.trim().length > 0
    : inspection !== undefined ? inspection.ok : draft.trim().length > 0 || hasAnyAttachments);
  const handleSend = () => {
    if (props.isSending) return;
    const captured = current.current;
    const content = captured.text.trim();
    if (props.answeringAsk) {
      // Existing text-only answer semantics: quotes and files are untouched.
      if (!content) return;
      setDraft("");
      props.onSend(content, []);
      return;
    }
    const fileIds = files.map((file) => file.id);
    const prepared = adapter?.prepare(captured.text, hasAnyAttachments, {
      onSaved: () => {
        if (!mounted.current) return;
        if (current.current === captured) setDraft("");
        for (const id of fileIds) attachment.remove(id);
      },
    });
    if (prepared !== undefined && !prepared.ok) {
      // A refusal introduced synchronously during preparation may precede a
      // render; use its localized feedback, never clear or partially send.
      if (prepared.message !== null && inspection?.ok) toast.error(prepared.message);
      return;
    }
    if (prepared?.dispatch) {
      try { props.onSend(prepared.content, files, prepared.dispatch); }
      catch (error) { prepared.dispatch.refuse(); throw error; }
      return;
    }
    const plain = prepared?.content ?? content;
    if (!plain && !hasAnyAttachments) return;
    // No-ticket hosts/sends keep their original immediate clearing timing.
    setDraft("");
    attachment.clear();
    props.onSend(plain, files);
  };
  return { draft, setDraft, canSend, handleSend, notice };
}

/** Existing attached-row chrome, with a bounded lane only for content-aware
 * hosts. The same row also exposes unresolved quotes without an input. */
export function AgentComposerAttachedRow({ children, bounded = false }: { children: ReactNode; bounded?: boolean }) {
  const row = <div data-testid="agent-attached-row" data-agent-attached-content=""
    className={cn("flex min-w-0 flex-wrap items-center gap-1.5 empty:hidden", !bounded && "mb-2")}>{children}</div>;
  return bounded ? <ScrollArea scrollbarSize="thin"
    className="mb-2 max-h-[min(20dvh,120px)] [&:has([data-agent-attached-content]:empty)]:hidden">{row}</ScrollArea> : row;
}

export function AgentComposerContentNotice({ message }: { message: string | null }) {
  return message === null ? null : <p role="status" data-testid="agent-composer-content-notice"
    className="flex w-full min-w-0 gap-2 rounded-lg border border-border bg-s2 px-2.5 py-2 font-ui text-[calc(var(--ui-fs)-2px)] text-t2">
    <span className="mt-0.5 inline-flex h-3.5 w-3.5 shrink-0 text-t3 [&>svg]:h-full [&>svg]:w-full" aria-hidden="true"><Icons.alert /></span>
    <span className="min-w-0 [overflow-wrap:anywhere]">{message}</span>
  </p>;
}

export function isAgentComposerComposing(event: React.KeyboardEvent<HTMLTextAreaElement>): boolean {
  return event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
}

export function AgentInputArea(props: AgentInputAreaProps) {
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

  // UX 2026-08-16 remark 6 — see `prefill` above. Object identity is the
  // trigger: the Shell mints a fresh object per copy click.
  useEffect(() => {
    if (prefill) setDraft(prefill.text);
  }, [prefill, setDraft]);

  const { t } = useT();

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
          onKeyDown={(e) => { if (!isAgentComposerComposing(e)) mention.handleKeyDown(e, handleKeyDown); }}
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
