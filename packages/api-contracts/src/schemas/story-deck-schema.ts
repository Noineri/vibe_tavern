import {
  STORY_CARD_SUIT,
  STORY_DECK_MODE,
  STORY_STAGED_CARD_KIND,
  STORY_TAROT_PRESET,
} from "@vibe-tavern/domain";
import { z } from "zod";

/**
 * One persisted twist card in a chat branch's story deck (DK-3). A STRICT
 * mirror of the domain card shape — `suit` one of the five fixed suits, no
 * extra keys, and deliberately no length limits (the domain normalizer
 * imposes none either; mirrors agent-plan-schema.ts's strict style).
 */
export const storyCardSchema = z
  .object({
    id: z.string(),
    suit: z.enum(Object.values(STORY_CARD_SUIT)),
    title: z.string(),
    body: z.string(),
  })
  .strict();
export type StoryCard = z.infer<typeof storyCardSchema>;

export const storyDeckModeSchema = z.enum(Object.values(STORY_DECK_MODE));
export type StoryDeckMode = z.infer<typeof storyDeckModeSchema>;

export const storyTarotPresetSchema = z.enum(Object.values(STORY_TAROT_PRESET));
export type StoryTarotPreset = z.infer<typeof storyTarotPresetSchema>;

/** One persisted card in a branch's Tarot collection (Wave 5, DK-20a). */
export const storyTarotCardSchema = z
  .object({
    id: z.string(),
    catalogKey: z.string().min(1).optional(),
    name: z.string(),
  })
  .strict();
export type StoryTarotCard = z.infer<typeof storyTarotCardSchema>;

/** Per-branch Tarot deck state stored alongside event cards (Wave 5, DK-20a). */
export const storyTarotDeckSchema = z
  .object({
    initialized: z.boolean(),
    preset: storyTarotPresetSchema,
    drawCount: z.number().int().min(1),
    cards: z.array(storyTarotCardSchema),
  })
  .strict();
export type StoryTarotDeck = z.infer<typeof storyTarotDeckSchema>;

/** One staged or message-bound Event card snapshot (Wave 5, DK-20a). */
export const storyStagedEventCardSchema = z
  .object({
    kind: z.literal(STORY_STAGED_CARD_KIND.event),
    id: z.string().min(1),
    suit: z.enum(Object.values(STORY_CARD_SUIT)),
    title: z.string().min(1),
    body: z.string(),
  })
  .strict();
export type StoryStagedEventCard = z.infer<typeof storyStagedEventCardSchema>;

/** One staged or message-bound Tarot card snapshot (Wave 5, DK-20a). */
export const storyStagedTarotCardSchema = z
  .object({
    kind: z.literal(STORY_STAGED_CARD_KIND.tarot),
    id: z.string().min(1),
    catalogKey: z.string().min(1).optional(),
    name: z.string().min(1),
  })
  .strict();
export type StoryStagedTarotCard = z.infer<typeof storyStagedTarotCardSchema>;

/** One staged card armed for the next RP reply (Wave 5, DK-20a). */
export const storyStagedCardSchema = z.discriminatedUnion("kind", [
  storyStagedEventCardSchema,
  storyStagedTarotCardSchema,
]);
export type StoryStagedCard = z.infer<typeof storyStagedCardSchema>;

/** Immutable card snapshot bound to a sent user message (Wave 5, DK-20a). */
export const messageStoryCardSnapshotSchema = storyStagedCardSchema;
export type MessageStoryCardSnapshot = z.infer<typeof messageStoryCardSnapshotSchema>;

/**
 * Optional commit intent on `sendMessageSchema` (Wave 5, DK-20a). Omitted
 * leaves the send path byte-for-byte unchanged; when present, `stagedRevision`
 * must match the branch deck's current `stagedRevision` inside the atomic
 * `addMessageWithBind` transaction (preventing stale/raced commits).
 */
export const storyCardCommitSchema = z
  .object({
    stagedRevision: z.number().int().nonnegative(),
  })
  .strict();
export type StoryCardCommitRequest = z.infer<typeof storyCardCommitSchema>;

/** The full per-branch deck carried by the deck routes (DK-3 + DK-20a). */
export const storyDeckSchema = z
  .object({
    cards: z.array(storyCardSchema),
    activeMode: storyDeckModeSchema.optional(),
    tarot: storyTarotDeckSchema.optional(),
    staged: z.array(storyStagedCardSchema).optional(),
    stagedRevision: z.number().int().nonnegative().optional(),
  })
  .strict();
export type StoryDeck = z.infer<typeof storyDeckSchema>;

/**
 * The play route's request body (DK-4a): the `replaceForeignGoals` override
 * flag only. STRICT — an unknown key is a wire 400, and a non-boolean flag is
 * a wire 400 (no loose envelope: the deck routes have no model-tool-shared
 * normalize path, mirroring the PUT's strictness). The flag's absence (the
 * caller sends `{}`) means the caller accepts the foreign-goals refusal.
 */
export const storyDeckPlaySchema = z
  .object({
    replaceForeignGoals: z.boolean().optional(),
  })
  .strict();
export type StoryDeckPlayRequest = z.infer<typeof storyDeckPlaySchema>;
