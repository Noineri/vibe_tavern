import { useCallback, useState } from "react";
import { toast } from "sonner";
import { useT } from "../../../i18n/context.js";
import { useStoryDeck } from "../../../hooks/use-story-deck.js";
import { cn } from "../../../lib/cn.js";
import { callDirector } from "../../../stores/sidechat-call-director-store.js";
import {
  STORY_CARD_STYLES,
  useStoryCardStyleStore,
  type StoryCardStyle,
} from "../../../stores/story-card-style-store.js";
import { Ic } from "../icons.js";
import { SegmentedControl } from "../SegmentedControl.js";
import { TooltipProvider } from "../Tooltip.js";
import { StoryCardBack, StoryCardFace } from "./StoryCard.js";
import { StoryCardDialog, type StoryCardDialogRequest } from "./StoryCardDialog.js";

/**
 * StoryDeckView (DIRECTOR_DECK_CALENDAR_PLAN DK-16) — the story curtain's
 * DECK tab body:
 * - Toolbar: desktop-only deck title & count (`max-md:hidden`), compact `#2`/`#3`
 *   appearance switcher (`localStorage` persisted), draw-random button, and
 *   universal director refill call.
 * - Deck grid: CSS Grid owns all column widths (`grid-cols-2` on phone, fluid
 *   `--ui-fs`-scaled tracks on desktop) so cards and the dashed manual-add tile
 *   fill their cells without nested mobile percentage widths (`R09`).
 * - Empty / loading / error states: manual card creation (`story-deck-empty-add`)
 *   always works independently without a director, while loading and failed
 *   fetches remain transparent and retryable inside the curtain.
 */
export function StoryDeckView({
  chatId,
  branchId,
  locked,
  onOpenDialog,
}: {
  chatId: string;
  branchId: string;
  /** The streaming lock (a sidechat turn in flight) — disables director calls;
   *  manual card creation and viewing remain usable without a director. */
  locked: boolean;
  onOpenDialog?: (request: StoryCardDialogRequest) => void;
}) {
  const { t } = useT();
  const { deck, isLoading, error, retry } = useStoryDeck(chatId, branchId);
  const cardStyle = useStoryCardStyleStore((s) => s.style);
  const setCardStyle = useStoryCardStyleStore((s) => s.setStyle);
  const [dialogRequest, setDialogRequest] = useState<StoryCardDialogRequest | null>(null);
  const openDialog = onOpenDialog ?? setDialogRequest;

  const callRefill = useCallback(() => {
    void callDirector(chatId, branchId, "story_deck_call_director_message").catch(() => {
      toast.error(t("copilot_profile_assign_failed"));
    });
  }, [chatId, branchId, t]);

  let content: React.ReactNode;
  if (deck.cards.length === 0 && error !== null) {
    content = (
      <div data-testid="story-deck-error" className="flex flex-col items-center gap-3 px-4 py-8 text-center">
        <div className="text-[calc(var(--ui-fs))] font-medium text-t1">{t("story_curtain_load_error_title")}</div>
        <p className="max-w-[360px] text-[calc(var(--ui-fs)-2px)] leading-relaxed text-t3">
          {t("story_curtain_load_error_hint")}
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            data-testid="story-deck-retry"
            onClick={retry}
            className="flex h-8 cursor-pointer items-center justify-center rounded-md border border-border2 bg-s2 px-3.5 font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-t1 transition-colors hover:bg-s3"
          >
            {t("story_curtain_retry")}
          </button>
          <button
            type="button"
            data-testid="story-deck-empty-add"
            onClick={() => openDialog({ kind: "new" })}
            className="cursor-pointer px-2 py-1 text-[calc(var(--ui-fs)-2px)] text-t3 transition-colors hover:text-t1"
          >
            {t("story_deck_empty_add")}
          </button>
        </div>
      </div>
    );
  } else if (deck.cards.length === 0 && isLoading) {
    content = (
      <div
        role="status"
        data-testid="story-deck-loading"
        className="flex items-center justify-center px-4 py-10 text-center text-[calc(var(--ui-fs)-2px)] text-t3"
      >
        {t("story_curtain_loading")}
      </div>
    );
  } else if (deck.cards.length === 0) {
    content = (
      <div data-testid="story-deck-empty" className="flex flex-col items-center px-2.5 pb-2 pt-[18px] text-center">
        <div className="mb-3 flex shrink-0 justify-center">
          <StoryCardBack size="sm" style={cardStyle} className="-rotate-6" />
          <StoryCardBack size="sm" style={cardStyle} className="-ml-[60px] rotate-[5deg]" />
        </div>
        <div className="shrink-0 text-[calc(var(--ui-fs)+1px)] font-medium text-t1">{t("story_deck_empty_title")}</div>
        <p className="mb-3.5 mt-1 max-w-[420px] shrink-0 text-[calc(var(--ui-fs)-1px)] leading-normal text-t3">
          {t("story_deck_empty_hint")}
        </p>
        <button
          type="button"
          data-testid="story-deck-empty-call"
          disabled={locked}
          onClick={callRefill}
          className="flex min-h-11 w-full max-w-[280px] shrink-0 items-center justify-center rounded-md bg-accent px-[21px] font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-on-accent transition-[filter] duration-100 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:h-[37px]"
        >
          {t("story_deck_empty_call")}
        </button>
        <button
          type="button"
          data-testid="story-deck-empty-add"
          onClick={() => openDialog({ kind: "new" })}
          className="mt-3 shrink-0 cursor-pointer text-[calc(var(--ui-fs)-1px)] font-medium text-t2 transition-colors hover:text-t1"
        >
          {t("story_deck_empty_add")}
        </button>
        <p className="mt-1.5 max-w-[380px] shrink-0 text-[calc(var(--ui-fs)-3px)] leading-relaxed text-t4">
          {t("story_deck_empty_no_director_hint")}
        </p>
      </div>
    );
  } else {
    content = (
      <div className="flex min-w-0 flex-col gap-3">
        <div data-testid="story-deck-header" className="flex w-full flex-wrap items-center gap-2">
          <span className="flex items-center gap-2 max-md:hidden">
            <Ic.cards className="shrink-0 text-accent" />
            <span className="whitespace-nowrap text-[calc(var(--ui-fs)-1px)] font-medium text-t1">{t("story_deck_title")}</span>
            <span className="shrink-0 whitespace-nowrap tabular-nums text-t4">
              · {t("story_deck_cards_count", { count: deck.cards.length })}
            </span>
          </span>
          <div className="flex flex-wrap items-center gap-2 max-md:w-full md:ml-auto">
            <div data-testid="story-deck-style-switch" className="max-md:w-full">
              <SegmentedControl<StoryCardStyle>
                compact
                mobileFill
                ariaLabel={t("story_deck_style_aria")}
                value={cardStyle}
                onChange={setCardStyle}
                options={[
                  {
                    value: STORY_CARD_STYLES.playing,
                    label: t("story_deck_style_playing"),
                    tooltip: t("story_deck_style_playing_tip"),
                  },
                  {
                    value: STORY_CARD_STYLES.engraved,
                    label: t("story_deck_style_engraved"),
                    tooltip: t("story_deck_style_engraved_tip"),
                  },
                ]}
              />
            </div>
            <div className="flex flex-wrap gap-2 max-md:w-full">
              <button
                type="button"
                data-testid="story-deck-draw"
                onClick={() => openDialog({ kind: "draw" })}
                className={deckButtonCls}
              >
                <Ic.shuffle className="h-3.5 w-3.5 shrink-0" />
                {t("story_deck_draw_random")}
              </button>
              <button
                type="button"
                data-testid="story-deck-call-director"
                disabled={locked}
                onClick={callRefill}
                className={deckButtonCls}
              >
                <Ic.film className="h-3.5 w-3.5 shrink-0" />
                <span className="md:hidden">{t("story_deck_call_director_short")}</span>
                <span className="hidden md:inline">{t("story_deck_call_director")}</span>
              </button>
            </div>
          </div>
        </div>
        <div
          data-testid="story-deck-grid"
          className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,calc(var(--ui-fs)*11.5)),1fr))] gap-3.5 max-md:grid-cols-2 max-md:gap-2.5"
        >
          {deck.cards.map((card) => (
            <button
              key={card.id}
              type="button"
              data-testid="story-deck-card-open"
              data-card-id={card.id}
              aria-label={t("story_deck_card_open_aria", { title: card.title })}
              onClick={() => openDialog({ kind: "card", cardId: card.id })}
              className="block h-full w-full min-w-0 cursor-pointer rounded-[12px] border-0 bg-transparent p-0 text-left outline-none transition-transform duration-150 hover:-translate-y-0.5 focus-visible:ring-2 focus-visible:ring-accent motion-reduce:transition-none motion-reduce:hover:translate-y-0"
            >
              <StoryCardFace card={card} size="grid" style={cardStyle} />
            </button>
          ))}
          <button
            type="button"
            data-testid="story-deck-add-card"
            onClick={() => openDialog({ kind: "new" })}
            className="flex h-[calc(var(--ui-fs)*18)] min-h-[calc(var(--ui-fs)*18)] w-full min-w-0 cursor-pointer flex-col items-center justify-center gap-2 rounded-[12px] border-[1.5px] border-dashed border-border2 px-3 text-center text-[calc(var(--ui-fs)-2px)] text-t3 transition-colors hover:border-accent hover:bg-accent-dim hover:text-t1 [&_svg]:h-5 [&_svg]:w-5"
          >
            <Ic.plus />
            <span>{t("story_deck_own_card")}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <TooltipProvider delayDuration={300}>
      {content}
      {onOpenDialog === undefined && (
        <StoryCardDialog
          chatId={chatId}
          branchId={branchId}
          locked={locked}
          request={dialogRequest}
          onClose={() => setDialogRequest(null)}
        />
      )}
    </TooltipProvider>
  );
}

/** The deck header's compact action button (`34px+` on phone, `28px` on desktop). */
const deckButtonCls = cn(
  "flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-s3 px-2.5",
  "font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-all hover:bg-s2 hover:text-t1",
  "disabled:cursor-not-allowed disabled:opacity-40",
  "max-md:h-auto max-md:min-h-[34px] max-md:min-w-0 max-md:flex-1 max-md:justify-center max-md:whitespace-normal max-md:py-1.5 max-md:text-center",
);
