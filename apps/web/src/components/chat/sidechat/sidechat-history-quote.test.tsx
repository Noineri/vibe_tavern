/**
 * L1: (1) relative imports, no filesystem; (2) fetch, every seeded store,
 * browser viewport/Selection, Markdown recordings and the exact written open
 * key restored beforeEach/afterAll; (3) resolved real UI + one parked around
 * response, no sleeps; (4) no platform/order assumptions; (5) real list/core,
 * shell/host/composers, Markdown and hooks, shared safe i18n/Markdown seams,
 * one strict T2 network port and documented Virtuoso measurement context;
 * (6) assert actual mounted bodies/source/store/draft identity; (7) no DB,
 * builds, filesystem or provider generation; cached capability-bearing model.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { brandId, type AgentThreadOwner, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import type { AgentFeedResponse, ExperienceCopilotMessageWire, SidechatSearchResponse } from "@vibe-tavern/api-contracts";
import { testFetch } from "@vibe-tavern/test-fetch";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import { installReactMarkdownSeam, seamCalls } from "../../../../test/react-markdown-seam.js";
import { agentFeedPageFromMessages } from "../../../../test/agent-feed-page.js";
import { chatThread, jsonResponse, seedShellStores, shellRouter } from "../../../../test/agent-shell-harness.js";
import { wireBranch, wireChat, wireProviderProfile } from "../../../../test/wire-fixtures.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { useChatStore } from "../../../stores/chat-store.js";
import { useBootstrapStore } from "../../../stores/api-actions/bootstrap-actions.js";
import { useProviderDataStore } from "../../../stores/provider-data-store.js";
import { useAgentTurnStore } from "../../../stores/agent-turn-store.js";
import { useAgentLiveStreamStore } from "../../../stores/agent-live-stream-store.js";
import { useAgentReviewRoundStore } from "../../../stores/agent-review-store.js";
import { useDirectorSwipeDraftStore } from "../../../stores/director-swipe-draft-store.js";
import { useSidechatQuoteStore } from "../../../stores/sidechat-quote-store.js";
import { useSidechatOpenStore, SIDECHAT_OPEN_KEY_PREFIX } from "../../../stores/sidechat-open-store.js";
import { useSidechatMobileStore } from "../../../stores/sidechat-mobile-store.js";
import { useNavigationStore } from "../../../stores/navigation-store.js";
import { agentOwnerKey, agentThreadKey } from "../../../lib/agent-host-registry.js";
import { applyAgentFeedPage, initAgentFeedState } from "../../shared/agent-shell/agent-feed-reconcile.js";

useDomEnv({ failOnNetwork: true }); installI18nContextSeam(); installReactMarkdownSeam();
const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { VirtuosoMockContext } = await import("react-virtuoso");
const { TooltipProvider } = await import("../../shared/Tooltip.js");
const { AgentShell } = await import("../../shared/agent-shell/AgentShell.js");
const { AgentMessageList } = await import("../../shared/agent-shell/AgentMessageList.js");
const { AgentMessageBlock } = await import("../../shared/agent-shell/AgentMessageBlock.js");
await import("./sidechat-host.js");
const originals = { snapshot: useSnapshotStore.getState(), chat: useChatStore.getState(), bootstrap: useBootstrapStore.getState(),
  providers: useProviderDataStore.getState(), turns: useAgentTurnStore.getState(), live: useAgentLiveStreamStore.getState(),
  reviews: useAgentReviewRoundStore.getState(), swipe: useDirectorSwipeDraftStore.getState(), quotes: useSidechatQuoteStore.getState(),
  open: useSidechatOpenStore.getState(), mobile: useSidechatMobileStore.getState(), navigation: useNavigationStore.getState() };
const realFetch = globalThis.fetch, realMatchMedia = window.matchMedia;
let mobile = false;
const chat = wireChat({ id: brandId<ChatId>("chat-1"), mode: "rp" });
const branch = wireBranch({ id: brandId<ChatBranchId>("b1"), chatId: chat.id });
const owner: AgentThreadOwner = { kind: "chat", agentKind: "sidechat-ooc", chatId: chat.id, branchId: branch.id };
const key = agentOwnerKey(owner), thread = "t1";
const openKey = `${SIDECHAT_OPEN_KEY_PREFIX}${chat.id}`, originalOpenValue = localStorage.getItem(openKey);
function restore() {
  globalThis.fetch = realFetch; window.matchMedia = realMatchMedia;
  useSnapshotStore.setState(originals.snapshot, true); useChatStore.setState(originals.chat, true);
  useBootstrapStore.setState(originals.bootstrap, true); useProviderDataStore.setState(originals.providers, true);
  useAgentTurnStore.setState(originals.turns, true); useAgentLiveStreamStore.setState(originals.live, true);
  useAgentReviewRoundStore.setState(originals.reviews, true); useDirectorSwipeDraftStore.setState(originals.swipe, true);
  useSidechatOpenStore.setState(originals.open, true); useSidechatMobileStore.setState(originals.mobile, true);
  useNavigationStore.setState(originals.navigation, true); useSidechatQuoteStore.setState(originals.quotes, true);
  if (originalOpenValue === null) localStorage.removeItem(openKey); else localStorage.setItem(openKey, originalOpenValue);
  document.getSelection()?.removeAllRanges(); seamCalls.length = 0;
}
function message(id: string, role: ExperienceCopilotMessageWire["role"] = "assistant", content = `Saved **fragment** ${id}`): ExperienceCopilotMessageWire {
  return { id, threadId: thread, role, content, toolCallsJson: null, toolCallId: null,
    reasoning: null, reasoningDurationMs: null, createdAt: "2026-11-28T00:00:00.000Z" };
}
const rows = [message("u1", "user"), message("a1")];
const headPage = agentFeedPageFromMessages(thread, rows, { historyEpoch: 7, hasOlder: true }, 50);
const aroundPage = agentFeedPageFromMessages(thread, [message("old", "assistant", "Earlier **needle** passage")],
  { historyEpoch: 7, head: headPage.head, hasNewer: true }, 1);
const searchPage: SidechatSearchResponse = { threadId: thread, historyEpoch: 7, head: headPage.head,
  results: [{ messageId: "old", role: "assistant", createdAt: message("old").createdAt,
    position: { record: "message", seq: 1, id: "old", createdAt: message("old").createdAt },
    snippet: "Snippet needle only", matches: [{ start: 8, end: 14 }] }], hasMore: false, nextCursor: null, scanComplete: true };
let reads: string[] = [], releaseAround: (() => void) | null = null;
const sessions = { activeThread: chatThread({ id: thread }), sessions: [chatThread({ id: thread })], newSession: chatThread({ id: "new" }), messages: [] };
const router = shellRouter({ agentChats: sessions, custom: ({ path, method }) => {
  reads.push(`${method} ${path}`);
  if (method === "GET" && path.endsWith("/agent-runs")) return jsonResponse([]);
  if (method === "GET" && path.endsWith(`/threads/${thread}/search`)) return jsonResponse(searchPage);
  if (path.endsWith(`/threads/${thread}/feed`)) {
    // Query details are inspected by the strict fetch wrapper below.
    throw new Error("Feed request must use the query-aware port");
  }
  return null;
} });
beforeEach(() => {
  restore(); reads = []; releaseAround = null; mobile = false;
  window.matchMedia = (query) => ({ matches: query.includes("max-width") && mobile, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false });
  useChatStore.setState({ activeChatId: chat.id, draft: "RP draft", generations: {}, editingMessageId: null });
  seedShellStores({ activeChat: chat, activeBranch: branch, profiles: [wireProviderProfile({ id: "p1", isActive: true,
    defaultModel: "model", cachedModels: { models: [{ id: "model", label: "Model", capabilities: { tools: true } }], cachedAt: "2026-01-01" } })],
    agentKinds: { "sidechat-ooc": { agentKind: "sidechat-ooc", providerProfileId: null, modelName: null, defaultProfileId: null,
      updatedAt: "", servesChatModes: ["rp"], autoCompactDefault: true } } });
  useAgentTurnStore.setState({ turnsByThread: {}, feedByThread: {}, todoByThread: {} });
  useAgentLiveStreamStore.setState({ liveByThread: {} }); useAgentReviewRoundStore.setState({ roundsByThread: {} });
  useSidechatQuoteStore.setState({ scope: null, quotes: [], delivery: null }); useSidechatQuoteStore.getState().activate(key, thread);
  useSidechatOpenStore.setState({ openByChat: {} }); useSidechatMobileStore.setState({ tab: "chat" });
  globalThis.fetch = testFetch(async (input, init) => {
    const url = new URL(String(input), "http://gateway.test");
    if (url.pathname.endsWith(`/threads/${thread}/feed`)) {
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      reads.push(`${method} feed:${url.searchParams.get("aroundMessageId") ?? "head"}`);
      if (method !== "GET") throw new Error(`Unexpected feed method: ${method}`);
      if (!url.searchParams.has("aroundMessageId")) return jsonResponse(headPage);
      return new Promise<Response>((resolve) => { releaseAround = () => resolve(jsonResponse(aroundPage)); });
    }
    return router(input, init);
  });
});
afterEach(async () => { releaseAround?.(); await act(async () => {}); cleanup(); act(restore); });
afterAll(restore);
async function mount(ui: Parameters<typeof render>[0]) {
  let view: ReturnType<typeof render> | undefined;
  await act(async () => { view = render(ui); });
  if (!view) throw new Error("Expected committed fixture"); return view;
}
function list(messages: ExperienceCopilotMessageWire[] = rows, extra: Partial<Parameters<typeof AgentMessageList>[0]> = {}) {
  return <TooltipProvider><VirtuosoMockContext.Provider value={{ viewportHeight: 400, itemHeight: 40 }}>
    <AgentMessageList kind="sidechat-ooc" threadId={thread} messages={messages} pendingUserContent="" {...extra} />
  </VirtuosoMockContext.Provider></TooltipProvider>;
}
function body(root: ParentNode, id: string): HTMLElement {
  const node = root.querySelector(`[data-scroller-message-id="msg:${id}"] [data-quote-body]`);
  if (!(node instanceof HTMLElement)) throw new Error(`Expected actual persisted body ${id}`);
  return node;
}
function select(element: HTMLElement, text: string) {
  act(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); fireEvent.pointerDown(element); });
  const nodes: Text[] = [], walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node instanceof Text) nodes.push(node);
  const start = nodes.map((node) => node.data).join("").indexOf(text); if (start < 0) throw new Error(`Missing rendered text: ${text}`);
  const at = (position: number) => { for (const node of nodes) { if (position <= node.length) return { node, position }; position -= node.length; } throw new Error("Invalid text range"); };
  const from = at(start), to = at(start + text.length), range = document.createRange();
  range.setStart(from.node, from.position); range.setEnd(to.node, to.position);
  act(() => { document.getSelection()?.removeAllRanges(); document.getSelection()?.addRange(range); document.dispatchEvent(new Event("selectionchange")); });
}
const quote = (view: ReturnType<typeof render>) => view.getByRole("button", { name: "sidechat_quote_selection" });
async function add(view: ReturnType<typeof render>) { await act(async () => { fireEvent.click(quote(view)); }); }

describe("persisted sidechat quote sources", () => {
  for (const role of ["user", "assistant"] as const) it(`quotes only the actual rendered ${role} fragment and freezes it across edit/unmount`, async () => {
    const copies = mock(() => {}), view = await mount(list(rows, { turnRow: { onCopy: copies, onRegenerate: () => {}, onRequestDelete: () => {} } }));
    select(body(view.container, role === "user" ? "u1" : "a1"), "fragment"); await add(view);
    const saved = useSidechatQuoteStore.getState().quotes[0];
    expect(saved?.text).toBe("fragment"); expect(saved?.source).toEqual({ kind: "sidechat", threadId: thread, messageId: role === "user" ? "u1" : "a1" });
    expect(saved?.label).toBe(role === "user" ? "sidechat_search_role_user" : "agent_title");
    expect(copies).not.toHaveBeenCalled(); expect(useChatStore.getState().draft).toBe("RP draft");
    view.rerender(list([message("a1", "assistant", "Edited later")])); view.unmount();
    expect(useSidechatQuoteStore.getState().quotes[0]).toBe(saved); expect(saved?.text).toBe("fragment");
    expect(reads).toHaveLength(0);
  });
  it("does not opt a plain generic block into quoting just because its ID/role look persisted", async () => {
    const view = await mount(<AgentMessageBlock messageMarkup="plain" message={message("real-looking")} />);
    expect(view.container.querySelector("[data-quote-body]")).toBeNull();
  });
  it("completed historical bodies remain eligible during live text/reasoning and a pending user row", async () => {
    useAgentLiveStreamStore.getState().appendLiveDeltas("sidechat-ooc", thread, { text: "Live unfinished answer", reasoning: "Private live reasoning" });
    const view = await mount(list(rows, { isSending: true, pendingUserContent: "Optimistic user body" }));
    expect(view.container.querySelectorAll("[data-quote-body]")).toHaveLength(2);
    select(body(view.container, "a1"), "fragment"); await add(view);
    expect(useSidechatQuoteStore.getState().quotes[0]?.text).toBe("fragment");
    expect(view.getByText("Live unfinished answer").closest("[data-quote-body]")).toBeNull();
    expect(view.getByText("Optimistic user body").closest("[data-quote-body]")).toBeNull();
  });
  it("a closed synthetic chunk inside an unfinished turn still has no persisted source", async () => {
    useAgentTurnStore.setState({ feedByThread: { [agentThreadKey("sidechat-ooc", thread)]: [{ kind: "text", id: "closed-live-chunk", text: "Closed but not saved", closed: true }] } });
    useAgentLiveStreamStore.getState().appendLiveDeltas("sidechat-ooc", thread, { text: "Closed but not saved" });
    const view = await mount(list([], { isSending: true }));
    expect(view.getByText("Closed but not saved").closest("[data-quote-body]")).toBeNull();
  });
  it("edited/removed or stale covered rows invalidate the unused source, not the staged snapshot", async () => {
    const state = applyAgentFeedPage(initAgentFeedState(thread), headPage);
    const view = await mount(list([], { pageWindows: state.windows })); select(body(view.container, "a1"), "fragment"); await add(view);
    const saved = useSidechatQuoteStore.getState().quotes[0];
    const stale = state.windows.map((window) => ({ ...window, stale: true })); view.rerender(list([], { pageWindows: stale }));
    expect(view.container.querySelector("[data-quote-body]")).toBeNull(); expect(useSidechatQuoteStore.getState().quotes[0]).toBe(saved);
    view.rerender(list([message("a1", "assistant", "Replacement body")]));
    select(body(view.container, "a1"), "Replacement"); view.rerender(list([]));
    expect(view.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull(); expect(useSidechatQuoteStore.getState().quotes[0]).toBe(saved);
  });
  it("source capability is absent for a non-selected session and rejects owner/session A-B-A before commit", async () => {
    const view = await mount(list(rows, { threadId: "not-selected" })); expect(view.container.querySelector("[data-quote-body]")).toBeNull(); view.unmount();
    const current = await mount(list()); select(body(current.container, "a1"), "fragment"); const old = quote(current);
    act(() => { useSidechatQuoteStore.getState().activate(key, "t2"); useSidechatQuoteStore.getState().activate(key, thread); fireEvent.click(old); });
    expect(useSidechatQuoteStore.getState().quotes).toHaveLength(0);
  });
  it("tools, expanded digests, historical reasoning and file chips stay outside the two conversation bodies; cross-message ranges refuse", async () => {
    const errors = spyOn(console, "error");
    try {
    const carrier = { ...message("carrier", "assistant", ""), toolCallsJson: JSON.stringify([{ type: "tool-call", toolCallId: "call", toolName: "read_buffer", input: { buffer: "rules" } }]) };
    const tool = { ...message("tool", "tool", JSON.stringify({ toolName: "read_buffer", output: { text: "Private tool body" } })), toolCallId: "call" };
    const attached = { ...message("u1", "user"), attachments: [{ id: "file", assetId: "asset", type: "file" as const, name: "notes.txt", mimeType: "text/plain", sizeBytes: 10 }] };
    const assistant = { ...message("a1"), reasoning: "Historical private reasoning" };
    const view = await mount(list([attached, carrier, tool, assistant, message("digest", "digest", "Private compacted summary")]));
    expect(view.container.querySelectorAll("[data-quote-body]")).toHaveLength(2);
    expect(view.getByText("notes.txt").closest("[data-quote-body]")).toBeNull();
    await act(async () => { fireEvent.click(view.getByTestId("timeline-separator-toggle")); });
    expect(view.getByText("Private compacted summary").closest("[data-quote-body]")).toBeNull();
    for (const node of view.container.querySelectorAll("[data-quote-body]")) {
      expect(node.textContent).not.toContain("Private"); expect(node.textContent).not.toContain("Historical"); expect(node.textContent).not.toContain("notes.txt");
    }
    const from = body(view.container, "u1"), to = body(view.container, "a1"), range = document.createRange();
    range.setStart(from, 0); range.setEnd(to, to.childNodes.length);
    act(() => { document.getSelection()?.removeAllRanges(); document.getSelection()?.addRange(range); document.dispatchEvent(new Event("selectionchange")); });
    expect(view.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull();
    expect(errors.mock.calls.filter(([message]) => typeof message === "string" && message.includes('unique "key"'))).toHaveLength(0);
    } finally { errors.mockRestore(); }
  });
  it("opening a real inline editor revokes its source before React commits the replacement", async () => {
    const view = await mount(list(rows, { turnRow: { onCopy: () => {}, onRegenerate: () => {}, onRequestDelete: () => {} }, onEditAssistant: async () => true }));
    select(body(view.container, "a1"), "fragment"); const old = quote(view);
    act(() => { fireEvent.click(view.getByTestId("copilot-assistant-edit")); fireEvent.click(old); });
    expect(useSidechatQuoteStore.getState().quotes).toHaveLength(0);
    expect(view.container.querySelector('[data-scroller-message-id="msg:a1"] [data-quote-body]')).toBeNull();
    expect(view.getByRole("textbox")).toBeDefined();
  });
  it("canonical owner A-B-A refuses an old mounted sidechat callback", async () => {
    const view = await mount(list()); select(body(view.container, "a1"), "fragment"); const old = quote(view);
    await act(async () => {
      useSnapshotStore.setState({ activeBranch: wireBranch({ id: brandId<ChatBranchId>("b2"), chatId: chat.id }) });
      useSnapshotStore.setState({ activeBranch: branch }); fireEvent.click(old);
    });
    expect(useSidechatQuoteStore.getState().quotes).toHaveLength(0);
    expect(view.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull();
  });
  it("whole-reply copy and copy-to-RP retain their independent original payloads", async () => {
    const copies = mock((text: string) => {}), view = await mount(list([message("a1")], { turnRow: { onCopy: copies, onRegenerate: () => {}, onRequestDelete: () => {} } }));
    select(body(view.container, "a1"), "fragment"); await add(view); expect(copies).not.toHaveBeenCalled();
    fireEvent.click(view.getByTestId("copilot-turn-copy")); expect(copies).toHaveBeenCalledWith(message("a1").content);
    fireEvent.click(view.getByTestId("sidechat-copy-to-composer"));
    expect(useChatStore.getState().draft).toBe(`RP draft\n${message("a1").content}`);
    expect(useSidechatMobileStore.getState().tab).toBe("chat"); expect(useSidechatQuoteStore.getState().quotes).toHaveLength(1);
  });
  for (const isMobile of [false, true]) it(`real shell/search/API/feed/core reveals unloaded history before quoting, preserving the actual composer (${isMobile})`, async () => {
    mobile = isMobile;
    const view = await mount(<TooltipProvider><VirtuosoMockContext.Provider value={{ viewportHeight: 400, itemHeight: 40 }}>
      <AgentShell kind="sidechat-ooc" owner={owner} isMobile={isMobile} />
    </VirtuosoMockContext.Provider></TooltipProvider>);
    await waitFor(() => expect(view.getByTestId("copilot-chat-input")).toBeDefined());
    await waitFor(() => expect(body(view.container, "a1")).toBeDefined());
    const input = view.getByTestId("copilot-chat-input"); if (!(input instanceof HTMLTextAreaElement)) throw new Error("Expected real composer");
    fireEvent.change(input, { target: { value: "Typed draft survives" } });
    fireEvent.click(view.getByRole("button", { name: "sidechat_search_title" }));
    fireEvent.change(view.getByRole("textbox", { name: "sidechat_search_title" }), { target: { value: "needle" } });
    await waitFor(() => expect(view.getByTestId("sidechat-search-hit")).toBeDefined());
    select(view.getByTestId("sidechat-search-hit"), "Snippet needle only");
    expect(view.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull();
    fireEvent.click(view.getByTestId("sidechat-search-hit"));
    await waitFor(() => expect(releaseAround).not.toBeNull()); await act(async () => { releaseAround?.(); });
    await waitFor(() => expect(view.getByText("sidechat_search_revealed")).toBeDefined());
    fireEvent.change(input, { target: { value: "x".repeat(50_000) } });
    select(body(view.container, "old"), "needle passage"); await add(view);
    expect(view.getByText("sidechat_quote_too_long")).toBeDefined();
    expect(useSidechatQuoteStore.getState().quotes).toHaveLength(0); expect(input.value).toBe("x".repeat(50_000));
    fireEvent.change(input, { target: { value: "Typed draft survives" } });
    select(body(view.container, "old"), "needle passage");
    for (const key of ["c", "f"]) {
      const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true });
      body(view.container, "old").dispatchEvent(event); expect(event.defaultPrevented).toBe(false);
    }
    await add(view);
    expect(useSidechatQuoteStore.getState().quotes[0]?.text).toBe("needle passage");
    expect(useSidechatQuoteStore.getState().quotes[0]?.source).toEqual({ kind: "sidechat", threadId: thread, messageId: "old" });
    expect(view.getByTestId("copilot-chat-input")).toBe(input); expect(input.value).toBe("Typed draft survives");
    expect(reads.filter((request) => request.includes("feed:"))).toEqual(["GET feed:head", "GET feed:old"]);
    expect(reads.filter((request) => request.endsWith("/search"))).toHaveLength(1);
    expect(reads.filter((request) => request.startsWith("POST"))).toEqual([]);
  });
});
