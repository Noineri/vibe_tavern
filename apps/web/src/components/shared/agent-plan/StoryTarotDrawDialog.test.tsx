/**
 * StoryTarotDrawDialog (Wave 5, DK-22b) — multi-card Tarot draw review overlay:
 * - Desktop (`Modal` + `modalPanelCls`) & mobile (`BottomSheet`) shells
 * - Per-card selection toggle, Apply count + zero-selection disable
 * - Flip backs / reveal all & single-card reveal from face-down
 * - Redraw callback refreshes spread and resets selection
 * - Return to deck closes with zero writes
 *
 * Test-hygiene L1: (1) repo-relative imports only; (2) restores matchMedia &
 * style store in afterEach/afterAll, uses identity-echo i18n seam; (3) no
 * sleeps; (4) no OS assumptions; (5) no mock.module; (6) pins stable DOM
 * states; (7) no DB/fs setup.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import type { StoryTarotCard } from "@vibe-tavern/api-contracts";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import { STORY_CARD_STYLE_STORAGE_KEY, useStoryCardStyleStore } from "../../../stores/story-card-style-store.js";

useDomEnv();
const { fireEvent, render, waitFor } = await import("@testing-library/react");

installI18nContextSeam();

let StoryTarotDrawDialog: typeof import("./StoryTarotDrawDialog.js").StoryTarotDrawDialog;
beforeAll(async () => {
  StoryTarotDrawDialog = (await import("./StoryTarotDrawDialog.js")).StoryTarotDrawDialog;
});

const SAMPLE_A: StoryTarotCard[] = [
  { id: "t1", name: "The Fool", catalogKey: "major-00-fool" },
  { id: "t2", name: "The Tower", catalogKey: "major-16-tower" },
  { id: "t3", name: "The Moon", catalogKey: "major-18-moon" },
];

const SAMPLE_B: StoryTarotCard[] = [
  { id: "t4", name: "Strength", catalogKey: "major-08-strength" },
  { id: "t5", name: "The Star", catalogKey: "major-17-star" },
  { id: "t6", name: "The World", catalogKey: "major-21-world" },
];

const MOBILE_QUERY = "(max-width: 768px)";
let realMatchMedia: typeof window.matchMedia | undefined;
let hadMatchMedia = false;

function stubMobile(mobile: boolean): void {
  window.matchMedia = (query: string): MediaQueryList => ({
    matches: mobile && query === MOBILE_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
}

beforeEach(() => {
  window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  useStoryCardStyleStore.setState({ style: "playing" });
  hadMatchMedia = typeof window.matchMedia === "function";
  realMatchMedia = window.matchMedia;
  stubMobile(false);
});

afterEach(() => {
  window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  useStoryCardStyleStore.setState({ style: "playing" });
  if (hadMatchMedia && realMatchMedia !== undefined) window.matchMedia = realMatchMedia;
  else Reflect.deleteProperty(window, "matchMedia");
});

afterAll(() => {
  window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  useStoryCardStyleStore.setState({ style: "playing" });
  if (hadMatchMedia && realMatchMedia !== undefined) window.matchMedia = realMatchMedia;
  else Reflect.deleteProperty(window, "matchMedia");
});

describe("StoryTarotDrawDialog (DK-22b)", () => {
  it("desktop: renders modalPanelCls shell, toggles selection, flips backs/faces, redraws, and applies selected subset", async () => {
    const onRedraw = mock(() => SAMPLE_B);
    const onApply = mock();
    const onClose = mock();

    const view = render(
      <StoryTarotDrawDialog
        open={true}
        cards={SAMPLE_A}
        onRedraw={onRedraw}
        onApply={onApply}
        onClose={onClose}
      />,
    );

    await waitFor(() => view.getByTestId("story-tarot-draw-dialog"));
    expect(document.querySelector(".glass-blur-under")).not.toBeNull();

    const cards = view.getAllByTestId("story-tarot-draw-card");
    expect(cards).toHaveLength(3);
    expect(cards.every((c) => c.getAttribute("data-selected") === "true")).toBe(true);
    expect(cards.every((c) => c.getAttribute("data-revealed") === "true")).toBe(true);

    // Deselect middle card (The Tower).
    fireEvent.click(cards[1]!);
    expect(cards[1]!.getAttribute("data-selected")).toBe("false");

    // Flip all to backs, verify bespoke card backs appear, then click first card to reveal just that one.
    fireEvent.click(view.getByTestId("story-tarot-draw-toggle-backs"));
    expect(view.getAllByTestId("story-card-back")).toHaveLength(3);
    expect(view.getByTestId("story-tarot-draw-toggle-backs").textContent).toBe("story_tarot_draw_hide_backs");

    fireEvent.click(view.getAllByTestId("story-tarot-draw-card")[0]!);
    expect(view.getAllByTestId("story-card-back")).toHaveLength(2);
    expect(view.getAllByTestId("story-tarot-card")).toHaveLength(1);

    // Reveal all again.
    fireEvent.click(view.getByTestId("story-tarot-draw-toggle-backs"));
    expect(view.getAllByTestId("story-tarot-card")).toHaveLength(3);

    // Apply sends only the 2 selected cards (t1, t3).
    fireEvent.click(view.getByTestId("story-tarot-draw-apply"));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply.mock.calls[0]![0]).toEqual([SAMPLE_A[0], SAMPLE_A[2]]);

    // Redraw replaces cards and selects all newly drawn cards.
    fireEvent.click(view.getByTestId("story-tarot-draw-redraw"));
    expect(onRedraw).toHaveBeenCalledTimes(1);
    const redrawn = view.getAllByTestId("story-tarot-draw-card");
    expect(redrawn.map((c) => c.getAttribute("data-card-id"))).toEqual(["t4", "t5", "t6"]);
    expect(redrawn.every((c) => c.getAttribute("data-selected") === "true")).toBe(true);

    // Deselecting all disables Apply.
    for (const btn of redrawn) fireEvent.click(btn);
    expect(view.getByTestId("story-tarot-draw-apply").getAttribute("disabled")).toBe("");

    // Return to deck closes without calling onApply again.
    fireEvent.click(view.getByTestId("story-tarot-draw-return"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledTimes(1);
  });

  it("mobile: renders inside BottomSheet shell with 2-column grid and supports return/apply", async () => {
    stubMobile(true);
    const onApply = mock();
    const onClose = mock();

    const view = render(
      <StoryTarotDrawDialog
        open={true}
        cards={SAMPLE_A}
        onRedraw={() => SAMPLE_A}
        onApply={onApply}
        onClose={onClose}
      />,
    );

    await waitFor(() => view.getByTestId("story-tarot-draw-dialog"));
    expect(document.querySelector(".bs-popup")).not.toBeNull();
    expect(view.getByTestId("story-tarot-draw-grid").className).toContain("max-md:grid-cols-2");

    fireEvent.click(view.getByTestId("story-tarot-draw-apply"));
    expect(onApply).toHaveBeenCalledWith(SAMPLE_A);
  });
});
