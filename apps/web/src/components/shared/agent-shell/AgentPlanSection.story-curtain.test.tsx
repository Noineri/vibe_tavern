/**
 * AgentPlanSection — the story curtain's tab row + bodies (DK-6, mockup
 * §1/§7). Integration over the REAL section: the DR-9 header row stays, and
 * under it the DK-6 tab strip with the per-tab bodies:
 *
 *  - the curtain opens onto the EVENTS tab — the default body (the premise
 *    line + the task list, today's curtain) with the tab row above it;
 *  - «Колода» swaps the body: the premise/tasks are gone, the deck body
 *    shows (the grid, or the empty state when the branch deck is empty);
 *  - «События» swaps back — the default body, byte-identical content;
 *  - the calendar body (DK-9): the segment is enabled and the body is the
 *    `StoryCalendarView` mount — here the §8 off state (the test's snapshot
 *    seed carries no tracker config, so the clock is unmarked);
 *  - the choice is remembered per chat: the same chat remounts onto
 *    «Колода», a different chat onto «События»;
 *  - the deck's «Пополнить у режиссёра» runs the director call with the
 *    deck's exact message key, disabled while the section is locked;
 *  - phone (§7, matchMedia stub): the same pieces render.
 *
 * Runner: bun:test + happy-dom; fetch-level routing (the real useAgentPlan
 * and useStoryDeck seams against canned payloads — no module-registry
 * touching except the director-call store, the strip-test pattern); the
 * i18n seam's identity `t`. Each test uses its OWN chat/branch (both plan
 * and deck caches are module-global).
 */
import { useState } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import { brandId, normalizeInsightsConfig, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import type { AgentPlan, StoryDeck } from "@vibe-tavern/api-contracts";
import { wireChat } from "../../../../test/wire-fixtures.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";

useDomEnv();
const { fireEvent, render, waitFor } = await import("@testing-library/react");

installI18nContextSeam();

const mocks = { callDirector: mock() };
const realCallDirectorStore = { ...(await import("../../../stores/sidechat-call-director-store.js")) };
mock.module("../../../stores/sidechat-call-director-store.js", () => ({
  ...realCallDirectorStore,
  callDirector: mocks.callDirector,
}));

const { useStoryCurtainTabStore } = await import("../../../stores/story-curtain-tab-store.js");

let AgentPlanSection: typeof import("./AgentPlanSection.js").AgentPlanSection;
let StoryCardDialog: typeof import("../agent-plan/StoryCardDialog.js").StoryCardDialog;
let StoryCardsPendingChip: typeof import("../../chat/StoryCardsPendingChip.js").StoryCardsPendingChip;
beforeAll(async () => {
  ({ AgentPlanSection } = await import("./AgentPlanSection.js"));
  ({ StoryCardDialog } = await import("../agent-plan/StoryCardDialog.js"));
  ({ StoryCardsPendingChip } = await import("../../chat/StoryCardsPendingChip.js"));
});

// ── Fixtures ────────────────────────────────────────────────────────────────

const PLAN: AgentPlan = {
  goal: "A stray cat became a young man overnight",
  constraints: [],
  tasks: [
    { id: "done", title: "The morning after", body: "", status: "completed" },
    { id: "live", title: "The fridge raid", body: "Archie opens the fridge himself.", status: "active" },
    { id: "next", title: "House rules", body: "", status: "pending" },
  ],
};
const DECK: StoryDeck = {
  cards: [
    { id: "k1", suit: "threat", title: "Vet visit", body: "The neighbor already rings the doorbell." },
    { id: "k2", suit: "discovery", title: "A collar with an address", body: "Engraved with another city." },
  ],
};

const plansByBranch = new Map<string, AgentPlan>();
const decksByBranch = new Map<string, StoryDeck>();
const foreignGoalsBranches = new Set<string>();
const playRequests: Array<{ branchId: string; cardId: string; replaceForeignGoals?: boolean }> = [];
const originalFetch = globalThis.fetch;

beforeEach(() => {
  plansByBranch.clear();
  decksByBranch.clear();
  foreignGoalsBranches.clear();
  playRequests.length = 0;
  useStoryCurtainTabStore.setState({ tabsByChat: {} });
  globalThis.fetch = testFetch(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input), "http://gateway.test").pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const playMatch = /\/branches\/([^/]+)\/deck\/([^/]+)\/play$/.exec(path);
    if (playMatch && method === "POST") {
      const branchId = playMatch[1] ?? "";
      const cardId = playMatch[2] ?? "";
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { replaceForeignGoals?: boolean };
      playRequests.push({ branchId, cardId, replaceForeignGoals: parsed.replaceForeignGoals });
      if (foreignGoalsBranches.has(branchId) && !parsed.replaceForeignGoals) {
        return new Response(
          JSON.stringify({
            error: {
              message: "Active chat has foreign goals",
              details: {
                code: "story_deck_foreign_goals",
                foreignGoalCount: 2,
              },
            },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
      const deck = decksByBranch.get(branchId) ?? { cards: [] };
      const played = deck.cards.find((card) => card.id === cardId);
      if (!played) {
        return new Response(JSON.stringify({ error: { message: "Card not found" } }), { status: 404 });
      }
      const nextDeck = { cards: deck.cards.filter((card) => card.id !== cardId) };
      decksByBranch.set(branchId, nextDeck);
      const event = {
        id: `played-${played.id}`,
        title: played.title,
        body: played.body,
        status: "active" as const,
        cardSuit: played.suit as "threat" | "encounter" | "discovery" | "mystery" | "change",
      };
      const currentPlan = plansByBranch.get(branchId) ?? { goal: "", constraints: [], tasks: [] };
      plansByBranch.set(branchId, {
        ...currentPlan,
        tasks: [
          event,
          ...currentPlan.tasks.map((item) => (item.status === "active" ? { ...item, status: "pending" as const } : item)),
        ],
      });
      return new Response(JSON.stringify({ deck: nextDeck, event }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (/\/deck$/.test(path)) {
      const branchId = path.split("/branches/")[1]?.split("/")[0] ?? "";
      if (method === "PUT") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { deck?: StoryDeck; cards?: StoryDeck["cards"] };
        const nextDeck: StoryDeck = parsed.deck ?? { cards: parsed.cards ?? [] };
        decksByBranch.set(branchId, nextDeck);
        return new Response(JSON.stringify({ deck: nextDeck }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ deck: decksByBranch.get(branchId) ?? { cards: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (/\/plan$/.test(path)) {
      const branchId = path.split("/branches/")[1]?.split("/")[0] ?? "";
      return new Response(JSON.stringify({ plan: plansByBranch.get(branchId) ?? { goal: "", constraints: [], tasks: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: { message: `unrouted ${method} ${path}` } }), { status: 404 });
  });
  mocks.callDirector.mockReset();
  mocks.callDirector.mockResolvedValue(undefined);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  useStoryCurtainTabStore.setState({ tabsByChat: {} });
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

/** Mount the section for a seeded chat+branch and open the curtain. */
async function mountOpen(chatId: string, branchId: string, over: { locked?: boolean; deck?: typeof DECK | { cards: [] } } = {}) {
  plansByBranch.set(branchId, PLAN);
  decksByBranch.set(branchId, over.deck ?? { cards: [] });
  const view = render(
    <AgentPlanSection owner={{ kind: "chatBranch", chatId, branchId }} locked={over.locked ?? false} />,
  );
  await waitFor(() => expect(view.getByTestId("agent-plan-panel").textContent).toContain("The fridge raid"));
  fireEvent.click(view.getByTestId("agent-plan-toggle"));
  await waitFor(() => expect(view.getByTestId("story-curtain-tabs")).toBeDefined());
  return view;
}

function radioButtons(view: ReturnType<typeof render>): HTMLButtonElement[] {
  return [...view.container.querySelectorAll<HTMLButtonElement>("button[role='radio']")];
}

// ── The tab row + the per-tab bodies ─────────────────────────────────────────

describe("AgentPlanSection — the story curtain's tabs (DK-6)", () => {
  it("opens onto «События»: the tab row under the intact header, the default body (premise + tasks) byte-identical", async () => {
    const view = await mountOpen("scu-chat-1", "scu-b1");
    const curtain = view.getByTestId("agent-plan-curtain");
    const tabs = view.getByTestId("story-curtain-tabs");
    const scroll = view.getByTestId("agent-plan-curtain-scroll");
    expect(curtain.contains(tabs)).toBe(true);
    expect(scroll.contains(tabs)).toBe(false);
    expect(scroll.querySelector('[data-testid="agent-plan-open-editor"]')).not.toBeNull();
    // The default events body: the premise + the task list.
    expect(view.getByTestId("agent-plan-premise")).toBeDefined();
    expect(view.getByTestId("agent-plan-task-active")).toBeDefined();
    // The tab row: three segments; the deck count from the served empty deck.
    const segments = radioButtons(view);
    expect(segments.length).toBe(3);
    const deckSegment = segments.find((s) => s.textContent?.includes("story_deck_tab_deck"))!;
    expect(deckSegment.textContent).toContain("0");
    // The calendar segment is enabled (the DK-6 disabled placeholder is
    // gone since DK-9).
    const calendarSegment = segments.find((s) => s.textContent?.includes("story_deck_tab_calendar"))!;
    expect(calendarSegment.getAttribute("disabled")).toBeNull();
    // No deck body while the events tab is active.
    expect(view.queryByTestId("story-deck-empty")).toBeNull();
    expect(view.queryByTestId("story-deck-grid")).toBeNull();
  });

  it("«Колода» swaps the body (empty deck → the §7 empty state); «События» swaps back to the default body", async () => {
    const view = await mountOpen("scu-chat-2", "scu-b2", { deck: { cards: [] } });
    const deckSegment = radioButtons(view).find((s) => s.textContent?.includes("story_deck_tab_deck"))!;
    fireEvent.click(deckSegment);
    const empty = await waitFor(() => view.getByTestId("story-deck-empty"));
    expect(empty.textContent).toContain("story_deck_empty_title");
    // The default body is GONE on the deck tab.
    expect(view.queryByTestId("agent-plan-premise")).toBeNull();
    expect(view.queryByTestId("agent-plan-task-active")).toBeNull();

    // Back to «События»: the premise + the task list return.
    const eventsSegment = radioButtons(view).find((s) => s.textContent?.includes("story_deck_tab_events"))!;
    fireEvent.click(eventsSegment);
    await waitFor(() => expect(view.getByTestId("agent-plan-premise")).toBeDefined());
    expect(view.getByTestId("agent-plan-task-active")).toBeDefined();
    expect(view.queryByTestId("story-deck-empty")).toBeNull();
  });

  it("the deck tab with cards renders the grid; «Пополнить у режиссёра» carries the deck's exact message key; locked disables it", async () => {
    const view = await mountOpen("scu-chat-3", "scu-b3", { deck: DECK });
    const deckSegment = radioButtons(view).find((s) => s.textContent?.includes("story_deck_tab_deck"))!;
    fireEvent.click(deckSegment);
    await waitFor(() => expect(view.getAllByTestId("story-card")).toHaveLength(2));
    expect(view.queryByTestId("story-deck-empty")).toBeNull();

    const call = view.getByTestId("story-deck-call-director");
    expect(call.getAttribute("disabled")).toBeNull();
    fireEvent.click(call);
    expect(mocks.callDirector).toHaveBeenCalledTimes(1);
    expect(mocks.callDirector.mock.calls[0]).toEqual([
      "scu-chat-3",
      "scu-b3",
      "story_deck_call_director_message",
    ]);
    view.unmount();

    // The locked section: the deck body renders, the call is disabled.
    const locked = await mountOpen("scu-chat-4", "scu-b4", { locked: true, deck: DECK });
    const deckSegmentLocked = radioButtons(locked).find((s) => s.textContent?.includes("story_deck_tab_deck"))!;
    fireEvent.click(deckSegmentLocked);
    await waitFor(() => expect(locked.getAllByTestId("story-card")).toHaveLength(2));
    expect(locked.getByTestId("story-deck-call-director").getAttribute("disabled")).toBe("");
    fireEvent.click(locked.getByTestId("story-deck-call-director"));
    expect(mocks.callDirector).toHaveBeenCalledTimes(1);
    locked.unmount();
  });

  it("the calendar body renders the DK-9 calendar (with no tracker config in the snapshot: the §8 off state); the segment itself is enabled and drives the body", async () => {
    const view = await mountOpen("scu-chat-5", "scu-b5");
    // The segment is enabled (the DK-6 placeholder is gone).
    const calendarSegment = radioButtons(view).find((s) => s.textContent?.includes("story_deck_tab_calendar"))!;
    expect(calendarSegment.getAttribute("disabled")).toBeNull();
    fireEvent.click(calendarSegment);
    // The body is the calendar view — the §8 off state (the section test's
    // snapshot seed carries no insightsConfig, so the clock is unmarked).
    const off = await waitFor(() => view.getByTestId("story-cal-off"));
    expect(off.textContent).toContain("story_cal_off_title");
    expect(view.queryByTestId("agent-plan-premise")).toBeNull();
    view.unmount();
  });

  it("the choice is remembered per chat: the same chat remounts onto «Колода», another chat onto «События»", async () => {
    const view = await mountOpen("scu-chat-6", "scu-b6");
    fireEvent.click(radioButtons(view).find((s) => s.textContent?.includes("story_deck_tab_deck"))!);
    await waitFor(() => expect(view.getByTestId("story-deck-empty")).toBeDefined());
    view.unmount();

    // The SAME chat remounts onto «Колода» (the body follows the store).
    const remounted = await mountOpen("scu-chat-6", "scu-b6");
    await waitFor(() => expect(remounted.getByTestId("story-deck-empty")).toBeDefined());
    remounted.unmount();

    // A different chat opens onto the default «События».
    const other = await mountOpen("scu-chat-7", "scu-b7");
    expect(other.getByTestId("agent-plan-premise")).toBeDefined();
    expect(other.queryByTestId("story-deck-empty")).toBeNull();
    other.unmount();
  });

  it("phone (§7, matchMedia stub): the same pieces render — tabs, header actions, deck body", async () => {
    const realMatchMedia = window.matchMedia;
    // Member-for-member MediaQueryList literal (the 7a annotation shape) —
    // the literal satisfies the interface; no erasure.
    window.matchMedia = (query: string): MediaQueryList => ({
      matches: query === "(max-width: 768px)",
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    });
    try {
      const view = await mountOpen("scu-chat-8", "scu-b8", { deck: DECK });
      expect(view.getByTestId("story-curtain-tabs")).toBeDefined();
      expect(view.getByTestId("agent-plan-curtain").querySelector('[data-testid="agent-plan-open-editor"]')).not.toBeNull();
      fireEvent.click(radioButtons(view).find((s) => s.textContent?.includes("story_deck_tab_deck"))!);
      await waitFor(() => expect(view.getAllByTestId("story-card")).toHaveLength(2));
    } finally {
      window.matchMedia = realMatchMedia;
    }
  });
});

// ── Ancestor-mounted portals, Escape isolation & card confirmations (DK-19) ──

describe("AgentPlanSection — ancestor-mounted portals, Escape & confirmations (DK-19)", () => {
  it("new card: portaled suit DropdownSelect & ConfirmCloseModal top-layer Escape never collapse the ancestor curtain", async () => {
    const view = await mountOpen("scu-chat-19a", "scu-b19a", { deck: DECK });
    fireEvent.click(radioButtons(view).find((s) => s.textContent?.includes("story_deck_tab_deck"))!);
    await waitFor(() => expect(view.getByTestId("story-deck-add-card")).toBeDefined());

    fireEvent.click(view.getByTestId("story-deck-add-card"));
    const dialog = await waitFor(() => view.getByTestId("story-card-dialog"));
    expect(dialog).toBeDefined();

    // Open the portaled Radix DropdownSelect for suit and choose a different suit.
    const suitTrigger = view.getByTestId("story-card-suit-select");
    fireEvent.pointerDown(suitTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(suitTrigger);
    const encounterOption = await waitFor(() => view.getByRole("option", { name: /story_deck_suit_encounter/ }));
    fireEvent.click(encounterOption);

    // Edit title so the new draft is dirty; both dialog and ancestor curtain stay open.
    const titleInput = view.getByLabelText("story_deck_field_title") as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "Midnight knock" } });
    expect(view.getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("expanded");
    expect(view.getByTestId("story-card-dialog")).toBeDefined();

    // 1st Escape: opens ConfirmCloseModal while keeping card dialog and curtain open.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(view.getByText("unsaved_changes_title")).toBeDefined());
    expect(view.getByTestId("story-card-dialog")).toBeDefined();
    expect(view.getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("expanded");

    // 2nd Escape: closes ONLY ConfirmCloseModal; draft and curtain survive.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(view.queryByText("unsaved_changes_title")).toBeNull());
    expect((view.getByLabelText("story_deck_field_title") as HTMLInputElement).value).toBe("Midnight knock");
    expect(view.getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("expanded");

    // Confirm discard closes the card dialog while keeping the ancestor curtain open.
    fireEvent.click(view.getByTestId("story-card-dialog-close"));
    await waitFor(() => expect(view.getByText("close_without_saving")).toBeDefined());
    fireEvent.click(view.getByText("close_without_saving"));
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
    expect(view.getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("expanded");

    // Final Escape with no modal above collapses the curtain cleanly.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(view.getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("collapsed"));
    view.unmount();
  });

  it("view card: remove cancel + 409 foreign-goals confirm/retry refreshes Events with cardSuit badge while keeping curtain open", async () => {
    foreignGoalsBranches.add("scu-b19b");
    const view = await mountOpen("scu-chat-19b", "scu-b19b", { deck: DECK });
    fireEvent.click(radioButtons(view).find((s) => s.textContent?.includes("story_deck_tab_deck"))!);
    const cards = await waitFor(() => view.getAllByTestId("story-card"));
    fireEvent.click(cards[0]!);
    await waitFor(() => expect(view.getByTestId("story-card-dialog")).toBeDefined());

    // Remove confirmation -> Cancel keeps card dialog and curtain open.
    fireEvent.click(view.getByTestId("story-card-dialog-remove"));
    await waitFor(() => expect(view.getByText("story_deck_dialog_remove_title")).toBeDefined());
    fireEvent.click(view.getByText("cancel"));
    await waitFor(() => expect(view.queryByText("story_deck_dialog_remove_title")).toBeNull());
    expect(view.getByTestId("story-card-dialog")).toBeDefined();
    expect(view.getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("expanded");

    // Play to Story Plan -> 409 foreign-goals confirm -> confirm retries with replaceForeignGoals: true.
    fireEvent.click(view.getByTestId("story-card-dialog-play-to-plan"));
    await waitFor(() => expect(view.getByText("story_deck_play_confirm_title")).toBeDefined());
    expect(view.getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("expanded");
    const confirmButtons = view.getAllByText("story_deck_dialog_play");
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!);

    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
    expect(playRequests).toEqual([
      { branchId: "scu-b19b", cardId: "k1", replaceForeignGoals: undefined },
      { branchId: "scu-b19b", cardId: "k1", replaceForeignGoals: true },
    ]);
    expect(view.getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("expanded");

    // Playing a card switches the curtain straight to Events with the new card-origin badge.
    const badge = await waitFor(() => view.getByTestId("agent-plan-card-badge"));
    expect(badge.getAttribute("data-card-suit")).toBe("threat");
    expect(view.getByTestId("agent-plan-task-active").textContent).toContain("Vet visit");

    // Switching back to Deck shows the remaining 1 card.
    fireEvent.click(radioButtons(view).find((s) => s.textContent?.includes("story_deck_tab_deck"))!);
    await waitFor(() => expect(view.getAllByTestId("story-card")).toHaveLength(1));
    view.unmount();
  });

  it("draw card: 409 foreign-goals cancel preserves drawn card, deck and ancestor curtain", async () => {
    const realMatchMedia = window.matchMedia;
    window.matchMedia = (query: string): MediaQueryList => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    });
    try {
      foreignGoalsBranches.add("scu-b19c");
      const view = await mountOpen("scu-chat-19c", "scu-b19c", { deck: DECK });
      fireEvent.click(radioButtons(view).find((s) => s.textContent?.includes("story_deck_tab_deck"))!);
      const drawBtn = await waitFor(() => view.getByTestId("story-deck-draw"));
      fireEvent.click(drawBtn);

      const playBtn = await waitFor(() => {
        const btn = view.getByTestId("story-card-dialog-play-to-plan");
        expect(btn.getAttribute("disabled")).toBeNull();
        return btn;
      });
      fireEvent.click(playBtn);
      await waitFor(() => expect(view.getByText("story_deck_play_confirm_title")).toBeDefined());

      // Cancel preserves the drawn card dialog, deck size, and open ancestor curtain.
      fireEvent.click(view.getByText("cancel"));
      await waitFor(() => expect(view.queryByText("story_deck_play_confirm_title")).toBeNull());
      expect(view.getByTestId("story-card-dialog")).toBeDefined();
      expect(view.getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("expanded");
      expect(decksByBranch.get("scu-b19c")?.cards).toHaveLength(2);
      view.unmount();
    } finally {
      window.matchMedia = realMatchMedia;
    }
  });

  it("proposal read-only preview: Escape dismisses preview without collapsing the ancestor curtain", async () => {
    function ProposalWithCurtain() {
      const [proposalOpen, setProposalOpen] = useState(false);
      return (
        <>
          <AgentPlanSection owner={{ kind: "chatBranch", chatId: "scu-chat-19d", branchId: "scu-b19d" }} locked={false} />
          <button type="button" data-testid="open-proposal-preview" onClick={() => setProposalOpen(true)}>
            open
          </button>
          <StoryCardDialog
            chatId="scu-chat-19d"
            branchId="scu-b19d"
            locked={false}
            request={
              proposalOpen
                ? {
                    kind: "proposal",
                    card: { id: "prop-1", suit: "mystery", title: "Hidden ledger", body: "Kept behind the vault." },
                  }
                : null
            }
            onClose={() => setProposalOpen(false)}
          />
        </>
      );
    }

    plansByBranch.set("scu-b19d", PLAN);
    decksByBranch.set("scu-b19d", DECK);
    const view = render(<ProposalWithCurtain />);
    await waitFor(() => expect(view.getByTestId("agent-plan-panel").textContent).toContain("The fridge raid"));
    fireEvent.click(view.getByTestId("agent-plan-toggle"));
    await waitFor(() => expect(view.getByTestId("story-curtain-tabs")).toBeDefined());

    fireEvent.click(view.getByTestId("open-proposal-preview"));
    await waitFor(() => expect(view.getByTestId("story-card-dialog")).toBeDefined());
    expect(view.getByTestId("story-card-proposal-note")).toBeDefined();
    expect(view.queryByTestId("story-card-dialog-play")).toBeNull();
    expect(view.queryByTestId("story-card-dialog-remove")).toBeNull();

    // 1st Escape dismisses ONLY the top-most proposal dialog; ancestor curtain stays expanded.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
    expect(view.getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("expanded");

    // 2nd Escape collapses the ancestor curtain cleanly.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(view.getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("collapsed"));
    view.unmount();
  });

  it("Wave 5 DK-23: stage Event card + switch to Tarot + draw/apply stacks onto StoryCardsPendingChip while keeping curtain open", async () => {
    const chatId = "scu-chat-w5";
    const branchId = "scu-b-w5";
    plansByBranch.set(branchId, PLAN);
    decksByBranch.set(branchId, DECK);
    useSnapshotStore.getState().ingestSnapshot({
      activeChat: wireChat({
        id: brandId<ChatId>(chatId),
        activeBranchId: brandId<ChatBranchId>(branchId),
        insightsConfig: normalizeInsightsConfig({ storyPlanEnabled: true }),
      }),
    });

    try {
      const view = render(
        <>
          <AgentPlanSection owner={{ kind: "chatBranch", chatId, branchId }} locked={false} />
          <StoryCardsPendingChip docked />
        </>,
      );

      await waitFor(() => expect(view.getByTestId("agent-plan-panel").textContent).toContain("The fridge raid"));
      expect(view.queryByTestId("story-cards-pending-trigger")).toBeNull();

      // Open curtain -> switch to Deck -> open first event card -> primary "Play on next reply".
      fireEvent.click(view.getByTestId("agent-plan-toggle"));
      await waitFor(() => view.getByTestId("story-curtain-tabs"));
      fireEvent.click(radioButtons(view).find((s) => s.textContent?.includes("story_deck_tab_deck"))!);
      const eventCards = await waitFor(() => view.getAllByTestId("story-card"));
      fireEvent.click(eventCards[0]!);
      await waitFor(() => view.getByTestId("story-card-dialog"));
      fireEvent.click(view.getByTestId("story-card-dialog-play"));

      await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
      // Pending chip surfaces immediately without mutating Story Plan or collapsing the curtain.
      await waitFor(() => view.getByTestId("story-cards-pending-trigger"));
      expect(playRequests).toHaveLength(0);
      expect(view.getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("expanded");

      // Switch deck mode to Tarot -> lazy 22 Major init updates Deck tab count to 22.
      fireEvent.click(view.getByRole("radio", { name: "story_deck_mode_tarot" }));
      await waitFor(() => expect(view.getAllByTestId("story-tarot-card")).toHaveLength(22));
      expect(
        radioButtons(view).find((s) => s.textContent?.includes("story_deck_tab_deck"))?.textContent,
      ).toContain("22");

      // Draw 3 -> StoryTarotDrawDialog opens above curtain -> Apply stacks 3 Tarot cards onto the 1 Event card.
      fireEvent.click(view.getByTestId("story-tarot-draw-btn"));
      await waitFor(() => view.getByTestId("story-tarot-draw-dialog"));
      fireEvent.click(view.getByTestId("story-tarot-draw-apply"));
      await waitFor(() => expect(view.queryByTestId("story-tarot-draw-dialog")).toBeNull());
      expect(view.getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("expanded");

      // Open pending chip Popover -> 4 stacked rows (1 event + 3 tarot).
      fireEvent.click(view.getByTestId("story-cards-pending-trigger"));
      await waitFor(() => view.getByTestId("story-cards-pending-popover"));
      const rows = view.getAllByTestId("story-cards-pending-row");
      expect(rows).toHaveLength(4);
      expect(rows.filter((r) => r.getAttribute("data-card-kind") === "event")).toHaveLength(1);
      expect(rows.filter((r) => r.getAttribute("data-card-kind") === "tarot")).toHaveLength(3);
      view.unmount();
    } finally {
      useSnapshotStore.setState({ activeChat: null, activeBranch: null });
    }
  });
});
