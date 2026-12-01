import { useEffect, useState, type ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import { STORY_STAGED_CARD_KIND, type StoryStagedCard } from "@vibe-tavern/domain";
import { toast } from "sonner";
import { cn } from "../../lib/cn.js";
import { useIsMobile } from "../../hooks/use-mobile.js";
import { useStoryDeck } from "../../hooks/use-story-deck.js";
import { useT } from "../../i18n/context.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { useStoryCardStyleStore } from "../../stores/story-card-style-store.js";
import { BottomSheet } from "../shared/BottomSheet.js";
import { Ic, Icons } from "../shared/icons.js";
import { getModalPortal } from "../shared/modal-helpers.js";
import { ScrollArea } from "../shared/scroll-area.js";
import { CustomTooltip, TooltipProvider } from "../shared/Tooltip.js";
import {
  STORY_CARD_SUIT_META,
  TAROT_ART_TINT_CLS,
  storyTarotArtSrc,
} from "../shared/agent-plan/StoryCard.js";

export interface StoryCardsPendingChipProps {
  /** When true, render statically inside PlayMode's shared launcher bar
   *  (mirroring DicePanel / ExperienceLauncher). */
  readonly docked?: boolean;
}

/**
 * StoryCardsPendingChip (Wave 5, DK-22c) — docked pill above the chat input
 * showing staged Event & Tarot cards queued for the next RP reply.
 *
 * Returns `null` when Story Plan is off or when `staged.length === 0` so idle
 * chats keep zero extra launcher chrome and never fire unsolicited GETs.
 */
export function StoryCardsPendingChip({ docked = false }: StoryCardsPendingChipProps = {}): ReactNode {
  const { t } = useT();
  const isMobile = useIsMobile();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);

  const activeChat = useSnapshotStore((s) => s.activeChat);
  const activeBranch = useSnapshotStore((s) => s.activeBranch);
  const chatId = activeChat?.id ?? null;
  const branchId = activeBranch?.id ?? activeChat?.activeBranchId ?? null;
  const enabled = activeChat?.insightsConfig.storyPlanEnabled ?? false;

  const { staged, unstageCard, clearStaged } = useStoryDeck(
    enabled ? chatId : null,
    enabled ? branchId : null,
  );

  useEffect(() => {
    setExpanded(false);
  }, [chatId, branchId, enabled]);

  useEffect(() => {
    if (staged.length === 0) setExpanded(false);
  }, [staged.length]);

  if (!enabled || !chatId || !branchId || staged.length === 0) return null;

  const handleRemove = (card: StoryStagedCard) => {
    if (busy) return;
    setBusy(true);
    void unstageCard(card.kind, card.id)
      .catch(() => {
        toast.error(t("story_deck_dialog_save_error"));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const handleClear = () => {
    if (busy) return;
    setBusy(true);
    void clearStaged()
      .then(() => setExpanded(false))
      .catch(() => {
        toast.error(t("story_deck_dialog_save_error"));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const body = (
    <StoryCardsPendingBody
      staged={staged}
      busy={busy}
      showTitle={!isMobile}
      onRemove={handleRemove}
      onClear={handleClear}
    />
  );

  const popover = (
    <Popover.Root open={expanded} onOpenChange={setExpanded}>
      <Popover.Trigger asChild>
        <button
          type="button"
          data-testid="story-cards-pending-trigger"
          aria-expanded={expanded}
          aria-label={t("story_cards_pending_title")}
          className="glass-blur flex min-h-9 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border border-accent/40 bg-accent-dim px-2.5 py-1 font-ui text-[calc(var(--ui-fs)-3px)] font-medium text-accent-t shadow-sm transition-colors hover:bg-s3 hover:text-t1"
        >
          <Ic.cards />
          <span>{t("story_cards_pending_chip_label", { count: staged.length })}</span>
          <Icons.Caret direction={expanded ? "d" : "u"} />
        </button>
      </Popover.Trigger>
      {!isMobile && (
        <Popover.Portal container={getModalPortal() ?? undefined}>
          <Popover.Content
            side="top"
            align="center"
            sideOffset={4}
            data-testid="story-cards-pending-popover"
            className="glass-blur z-[220] w-[24rem] max-w-[calc(100vw-2rem)] overflow-hidden rounded-lg border border-border2 bg-glass-bg shadow-[0_12px_28px_rgba(0,0,0,0.45)] outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
          >
            {body}
          </Popover.Content>
        </Popover.Portal>
      )}
    </Popover.Root>
  );

  const sheet = expanded && isMobile && (
    <BottomSheet open={true} onClose={() => setExpanded(false)} title={t("story_cards_pending_title")}>
      {body}
    </BottomSheet>
  );

  if (docked) {
    return (
      <>
        {popover}
        {sheet}
      </>
    );
  }

  return (
    <div className="absolute bottom-full left-1/2 z-20 mb-1 flex -translate-x-1/2 items-center">
      {popover}
      {sheet}
    </div>
  );
}

/** Shared body for desktop Popover and mobile BottomSheet; exported for direct tests. */
export function StoryCardsPendingBody({
  staged,
  busy,
  showTitle,
  onRemove,
  onClear,
}: {
  staged: readonly StoryStagedCard[];
  busy: boolean;
  showTitle: boolean;
  onRemove: (card: StoryStagedCard) => void;
  onClear: () => void;
}) {
  const { t } = useT();
  const cardStyle = useStoryCardStyleStore((s) => s.style);

  return (
    <TooltipProvider delayDuration={300}>
      <div data-testid="story-cards-pending-body" className="flex flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          {showTitle ? (
            <span className="font-ui text-[calc(var(--ui-fs)-2px)] font-semibold text-t1">
              {t("story_cards_pending_title")}
            </span>
          ) : (
            <span className="font-ui text-[calc(var(--ui-fs)-3px)] text-t3">
              {t("story_cards_pending_chip_label", { count: staged.length })}
            </span>
          )}
          <button
            type="button"
            data-testid="story-cards-pending-clear"
            disabled={busy}
            onClick={onClear}
            className="cursor-pointer rounded px-2 py-0.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t3 transition-colors hover:bg-s2 hover:text-t1 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {t("story_cards_pending_clear")}
          </button>
        </div>

        <ScrollArea scrollbarSize="thin" className="max-h-[60vh]" contentClassName="space-y-1.5 p-3">
          {staged.map((card) => {
            const isEvent = card.kind === STORY_STAGED_CARD_KIND.event;
            const label = isEvent ? card.title : card.name;
            const suitMeta = isEvent ? STORY_CARD_SUIT_META[card.suit] : null;
            return (
              <div
                key={`${card.kind}:${card.id}`}
                data-testid="story-cards-pending-row"
                data-card-kind={card.kind}
                data-card-id={card.id}
                className="flex items-start gap-2 rounded-md border border-border bg-s2/70 p-2"
              >
                {!isEvent && (
                  <div className="mt-0.5 flex h-10 w-7 shrink-0 items-center justify-center overflow-hidden rounded border border-border2 bg-surface p-0.5">
                    <img
                      src={storyTarotArtSrc(card.catalogKey)}
                      alt=""
                      aria-hidden="true"
                      className={cn("h-full w-full object-contain", TAROT_ART_TINT_CLS[cardStyle])}
                    />
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded-full border border-border bg-surface px-1.5 py-px font-ui text-[calc(var(--ui-fs)-5px)] font-medium text-t2">
                      {isEvent ? t("story_cards_pending_kind_event") : t("story_cards_pending_kind_tarot")}
                    </span>
                    {suitMeta !== null && (
                      <span
                        className={cn(
                          "rounded-full px-1.5 py-px font-ui text-[calc(var(--ui-fs)-5px)] font-medium",
                          suitMeta.dimBgCls,
                          suitMeta.textCls,
                        )}
                      >
                        {t(suitMeta.labelKey)}
                      </span>
                    )}
                  </div>
                  <div
                    translate="yes"
                    className="mt-1 break-words font-body text-[calc(var(--ui-fs)-1px)] font-medium leading-snug text-t1"
                  >
                    {label}
                  </div>
                  {isEvent && card.body !== "" && (
                    <p
                      translate="yes"
                      className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words font-ui text-[calc(var(--ui-fs)-3px)] leading-snug text-t2"
                    >
                      {card.body}
                    </p>
                  )}
                  <div className="mt-1 font-ui text-[calc(var(--ui-fs)-4px)] text-t3">
                    {isEvent ? t("story_cards_pending_event_note") : t("story_cards_pending_tarot_note")}
                  </div>
                </div>
                <CustomTooltip content={t("story_cards_pending_remove_aria", { name: label })}>
                  <button
                    type="button"
                    data-testid="story-cards-pending-remove"
                    aria-label={t("story_cards_pending_remove_aria", { name: label })}
                    disabled={busy}
                    onClick={() => onRemove(card)}
                    className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-t3 transition-colors hover:bg-s3 hover:text-t1 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Ic.close />
                  </button>
                </CustomTooltip>
              </div>
            );
          })}
        </ScrollArea>
      </div>
    </TooltipProvider>
  );
}
