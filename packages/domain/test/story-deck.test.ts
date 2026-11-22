import { describe, expect, test } from "bun:test";
import {
  DEFAULT_STORY_TAROT_DRAW_COUNT,
  EMPTY_STORY_DECK,
  EMPTY_STORY_TAROT_DECK,
  STORY_CARD_SUIT,
  STORY_DECK_MODE,
  STORY_STAGED_CARD_KIND,
  STORY_TAROT_CATALOG_78,
  STORY_TAROT_CUSTOM_ART_KEY,
  STORY_TAROT_MAJOR_22,
  STORY_TAROT_MINOR_56,
  STORY_TAROT_PRESET,
  buildStoryTarotPresetCards,
  findStoryTarotCatalogEntry,
  normalizeMessageStoryCardSnapshot,
  normalizeMessageStoryCards,
  normalizeStoryDeck,
  resolveStoryDeckMode,
  resolveStoryDeckStaged,
  resolveStoryDeckStagedRevision,
  resolveStoryTarotArtKey,
  resolveStoryTarotDeck,
} from "../src/index.js";

const CARD = {
  id: "card_1",
  suit: STORY_CARD_SUIT.threat,
  title: "The door wont hold",
  body: "Something on the other side starts pushing.",
};

describe("normalizeStoryDeck", () => {
  test("normalizes a valid deck and keeps card order", () => {
    const deck = normalizeStoryDeck({
      cards: [
        CARD,
        { id: "card_2", suit: STORY_CARD_SUIT.mystery, title: "The sealed letter", body: "Who wrote it?" },
        { id: "card_3", suit: STORY_CARD_SUIT.change, title: "The tide turns", body: "" },
      ],
    });

    expect(deck).toEqual({
      cards: [
        CARD,
        { id: "card_2", suit: "mystery", title: "The sealed letter", body: "Who wrote it?" },
        { id: "card_3", suit: "change", title: "The tide turns", body: "" },
      ],
    });
  });

  test("accepts every suit of the fixed set", () => {
    const expectedSuits = ["threat", "encounter", "discovery", "mystery", "change"] as const;
    expect(Object.values(STORY_CARD_SUIT)).toEqual([...expectedSuits]);

    const deck = normalizeStoryDeck({
      cards: expectedSuits.map((suit, i) => ({
        id: `card_${i}`,
        suit,
        title: `Card ${i}`,
        body: "",
      })),
    });

    expect(deck?.cards.map((card) => card.suit)).toEqual([...expectedSuits]);
  });

  test("drops cards without an id or with a blank id", () => {
    const deck = normalizeStoryDeck({
      cards: [
        { title: "Missing id", body: "", suit: "threat" },
        { id: "   ", title: "Blank id", body: "", suit: "threat" },
        { ...CARD, title: "Kept" },
      ],
    });

    expect(deck?.cards).toEqual([{ ...CARD, title: "Kept" }]);
  });

  test("drops cards without a title or with a blank title", () => {
    const deck = normalizeStoryDeck({
      cards: [
        { id: "card_a", body: "", suit: "threat" },
        { id: "card_b", title: "   ", body: "", suit: "threat" },
        { ...CARD, title: "Kept" },
      ],
    });

    expect(deck?.cards).toEqual([{ ...CARD, title: "Kept" }]);
  });

  test("drops cards with an unknown or missing suit", () => {
    const deck = normalizeStoryDeck({
      cards: [
        { ...CARD, suit: "plot_twist" },
        { id: "card_a", title: "No suit", body: "" },
        { ...CARD, id: "card_b", title: "Kept" },
      ],
    });

    expect(deck?.cards).toEqual([{ ...CARD, id: "card_b", title: "Kept" }]);
  });

  test("defaults a missing or non-string body to an empty one", () => {
    const deck = normalizeStoryDeck({
      cards: [
        { id: "card_a", suit: "threat", title: "A", body: undefined },
        { id: "card_b", suit: "threat", title: "B", body: 42 },
        { id: "card_c", suit: "threat", title: "C" },
      ],
    });

    expect(deck?.cards).toEqual([
      { id: "card_a", suit: "threat", title: "A", body: "" },
      { id: "card_b", suit: "threat", title: "B", body: "" },
      { id: "card_c", suit: "threat", title: "C", body: "" },
    ]);
  });

  test("trims id and title, keeps the body verbatim", () => {
    const deck = normalizeStoryDeck({
      cards: [{ id: "  card_1  ", suit: "threat", title: "  Padded  ", body: "  keep  " }],
    });

    expect(deck?.cards[0]).toEqual({ id: "card_1", suit: "threat", title: "Padded", body: "  keep  " });
  });

  test("drops non-object cards and keeps the valid ones", () => {
    const deck = normalizeStoryDeck({
      cards: ["a card", 7, null, ["nope"], CARD],
    });

    expect(deck?.cards).toEqual([CARD]);
  });

  test("a missing or non-array cards key reads as the empty deck", () => {
    expect(normalizeStoryDeck({})).toEqual({ cards: [] });
    expect(normalizeStoryDeck({ cards: "nope" })).toEqual({ cards: [] });
    expect(normalizeStoryDeck({ cards: 42 })).toEqual({ cards: [] });
  });

  test("a raw value that is not a plain object reads as null", () => {
    for (const bad of ["deck", 7, true, null, [CARD], undefined]) {
      expect(normalizeStoryDeck(bad)).toBeNull();
    }
  });

  test("preserves a 100,000-character card body", () => {
    const body = "x".repeat(100_000);
    const deck = normalizeStoryDeck({ cards: [{ ...CARD, body }] });

    expect(deck?.cards[0]?.body).toBe(body);
  });

  test("normalizes Wave 5 activeMode, tarot, staged, and stagedRevision", () => {
    const deck = normalizeStoryDeck({
      cards: [CARD],
      activeMode: STORY_DECK_MODE.tarot,
      tarot: {
        initialized: true,
        preset: STORY_TAROT_PRESET.full78,
        drawCount: 5,
        cards: [
          { id: "  t1  ", catalogKey: "  major-13-death  ", name: "  Death  ", extra: true },
          { id: "t2", name: "Custom Oracle", catalogKey: "   " },
          { id: "   ", name: "Dropped blank id" },
          { id: "t3", name: "   " },
        ],
      },
      staged: [
        { kind: STORY_STAGED_CARD_KIND.event, id: " card_1 ", suit: "threat", title: " Twist ", body: "Body" },
        { kind: STORY_STAGED_CARD_KIND.tarot, id: " t1 ", catalogKey: "major-13-death", name: " Death " },
        { kind: "event", id: "bad", suit: "unknown", title: "Drop", body: "" },
        { kind: "tarot", id: "bad2", name: "   " },
        { kind: "other", id: "x" },
      ],
      stagedRevision: 4,
    });

    expect(deck).toEqual({
      cards: [CARD],
      activeMode: "tarot",
      tarot: {
        initialized: true,
        preset: "full78",
        drawCount: 5,
        cards: [
          { id: "t1", catalogKey: "major-13-death", name: "Death" },
          { id: "t2", name: "Custom Oracle" },
        ],
      },
      staged: [
        { kind: "event", id: "card_1", suit: "threat", title: "Twist", body: "Body" },
        { kind: "tarot", id: "t1", catalogKey: "major-13-death", name: "Death" },
      ],
      stagedRevision: 4,
    });
  });

  test("falls back safely on invalid Wave 5 subfields while keeping legacy shape clean", () => {
    const legacy = normalizeStoryDeck({
      cards: [CARD],
      activeMode: "bogus",
      tarot: "nope",
      staged: "nope",
      stagedRevision: -1,
    });
    expect(legacy).toEqual({ cards: [CARD] });

    const invalidTarotFields = normalizeStoryDeck({
      cards: [],
      tarot: {
        initialized: "yes",
        preset: "unknown",
        drawCount: 0,
        cards: "not-array",
      },
    });
    expect(invalidTarotFields).toEqual({
      cards: [],
      tarot: {
        initialized: false,
        preset: STORY_TAROT_PRESET.major22,
        drawCount: DEFAULT_STORY_TAROT_DRAW_COUNT,
        cards: [],
      },
    });
  });

  test("resolver helpers supply canonical defaults for legacy decks", () => {
    expect(resolveStoryDeckMode(EMPTY_STORY_DECK)).toBe(STORY_DECK_MODE.events);
    expect(resolveStoryTarotDeck(EMPTY_STORY_DECK)).toEqual(EMPTY_STORY_TAROT_DECK);
    expect(resolveStoryDeckStaged(EMPTY_STORY_DECK)).toEqual([]);
    expect(resolveStoryDeckStagedRevision(EMPTY_STORY_DECK)).toBe(0);
  });
});

describe("normalizeMessageStoryCards", () => {
  test("normalizes mixed event and tarot snapshots and drops invalid items", () => {
    expect(normalizeMessageStoryCardSnapshot(null)).toBeNull();
    expect(normalizeMessageStoryCards("nope")).toEqual([]);
    expect(
      normalizeMessageStoryCards([
        { kind: "event", id: "e1", suit: "mystery", title: "Hidden key", body: "Under the floorboards" },
        { kind: "tarot", id: "t1", catalogKey: "major-08-strength", name: "Strength" },
        { kind: "tarot", id: "t2", name: "Velvet Curtain" },
        { kind: "event", id: "e2", suit: "threat", title: "No body" },
        { kind: "event", id: "", suit: "threat", title: "Bad", body: "" },
      ]),
    ).toEqual([
      { kind: "event", id: "e1", suit: "mystery", title: "Hidden key", body: "Under the floorboards" },
      { kind: "tarot", id: "t1", catalogKey: "major-08-strength", name: "Strength" },
      { kind: "tarot", id: "t2", name: "Velvet Curtain" },
      { kind: "event", id: "e2", suit: "threat", title: "No body", body: "" },
    ]);
  });
});

describe("story-tarot-catalog", () => {
  test("defines 22 Major Arcana + 56 Minor Arcana = 78 unique Cyrillic-free cards", () => {
    expect(STORY_TAROT_MAJOR_22).toHaveLength(22);
    expect(STORY_TAROT_MINOR_56).toHaveLength(56);
    expect(STORY_TAROT_CATALOG_78).toHaveLength(78);

    const keys = new Set(STORY_TAROT_CATALOG_78.map((entry) => entry.key));
    expect(keys.size).toBe(78);

    const cyrillic = /[\u0400-\u04FF]/;
    for (const entry of STORY_TAROT_CATALOG_78) {
      expect(cyrillic.test(entry.key)).toBe(false);
      expect(cyrillic.test(entry.defaultName)).toBe(false);
      expect(cyrillic.test(entry.roman)).toBe(false);
    }
  });

  test("resolves art keys for built-in major, minor, and custom cards", () => {
    expect(findStoryTarotCatalogEntry("major-08-strength")?.defaultName).toBe("Strength");
    expect(resolveStoryTarotArtKey("major-08-strength")).toBe("major-08-strength");
    expect(resolveStoryTarotArtKey("minor-wands-01-ace")).toBe("suit-wands");
    expect(resolveStoryTarotArtKey("minor-cups-14-king")).toBe("suit-cups");
    expect(resolveStoryTarotArtKey("minor-swords-13-queen")).toBe("suit-swords");
    expect(resolveStoryTarotArtKey("minor-pentacles-10-ten")).toBe("suit-pentacles");
    expect(resolveStoryTarotArtKey(undefined)).toBe(STORY_TAROT_CUSTOM_ART_KEY);
    expect(resolveStoryTarotArtKey("unknown-custom")).toBe(STORY_TAROT_CUSTOM_ART_KEY);
  });

  test("buildStoryTarotPresetCards builds major22 and full78 with optional name translator", () => {
    const major = buildStoryTarotPresetCards(STORY_TAROT_PRESET.major22);
    expect(major).toHaveLength(22);
    expect(major[0]).toEqual({ id: "tarot_major-00-fool", catalogKey: "major-00-fool", name: "The Fool" });
    expect(major[21]).toEqual({ id: "tarot_major-21-world", catalogKey: "major-21-world", name: "The World" });

    const full = buildStoryTarotPresetCards(STORY_TAROT_PRESET.full78, (entry) => `L:${entry.key}`);
    expect(full).toHaveLength(78);
    expect(full[22]).toEqual({
      id: "tarot_minor-cups-01-ace",
      catalogKey: "minor-cups-01-ace",
      name: "L:minor-cups-01-ace",
    });
  });
});
