/**
 * L1: 1 relative imports; 2 fetch, seeded stores, browser matchMedia/Selection, the
 * written open key and Markdown recordings restored afterEach/afterAll; no
 * registry reset or real locale init; 3 exact DOM/store states and held action
 * callbacks, no sleeps; 4 no OS/file-order assumptions; 5 real RP block/store,
 * Markdown and mobile carousel; shared animation/i18n seams and one strict
 * network adapter (all read-only data hooks run real); 6 actual rendered
 * selections and exact frozen source IDs; 7 no DB/build/provider/network work.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import { brandId, type ChatId, type ChatBranchId } from "@vibe-tavern/domain";
import type { AppMessage } from "../../../api/types.js";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import { installFramerMotionSeam } from "../../../../test/framer-motion-seam.js";
import { installReactMarkdownSeam, seamCalls } from "../../../../test/react-markdown-seam.js";
import { wireBranch, wireCharacter, wireChat, wireMessage, wirePersona, wireVariant } from "../../../../test/wire-fixtures.js";
import { jsonResponse, seedShellStores, shellRouter } from "../../../../test/agent-shell-harness.js";
import { agentOwnerKey } from "../../../lib/agent-host-registry.js";
import { captureSidechatQuoteDestination } from "../../../lib/agent-host-navigation.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { useChatStore } from "../../../stores/chat-store.js";
import { useBootstrapStore } from "../../../stores/api-actions/bootstrap-actions.js";
import { useProviderDataStore } from "../../../stores/provider-data-store.js";
import { useSidechatQuoteStore } from "../../../stores/sidechat-quote-store.js";
import { SIDECHAT_OPEN_KEY_PREFIX, useSidechatOpenStore } from "../../../stores/sidechat-open-store.js";
import { useSidechatMobileStore } from "../../../stores/sidechat-mobile-store.js";
import { useNavigationStore } from "../../../stores/navigation-store.js";
import { useSidechatVariantAttachmentsStore } from "../../../stores/sidechat-variant-attachments-store.js";

useDomEnv({ failOnNetwork: true });
installI18nContextSeam({ interpolateKeys: ["sidechat_quote_rp_source"] });
installFramerMotionSeam(); installReactMarkdownSeam();
const realFetch = globalThis.fetch;
const requests: string[] = [];
const router = shellRouter({ custom: ({ path, method }) => {
  requests.push(`${method} ${path}`);
  const routePath = path.replace(/^\/null(?=\/api\/)/, "");
  if (method === "GET" && ["/api/tts/profiles/all", "/api/tts/links", "/api/regex/resolve-active"].includes(routePath)) return jsonResponse([]);
  throw new Error(`Unexpected request: ${method} ${path}`);
} });

const originals = { snapshot: useSnapshotStore.getState(), chat: useChatStore.getState(), bootstrap: useBootstrapStore.getState(),
  providers: useProviderDataStore.getState(), quotes: useSidechatQuoteStore.getState(), open: useSidechatOpenStore.getState(),
  mobile: useSidechatMobileStore.getState(), variants: useSidechatVariantAttachmentsStore.getState(), navigation: useNavigationStore.getState() };
const realMatchMedia = window.matchMedia;
let mobile = false;
const chat = wireChat({ id: brandId<ChatId>("chat-1") });
const branch = wireBranch();
const openKey = `${SIDECHAT_OPEN_KEY_PREFIX}${chat.id}`;
const originalOpenValue = localStorage.getItem(openKey);
function restore() {
  globalThis.fetch = realFetch; window.matchMedia = realMatchMedia;
  useSnapshotStore.setState(originals.snapshot, true); useChatStore.setState(originals.chat, true);
  useBootstrapStore.setState(originals.bootstrap, true); useProviderDataStore.setState(originals.providers, true);
  useSidechatOpenStore.setState(originals.open, true); useSidechatMobileStore.setState(originals.mobile, true);
  useSidechatVariantAttachmentsStore.setState(originals.variants, true); useSidechatQuoteStore.setState(originals.quotes, true);
  useNavigationStore.setState(originals.navigation, true);
  if (originalOpenValue === null) localStorage.removeItem(openKey); else localStorage.setItem(openKey, originalOpenValue);
  document.getSelection()?.removeAllRanges(); seamCalls.length = 0;
}
let render: typeof import("@testing-library/react").render;
let act: typeof import("@testing-library/react").act;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let cleanup: typeof import("@testing-library/react").cleanup;
let MessageBlock: typeof import("../MessageBlock.js").MessageBlock;
let TooltipProvider: typeof import("../../shared/Tooltip.js").TooltipProvider;
beforeAll(async () => {
  ({ render, act, fireEvent, cleanup } = await import("@testing-library/react"));
  ({ MessageBlock } = await import("../MessageBlock.js"));
  ({ TooltipProvider } = await import("../../shared/Tooltip.js"));
});
function message(overrides: Partial<AppMessage> = {}) {
  return wireMessage("m1", { content: "Wrong row fallback", selectedVariantIndex: 7, variants: [
    wireVariant("m1", 0, { content: "First hidden variant" }),
    wireVariant("m1", 7, { content: "Alpha **visible** {{char}} tail", isSelected: true }),
  ], ...overrides });
}
function seed(msg: AppMessage = message()) {
  seedShellStores({ activeChat: chat, activeBranch: branch, agentKinds: { "sidechat-ooc": { agentKind: "sidechat-ooc",
    providerProfileId: null, modelName: null, defaultProfileId: null, updatedAt: "", servesChatModes: ["rp"], autoCompactDefault: true } } });
  useSnapshotStore.setState({ character: wireCharacter({ id: "c1", name: "Archer" }), persona: wirePersona({ id: "p1", name: "Player" }),
    messagesById: { [msg.id]: msg }, messageOrder: [msg.id], allCharacters: [] });
  useChatStore.setState({ activeChatId: chat.id, generations: {}, editingMessageId: null, draft: "RP draft stays", messageActionId: null });
}
beforeEach(() => {
  restore(); mobile = false; requests.length = 0; globalThis.fetch = testFetch(router);
  window.matchMedia = (query) => ({ matches: query.includes("max-width") && mobile, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false });
  useSidechatQuoteStore.setState({ scope: null, quotes: [], delivery: null });
  useSidechatOpenStore.setState({ openByChat: {} }); useSidechatMobileStore.setState({ tab: "chat" });
  useSidechatVariantAttachmentsStore.setState({ pendingByChatBranch: {} }); seed();
});
afterEach(async () => { await act(async () => {}); cleanup(); act(restore); });
afterAll(restore);
function show(isLast = true) {
  return render(<TooltipProvider><MessageBlock messageId="m1" index={0} isFirstAssistant={false} isLast={isLast} prevRole={null} /></TooltipProvider>);
}
function body(root: ParentNode): HTMLElement {
  const node = root.querySelector("[data-quote-body]");
  if (!(node instanceof HTMLElement)) throw new Error("Expected actual selected quote body");
  return node;
}
function select(element: HTMLElement, excerpt: string, event = "selectionchange") {
  const nodes: Text[] = []; const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node instanceof Text) nodes.push(node);
  const full = nodes.map((node) => node.data).join(""); const start = full.indexOf(excerpt);
  if (start < 0) throw new Error(`Excerpt missing from rendered text: ${excerpt.slice(0, 40)}`);
  const at = (offset: number) => {
    for (const node of nodes) { if (offset <= node.length) return { node, offset }; offset -= node.length; }
    throw new Error("Invalid rendered offset");
  };
  const from = at(start), to = at(start + excerpt.length); const range = document.createRange();
  range.setStart(from.node, from.offset); range.setEnd(to.node, to.offset);
  const selection = document.getSelection(); if (!selection) throw new Error("Native Selection unavailable");
  act(() => { selection.removeAllRanges(); selection.addRange(range); document.dispatchEvent(new Event(event, { bubbles: true, cancelable: true })); });
  return selection.toString();
}
const quoteButton = (view: ReturnType<typeof show>) => view.getByRole("button", { name: "sidechat_quote_selection" });
async function clickQuote(view: ReturnType<typeof show>) {
  const button = quoteButton(view);
  await act(async () => {
    fireEvent.pointerDown(button); document.getSelection()?.removeAllRanges(); document.dispatchEvent(new Event("selectionchange"));
    fireEvent.click(button);
  });
}

describe("actual selected RP quote source", () => {
  for (const isMobile of [false, true]) it(`captures only rendered nonfirst variant text, opens the hidden destination and leaves Discuss/RP draft alone (${isMobile})`, async () => {
    mobile = isMobile; const view = show();
    const selected = select(body(view.container), "visible Archer");
    expect(selected).toBe("visible Archer"); await clickQuote(view);
    const saved = useSidechatQuoteStore.getState().quotes[0];
    expect(saved?.text).toBe(selected); expect(saved?.label).toBe("Archer · variant 2");
    expect(saved?.source).toEqual({ kind: "rp", chatId: chat.id, branchId: branch.id, messageId: "m1", variantId: "m1-v7" });
    expect(useSidechatOpenStore.getState().openByChat[chat.id]).toBe(true);
    expect(useSidechatMobileStore.getState().tab).toBe("sidechat");
    expect(useSidechatVariantAttachmentsStore.getState().pendingByChatBranch).toEqual({});
    expect(useChatStore.getState().draft).toBe("RP draft stays");
    expect(useSnapshotStore.getState().messagesById.m1?.selectedVariantIndex).toBe(7);
    if (!isMobile) expect(view.container.querySelector('[data-testid="discuss-sidechat-trigger"]')).toBeTruthy();
    else expect(view.getByTestId("mobile-actions-menu-btn")).toBeTruthy();
    expect(requests.every((request) => request.startsWith("GET "))).toBe(true);
    act(() => {
      useSnapshotStore.getState().selectVariant("m1", 0, -1);
      useSnapshotStore.setState({ character: wireCharacter({ id: "c1", name: "Renamed" }) });
    });
    expect(useSidechatQuoteStore.getState().quotes[0]).toBe(saved); expect(saved?.label).toBe("Archer · variant 2");
  });
  for (const event of ["keyup", "touchend"]) it(`native ${event} selections expose the same action without cancelling copy/find/selection`, async () => {
    const view = show(); select(body(view.container), "visible Archer", event);
    const copy = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(copy); expect(copy.defaultPrevented).toBe(false);
    expect(quoteButton(view)).toBeTruthy(); await clickQuote(view);
    expect(useSidechatQuoteStore.getState().quotes[0]?.text).toBe("visible Archer");
  });
  it("rejects hidden carousel neighbors and cross-variant ranges", () => {
    mobile = true; const view = show();
    const hidden = view.container.querySelector('[data-variant-index="0"]');
    if (!(hidden instanceof HTMLElement)) throw new Error("Expected actual hidden carousel neighbor");
    expect(hidden.hasAttribute("inert")).toBe(true); select(hidden, "First hidden variant");
    expect(view.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull();
    const range = document.createRange(); range.setStart(hidden, 0); range.setEnd(body(view.container), 1);
    act(() => { document.getSelection()?.removeAllRanges(); document.getSelection()?.addRange(range); document.dispatchEvent(new Event("selectionchange")); });
    expect(view.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull();
    expect(useSidechatQuoteStore.getState().quotes).toEqual([]);
  });
  it("refuses a source swipe before React/MutationObserver have delivered the invalidation", () => {
    const view = show(); select(body(view.container), "visible Archer"); const old = quoteButton(view);
    act(() => { useSnapshotStore.getState().selectVariant("m1", 0, -1); fireEvent.click(old); });
    expect(useSidechatQuoteStore.getState().quotes).toEqual([]);
    expect(view.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull();
  });
  it("completed history remains quotable while another RP reply streams", async () => {
    const view = show(false);
    act(() => { useChatStore.getState().startGeneration(chat.id, null, undefined, "m2"); });
    select(body(view.container), "visible Archer"); await clickQuote(view);
    expect(useSidechatQuoteStore.getState().quotes[0]?.text).toBe("visible Archer");
  });
  it("editing, unfinished and actual streaming targets are not quote sources", () => {
    seed(message({ state: "pending" })); const view = show();
    expect(view.container.querySelector("[data-quote-body]")).toBeNull(); view.unmount();
    seed(); useChatStore.getState().setEditingMessageId("m1"); const editor = show();
    expect(editor.container.querySelector("[data-quote-body]")).toBeNull(); editor.unmount();
    seed(); useChatStore.getState().startGeneration(chat.id, null, undefined, "m1");
    useChatStore.getState().setStreamingRevealed(chat.id, "Partial unfinished body"); const stream = show();
    expect(stream.container.querySelector("[data-quote-body]")).toBeNull();
    expect(useSidechatQuoteStore.getState().quotes).toEqual([]);
  });
  it("a saved edited body is completed text, while deleted records and non-message roles are not sources", async () => {
    seed(message({ state: "edited" })); const edited = show(); select(body(edited.container), "visible Archer"); await clickQuote(edited);
    expect(useSidechatQuoteStore.getState().quotes[0]?.text).toBe("visible Archer"); edited.unmount();
    for (const overrides of [{ state: "deleted" } as const, { role: "system" } as const, { role: "tool" } as const]) {
      seed(message(overrides)); const view = show(); expect(view.container.querySelector("[data-quote-body]")).toBeNull(); view.unmount();
    }
  });
  it("supports the real persisted user variant with its displayed speaker", async () => {
    seed(message({ role: "user", variants: [wireVariant("m1", 0, { content: "User selected fragment", isSelected: true })], selectedVariantIndex: 0 }));
    const view = show(); select(body(view.container), "selected fragment"); await clickQuote(view);
    expect(useSidechatQuoteStore.getState().quotes[0]?.label).toBe("Player · variant 1");
    expect(useSidechatQuoteStore.getState().quotes[0]?.source).toMatchObject({ variantId: "m1-v0" });
  });
  it("keeps an over-limit selection recoverable with explicit feedback, retaining previous quotes and RP draft", async () => {
    seed(message({ variants: [wireVariant("m1", 0, { content: "x".repeat(50_001), isSelected: true })], selectedVariantIndex: 0 }));
    const destination = captureSidechatQuoteDestination(); if (destination === null) throw new Error("Expected actual owner");
    const scope = useSidechatQuoteStore.getState().activate(agentOwnerKey(destination.owner), "t1");
    expect(useSidechatQuoteStore.getState().stage(scope, { text: "Prior selected passage", label: "Prior source",
      source: { kind: "rp", chatId: chat.id, branchId: branch.id, messageId: "old", variantId: "old-v1" } }).ok).toBe(true);
    const prior = useSidechatQuoteStore.getState().quotes;
    const view = show(); select(body(view.container), "x".repeat(50_001)); await clickQuote(view);
    expect(view.getByRole("status").textContent).toContain("sidechat_quote_too_long");
    expect(useSidechatQuoteStore.getState().quotes).toBe(prior); expect(useChatStore.getState().draft).toBe("RP draft stays");
    expect(body(view.container).textContent?.length).toBe(50_001);
  });
  it("refuses a source A-B-A, deletion or editor activation before the old DOM callback runs", () => {
    for (const change of [() => { useSnapshotStore.getState().selectVariant("m1", 0, -1); useSnapshotStore.getState().selectVariant("m1", 7, 1); },
      () => useSnapshotStore.setState({ messagesById: {}, messageOrder: [] }),
      () => useChatStore.getState().setEditingMessageId("m1")]) {
      seed(); const view = show(); select(body(view.container), "visible Archer"); const old = quoteButton(view);
      act(() => { change(); fireEvent.click(old); });
      expect(useSidechatQuoteStore.getState().quotes).toEqual([]); view.unmount();
    }
  });
  it("refuses actual session A-B-A without creating or activating a session", async () => {
    const destination = captureSidechatQuoteDestination(); if (destination === null) throw new Error("Expected actual owner");
    const key = agentOwnerKey(destination.owner); useSidechatQuoteStore.getState().activate(key, "t1");
    const view = show(); select(body(view.container), "visible Archer"); const old = quoteButton(view);
    await act(async () => {
      useSidechatQuoteStore.getState().activate(key, "t2"); useSidechatQuoteStore.getState().activate(key, "t1"); fireEvent.click(old);
    });
    expect(useSidechatQuoteStore.getState().quotes).toEqual([]);
    expect(requests.every((request) => request.startsWith("GET "))).toBe(true);
  });
  it("canonical owner A-B-A cannot reuse the old action or selection", async () => {
    const view = show(); select(body(view.container), "visible Archer"); const old = quoteButton(view);
    await act(async () => {
      useSnapshotStore.setState({ activeBranch: wireBranch({ id: brandId<ChatBranchId>("b2"), chatId: chat.id }) });
      useSnapshotStore.setState({ activeBranch: branch }); fireEvent.click(old);
    });
    expect(useSidechatQuoteStore.getState().quotes).toEqual([]);
    expect(view.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull();
  });
  it("Enter release/native copy cannot recreate a consumed selection when its first stage establishes the draft scope", async () => {
    const view = show(); select(body(view.container), "visible Archer");
    await act(async () => { quoteButton(view).focus(); fireEvent.click(quoteButton(view)); });
    expect(useSidechatQuoteStore.getState().quotes).toHaveLength(1);
    expect(document.getSelection()?.toString()).toBe("visible Archer");
    act(() => { document.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true })); });
    expect(view.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull();
    act(() => { document.dispatchEvent(new KeyboardEvent("keyup", { key: "c", ctrlKey: true, bubbles: true })); });
    expect(view.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull();
    expect(useSidechatQuoteStore.getState().quotes).toHaveLength(1);
    act(() => { fireEvent.pointerDown(body(view.container)); });
    select(body(view.container), "visible Archer"); await clickQuote(view);
    expect(useSidechatQuoteStore.getState().quotes).toHaveLength(2);
  });
  it("session changes discard an unused candidate without resurrecting the still-native old range on keyup", () => {
    const destination = captureSidechatQuoteDestination(); if (destination === null) throw new Error("Expected actual owner");
    const key = agentOwnerKey(destination.owner); useSidechatQuoteStore.getState().activate(key, "t1");
    const view = show(); select(body(view.container), "visible Archer"); expect(quoteButton(view)).toBeTruthy();
    act(() => { useSidechatQuoteStore.getState().activate(key, "t2"); useSidechatQuoteStore.getState().activate(key, "t1"); });
    act(() => { document.dispatchEvent(new KeyboardEvent("keyup", { key: "c", ctrlKey: true, bubbles: true })); });
    expect(view.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull();
    expect(useSidechatQuoteStore.getState().quotes).toHaveLength(0);
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true })); });
    select(body(view.container), "Archer"); expect(quoteButton(view)).toBeTruthy();
  });
  it("an unavailable actual owner produces local feedback, not a fallback destination", async () => {
    useSnapshotStore.setState({ activeBranch: null }); const view = show();
    select(body(view.container), "visible Archer"); await clickQuote(view);
    expect(view.getByRole("status").textContent).toContain("sidechat_quote_unavailable");
    expect(useSidechatQuoteStore.getState().quotes).toHaveLength(0);
    expect(useSidechatQuoteStore.getState().scope).toBeNull();
  });
  it("navigation refusal reports the staged quote truthfully even when that stage establishes its scope", async () => {
    const view = show(); select(body(view.container), "visible Archer");
    const failure = spyOn(useSidechatOpenStore.getState(), "setOpen").mockImplementation(() => { throw new Error("Navigation refused"); });
    try {
      await clickQuote(view);
      expect(view.getByRole("status").textContent).toContain("sidechat_quote_navigation_failed");
      expect(useSidechatQuoteStore.getState().quotes[0]?.text).toBe("visible Archer");
      expect(useSidechatQuoteStore.getState().scope?.threadId).toBeNull();
      expect(useSidechatOpenStore.getState().openByChat[chat.id]).toBeUndefined();
    } finally { failure.mockRestore(); }
  });
});
