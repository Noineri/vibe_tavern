import { isRecord } from "./is-record.js";
import {
  STORY_TAROT_PRESET,
  isStoryTarotPreset,
  type StoryTarotPreset,
} from "./story-tarot-catalog.js";

/** The five suits a story deck's twist cards are filed under (DK-3's fixed
 * set). `as const` object + derived type — never a TS enum. */
export const STORY_CARD_SUIT = {
  threat: "threat",
  encounter: "encounter",
  discovery: "discovery",
  mystery: "mystery",
  change: "change",
} as const;

export type StoryCardSuit = typeof STORY_CARD_SUIT[keyof typeof STORY_CARD_SUIT];

/** The two deck collections inside the single Deck tab (Wave 5, DK-20a). */
export const STORY_DECK_MODE = {
  events: "events",
  tarot: "tarot",
} as const;

export type StoryDeckMode = typeof STORY_DECK_MODE[keyof typeof STORY_DECK_MODE];

/** Discriminator for staged & message-bound card snapshots (Wave 5, DK-20a). */
export const STORY_STAGED_CARD_KIND = {
  event: "event",
  tarot: "tarot",
} as const;

export type StoryStagedCardKind =
  typeof STORY_STAGED_CARD_KIND[keyof typeof STORY_STAGED_CARD_KIND];

export const DEFAULT_STORY_TAROT_DRAW_COUNT = 3;

/** One twist card in a chat branch's event story deck. */
export interface StoryCard {
  id: string;
  suit: StoryCardSuit;
  title: string;
  body: string;
}

/** One card in a chat branch's Tarot collection (Wave 5, DK-20a). */
export interface StoryTarotCard {
  id: string;
  /** Optional key into `STORY_TAROT_CATALOG_78` (for art & i18n lookup). */
  catalogKey?: string;
  name: string;
}

/** Per-branch Tarot collection state stored alongside event `cards` (DK-20a). */
export interface StoryTarotDeck {
  /** False until the branch first activates Tarot mode (lazy Major-22 seed). */
  initialized: boolean;
  preset: StoryTarotPreset;
  drawCount: number;
  cards: StoryTarotCard[];
}

export const EMPTY_STORY_TAROT_DECK: StoryTarotDeck = {
  initialized: false,
  preset: STORY_TAROT_PRESET.major22,
  drawCount: DEFAULT_STORY_TAROT_DRAW_COUNT,
  cards: [],
};

/** One staged or message-bound Event card snapshot (title + body). */
export interface StoryStagedEventCard {
  kind: typeof STORY_STAGED_CARD_KIND.event;
  id: string;
  suit: StoryCardSuit;
  title: string;
  body: string;
}

/** One staged or message-bound Tarot card snapshot (name only; no meaning). */
export interface StoryStagedTarotCard {
  kind: typeof STORY_STAGED_CARD_KIND.tarot;
  id: string;
  catalogKey?: string;
  name: string;
}

/** One staged card armed for the next RP reply. */
export type StoryStagedCard = StoryStagedEventCard | StoryStagedTarotCard;

/**
 * Immutable card snapshot bound to a sent user message (`message_story_cards`)
 * and projected onto `MessageDto.storyCards` and prompt assembly (DK-20a).
 */
export type MessageStoryCardSnapshot = StoryStagedCard;

/**
 * The one story deck each chat branch may own (DIRECTOR_DECK_CALENDAR_PLAN
 * DK-3 + Wave 5 DK-20a).
 *
 * Wave 5 fields (`activeMode`, `tarot`, `staged`, `stagedRevision`) are
 * optional so legacy `{ cards }` payloads normalize and round-trip without
 * breaking existing callers; readers use the `resolveStoryDeck*` helpers below
 * as the single source of defaults.
 */
export interface StoryDeck {
  cards: StoryCard[];
  activeMode?: StoryDeckMode;
  tarot?: StoryTarotDeck;
  staged?: StoryStagedCard[];
  stagedRevision?: number;
}

export const EMPTY_STORY_DECK: StoryDeck = { cards: [] };

export function isStoryCardSuit(value: unknown): value is StoryCardSuit {
  return Object.values(STORY_CARD_SUIT).some((suit) => suit === value);
}

export function isStoryDeckMode(value: unknown): value is StoryDeckMode {
  return Object.values(STORY_DECK_MODE).some((mode) => mode === value);
}

export function resolveStoryDeckMode(deck: StoryDeck): StoryDeckMode {
  return deck.activeMode ?? STORY_DECK_MODE.events;
}

export function resolveStoryTarotDeck(deck: StoryDeck): StoryTarotDeck {
  return deck.tarot ?? EMPTY_STORY_TAROT_DECK;
}

export function resolveStoryDeckStaged(deck: StoryDeck): StoryStagedCard[] {
  return deck.staged ?? [];
}

export function resolveStoryDeckStagedRevision(deck: StoryDeck): number {
  return deck.stagedRevision ?? 0;
}

function normalizeStoryTarotCard(candidate: unknown): StoryTarotCard | null {
  if (!isRecord(candidate)) return null;
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  const name = typeof candidate.name === "string" ? candidate.name.trim() : "";
  if (!id || !name) return null;
  const rawCatalogKey =
    typeof candidate.catalogKey === "string" ? candidate.catalogKey.trim() : "";
  return rawCatalogKey ? { id, catalogKey: rawCatalogKey, name } : { id, name };
}

function normalizeStoryTarotDeck(raw: unknown): StoryTarotDeck | undefined {
  if (!isRecord(raw)) return undefined;
  const initialized = typeof raw.initialized === "boolean" ? raw.initialized : false;
  const preset = isStoryTarotPreset(raw.preset) ? raw.preset : STORY_TAROT_PRESET.major22;
  const drawCount =
    typeof raw.drawCount === "number" && Number.isInteger(raw.drawCount) && raw.drawCount >= 1
      ? raw.drawCount
      : DEFAULT_STORY_TAROT_DRAW_COUNT;
  const cards: StoryTarotCard[] = [];
  const rawCards = Array.isArray(raw.cards) ? raw.cards : [];
  for (const candidate of rawCards) {
    const normalized = normalizeStoryTarotCard(candidate);
    if (normalized) cards.push(normalized);
  }
  return { initialized, preset, drawCount, cards };
}

/**
 * Normalizes a single staged or message-bound story card snapshot. Returns
 * `null` when the raw value is malformed or missing required fields.
 */
export function normalizeMessageStoryCardSnapshot(
  raw: unknown,
): MessageStoryCardSnapshot | null {
  if (!isRecord(raw)) return null;
  if (raw.kind === STORY_STAGED_CARD_KIND.event) {
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    if (!id || !title) return null;
    if (!isStoryCardSuit(raw.suit)) return null;
    return {
      kind: STORY_STAGED_CARD_KIND.event,
      id,
      suit: raw.suit,
      title,
      body: typeof raw.body === "string" ? raw.body : "",
    };
  }
  if (raw.kind === STORY_STAGED_CARD_KIND.tarot) {
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!id || !name) return null;
    const rawCatalogKey =
      typeof raw.catalogKey === "string" ? raw.catalogKey.trim() : "";
    return rawCatalogKey
      ? { kind: STORY_STAGED_CARD_KIND.tarot, id, catalogKey: rawCatalogKey, name }
      : { kind: STORY_STAGED_CARD_KIND.tarot, id, name };
  }
  return null;
}

/** Normalizes an array of persisted staged or message-bound card snapshots. */
export function normalizeMessageStoryCards(raw: unknown): MessageStoryCardSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const result: MessageStoryCardSnapshot[] = [];
  for (const candidate of raw) {
    const normalized = normalizeMessageStoryCardSnapshot(candidate);
    if (normalized) result.push(normalized);
  }
  return result;
}

/**
 * Normalizes a story deck loaded from persisted JSON without imposing product
 * length limits (the same tolerance philosophy as normalizeAgentPlan). A card
 * survives when it is a plain object with a non-empty trimmed `id`, a
 * non-empty trimmed `title`, and a known `suit`; a missing/non-string `body`
 * reads as "" and unknown extra keys are dropped — invalid cards are dropped
 * while the valid ones keep their order. A raw value that is not a plain
 * object (a bare array, a string, null) is not a deck at all and reads as
 * null — normalizeAgentPlan's exact contract; the read paths above the store
 * map null to the empty deck.
 *
 * Wave 5 fields (`activeMode`, `tarot`, `staged`, `stagedRevision`) are
 * preserved and normalized when present while legacy `{ cards }` rows stay
 * untouched.
 */
export function normalizeStoryDeck(raw: unknown): StoryDeck | null {
  if (!isRecord(raw)) return null;

  const cards: StoryCard[] = [];
  const rawCards = Array.isArray(raw.cards) ? raw.cards : [];
  for (const candidate of rawCards) {
    if (!isRecord(candidate)) continue;
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    const title = typeof candidate.title === "string" ? candidate.title.trim() : "";
    if (!id || !title) continue;
    if (!isStoryCardSuit(candidate.suit)) continue;
    cards.push({
      id,
      suit: candidate.suit,
      title,
      body: typeof candidate.body === "string" ? candidate.body : "",
    });
  }

  const deck: StoryDeck = { cards };
  if (isStoryDeckMode(raw.activeMode)) {
    deck.activeMode = raw.activeMode;
  }
  const tarot = normalizeStoryTarotDeck(raw.tarot);
  if (tarot !== undefined) {
    deck.tarot = tarot;
  }
  if (Array.isArray(raw.staged)) {
    deck.staged = normalizeMessageStoryCards(raw.staged);
  }
  if (
    typeof raw.stagedRevision === "number" &&
    Number.isInteger(raw.stagedRevision) &&
    raw.stagedRevision >= 0
  ) {
    deck.stagedRevision = raw.stagedRevision;
  }

  return deck;
}

/**
 * Single source of truth for the fixed (non-editable) Story Deck prompt framing
 * and canonical fallback instructions. Shared between `packages/prompt-pipeline`
 * (serialization) and `apps/web` (`ServicePromptsPane` read-only prefix display).
 */
export const STORY_EVENT_CARDS_PROMPT_HEADER = "[Story Event Cards]" as const;
export const STORY_EVENT_CARDS_DEFAULT_INSTRUCTION =
  "Weave these event cards naturally into this reply as concrete plot developments or twists; do not mention cards unless part of the scene." as const;

export const STORY_TAROT_PROMPT_HEADER = "[Story Tarot]" as const;
export const STORY_TAROT_DRAWN_PREFIX = "Drawn cards:" as const;
export const STORY_TAROT_DEFAULT_INSTRUCTION =
  "Use these names purely as subtle thematic, symbolic, or tonal inspiration for this reply; do not mention cards unless part of the scene." as const;
