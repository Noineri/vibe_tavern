/**
 * Pure Story Deck card prompt serializer (Wave 5, DK-21a).
 *
 * - Event cards contribute their title + body as one-shot plot-twist direction.
 * - Tarot cards contribute ONLY their card names with brief creative-inspiration
 *   framing (never meanings, spread positions, reversed interpretations, or
 *   unused deck cards).
 * - Stacked event + Tarot cards combine cleanly into one coherent block.
 */

import {
  STORY_STAGED_CARD_KIND,
  type MessageStoryCardSnapshot,
  type StoryStagedEventCard,
  type StoryStagedTarotCard,
} from "@vibe-tavern/domain";

function formatEventCardsSection(events: readonly StoryStagedEventCard[]): string {
  const lines = events
    .map((card) => {
      const title = card.title.trim();
      if (!title) return "";
      const body = card.body.trim();
      return body ? `- ${title}: ${body}` : `- ${title}`;
    })
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";
  return [
    "[Story Event Cards — weave into this reply]",
    ...lines,
  ].join("\n");
}

function formatTarotCardsSection(tarot: readonly StoryStagedTarotCard[]): string {
  const names = tarot.map((card) => card.name.trim()).filter((name) => name.length > 0);
  if (names.length === 0) return "";
  return [
    "[Story Tarot — creative inspiration for this reply]",
    `Drawn cards: ${names.join(", ")}.`,
    "Use these names purely as subtle thematic, symbolic, or tonal inspiration for this reply; do not mention cards unless part of the scene.",
  ].join("\n");
}

/**
 * Pure serializer for message-bound story cards. Returns `""` when `cards` is
 * empty or contains no usable entries.
 */
export function formatStoryCardsPromptBlock(
  cards: readonly MessageStoryCardSnapshot[],
): string {
  if (cards.length === 0) return "";
  const events: StoryStagedEventCard[] = [];
  const tarot: StoryStagedTarotCard[] = [];
  for (const card of cards) {
    if (card.kind === STORY_STAGED_CARD_KIND.event) {
      events.push(card);
    } else if (card.kind === STORY_STAGED_CARD_KIND.tarot) {
      tarot.push(card);
    }
  }
  const sections = [
    formatEventCardsSection(events),
    formatTarotCardsSection(tarot),
  ].filter((section) => section.length > 0);
  return sections.join("\n\n");
}
