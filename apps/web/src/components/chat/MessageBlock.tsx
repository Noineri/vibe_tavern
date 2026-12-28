import { memo, useContext, useState, useMemo, useRef, useEffect, useLayoutEffect, type ReactNode } from "react";
import { motion, AnimatePresence, useAnimationControls, type PanInfo } from "framer-motion";
import { cn } from "../../lib/cn.js";
import type { MessageMetaContext } from "../../lib/message-meta-registry.js";
import { resolveEntityAvatarUrl } from "../../lib/avatar.js";
import { Markdown } from "../../lib/markdown.js";
import { copyText } from "../../lib/clipboard.js";

import { BottomSheet } from "../shared/BottomSheet.js";
import * as Select from "@radix-ui/react-select";
import { useDisplayMessage, useMacroContext, useMessageAuthor, useIsStreamingTarget, useStreamingRevealedFor, useEditingDraftFor } from "../../stores/chat-selectors.js";
import { useChatStore, useIsSending } from "../../stores/index.js";
import { generationMatchesBranch, usePendingUserContent } from "../../stores/chat-store.js";
import { useProviderDataStore } from "../../stores/provider-data-store.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { useMessageAiEditorStore } from "../../stores/message-ai-editor-store.js";
import type { MessageBlockProps } from "../play/play-mode-types.js";
import { Icons } from "../shared/icons.js";
import { AutoTextarea } from "../shared/auto-textarea.js";
import { MobileExpandTextarea } from "../shared/MobileExpandTextarea.js";
import { useT } from "../../i18n/context.js";
import { brandId, parseStoredAttachments, REGEX_PLACEMENT, resolveAssistantPrefillSupport, type ChatId, type RegexPreset } from "@vibe-tavern/domain";
import { filterRegexPresets } from "@vibe-tavern/prompt-pipeline";
import { deriveVariantDisplayText } from "../../lib/variant-display-text.js";
import { useActiveRegexPresets } from "../../hooks/use-active-regex-presets.js";
import "./MessageReasoning.js";
import "./CoauthorToolActivitySlot.js";
import "./message-slots/objective-zone.js";
import "./message-slots/scene-zone.js";
import { useSceneGenerationStore, isVariantSceneGenerating } from "../../stores/scene-generation-store.js";
import { cancelSceneAction } from "../../stores/api-actions/chat-actions.js";
import { useChatController } from "../../hooks/use-chat-controller.js";
import { replaceUiMacros } from "../../lib/macros.js";
import { useIsMobile } from "../../hooks/use-mobile.js";
import { MessageShell, type MessageShellAuthorInfo } from "./MessageShell.js";
import { ImageGenSlotControls } from "./ImageGenSlotControls.js";
import { useMessageNarration } from "./use-message-narration.js";
import { selectSidechatServedChatModes } from "../../api/agent-kind-served-modes.js";
import { useBootstrapStore } from "../../stores/api-actions/bootstrap-actions.js";
import { useSidechatOpenStore } from "../../stores/sidechat-open-store.js";
import { useSidechatMobileStore } from "../../stores/sidechat-mobile-store.js";
import { useSidechatVariantAttachmentsStore } from "../../stores/sidechat-variant-attachments-store.js";
import type { DiscussScope } from "./DiscussInSidechatMenu.js";
import { DestructiveConfirmModal } from "../shared/destructive-confirm-modal.js";
import { StreamingMarkdown } from "./StreamingMarkdown.js";
import { AttachmentGrid } from "./AttachmentGrid.js";
import { MobileVariantCarousel, type MobileVariantCarouselHandle } from "./variants/mobile-variant-carousel.js";
import { MessageScrollContext } from "./message-scroll-context.js";
import { VariantControls } from "./variants/variant-controls.js";
import { GenerationDots } from "./variants/generation-dots.js";
import type { SwipeDirection, VariantPickerItem } from "./variants/types.js";
import { deriveVariantPickerItems } from "./variants/variant-picker-items.js";
import { PendingUserMessage } from "./pending/pending-user-message.js";
import { PendingAssistantMessage } from "./pending/pending-assistant-message.js";
import { SidechatQuoteSource } from "./sidechat/sidechat-quote-source.js";

/** Stable empty array for the pickerItems fallback (variantCount <= 6). */
const EMPTY_PICKER_ITEMS: VariantPickerItem[] = [];

/** Stable empty array for the display-regex fallback (no applicable presets). */
const EMPTY_REGEX_PRESETS: RegexPreset[] = [];

type VariantControlsOverlayState = {
  rect: DOMRectReadOnly;
};

export const MessageBlock = memo(function MessageBlock(input: MessageBlockProps) {
  const { t } = useT();
  const chat = useChatController();
  const revealMessageStart = useContext(MessageScrollContext);
  const [copied, setCopied] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [variantControlsOverlay, setVariantControlsOverlay] = useState<VariantControlsOverlayState | null>(null);
  const variantControlsRef = useRef<HTMLSpanElement>(null);
  const mobileCarouselRef = useRef<MobileVariantCarouselHandle>(null);
  const variantOverlayTimerRef = useRef<number | undefined>(undefined);

  // Read ALL display data from memoized selector — re-renders only when THIS message changes
  const msg = useDisplayMessage(input.messageId);
  const quoteVersion = useSnapshotStore((s) => s.messagesById[input.messageId]);
  const authorInfo = useMessageAuthor();
  const macroContext = useMacroContext();

  const editingMessageId = useChatStore(s => s.editingMessageId);
  // LAG-1: edit text reaches only the block being edited — every other block
  // gets the stable "" and never re-renders per keystroke (shared derivation
  // with the co-author turn parts in chat-selectors.ts).
  const editingDraft = useEditingDraftFor(input.messageId);
  const isSending = useIsSending();
  const messageActionId = useChatStore(s => s.messageActionId);
  // LS-4a: Continue rides the SAME prefill capability the backend registry
  // resolves per protocol (a continuation IS a prefill of the existing text).
  // Narrow primitive selector — no re-render on unrelated profile mutations.
  const activeProfilePreset = useProviderDataStore((s) => s.profiles.find((p) => p.isActive)?.providerPreset ?? null);
  const canContinueByCapability = resolveAssistantPrefillSupport(activeProfilePreset).supported;
  const isCoauthorMode = useSnapshotStore(s => s.activeChat?.mode === "coauthor");
  // SC-18: the sidechat's served-chat gate lives on these two subscriptions
  // (placed with the other store reads, before any early return — the pure
  // `canDiscussInSidechat` derivation sits below beside `canAiEdit`).
  const activeChatMode = useSnapshotStore((s) => s.activeChat?.mode);
  const agentKindSettings = useBootstrapStore((s) => s.data?.agentKindSettings);
  // Narrow primitive selector — only the active chat's pending user content.
  // Replaces reading it off the whole activeGen object (which mutated every tick).
  const pendingUserMessageContent = usePendingUserContent();
  const activeCharacterId = useSnapshotStore((s) => s.activeChat?.characterId ?? null);
  const activePersonaId = useSnapshotStore((s) => s.activeChat?.personaId ?? null);
  const narrationTextRef = useRef("");
  const narrationHook = useMessageNarration(
    input.messageId,
    activeCharacterId ? String(activeCharacterId) : null,
    activePersonaId ? String(activePersonaId) : null,
    () => narrationTextRef.current,
  );
  // Source-agnostic streaming identity: reads streamingMessageId, so non-target
  // blocks get `false` / EMPTY and never re-render on a streaming tick.
  const isStreamingTarget = useIsStreamingTarget(input.messageId);
  const streamingReveal = useStreamingRevealedFor(input.messageId);

  // ── ALL hooks must be called before any early return (React Rules of Hooks) ──

  // Macros for variants — use safe defaults when msg is null
  const variants = useMemo(() => {
    if (!msg?.variants || !macroContext) return msg?.variants ?? [];
    return msg.variants.map(v => ({
      ...v,
      content: isCoauthorMode ? v.content : replaceUiMacros(v.content, macroContext),
    }));
  }, [msg?.variants, macroContext, isCoauthorMode]);

  const selectedVariantDbIndex = msg?.selectedVariantIndex ?? null;
  const selectedVariantIndex = useMemo(() => {
    if (variants.length === 0) return 0;
    if (selectedVariantDbIndex !== null) {
      const position = variants.findIndex((variant) => variant.variantIndex === selectedVariantDbIndex);
      if (position >= 0) return position;
    }
    const selectedFlagPosition = variants.findIndex((variant) => variant.isSelected);
    return selectedFlagPosition >= 0 ? selectedFlagPosition : 0;
  }, [variants, selectedVariantDbIndex]);
  const variantCount = variants.length;

  // Greeting logic
  const isGreeting = !!msg && input.isFirstAssistant;
  const isUser = msg?.role === "user";

  // -- Variant slide: direction derived locally to prevent phantom renders --
  const prevVariantIndexRef = useRef(selectedVariantIndex);
  const directionRef = useRef(1);
  const hasMountedVariantRef = useRef(false);

  if (selectedVariantIndex !== prevVariantIndexRef.current) {
    directionRef.current = selectedVariantIndex > prevVariantIndexRef.current ? 1 : -1;
    prevVariantIndexRef.current = selectedVariantIndex;
  }
  const direction = directionRef.current;
  const shouldAnimateVariant = hasMountedVariantRef.current;
  useEffect(() => {
    hasMountedVariantRef.current = true;
  }, []);

  useEffect(() => {
    return () => {
      if (variantOverlayTimerRef.current !== undefined) window.clearTimeout(variantOverlayTimerRef.current);
    };
  }, []);

  // Streaming text — only populated for the streaming-target block (see
  // useStreamingRevealedFor). Non-target blocks receive the stable EMPTY
  // sentinel, so these are "" and never trigger downstream re-renders.
  const globalStreamingRevealedText = streamingReveal.revealedText;
  const globalStreamingReasoning = streamingReveal.reasoningText;

  // Separator logic — uses the hoisted prevRole prop instead of subscribing
  // to the full messageOrder array.
  const showSeparator = useMemo(() => {
    if (input.index === 0 || !input.prevRole || !msg) return false;
    return !isBreakoutRole(input.prevRole) && !isBreakoutRole(msg.role);
  }, [input.index, input.prevRole, msg?.role]);

  // ── All hooks below MUST run before any early return (React Rules of Hooks).
  // During a chat switch, `clearMessages()` makes `msg` null on a already-mounted
  // MessageBlock. If we early-return before finishing the hook list, React
  // detects fewer hooks than the previous render → React error #300 → blank page.
  const isMobile = useIsMobile();
  const selectedVariant = variants[selectedVariantIndex] ?? variants[0];
  // Preset name is baked on the variant at generation time (immutable text, no
  // FK to a preset row) — read directly instead of resolving id → name.
  const presetName = selectedVariant?.presetName ?? null;
  // Q5: per-variant picker items for the jump browser (>6 variants). Resolves
  // variantId + displayIndex + modelLabel + presetName for EVERY variant once;
  // the dropdown rows read from this. Skipped when variantCount <= 6 (the
  // simple counter stays). variantId is the immutable message_variants.id —
  // stars key on it so they survive variant deletion / index compaction.
  const pickerItems = useMemo(() => {
    if (variantCount <= 6) return EMPTY_PICKER_ITEMS;
    return deriveVariantPickerItems(variants);
  }, [variants, variantCount]);

  // ── Display-mode regex seam (RX-13) ──────────────────────────────────────
  // Display-affecting presets (ST `markdownOnly` — apply-target "display" and
  // "display+prompt") transform the RENDERED text only; the store is never
  // written. Placement maps to this message's role (USER_INPUT = user pane,
  // AI_OUTPUT = assistant pane); depth counts from the end of history (ST:
  // depth 0 = last message). Selectors stay primitive / reference-stable
  // (messageOrder.LENGTH, not the array) so the render-isolation invariant
  // (message-block-isolation.test.tsx) keeps holding.
  const regexCharacterId = useSnapshotStore((s) => s.activeChat?.characterId ?? null);
  const regexPresetId = useSnapshotStore((s) => s.activeChat?.promptPresetId ?? null);
  const regexHistoryLength = useSnapshotStore((s) => s.messageOrder.length);
  const displayRegexPresets = useActiveRegexPresets(regexCharacterId, regexPresetId);
  const applicableDisplayRegex = useMemo(() => {
    if (!msg) return EMPTY_REGEX_PRESETS;
    const placement =
      msg.role === "user"
        ? REGEX_PLACEMENT.UserInput
        : msg.role === "assistant"
          ? REGEX_PLACEMENT.AiOutput
          : null;
    if (placement === null) return EMPTY_REGEX_PRESETS;
    // Depth of THIS message from the end of history (ST: 0 = last message).
    const depth = regexHistoryLength - 1 - input.index;
    const applicable = filterRegexPresets(displayRegexPresets, { placement, depth })
      // Display seam: only display-affecting modes (ST markdownOnly).
      // promptOnly-only presets belong to the assembled-prompt seam and must
      // NOT change the render; persist presets already wrote the stored text.
      .filter((preset) => preset.markdownOnly);
    return applicable.length > 0 ? applicable : EMPTY_REGEX_PRESETS;
  }, [msg, displayRegexPresets, regexHistoryLength, input.index]);
  // Keep canonical/macro-only variants for metadata and actions. Both render
  // paths consume this separate display derivation, so a landing never
  // applies the regex a second time or writes display text into the store.
  const displayVariants = useMemo(() => variants.map((variant) => ({
    ...variant,
    content: deriveVariantDisplayText(variant.content, {
      macroContext, presets: applicableDisplayRegex, resolveBaseMacros: false,
    }),
  })), [variants, applicableDisplayRegex, macroContext]);
  const regexDisplayContent = useMemo(() => {
    if (!msg) return null;
    return displayVariants[selectedVariantIndex]?.content ?? deriveVariantDisplayText(msg.displayContent, {
      macroContext, presets: applicableDisplayRegex, resolveBaseMacros: false,
    });
  }, [msg, displayVariants, selectedVariantIndex, applicableDisplayRegex, macroContext]);

  if (input.messageId === "__pending-user") {
    return <PendingUserMessage />;
  }
  if (input.messageId === "__pending-assistant") {
    return <PendingAssistantMessage />;
  }

  if (!msg || !authorInfo) return null;

  // ── Derived values (non-hook, safe to be after return) ──

  // Author info
  const author: MessageShellAuthorInfo = input.authorOverride ?? (isUser
    ? { name: authorInfo.persona?.name ?? "", avatarAssetId: authorInfo.persona?.avatarAssetId ?? null, avatarCropJson: authorInfo.persona?.avatarCropJson ?? null, avatarSrc: authorInfo.persona ? resolveEntityAvatarUrl({ kind: "personas", id: authorInfo.persona.id, avatarExt: authorInfo.persona.avatarExt, avatarAssetId: authorInfo.persona.avatarAssetId, updatedAt: authorInfo.persona.updatedAt }) : null }
    : { name: authorInfo.character.name, avatarAssetId: authorInfo.character.avatarAssetId, avatarCropJson: authorInfo.character.avatarCropJson, avatarSrc: resolveEntityAvatarUrl({ kind: "characters", id: authorInfo.character.id, avatarExt: authorInfo.character.avatarExt, avatarAssetId: authorInfo.character.avatarAssetId, updatedAt: authorInfo.character.updatedAt }) });

  // UI State
  const isEditing = editingMessageId === input.messageId;
  const isBusy = isSending || messageActionId === input.messageId;

  const isLast = input.isLast;
  const isLastAssistant = isLast && msg.role === "assistant";

  const isGenerating =
    !isGreeting &&
    msg.role === "assistant" &&
    isSending &&
    !pendingUserMessageContent &&
    isLastAssistant;

  // Server sets message.content = selected variant's content at load time,
  // but client-side switching only changes selectedVariantIndex.
  // Read the actual variant text directly.
  const selectedVariantBackendIndex = selectedVariant?.variantIndex ?? selectedVariantIndex;

  const activeContent = selectedVariant ? selectedVariant.content : msg.displayContent;

  // Display regex (RX-13): transformed render text when display-affecting
  // presets apply; identical to activeContent otherwise. The STREAMING path
  // (activeStreamingRevealedText → StreamingMarkdown) is deliberately NOT
  // transformed — a partial stream would double-apply partial matches; the
  // settled render picks the transform up the moment streaming ends.
  const renderContent = regexDisplayContent ?? activeContent;

  // ── IG-CF6 (IMAGE_GENERATION_PLAN): pure image-slot detection ──
  // IG-14 made the slot an assistant message for the variant machinery, but
  // an empty-content message whose every attachment is a generated image is
  // a DIFFERENT MESSAGE KIND, not a text message: it renders as an image
  // (AttachmentGrid → ImageBlock) with the slot's own controls replacing the
  // text action row (owner review 2026-09-15). Any text content or any
  // non-imageGen attachment disqualifies — that message is a text message
  // (with images attached) and keeps the full text surface.
  const slotAttachments = msg.attachments ?? [];
  const isPureImageSlot =
    msg.role === "assistant" &&
    !(renderContent ?? "").trim() &&
    slotAttachments.length > 0 &&
    slotAttachments.every((a) => a.imageGen !== undefined);

  const canBranch = !isGreeting && !isCoauthorMode;
  const canRegenerate = !isGreeting && isLastAssistant && !isCoauthorMode;
  // LS-4a: same last-message gate as regenerate (owner: Continue lives on the
  // LAST AI reply) + the shared prefill capability gate. Coauthor chats are
  // excluded alongside the other row actions.
  const canContinue = canRegenerate && canContinueByCapability;
  const canResend = isLast && msg.role === "user" && !pendingUserMessageContent;
  const canSwitchVariant = (isLast || isPureImageSlot) && !isCoauthorMode;

  // ── IG-CF11 (mobile swipe zone): a pure image slot's variant panels carry
  // no text, so the mobile carousel's Markdown panels collapsed to ~0 height —
  // the swipe gesture had no surface (owner defect 2026-09-29: on phones only
  // the chevron buttons worked). On mobile the carousel now renders the image
  // per panel. The per-position set resolution mirrors the store's
  // selectVariant EXACTLY (variant's own set → row-set shadow → current set),
  // so a panel's preview is always what the store resolves when the swipe
  // lands there — never a stale-by-guess image.
  const mobileImageSlotCarousel = isMobile && isPureImageSlot && variantCount > 1 && canSwitchVariant;
  const carouselPanelAttachments = mobileImageSlotCarousel
    ? variants.map((v) =>
        v.attachmentsJson != null
          ? parseStoredAttachments(v.attachmentsJson)
          : (msg.messageLevelAttachments ?? msg.attachments))
    : undefined;
  const renderImagePanel =
    carouselPanelAttachments
      ? (position: number) => {
          const atts = carouselPanelAttachments[position];
          if (!atts || atts.length === 0) return null;
          // No `variantIndex`: the IF-4a slide idiom must not animate inside
          // a panel — the carousel track already owns the swipe motion.
          return <AttachmentGrid attachments={atts} messageId={msg.id} />;
        }
      : undefined;
  const canAiEdit = !isGreeting && !isCoauthorMode && msg.role === "assistant" && !!selectedVariant;
  // SC-18: «Discuss in the sidechat» — assistant messages of chats the
  // sidechat serves (the served-modes selector, never a hard-coded mode).
  // Empty before the bootstrap kind-settings land, so the entry stays hidden
  // until the map arrives.
  const isSidechatServed = activeChatMode !== undefined && selectSidechatServedChatModes(agentKindSettings).includes(activeChatMode);
  const canDiscussInSidechat = msg.role === "assistant" && isSidechatServed;
  const quoteBody = (content: ReactNode) => selectedVariant && quoteVersion && isSidechatServed && (msg.state === "complete" || msg.state === "edited")
    && (msg.role === "user" || msg.role === "assistant") && !isEditing && !isStreamingTarget ? (
      <SidechatQuoteSource version={quoteVersion}
        source={{ kind: "rp", chatId: msg.chatId, branchId: msg.branchId, messageId: msg.id, variantId: selectedVariant.id }}
        label={t("sidechat_quote_rp_source", { speaker: author.name, n: selectedVariantIndex + 1 })}
        isCurrent={() => {
          const state = useChatStore.getState(), generation = state.generations[msg.chatId];
          return useSnapshotStore.getState().messagesById[msg.id] === quoteVersion && state.editingMessageId !== msg.id
            && !(generation?.isSending && generation.streamingMessageId === msg.id && generationMatchesBranch(generation, msg.branchId));
        }}>{content}</SidechatQuoteSource>
    ) : content;
  // TPE-14: the inverse gate — "prepare for narration" is offered on
  // greetings only (the editor opens directly in annotate mode).
  const canAiAnnotate = isGreeting && !isCoauthorMode && msg.role === "assistant" && !!selectedVariant;

  // TPE-1 (AN-1): narration prefers the selected variant's TTS annotation —
  // it's the content plus inserted expressive tags, authored FOR narration,
  // so it's used verbatim (the tag-preservation wrapper downstream keeps the
  // tags alive through the D26 mode filters). No annotation → screen text.
  narrationTextRef.current = selectedVariant?.ttsAnnotation ?? renderContent ?? "";
  const greetingActive = isGreeting && !isUser && variantCount > 1;

  const isStreamingHere = !isUser && isStreamingTarget && !!(globalStreamingRevealedText || globalStreamingReasoning);
  const activeStreamingRevealedText = isStreamingHere ? globalStreamingRevealedText : "";
  const activeStreamingReasoning = isStreamingHere ? globalStreamingReasoning : null;

  // Reasoning from persisted variant data only (not streaming)
  const reasoningText = selectedVariant?.reasoning || null;
  const reasoningDuration = selectedVariant?.reasoningDurationMs ?? null;

  const handleSelectVariant = (targetIndex: number, swipeDirection: SwipeDirection) => {
    const controlsRect = variantControlsOverlay?.rect ?? variantControlsRef.current?.getBoundingClientRect();
    if (!isMobile && controlsRect) {
      setVariantControlsOverlay({ rect: controlsRect });
      if (variantOverlayTimerRef.current !== undefined) window.clearTimeout(variantOverlayTimerRef.current);
      variantOverlayTimerRef.current = window.setTimeout(() => {
        setVariantControlsOverlay(null);
        variantOverlayTimerRef.current = undefined;
      }, 450);
    }

    const targetVariant = variants[targetIndex];
    if (!targetVariant) return;
    useSnapshotStore.getState().selectVariant(msg.id, targetVariant.variantIndex, swipeDirection);
    chat.handleSelectMessageVariant(msg.id, targetVariant.variantIndex);
  };

  const handleRequestVariant = (targetIndex: number, swipeDirection: SwipeDirection) => {
    if (isMobile && mobileCarouselRef.current) mobileCarouselRef.current.selectVariant(targetIndex);
    else handleSelectVariant(targetIndex, swipeDirection);
  };

  // ── Greeting counter controls ──
  const greetingControls = greetingActive ? (
    <span className="ml-auto flex items-center gap-1 text-[calc(var(--ui-fs)-3px)] text-t3">
      <button type="button"
        className={cn("cursor-pointer text-t3 transition-colors duration-100", isMobile ? "active:text-accent" : "hover:text-accent")}
        disabled={!canSwitchVariant || selectedVariantIndex <= 0}
        onClick={() => { handleRequestVariant(Math.max(0, selectedVariantIndex - 1), -1); }}
      >◀</button>
      {t("greeting_counter", { n: selectedVariantIndex + 1, total: variantCount })}
      <button type="button"
        className={cn("cursor-pointer text-t3 transition-colors duration-100", isMobile ? "active:text-accent" : "hover:text-accent")}
        disabled={!canSwitchVariant || selectedVariantIndex >= variantCount - 1}
        onClick={() => { handleRequestVariant(Math.min(variantCount - 1, selectedVariantIndex + 1), 1); }}
      >▶</button>
    </span>
  ) : undefined;

  const desktopVariantControls = (
    <VariantControls
      controlsRef={variantControlsRef}
      hidden={!!variantControlsOverlay}
      isBusy={isBusy}
      swipeWhileBusy={isPureImageSlot}
      messageId={msg.id}
      selectedVariantIndex={selectedVariantIndex}
      variantCount={variantCount}
      items={pickerItems}
      onSelectVariant={handleSelectVariant}
    />
  );

  // ── Variant controls (mobile) ──
  const mobileVariantControls = (
    <VariantControls
      mobile
      isBusy={isBusy}
      swipeWhileBusy={isPureImageSlot}
      messageId={msg.id}
      selectedVariantIndex={selectedVariantIndex}
      variantCount={variantCount}
      items={pickerItems}
      onSelectVariant={handleRequestVariant}
    />
  );

  const reasoningForSlot = !isUser && !isEditing
    ? {
        reasoning: isStreamingHere ? (activeStreamingReasoning || reasoningText) : reasoningText,
        reasoningDurationMs: reasoningDuration,
      }
    : null;

  // ── Message content rendering ──
  // forks: 1 — the agent-shell edit (AgentEditMessage.tsx, AP-12)
  const messageContent = isEditing ? (
    <>
      <MobileExpandTextarea
        value={editingDraft}
        onChange={(v) => useChatStore.getState().setEditingDraft(v)}
        label={t("edit")}
      >
        <AutoTextarea
          className="!border-accent !px-3.5 !py-3 !font-body !text-[length:var(--mfs)] !text-msg-t1 leading-[1.65]"
          minRows={7}
          value={editingDraft}
          onChange={e => useChatStore.getState().setEditingDraft(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape') chat.handleCancelEdit(); }}
          autoFocus
        />
      </MobileExpandTextarea>
      <div className="mt-1.5 flex gap-1.5">
        <button type="button"
          className="cursor-pointer rounded-[5px] bg-accent px-3 py-[5px] font-ui text-[calc(var(--ui-fs)-2px)] leading-4 font-medium text-on-accent transition-all duration-100 hover:brightness-110"
          disabled={isBusy}
          onClick={() => void chat.handleSaveMessageEdit(msg.id)}
        >{t("save_edit")}</button>
        <button type="button"
          className="cursor-pointer rounded-[5px] bg-s2 px-3 py-[5px] font-ui text-[calc(var(--ui-fs)-2px)] leading-4 font-medium text-t2 transition-all duration-100 hover:bg-s3"
          disabled={isBusy}
          onClick={chat.handleCancelEdit}
        >{t("cancel_edit")}</button>
      </div>
    </>
  ) : isUser ? (
    <div
      className={cn(
        "my-0.5 rounded-md bg-user-bg user-message-fill",
        isCoauthorMode ? "coauthor-user-message-fill" : "rp-user-message-fill",
        !isMobile && "px-4 py-[13px]",
      )}
      style={isMobile ? { padding: '10px 12px' } : undefined}
    >
      <div translate="yes" className="font-body text-[length:var(--mfs)] leading-[1.65] text-msg-t1 opacity-88 [&_em]:italic [&_em]:text-msg-t2">
        {quoteBody(<Markdown text={renderContent} />)}
      </div>
      <AttachmentGrid attachments={msg.attachments} messageId={msg.id} />
    </div>
  ) : isGenerating && !renderContent?.trim() ? (
    <div className={isMobile ? "my-0.5 w-full" : ""}>
      <div className="font-body text-[length:var(--mfs)] leading-[1.65] text-msg-t1 [&_em]:italic [&_em]:text-msg-t2">
        <GenerationDots label={t("generating_response")} />
      </div>
    </div>
  ) : isStreamingHere ? (
    <div className={isMobile ? "my-0.5 w-full" : ""}>
      <div translate="yes" className="font-body text-[length:var(--mfs)] leading-[1.65] text-msg-t1 [&_em]:italic [&_em]:text-msg-t2">
        <StreamingMarkdown
          text={activeStreamingRevealedText}
          indicator={<GenerationDots label={t("generating_response")} />}
        />
      </div>
    </div>
  ) : (
    <div>
      {isMobile && variantCount > 1 && canSwitchVariant ? (
        <MobileVariantCarousel
          ref={mobileCarouselRef}
          onBeforeSelect={revealMessageStart ?? undefined}
          selectedVariantIndex={selectedVariantIndex}
          variants={displayVariants}
          isBusy={isBusy}
          swipeWhileBusy={isPureImageSlot}
          onSelectVariant={handleSelectVariant}
          renderPanel={renderImagePanel ?? ((position) => (
            <div className="font-body text-[length:var(--mfs)] leading-[1.65] text-msg-t1 [&_em]:italic [&_em]:text-msg-t2">
              {position === selectedVariantIndex ? quoteBody(<Markdown text={displayVariants[position]?.content ?? ""} />)
                : <Markdown text={displayVariants[position]?.content ?? ""} />}
            </div>
          ))}
        />
      ) : (
        <div className="relative overflow-hidden">
          <AnimatePresence initial={false}>
            <motion.div
              key={`v-${selectedVariantIndex}`}
              initial={shouldAnimateVariant ? { x: direction * 40, opacity: 0 } : false}
              animate={{ x: 0, opacity: 1 }}
              transition={{ type: "spring", stiffness: 400, damping: 35 }}
              translate="yes"
              className="font-body text-[length:var(--mfs)] leading-[1.65] text-msg-t1 [&_em]:italic [&_em]:text-msg-t2"
            >
              {/* IG-CF6: a pure image slot has no text body — the empty
                  Markdown shell renders nothing and only adds a stray
                  zero-content block above the image. */}
              {!isPureImageSlot && quoteBody(<Markdown text={renderContent} />)}
            </motion.div>
          </AnimatePresence>
        </div>
      )}
      {/* IG-CF11: the mobile image-slot carousel renders the image panels
          itself — a second AttachmentGrid below would duplicate the current
          variant's image. */}
      {!mobileImageSlotCarousel && (
        <AttachmentGrid attachments={msg.attachments} messageId={msg.id} variantIndex={selectedVariantIndex} />
      )}
      {isGenerating && <GenerationDots label={t("generating_response")} />}
    </div>
  );

  const confirmDeleteMessage = async () => {
    setDeleteConfirmOpen(false);
    // SCN-13: cancel any in-flight Scene job for this message's variants before
    // the delete removes the rows, so the coordinator slot is freed. Best-effort
    // — a cancel failure must not block the user's delete.
    const chatId = brandId<ChatId>(authorInfo.activeChatId);
    const gen = useSceneGenerationStore.getState().generating;
    for (const v of msg.variants) {
      if (gen.has(v.id)) {
        try { await cancelSceneAction(chatId, { branchId: msg.branchId, messageId: msg.id, variantId: v.id }); }
        catch { /* best-effort: delete proceeds regardless */ }
      }
    }
    await chat.handleDeleteMessage(msg.id);
  };

  const confirmDeleteVariant = async () => {
    setDeleteConfirmOpen(false);
    // SCN-13: cancel the selected variant's Scene job (if generating) before
    // deleting the variant, freeing the coordinator slot.
    const variantId = selectedVariant?.id;
    const chatId = brandId<ChatId>(authorInfo.activeChatId);
    if (variantId && isVariantSceneGenerating(variantId)) {
      try { await cancelSceneAction(chatId, { branchId: msg.branchId, messageId: msg.id, variantId }); }
      catch { /* best-effort: delete proceeds regardless */ }
    }
    await chat.handleDeleteVariant(msg.id, selectedVariantBackendIndex);
  };

  const hasSwipes = variantCount > 1 && !isCoauthorMode;

  // Edit entrypoint. Editing is NEVER blocked by Scene generation: the record
  // is a persisted fact, and a concurrent Scene job simply discards its result
  // on the source-content drift check at commit, leaving the prior record intact.
  const handleEditClick = async () => {
    if (isBusy) return;
    chat.handleStartEdit(msg);
  };

  const handleAiEditClick = () => {
    if (isBusy) return;
    const variantId = selectedVariant?.id;
    if (!variantId) return;
    useMessageAiEditorStore.getState().openEditor({
      requestedMode: "message_edit",
      targetChatId: brandId<ChatId>(authorInfo.activeChatId),
      targetMessageId: msg.id,
      selectedVariantId: variantId,
    });
  };

  // TPE-14: greeting-only entry into annotate mode. No variant is captured
  // — the modal resolves the live selected variant as its single source.
  const handleAiAnnotateClick = () => {
    if (isBusy) return;
    useMessageAiEditorStore.getState().openEditor({
      requestedMode: "message_tts_annotate",
      targetChatId: brandId<ChatId>(authorInfo.activeChatId),
      targetMessageId: msg.id,
    });
  };

  // SC-18: «Discuss in the sidechat» — parks the variants as sidechat
  // composer chips (scope "selected" = the RP-selected variant only,
  // "all" = every variant of the message), turns the sidechat on, and on
  // mobile switches to the «Sidechat» tab. The RP selection never changes.
  const handleDiscussInSidechat = (scope: DiscussScope) => {
    if (isBusy) return;
    const targets = scope === "selected"
      ? (selectedVariant !== undefined ? [selectedVariant] : [])
      : variants;
    if (targets.length === 0) return;
    useSidechatVariantAttachmentsStore.getState().attachVariants(
      authorInfo.activeChatId,
      msg.branchId,
      targets.map((v) => ({
        messageId: msg.id,
        variantId: v.id,
        variantNumber: v.variantIndex + 1,
        selected: v.variantIndex === (selectedVariant?.variantIndex ?? selectedVariantIndex),
      })),
    );
    useSidechatOpenStore.getState().setOpen(authorInfo.activeChatId, true);
    if (isMobile) useSidechatMobileStore.getState().setTab("sidechat");
  };

  // ── Message metadata context (variant-scoped provenance) ──
  const metaCtx: MessageMetaContext = {
    chatId: authorInfo.activeChatId,
    messageId: msg.id,
    messageRole: msg.role,
    variant: selectedVariant ?? null,
    variantIndex: selectedVariantIndex,
    isStreaming: isGenerating,
    isCoauthorTurn: false,
    presetName,
    tokenCount: msg.tokenCount,
    // Per-variant timestamp: show the SELECTED variant's real creation time
    // (each variant is its own generation with its own `createdAt`), not the
    // message's — otherwise swiping always shows the first variant's time.
    createdAt: selectedVariant?.createdAt ?? msg.createdAt,
    diceRolls: msg.diceRolls ?? [],
    experienceReports: msg.experienceReports,
    storyCards: msg.storyCards,
  };

  return (
    <>
    {deleteConfirmOpen && (
      <DestructiveConfirmModal
        title={t("delete_message_title")}
        body={t("delete_message_body")}
        confirmLabel={t(hasSwipes ? "delete_message_btn" : "delete")}
        onConfirm={() => void confirmDeleteMessage()}
        onCancel={() => setDeleteConfirmOpen(false)}
        secondaryLabel={hasSwipes ? t("delete_swipe_btn") : undefined}
        onSecondary={hasSwipes ? () => void confirmDeleteVariant() : undefined}
      />
    )}
    <MessageShell
      messageId={msg.id}
      chatId={authorInfo.activeChatId}
      role={msg.role}
      showSeparator={showSeparator}
      author={author}
      isUser={isUser}
      isGreeting={isGreeting}
      isEditing={isEditing}
      isGenerating={isGenerating}
      isBusy={isBusy}
      isBranching={messageActionId === input.messageId}
      canBranch={canBranch}
      canRegenerate={canRegenerate}
      canResend={canResend}
      canContinue={canContinue}
      canAiEdit={canAiEdit}
      canDiscussInSidechat={canDiscussInSidechat}
      canAiAnnotate={canAiAnnotate}
      selectedVariantIndex={selectedVariantIndex}
      variantCount={isCoauthorMode ? 1 : variantCount}
      canSwitchVariant={canSwitchVariant}
      metaCtx={metaCtx}
      copied={copied}
      slotExtras={{ reasoning: reasoningForSlot }}
      variantControlsOverlay={variantControlsOverlay}
      variantControlsRef={variantControlsRef}
      greetingControls={greetingControls}
      desktopVariantControls={desktopVariantControls}
      mobileVariantControls={mobileVariantControls}
      narrating={narrationHook.narrating}
      imageSlot={isPureImageSlot}
      slotMeta={
        isPureImageSlot && slotAttachments[0]?.imageGen !== undefined ? (
          <>
            {/* C-B: the mode's display name (t(`image_gen_mode_${mode}`))
             * + the generation model — the same quiet chrome as the text
             * message's metadata bar. The testid rides the mode span (the
             * label's old home was the controls row). Model ids are user
             * data: `break-all` is the overflow contract for extreme ids
             * (the line wraps, never truncates mid-token). */}
            <span data-testid="image-gen-slot-mode">{t(`image_gen_mode_${slotAttachments[0].imageGen.mode}`)}</span>
            {slotAttachments[0].imageGen.model && (
              <span data-testid="image-gen-slot-model" className="break-all">{slotAttachments[0].imageGen.model}</span>
            )}
          </>
        ) : undefined
      }
      slotControls={
        isPureImageSlot ? (
          <ImageGenSlotControls
            attachments={slotAttachments}
            messageId={msg.id}
            characterId={activeCharacterId}
            chatId={authorInfo.activeChatId}
          />
        ) : undefined
      }
      actions={{
        onCopy: async () => {
          const result = await copyText(msg.displayContent);
          if (result.ok) {
            setCopied(true);
            setTimeout(() => setCopied(false), 1000);
          }
        },
        onEdit: () => void handleEditClick(),
        onAiEdit: () => handleAiEditClick(),
        onAiAnnotate: () => handleAiAnnotateClick(),
        onDiscussInSidechat: (scope) => handleDiscussInSidechat(scope),
        onDelete: () => setDeleteConfirmOpen(true),
        onBranch: () => void chat.handleFork(msg.id),
        onRegenerate: () => void chat.handleRegenerateMessage(msg.id),
        onContinue: () => void chat.handleContinueMessage(msg.id),
        onResend: () => void chat.handleResend(),
        ...(msg.role === "assistant" && narrationHook.available ? { onNarrate: narrationHook.onNarrate } : {}),
      }}
    >
      {messageContent}
    </MessageShell>
    </>
  );
});


// ────────────────────────────────────────────────────────────────────────────
// Utilities
// ────────────────────────────────────────────────────────────────────────────

function isBreakoutRole(role: string): boolean {
  return role === "tool";
}
