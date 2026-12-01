/**
 * Canonical 78-card Tarot catalog for Story Deck Tarot mode (Wave 5, DK-20a).
 *
 * Strictly Cyrillic-free: built-in entries carry stable catalog keys, arcana
 * metadata, art asset keys matching the bundled monochrome Gothic-arch
 * engravings, and canonical English names. Localized display names live in the
 * web locale files (`en.json` / `ru.json`) keyed by `entry.key`.
 */

export const STORY_TAROT_PRESET = {
  major22: "major22",
  full78: "full78",
} as const;

export type StoryTarotPreset = (typeof STORY_TAROT_PRESET)[keyof typeof STORY_TAROT_PRESET];

export const STORY_TAROT_ARCANA = {
  major: "major",
  minor: "minor",
} as const;

export type StoryTarotArcana = (typeof STORY_TAROT_ARCANA)[keyof typeof STORY_TAROT_ARCANA];

export const STORY_TAROT_MINOR_SUIT = {
  cups: "cups",
  swords: "swords",
  wands: "wands",
  pentacles: "pentacles",
} as const;

export type StoryTarotMinorSuit = (typeof STORY_TAROT_MINOR_SUIT)[keyof typeof STORY_TAROT_MINOR_SUIT];

export const STORY_TAROT_MINOR_RANK = {
  ace: "ace",
  two: "two",
  three: "three",
  four: "four",
  five: "five",
  six: "six",
  seven: "seven",
  eight: "eight",
  nine: "nine",
  ten: "ten",
  page: "page",
  knight: "knight",
  queen: "queen",
  king: "king",
} as const;

export type StoryTarotMinorRank = (typeof STORY_TAROT_MINOR_RANK)[keyof typeof STORY_TAROT_MINOR_RANK];

export const STORY_TAROT_CUSTOM_ART_KEY = "tarot-custom" as const;

export type StoryTarotMajorArtKey =
  | "major-00-fool"
  | "major-01-magician"
  | "major-02-high-priestess"
  | "major-03-empress"
  | "major-04-emperor"
  | "major-05-hierophant"
  | "major-06-lovers"
  | "major-07-chariot"
  | "major-08-strength"
  | "major-09-hermit"
  | "major-10-wheel"
  | "major-11-justice"
  | "major-12-hanged-man"
  | "major-13-death"
  | "major-14-temperance"
  | "major-15-devil"
  | "major-16-tower"
  | "major-17-star"
  | "major-18-moon"
  | "major-19-sun"
  | "major-20-judgement"
  | "major-21-world";

export type StoryTarotMinorArtKey =
  | "suit-cups"
  | "suit-swords"
  | "suit-wands"
  | "suit-pentacles";

export type StoryTarotArtKey =
  | StoryTarotMajorArtKey
  | StoryTarotMinorArtKey
  | typeof STORY_TAROT_CUSTOM_ART_KEY;

export interface StoryTarotCatalogEntry {
  readonly key: string;
  readonly arcana: StoryTarotArcana;
  readonly suit?: StoryTarotMinorSuit;
  readonly rank?: StoryTarotMinorRank;
  readonly roman: string;
  readonly artKey: StoryTarotArtKey;
  readonly defaultName: string;
}

export const STORY_TAROT_MAJOR_22: readonly StoryTarotCatalogEntry[] = [
  { key: "major-00-fool", arcana: "major", roman: "0", artKey: "major-00-fool", defaultName: "The Fool" },
  { key: "major-01-magician", arcana: "major", roman: "I", artKey: "major-01-magician", defaultName: "The Magician" },
  { key: "major-02-high-priestess", arcana: "major", roman: "II", artKey: "major-02-high-priestess", defaultName: "The High Priestess" },
  { key: "major-03-empress", arcana: "major", roman: "III", artKey: "major-03-empress", defaultName: "The Empress" },
  { key: "major-04-emperor", arcana: "major", roman: "IV", artKey: "major-04-emperor", defaultName: "The Emperor" },
  { key: "major-05-hierophant", arcana: "major", roman: "V", artKey: "major-05-hierophant", defaultName: "The Hierophant" },
  { key: "major-06-lovers", arcana: "major", roman: "VI", artKey: "major-06-lovers", defaultName: "The Lovers" },
  { key: "major-07-chariot", arcana: "major", roman: "VII", artKey: "major-07-chariot", defaultName: "The Chariot" },
  { key: "major-08-strength", arcana: "major", roman: "VIII", artKey: "major-08-strength", defaultName: "Strength" },
  { key: "major-09-hermit", arcana: "major", roman: "IX", artKey: "major-09-hermit", defaultName: "The Hermit" },
  { key: "major-10-wheel", arcana: "major", roman: "X", artKey: "major-10-wheel", defaultName: "Wheel of Fortune" },
  { key: "major-11-justice", arcana: "major", roman: "XI", artKey: "major-11-justice", defaultName: "Justice" },
  { key: "major-12-hanged-man", arcana: "major", roman: "XII", artKey: "major-12-hanged-man", defaultName: "The Hanged Man" },
  { key: "major-13-death", arcana: "major", roman: "XIII", artKey: "major-13-death", defaultName: "Death" },
  { key: "major-14-temperance", arcana: "major", roman: "XIV", artKey: "major-14-temperance", defaultName: "Temperance" },
  { key: "major-15-devil", arcana: "major", roman: "XV", artKey: "major-15-devil", defaultName: "The Devil" },
  { key: "major-16-tower", arcana: "major", roman: "XVI", artKey: "major-16-tower", defaultName: "The Tower" },
  { key: "major-17-star", arcana: "major", roman: "XVII", artKey: "major-17-star", defaultName: "The Star" },
  { key: "major-18-moon", arcana: "major", roman: "XVIII", artKey: "major-18-moon", defaultName: "The Moon" },
  { key: "major-19-sun", arcana: "major", roman: "XIX", artKey: "major-19-sun", defaultName: "The Sun" },
  { key: "major-20-judgement", arcana: "major", roman: "XX", artKey: "major-20-judgement", defaultName: "Judgement" },
  { key: "major-21-world", arcana: "major", roman: "XXI", artKey: "major-21-world", defaultName: "The World" },
] as const;

const MINOR_SUIT_SPECS: ReadonlyArray<{
  readonly suit: StoryTarotMinorSuit;
  readonly label: string;
  readonly artKey: StoryTarotMinorArtKey;
}> = [
  { suit: "cups", label: "Cups", artKey: "suit-cups" },
  { suit: "swords", label: "Swords", artKey: "suit-swords" },
  { suit: "wands", label: "Wands", artKey: "suit-wands" },
  { suit: "pentacles", label: "Pentacles", artKey: "suit-pentacles" },
];

const MINOR_RANK_SPECS: ReadonlyArray<{
  readonly rank: StoryTarotMinorRank;
  readonly slug: string;
  readonly roman: string;
  readonly label: string;
}> = [
  { rank: "ace", slug: "01-ace", roman: "A", label: "Ace" },
  { rank: "two", slug: "02-two", roman: "II", label: "Two" },
  { rank: "three", slug: "03-three", roman: "III", label: "Three" },
  { rank: "four", slug: "04-four", roman: "IV", label: "Four" },
  { rank: "five", slug: "05-five", roman: "V", label: "Five" },
  { rank: "six", slug: "06-six", roman: "VI", label: "Six" },
  { rank: "seven", slug: "07-seven", roman: "VII", label: "Seven" },
  { rank: "eight", slug: "08-eight", roman: "VIII", label: "Eight" },
  { rank: "nine", slug: "09-nine", roman: "IX", label: "Nine" },
  { rank: "ten", slug: "10-ten", roman: "X", label: "Ten" },
  { rank: "page", slug: "11-page", roman: "P", label: "Page" },
  { rank: "knight", slug: "12-knight", roman: "Kn", label: "Knight" },
  { rank: "queen", slug: "13-queen", roman: "Q", label: "Queen" },
  { rank: "king", slug: "14-king", roman: "K", label: "King" },
];

export const STORY_TAROT_MINOR_56: readonly StoryTarotCatalogEntry[] = MINOR_SUIT_SPECS.flatMap(
  (suitSpec) =>
    MINOR_RANK_SPECS.map((rankSpec) => ({
      key: `minor-${suitSpec.suit}-${rankSpec.slug}`,
      arcana: STORY_TAROT_ARCANA.minor,
      suit: suitSpec.suit,
      rank: rankSpec.rank,
      roman: rankSpec.roman,
      artKey: suitSpec.artKey,
      defaultName: `${rankSpec.label} of ${suitSpec.label}`,
    })),
);

export const STORY_TAROT_CATALOG_78: readonly StoryTarotCatalogEntry[] = [
  ...STORY_TAROT_MAJOR_22,
  ...STORY_TAROT_MINOR_56,
];

const CATALOG_BY_KEY = new Map<string, StoryTarotCatalogEntry>(
  STORY_TAROT_CATALOG_78.map((entry) => [entry.key, entry]),
);

export function isStoryTarotPreset(value: unknown): value is StoryTarotPreset {
  return Object.values(STORY_TAROT_PRESET).some((preset) => preset === value);
}

export function findStoryTarotCatalogEntry(
  catalogKey: string | undefined,
): StoryTarotCatalogEntry | undefined {
  if (!catalogKey) return undefined;
  return CATALOG_BY_KEY.get(catalogKey);
}

export function resolveStoryTarotArtKey(catalogKey: string | undefined): StoryTarotArtKey {
  return findStoryTarotCatalogEntry(catalogKey)?.artKey ?? STORY_TAROT_CUSTOM_ART_KEY;
}

export function getStoryTarotCatalogForPreset(
  preset: StoryTarotPreset,
): readonly StoryTarotCatalogEntry[] {
  return preset === STORY_TAROT_PRESET.full78 ? STORY_TAROT_CATALOG_78 : STORY_TAROT_MAJOR_22;
}

export interface StoryTarotSeedCard {
  id: string;
  catalogKey: string;
  name: string;
}

/**
 * Builds the canonical Tarot card list for a preset (`major22` or `full78`).
 * Callers may supply a `resolveName` translator (for localized UI seeding);
 * omitting it uses the canonical English name.
 */
export function buildStoryTarotPresetCards(
  preset: StoryTarotPreset,
  resolveName?: (entry: StoryTarotCatalogEntry) => string,
): StoryTarotSeedCard[] {
  return getStoryTarotCatalogForPreset(preset).map((entry) => ({
    id: `tarot_${entry.key}`,
    catalogKey: entry.key,
    name: resolveName ? resolveName(entry) : entry.defaultName,
  }));
}
