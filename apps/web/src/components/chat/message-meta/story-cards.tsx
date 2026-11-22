// ────────────────────────────────────────────────────────────────────────────
// Story cards message-meta badge (Wave 5, DK-22c)
// ────────────────────────────────────────────────────────────────────────────
// Registers the message-owned Story Cards badge in user-message footers.
// Historical truth, frozen: rendering reads ONLY ctx.storyCards — the immutable
// snapshots persisted on the user message at send time (never consults live
// branch deck state, so editing/removing cards later never mutates history).
// ────────────────────────────────────────────────────────────────────────────

import { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { STORY_STAGED_CARD_KIND, type MessageStoryCardSnapshot } from "@vibe-tavern/domain";
import { useIsMobile } from "../../../hooks/use-mobile.js";
import { useT } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import {
  registerMessageMeta,
  type MessageMetaDescriptor,
} from "../../../lib/message-meta-registry.js";
import { useStoryCardStyleStore } from "../../../stores/story-card-style-store.js";
import { BottomSheet } from "../../shared/BottomSheet.js";
import { Ic } from "../../shared/icons.js";
import { getModalPortal } from "../../shared/modal-helpers.js";
import { ScrollArea } from "../../shared/scroll-area.js";
import {
  STORY_CARD_SUIT_META,
  TAROT_ART_TINT_CLS,
  storyTarotArtSrc,
} from "../../shared/agent-plan/StoryCard.js";

const TRIGGER_CLS =
  "inline-flex items-center gap-1 rounded font-ui text-[calc(var(--ui-fs)-4px)] text-t3 transition-colors hover:text-t1 cursor-pointer";

/**
 * Compact badge in the user-message footer. Click opens the frozen applied
 * Event & Tarot cards detail (desktop Radix Popover, mobile BottomSheet).
 */
export function StoryCardsMetaBadge({ cards }: { cards: MessageStoryCardSnapshot[] }) {
  const { t } = useT();
  const isMobile = useIsMobile();
  const [open, setOpen] = useState(false);

  return (
    <>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button
            type="button"
            data-testid="story-cards-meta-trigger"
            className={TRIGGER_CLS}
            aria-label={t("story_cards_meta_title")}
          >
            <Ic.cards />
            <span>{t("story_cards_meta_label", { count: cards.length })}</span>
          </button>
        </Popover.Trigger>
        {!isMobile && (
          <Popover.Portal container={getModalPortal() ?? undefined}>
            <Popover.Content
              side="top"
              align="start"
              sideOffset={4}
              data-testid="story-cards-meta-popover"
              className="glass-blur z-[220] w-[22rem] max-w-[calc(100vw-2rem)] overflow-hidden rounded-lg border border-border2 bg-glass-bg shadow-[0_12px_28px_rgba(0,0,0,0.45)] outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
            >
              <StoryCardsMetaDetailContent cards={cards} showTitle={true} />
            </Popover.Content>
          </Popover.Portal>
        )}
      </Popover.Root>

      {open && isMobile && (
        <BottomSheet open={true} onClose={() => setOpen(false)} title={t("story_cards_meta_title")}>
          <StoryCardsMetaDetailContent cards={cards} showTitle={false} />
        </BottomSheet>
      )}
    </>
  );
}

/** Read-only frozen applied-cards detail; exported for direct unit tests. */
export function StoryCardsMetaDetailContent({
  cards,
  showTitle = true,
}: {
  cards: readonly MessageStoryCardSnapshot[];
  showTitle?: boolean;
}) {
  const { t } = useT();
  const cardStyle = useStoryCardStyleStore((s) => s.style);
  const eventCards = cards.filter((card) => card.kind === STORY_STAGED_CARD_KIND.event);
  const tarotCards = cards.filter((card) => card.kind === STORY_STAGED_CARD_KIND.tarot);

  return (
    <div data-testid="story-cards-meta-detail" className="flex flex-col">
      {showTitle && (
        <div className="border-b border-border px-3 py-2 font-ui text-[calc(var(--ui-fs)-2px)] font-semibold text-t1">
          {t("story_cards_meta_title")}
        </div>
      )}
      <ScrollArea scrollbarSize="thin" className="max-h-[70vh]" contentClassName="space-y-3 p-3">
        {eventCards.length > 0 && (
          <section data-testid="story-cards-meta-events" className="space-y-1.5">
            <div className="font-ui text-[calc(var(--ui-fs)-4px)] font-semibold uppercase tracking-[0.06em] text-t3">
              {t("story_cards_meta_event_section")}
            </div>
            {eventCards.map((card) => {
              const suitMeta = STORY_CARD_SUIT_META[card.suit];
              return (
                <div
                  key={`event:${card.id}`}
                  data-testid="story-cards-meta-event-item"
                  className="rounded-md border border-border bg-s2/70 p-2.5"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={cn(
                        "rounded-full px-1.5 py-px font-ui text-[calc(var(--ui-fs)-5px)] font-medium",
                        suitMeta.dimBgCls,
                        suitMeta.textCls,
                      )}
                    >
                      {t(suitMeta.labelKey)}
                    </span>
                    <span
                      translate="yes"
                      className="break-words font-body text-[calc(var(--ui-fs)-1px)] font-medium text-t1"
                    >
                      {card.title}
                    </span>
                  </div>
                  {card.body !== "" && (
                    <p
                      translate="yes"
                      className="mt-1 whitespace-pre-wrap break-words font-ui text-[calc(var(--ui-fs)-3px)] leading-relaxed text-t2"
                    >
                      {card.body}
                    </p>
                  )}
                </div>
              );
            })}
          </section>
        )}

        {tarotCards.length > 0 && (
          <section data-testid="story-cards-meta-tarot" className="space-y-1.5">
            <div className="font-ui text-[calc(var(--ui-fs)-4px)] font-semibold uppercase tracking-[0.06em] text-t3">
              {t("story_cards_meta_tarot_section")}
            </div>
            <div className="space-y-1.5">
              {tarotCards.map((card) => (
                <div
                  key={`tarot:${card.id}`}
                  data-testid="story-cards-meta-tarot-item"
                  className="flex items-center gap-2 rounded-md border border-border bg-s2/70 p-2"
                >
                  <div className="flex h-10 w-7 shrink-0 items-center justify-center overflow-hidden rounded border border-border2 bg-surface p-0.5">
                    <img
                      src={storyTarotArtSrc(card.catalogKey)}
                      alt=""
                      aria-hidden="true"
                      className={cn("h-full w-full object-contain", TAROT_ART_TINT_CLS[cardStyle])}
                    />
                  </div>
                  <span
                    translate="yes"
                    className="min-w-0 flex-1 break-words font-body text-[calc(var(--ui-fs)-1px)] font-medium text-t1"
                  >
                    {card.name}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}
      </ScrollArea>
    </div>
  );
}

export const storyCardsMetaDescriptor: MessageMetaDescriptor = {
  id: "story-cards",
  order: 7,
  roles: ["user"],
  visible: (ctx) => (ctx.storyCards?.length ?? 0) > 0,
  render: (ctx) => <StoryCardsMetaBadge cards={ctx.storyCards ?? []} />,
};

registerMessageMeta(storyCardsMetaDescriptor);
