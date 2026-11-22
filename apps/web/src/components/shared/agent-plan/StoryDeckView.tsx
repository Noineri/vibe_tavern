import { useCallback, useMemo, useState } from "react";
import type { StoryTarotCard } from "@vibe-tavern/api-contracts";
import {
  STORY_DECK_MODE,
  STORY_STAGED_CARD_KIND,
  STORY_TAROT_PRESET,
  findStoryTarotCatalogEntry,
  type StoryDeckMode,
  type StoryTarotCatalogEntry,
  type StoryTarotPreset,
} from "@vibe-tavern/domain";
import { toast } from "sonner";
import { useT } from "../../../i18n/context.js";
import type Resources from "../../../i18n/resources.js";
import { useStoryDeck } from "../../../hooks/use-story-deck.js";
import { cn } from "../../../lib/cn.js";
import { callDirector } from "../../../stores/sidechat-call-director-store.js";
import {
  STORY_CARD_STYLES,
  useStoryCardStyleStore,
  type StoryCardStyle,
} from "../../../stores/story-card-style-store.js";
import { Ic } from "../icons.js";
import { NumberInput } from "../NumberInput.js";
import { SegmentedControl } from "../SegmentedControl.js";
import { TooltipProvider } from "../Tooltip.js";
import { StoryCardBack, StoryCardFace, StoryTarotCardFace } from "./StoryCard.js";
import { StoryCardDialog, type StoryCardDialogRequest } from "./StoryCardDialog.js";
import { StoryTarotDrawDialog } from "./StoryTarotDrawDialog.js";

type TarotFilter = "all" | "major" | "cups" | "swords" | "wands" | "pentacles" | "custom";

function classifyTarotCard(card: StoryTarotCard): Exclude<TarotFilter, "all"> {
  const entry = findStoryTarotCatalogEntry(card.catalogKey);
  if (!entry) return "custom";
  if (entry.arcana === "major") return "major";
  return entry.suit ?? "custom";
}

function translateTarotEntryName(
  entry: StoryTarotCatalogEntry,
  translate: (key: keyof Resources["en"]) => string,
): string {
  const key = `story_tarot_card_${entry.key}` as keyof Resources["en"];
  const localized = translate(key);
  return localized === key ? entry.defaultName : localized;
}

/**
 * StoryDeckView (DIRECTOR_DECK_CALENDAR_PLAN DK-16 + Wave 5 DK-22b) — the
 * story curtain's DECK tab body supporting two modes:
 * - Events mode: one-shot twist cards (stage onto next reply or promote to plan).
 * - Tarot mode: reusable symbolic cards (22 Major / 78 Full / custom),
 *   customizable draw count with multi-card `StoryTarotDrawDialog`, suit
 *   filters, and director setting-themed suggestions.
 *
 * The `#2`/`#3` cardstock appearance toggle lives in both modes and stays
 * independent of deck mode.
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
  const {
    deck,
    activeMode,
    tarot,
    staged,
    isLoading,
    error,
    retry,
    setMode,
    setTarotPreset,
    setTarotDrawCount,
    stageCards,
    drawTarot,
  } = useStoryDeck(chatId, branchId);
  const cardStyle = useStoryCardStyleStore((s) => s.style);
  const setCardStyle = useStoryCardStyleStore((s) => s.setStyle);
  const [dialogRequest, setDialogRequest] = useState<StoryCardDialogRequest | null>(null);
  const [tarotFilter, setTarotFilter] = useState<TarotFilter>("all");
  const [tarotBusy, setTarotBusy] = useState(false);
  const [tarotDrawCards, setTarotDrawCards] = useState<StoryTarotCard[] | null>(null);
  const openDialog = onOpenDialog ?? setDialogRequest;

  const resolveTarotName = useCallback(
    (entry: StoryTarotCatalogEntry) => translateTarotEntryName(entry, t),
    [t],
  );

  const callRefill = useCallback(() => {
    const key =
      activeMode === STORY_DECK_MODE.tarot
        ? "story_tarot_call_director_message"
        : "story_deck_call_director_message";
    void callDirector(chatId, branchId, key).catch(() => {
      toast.error(t("copilot_profile_assign_failed"));
    });
  }, [activeMode, chatId, branchId, t]);

  const handleModeChange = useCallback(
    (nextMode: StoryDeckMode) => {
      if (nextMode === activeMode || tarotBusy) return;
      setTarotFilter("all");
      setTarotBusy(true);
      void setMode(nextMode, resolveTarotName)
        .catch(() => {
          toast.error(t("story_deck_dialog_save_error"));
        })
        .finally(() => {
          setTarotBusy(false);
        });
    },
    [activeMode, resolveTarotName, setMode, t, tarotBusy],
  );

  const handlePresetChange = useCallback(
    (nextPreset: StoryTarotPreset) => {
      if (nextPreset === tarot.preset && tarot.initialized) return;
      if (tarotBusy) return;
      setTarotFilter("all");
      setTarotBusy(true);
      void setTarotPreset(nextPreset, resolveTarotName)
        .catch(() => {
          toast.error(t("story_deck_dialog_save_error"));
        })
        .finally(() => {
          setTarotBusy(false);
        });
    },
    [resolveTarotName, setTarotPreset, t, tarot.initialized, tarot.preset, tarotBusy],
  );

  const handleDrawCountChange = useCallback(
    (nextCount: number) => {
      if (nextCount === tarot.drawCount) return;
      void setTarotDrawCount(nextCount).catch(() => {
        toast.error(t("story_deck_dialog_save_error"));
      });
    },
    [setTarotDrawCount, t, tarot.drawCount],
  );

  const handleOpenTarotDraw = useCallback(() => {
    if (tarot.cards.length === 0) return;
    const sample = drawTarot(tarot.drawCount);
    if (sample.length > 0) {
      setTarotDrawCards(sample);
    }
  }, [drawTarot, tarot.cards.length, tarot.drawCount]);

  const handleApplyTarotDraw = useCallback(
    async (selected: StoryTarotCard[]) => {
      if (selected.length === 0) return;
      setTarotBusy(true);
      try {
        await stageCards(
          selected.map((card) => ({
            kind: STORY_STAGED_CARD_KIND.tarot,
            id: card.id,
            name: card.name,
            ...(card.catalogKey !== undefined ? { catalogKey: card.catalogKey } : {}),
          })),
        );
        setTarotDrawCards(null);
      } catch {
        toast.error(t("story_deck_dialog_save_error"));
      } finally {
        setTarotBusy(false);
      }
    },
    [stageCards, t],
  );

  const stagedEventIds = useMemo(
    () => new Set(staged.filter((item) => item.kind === STORY_STAGED_CARD_KIND.event).map((item) => item.id)),
    [staged],
  );
  const stagedTarotIds = useMemo(
    () => new Set(staged.filter((item) => item.kind === STORY_STAGED_CARD_KIND.tarot).map((item) => item.id)),
    [staged],
  );

  const tarotFilterOptions = useMemo<Array<{ value: TarotFilter; label: string }>>(() => {
    const present = new Set(tarot.cards.map(classifyTarotCard));
    if (present.size < 2) return [];
    const options: Array<{ value: TarotFilter; label: string }> = [
      { value: "all", label: t("story_tarot_filter_all") },
    ];
    if (present.has("major")) options.push({ value: "major", label: t("story_tarot_filter_major") });
    if (present.has("cups")) options.push({ value: "cups", label: t("story_tarot_filter_cups") });
    if (present.has("swords")) options.push({ value: "swords", label: t("story_tarot_filter_swords") });
    if (present.has("wands")) options.push({ value: "wands", label: t("story_tarot_filter_wands") });
    if (present.has("pentacles")) options.push({ value: "pentacles", label: t("story_tarot_filter_pentacles") });
    if (present.has("custom")) options.push({ value: "custom", label: t("story_tarot_filter_custom") });
    return options;
  }, [tarot.cards, t]);

  const effectiveTarotFilter: TarotFilter = tarotFilterOptions.some((opt) => opt.value === tarotFilter)
    ? tarotFilter
    : "all";

  const visibleTarotCards = useMemo(() => {
    if (effectiveTarotFilter === "all") return tarot.cards;
    return tarot.cards.filter((card) => classifyTarotCard(card) === effectiveTarotFilter);
  }, [effectiveTarotFilter, tarot.cards]);

  const effectiveDrawCount = Math.min(Math.max(1, tarot.drawCount), Math.max(1, tarot.cards.length));

  const styleSwitcher = (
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
  );

  const modeBar = (
    <div data-testid="story-deck-mode-bar" className="flex w-full flex-wrap items-center gap-2">
      <div data-testid="story-deck-mode-switch" className="max-md:w-full">
        <SegmentedControl<StoryDeckMode>
          compact
          mobileFill
          ariaLabel={t("story_deck_mode_aria")}
          value={activeMode}
          onChange={handleModeChange}
          options={[
            { value: STORY_DECK_MODE.events, label: t("story_deck_mode_events") },
            { value: STORY_DECK_MODE.tarot, label: t("story_deck_mode_tarot") },
          ]}
        />
      </div>
    </div>
  );

  const isEmptyUntouched = deck.cards.length === 0 && tarot.cards.length === 0;

  let content: React.ReactNode;
  if (isEmptyUntouched && error !== null) {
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
  } else if (isEmptyUntouched && isLoading) {
    content = (
      <div
        role="status"
        data-testid="story-deck-loading"
        className="flex items-center justify-center px-4 py-10 text-center text-[calc(var(--ui-fs)-2px)] text-t3"
      >
        {t("story_curtain_loading")}
      </div>
    );
  } else if (activeMode === STORY_DECK_MODE.tarot) {
    content = (
      <div className="flex min-w-0 flex-col gap-3">
        {modeBar}
        <div data-testid="story-tarot-header" className="flex w-full flex-wrap items-center gap-2">
          <span className="flex items-center gap-2 max-md:hidden">
            <Ic.cards className="shrink-0 text-accent" />
            <span className="whitespace-nowrap text-[calc(var(--ui-fs)-1px)] font-medium text-t1">
              {t("story_deck_mode_tarot")}
            </span>
            <span className="shrink-0 whitespace-nowrap tabular-nums text-t4">
              · {t("story_deck_cards_count", { count: tarot.cards.length })}
            </span>
          </span>
          <div className="flex flex-wrap items-center gap-2 max-md:w-full md:ml-auto">
            <div data-testid="story-tarot-preset-switch" className="max-md:w-full">
              <SegmentedControl<StoryTarotPreset>
                compact
                mobileFill
                ariaLabel={t("story_tarot_preset_aria")}
                value={tarot.preset}
                onChange={handlePresetChange}
                options={[
                  { value: STORY_TAROT_PRESET.major22, label: t("story_tarot_preset_major22") },
                  { value: STORY_TAROT_PRESET.full78, label: t("story_tarot_preset_full78") },
                ]}
              />
            </div>
            {styleSwitcher}
            <div className="flex flex-wrap items-center gap-2 max-md:w-full">
              <div
                role="group"
                aria-label={t("story_tarot_draw_count_aria")}
                className="flex shrink-0 items-center"
              >
                <NumberInput
                  value={effectiveDrawCount}
                  min={1}
                  max={Math.max(1, tarot.cards.length)}
                  disabled={tarot.cards.length === 0 || tarotBusy}
                  onChange={handleDrawCountChange}
                  inputTestId="story-tarot-draw-count"
                  className="w-[104px] max-md:w-[92px] shrink-0"
                />
              </div>
              <button
                type="button"
                data-testid="story-tarot-draw-btn"
                disabled={tarot.cards.length === 0 || tarotBusy}
                onClick={handleOpenTarotDraw}
                className={cn(deckButtonCls, "max-md:whitespace-nowrap")}
              >
                <Ic.shuffle className="h-3.5 w-3.5 shrink-0" />
                <span>{t("story_tarot_draw_button", { count: effectiveDrawCount })}</span>
              </button>
              <button
                type="button"
                data-testid="story-tarot-call-director"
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

        {tarotFilterOptions.length > 0 && (
          <div data-testid="story-tarot-filter" className="w-full">
            <SegmentedControl<TarotFilter>
              compact
              wrap
              mobileFill
              ariaLabel={t("story_tarot_filter_aria")}
              value={effectiveTarotFilter}
              onChange={setTarotFilter}
              options={tarotFilterOptions}
            />
          </div>
        )}

        {tarot.cards.length === 0 ? (
          <div data-testid="story-tarot-empty" className="flex flex-col items-center px-2.5 pb-2 pt-4 text-center">
            <div className="mb-3 flex shrink-0 justify-center">
              <StoryCardBack size="sm" style={cardStyle} className="-rotate-6" />
              <StoryCardBack size="sm" style={cardStyle} className="-ml-[60px] rotate-[5deg]" />
            </div>
            <p className="mb-3.5 max-w-[420px] shrink-0 text-[calc(var(--ui-fs)-1px)] leading-normal text-t3">
              {t("story_tarot_empty_hint")}
            </p>
            <button
              type="button"
              data-testid="story-tarot-add-card"
              onClick={() => openDialog({ kind: "tarot-new" })}
              className="flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-border2 bg-s2 px-3.5 font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-t1 transition-colors hover:bg-s3 [&_svg]:h-3.5 [&_svg]:w-3.5"
            >
              <Ic.plus />
              <span>{t("story_tarot_add_card")}</span>
            </button>
          </div>
        ) : (
          <div
            data-testid="story-tarot-grid"
            className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,calc(var(--ui-fs)*11.5)),1fr))] gap-3.5 max-md:grid-cols-2 max-md:gap-2.5"
          >
            {visibleTarotCards.map((card) => (
              <button
                key={card.id}
                type="button"
                data-testid="story-tarot-card-open"
                data-card-id={card.id}
                aria-label={t("story_tarot_open_card_aria", { name: card.name })}
                onClick={() => openDialog({ kind: "tarot-card", cardId: card.id })}
                className="block h-full w-full min-w-0 cursor-pointer rounded-[12px] border-0 bg-transparent p-0 text-left outline-none transition-transform duration-150 hover:-translate-y-0.5 focus-visible:ring-2 focus-visible:ring-accent motion-reduce:transition-none motion-reduce:hover:translate-y-0"
              >
                <StoryTarotCardFace
                  card={card}
                  size="grid"
                  style={cardStyle}
                  staged={stagedTarotIds.has(card.id)}
                />
              </button>
            ))}
            <button
              type="button"
              data-testid="story-tarot-add-card"
              onClick={() => openDialog({ kind: "tarot-new" })}
              className="flex h-[calc(var(--ui-fs)*18)] min-h-[calc(var(--ui-fs)*18)] w-full min-w-0 cursor-pointer flex-col items-center justify-center gap-2 rounded-[12px] border-[1.5px] border-dashed border-border2 px-3 text-center text-[calc(var(--ui-fs)-2px)] text-t3 transition-colors hover:border-accent hover:bg-accent-dim hover:text-t1 [&_svg]:h-5 [&_svg]:w-5"
            >
              <Ic.plus />
              <span>{t("story_tarot_add_card")}</span>
            </button>
          </div>
        )}
      </div>
    );
  } else if (deck.cards.length === 0) {
    content = (
      <div className="flex min-w-0 flex-col gap-3">
        {modeBar}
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
      </div>
    );
  } else {
    content = (
      <div className="flex min-w-0 flex-col gap-3">
        {modeBar}
        <div data-testid="story-deck-header" className="flex w-full flex-wrap items-center gap-2">
          <span className="flex items-center gap-2 max-md:hidden">
            <Ic.cards className="shrink-0 text-accent" />
            <span className="whitespace-nowrap text-[calc(var(--ui-fs)-1px)] font-medium text-t1">{t("story_deck_title")}</span>
            <span className="shrink-0 whitespace-nowrap tabular-nums text-t4">
              · {t("story_deck_cards_count", { count: deck.cards.length })}
            </span>
          </span>
          <div className="flex flex-wrap items-center gap-2 max-md:w-full md:ml-auto">
            {styleSwitcher}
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
              <StoryCardFace card={card} size="grid" style={cardStyle} staged={stagedEventIds.has(card.id)} />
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
      <StoryTarotDrawDialog
        open={tarotDrawCards !== null}
        cards={tarotDrawCards ?? []}
        busy={tarotBusy}
        onRedraw={() => drawTarot(tarot.drawCount)}
        onApply={handleApplyTarotDraw}
        onClose={() => setTarotDrawCards(null)}
      />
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
