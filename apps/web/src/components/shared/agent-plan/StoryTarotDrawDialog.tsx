import { useEffect, useRef, useState } from "react";
import type { StoryTarotCard } from "@vibe-tavern/api-contracts";
import { useIsMobile } from "../../../hooks/use-mobile.js";
import { useT } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import { useStoryCardStyleStore } from "../../../stores/story-card-style-store.js";
import { BottomSheet } from "../BottomSheet.js";
import { Ic } from "../icons.js";
import { Modal } from "../Modal.js";
import { modalPanelCls } from "../modal-helpers.js";
import { ScrollArea } from "../scroll-area.js";
import { CustomTooltip, TooltipProvider } from "../Tooltip.js";
import { StoryCardBack, StoryTarotCardFace } from "./StoryCard.js";

export interface StoryTarotDrawDialogProps {
  open: boolean;
  cards: StoryTarotCard[];
  busy?: boolean;
  onRedraw: () => StoryTarotCard[];
  onApply: (selected: StoryTarotCard[]) => Promise<void> | void;
  onClose: () => void;
}

/**
 * StoryTarotDrawDialog (Wave 5, DK-22b) — responsive multi-card Tarot draw
 * review overlay:
 * - Desktop: `Modal` + `modalPanelCls`
 * - Phone: `BottomSheet`
 *
 * Cards start face-up and selected so applying a spread is one click; users
 * can toggle individual cards, flip between backs and faces, redraw a fresh
 * unique local sample, return to deck with zero writes, or stage all selected
 * cards onto the next RP reply.
 */
export function StoryTarotDrawDialog({
  open,
  cards,
  busy = false,
  onRedraw,
  onApply,
  onClose,
}: StoryTarotDrawDialogProps) {
  const { t } = useT();
  const isMobile = useIsMobile();
  const cardStyle = useStoryCardStyleStore((s) => s.style);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const [drawn, setDrawn] = useState<StoryTarotCard[]>(cards);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(cards.map((card) => card.id)));
  const [revealedIds, setRevealedIds] = useState<Set<string>>(() => new Set(cards.map((card) => card.id)));

  useEffect(() => {
    if (!open) return;
    setDrawn(cards);
    const ids = new Set(cards.map((card) => card.id));
    setSelectedIds(ids);
    setRevealedIds(new Set(ids));
  }, [open, cards]);

  if (!open) return null;

  const anyHidden = drawn.some((card) => !revealedIds.has(card.id));
  const selectedCards = drawn.filter((card) => selectedIds.has(card.id));

  const toggleAllBacks = () => {
    if (anyHidden) {
      setRevealedIds(new Set(drawn.map((card) => card.id)));
    } else {
      setRevealedIds(new Set());
    }
  };

  const handleCardClick = (cardId: string) => {
    if (!revealedIds.has(cardId)) {
      setRevealedIds((prev) => {
        const next = new Set(prev);
        next.add(cardId);
        return next;
      });
      return;
    }
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(cardId)) {
        next.delete(cardId);
      } else {
        next.add(cardId);
      }
      return next;
    });
  };

  const handleRedraw = () => {
    const nextCards = onRedraw();
    setDrawn(nextCards);
    const nextIds = new Set(nextCards.map((card) => card.id));
    setSelectedIds(nextIds);
    setRevealedIds(new Set(nextIds));
  };

  const handleApply = () => {
    if (busy || selectedCards.length === 0) return;
    void Promise.resolve(onApply(selectedCards));
  };

  const body = (
    <div
      data-testid="story-tarot-draw-dialog"
      className={cn(
        "flex min-h-0 flex-1 flex-col",
        isMobile ? "max-h-[82dvh] px-4 pb-4 pt-1" : "max-h-[calc(100dvh-48px)]",
      )}
    >
      {!isMobile && (
        <div className="flex shrink-0 items-start gap-2.5 border-b border-border px-5 py-4">
          <span className="mt-0.5 shrink-0 text-accent">
            <Ic.cards />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="font-ui text-[calc(var(--ui-fs)+1px)] font-semibold text-t1">
              {t("story_tarot_draw_title")}
            </h2>
            <p className="mt-0.5 font-ui text-[calc(var(--ui-fs)-2px)] text-t3">
              {t("story_tarot_draw_subtitle")}
            </p>
          </div>
          <CustomTooltip content={t("story_deck_dialog_close")} side="bottom">
            <button
              type="button"
              data-testid="story-tarot-draw-close"
              aria-label={t("story_deck_dialog_close")}
              onClick={onClose}
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-t3 transition-colors hover:bg-s2 hover:text-t1"
            >
              <Ic.close />
            </button>
          </CustomTooltip>
        </div>
      )}

      {isMobile && (
        <p className="mb-2 shrink-0 font-ui text-[calc(var(--ui-fs)-2px)] text-t3">
          {t("story_tarot_draw_subtitle")}
        </p>
      )}

      <div
        className={cn(
          "flex shrink-0 flex-wrap items-center gap-2",
          isMobile ? "pb-3" : "border-b border-border/60 px-5 py-2.5",
        )}
      >
        <button
          type="button"
          data-testid="story-tarot-draw-toggle-backs"
          onClick={toggleAllBacks}
          className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-s3 px-2.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-all hover:bg-s2 hover:text-t1 max-md:min-h-[34px] [&_svg]:h-3.5 [&_svg]:w-3.5"
        >
          <Ic.eye />
          <span>{anyHidden ? t("story_tarot_draw_hide_backs") : t("story_tarot_draw_show_backs")}</span>
        </button>
        <button
          type="button"
          data-testid="story-tarot-draw-redraw"
          disabled={busy}
          onClick={handleRedraw}
          className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-s3 px-2.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-all hover:bg-s2 hover:text-t1 disabled:cursor-not-allowed disabled:opacity-40 max-md:min-h-[34px]"
        >
          <Ic.shuffle className="h-3.5 w-3.5 shrink-0" />
          <span>{t("story_tarot_draw_redraw")}</span>
        </button>
      </div>

      <ScrollArea
        scrollbarSize="thin"
        className="min-h-0 flex-1"
        contentClassName={cn(isMobile ? "py-1" : "px-5 py-4")}
      >
        <div
          data-testid="story-tarot-draw-grid"
          className={cn(
            "grid gap-3.5 max-md:grid-cols-2 max-md:gap-2.5",
            drawn.length <= 3
              ? "grid-cols-[repeat(auto-fit,minmax(min(100%,calc(var(--ui-fs)*11)),1fr))]"
              : "grid-cols-[repeat(auto-fill,minmax(min(100%,calc(var(--ui-fs)*10.5)),1fr))]",
          )}
        >
          {drawn.map((card) => {
            const revealed = revealedIds.has(card.id);
            const selected = selectedIds.has(card.id);
            return (
              <button
                key={card.id}
                type="button"
                data-testid="story-tarot-draw-card"
                data-card-id={card.id}
                data-revealed={revealed ? "true" : "false"}
                data-selected={selected ? "true" : "false"}
                aria-pressed={revealed ? selected : undefined}
                aria-label={t("story_tarot_draw_selected_aria", { name: card.name })}
                onClick={() => handleCardClick(card.id)}
                className={cn(
                  "block h-full w-full min-w-0 cursor-pointer rounded-[12px] border-0 bg-transparent p-0 text-left outline-none transition-transform duration-150 hover:-translate-y-0.5 focus-visible:ring-2 focus-visible:ring-accent motion-reduce:transition-none motion-reduce:hover:translate-y-0",
                  revealed && !selected && "opacity-60",
                )}
              >
                {revealed ? (
                  <StoryTarotCardFace card={card} size="grid" style={cardStyle} selected={selected} />
                ) : (
                  <StoryCardBack size="grid" style={cardStyle} />
                )}
              </button>
            );
          })}
        </div>
      </ScrollArea>

      <div
        className={cn(
          "flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border",
          isMobile ? "mt-3 pt-3" : "px-5 py-3.5",
        )}
      >
        <button
          type="button"
          data-testid="story-tarot-draw-return"
          onClick={onClose}
          className="h-[37px] cursor-pointer rounded-md bg-transparent px-4 py-0 font-ui text-[calc(var(--ui-fs)-2px)] text-t3 transition-all hover:text-t1"
        >
          {t("story_tarot_draw_return")}
        </button>
        <button
          type="button"
          data-testid="story-tarot-draw-apply"
          disabled={busy || selectedCards.length === 0}
          onClick={handleApply}
          className="h-[37px] cursor-pointer rounded-md bg-accent px-[21px] py-0 font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-on-accent transition-all hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t("story_tarot_draw_apply", { count: selectedCards.length })}
        </button>
      </div>
    </div>
  );

  return (
    <TooltipProvider delayDuration={300}>
      {isMobile ? (
        <BottomSheet open={open} onClose={onClose} title={t("story_tarot_draw_title")}>
          {body}
        </BottomSheet>
      ) : (
        <Modal
          open={open}
          onClose={onClose}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            panelRef.current?.focus();
          }}
        >
          <div
            ref={panelRef}
            tabIndex={-1}
            className={cn(modalPanelCls, "flex max-h-[calc(100dvh-48px)] w-[min(92vw,760px)] flex-col outline-none")}
          >
            {body}
          </div>
        </Modal>
      )}
    </TooltipProvider>
  );
}
