import { useEffect, useRef, useState } from "react";
import type { StoryCard as StoryCardData, StoryDeck } from "@vibe-tavern/api-contracts";
import { brandId, type ChatId } from "@vibe-tavern/domain";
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

/**
 * StoryCardDialog (DIRECTOR_DECK_CALENDAR_PLAN DK-17b) — unified single card
 * surface across all four entry modes (`proposal`, `view`, `new`, `draw`) and
 * both responsive shells (desktop `Modal` without a secondary `modalPanelCls`
 * frame, mobile `BottomSheet` with opt-in `appearance="card"`).
 *
 * Confirmations (`ConfirmCloseModal` for dirty discard on close,
 * `DestructiveConfirmModal` for delete, inline edit undo, and 409 foreign-goals
 * override) mount once above shell and phase branches so every phase and both
 * viewports behave identically.
 */

export type StoryCardDialogRequest =
  | { kind: "card"; cardId: string }
  | { kind: "draw" }
  | { kind: "new" }
  | { kind: "proposal"; card: StoryCardData };

const DRAW_FLIP_DELAY_MS = 450;
const REDUCED_MOTION_MQ = "(prefers-reduced-motion: reduce)";
const FIRST_SUIT = Object.keys(STORY_CARD_SUIT_META)[0] as StoryCardSuitName;

function initialModeFor(request: StoryCardDialogRequest): StoryCardDialogMode {
  if (request.kind === "proposal") return "proposal";
  if (request.kind === "new") return "new";
  if (request.kind === "draw") return "draw";
  return "view";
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
    // Adjust state during render so each reopened dialog starts from clean session state,
    // while keeping `lastRequest` alive during close animations.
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
  const isProposalRequest = request.kind === "proposal";
  const { deck, save, play } = useStoryDeck(
    isProposalRequest ? null : chatId,
    isProposalRequest ? null : branchId,
  );
  const dialogContentRef = useRef<HTMLDivElement | null>(null);

  const [mode, setMode] = useState<StoryCardDialogMode>(() => initialModeFor(request));
  const [savedNewCardId, setSavedNewCardId] = useState<string | null>(null);
  const [newCardId] = useState<string>(() => `card_${crypto.randomUUID()}`);
  const [drawnId, setDrawnId] = useState<string | null>(null);
  const [flipped, setFlipped] = useState(false);

  const [edits, setEdits] = useState<{ suit?: StoryCardSuitName; title?: string; body?: string }>({});
  const [editField, setEditField] = useState<StoryCardEditField>(null);
  const [busy, setBusy] = useState(false);

  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const [discardInlineConfirmOpen, setDiscardInlineConfirmOpen] = useState(false);
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  const [foreignGoalsConfirmOpen, setForeignGoalsConfirmOpen] = useState(false);

  const isProposal = mode === "proposal";
  const isUnsavedNew = request.kind === "new" && savedNewCardId === null;
  const activeCardId =
    request.kind === "card"
      ? request.cardId
      : request.kind === "draw"
        ? drawnId
        : request.kind === "new"
          ? savedNewCardId
          : null;

  const persistedCard: StoryCardData | null =
    request.kind === "proposal"
      ? request.card
      : activeCardId !== null
        ? deck.cards.find((card) => card.id === activeCardId) ?? null
        : null;

  const draft: StoryCardData = isProposal && request.kind === "proposal"
    ? request.card
    : isUnsavedNew
      ? {
          id: newCardId,
          suit: edits.suit ?? FIRST_SUIT,
          title: edits.title ?? "",
          body: edits.body ?? "",
        }
      : persistedCard !== null
        ? { ...persistedCard, ...edits }
        : {
            id: "",
            suit: edits.suit ?? FIRST_SUIT,
            title: edits.title ?? "",
            body: edits.body ?? "",
          };

  const dirty = isProposal
    ? false
    : isUnsavedNew
      ? draft.suit !== FIRST_SUIT || draft.title !== "" || draft.body !== ""
      : persistedCard !== null &&
        ((edits.suit !== undefined && edits.suit !== persistedCard.suit) ||
          (edits.title !== undefined && edits.title !== persistedCard.title) ||
          (edits.body !== undefined && edits.body !== persistedCard.body));

  // Wait for deck load before picking a card and before allowing flip/play (R19).
  useEffect(() => {
    if (mode !== "draw" || drawnId !== null) return;
    const picked = pickRandomCardId(deck);
    if (picked !== null) setDrawnId(picked);
  }, [mode, deck, drawnId]);

  useEffect(() => {
    if (mode !== "draw" || persistedCard === null) return;
    if (window?.matchMedia?.(REDUCED_MOTION_MQ)?.matches ?? false) {
      setFlipped(true);
      return;
    }
    const timer = window.setTimeout(() => setFlipped(true), DRAW_FLIP_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [mode, persistedCard]);

  const cardLoading = !isProposal && !isUnsavedNew && persistedCard === null;
  const readyToPlay =
    !isProposal &&
    !isUnsavedNew &&
    persistedCard !== null &&
    !dirty &&
    (mode !== "draw" || flipped);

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
    if (draft.title.trim() === "") return;
    const nextCards = isUnsavedNew
      ? [...deck.cards, draft]
      : persistedCard !== null
        ? deck.cards.map((card) => (card.id === persistedCard.id ? draft : card))
        : deck.cards;

    setBusy(true);
    try {
      await save({ cards: nextCards });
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
    if (isProposal || isUnsavedNew || activeCardId === null || locked || busy) return;
    setBusy(true);
    try {
      await save({ cards: deck.cards.filter((card) => card.id !== activeCardId) });
      onClose();
    } catch {
      toast.error(t("story_deck_dialog_save_error"));
    } finally {
      setBusy(false);
    }
  };

  const playCard = async (replaceForeignGoals: boolean) => {
    if (!readyToPlay || activeCardId === null || locked || busy) return;
    setBusy(true);
    try {
      const played = await play(activeCardId, replaceForeignGoals ? { replaceForeignGoals: true } : undefined);
      // Read store imperatively inside async completion so we never rely on stale render closures.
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

  const accessibleTitle =
    mode === "new"
      ? t("story_deck_dialog_new_title")
      : draft.title.trim() !== ""
        ? draft.title
        : t("story_deck_title");

  const surfaceProps = {
    dirty,
    readyToPlay,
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
      void playCard(false);
    },
    onRequestRemove: () => {
      if (!locked && !busy && !isUnsavedNew && persistedCard !== null) setRemoveConfirmOpen(true);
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
        {mode === "draw" ? (
          <StoryCardDrawStage
            flipped={flipped}
            drawnCard={persistedCard !== null ? draft : null}
            surfaceProps={surfaceProps}
          />
        ) : (
          <StoryCardSurface
            {...surfaceProps}
            mode={mode}
            card={draft}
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

  return (
    <>
      {shell}

      {/* Consolidated confirmations above shell and phase branches */}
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
          }}
          onCancel={() => setDiscardInlineConfirmOpen(false)}
        />
      )}

      {open && removeConfirmOpen && persistedCard !== null && (
        <DestructiveConfirmModal
          title={t("story_deck_dialog_remove_title")}
          body={t("story_deck_dialog_remove_body", { title: persistedCard.title })}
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
            void playCard(true);
          }}
          onCancel={() => setForeignGoalsConfirmOpen(false)}
        />
      )}
    </>
  );
}
