/**
 * StoryDeckView (DIRECTOR_DECK_CALENDAR_PLAN DK-6; the card actions are
 * live since DK-7) — the deck tab body:
 *
 *  - the grid renders a face per card with the suit derivation (data-suit),
 *    model titles/bodies clamped to three lines in the grid size (two on sm,
 *    none on big — the mockup's identification-context rule) and the
 *    RP-font title (`font-body`);
 *  - the dashed «+ Своя карта» tile and the draw button are LIVE since
 *    DK-7 (they open StoryCardDialog — its suite covers the dialog flows;
 *    the wiring test here pins the open);
 *  - «Пополнить у режиссёра» is LIVE: it runs the director-call action with
 *    the deck's exact message key (`story_deck_call_director_message`) and
 *    disables while the sidechat streams (the DR-12 rule);
 *  - §7 phone fidelity: the title group hides under max-md (the phone
 *    header is only the button row — the tab row above carries the count)
 *    and the refill label switches to the short «Пополнить» — pinned as
 *    class strings (happy-dom applies no CSS);
 *  - the empty state (§7): two tilted backs, the title + explanation, the
 *    primary «Попросить режиссёра собрать колоду» (the same director call)
 *    and the muted «+ Своя карта» link (live since DK-7) — no header, no
 *    grid;
 *  - phone (§7, matchMedia stub): the same pieces render (dual-mode canon —
 *    the phone differences are CSS-only);
 *  - the locale tables carry the mockup's RU verbatim (§1/§4/§7) with the
 *    English twins.
 *
 * Runner: bun:test + happy-dom. The i18n seam rides the shared context
 * stub (identity echo); the director-call store is mocked at the module
 * seam (`...real` spread, the strip-test pattern) and `globalThis.fetch`
 * answers the deck GET with per-branch fixtures (the deck cache is
 * module-global — per-test branch ids keep entries disjoint). Phone = the
 * resizable-side-pane matchMedia stub.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import type { StoryDeck } from "@vibe-tavern/api-contracts";
import en from "../../../i18n/locales/en.json";
import ru from "../../../i18n/locales/ru.json";

useDomEnv();
const { fireEvent, render, waitFor } = await import("@testing-library/react");

installI18nContextSeam();

const mocks = { callDirector: mock() };
const realCallDirectorStore = { ...(await import("../../../stores/sidechat-call-director-store.js")) };
mock.module("../../../stores/sidechat-call-director-store.js", () => ({
  ...realCallDirectorStore,
  callDirector: mocks.callDirector,
}));

let StoryDeckView: typeof import("./StoryDeckView.js").StoryDeckView;
let StoryCardFace: typeof import("./StoryCard.js").StoryCardFace;
let StoryCardBack: typeof import("./StoryCard.js").StoryCardBack;
let STORY_CARD_STYLE_STORAGE_KEY: typeof import("../../../stores/story-card-style-store.js").STORY_CARD_STYLE_STORAGE_KEY;
let useStoryCardStyleStore: typeof import("../../../stores/story-card-style-store.js").useStoryCardStyleStore;
beforeAll(async () => {
  StoryDeckView = (await import("./StoryDeckView.js")).StoryDeckView;
  StoryCardFace = (await import("./StoryCard.js")).StoryCardFace;
  StoryCardBack = (await import("./StoryCard.js")).StoryCardBack;
  const styleStoreMod = await import("../../../stores/story-card-style-store.js");
  STORY_CARD_STYLE_STORAGE_KEY = styleStoreMod.STORY_CARD_STYLE_STORAGE_KEY;
  useStoryCardStyleStore = styleStoreMod.useStoryCardStyleStore;
});

// ── Fixtures ────────────────────────────────────────────────────────────────

const DECK: StoryDeck = {
  cards: [
    { id: "c1", suit: "threat", title: "Vet visit", body: "The neighbor already rings the doorbell." },
    { id: "c2", suit: "encounter", title: "The former owner", body: "A woman puts up lost-cat posters." },
    { id: "c3", suit: "discovery", title: "A collar with an address", body: "Engraved with another city." },
    { id: "c4", suit: "mystery", title: "Purring at 3 a.m.", body: "For a moment he is a cat again." },
    { id: "c5", suit: "change", title: "Storm and darkness", body: "The power dies; Archie sees in the dark." },
  ],
};
const EMPTY_DECK: StoryDeck = { cards: [] };

/** The branch GET through the real use-story-deck seam — per-branch decks. */
const decksByBranch = new Map<string, StoryDeck | "error">();
const originalFetch = globalThis.fetch;

beforeEach(() => {
  decksByBranch.clear();
  window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  useStoryCardStyleStore.setState({ style: "playing" });
  globalThis.fetch = testFetch(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.includes("/deck")) {
      const branchId = url.split("/branches/")[1]?.split("/")[0] ?? "";
      if (method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { deck: StoryDeck };
        decksByBranch.set(branchId, body.deck);
        return new Response(JSON.stringify({ deck: body.deck }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const fixture = decksByBranch.get(branchId);
      if (fixture === "error") {
        return new Response(JSON.stringify({ error: "unavailable" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ deck: fixture ?? EMPTY_DECK }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  });
  mocks.callDirector.mockReset();
  mocks.callDirector.mockResolvedValue(undefined);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  useStoryCardStyleStore.setState({ style: "playing" });
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  useStoryCardStyleStore.setState({ style: "playing" });
});

// ── The phone stub (resizable-side-pane's matchMedia pattern) ───────────────
const MOBILE_QUERY = "(max-width: 768px)";
let realMatchMedia: typeof window.matchMedia | undefined;
let hadMatchMedia = false;
function stubMobile(mobile: boolean): void {
  // Member-for-member MediaQueryList literal (the 7a annotation shape) —
  // the literal satisfies the interface; no erasure.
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
  hadMatchMedia = typeof window.matchMedia === "function";
  realMatchMedia = window.matchMedia;
});

afterEach(() => {
  if (hadMatchMedia && realMatchMedia !== undefined) window.matchMedia = realMatchMedia;
  // Removing the member lib.dom types as always-present needs the reflective
  // form (the BottomSheet.test.tsx precedent) — no cast.
  else Reflect.deleteProperty(window, "matchMedia");
});

afterAll(() => {
  if (hadMatchMedia && realMatchMedia !== undefined) window.matchMedia = realMatchMedia;
  else Reflect.deleteProperty(window, "matchMedia");
});

async function pickDropdownOption(
  view: { baseElement: HTMLElement; getByTestId: (id: string) => HTMLElement },
  triggerTestId: string,
  optionText: string,
): Promise<void> {
  const trigger = view.getByTestId(triggerTestId);
  fireEvent.click(trigger);
  await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeTruthy());
  const items = [...view.baseElement.querySelectorAll("[cmdk-item]")];
  const item = items.find((el) => (el.textContent ?? "").includes(optionText));
  if (!item) throw new Error(`no cmdk item containing "${optionText}"`);
  fireEvent.click(item);
  await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeNull());
}

// ── The deck grid ────────────────────────────────────────────────────────────

describe("StoryDeckView (DK-6)", () => {
  it("renders the header + a face per card with suits, titles and the 3-line clamp; DK-7 draw and add actions are live without placeholder titles", async () => {
    decksByBranch.set("dkv-b1", DECK);
    const view = render(<StoryDeckView chatId="dkv-chat-1" branchId="dkv-b1" locked={false} />);
    await waitFor(() => expect(view.getAllByTestId("story-card")).toHaveLength(5));
    const grid = view.getByTestId("story-deck-grid");
    const cards = [...grid.querySelectorAll<HTMLElement>('[data-testid="story-card"]')];
    expect(grid.textContent).toContain("Vet visit");
    // The suit derivation: each face carries its suit (K1's five tones).
    expect(cards.map((card) => card.getAttribute("data-suit"))).toEqual([
      "threat",
      "encounter",
      "discovery",
      "mystery",
      "change",
    ]);
    // Identification-context clamp: the grid face's body is line-clamped.
    expect(cards[0]!.querySelector("p")?.className).toContain("line-clamp-3");
    // The title rides the RP font (`font-body`).
    const titleEl = cards[0]!.querySelector("div.font-body");
    expect(titleEl?.textContent).toBe("Vet visit");
    // The muted count sits directly on the Events sub-tab (no duplicate title row).
    expect(view.getByRole("radio", { name: "story_deck_mode_events" }).textContent).toContain("5");
    expect(view.getByTestId("story-deck-header")).toBeDefined();
    // DK-7's live actions: enabled, no placeholder title (the dialog flows
    // live in StoryCardDialog's suite; the wiring pins are DK-7's).
    const draw = view.getByTestId("story-deck-draw");
    expect(draw.getAttribute("disabled")).toBeNull();
    expect(draw.getAttribute("title")).toBeNull();
    const tile = view.getByTestId("story-deck-add-card");
    expect(tile.getAttribute("disabled")).toBeNull();
    expect(tile.getAttribute("title")).toBeNull();
    // The refill action is live (locked=false).
    expect(view.getByTestId("story-deck-call-director").getAttribute("disabled")).toBeNull();
  });

  it("«Пополнить у режиссёра» runs the director call with the deck's exact message key; disabled while locked", async () => {
    decksByBranch.set("dkv-b2", DECK);
    const view = render(<StoryDeckView chatId="dkv-chat-2" branchId="dkv-b2" locked={false} />);
    await waitFor(() => expect(view.getAllByTestId("story-card")).toHaveLength(5));
    fireEvent.click(view.getByTestId("story-deck-call-director"));
    expect(mocks.callDirector).toHaveBeenCalledTimes(1);
    expect(mocks.callDirector.mock.calls[0]).toEqual([
      "dkv-chat-2",
      "dkv-b2",
      "story_deck_call_director_message",
    ]);
    view.unmount();

    decksByBranch.set("dkv-b3", DECK);
    const locked = render(<StoryDeckView chatId="dkv-chat-3" branchId="dkv-b3" locked />);
    await waitFor(() => expect(locked.getAllByTestId("story-card")).toHaveLength(5));
    expect(locked.getByTestId("story-deck-call-director").getAttribute("disabled")).toBe("");
    fireEvent.click(locked.getByTestId("story-deck-call-director"));
    expect(mocks.callDirector).toHaveBeenCalledTimes(1);
  });

  it("the empty state (§7): the tilted backs, title, hint, the call button (the same director call) and the muted disabled add link — no grid, no header", async () => {
    decksByBranch.set("dkv-b4", EMPTY_DECK);
    const view = render(<StoryDeckView chatId="dkv-chat-4" branchId="dkv-b4" locked={false} />);
    const empty = await waitFor(() => view.getByTestId("story-deck-empty"));
    expect(empty.querySelectorAll('[data-testid="story-card-back"]').length).toBe(2);
    expect(empty.textContent).toContain("story_deck_empty_title");
    expect(empty.textContent).toContain("story_deck_empty_hint");
    expect(view.queryByTestId("story-deck-grid")).toBeNull();
    expect(view.queryByTestId("story-deck-header")).toBeNull();
    // The primary call carries the same exact message key.
    const call = view.getByTestId("story-deck-empty-call");
    expect(call.getAttribute("disabled")).toBeNull();
    fireEvent.click(call);
    await Promise.resolve();
    expect(mocks.callDirector).toHaveBeenCalledTimes(1);
    expect(mocks.callDirector.mock.calls[0]).toEqual([
      "dkv-chat-4",
      "dkv-b4",
      "story_deck_call_director_message",
    ]);
    // The muted «+ Своя карта» link is live since DK-7 (opens the editor).
    const add = view.getByTestId("story-deck-empty-add");
    expect(add.getAttribute("disabled")).toBeNull();
    expect(add.getAttribute("title")).toBeNull();
    expect(add.textContent).toBe("story_deck_empty_add");
  });

  it("phone (§7 / R09, matchMedia stub): true two-column CSS grid owns column sizing without nested percentage widths", async () => {
    stubMobile(true);
    decksByBranch.set("dkv-b5", DECK);
    const view = render(<StoryDeckView chatId="dkv-chat-5" branchId="dkv-b5" locked={false} />);
    await waitFor(() => expect(view.getAllByTestId("story-card")).toHaveLength(5));
    expect(view.getByTestId("story-deck-header")).toBeDefined();
    const grid = view.getByTestId("story-deck-grid");
    expect(grid.className).toContain("grid");
    expect(grid.className).toContain("max-md:grid-cols-2");

    const openBtn = view.getAllByTestId("story-deck-card-open")[0]!;
    expect(openBtn.className).toContain("w-full");
    expect(openBtn.className).toContain("h-full");

    const first = grid.querySelector<HTMLElement>('[data-testid="story-card"]');
    expect(first?.className).toContain("w-full");
    expect(first?.className).not.toContain("max-md:w-[calc(50%-6px)]");

    // Add-card tile matches grid cell height/width scaling with --ui-fs.
    const addTile = view.getByTestId("story-deck-add-card");
    expect(addTile.className).toContain("w-full");
    expect(addTile.className).toContain("h-[calc(var(--ui-fs)*18)]");
    expect(first?.className).toContain("h-[calc(var(--ui-fs)*18)]");
  });

  it("DK-16 toolbar switcher: defaults to #2 playing card, switches to #3 engraved via neutral DropdownSelect, persists in localStorage", async () => {
    decksByBranch.set("dkv-b-style", DECK);
    const view = render(<StoryDeckView chatId="dkv-chat-style" branchId="dkv-b-style" locked={false} />);
    await waitFor(() => expect(view.getAllByTestId("story-card")).toHaveLength(5));

    const switcher = view.getByTestId("story-deck-style-switch");
    expect(switcher.getAttribute("aria-label")).toBe("story_deck_style_aria");
    const trigger = view.getByTestId("story-deck-style-trigger");
    expect(trigger.textContent).toContain("story_deck_style_playing");
    expect(trigger.textContent).not.toContain("story_deck_style_playing_tip");
    expect(view.getAllByTestId("story-card")[0]!.getAttribute("data-card-style")).toBe("playing");

    await pickDropdownOption(view, "story-deck-style-trigger", "story_deck_style_engraved");
    expect(window.localStorage.getItem(STORY_CARD_STYLE_STORAGE_KEY)).toBe("engraved");
    expect(view.getByTestId("story-deck-style-trigger").textContent).toContain("story_deck_style_engraved");
    expect(view.getAllByTestId("story-card")[0]!.getAttribute("data-card-style")).toBe("engraved");
    expect(view.getAllByTestId("story-card-suit-engraving")).toHaveLength(5);

    view.unmount();
    // Remount picks up persisted choice from localStorage via store.
    useStoryCardStyleStore.getState().syncFromStorage();
    const remount = render(<StoryDeckView chatId="dkv-chat-style" branchId="dkv-b-style" locked={false} />);
    await waitFor(() => expect(remount.getAllByTestId("story-card")).toHaveLength(5));
    expect(remount.getAllByTestId("story-card")[0]!.getAttribute("data-card-style")).toBe("engraved");
  });

  it("DK-16 empty state & error recovery: supports manual add while director is locked and retries failed GET", async () => {
    decksByBranch.set("dkv-b-err", "error");
    const onOpenDialog = mock();
    const view = render(
      <StoryDeckView chatId="dkv-chat-err" branchId="dkv-b-err" locked onOpenDialog={onOpenDialog} />,
    );
    const errorBox = await waitFor(() => view.getByTestId("story-deck-error"));
    expect(errorBox.textContent).toContain("story_curtain_load_error_title");

    // Manual add works even on error/locked without calling director.
    fireEvent.click(view.getByTestId("story-deck-empty-add"));
    expect(onOpenDialog).toHaveBeenCalledWith({ kind: "new" });
    expect(mocks.callDirector).not.toHaveBeenCalled();

    // Retry recovers into the empty state, where manual add also works without director while locked.
    decksByBranch.set("dkv-b-err", EMPTY_DECK);
    fireEvent.click(view.getByTestId("story-deck-retry"));
    const empty = await waitFor(() => view.getByTestId("story-deck-empty"));
    expect(empty.textContent).toContain("story_deck_empty_no_director_hint");
    expect(view.getByTestId("story-deck-empty-call").getAttribute("disabled")).toBe("");
    const addEmpty = view.getByTestId("story-deck-empty-add");
    expect(addEmpty.getAttribute("disabled")).toBeNull();
    fireEvent.click(addEmpty);
    expect(onOpenDialog).toHaveBeenCalledTimes(2);
    expect(mocks.callDirector).not.toHaveBeenCalled();
  });

  it("§7 fidelity (class pins — happy-dom applies no CSS): sub-tabs carry the count without a duplicate title row, and the refill button renders both label spans", async () => {
    decksByBranch.set("dkv-b6", DECK);
    const view = render(<StoryDeckView chatId="dkv-chat-6" branchId="dkv-b6" locked={false} />);
    await waitFor(() => expect(view.getAllByTestId("story-card")).toHaveLength(5));
    // Variant B decluttered header: the Events sub-tab carries the count on
    // Row 1 and Row 2 is only the action bar (no duplicate title row).
    expect(view.queryByText("story_deck_title")).toBeNull();
    const eventsTab = view.getByRole("radio", { name: "story_deck_mode_events" });
    expect(eventsTab.getAttribute("aria-checked")).toBe("true");
    expect(eventsTab.textContent).toContain("5");
    // The refill button carries BOTH labels as responsive copy: the short
    // §7 «Пополнить» under max-md (the full label bleeds out of the flex-1
    // half-row — AD-022), the full §1 «Пополнить у режиссёра» on md+.
    const labels = [...view.getByTestId("story-deck-call-director").querySelectorAll("span")];
    expect(labels.map((span) => span.textContent)).toEqual([
      "story_deck_call_director_short",
      "story_deck_call_director",
    ]);
    expect(labels[0]?.className).toBe("md:hidden");
    expect(labels[1]?.className).toBe("hidden md:inline");
  });

  it("Wave 5 Tarot mode: switches from empty Events to lazy 22 Major, toggles 78 Full + suit filter, draws & stages cards, and calls Tarot director", async () => {
    decksByBranch.set("dkv-tarot-1", EMPTY_DECK);
    const view = render(<StoryDeckView chatId="dkv-chat-tarot" branchId="dkv-tarot-1" locked={false} />);
    await waitFor(() => view.getByTestId("story-deck-empty"));

    // Mode switcher is available even when Events deck is empty.
    const tarotTab = view.getByRole("radio", { name: "story_deck_mode_tarot" });
    fireEvent.click(tarotTab);

    // Lazy initialization populates all 22 Major Arcana cards and hides redundant filter bar.
    await waitFor(() => expect(view.getAllByTestId("story-tarot-card")).toHaveLength(22));
    expect(view.getByRole("radio", { name: "story_deck_mode_tarot" }).textContent).toContain("22");
    expect(view.queryByTestId("story-tarot-filter")).toBeNull();

    // Switching to 78 Full via the neutral preset dropdown expands the deck and reveals flat suit filter chips.
    await pickDropdownOption(view, "story-tarot-preset-trigger", "story_tarot_preset_full78");
    await waitFor(() => expect(view.getAllByTestId("story-tarot-card")).toHaveLength(78));
    expect(view.getByTestId("story-tarot-filter")).toBeDefined();

    // Filter to Cups -> 14 cards.
    fireEvent.click(view.getByRole("radio", { name: "story_tarot_filter_cups" }));
    await waitFor(() => expect(view.getAllByTestId("story-tarot-card")).toHaveLength(14));

    // Switch #2 -> #3 style via neutral style dropdown stays independent of mode.
    await pickDropdownOption(view, "story-deck-style-trigger", "story_deck_style_engraved");
    expect(view.getAllByTestId("story-tarot-card")[0]!.getAttribute("data-card-style")).toBe("engraved");

    // Draw button opens StoryTarotDrawDialog (default drawCount=3); Apply stages all 3.
    fireEvent.click(view.getByTestId("story-tarot-draw-btn"));
    await waitFor(() => view.getByTestId("story-tarot-draw-dialog"));
    expect(view.getAllByTestId("story-tarot-draw-card")).toHaveLength(3);
    fireEvent.click(view.getByTestId("story-tarot-draw-apply"));
    await waitFor(() => expect(view.queryByTestId("story-tarot-draw-dialog")).toBeNull());
    const persisted = decksByBranch.get("dkv-tarot-1") as StoryDeck;
    expect(persisted.staged).toHaveLength(3);
    expect(persisted.staged?.every((s) => s.kind === "tarot")).toBe(true);

    // Director call in Tarot mode uses the Tarot message key.
    fireEvent.click(view.getByTestId("story-tarot-call-director"));
    expect(mocks.callDirector).toHaveBeenCalledWith(
      "dkv-chat-tarot",
      "dkv-tarot-1",
      "story_tarot_call_director_message",
    );
  });
});

// ── StoryCardFace sizes, styles & alignment ─────────────────────────────────

describe("StoryCardFace (DK-6 / DK-16)", () => {
  it("sm clamps to two lines; big shows the full body and no clamp", () => {
    const card = DECK.cards[0]!;
    const small = render(<StoryCardFace card={card} size="sm" />);
    expect(small.getByTestId("story-card").querySelector("p")?.className).toContain("line-clamp-2");
    small.unmount();
    const big = render(<StoryCardFace card={card} size="big" />);
    const bigBody = big.getByTestId("story-card").querySelector("p");
    expect(bigBody?.className).not.toContain("line-clamp");
    big.unmount();
  });

  it("centers suit header and title while left-aligning body prose across grid, sm, and big in both styles", () => {
    const card = DECK.cards[0]!;
    for (const style of ["playing", "engraved"] as const) {
      for (const size of ["grid", "sm", "big"] as const) {
        const view = render(<StoryCardFace card={card} size={size} style={style} />);
        const header = view.getByTestId("story-card-header");
        const title = view.getByTestId("story-card").querySelector("div.font-body");
        const body = view.getByTestId("story-card").querySelector("p");
        expect(header.className).toContain("justify-center");
        expect(header.className).toContain("text-center");
        expect(title?.className).toContain("text-center");
        expect(body?.className).toContain("text-left");
        view.unmount();
      }
    }
  });

  it("uses opaque card materials and renders 5 suit silhouettes (#2) and 5 engravings (#3) plus matching backs", () => {
    for (const card of DECK.cards) {
      const playing = render(<StoryCardFace card={card} size="grid" style="playing" />);
      const playingRoot = playing.getByTestId("story-card");
      expect(playingRoot.className).toContain("bg-[#f4efe2]");
      expect(playingRoot.className).not.toContain("bg-glass");
      expect(playing.getAllByTestId("story-card-pip")).toHaveLength(2);
      const silhouettes = playing.getAllByTestId("story-card-suit-silhouette");
      expect(silhouettes).toHaveLength(3);
      expect(silhouettes.some((el) => el.getAttribute("data-variant") === "center" && el.getAttribute("data-suit") === card.suit)).toBe(true);
      playing.unmount();

      const engraved = render(<StoryCardFace card={card} size="grid" style="engraved" />);
      const engravedRoot = engraved.getByTestId("story-card");
      expect(engravedRoot.className).toContain("bg-[#1c252b]");
      expect(engravedRoot.className).toContain("text-[#e4d6b6]");
      expect(engraved.queryAllByTestId("story-card-pip")).toHaveLength(0);
      expect(engraved.getByTestId("story-card-suit-engraving").getAttribute("data-suit")).toBe(card.suit);
      engraved.unmount();
    }

    const backPlaying = render(<StoryCardBack size="sm" style="playing" />);
    expect(backPlaying.getByTestId("story-card-back").className).toContain("bg-[#66312b]");
    backPlaying.unmount();
    const backEngraved = render(<StoryCardBack size="sm" style="engraved" />);
    expect(backEngraved.getByTestId("story-card-back").className).toContain("bg-[#1c252b]");
    backEngraved.unmount();
  });

  it("handles empty body, unbroken long tokens, and multiline prose without dropping content", () => {
    const emptyBodyCard = { id: "edge-1", suit: "mystery" as const, title: "Silent omen", body: "" };
    const emptyView = render(<StoryCardFace card={emptyBodyCard} size="grid" />);
    expect(emptyView.getByTestId("story-card").querySelector("p")).toBeNull();
    emptyView.unmount();

    const longWord = "UnbrokenSupercalifragilisticexpialidociousToken".repeat(2);
    const multilineCard = {
      id: "edge-2",
      suit: "change" as const,
      title: longWord,
      body: `First paragraph ${longWord}\n\nSecond paragraph\nLine three`,
    };
    const bigView = render(<StoryCardFace card={multilineCard} size="big" />);
    const bigTitle = bigView.getByTestId("story-card").querySelector("div.font-body");
    const bigBody = bigView.getByTestId("story-card").querySelector("p");
    expect(bigTitle?.className).toContain("break-words");
    expect(bigBody?.className).toContain("break-words");
    expect(bigBody?.className).toContain("whitespace-pre-wrap");
    expect(bigBody?.textContent).toContain("Line three");
    bigView.unmount();
  });
});

// ── The RU canon (mockup §1/§4/§7, byte-exact) ───────────────────────────────

describe("StoryDeckView — locale canon (DK-6)", () => {
  it("ru.json carries the mockup's strings verbatim; en carries the English twins", () => {
    expect(ru.story_deck_tab_events).toBe("События");
    expect(ru.story_deck_tab_deck).toBe("Колода");
    expect(ru.story_deck_tab_calendar).toBe("Календарь");
    expect(ru.story_deck_title).toBe("Колода поворотов");
    expect(ru.story_deck_draw_random).toBe("Вытянуть случайную");
    expect(ru.story_deck_call_director).toBe("Пополнить у режиссёра");
    expect(ru.story_deck_call_director_short).toBe("Пополнить");
    expect(ru.story_deck_call_director_message).toBe("Добавь в колоду поворотов новые карты.");
    expect(ru.story_deck_own_card).toBe("Своя карта");
    expect(ru.story_deck_empty_add).toBe("+ Своя карта");
    expect(ru.story_deck_empty_title).toBe("В колоде пока нет карт");
    expect(ru.story_deck_empty_hint).toBe(
      "Режиссёр соберёт повороты под ваш сюжет: угрозы, встречи, находки, тайны и перемены. Разыгрывайте их, когда сцене нужен толчок.",
    );
    expect(ru.story_deck_empty_call).toBe("Попросить режиссёра собрать колоду");
    expect(ru.story_deck_suit_threat).toBe("Угроза");
    expect(ru.story_deck_suit_encounter).toBe("Встреча");
    expect(ru.story_deck_suit_discovery).toBe("Находка");
    expect(ru.story_deck_suit_mystery).toBe("Тайна");
    expect(ru.story_deck_suit_change).toBe("Перемена");
    expect(en.story_deck_title).toBe("Twist deck");
    expect(en.story_deck_call_director_short).toBe("Refill");
    expect(en.story_deck_call_director_message).toBe("Add new cards to the twist deck.");
    expect(en.story_deck_empty_title).toBe("No cards in the deck yet");
    expect(en.story_deck_empty_call).toBe("Ask the director to assemble the deck");
  });
});
