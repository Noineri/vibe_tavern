import { useEffect, useRef, useState } from "react";
import type { StoryCard as StoryCardData, StoryDeck, StoryTarotCard } from "@vibe-tavern/api-contracts";
import { brandId, STORY_STAGED_CARD_KIND, type ChatId } from "@vibe-tavern/domain";
import { toast } from "sonner";
import { StoryDeckForeignGoalsError } from "../../../api/agent-branch-deck-api.js";
import { useIsMobile } from "../../../hooks/use-mobile.js";
import { useStoryDeck } from "../../../hooks/use-story-deck.js";
import { useT } from "../../../i18n/context.js";
import { fetchChatAction } from "../../../stores/api-actions/chat-actions.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { STORY_CURTAIN_TABS, useStoryCurtainTabStore } from "../../../stores/story-curtain-tab-store.js";
import { BottomSheet } from "../BottomSheet.js";
import { ConfirmCloseModal } from "../confirm-close-modal.js";
import { DestructiveConfirmModal } from "../destructive-confirm-modal.js";
import { Modal } from "../Modal.js";
import { getTopmostOverlayPortal } from "../modal-helpers.js";
import { TooltipProvider } from "../Tooltip.js";
import { STORY_CARD_SUIT_META, type StoryCardSuitName } from "./StoryCard.js";
import {
  StoryCardDrawStage,
  StoryCardSurface,
  type StoryCardDialogMode,
  type StoryCardEditField,
} from "./story-card-dialog-surface.js";
import { StoryTarotCardSurface } from "./story-tarot-card-dialog-surface.js";

/**
 * StoryCardDialog (DIRECTOR_DECK_CALENDAR_PLAN DK-17b + Wave 5 DK-22b) —
 * unified single card surface across event cards (`proposal`, `view`, `new`,
 * `draw`) AND Tarot cards (`tarot-card`, `tarot-new`, `tarot-proposal`) in
 * both responsive shells (desktop `Modal`, mobile `BottomSheet appearance="card"`).
 *
 * Wave 5 event-card contract:
 * - Big card emblem (`story-card-dialog-play`): stages/unstages the card onto
 *   the active branch's next RP reply (zero plan/goal/calendar mutation).
 * - Secondary bottom-bar button (`story-card-dialog-play-to-plan`): promotes
 *   the card into the Story Plan (`playToPlan` + 409 foreign-goals confirm).
 */

export type StoryCardDialogRequest =
  | { kind: "card"; cardId: string }
  | { kind: "draw" }
  | { kind: "new" }
  | { kind: "proposal"; card: StoryCardData }
  | { kind: "tarot-card"; cardId: string }
  | { kind: "tarot-new" }
  | { kind: "tarot-proposal"; card: StoryTarotCard };

const DRAW_FLIP_DELAY_MS = 450;
const REDUCED_MOTION_MQ = "(prefers-reduced-motion: reduce)";
const FIRST_SUIT = Object.keys(STORY_CARD_SUIT_META)[0] as StoryCardSuitName;

function initialModeFor(request: StoryCardDialogRequest): StoryCardDialogMode {
  if (request.kind === "proposal" || request.kind === "tarot-proposal") return "proposal";
  if (request.kind === "new" || request.kind === "tarot-new") return "new";
  if (request.kind === "draw") return "draw";
  return "view";
}

function isTarotRequest(request: StoryCardDialogRequest): boolean {
  return (
    request.kind === "tarot-card" ||
    request.kind === "tarot-new" ||
    request.kind === "tarot-proposal"
  );
}

function pickRandomCardId(deck: StoryDeck): string | null {
  if (deck.cards.length === 0) return null;
  return deck.cards[Math.floor(Math.random() * deck.cards.length)]!.id;
}

export function StoryCardDialog({
  chatId,
  branchId,
  locked,
  request,
  onClose,
}: {
  chatId: string;
  branchId: string;
  /** The streaming lock (DR-12) — deck writes disable while set. */
  locked: boolean;
  /** The current open request; `null` = closed. */
  request: StoryCardDialogRequest | null;
  onClose: () => void;
}) {
  const [lastRequest, setLastRequest] = useState<StoryCardDialogRequest | null>(request);
  const [session, setSession] = useState(0);

  if (request !== lastRequest && request !== null) {
    setLastRequest(request);
    setSession((current) => current + 1);
  }

  if (lastRequest === null) return null;

  return (
    <StoryCardSession
      key={session}
      open={request !== null}
      chatId={chatId}
      branchId={branchId}
      locked={locked}
      request={lastRequest}
      onClose={onClose}
    />
  );
}

function StoryCardSession({
  open,
  chatId,
  branchId,
  locked,
  request,
  onClose,
}: {
  open: boolean;
  chatId: string;
  branchId: string;
  locked: boolean;
  request: StoryCardDialogRequest;
  onClose: () => void;
}) {
  const { t } = useT();
  const isMobile = useIsMobile();
  const isTarot = isTarotRequest(request);
  const isProposalRequest = request.kind === "proposal" || request.kind === "tarot-proposal";
  const { deck, tarot, staged, stagedRevision, save, playToPlan, stageCard, unstageCard } = useStoryDeck(
    isProposalRequest ? null : chatId,
    isProposalRequest ? null : branchId,
  );
  const dialogContentRef = useRef<HTMLDivElement | null>(null);

  const [mode, setMode] = useState<StoryCardDialogMode>(() => initialModeFor(request));
  const [savedNewCardId, setSavedNewCardId] = useState<string | null>(null);
  const [newCardId] = useState<string>(() => (isTarot ? `tarot_${crypto.randomUUID()}` : `card_${crypto.randomUUID()}`));
  const [drawnId, setDrawnId] = useState<string | null>(null);
  const [flipped, setFlipped] = useState(false);

  const [edits, setEdits] = useState<{ suit?: StoryCardSuitName; title?: string; body?: string }>({});
  const [tarotNameEdit, setTarotNameEdit] = useState<string | undefined>(undefined);
  const [editField, setEditField] = useState<StoryCardEditField>(null);
  const [editingTarotName, setEditingTarotName] = useState(false);
  const [busy, setBusy] = useState(false);

  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const [discardInlineConfirmOpen, setDiscardInlineConfirmOpen] = useState(false);
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  const [foreignGoalsConfirmOpen, setForeignGoalsConfirmOpen] = useState(false);

  const isProposal = mode === "proposal";
  const isUnsavedNew = (request.kind === "new" || request.kind === "tarot-new") && savedNewCardId === null;

  // ── Event-card derivation ──────────────────────────────────────────────────
  const activeEventCardId =
    request.kind === "card"
      ? request.cardId
      : request.kind === "draw"
        ? drawnId
        : request.kind === "new"
          ? savedNewCardId
          : null;

  const persistedEventCard: StoryCardData | null =
    request.kind === "proposal"
      ? request.card
      : !isTarot && activeEventCardId !== null
        ? deck.cards.find((card) => card.id === activeEventCardId) ?? null
        : null;

  const eventDraft: StoryCardData = isProposal && request.kind === "proposal"
    ? request.card
    : isUnsavedNew
      ? {
          id: newCardId,
          suit: edits.suit ?? FIRST_SUIT,
          title: edits.title ?? "",
          body: edits.body ?? "",
        }
      : persistedEventCard !== null
        ? { ...persistedEventCard, ...edits }
        : {
            id: "",
            suit: edits.suit ?? FIRST_SUIT,
            title: edits.title ?? "",
            body: edits.body ?? "",
          };

  // ── Tarot-card derivation ──────────────────────────────────────────────────
  const activeTarotCardId =
    request.kind === "tarot-card"
      ? request.cardId
      : request.kind === "tarot-new"
        ? savedNewCardId
        : null;

  const persistedTarotCard: StoryTarotCard | null =
    request.kind === "tarot-proposal"
      ? request.card
      : isTarot && activeTarotCardId !== null
        ? tarot.cards.find((card) => card.id === activeTarotCardId) ?? null
        : null;

  const tarotDraft: StoryTarotCard =
    request.kind === "tarot-proposal"
      ? request.card
      : isUnsavedNew
        ? { id: newCardId, name: tarotNameEdit ?? "" }
        : persistedTarotCard !== null
          ? { ...persistedTarotCard, ...(tarotNameEdit !== undefined ? { name: tarotNameEdit } : {}) }
          : { id: "", name: tarotNameEdit ?? "" };

  const dirty = isProposal
    ? false
    : isTarot
      ? isUnsavedNew
        ? tarotDraft.name !== ""
        : persistedTarotCard !== null && tarotNameEdit !== undefined && tarotNameEdit !== persistedTarotCard.name
      : isUnsavedNew
        ? eventDraft.suit !== FIRST_SUIT || eventDraft.title !== "" || eventDraft.body !== ""
        : persistedEventCard !== null &&
          ((edits.suit !== undefined && edits.suit !== persistedEventCard.suit) ||
            (edits.title !== undefined && edits.title !== persistedEventCard.title) ||
            (edits.body !== undefined && edits.body !== persistedEventCard.body));

  // Wait for deck load before picking an event card and before allowing flip/play (R19).
  useEffect(() => {
    if (isTarot || mode !== "draw" || drawnId !== null) return;
    const picked = pickRandomCardId(deck);
    if (picked !== null) setDrawnId(picked);
  }, [isTarot, mode, deck, drawnId]);

  useEffect(() => {
    if (isTarot || mode !== "draw" || persistedEventCard === null) return;
    if (window?.matchMedia?.(REDUCED_MOTION_MQ)?.matches ?? false) {
      setFlipped(true);
      return;
    }
    const timer = window.setTimeout(() => setFlipped(true), DRAW_FLIP_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [isTarot, mode, persistedEventCard]);

  const cardLoading = !isProposal && !isUnsavedNew && (isTarot ? persistedTarotCard === null : persistedEventCard === null);
  const readyToPlay =
    !isProposal &&
    !isUnsavedNew &&
    (isTarot ? persistedTarotCard !== null : persistedEventCard !== null) &&
    !dirty &&
    (mode !== "draw" || flipped);

  const isEventStaged =
    !isTarot &&
    persistedEventCard !== null &&
    staged.some((item) => item.kind === STORY_STAGED_CARD_KIND.event && item.id === persistedEventCard.id);

  const isTarotStaged =
    isTarot &&
    persistedTarotCard !== null &&
    staged.some((item) => item.kind === STORY_STAGED_CARD_KIND.tarot && item.id === persistedTarotCard.id);

  const hasOpenConfirm =
    confirmCloseOpen || discardInlineConfirmOpen || removeConfirmOpen || foreignGoalsConfirmOpen;

  const isTopmostModal = (): boolean => {
    const topmost = getTopmostOverlayPortal();
    if (topmost === null) return true;
    const ownDialog = dialogContentRef.current?.closest('[role="dialog"]');
    const ownPortal = ownDialog?.querySelector<HTMLElement>('[data-overlay-portal="modal"]') ?? null;
    return ownPortal === null || topmost === ownPortal;
  };

  const requestClose = () => {
    if (busy || hasOpenConfirm || !isTopmostModal()) return;
    if (dirty) {
      setConfirmCloseOpen(true);
      return;
    }
    onClose();
  };

  // ── Actions ────────────────────────────────────────────────────────────────

  const saveDraft = async () => {
    if (isProposal || locked || busy || cardLoading) return;
    setBusy(true);
    try {
      if (isTarot) {
        const trimmedName = tarotDraft.name.trim();
        if (trimmedName === "") return;
        const normalizedCard: StoryTarotCard = { ...tarotDraft, name: trimmedName };
        const nextTarotCards = isUnsavedNew
          ? [...tarot.cards, normalizedCard]
          : persistedTarotCard !== null
            ? tarot.cards.map((card) => (card.id === persistedTarotCard.id ? normalizedCard : card))
            : tarot.cards;
        const nextStaged = staged.map((item) =>
          item.kind === STORY_STAGED_CARD_KIND.tarot && item.id === normalizedCard.id
            ? { ...item, name: trimmedName }
            : item,
        );
        await save({
          ...deck,
          tarot: { ...tarot, initialized: true, cards: nextTarotCards },
          ...(deck.staged !== undefined ? { staged: nextStaged } : {}),
        });
        if (isUnsavedNew) setSavedNewCardId(newCardId);
        setTarotNameEdit(undefined);
        setEditingTarotName(false);
        setMode("view");
        toast.success(t("story_deck_dialog_saved_notice"));
        return;
      }

      if (eventDraft.title.trim() === "") return;
      const nextCards = isUnsavedNew
        ? [...deck.cards, eventDraft]
        : persistedEventCard !== null
          ? deck.cards.map((card) => (card.id === persistedEventCard.id ? eventDraft : card))
          : deck.cards;
      const nextStaged = staged.map((item) =>
        item.kind === STORY_STAGED_CARD_KIND.event && item.id === eventDraft.id
          ? { kind: STORY_STAGED_CARD_KIND.event, id: eventDraft.id, suit: eventDraft.suit, title: eventDraft.title, body: eventDraft.body }
          : item,
      );
      await save({
        ...deck,
        cards: nextCards,
        ...(deck.staged !== undefined ? { staged: nextStaged } : {}),
      });
      if (isUnsavedNew) setSavedNewCardId(newCardId);
      setEdits({});
      setEditField(null);
      setMode("view");
      toast.success(t("story_deck_dialog_saved_notice"));
    } catch {
      toast.error(t("story_deck_dialog_save_error"));
    } finally {
      setBusy(false);
    }
  };

  const removeCard = async () => {
    if (isProposal || isUnsavedNew || locked || busy) return;
    setBusy(true);
    try {
      if (isTarot) {
        if (activeTarotCardId === null) return;
        const nextStaged = staged.filter(
          (item) => !(item.kind === STORY_STAGED_CARD_KIND.tarot && item.id === activeTarotCardId),
        );
        const stagedChanged = nextStaged.length !== staged.length;
        await save({
          ...deck,
          tarot: {
            ...tarot,
            cards: tarot.cards.filter((card) => card.id !== activeTarotCardId),
          },
          ...(stagedChanged ? { staged: nextStaged, stagedRevision: stagedRevision + 1 } : {}),
        });
        onClose();
        return;
      }

      if (activeEventCardId === null) return;
      const nextStaged = staged.filter(
        (item) => !(item.kind === STORY_STAGED_CARD_KIND.event && item.id === activeEventCardId),
      );
      const stagedChanged = nextStaged.length !== staged.length;
      await save({
        ...deck,
        cards: deck.cards.filter((card) => card.id !== activeEventCardId),
        ...(stagedChanged ? { staged: nextStaged, stagedRevision: stagedRevision + 1 } : {}),
      });
      onClose();
    } catch {
      toast.error(t("story_deck_dialog_save_error"));
    } finally {
      setBusy(false);
    }
  };

  const toggleStageNextReply = async () => {
    if (!readyToPlay || locked || busy) return;
    setBusy(true);
    try {
      if (isTarot && persistedTarotCard !== null) {
        if (isTarotStaged) {
          await unstageCard(STORY_STAGED_CARD_KIND.tarot, persistedTarotCard.id);
        } else {
          await stageCard({
            kind: STORY_STAGED_CARD_KIND.tarot,
            id: persistedTarotCard.id,
            ...(persistedTarotCard.catalogKey ? { catalogKey: persistedTarotCard.catalogKey } : {}),
            name: persistedTarotCard.name,
          });
          onClose();
        }
        return;
      }

      if (!isTarot && persistedEventCard !== null) {
        if (isEventStaged) {
          await unstageCard(STORY_STAGED_CARD_KIND.event, persistedEventCard.id);
        } else {
          await stageCard({
            kind: STORY_STAGED_CARD_KIND.event,
            id: persistedEventCard.id,
            suit: persistedEventCard.suit,
            title: persistedEventCard.title,
            body: persistedEventCard.body,
          });
          onClose();
        }
      }
    } catch {
      toast.error(t("story_deck_play_error"));
    } finally {
      setBusy(false);
    }
  };

  const promoteCardToPlan = async (replaceForeignGoals: boolean) => {
    if (isTarot || !readyToPlay || activeEventCardId === null || locked || busy) return;
    setBusy(true);
    try {
      const played = await playToPlan(
        activeEventCardId,
        replaceForeignGoals ? { replaceForeignGoals: true } : undefined,
      );
      useStoryCurtainTabStore.getState().setTab(chatId, STORY_CURTAIN_TABS.events);
      toast.success(t("story_deck_played_notice", { title: played.title }));
      if (useSnapshotStore.getState().activeChat?.id === chatId) {
        void fetchChatAction(brandId<ChatId>(chatId)).catch(() => {});
      }
      onClose();
    } catch (error) {
      if (error instanceof StoryDeckForeignGoalsError) {
        setForeignGoalsConfirmOpen(true);
      } else {
        toast.error(t("story_deck_play_error"));
      }
    } finally {
      setBusy(false);
    }
  };

  const accessibleTitle = isTarot
    ? mode === "new"
      ? t("story_tarot_new_title")
      : tarotDraft.name.trim() !== ""
        ? tarotDraft.name
        : t("story_deck_mode_tarot")
    : mode === "new"
      ? t("story_deck_dialog_new_title")
      : eventDraft.title.trim() !== ""
        ? eventDraft.title
        : t("story_deck_title");

  const eventSurfaceProps = {
    dirty,
    readyToPlay,
    staged: isEventStaged,
    locked,
    busy,
    editField,
    onEditFieldChange: setEditField,
    onSuitChange: (suit: StoryCardSuitName) => setEdits((current) => ({ ...current, suit })),
    onTitleChange: (title: string) => setEdits((current) => ({ ...current, title })),
    onBodyChange: (body: string) => setEdits((current) => ({ ...current, body })),
    onSave: () => {
      void saveDraft();
    },
    onPlay: () => {
      void toggleStageNextReply();
    },
    onPlayToPlan: () => {
      void promoteCardToPlan(false);
    },
    onRequestRemove: () => {
      if (!locked && !busy && !isUnsavedNew && persistedEventCard !== null) setRemoveConfirmOpen(true);
    },
    onRequestDiscardInline: () => {
      if (dirty && !locked && !busy) setDiscardInlineConfirmOpen(true);
    },
    onRequestClose: requestClose,
  };

  const cardBody = (
    <TooltipProvider>
      <div
        ref={dialogContentRef}
        tabIndex={-1}
        data-testid="story-card-dialog"
        className={isMobile ? "w-full outline-none" : "w-[440px] max-w-[calc(100vw-32px)] outline-none"}
      >
        {isTarot ? (
          <StoryTarotCardSurface
            mode={mode === "draw" ? "view" : mode}
            card={tarotDraft}
            loading={cardLoading}
            dirty={dirty}
            readyToPlay={readyToPlay}
            staged={isTarotStaged}
            locked={locked}
            busy={busy}
            editingName={editingTarotName}
            onEditingNameChange={setEditingTarotName}
            onNameChange={(name) => setTarotNameEdit(name)}
            onSave={() => {
              void saveDraft();
            }}
            onToggleStage={() => {
              void toggleStageNextReply();
            }}
            onRequestRemove={() => {
              if (!locked && !busy && !isUnsavedNew && persistedTarotCard !== null) setRemoveConfirmOpen(true);
            }}
            onRequestDiscardInline={() => {
              if (dirty && !locked && !busy) setDiscardInlineConfirmOpen(true);
            }}
            onRequestClose={requestClose}
          />
        ) : mode === "draw" ? (
          <StoryCardDrawStage
            flipped={flipped}
            drawnCard={persistedEventCard !== null ? eventDraft : null}
            surfaceProps={eventSurfaceProps}
          />
        ) : (
          <StoryCardSurface
            {...eventSurfaceProps}
            mode={mode}
            card={eventDraft}
            loading={cardLoading}
          />
        )}
      </div>
    </TooltipProvider>
  );

  const shell = isMobile ? (
    <BottomSheet
      open={open}
      onClose={requestClose}
      appearance="card"
      dirty={dirty}
      title={accessibleTitle}
    >
      {cardBody}
    </BottomSheet>
  ) : (
    <Modal
      open={open}
      onClose={requestClose}
      title={accessibleTitle}
      description={accessibleTitle}
      onOpenAutoFocus={
        isProposal || (mode === "draw" && !flipped)
          ? (event) => {
              event.preventDefault();
              dialogContentRef.current?.focus();
            }
          : undefined
      }
    >
      {cardBody}
    </Modal>
  );

  const removeCardTitle = isTarot ? persistedTarotCard?.name ?? "" : persistedEventCard?.title ?? "";

  return (
    <>
      {shell}

      {open && confirmCloseOpen && (
        <ConfirmCloseModal
          onConfirm={() => {
            setConfirmCloseOpen(false);
            onClose();
          }}
          onCancel={() => setConfirmCloseOpen(false)}
        />
      )}

      {open && discardInlineConfirmOpen && (
        <DestructiveConfirmModal
          title={t("story_deck_dialog_discard_title")}
          body={t("story_deck_dialog_discard_inline_body")}
          confirmLabel={t("story_deck_dialog_discard_confirm")}
          onConfirm={() => {
            setDiscardInlineConfirmOpen(false);
            setEdits({});
            setEditField(null);
            setTarotNameEdit(undefined);
            setEditingTarotName(false);
          }}
          onCancel={() => setDiscardInlineConfirmOpen(false)}
        />
      )}

      {open && removeConfirmOpen && (persistedEventCard !== null || persistedTarotCard !== null) && (
        <DestructiveConfirmModal
          title={t("story_deck_dialog_remove_title")}
          body={t("story_deck_dialog_remove_body", { title: removeCardTitle })}
          confirmLabel={t("story_deck_dialog_remove")}
          onConfirm={() => {
            setRemoveConfirmOpen(false);
            void removeCard();
          }}
          onCancel={() => setRemoveConfirmOpen(false)}
        />
      )}

      {open && foreignGoalsConfirmOpen && (
        <DestructiveConfirmModal
          tone="calm"
          title={t("story_deck_play_confirm_title")}
          body={t("story_deck_play_confirm_body")}
          confirmLabel={t("story_deck_dialog_play")}
          onConfirm={() => {
            setForeignGoalsConfirmOpen(false);
            void promoteCardToPlan(true);
          }}
          onCancel={() => setForeignGoalsConfirmOpen(false)}
        />
      )}
    </>
  );
}
