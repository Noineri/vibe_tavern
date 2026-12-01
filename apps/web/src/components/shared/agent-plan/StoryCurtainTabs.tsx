import { STORY_DECK_MODE } from "@vibe-tavern/domain";
import { useT } from "../../../i18n/context.js";
import { useStoryDeck } from "../../../hooks/use-story-deck.js";
import {
  DEFAULT_STORY_CURTAIN_TAB,
  STORY_CURTAIN_TABS,
  useStoryCurtainTabStore,
  type StoryCurtainTab,
} from "../../../stores/story-curtain-tab-store.js";
import { SegmentedControl } from "../SegmentedControl.js";

/**
 * Centered, pinned tab strip above the story curtain's shared scroll body.
 * The plain tab store remembers the selection per chat, defaulting to events.
 * The deck count comes from useStoryDeck's one-fetch-per-branch cache; the
 * events count is supplied by the section's existing remaining-count derivation.
 * On phones mobileFill gives three equal segments on one line: the mockup's
 * approximately 280px budget fits within 343px. Desktop keeps natural sizing.
 * The panel mounts this strip only while the curtain is open.
 */
export function StoryCurtainTabs({
  chatId,
  branchId,
  eventsCount,
}: {
  chatId: string;
  branchId: string;
  /** The events tab's muted count — the SAME remaining count the curtain
   *  header derives (the section passes it; never a second derivation). */
  eventsCount: number;
}) {
  const { t } = useT();
  const tab = useStoryCurtainTabStore((s) => s.tabsByChat[chatId] ?? DEFAULT_STORY_CURTAIN_TAB);
  const setTab = useStoryCurtainTabStore((s) => s.setTab);
  const { deck, activeMode, tarot } = useStoryDeck(chatId, branchId);
  const deckCount = activeMode === STORY_DECK_MODE.tarot ? tarot.cards.length : deck.cards.length;
  const countCls = "text-[calc(var(--ui-fs)-3px)] tabular-nums text-t4";
  return (
    <div data-testid="story-curtain-tabs" className="flex shrink-0 justify-center px-3 pt-3">
      <SegmentedControl<StoryCurtainTab>
        value={tab}
        onChange={(next) => setTab(chatId, next)}
        ariaLabel={t("story_deck_tabs_aria")}
        mobileFill
        options={[
          {
            value: STORY_CURTAIN_TABS.events,
            label: (
              <>
                {t("story_deck_tab_events")} <span className={countCls}>{eventsCount}</span>
              </>
            ),
          },
          {
            value: STORY_CURTAIN_TABS.deck,
            label: (
              <>
                {t("story_deck_tab_deck")} <span className={countCls}>{deckCount}</span>
              </>
            ),
          },
          { value: STORY_CURTAIN_TABS.calendar, label: t("story_deck_tab_calendar") },
        ]}
      />
    </div>
  );
}
