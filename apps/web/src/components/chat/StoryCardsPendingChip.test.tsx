/**
 * StoryCardsPendingChip (Wave 5, DK-22c) — docked pending-cards launcher pill:
 * - Returns null (and issues 0 GETs) when storyPlanEnabled is false
 * - Returns null when staged is empty
 * - Desktop Popover & mobile BottomSheet show stacked Event + Tarot cards,
 *   remove individual cards, and clear all staged cards
 *
 * Test-hygiene L1: (1) repo-relative imports only; (2) restores globalThis.fetch,
 * matchMedia, snapshot store, and style store in afterEach/afterAll; (3) waits
 * via waitFor on resolved DOM state, no sleeps; (4) no OS assumptions;
 * (5) no mock.module, unique branch ids keep cache disjoint; (6) pins stable
 * DOM states; (7) no DB/fs setup.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import { brandId, normalizeInsightsConfig, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import type { StoryDeck } from "@vibe-tavern/api-contracts";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";
import { wireChat } from "../../../test/wire-fixtures.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { STORY_CARD_STYLE_STORAGE_KEY, useStoryCardStyleStore } from "../../stores/story-card-style-store.js";

useDomEnv();
const { fireEvent, render, waitFor } = await import("@testing-library/react");

installI18nContextSeam();

let StoryCardsPendingChip: typeof import("./StoryCardsPendingChip.js").StoryCardsPendingChip;
beforeAll(async () => {
  StoryCardsPendingChip = (await import("./StoryCardsPendingChip.js")).StoryCardsPendingChip;
});

const STAGED_DECK: StoryDeck = {
  cards: [{ id: "e1", suit: "threat", title: "Midnight knock", body: "Footsteps stop outside." }],
  activeMode: "tarot",
  tarot: {
    initialized: true,
    preset: "major22",
    drawCount: 3,
    cards: [{ id: "t1", name: "The Tower", catalogKey: "major-16-tower" }],
  },
  staged: [
    { kind: "event", id: "e1", suit: "threat", title: "Midnight knock", body: "Footsteps stop outside." },
    { kind: "tarot", id: "t1", name: "The Tower", catalogKey: "major-16-tower" },
  ],
  stagedRevision: 2,
};

const decksByBranch = new Map<string, StoryDeck>();
let fetchCount = 0;
const originalFetch = globalThis.fetch;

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

function seedChat(chatId: string, branchId: string, storyPlanEnabled: boolean): void {
  useSnapshotStore.getState().ingestSnapshot({
    activeChat: wireChat({
      id: brandId<ChatId>(chatId),
      activeBranchId: brandId<ChatBranchId>(branchId),
      insightsConfig: normalizeInsightsConfig({ storyPlanEnabled }),
    }),
  });
}

beforeEach(() => {
  decksByBranch.clear();
  fetchCount = 0;
  window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  useStoryCardStyleStore.setState({ style: "playing" });
  hadMatchMedia = typeof window.matchMedia === "function";
  realMatchMedia = window.matchMedia;
  stubMobile(false);
  globalThis.fetch = testFetch(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.includes("/deck")) {
      fetchCount += 1;
      const branchId = url.split("/branches/")[1]?.split("/")[0] ?? "";
      if (method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { deck: StoryDeck };
        decksByBranch.set(branchId, body.deck);
        return new Response(JSON.stringify({ deck: body.deck }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ deck: decksByBranch.get(branchId) ?? { cards: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  });
});

afterEach(() => {
  useSnapshotStore.setState({ activeChat: null, activeBranch: null });
  globalThis.fetch = originalFetch;
  window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  useStoryCardStyleStore.setState({ style: "playing" });
  if (hadMatchMedia && realMatchMedia !== undefined) window.matchMedia = realMatchMedia;
  else Reflect.deleteProperty(window, "matchMedia");
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  if (hadMatchMedia && realMatchMedia !== undefined) window.matchMedia = realMatchMedia;
  else Reflect.deleteProperty(window, "matchMedia");
});

describe("StoryCardsPendingChip (DK-22c)", () => {
  it("returns null with zero fetches when storyPlanEnabled is false, and null when staged is empty", async () => {
    seedChat("scpc-c1", "scpc-b1", false);
    const disabled = render(<StoryCardsPendingChip docked />);
    expect(disabled.queryByTestId("story-cards-pending-trigger")).toBeNull();
    expect(fetchCount).toBe(0);
    disabled.unmount();

    decksByBranch.set("scpc-b2", { cards: [] });
    seedChat("scpc-c2", "scpc-b2", true);
    const empty = render(<StoryCardsPendingChip docked />);
    await waitFor(() => expect(fetchCount).toBe(1));
    expect(empty.queryByTestId("story-cards-pending-trigger")).toBeNull();
  });

  it("desktop: renders docked pill, opens Popover with stacked Event+Tarot cards, removes one card, and clears all", async () => {
    decksByBranch.set("scpc-b3", STAGED_DECK);
    seedChat("scpc-c3", "scpc-b3", true);
    const view = render(<StoryCardsPendingChip docked />);

    const trigger = await waitFor(() => view.getByTestId("story-cards-pending-trigger"));
    expect(trigger.textContent).toContain("story_cards_pending_chip_label");

    fireEvent.click(trigger);
    await waitFor(() => view.getByTestId("story-cards-pending-popover"));
    const rows = view.getAllByTestId("story-cards-pending-row");
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.getAttribute("data-card-kind"))).toEqual(["event", "tarot"]);
    expect(rows[0]!.textContent).toContain("Midnight knock");
    expect(rows[1]!.textContent).toContain("The Tower");

    // Remove first card (event) -> only Tarot card remains.
    fireEvent.click(view.getAllByTestId("story-cards-pending-remove")[0]!);
    await waitFor(() => expect(view.getAllByTestId("story-cards-pending-row")).toHaveLength(1));
    expect(decksByBranch.get("scpc-b3")?.staged).toEqual([STAGED_DECK.staged![1]]);

    // Clear all -> chip disappears cleanly.
    fireEvent.click(view.getByTestId("story-cards-pending-clear"));
    await waitFor(() => expect(view.queryByTestId("story-cards-pending-trigger")).toBeNull());
    expect(decksByBranch.get("scpc-b3")?.staged).toEqual([]);
  });

  it("mobile: opens BottomSheet with stacked cards and supports clear all", async () => {
    stubMobile(true);
    decksByBranch.set("scpc-b4", STAGED_DECK);
    seedChat("scpc-c4", "scpc-b4", true);
    const view = render(<StoryCardsPendingChip docked />);

    const trigger = await waitFor(() => view.getByTestId("story-cards-pending-trigger"));
    fireEvent.click(trigger);

    await waitFor(() => expect(document.querySelector(".bs-popup")).not.toBeNull());
    expect(view.getAllByTestId("story-cards-pending-row")).toHaveLength(2);

    fireEvent.click(view.getByTestId("story-cards-pending-clear"));
    await waitFor(() => expect(view.queryByTestId("story-cards-pending-trigger")).toBeNull());
  });
});
