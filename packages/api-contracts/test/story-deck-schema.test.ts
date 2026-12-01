import { describe, expect, test } from "bun:test";
import {
  messageStoryCardSnapshotSchema,
  sendMessageSchema,
  storyCardCommitSchema,
  storyDeckPlaySchema,
  storyDeckSchema,
  type StoryDeck,
} from "../src/index.js";

describe("storyDeckSchema (DK-3 + Wave 5 DK-20a)", () => {
  test("accepts a legacy event-only deck without Wave 5 fields", () => {
    const parsed = storyDeckSchema.safeParse({
      cards: [{ id: "c1", suit: "threat", title: "Alarm", body: "Bells ring." }],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual({
        cards: [{ id: "c1", suit: "threat", title: "Alarm", body: "Bells ring." }],
      });
    }
  });

  test("accepts a full two-mode deck with tarot, stacked staged cards, and stagedRevision", () => {
    const input: StoryDeck = {
      cards: [{ id: "c1", suit: "discovery", title: "Map", body: "A hidden corridor." }],
      activeMode: "tarot",
      tarot: {
        initialized: true,
        preset: "major22",
        drawCount: 3,
        cards: [
          { id: "tarot_major-13-death", catalogKey: "major-13-death", name: "Death" },
          { id: "custom_1", name: "Velvet Curtain" },
        ],
      },
      staged: [
        { kind: "event", id: "c1", suit: "discovery", title: "Map", body: "A hidden corridor." },
        { kind: "tarot", id: "tarot_major-13-death", catalogKey: "major-13-death", name: "Death" },
      ],
      stagedRevision: 2,
    };

    const parsed = storyDeckSchema.safeParse(input);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual(input);
    }
  });

  test("rejects unknown top-level and nested keys, invalid mode/preset, and non-positive drawCount", () => {
    expect(storyDeckSchema.safeParse({ cards: [], extra: 1 }).success).toBe(false);
    expect(storyDeckSchema.safeParse({ cards: [], activeMode: "oracle" }).success).toBe(false);
    expect(
      storyDeckSchema.safeParse({
        cards: [],
        tarot: { initialized: true, preset: "major22", drawCount: 0, cards: [] },
      }).success,
    ).toBe(false);
    expect(
      storyDeckSchema.safeParse({
        cards: [],
        tarot: { initialized: true, preset: "custom99", drawCount: 3, cards: [] },
      }).success,
    ).toBe(false);
    expect(
      storyDeckSchema.safeParse({
        cards: [],
        tarot: { initialized: true, preset: "major22", drawCount: 3, cards: [{ id: "t1", name: "X", extra: 1 }] },
      }).success,
    ).toBe(false);
    expect(storyDeckSchema.safeParse({ cards: [], stagedRevision: -1 }).success).toBe(false);
    expect(storyDeckSchema.safeParse({ cards: [], stagedRevision: 1.5 }).success).toBe(false);
  });
});

describe("messageStoryCardSnapshotSchema & storyCardCommitSchema", () => {
  test("validates event and tarot snapshots strictly", () => {
    expect(
      messageStoryCardSnapshotSchema.safeParse({
        kind: "event",
        id: "e1",
        suit: "change",
        title: "Sudden storm",
        body: "Rain floods the alley.",
      }).success,
    ).toBe(true);

    expect(
      messageStoryCardSnapshotSchema.safeParse({
        kind: "tarot",
        id: "t1",
        name: "The Tower",
      }).success,
    ).toBe(true);

    expect(
      messageStoryCardSnapshotSchema.safeParse({
        kind: "tarot",
        id: "t1",
        name: "The Tower",
        meaning: "Forbidden extra field",
      }).success,
    ).toBe(false);

    expect(
      messageStoryCardSnapshotSchema.safeParse({
        kind: "event",
        id: "",
        suit: "change",
        title: "Empty id",
        body: "",
      }).success,
    ).toBe(false);
  });

  test("validates storyCardCommitSchema and sendMessageSchema integration", () => {
    expect(storyCardCommitSchema.safeParse({ stagedRevision: 0 }).success).toBe(true);
    expect(storyCardCommitSchema.safeParse({ stagedRevision: 7 }).success).toBe(true);
    expect(storyCardCommitSchema.safeParse({ stagedRevision: -1 }).success).toBe(false);
    expect(storyCardCommitSchema.safeParse({ stagedRevision: 1, extra: true }).success).toBe(false);

    expect(sendMessageSchema.safeParse({ content: "Hello" }).success).toBe(true);
    expect(
      sendMessageSchema.safeParse({ content: "Hello", storyCardCommit: { stagedRevision: 3 } }).success,
    ).toBe(true);
    expect(
      sendMessageSchema.safeParse({ content: "Hello", storyCardCommit: { stagedRevision: -2 } }).success,
    ).toBe(false);
    expect(
      sendMessageSchema.safeParse({ content: "Hello", storyCardCommit: { stagedRevision: 1, bogus: 1 } }).success,
    ).toBe(false);
  });

  test("keeps storyDeckPlaySchema strict", () => {
    expect(storyDeckPlaySchema.safeParse({}).success).toBe(true);
    expect(storyDeckPlaySchema.safeParse({ replaceForeignGoals: true }).success).toBe(true);
    expect(storyDeckPlaySchema.safeParse({ extra: true }).success).toBe(false);
  });
});
