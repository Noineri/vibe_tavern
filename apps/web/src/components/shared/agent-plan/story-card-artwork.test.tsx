/**
 * `story-card-artwork` (DIRECTOR_DECK_CALENDAR_PLAN DK-16) — verifies clean
 * `#2` silhouettes, 5 distinct `#3` thin-line SVG engravings keyed exhaustively
 * to `STORY_CARD_SUIT_META`, Roman indices `I`–`V`, and absence of Tarot leaks.
 */
import { describe, expect, it } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv();
const { render } = await import("@testing-library/react");
const { STORY_CARD_SUIT_META } = await import("./StoryCard.js");
const {
  STORY_CARD_SUIT_ARTWORK,
  StoryCardArtwork,
  StoryCardSuitEngraving,
  StoryCardSuitSilhouette,
} = await import("./story-card-artwork.js");

const SUITS = ["threat", "encounter", "discovery", "mystery", "change"] as const;

describe("story-card-artwork (DK-16)", () => {
  it("keys artwork exhaustively to STORY_CARD_SUIT_META with I–V Roman indices and no Tarot naming", () => {
    expect(Object.keys(STORY_CARD_SUIT_ARTWORK).sort()).toEqual(
      Object.keys(STORY_CARD_SUIT_META).sort(),
    );
    expect(SUITS.map((suit) => STORY_CARD_SUIT_ARTWORK[suit].roman)).toEqual([
      "I",
      "II",
      "III",
      "IV",
      "V",
    ]);
    for (const suit of SUITS) {
      const view = render(<StoryCardSuitEngraving suit={suit} />);
      const html = view.container.innerHTML.toLowerCase();
      expect(html).not.toContain("tarot");
      expect(html).not.toContain("arcana");
      view.unmount();
    }
  });

  it("renders distinct thin-line SVG engravings (viewBox 0 0 160 120) for all five suits", () => {
    const snapshots = new Set<string>();
    for (const suit of SUITS) {
      const view = render(<StoryCardArtwork suit={suit} style="engraved" className="w-20 h-16" />);
      const svg = view.getByTestId("story-card-suit-engraving");
      expect(svg.getAttribute("data-suit")).toBe(suit);
      expect(svg.getAttribute("viewBox")).toBe("0 0 160 120");
      expect(svg.getAttribute("aria-hidden")).toBe("true");
      expect(svg.getAttribute("fill")).toBe("none");
      expect(svg.getAttribute("stroke")).toBe("currentColor");
      snapshots.add(svg.innerHTML);
      view.unmount();
    }
    expect(snapshots.size).toBe(5);
  });

  it("renders crisp center and solid pip suit silhouettes for #2 playing cards", () => {
    const centerSnapshots = new Set<string>();
    for (const suit of SUITS) {
      const center = render(<StoryCardArtwork suit={suit} style="playing" />);
      const centerSvg = center.getByTestId("story-card-suit-silhouette");
      expect(centerSvg.getAttribute("data-suit")).toBe(suit);
      expect(centerSvg.getAttribute("data-variant")).toBe("center");
      expect(centerSvg.getAttribute("fill")).toBe("currentColor");
      expect(centerSvg.getAttribute("stroke")).toBe("currentColor");
      centerSnapshots.add(centerSvg.innerHTML);
      center.unmount();

      const pip = render(<StoryCardSuitSilhouette suit={suit} variant="pip" />);
      const pipSvg = pip.getByTestId("story-card-suit-silhouette");
      expect(pipSvg.getAttribute("data-variant")).toBe("pip");
      expect(pipSvg.getAttribute("fill-opacity")).toBe("1");
      expect(pipSvg.getAttribute("stroke")).toBe("none");
      pip.unmount();
    }
    expect(centerSnapshots.size).toBe(5);
  });
});
