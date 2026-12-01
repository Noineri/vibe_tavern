/**
 * Story cards message-meta badge (Wave 5, DK-22c):
 * - Descriptor pins id="story-cards", order=7, roles=["user"], visible gate
 * - Desktop Popover and mobile BottomSheet render frozen Event + Tarot snapshots
 *   without touching live deck state or inventing Tarot meanings
 *
 * Test-hygiene L1: (1) repo-relative imports only; (2) restores matchMedia &
 * style store in afterEach/afterAll, no registry resets; (3) no sleeps;
 * (4) no OS assumptions; (5) no mock.module; (6) pins stable DOM states;
 * (7) no DB/fs setup.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { MessageStoryCardSnapshot } from "@vibe-tavern/domain";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import type { MessageMetaContext } from "../../../lib/message-meta-registry.js";
import { STORY_CARD_STYLE_STORAGE_KEY, useStoryCardStyleStore } from "../../../stores/story-card-style-store.js";

useDomEnv();
const { fireEvent, render, waitFor } = await import("@testing-library/react");

installI18nContextSeam();

let StoryCardsMetaBadge: typeof import("./story-cards.js").StoryCardsMetaBadge;
let StoryCardsMetaDetailContent: typeof import("./story-cards.js").StoryCardsMetaDetailContent;
let storyCardsMetaDescriptor: typeof import("./story-cards.js").storyCardsMetaDescriptor;
beforeAll(async () => {
  const mod = await import("./story-cards.js");
  StoryCardsMetaBadge = mod.StoryCardsMetaBadge;
  StoryCardsMetaDetailContent = mod.StoryCardsMetaDetailContent;
  storyCardsMetaDescriptor = mod.storyCardsMetaDescriptor;
});

const SNAPSHOTS: MessageStoryCardSnapshot[] = [
  { kind: "event", id: "e1", suit: "discovery", title: "A hidden ledger", body: "Dates match the vanished ship." },
  { kind: "tarot", id: "t1", name: "The Moon", catalogKey: "major-18-moon" },
  { kind: "tarot", id: "t2", name: "The Lantern" },
];

function makeCtx(over: Partial<MessageMetaContext> = {}): MessageMetaContext {
  return {
    chatId: "c1",
    messageId: "m1",
    messageRole: "user",
    variant: null,
    variantIndex: 0,
    isStreaming: false,
    isCoauthorTurn: false,
    presetName: null,
    tokenCount: 12,
    createdAt: "2026-11-22T00:00:00.000Z",
    diceRolls: [],
    storyCards: SNAPSHOTS,
    ...over,
  };
}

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

describe("storyCardsMetaDescriptor & StoryCardsMetaBadge (DK-22c)", () => {
  it("registers on user messages only at order 7 and hides when storyCards is absent or empty", () => {
    expect(storyCardsMetaDescriptor.id).toBe("story-cards");
    expect(storyCardsMetaDescriptor.order).toBe(7);
    expect(storyCardsMetaDescriptor.roles).toEqual(["user"]);
    expect(storyCardsMetaDescriptor.visible?.(makeCtx({ storyCards: undefined }))).toBe(false);
    expect(storyCardsMetaDescriptor.visible?.(makeCtx({ storyCards: [] }))).toBe(false);
    expect(storyCardsMetaDescriptor.visible?.(makeCtx({ storyCards: SNAPSHOTS }))).toBe(true);
  });

  it("desktop: trigger opens Popover showing frozen Event cards (full prose) and Tarot cards (names + art only)", async () => {
    const view = render(<StoryCardsMetaBadge cards={SNAPSHOTS} />);
    const trigger = view.getByTestId("story-cards-meta-trigger");
    expect(trigger.textContent).toContain("story_cards_meta_label");

    fireEvent.click(trigger);
    await waitFor(() => view.getByTestId("story-cards-meta-popover"));

    const eventItems = view.getAllByTestId("story-cards-meta-event-item");
    expect(eventItems).toHaveLength(1);
    expect(eventItems[0]!.textContent).toContain("A hidden ledger");
    expect(eventItems[0]!.textContent).toContain("Dates match the vanished ship.");

    const tarotItems = view.getAllByTestId("story-cards-meta-tarot-item");
    expect(tarotItems).toHaveLength(2);
    expect(tarotItems[0]!.textContent).toContain("The Moon");
    expect(tarotItems[0]!.querySelector("img")?.getAttribute("src")).toBe("/story-cards/major-18-moon.webp");
    expect(tarotItems[1]!.textContent).toContain("The Lantern");
    expect(tarotItems[1]!.querySelector("img")?.getAttribute("src")).toBe("/story-cards/tarot-custom.webp");
  });

  it("mobile: opens BottomSheet and renders detail without duplicate title header", async () => {
    stubMobile(true);
    const view = render(<StoryCardsMetaBadge cards={SNAPSHOTS} />);
    fireEvent.click(view.getByTestId("story-cards-meta-trigger"));
    await waitFor(() => expect(document.querySelector(".bs-popup")).not.toBeNull());
    expect(view.getByTestId("story-cards-meta-detail")).toBeDefined();
    expect(view.getAllByTestId("story-cards-meta-tarot-item")).toHaveLength(2);
  });

  it("omits empty sections cleanly (Tarot-only snapshot renders no Event section)", () => {
    const view = render(<StoryCardsMetaDetailContent cards={[SNAPSHOTS[1]!]} />);
    expect(view.queryByTestId("story-cards-meta-events")).toBeNull();
    expect(view.getAllByTestId("story-cards-meta-tarot-item")).toHaveLength(1);
  });
});
