/**
 * StoryCardDialog (DIRECTOR_DECK_CALENDAR_PLAN DK-17b) — unified single card
 * surface across `proposal`, `view`, `new`, and `draw`, on both desktop
 * (`Modal` without secondary `modalPanelCls` chrome) and phone (`BottomSheet`
 * `appearance="card"` with dirty-draft interception and top-layer `Escape`
 * ordering).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import { useState } from "react";
import type { StoryDeck } from "@vibe-tavern/api-contracts";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import en from "../../../i18n/locales/en.json";
import ru from "../../../i18n/locales/ru.json";
import { useStoryCardStyleStore, STORY_CARD_STYLE_STORAGE_KEY } from "../../../stores/story-card-style-store.js";
import { useStoryCurtainTabStore } from "../../../stores/story-curtain-tab-store.js";

useDomEnv();
const { fireEvent, render, waitFor, within } = await import("@testing-library/react");

installI18nContextSeam();

let StoryCardDialog: typeof import("./StoryCardDialog.js").StoryCardDialog;
let StoryDeckView: typeof import("./StoryDeckView.js").StoryDeckView;
let getTopmostOverlayPortal: typeof import("../modal-helpers.js").getTopmostOverlayPortal;
beforeAll(async () => {
  StoryCardDialog = (await import("./StoryCardDialog.js")).StoryCardDialog;
  StoryDeckView = (await import("./StoryDeckView.js")).StoryDeckView;
  getTopmostOverlayPortal = (await import("../modal-helpers.js")).getTopmostOverlayPortal;
});

type StoryCardDialogRequest = import("./StoryCardDialog.js").StoryCardDialogRequest;

function DialogHarness({
  chatId,
  branchId,
  locked,
  request,
}: {
  chatId: string;
  branchId: string;
  locked: boolean;
  request: StoryCardDialogRequest;
}) {
  const [current, setCurrent] = useState<StoryCardDialogRequest | null>(request);
  return (
    <StoryCardDialog
      chatId={chatId}
      branchId={branchId}
      locked={locked}
      request={current}
      onClose={() => setCurrent(null)}
    />
  );
}

// ── Fixtures & network seam ──────────────────────────────────────────────────

const DECK: StoryDeck = {
  cards: [
    { id: "c1", suit: "threat", title: "Vet visit", body: "The neighbor already rings the doorbell." },
    { id: "c2", suit: "mystery", title: "Purring at 3 a.m.", body: "For a moment he is a cat again." },
    { id: "c3", suit: "change", title: "Storm and darkness", body: "The power dies." },
  ],
};
const EMPTY_DECK: StoryDeck = { cards: [] };

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const decksByBranch = new Map<string, StoryDeck>();
const originalFetch = globalThis.fetch;
let capturedPutDeck: unknown = null;
let playCalls: Array<{ cardId: string; body: unknown }> = [];
let playResponses: Array<{ status: number; body: unknown }> = [];
let deckDelayPromise: Promise<void> | null = null;

function installFetch(): void {
  globalThis.fetch = testFetch(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.includes("/deck") && method === "GET") {
      if (deckDelayPromise !== null) await deckDelayPromise;
      const branchId = url.split("/branches/")[1]?.split("/")[0] ?? "";
      return json({ deck: decksByBranch.get(branchId) ?? EMPTY_DECK });
    }
    if (url.includes("/deck") && method === "PUT") {
      capturedPutDeck = JSON.parse(String(init?.body));
      return json(capturedPutDeck);
    }
    if (url.includes("/play") && method === "POST") {
      playCalls.push({
        cardId: url.split("/deck/")[1]?.split("/")[0] ?? "",
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      const next = playResponses.shift();
      return next !== undefined ? json(next.body, next.status) : json({ deck: EMPTY_DECK, event: {} }, 200);
    }
    return json({});
  });
}

const MOBILE_QUERY = "(max-width: 768px)";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
let realMatchMedia: typeof window.matchMedia | undefined;
let hadMatchMedia = false;

function stubMedia(options: { mobile?: boolean; reduced?: boolean } = {}): void {
  const mobile = options.mobile ?? false;
  const reduced = options.reduced ?? false;
  window.matchMedia = (query: string): MediaQueryList => ({
    matches: (mobile && query === MOBILE_QUERY) || (reduced && query === REDUCED_MOTION_QUERY),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
}

const originalHitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
function restoreHitTest() {
  if (originalHitTest) Object.defineProperty(document, "elementFromPoint", originalHitTest);
  else Reflect.deleteProperty(document, "elementFromPoint");
}

beforeEach(() => {
  decksByBranch.clear();
  capturedPutDeck = null;
  playCalls = [];
  playResponses = [];
  deckDelayPromise = null;
  installFetch();
  useStoryCurtainTabStore.setState({ tabsByChat: {} });
  window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  useStoryCardStyleStore.setState({ style: "playing" });
  hadMatchMedia = typeof window.matchMedia === "function";
  realMatchMedia = window.matchMedia;
  stubMedia();
  restoreHitTest();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  deckDelayPromise = null;
  window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  useStoryCardStyleStore.setState({ style: "playing" });
  if (hadMatchMedia && realMatchMedia !== undefined) window.matchMedia = realMatchMedia;
  else Reflect.deleteProperty(window, "matchMedia");
  restoreHitTest();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  window.localStorage.removeItem(STORY_CARD_STYLE_STORAGE_KEY);
  useStoryCardStyleStore.setState({ style: "playing" });
  if (hadMatchMedia && realMatchMedia !== undefined) window.matchMedia = realMatchMedia;
  else Reflect.deleteProperty(window, "matchMedia");
  restoreHitTest();
});

async function pickSuitFromDropdown(view: ReturnType<typeof render>, suit: StoryDeck["cards"][number]["suit"]) {
  fireEvent.click(view.getByTestId("story-card-suit-select"));
  const option = await waitFor(() => view.getByText(`story_deck_suit_${suit}`));
  fireEvent.click(option);
}

// ── Single card surface chrome & alignment ──────────────────────────────────

describe("StoryCardDialog — single card surface (DK-17b)", () => {
  it("view renders only the painted card surface (no modalPanelCls double frame, no external footer) across #2 and #3", async () => {
    decksByBranch.set("dk17b-b1", DECK);
    const view = render(
      <DialogHarness chatId="dk17b-chat-1" branchId="dk17b-b1" locked={false} request={{ kind: "card", cardId: "c1" }} />,
    );
    const dialog = await waitFor(() => view.getByTestId("story-card-dialog"));
    await waitFor(() => expect(view.getByTestId("story-card").getAttribute("data-card-id")).toBe("c1"));

    // No secondary modalPanelCls / glass-blur-under wrapper around the card.
    expect(document.querySelector(".glass-blur-under")).toBeNull();
    expect(dialog.className).toContain("w-[440px]");
    expect(dialog.querySelector("h2")).toBeNull();

    const face = within(dialog).getByTestId("story-card");
    expect(face.getAttribute("data-card-style")).toBe("playing");
    expect(face.className).toContain("bg-[#f4efe2]");

    // Centered title with symmetric right-pencil clearance; left-aligned unclipped body prose.
    const title = within(face).getByTestId("story-card-dialog-title");
    expect(title.className).toContain("text-center");
    expect(title.parentElement?.className).toContain("px-9");
    const body = within(face).getByTestId("story-card-dialog-body");
    expect(body.className).toContain("text-left");
    expect(body.className).not.toContain("line-clamp");

    // Borderless Play trigger sits inside the card frame; corner close has no bare title=.
    const play = within(face).getByTestId("story-card-dialog-play");
    expect(play.className).toContain("border-0");
    expect(play.className).toContain("bg-transparent");
    expect(play.textContent).toContain("story_deck_play_next_reply");
    expect(play.getAttribute("title")).toBeNull();
    expect(within(face).getByTestId("story-card-dialog-play-to-plan")).toBeDefined();

    const closeBtn = within(face).getByTestId("story-card-dialog-close");
    expect(closeBtn.getAttribute("title")).toBeNull();
    expect(closeBtn.getAttribute("aria-label")).toBe("story_deck_dialog_close");

    // Inline pencils reveal on hover/focus-within on md+ and stay visible on phone.
    const titlePencil = within(face).getByTestId("story-card-edit-title-btn");
    expect(titlePencil.className).toContain("opacity-100");
    expect(titlePencil.className).toContain("md:opacity-0");
    expect(titlePencil.className).toContain("md:group-hover:opacity-100");
    expect(titlePencil.className).toContain("md:group-focus-within:opacity-100");
    expect(titlePencil.getAttribute("title")).toBeNull();

    view.unmount();

    // Verify #3 engraved style on the same unified card surface.
    useStoryCardStyleStore.getState().setStyle("engraved");
    const engravedView = render(
      <DialogHarness chatId="dk17b-chat-1b" branchId="dk17b-b1" locked={false} request={{ kind: "card", cardId: "c1" }} />,
    );
    await waitFor(() => expect(engravedView.getByTestId("story-card").getAttribute("data-card-id")).toBe("c1"));
    expect(engravedView.getByTestId("story-card").getAttribute("data-card-style")).toBe("engraved");
    expect(engravedView.getByTestId("story-card").className).toContain("bg-[#1c252b]");
    expect(engravedView.getByTestId("story-card-suit-engraving").getAttribute("data-suit")).toBe("threat");
  });

  it("locked (DR-12): disables play, suit selector, inline pencils, and remove while corner close stays live", async () => {
    decksByBranch.set("dk17b-b2", DECK);
    const view = render(
      <DialogHarness chatId="dk17b-chat-2" branchId="dk17b-b2" locked={true} request={{ kind: "card", cardId: "c1" }} />,
    );
    await waitFor(() => expect(view.getByTestId("story-card").getAttribute("data-card-id")).toBe("c1"));

    expect(view.getByTestId("story-card-dialog-play").getAttribute("disabled")).toBe("");
    expect(view.getByTestId("story-card-suit-select").getAttribute("disabled")).toBe("");
    expect(view.getByTestId("story-card-edit-title-btn").getAttribute("disabled")).toBe("");
    expect(view.getByTestId("story-card-edit-body-btn").getAttribute("disabled")).toBe("");
    expect(view.getByTestId("story-card-dialog-remove").getAttribute("disabled")).toBe("");
    expect(view.getByTestId("story-card-dialog-close").getAttribute("disabled")).toBeNull();

    fireEvent.click(view.getByTestId("story-card-dialog-close"));
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
  });
});

// ── Proposal read-only preview ──────────────────────────────────────────────

describe("StoryCardDialog — proposal read-only preview (DK-17b)", () => {
  const PROPOSAL_CARD = {
    id: "prop-1",
    suit: "discovery" as const,
    title: "Hidden attic ledger",
    body: "Full proposal description line 1.\n\nFull proposal description line 2.",
  };

  it("desktop: shows full text in ScrollArea, corner close, and read-only note; hides suit picker, pencils, play, and delete", async () => {
    const view = render(
      <DialogHarness
        chatId="dk17b-prop-1"
        branchId="dk17b-prop-b1"
        locked={false}
        request={{ kind: "proposal", card: PROPOSAL_CARD }}
      />,
    );
    const dialog = await waitFor(() => view.getByTestId("story-card-dialog"));
    expect(within(dialog).getByTestId("story-card-dialog-title").textContent).toBe(PROPOSAL_CARD.title);
    expect(within(dialog).getByTestId("story-card-dialog-body").textContent).toBe(PROPOSAL_CARD.body);
    expect(within(dialog).getByTestId("story-card-proposal-note").textContent).toBe(
      "story_deck_proposal_read_only_note",
    );

    expect(within(dialog).queryByTestId("story-card-suit-select")).toBeNull();
    expect(within(dialog).queryByTestId("story-card-edit-title-btn")).toBeNull();
    expect(within(dialog).queryByTestId("story-card-edit-body-btn")).toBeNull();
    expect(within(dialog).queryByTestId("story-card-dialog-play")).toBeNull();
    expect(within(dialog).queryByTestId("story-card-dialog-remove")).toBeNull();
    expect(within(dialog).queryByTestId("story-card-dialog-save")).toBeNull();

    fireEvent.click(within(dialog).getByTestId("story-card-dialog-close"));
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
  });

  it("phone: opens in card-only BottomSheet without outer .glass-blur frame and closes via corner close", async () => {
    stubMedia({ mobile: true });
    const view = render(
      <DialogHarness
        chatId="dk17b-prop-2"
        branchId="dk17b-prop-b2"
        locked={false}
        request={{ kind: "proposal", card: PROPOSAL_CARD }}
      />,
    );
    const dialog = await waitFor(() => view.getByTestId("story-card-dialog"));
    expect(document.querySelector('[data-sheet-appearance="card"]')).not.toBeNull();
    expect(document.querySelector(".glass-blur")).toBeNull();
    expect(within(dialog).getByTestId("story-card-proposal-note")).toBeDefined();
    fireEvent.click(within(dialog).getByTestId("story-card-dialog-close"));
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
  });
});

// ── Inline editing, unified draft across suit/title/body, save-in-place ───────

describe("StoryCardDialog — inline editing & single draft (DK-17b)", () => {
  it("keeps one draft across suit DropdownSelect, title TextInput, and body AutoTextarea; guards unsaved play; stays open in view after save", async () => {
    decksByBranch.set("dk17b-b3", DECK);
    const view = render(
      <DialogHarness chatId="dk17b-chat-3" branchId="dk17b-b3" locked={false} request={{ kind: "card", cardId: "c1" }} />,
    );
    await waitFor(() => expect(view.getByTestId("story-card").getAttribute("data-card-id")).toBe("c1"));

    // Edit title only (body stays static); draft updates.
    fireEvent.click(view.getByTestId("story-card-edit-title-btn"));
    const titleInput = view.getByLabelText("story_deck_field_title") as HTMLInputElement;
    expect(titleInput.value).toBe("Vet visit");
    expect(view.queryByLabelText("story_deck_field_body")).toBeNull();
    fireEvent.change(titleInput, { target: { value: "Vet visit, postponed" } });

    // Play immediately shows explicit save-first guard while dirty.
    const guardedPlay = view.getByTestId("story-card-dialog-play");
    expect(guardedPlay.getAttribute("disabled")).toBe("");
    expect(guardedPlay.textContent).toContain("story_deck_dialog_save_first");

    // Open body inline editor and change body; switch suit via compact DropdownSelect:
    // the single draft retains both edited title and edited body.
    fireEvent.click(view.getByTestId("story-card-edit-body-btn"));
    const bodyInput = view.getByLabelText("story_deck_field_body") as HTMLTextAreaElement;
    fireEvent.change(bodyInput, { target: { value: "Midnight call from the clinic." } });
    await pickSuitFromDropdown(view, "change");

    expect(view.getByTestId("story-card-dialog-title").textContent).toBe("Vet visit, postponed");
    expect((view.getByLabelText("story_deck_field_body") as HTMLTextAreaElement).value).toBe(
      "Midnight call from the clinic.",
    );
    expect(view.getByTestId("story-card").getAttribute("data-suit")).toBe("change");

    // Re-opening title editor confirms the draft input value is preserved, then finish back to static preview.
    fireEvent.click(view.getByTestId("story-card-edit-title-btn"));
    expect((view.getByLabelText("story_deck_field_title") as HTMLInputElement).value).toBe("Vet visit, postponed");
    fireEvent.click(view.getByTestId("story-card-finish-title-btn"));
    expect(view.queryByLabelText("story_deck_field_title")).toBeNull();
    expect(view.getByTestId("story-card-dialog-title").textContent).toBe("Vet visit, postponed");

    fireEvent.click(view.getByTestId("story-card-dialog-save"));
    await waitFor(() => expect(capturedPutDeck).not.toBeNull());
    expect((capturedPutDeck as { deck: StoryDeck }).deck.cards[0]).toEqual({
      id: "c1",
      suit: "change",
      title: "Vet visit, postponed",
      body: "Midnight call from the clinic.",
    });

    // Card stays open in `view` after saving, Save/Discard disappear, and Play unlocks!
    await waitFor(() => expect(view.queryByTestId("story-card-dialog-save")).toBeNull());
    expect(view.queryByTestId("story-card-dialog-discard")).toBeNull();
    expect(view.getByTestId("story-card-dialog")).toBeDefined();
    expect(view.getByTestId("story-card-dialog-play").getAttribute("disabled")).toBeNull();
    expect(view.getByTestId("story-card-dialog-play").textContent).toContain("story_deck_play_next_reply");
  });

  it("inline discard button reverts edits through DestructiveConfirmModal without closing the card", async () => {
    decksByBranch.set("dk17b-b4", DECK);
    const view = render(
      <DialogHarness chatId="dk17b-chat-4" branchId="dk17b-b4" locked={false} request={{ kind: "card", cardId: "c1" }} />,
    );
    await waitFor(() => expect(view.getByTestId("story-card").getAttribute("data-card-id")).toBe("c1"));

    fireEvent.click(view.getByTestId("story-card-edit-title-btn"));
    fireEvent.change(view.getByLabelText("story_deck_field_title"), { target: { value: "Temporary title" } });
    fireEvent.click(view.getByTestId("story-card-dialog-discard"));

    await waitFor(() => view.getByText("story_deck_dialog_discard_title"));
    expect(view.getByText("story_deck_dialog_discard_inline_body")).toBeDefined();

    // Cancel keeps the edits.
    fireEvent.click(view.getByRole("button", { name: "cancel" }));
    expect((view.getByLabelText("story_deck_field_title") as HTMLInputElement).value).toBe("Temporary title");

    // Confirm resets back to the saved card in `view`.
    fireEvent.click(view.getByTestId("story-card-dialog-discard"));
    await waitFor(() => view.getByText("story_deck_dialog_discard_title"));
    fireEvent.click(view.getByRole("button", { name: "story_deck_dialog_discard_confirm" }));
    await waitFor(() => expect(view.queryByTestId("story-card-dialog-save")).toBeNull());
    expect(view.getByTestId("story-card-dialog-title").textContent).toBe("Vet visit");
    expect(view.getByTestId("story-card-dialog-play").getAttribute("disabled")).toBeNull();
  });

  it("Save disables on whitespace-only title", async () => {
    decksByBranch.set("dk17b-b5", DECK);
    const view = render(
      <DialogHarness chatId="dk17b-chat-5" branchId="dk17b-b5" locked={false} request={{ kind: "card", cardId: "c1" }} />,
    );
    await waitFor(() => expect(view.getByTestId("story-card").getAttribute("data-card-id")).toBe("c1"));
    fireEvent.click(view.getByTestId("story-card-edit-title-btn"));
    fireEvent.change(view.getByLabelText("story_deck_field_title"), { target: { value: "   " } });
    expect(view.getByTestId("story-card-dialog-save").getAttribute("disabled")).toBe("");
  });
});

// ── New card → stays open in view & can be played ─────────────────────────────

describe("StoryCardDialog — new card (DK-17b)", () => {
  it("starts empty and editable, guards play until saved, then transitions into view and allows Play", async () => {
    decksByBranch.set("dk17b-b6", DECK);
    playResponses = [
      { status: 200, body: { deck: DECK, event: { id: "ev_new", title: "A note in the jacket", body: "", status: "active" } } },
    ];
    const view = render(
      <DialogHarness chatId="dk17b-chat-6" branchId="dk17b-b6" locked={false} request={{ kind: "new" }} />,
    );
    await waitFor(() => view.getByTestId("story-card-dialog"));

    const titleInput = view.getByLabelText("story_deck_field_title") as HTMLInputElement;
    const bodyInput = view.getByLabelText("story_deck_field_body") as HTMLTextAreaElement;
    expect(titleInput.value).toBe("");
    expect(bodyInput.value).toBe("");
    expect(view.getByText("story_deck_field_body_hint")).toBeDefined();
    expect(view.getByTestId("story-card-dialog-save").getAttribute("disabled")).toBe("");

    // Unsaved new card disables Play with explicit save-first label.
    const initialPlay = view.getByTestId("story-card-dialog-play");
    expect(initialPlay.getAttribute("disabled")).toBe("");
    expect(initialPlay.textContent).toContain("story_deck_dialog_save_first");

    // Fill title + body and pick suit.
    fireEvent.change(titleInput, { target: { value: "A note in the jacket" } });
    fireEvent.change(bodyInput, { target: { value: "Noa finds a cat-food note." } });
    await pickSuitFromDropdown(view, "discovery");
    expect(view.getByTestId("story-card-dialog-save").getAttribute("disabled")).toBeNull();

    // Update branch GET mock before Save resolves so cache sync reflects the saved card.
    fireEvent.click(view.getByTestId("story-card-dialog-save"));
    await waitFor(() => expect(capturedPutDeck).not.toBeNull());
    const putDeck = (capturedPutDeck as { deck: StoryDeck }).deck;
    expect(putDeck.cards).toHaveLength(4);
    const created = putDeck.cards[3]!;
    expect(created.id.startsWith("card_")).toBe(true);
    expect(created.suit).toBe("discovery");
    expect(created.title).toBe("A note in the jacket");

    // Card stays open in `view` and now allows immediate Play.
    await waitFor(() => expect(view.queryByTestId("story-card-dialog-save")).toBeNull());
    expect(view.getByTestId("story-card").getAttribute("data-card-id")).toBe(created.id);
    expect(view.getByTestId("story-card-dialog-title").textContent).toBe("A note in the jacket");
    expect(view.getByTestId("story-card-dialog-remove")).toBeDefined();

    const playBtn = view.getByTestId("story-card-dialog-play");
    expect(playBtn.getAttribute("disabled")).toBeNull();
    expect(playBtn.textContent).toContain("story_deck_play_next_reply");
    // Secondary "to story plan" action promotes the newly saved card via POST /play.
    fireEvent.click(view.getByTestId("story-card-dialog-play-to-plan"));
    await waitFor(() => expect(playCalls).toHaveLength(1));
    expect(playCalls[0]!.cardId).toBe(created.id);
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
  });
});

// ── Play (next-reply staging + to-plan 409) & Tarot surfaces ────────────────

describe("StoryCardDialog — play & consolidated 409/remove confirms (DK-17b / Wave 5)", () => {
  it("desktop view primary emblem stages & unstages event card for next reply via PUT /deck without POST /play", async () => {
    decksByBranch.set("dk17b-b7-stage", DECK);
    const view = render(
      <DialogHarness chatId="dk17b-chat-7-stage" branchId="dk17b-b7-stage" locked={false} request={{ kind: "card", cardId: "c1" }} />,
    );
    await waitFor(() => expect(view.getByTestId("story-card").getAttribute("data-card-id")).toBe("c1"));
    fireEvent.click(view.getByTestId("story-card-dialog-play"));
    await waitFor(() => expect(capturedPutDeck).not.toBeNull());
    const stagedDeck = (capturedPutDeck as { deck: StoryDeck }).deck;
    expect(stagedDeck.staged).toEqual([
      { kind: "event", id: "c1", suit: "threat", title: "Vet visit", body: "The neighbor already rings the doorbell." },
    ]);
    expect(stagedDeck.stagedRevision).toBe(1);
    expect(playCalls).toHaveLength(0);
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
  });

  it("desktop view secondary play-to-plan success: POSTs {}, switches curtain to events, closes", async () => {
    decksByBranch.set("dk17b-b7", DECK);
    playResponses = [
      { status: 200, body: { deck: { cards: DECK.cards.slice(1) }, event: { id: "t1", title: "Vet visit", body: "", status: "active" } } },
    ];
    const view = render(
      <DialogHarness chatId="dk17b-chat-7" branchId="dk17b-b7" locked={false} request={{ kind: "card", cardId: "c1" }} />,
    );
    await waitFor(() => expect(view.getByTestId("story-card").getAttribute("data-card-id")).toBe("c1"));
    fireEvent.click(view.getByTestId("story-card-dialog-play-to-plan"));
    await waitFor(() => expect(playCalls).toHaveLength(1));
    expect(playCalls[0]).toEqual({ cardId: "c1", body: {} });
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
    expect(useStoryCurtainTabStore.getState().tabsByChat["dk17b-chat-7"]).toBe("events");
  });

  it("phone draw 409 confirm retries with replaceForeignGoals:true and Escape closes confirm first", async () => {
    stubMedia({ mobile: true, reduced: true });
    decksByBranch.set("dk17b-b8", DECK);
    playResponses = [
      {
        status: 409,
        body: { error: { kind: "Conflict", message: "conflict", details: { code: "story_deck_foreign_goals", foreignGoalCount: 2 } } },
      },
      {
        status: 409,
        body: { error: { kind: "Conflict", message: "conflict", details: { code: "story_deck_foreign_goals", foreignGoalCount: 2 } } },
      },
      {
        status: 200,
        body: { deck: { cards: [] }, event: { id: "t2", title: "Played", body: "", status: "active" } },
      },
    ];
    const view = render(
      <DialogHarness chatId="dk17b-chat-8" branchId="dk17b-b8" locked={false} request={{ kind: "draw" }} />,
    );
    await waitFor(() => expect(view.getByTestId("story-card-draw-flip").getAttribute("data-flipped")).toBe("true"));
    const drawnCardId = view.getByTestId("story-card").getAttribute("data-card-id")!;
    fireEvent.click(view.getByTestId("story-card-dialog-play-to-plan"));

    await waitFor(() => view.getByText("story_deck_play_confirm_title"));
    // Top-layer Escape closes only the 409 confirm modal, keeping the drawn card open.
    const modalPortal = document.querySelector<HTMLElement>('[data-overlay-portal="modal"]');
    expect(getTopmostOverlayPortal()).toBe(modalPortal);
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(view.queryByText("story_deck_play_confirm_title")).toBeNull());
    expect(view.getByTestId("story-card").getAttribute("data-card-id")).toBe(drawnCardId);

    // Retry from confirm button works identically on phone draw.
    fireEvent.click(view.getByTestId("story-card-dialog-play-to-plan"));
    await waitFor(() => view.getByText("story_deck_play_confirm_body"));
    fireEvent.click(view.getByRole("button", { name: "story_deck_dialog_play" }));
    await waitFor(() => expect(playCalls).toHaveLength(3));
    expect(playCalls[2]).toEqual({ cardId: drawnCardId, body: { replaceForeignGoals: true } });
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
  });

  it("Tarot card surface supports view/rename/stage, custom card creation, and read-only proposal preview (DK-22b)", async () => {
    decksByBranch.set("dk22b-tarot", {
      cards: [],
      activeMode: "tarot",
      tarot: {
        initialized: true,
        preset: "major22",
        drawCount: 3,
        cards: [{ id: "t1", name: "The Tower", catalogKey: "major-16-tower" }],
      },
    });
    const view = render(
      <DialogHarness chatId="dk22b-chat-t1" branchId="dk22b-tarot" locked={false} request={{ kind: "tarot-card", cardId: "t1" }} />,
    );
    await waitFor(() => expect(view.getByTestId("story-tarot-card-dialog-surface").getAttribute("data-card-id")).toBe("t1"));
    expect(view.getByTestId("story-card-dialog-title").textContent).toBe("The Tower");

    // Inline rename saves via PUT /deck and keeps card open.
    fireEvent.click(view.getByTestId("story-card-edit-title-btn"));
    fireEvent.change(view.getByLabelText("story_tarot_name_placeholder"), { target: { value: "The Shattered Spire" } });
    fireEvent.click(view.getByTestId("story-card-dialog-save"));
    await waitFor(() => expect(capturedPutDeck).not.toBeNull());
    expect((capturedPutDeck as { deck: StoryDeck }).deck.tarot?.cards[0]?.name).toBe("The Shattered Spire");

    // Primary Tarot button stages the card onto next reply and closes.
    capturedPutDeck = null;
    fireEvent.click(view.getByTestId("story-card-dialog-play"));
    await waitFor(() => expect(capturedPutDeck).not.toBeNull());
    expect((capturedPutDeck as { deck: StoryDeck }).deck.staged).toEqual([
      { kind: "tarot", id: "t1", name: "The Shattered Spire", catalogKey: "major-16-tower" },
    ]);
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
    view.unmount();

    // Proposal read-only preview renders engraving + read-only note without edit/play controls.
    const propView = render(
      <DialogHarness
        chatId="dk22b-chat-t2"
        branchId="dk22b-tarot"
        locked={false}
        request={{ kind: "tarot-proposal", card: { id: "tp1", name: "The Lantern" } }}
      />,
    );
    await waitFor(() => propView.getByTestId("story-tarot-card-dialog-surface"));
    expect(propView.getByTestId("story-card-dialog-title").textContent).toBe("The Lantern");
    expect(propView.getByTestId("story-card-proposal-note")).toBeDefined();
    expect(propView.queryByTestId("story-card-dialog-play")).toBeNull();
    expect(propView.queryByTestId("story-card-edit-title-btn")).toBeNull();
  });

  it("phone remove DestructiveConfirmModal works above BottomSheet", async () => {
    stubMedia({ mobile: true });
    decksByBranch.set("dk17b-b9", DECK);
    const view = render(
      <DialogHarness chatId="dk17b-chat-9" branchId="dk17b-b9" locked={false} request={{ kind: "card", cardId: "c2" }} />,
    );
    await waitFor(() => expect(view.getByTestId("story-card").getAttribute("data-card-id")).toBe("c2"));
    expect(document.querySelector('[data-sheet-appearance="card"]')).not.toBeNull();
    expect(document.querySelector(".glass-blur")).toBeNull();

    fireEvent.click(view.getByTestId("story-card-dialog-remove"));
    await waitFor(() => view.getByText("story_deck_dialog_remove_title"));

    // Escape dismisses only the delete confirm, preserving the sheet.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(view.queryByText("story_deck_dialog_remove_title")).toBeNull());
    expect(view.getByTestId("story-card").getAttribute("data-card-id")).toBe("c2");

    // Confirm remove PUTs the filtered deck and closes.
    fireEvent.click(view.getByTestId("story-card-dialog-remove"));
    await waitFor(() => view.getByText("story_deck_dialog_remove_title"));
    fireEvent.click(view.getByRole("button", { name: "story_deck_dialog_remove" }));
    await waitFor(() => expect(capturedPutDeck).not.toBeNull());
    expect((capturedPutDeck as { deck: StoryDeck }).deck.cards.map((c) => c.id)).toEqual(["c1", "c3"]);
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
  });
});

// ── Dirty-close protection across desktop Modal & phone BottomSheet ──────────

describe("StoryCardDialog — dirty-close ConfirmCloseModal & Escape ordering (DK-17b)", () => {
  it("desktop: closing dirty edit opens ConfirmCloseModal; keep_editing preserves draft; close_without_saving closes", async () => {
    decksByBranch.set("dk17b-b10", DECK);
    const view = render(
      <DialogHarness chatId="dk17b-chat-10" branchId="dk17b-b10" locked={false} request={{ kind: "card", cardId: "c1" }} />,
    );
    await waitFor(() => expect(view.getByTestId("story-card").getAttribute("data-card-id")).toBe("c1"));
    fireEvent.click(view.getByTestId("story-card-edit-title-btn"));
    fireEvent.change(view.getByLabelText("story_deck_field_title"), { target: { value: "Unsaved edit" } });

    fireEvent.click(view.getByTestId("story-card-dialog-close"));
    await waitFor(() => view.getByText("unsaved_changes_title"));

    // Escape dismisses only ConfirmCloseModal, preserving the edited card and draft.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(view.queryByText("unsaved_changes_title")).toBeNull());
    expect((view.getByLabelText("story_deck_field_title") as HTMLInputElement).value).toBe("Unsaved edit");

    // Second Escape re-triggers ConfirmCloseModal; confirm discards and closes.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => view.getByText("unsaved_changes_title"));
    fireEvent.click(view.getByRole("button", { name: "close_without_saving" }));
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
  });

  it("phone new card: backdrop tap & downward swipe intercept dirty draft via ConfirmCloseModal", async () => {
    stubMedia({ mobile: true });
    decksByBranch.set("dk17b-b11", DECK);
    const view = render(
      <DialogHarness chatId="dk17b-chat-11" branchId="dk17b-b11" locked={false} request={{ kind: "new" }} />,
    );
    await waitFor(() => view.getByTestId("story-card-dialog"));
    const titleInput = view.getByLabelText("story_deck_field_title") as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "Phone dirty draft" } });

    // 1. Backdrop tap intercepts dismissal via ConfirmCloseModal.
    const scrim = document.querySelector<HTMLElement>(".inset-0")!;
    fireEvent.pointerDown(scrim);
    fireEvent.click(scrim);
    await waitFor(() => view.getByText("unsaved_changes_title"));
    expect((view.getByLabelText("story_deck_field_title") as HTMLInputElement).value).toBe("Phone dirty draft");
    fireEvent.click(view.getByRole("button", { name: "keep_editing" }));
    await waitFor(() => expect(view.queryByText("unsaved_changes_title")).toBeNull());

    // 2. Downward swipe intercepts dismissal via ConfirmCloseModal without closing or losing edits.
    const popup = document.querySelector<HTMLElement>('[data-sheet-appearance="card"]')!;
    Object.defineProperties(popup, { offsetHeight: { value: 420 }, offsetWidth: { value: 360 } });
    popup.getBoundingClientRect = () => new DOMRect(0, 260, 360, 420);
    document.elementFromPoint = () => titleInput;
    const touch = (type: string, y: number, time: number) => {
      const point = { identifier: 0, clientX: 50, clientY: y, target: titleInput };
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        touches: { value: type === "touchend" ? [] : [point] },
        changedTouches: { value: [point] },
        timeStamp: { value: time },
      });
      fireEvent(titleInput, event);
    };
    touch("touchstart", 400, 100);
    touch("touchmove", 408, 120);
    touch("touchmove", 620, 200);
    touch("touchend", 620, 250);

    await waitFor(() => view.getByText("unsaved_changes_title"));
    expect((view.getByLabelText("story_deck_field_title") as HTMLInputElement).value).toBe("Phone dirty draft");
    fireEvent.click(view.getByRole("button", { name: "close_without_saving" }));
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
  });
});

// ── Draw flip, reduced motion, and R19 ready-state lock ─────────────────────

describe("StoryCardDialog — draw & R19 ready-state lock (DK-17b)", () => {
  it("opens face-down, holds back while deck GET is pending (R19), then flips at ~450ms", async () => {
    let resolveDeck!: () => void;
    deckDelayPromise = new Promise<void>((resolve) => {
      resolveDeck = resolve;
    });
    decksByBranch.set("dk17b-b12", DECK);
    const view = render(
      <DialogHarness chatId="dk17b-chat-12" branchId="dk17b-b12" locked={false} request={{ kind: "draw" }} />,
    );
    await waitFor(() => view.getByTestId("story-card-dialog"));
    expect(view.getByTestId("story-card-back")).toBeDefined();
    expect(view.queryByTestId("story-card")).toBeNull();
    expect(view.getByTestId("story-card-draw-flip").getAttribute("data-flipped")).toBe("false");
    // Corner close is already reachable on the card back.
    expect(view.getByTestId("story-card-dialog-close")).toBeDefined();

    // Release the deck load → flip executes after 450ms.
    resolveDeck();
    await waitFor(() => expect(view.getByTestId("story-card-draw-flip").getAttribute("data-flipped")).toBe("true"), {
      timeout: 2000,
    });
    const face = await waitFor(() => view.getByTestId("story-card"));
    expect(DECK.cards.some((card) => card.id === face.getAttribute("data-card-id"))).toBe(true);
    expect(view.getByTestId("story-card-dialog-return")).toBeDefined();
    expect(view.getByTestId("story-card-dialog-play")).toBeDefined();
  });

  it("reduced motion: flips immediately once deck resolves", async () => {
    stubMedia({ reduced: true });
    decksByBranch.set("dk17b-b13", DECK);
    const view = render(
      <DialogHarness chatId="dk17b-chat-13" branchId="dk17b-b13" locked={false} request={{ kind: "draw" }} />,
    );
    await waitFor(() => expect(view.getByTestId("story-card-draw-flip").getAttribute("data-flipped")).toBe("true"));
    await waitFor(() => view.getByTestId("story-card"));
  });
});

// ── Wiring from StoryDeckView & Locale keys ─────────────────────────────────

describe("StoryDeckView → StoryCardDialog wiring & locale canon (DK-17b)", () => {
  it("card face opens view, draw opens face-down, add tile opens editable new card", async () => {
    decksByBranch.set("dk17b-b14", DECK);
    const view = render(<StoryDeckView chatId="dk17b-chat-14" branchId="dk17b-b14" locked={false} />);
    await waitFor(() => expect(view.getAllByTestId("story-card")).toHaveLength(3));

    fireEvent.click(view.getAllByTestId("story-deck-card-open")[0]!);
    const dialog = await waitFor(() => view.getByTestId("story-card-dialog"));
    expect(within(dialog).getByTestId("story-card").getAttribute("data-card-id")).toBe("c1");
    fireEvent.click(within(dialog).getByTestId("story-card-dialog-close"));
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());

    fireEvent.click(view.getByTestId("story-deck-draw"));
    const drawDialog = await waitFor(() => view.getByTestId("story-card-dialog"));
    await waitFor(() => within(drawDialog).getByTestId("story-card-back"));
    fireEvent.click(within(drawDialog).getByTestId("story-card-dialog-close"));
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());

    fireEvent.click(view.getByTestId("story-deck-add-card"));
    await waitFor(() => view.getByTestId("story-card-dialog-save"));
    expect(view.getByLabelText("story_deck_field_title")).toBeDefined();
    fireEvent.click(view.getByTestId("story-card-dialog-close"));
    await waitFor(() => expect(view.queryByTestId("story-card-dialog")).toBeNull());
  });

  it("en.json and ru.json include all DK-17b single-card-surface & proposal keys", () => {
    expect(ru.story_deck_dialog_save_first).toBe("Сначала сохраните карту");
    expect(en.story_deck_dialog_save_first).toBe("Save the card first");
    expect(ru.story_deck_dialog_saved_notice).toBe("Карта сохранена. Её можно разыграть или закрыть.");
    expect(en.story_deck_dialog_saved_notice).toBe("Card saved. You can play or close it.");
    expect(ru.story_deck_proposal_read_only_note).toBe(
      "Просмотр предложения режиссёра — редактирование и розыгрыш станут доступны после сохранения в колоду.",
    );
    expect(en.story_deck_proposal_read_only_note).toBe(
      "Preview from the director's proposal — editing and playing become available after saving to the deck.",
    );
  });

  it("isolates card stacking context and lifts modal/sheet portal anchors above z-auto card layers", async () => {
    decksByBranch.set("dk17b-b15", DECK);
    const desktopView = render(
      <DialogHarness chatId="dk17b-chat-15" branchId="dk17b-b15" locked={false} request={{ kind: "card", cardId: "c1" }} />,
    );
    const card = await waitFor(() => desktopView.getByTestId("story-card"));
    expect(card.className).toContain("isolate");
    const modalPortal = document.body.querySelector<HTMLElement>('[data-overlay-portal="modal"]');
    expect(modalPortal).not.toBeNull();
    expect(modalPortal!.style.zIndex).toBe("1");

    await pickSuitFromDropdown(desktopView, "mystery");
    await waitFor(() => expect(card.getAttribute("data-suit")).toBe("mystery"));
    desktopView.unmount();

    stubMedia({ mobile: true });
    const phoneView = render(
      <DialogHarness chatId="dk17b-chat-15m" branchId="dk17b-b15" locked={false} request={{ kind: "card", cardId: "c1" }} />,
    );
    await waitFor(() => phoneView.getByTestId("story-card"));
    const sheetPortal = document.body.querySelector<HTMLElement>('[data-overlay-portal="bottom-sheet"]');
    expect(sheetPortal).not.toBeNull();
    expect(sheetPortal!.style.zIndex).toBe("1");
  });
});
