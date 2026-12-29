import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { useState } from "react";
import type { AgentFeedResponse, ExperienceCopilotMessageWire, SidechatSearchResponse, SidechatSearchResult } from "@vibe-tavern/api-contracts";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import { installAgentMessageMarkdownSeam } from "../../../../test/agent-message-markdown-seam.js";
import { agentFeedPageFromMessages } from "../../../../test/agent-feed-page.js";
import { useAgentTurnStore } from "../../../stores/agent-turn-store.js";
import { useAgentLiveStreamStore } from "../../../stores/agent-live-stream-store.js";
import { agentOwnerKey, getAgentHost } from "../../../lib/agent-host-registry.js";
import type { AgentController } from "./use-agent-controller.js";
import type { CopilotContextController } from "../../../hooks/use-copilot-context.js";
import type { getSidechatSearchPage } from "../../../api/sidechat-search-api.js";
import { SidechatSearchStaleError } from "../../../api/sidechat-search-api.js";
import { useSidechatSearch, type UseSidechatSearchArgs } from "./use-sidechat-search.js";
import { useAgentFeed } from "./use-agent-feed.js";
import { SidechatSearch } from "./SidechatSearch.js";

// L1: (1) relative imports only; no filesystem roots. (2) turn/live stores and
// fetch spy restored after each test and afterAll; shared safe i18n/Markdown
// seams, no real i18n initialization. (3) local scheduler/parked promises and
// resolved-state assertions; no sleeps or timeout growth. (4) no OS/path/order
// assumptions. (5) real hooks/pane/host/API, only T2 fetch/feed adapters and
// documented Virtuoso measurement context; no registry reset/narrow mocks.
// (6) assertions pin settled data/focus/actual keyed row, not transient frames.
// (7) no DB/provider/filesystem or heavy beforeEach; isolated local fixtures.
useDomEnv({ failOnNetwork: true });
installI18nContextSeam();
installAgentMessageMarkdownSeam();
const { act, fireEvent, render, waitFor } = await import("@testing-library/react");
const { VirtuosoMockContext } = await import("react-virtuoso");
const { TooltipProvider } = await import("../Tooltip.js");
const { AgentChatPane } = await import("./AgentChatPane.js");
const { AgentFeedFeedbackProvider } = await import("./agent-feed-scroller.js");
beforeAll(async () => { await import("../../chat/sidechat/sidechat-host.js"); });
const originalTurn = useAgentTurnStore.getState();
const originalLive = useAgentLiveStreamStore.getState();
let restoreFetch = () => {};
function restore() {
  restoreFetch();
  useAgentTurnStore.setState(originalTurn, true);
  useAgentLiveStreamStore.setState(originalLive, true);
}
beforeEach(() => { restoreFetch(); restoreFetch = () => {}; });
afterEach(restore);
afterAll(restore);
const THREAD = "search-thread";
const date = "2026-11-28T00:00:00.000Z";
function hit(n = 1, snippet = `needle ${n}`): SidechatSearchResult {
  return { messageId: `m${n}`, role: n % 2 ? "assistant" : "user", createdAt: date,
    position: { record: "message", seq: n, id: `m${n}`, createdAt: date }, snippet,
    matches: [{ start: 0, end: 6 }] };
}
const head = hit(1000).position;
function page(results = [hit()], over: Partial<SidechatSearchResponse> = {}): SidechatSearchResponse {
  return { threadId: THREAD, historyEpoch: 7, head, results, hasMore: false, nextCursor: null, scanComplete: true, ...over };
}
function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}
function harness(over: Partial<UseSidechatSearchArgs> = {}) {
  const jobs = new Set<() => void>();
  const schedule = (work: () => void) => { jobs.add(work); return () => { jobs.delete(work); }; };
  const reads: Parameters<typeof getSidechatSearchPage>[1][] = [];
  let handler: typeof getSidechatSearchPage = async () => page();
  const search: typeof getSidechatSearchPage = async (thread, query, signal) => { reads.push(query); return handler(thread, query, signal); };
  const around = mock(() => ({ completion: Promise.resolve({ sessionKey: "sidechat-ooc\nowner\nsearch-thread", threadId: THREAD,
    messageId: "m1", generation: 1, requestId: 1, status: "ready" as const, historyEpoch: 7 }), cancel: () => {} }));
  let current!: ReturnType<typeof useSidechatSearch>;
  function Fixture() {
    current = useSidechatSearch({ kind: "sidechat-ooc", ownerKey: "owner", threadId: THREAD,
      feed: { threadId: THREAD, historyEpoch: 7, head }, search, loadAround: around, schedule, ...over });
    return <VirtuosoMockContext.Provider value={{ viewportHeight: 160, itemHeight: 80 }}>
      <button onClick={current.open}>Open</button><textarea aria-label="Draft" defaultValue="Keep draft" />
      {current.isOpen && <SidechatSearch search={current} onClose={current.close} />}
    </VirtuosoMockContext.Provider>;
  }
  const view = render(<Fixture />);
  fireEvent.click(view.getByRole("button", { name: "Open" }));
  const input = () => view.getByRole("textbox", { name: "sidechat_search_title" });
  return { ...view, reads, around, input, state: () => current,
    respond: (next: typeof handler) => { handler = next; },
    async flush() { await act(async () => { for (const job of [...jobs]) { jobs.delete(job); job(); } }); },
    async query(value = "needle") { fireEvent.change(input(), { target: { value } }); await act(async () => { for (const job of [...jobs]) { jobs.delete(job); job(); } }); },
  };
}

describe("inline search", () => {
  it("focuses locally, shows syntax/help and never reads before a valid query", async () => {
    const h = harness();
    expect(document.activeElement).toBe(h.input());
    expect(h.getByText("sidechat_search_help")).toBeDefined();
    expect(h.reads).toHaveLength(0);
    await h.query("ab");
    expect(h.input().getAttribute("aria-invalid")).toBe("true");
    expect(h.getByText("sidechat_search_too_short")).toBeDefined();
    expect(h.queryByText("sidechat_search_empty")).toBeNull();
    expect(h.reads).toHaveLength(0);
  });
  it("keeps long grammar/status copy in the same bounded scroll viewport as results, leaving local controls reachable", async () => {
    const h = harness();
    const hint = h.getByText("sidechat_search_help");
    const viewport = hint.closest("[data-scroll-viewport]");
    expect(viewport).not.toBeNull();
    expect(h.container.querySelectorAll('[data-scroll-area="thin"]')).toHaveLength(1);
    expect(h.getByRole("button", { name: "sidechat_search_close" }).closest("[data-scroll-viewport]")).toBeNull();
    await h.query();
    expect(h.getByTestId("sidechat-search-hit").closest("[data-scroll-viewport]")).toBe(viewport);
  });
  it.each([
    ['"needle', "sidechat_search_unterminated_quote"], ['""', "sidechat_search_empty_phrase"],
    ['a"bc', "sidechat_search_quote_boundary"], ["a".repeat(257), "sidechat_search_too_long"],
  ])("shows shared grammar feedback for %s", async (query, key) => {
    const h = harness(); await h.query(query);
    expect(h.getByText(key)).toBeDefined(); expect(h.reads).toHaveLength(0);
  });
  it.each(['"\u044f \u0434\u043e\u043c"', "\u044f \u043e\u043d", "a b"])("accepts the whole-query minimum for %s", async (query) => {
    const h = harness(); await h.query(query);
    expect(h.reads).toEqual([{ q: query }]); expect(h.state().phase).toBe("ready");
  });
  it("pauses IME, suppresses Enter/Escape during composition and preserves native copy/find/Tab", async () => {
    const h = harness(); fireEvent.compositionStart(h.input());
    await h.query();
    fireEvent.keyDown(h.input(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(h.input(), { key: "Escape", isComposing: true });
    expect(h.reads).toHaveLength(0); expect(h.around).not.toHaveBeenCalled();
    expect(h.state().isOpen).toBe(true);
    fireEvent.compositionEnd(h.input()); await h.flush();
    expect(h.reads).toHaveLength(1);
    for (const [key, ctrlKey] of [["f", true], ["c", true], ["Tab", false]] as const) {
      const event = new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true });
      h.input().dispatchEvent(event); expect(event.defaultPrevented).toBe(false);
    }
    expect(h.around).not.toHaveBeenCalled();
  });
  it("renders snippets as inert plain text, merges overlapping marks and never executes HTML", async () => {
    const h = harness();
    const snippet = 'needle <img src="invalid"> **literal**';
    h.respond(async () => page([{ ...hit(1, snippet), matches: [{ start: 0, end: 4 }, { start: 2, end: 6 }] }]));
    await h.query();
    const row = h.getByTestId("sidechat-search-hit");
    expect(row.textContent).toContain(snippet); expect(row.querySelectorAll("mark")).toHaveLength(1);
    expect(row.querySelector("mark")?.textContent).toBe("needle"); expect(row.querySelector("img")).toBeNull();
  });
  it("distinguishes incomplete empty scanning from exhausted no matches and continues only explicitly", async () => {
    const h = harness(); let calls = 0;
    h.respond(async () => ++calls === 1 ? page([], { hasMore: true, nextCursor: "next", scanComplete: false }) : page([]));
    await h.query();
    expect(h.getByText("sidechat_search_incomplete")).toBeDefined();
    expect(h.queryByText("sidechat_search_empty")).toBeNull(); expect(h.reads).toHaveLength(1);
    fireEvent.click(h.getByRole("button", { name: "sidechat_search_continue" }));
    await waitFor(() => expect(h.getByText("sidechat_search_empty")).toBeDefined());
    expect(h.reads).toEqual([{ q: "needle" }, { q: "needle", before: "next" }]);
  });
  it("keeps the prefix on continuation error and retries its exact cursor, without an automatic read", async () => {
    const h = harness(); let calls = 0;
    h.respond(async () => { calls++; if (calls === 2) throw new Error("Offline");
      return calls === 1 ? page([hit()], { hasMore: true, nextCursor: "next", scanComplete: false }) : page([hit(2)]); });
    await h.query(); fireEvent.click(h.getByRole("button", { name: "sidechat_search_continue" }));
    await waitFor(() => expect(h.getByText("Offline")).toBeDefined());
    expect(h.getAllByTestId("sidechat-search-hit")).toHaveLength(1); expect(h.reads).toHaveLength(2);
    fireEvent.click(h.getByRole("button", { name: "agent_retry" }));
    await waitFor(() => expect(h.state().results).toHaveLength(2));
    expect(h.reads.slice(1)).toEqual([{ q: "needle", before: "next" }, { q: "needle", before: "next" }]);
  });
  it("offers explicit page-one retry and stale refresh while refusing stale activation", async () => {
    const h = harness(); let calls = 0;
    h.respond(async () => { if (++calls === 1) throw new Error("Offline");
      if (calls === 3) throw new SidechatSearchStaleError("Changed", "SIDECHAT_SEARCH_STALE", 8); return page([hit()], { hasMore: true, nextCursor: "next", scanComplete: false }); });
    await h.query(); expect(h.getByText("Offline")).toBeDefined();
    fireEvent.click(h.getByRole("button", { name: "agent_retry" }));
    await waitFor(() => expect(h.state().phase).toBe("ready"));
    fireEvent.click(h.getByRole("button", { name: "sidechat_search_continue" }));
    await waitFor(() => expect(h.getByText("sidechat_search_stale")).toBeDefined());
    expect(h.getByTestId("sidechat-search-hit").hasAttribute("disabled")).toBe(true);
    fireEvent.click(h.getByTestId("sidechat-search-hit")); expect(h.around).not.toHaveBeenCalled();
    fireEvent.click(h.getByRole("button", { name: "sidechat_search_refresh" }));
    await waitFor(() => expect(h.state().phase).toBe("ready"));
    expect(h.reads.at(-1)).toEqual({ q: "needle" });
  });
  it("clear stays open/focused and releases rows; Enter/arrow operate only within search", async () => {
    const h = harness(); await h.query();
    fireEvent.keyDown(h.input(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(h.getByTestId("sidechat-search-hit"));
    h.input().focus(); fireEvent.keyDown(h.input(), { key: "Enter" });
    expect(h.around).toHaveBeenCalledTimes(1);
    fireEvent.click(h.getByRole("button", { name: "sidechat_search_clear" }));
    expect(h.input().getAttribute("value")).toBe(""); expect(document.activeElement).toBe(h.input());
    expect(h.state().isOpen).toBe(true); expect(h.state().results).toHaveLength(0);
    expect(h.getByRole("textbox", { name: "Draft" }).getAttribute("value")).toBe(null);
    expect(h.getByRole("textbox", { name: "Draft" }).textContent).toBe("Keep draft");
  });
  it("bounds mounted rows while retaining all 600 explicitly loaded results", async () => {
    const h = harness(); let count = 0;
    h.respond(async () => { const start = count++ * 100; return page(Array.from({ length: 100 }, (_, i) => hit(start + i)),
      { hasMore: count < 6, nextCursor: count < 6 ? `page-${count}` : null, scanComplete: count === 6 }); });
    await h.query();
    for (let i = 2; i <= 6; i++) {
      fireEvent.click(h.getByRole("button", { name: "sidechat_search_continue" }));
      await waitFor(() => expect(h.state().results).toHaveLength(i * 100));
    }
    expect(h.reads).toHaveLength(6); expect(h.state().results).toHaveLength(600);
    expect(h.getAllByTestId("sidechat-search-hit").length).toBeLessThan(30);
    expect(h.container.querySelectorAll('[data-scroll-area="thin"]')).toHaveLength(1);
  });
  it("close cancels an ignored-abort read and cannot reopen or steal focus on its late completion", async () => {
    const h = harness(); const held = pending<SidechatSearchResponse>();
    h.respond(async () => held.promise);
    try {
      await h.query(); fireEvent.keyDown(h.input(), { key: "Escape" });
      const draft = h.getByRole("textbox", { name: "Draft" }); draft.focus();
      await act(async () => { held.resolve(page()); });
      expect(h.queryByRole("textbox", { name: "sidechat_search_title" })).toBeNull();
      expect(document.activeElement).toBe(draft); expect(h.state().results).toHaveLength(0);
    } finally { held.resolve(page()); }
  });
});

function message(n: number): ExperienceCopilotMessageWire {
  return { id: `m${n}`, threadId: THREAD, role: "assistant", content: `needle ${n}`, toolCallsJson: null,
    toolCallId: null, reasoning: null, reasoningDurationMs: null, createdAt: date };
}
function controller(): AgentController {
  return { isSending: false, pendingUserContent: "", pendingUserAttachments: [], pendingUserPromptPresetIds: [], pendingUserCharacterIds: [], pendingAskAnswer: null,
    pendingPermissionAnswer: null, handleSend: mock(async () => {}), handleAnswer: mock(async () => {}),
    handleCancel: () => {}, handleRegenerate: mock(async () => {}), handleDeleteTurn: mock(async () => {}),
    handleEditAssistant: mock(async () => false), handleEditLast: mock(async () => {}), isRegenerating: false,
    hiddenRegeneratedIds: null, turnFailure: null, pendingDelete: null, requestDeleteTurn: mock(),
    confirmDeleteTurn: mock(async () => {}), cancelDeleteTurn: mock() };
}
const context: CopilotContextController = { metrics: null, autoCompact: false, isCompacting: false,
  applyMetrics: () => {}, compact: async () => {}, cancelCompact: () => {}, setAutoCompact: async () => {} };

it.each([false, true])("real pane/sidechat host/typed API reveals unloaded history and preserves the %s mobile composer on close", async (mobile) => {
  useAgentTurnStore.setState({ turnsByThread: {}, feedByThread: {} });
  useAgentLiveStreamStore.setState({ liveByThread: {} });
  const headPage = agentFeedPageFromMessages(THREAD, [message(1000)], { historyEpoch: 7, hasOlder: true }, 1000);
  const aroundPage = agentFeedPageFromMessages(THREAD, [message(1)], { historyEpoch: 7, head: headPage.head, hasNewer: true }, 1);
  const held = pending<AgentFeedResponse>(); const feedReads: string[] = []; const http: string[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input); http.push(url);
    if (!url.includes(`/api/agent/threads/${THREAD}/search?`)) throw new Error(`Unexpected search traffic: ${url}`);
    return Response.json(page([hit()], { head: headPage.head }));
  }, { preconnect: globalThis.fetch.preconnect }));
  restoreFetch = () => fetchSpy.mockRestore();
  const owner = { kind: "chat" as const, chatId: "chat", branchId: "branch", agentKind: "sidechat-ooc" };
  const ctrl = controller();
  useAgentTurnStore.getState().upsertActivity("sidechat-ooc", THREAD, { toolCallId: "ask", toolName: "ask_user", status: "done",
    ask: { question: "Which scene?", options: ["Morning", "Evening"], recommended: "Morning", status: "awaiting_answer" } });
  useAgentTurnStore.getState().appendActivityRef("sidechat-ooc", THREAD, "ask");
  function Pane() {
    const [thread, setThread] = useState(THREAD);
    const feed = useAgentFeed({ kind: "sidechat-ooc", ownerKey: agentOwnerKey(owner), threadId: thread, feedPage: readFeed });
    return <TooltipProvider><VirtuosoMockContext.Provider value={{ viewportHeight: 240, itemHeight: 60 }}>
      <AgentFeedFeedbackProvider feed={feed}><AgentChatPane kind="sidechat-ooc" isMobile={mobile}
        host={getAgentHost("sidechat-ooc")} hostCtx={{ owner, threadId: thread, isSending: false, bridge: { session: null, setInputPrefill: () => {} } }}
        threadId={thread} sessionLoading={false} sessionError={null} loadSession={async () => {}}
        sessions={[]} messages={feed.messages} pageWindows={feed.feed?.windows} handleActivate={async (id) => setThread(id)}
        handleNewSession={async () => {}} handleRenameSession={async () => {}} setSettingsModalOpen={() => {}}
        copilotContext={context} ctrl={ctrl} sendWithOptions={(dispatch) => dispatch()} planOwner={undefined}
        inputPrefill={null} providerProfileId={null} model={undefined} handleProviderChange={() => {}}
        catalog={[]} pinnedContext={[]} handlePinContext={() => {}} handleUnpinContext={() => {}}
        composerTopSlot={<span>Existing attachment</span>} refreshMessages={() => {}} />
      </AgentFeedFeedbackProvider></VirtuosoMockContext.Provider></TooltipProvider>;
  }
  const readFeed: NonNullable<Parameters<typeof useAgentFeed>[0]>["feedPage"] = async (_thread, query) => {
    feedReads.push(query?.aroundMessageId ?? "head"); return query?.aroundMessageId ? held.promise : headPage;
  };
  const view = render(<Pane />);
  try {
    await waitFor(() => expect(view.getByText("needle 1000")).toBeDefined());
    const draft = view.getByTestId("copilot-chat-input");
    fireEvent.change(draft, { target: { value: "Unsent typed draft" } });
    const trigger = view.getByRole("button", { name: "sidechat_search_title" }); fireEvent.click(trigger);
    const input = view.getByRole("textbox", { name: "sidechat_search_title" });
    fireEvent.change(input, { target: { value: "needle" } });
    await waitFor(() => expect(view.getByTestId("sidechat-search-hit")).toBeDefined());
    fireEvent.click(view.getByTestId("sidechat-search-hit"));
    expect(feedReads).toEqual(["head", "m1"]);
    await act(async () => { held.resolve(aroundPage); });
    await waitFor(() => expect(view.getByText("sidechat_search_revealed")).toBeDefined());
    expect(view.container.querySelector('[data-scroller-message-id="msg:m1"]')?.textContent).toContain("needle 1");
    fireEvent.click(view.getByRole("button", { name: "sidechat_search_close" }));
    expect(document.activeElement).toBe(trigger); expect(view.getByTestId("copilot-chat-input")).toBe(draft);
    expect(draft instanceof HTMLTextAreaElement && draft.value).toBe("Unsent typed draft");
    expect(view.getByText("Existing attachment")).toBeDefined(); expect(http).toHaveLength(1);
    expect(ctrl.handleSend).not.toHaveBeenCalled(); expect(ctrl.handleAnswer).not.toHaveBeenCalled();
    expect(feedReads).toHaveLength(2);
    fireEvent.click(view.getByTestId("copilot-send-btn"));
    expect(ctrl.handleAnswer).toHaveBeenCalledWith("ask", { text: "Unsent typed draft" }, undefined);
    expect(ctrl.handleSend).not.toHaveBeenCalled();
  } finally { held.resolve(aroundPage); view.unmount(); }
});
