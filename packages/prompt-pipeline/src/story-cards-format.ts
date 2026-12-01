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
  findStoryTarotCatalogEntry,
  STORY_EVENT_CARDS_DEFAULT_INSTRUCTION,
  STORY_EVENT_CARDS_PROMPT_HEADER,
  STORY_STAGED_CARD_KIND,
  STORY_TAROT_DEFAULT_INSTRUCTION,
  STORY_TAROT_DRAWN_PREFIX,
  STORY_TAROT_PROMPT_HEADER,
  type MessageStoryCardSnapshot,
  type StoryStagedEventCard,
  type StoryStagedTarotCard,
} from "@vibe-tavern/domain";

export interface StoryCardsPromptInstructions {
  eventInstruction?: string;
  tarotInstruction?: string;
}

function formatEventCardsSection(
  events: readonly StoryStagedEventCard[],
  eventInstruction?: string,
): string {
  const lines = events
    .map((card) => {
      const title = card.title.trim();
      if (!title) return "";
      const body = card.body.trim();
      return body ? `- ${title}: ${body}` : `- ${title}`;
    })
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";
  const instruction = eventInstruction?.trim() || STORY_EVENT_CARDS_DEFAULT_INSTRUCTION;
  return [
    STORY_EVENT_CARDS_PROMPT_HEADER,
    ...lines,
    instruction,
  ].join("\n");
}

function resolveTarotPromptName(card: StoryStagedTarotCard): string {
  // Always emit canonical English names for built-in 78-card catalog entries
  // regardless of UI locale so LLM symbolic associations stay sharp; custom
  // cards without a catalog entry keep their authored name.
  const catalogEntry = findStoryTarotCatalogEntry(card.catalogKey);
  if (catalogEntry) return catalogEntry.defaultName;
  return card.name.trim();
}

function formatTarotCardsSection(
  tarot: readonly StoryStagedTarotCard[],
  tarotInstruction?: string,
): string {
  const names = tarot.map(resolveTarotPromptName).filter((name) => name.length > 0);
  if (names.length === 0) return "";
  const instruction = tarotInstruction?.trim() || STORY_TAROT_DEFAULT_INSTRUCTION;
  return [
    STORY_TAROT_PROMPT_HEADER,
    `${STORY_TAROT_DRAWN_PREFIX} ${names.join(", ")}.`,
    instruction,
  ].join("\n");
}

/**
 * Pure serializer for message-bound story cards. Returns `""` when `cards` is
 * empty or contains no usable entries.
 */
export function formatStoryCardsPromptBlock(
  cards: readonly MessageStoryCardSnapshot[],
  instructions?: StoryCardsPromptInstructions,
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
    formatEventCardsSection(events, instructions?.eventInstruction),
    formatTarotCardsSection(tarot, instructions?.tarotInstruction),
  ].filter((section) => section.length > 0);
  return sections.join("\n\n");
}
