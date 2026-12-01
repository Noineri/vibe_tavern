import { describe, expect, it } from "bun:test";
import type { MessageStoryCardSnapshot } from "@vibe-tavern/domain";
import { formatStoryCardsPromptBlock } from "../src/story-cards-format.js";

describe("formatStoryCardsPromptBlock (Wave 5 DK-21a)", () => {
  it("returns empty string for empty list", () => {
    expect(formatStoryCardsPromptBlock([])).toBe("");
  });

  it("formats event cards with title and body (and omits colon when body is blank)", () => {
    const cards: MessageStoryCardSnapshot[] = [
      { kind: "event", id: "e1", suit: "threat", title: "The door won't hold", body: "Something pushes from outside." },
      { kind: "event", id: "e2", suit: "change", title: "Blackout", body: "   " },
    ];
    const block = formatStoryCardsPromptBlock(cards);

    expect(block).toContain("[Story Event Cards");
    expect(block).toContain("- The door won't hold: Something pushes from outside.");
    expect(block).toContain("- Blackout");
    expect(block).not.toContain("- Blackout:");
    expect(block).not.toContain("[Story Tarot");
  });

  it("formats Tarot cards as names-only creative inspiration without meanings, spreads, or divination", () => {
    const cards: MessageStoryCardSnapshot[] = [
      { kind: "tarot", id: "t1", catalogKey: "major-13-death", name: "Death" },
      { kind: "tarot", id: "t2", catalogKey: "major-16-tower", name: "The Tower" },
      { kind: "tarot", id: "t3", name: "Velvet Curtain" },
    ];
    const block = formatStoryCardsPromptBlock(cards);

    expect(block).toContain("[Story Tarot");
    expect(block).toContain("Death, The Tower, Velvet Curtain");
    expect(block).not.toContain("[Story Event Cards");
    expect(block).not.toContain("major-13-death");
    expect(block.toLowerCase()).not.toContain("reversed");
    expect(block.toLowerCase()).not.toContain("spread");
    expect(block.toLowerCase()).not.toContain("divination");
  });

  it("formats stacked event and Tarot cards together in deterministic order", () => {
    const cards: MessageStoryCardSnapshot[] = [
      { kind: "tarot", id: "t1", catalogKey: "major-08-strength", name: "Strength" },
      { kind: "event", id: "e1", suit: "mystery", title: "Sealed envelope", body: "Slipped under the door." },
    ];
    const block = formatStoryCardsPromptBlock(cards);

    const eventIdx = block.indexOf("[Story Event Cards");
    const tarotIdx = block.indexOf("[Story Tarot");
    expect(eventIdx).toBeGreaterThanOrEqual(0);
    expect(tarotIdx).toBeGreaterThan(eventIdx);
    expect(block).toContain("- Sealed envelope: Slipped under the door.");
    expect(block).toContain("Strength");
  });

  it("applies custom event & Tarot instructions while preserving fixed headers and card data lines", () => {
    const cards: MessageStoryCardSnapshot[] = [
      { kind: "event", id: "e1", suit: "threat", title: "Alarm bells", body: "Ringing across the docks." },
      { kind: "tarot", id: "t1", catalogKey: "major-16-tower", name: "The Tower" },
      { kind: "tarot", id: "t2", catalogKey: "major-06-lovers", name: "The Lovers" },
    ];
    const block = formatStoryCardsPromptBlock(cards, {
      eventInstruction: "Trigger this twist abruptly at the end of the turn.",
      tarotInstruction: "Lean heavily into dramatic tension inspired by these cards.",
    });

    expect(block).toContain("[Story Event Cards]\n- Alarm bells: Ringing across the docks.\nTrigger this twist abruptly at the end of the turn.");
    expect(block).toContain("[Story Tarot]\nDrawn cards: The Tower, The Lovers.\nLean heavily into dramatic tension inspired by these cards.");
  });

  it("falls back to default instructions when custom overrides are blank", () => {
    const cards: MessageStoryCardSnapshot[] = [
      { kind: "event", id: "e1", suit: "change", title: "Power cut", body: "Lights flicker out." },
      { kind: "tarot", id: "t1", catalogKey: "major-14-temperance", name: "Temperance" },
    ];
    const block = formatStoryCardsPromptBlock(cards, {
      eventInstruction: "   ",
      tarotInstruction: "\n",
    });

    expect(block).toContain("Weave these event cards naturally into this reply");
    expect(block).toContain("Use these names purely as subtle thematic, symbolic, or tonal inspiration");
  });

  it("emits canonical English names for catalog Tarot cards regardless of localized display name, while keeping custom card names", () => {
    const cards: MessageStoryCardSnapshot[] = [
      { kind: "tarot", id: "t1", catalogKey: "major-00-fool", name: "Le Mat" },
      { kind: "tarot", id: "t2", catalogKey: "minor-cups-01-ace", name: "As de Coupes" },
      { kind: "tarot", id: "t3", catalogKey: "suit-cups", name: "Broken Chalice" },
      { kind: "tarot", id: "t4", name: "Velvet Curtain" },
    ];
    const block = formatStoryCardsPromptBlock(cards);

    expect(block).toContain("Drawn cards: The Fool, Ace of Cups, Broken Chalice, Velvet Curtain.");
    expect(block).not.toContain("Le Mat");
    expect(block).not.toContain("As de Coupes");
  });
});
