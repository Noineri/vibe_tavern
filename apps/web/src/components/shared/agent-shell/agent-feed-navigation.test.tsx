import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { useState } from "react";
import type { AgentFeedResponse, ExperienceCopilotMessageWire, SidechatSearchResult } from "@vibe-tavern/api-contracts";
import { parseSidechatSearchQuery } from "@vibe-tavern/domain";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import { installAgentMessageMarkdownSeam } from "../../../../test/agent-message-markdown-seam.js";
import { agentFeedPageFromMessages } from "../../../../test/agent-feed-page.js";
import { useAgentTurnStore } from "../../../stores/agent-turn-store.js";
import { useAgentLiveStreamStore } from "../../../stores/agent-live-stream-store.js";
import type { MessageScrollerCoreApi } from "../../chat/message-scroller-core.js";
import type { MessageJumpNavigation } from "../../chat/message-jump.js";
import { buildAgentFeedModel } from "./agent-feed-model.js";
import { agentFeedRenderUnits, agentFeedUnitIds } from "./agent-feed-window.js";
import { applyAgentFeedPage, initAgentFeedState, type AgentFeedReconcileState } from "./agent-feed-reconcile.js";
import { agentFeedSessionKey, useAgentFeed, type UseAgentFeedResult } from "./use-agent-feed.js";
import { useSidechatSearch } from "./use-sidechat-search.js";
import type { getAgentFeedPage } from "../../../api/agent-feed-api.js";
import type { getSidechatSearchPage } from "../../../api/sidechat-search-api.js";
import { AgentFeedNavigation, type AgentFeedSearchNavigation } from "./agent-feed-navigation.js";

// L1: relative imports; existing DOM/i18n/Markdown seams; stores and animation
// probes restored; deterministic parked port completions, no sleeps/global clock;
// no OS assumptions, registry resets, network, DB, providers or heavy setup.
useDomEnv({ failOnNetwork: true });
installI18nContextSeam();
installAgentMessageMarkdownSeam();
const { act, fireEvent, render, waitFor } = await import("@testing-library/react");
const { AgentMessageList } = await import("./AgentMessageList.js");
const { AgentFeedFeedbackProvider } = await import("./agent-feed-scroller.js");
const { TooltipProvider } = await import("../Tooltip.js");
const { VirtuosoMockContext } = await import("react-virtuoso");

const originalTurn = useAgentTurnStore.getState();
const originalLive = useAgentLiveStreamStore.getState();
const highlights: { target: HTMLElement; animation: Animation; cancelCount: () => number; options: number | KeyframeAnimationOptions | undefined }[] = [];
let restoreAnimation = () => {};
beforeAll(async () => { await import("../../chat/sidechat/sidechat-host.js"); });
beforeEach(() => {
  restoreAnimation(); highlights.length = 0;
  useAgentTurnStore.setState({ turnsByThread: {}, feedByThread: {} });
  useAgentLiveStreamStore.setState({ liveByThread: {} });
  const probe = spyOn(HTMLElement.prototype, "animate").mockImplementation(function (this: HTMLElement, _frames, options) {
    const animation = new Animation();
    const cancellation = spyOn(animation, "cancel");
    highlights.push({ target: this, animation, options, cancelCount: () => cancellation.mock.calls.length });
    return animation;
  });
  restoreAnimation = () => probe.mockRestore();
});
afterEach(() => { for (const { animation } of highlights) animation.cancel(); highlights.length = 0; restoreAnimation(); });
afterAll(() => {
  restoreAnimation();
  useAgentTurnStore.setState(originalTurn, true);
  useAgentLiveStreamStore.setState(originalLive, true);
});

const THREAD = "thread";
const SESSION = agentFeedSessionKey("sidechat-ooc", "owner", THREAD);
function message(id: string, role: "assistant" | "user" = "assistant", content = `Я ДОМ ${id}`): ExperienceCopilotMessageWire {
  return { id, threadId: THREAD, role, content, toolCallsJson: null, toolCallId: null,
    reasoning: null, reasoningDurationMs: null, createdAt: "2026-11-28T00:00:00.000Z" };
}
function feed(messages: ExperienceCopilotMessageWire[], seqBase = 0): AgentFeedReconcileState {
  return applyAgentFeedPage(initAgentFeedState(THREAD), agentFeedPageFromMessages(THREAD, messages, { historyEpoch: 7 }, seqBase));
}
function unitsOf(state: AgentFeedReconcileState) {
  const model = buildAgentFeedModel({ messages: [], events: [], liveToolCallIds: new Set(), windows: state.windows });
  return agentFeedRenderUnits({ model });
}
function navigation(id = 1, target = "target", seq = 1): AgentFeedSearchNavigation {
  const validation = parseSidechatSearchQuery("я дом");
  if (!validation.ok) throw new Error("Invalid fixture query");
  const hit: SidechatSearchResult = { messageId: target, role: "assistant", createdAt: message(target).createdAt,
    position: { record: "message", seq, id: target, createdAt: message(target).createdAt }, snippet: "Я ДОМ",
    matches: [{ start: 0, end: 1 }, { start: 2, end: 5 }] };
  const intent = { id, sessionKey: SESSION, threadId: THREAD, messageId: target,
    generation: 1, requestId: id, status: "ready" as const, historyEpoch: 7, query: validation.query };
  return { sessionKey: SESSION, search: { isOpen: true, query: "я дом", composing: false, validation,
    results: [hit], reveal: { id, messageId: target, status: "ready", intent },
    reportReveal: mock(() => {}), cancelReveal: mock(() => {}) } };
}
interface Seek {
  index: number;
  onLand: ((target: HTMLElement) => void) | undefined;
  options: MessageJumpNavigation | undefined;
}
interface FixtureProps {
  navigation: AgentFeedSearchNavigation;
  feed: AgentFeedReconcileState;
  seeks: Seek[];
  mountedIds?: string[];
  threadId?: string;
}
/** T1 core port for delayed completion/identity tests; no fake geometry writes.
 * The separate real-list cases below retain the actual core/Virtuoso boundary. */
function Fixture({ navigation: nav, feed: state, seeks, mountedIds, threadId = THREAD }: FixtureProps) {
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const units = unitsOf(state);
  const ids = agentFeedUnitIds(units);
  const api: MessageScrollerCoreApi = { pinned: false, scrollerElement: scroller, stableTailStartIndex: 0,
    scrollToBottom: () => {}, revealStart: () => () => {}, beginPrependAnchor: () => () => {},
    beginExplicitNavigation: () => () => true,
    scrollToItem: (index, onLand, options) => seeks.push({ index, onLand, options }) };
  return <><div ref={setScroller} data-testid="viewport">{(mountedIds ?? ids).map((id) => <div key={id} data-scroller-message-id={id}>{id}</div>)}</div>
    <AgentFeedNavigation navigation={nav} threadId={threadId} feed={state} units={units} displayIds={ids} api={api} /></>;
}
function draftOf(view: ReturnType<typeof render>): HTMLTextAreaElement {
  const draft = view.getByRole("textbox", { name: "Draft" });
  if (!(draft instanceof HTMLTextAreaElement)) throw new Error("Fixture draft is not a textarea");
  return draft;
}
function targetOf(view: ReturnType<typeof render>, id = "target") {
  const target = view.container.querySelector<HTMLElement>(`[data-scroller-message-id="msg:${id}"]`);
  if (!target) throw new Error(`Fixture target ${id} is not mounted`);
  return target;
}
function land(seek: Seek, target: HTMLElement): void {
  act(() => {
    if (seek.options?.signal?.aborted || seek.options?.isCurrent?.() === false) return;
    if (seek.options?.acceptTarget?.(target) === false) return;
    seek.onLand?.(target);
  });
}
const rows = () => [message("first", "user"), message("target"), message("last")];
const unexpected = () => { throw new Error("Navigation must not fetch, refresh or reconcile the feed"); };
function feedback(state: AgentFeedReconcileState): UseAgentFeedResult {
  return { feed: state, messages: state.windows.flatMap((window) => window.messages), events: [],
    loading: false, error: null, refresh: unexpected, refreshing: false, refreshError: null,
    loadOlder: unexpected, loadingOlder: false, olderError: null, loadAround: unexpected,
    loadingAround: false, aroundError: null, canLoadOlder: false, applyLocalOutcome: unexpected,
    setReadingAnchor: unexpected, retry: unexpected };
}
function realList(state: AgentFeedReconcileState, nav: AgentFeedSearchNavigation) {
  return <TooltipProvider><VirtuosoMockContext.Provider value={{ viewportHeight: 400, itemHeight: 40 }}>
    <AgentFeedFeedbackProvider feed={feedback(state)}><AgentMessageList kind="sidechat-ooc" threadId={THREAD}
      pageWindows={state.windows} pendingUserContent="" searchNavigation={nav} />
    </AgentFeedFeedbackProvider></VirtuosoMockContext.Provider><textarea aria-label="Draft" defaultValue="Unsent composer text" /></TooltipProvider>;
}

describe("agent feed search navigation", () => {
  it("scopes the user fill to the Sidechat host", () => {
    const view = render(<TooltipProvider><AgentMessageList kind="sidechat-ooc" threadId={THREAD}
      messages={[message("user", "user", "Hello")]} pendingUserContent="Pending" isSending /></TooltipProvider>);
    expect(view.getByTestId("copilot-message-list").classList.contains("sidechat-user-message-scope")).toBe(true);
    expect(view.getByText("Hello").closest(".bg-user-bg")?.closest(".sidechat-user-message-scope")).not.toBeNull();
    expect(view.getByText("Pending").closest(".bg-user-bg")?.closest(".sidechat-user-message-scope")).not.toBeNull();
    view.rerender(<TooltipProvider><AgentMessageList kind="sidechat-ooc" threadId="other-thread"
      messages={[message("other", "user", "Other thread")]} pendingUserContent="" /></TooltipProvider>);
    expect(view.getByText("Other thread").closest(".bg-user-bg")?.closest(".sidechat-user-message-scope")).not.toBeNull();
  });
  it("maps the persisted message through real grouped units, not source/DB row indexes", () => {
    const state = feed(rows()); const nav = navigation(); const seeks: Seek[] = [];
    const view = render(<Fixture navigation={nav} feed={state} seeks={seeks} />);
    const ids = agentFeedUnitIds(unitsOf(state));
    expect(ids).toContain("caption:target");
    expect(ids.indexOf("msg:target")).toBeGreaterThan(1);
    expect(seeks.at(-1)?.index).toBe(ids.indexOf("msg:target"));
    expect(seeks.at(-1)?.options?.keepDetached).toBe(true);
    expect(nav.search.reportReveal).not.toHaveBeenCalled();
    const target = targetOf(view);
    land(seeks.at(-1)!, target);
    expect(nav.search.reportReveal).toHaveBeenCalledWith(1, { status: "revealed" });
    expect(highlights.at(-1)?.target).toBe(target);
    expect(highlights.at(-1)?.options).toEqual({ duration: 800, easing: "ease-out" });
  });

  it("duplicate landing callbacks cannot report or animate the same reveal twice", () => {
    const state = feed(rows()); const nav = navigation(); const seeks: Seek[] = [];
    const view = render(<Fixture navigation={nav} feed={state} seeks={seeks} />);
    const seek = seeks.at(-1)!;
    land(seek, targetOf(view)); land(seek, targetOf(view));
    expect(nav.search.reportReveal).toHaveBeenCalledTimes(1);
    expect(highlights).toHaveLength(1);
  });

  it("even a canonically equivalent raw-query change cancels the old intent without A-B-A resurrection", () => {
    const state = feed(rows()); const nav = navigation(); const seeks: Seek[] = [];
    const view = render(<Fixture navigation={nav} feed={state} seeks={seeks} />);
    const pending = seeks.at(-1)!;
    view.rerender(<Fixture navigation={{ ...nav, search: { ...nav.search, query: "я  дом" } }} feed={state} seeks={seeks} />);
    expect(pending.options?.signal?.aborted).toBe(true);
    view.rerender(<Fixture navigation={nav} feed={state} seeks={seeks} />);
    land(pending, targetOf(view));
    expect(nav.search.reportReveal).not.toHaveBeenCalled();
    expect(seeks).toHaveLength(1);
  });

  it("remaps a pending target after prepend and refuses the old completion", () => {
    const state = feed(rows(), 10); const nav = navigation(1, "target", 11); const seeks: Seek[] = [];
    const view = render(<Fixture navigation={nav} feed={state} seeks={seeks} />);
    const old = seeks.at(-1)!;
    const next = applyAgentFeedPage(state, agentFeedPageFromMessages(THREAD, [message("older", "user"), ...rows()], { historyEpoch: 7 }, 9));
    view.rerender(<Fixture navigation={nav} feed={next} seeks={seeks} />);
    expect(old.options?.signal?.aborted).toBe(true);
    expect(seeks.at(-1)?.index).toBe(agentFeedUnitIds(unitsOf(next)).indexOf("msg:target"));
    expect(seeks.at(-1)?.index).toBeGreaterThan(old.index);
    land(old, targetOf(view));
    expect(nav.search.reportReveal).not.toHaveBeenCalled();
    land(seeks.at(-1)!, targetOf(view));
    expect(nav.search.reportReveal).toHaveBeenCalledTimes(1);
  });

  it("a newer target cancels the old animation and delayed work without cancelling its successor", () => {
    const state = feed(rows()); const old = navigation(); const seeks: Seek[] = [];
    const view = render(<Fixture navigation={old} feed={state} seeks={seeks} />);
    const first = seeks.at(-1)!; land(first, targetOf(view));
    const animation = highlights.at(-1)!.animation;
    const next = navigation(2, "last", 2);
    view.rerender(<Fixture navigation={next} feed={state} seeks={seeks} />);
    expect(animation.playState).toBe("idle");
    expect(highlights[0]!.cancelCount()).toBe(1);
    expect(first.options?.signal?.aborted).toBe(true);
    land(first, targetOf(view));
    land(seeks.at(-1)!, targetOf(view, "last"));
    expect(old.search.reportReveal).toHaveBeenCalledTimes(1);
    expect(next.search.reportReveal).toHaveBeenCalledWith(2, { status: "revealed" });
  });

  it.each(["close", "query", "composition", "scope", "thread", "unmount"] as const)("%s cancels the exact pending navigation and all late feedback", (change) => {
    const state = feed(rows()); const nav = navigation(); const seeks: Seek[] = [];
    const view = render(<Fixture navigation={nav} feed={state} seeks={seeks} />);
    const pending = seeks.at(-1)!; const target = targetOf(view);
    const next = { ...nav, search: { ...nav.search } };
    if (change === "close") next.search.isOpen = false;
    if (change === "query") { next.search.query = "another"; next.search.validation = parseSidechatSearchQuery("another"); }
    if (change === "composition") next.search.composing = true;
    if (change === "scope") next.sessionKey = agentFeedSessionKey("sidechat-ooc", "other", THREAD);
    if (change === "unmount") view.unmount();
    else view.rerender(<Fixture navigation={next} feed={state} seeks={seeks} threadId={change === "thread" ? "other-thread" : THREAD} />);
    expect(pending.options?.signal?.aborted).toBe(true);
    land(pending, target);
    expect(nav.search.reportReveal).not.toHaveBeenCalled();
    expect(highlights).toHaveLength(0);
  });

  it("A-B-A cannot revive a prior scope's seek even when its intent object is reused", () => {
    const state = feed(rows()); const nav = navigation(); const seeks: Seek[] = [];
    const view = render(<Fixture navigation={nav} feed={state} seeks={seeks} />);
    const old = seeks.at(-1)!;
    view.rerender(<Fixture navigation={{ ...nav, sessionKey: "other-owner" }} feed={state} seeks={seeks} />);
    view.rerender(<Fixture navigation={nav} feed={state} seeks={seeks} />);
    land(old, targetOf(view));
    expect(nav.search.reportReveal).not.toHaveBeenCalled();
    land(seeks.at(-1)!, targetOf(view));
    expect(nav.search.reportReveal).toHaveBeenCalledTimes(1);
  });

  it("does not infer deletion from an unfetched or disjoint window; waits for authoritative coverage", () => {
    const state = feed([message("later")], 20); const nav = navigation(); const seeks: Seek[] = [];
    const view = render(<Fixture navigation={nav} feed={state} seeks={seeks} />);
    expect(seeks).toHaveLength(0);
    expect(nav.search.reportReveal).not.toHaveBeenCalled();
    const covered = applyAgentFeedPage(state, agentFeedPageFromMessages(THREAD, rows(), { historyEpoch: 7, hasNewer: true }, 0));
    view.rerender(<Fixture navigation={nav} feed={covered} seeks={seeks} />);
    expect(seeks.length).toBeGreaterThan(0);
    land(seeks.at(-1)!, targetOf(view));
    expect(nav.search.reportReveal).toHaveBeenCalledWith(1, { status: "revealed" });
  });

  it("covered absence reports missing and never seeks a neighboring row", () => {
    const state = feed(rows()); const window = state.windows[0]!;
    const missing = { ...state, windows: [{ ...window, messages: window.messages.filter((row) => row.id !== "target") }] };
    const nav = navigation(); const seeks: Seek[] = [];
    render(<Fixture navigation={nav} feed={missing} seeks={seeks} />);
    expect(seeks).toHaveLength(0);
    expect(nav.search.reportReveal).toHaveBeenCalledWith(1, { status: "missing" });
  });

  it.each(["body", "role", "epoch", "stale"] as const)("a changed %s refuses the pending target before alignment", (change) => {
    const state = feed(rows()); const nav = navigation(); const seeks: Seek[] = [];
    const view = render(<Fixture navigation={nav} feed={state} seeks={seeks} />);
    const old = seeks.at(-1)!;
    const changed = { ...state, windows: state.windows.map((window) => ({ ...window,
      stale: change === "stale", messages: window.messages.map((row) => row.id !== "target" ? row : {
        ...row, content: change === "body" ? "No longer a match" : row.content,
        role: change === "role" ? "tool" as const : row.role,
      }) })) };
    if (change === "epoch") changed.historyEpoch = 8;
    view.rerender(<Fixture navigation={nav} feed={changed} seeks={seeks} />);
    expect(old.options?.signal?.aborted).toBe(true);
    expect(seeks).toHaveLength(1);
    expect(nav.search.reportReveal).toHaveBeenCalledWith(1, { status: "changed" });
    expect(highlights).toHaveLength(0);
  });

  it("an unmounted keyed target is a reveal failure, not a deleted-message verdict", () => {
    const state = feed(rows()); const nav = navigation(); const seeks: Seek[] = [];
    render(<Fixture navigation={nav} feed={state} seeks={seeks} mountedIds={[]} />);
    act(() => seeks.at(-1)?.options?.onUnavailable?.());
    expect(nav.search.reportReveal).toHaveBeenCalledWith(1, { status: "failure", error: expect.any(String) });
    expect(highlights).toHaveLength(0);
  });

  it("a wrong keyed row cannot receive geometry permission, highlight or success", () => {
    const nav = navigation(); const seeks: Seek[] = [];
    const view = render(<Fixture navigation={nav} feed={feed(rows())} seeks={seeks} />);
    land(seeks.at(-1)!, targetOf(view, "last"));
    expect(nav.search.reportReveal).not.toHaveBeenCalled();
    expect(highlights).toHaveLength(0);
    land(seeks.at(-1)!, targetOf(view));
    expect(nav.search.reportReveal).toHaveBeenCalledWith(1, { status: "revealed" });
  });

  it("landed reveals do not repeat on append/metadata renders and release their animation on finish", () => {
    const state = feed(rows()); const nav = navigation(); const seeks: Seek[] = [];
    const view = render(<Fixture navigation={nav} feed={state} seeks={seeks} />);
    land(seeks.at(-1)!, targetOf(view));
    const count = seeks.length;
    const next = applyAgentFeedPage(state, agentFeedPageFromMessages(THREAD, [...rows(), message("append")], { historyEpoch: 7 }, 0));
    view.rerender(<Fixture navigation={nav} feed={next} seeks={seeks} />);
    expect(seeks).toHaveLength(count);
    expect(highlights).toHaveLength(1);
    const animation = highlights[0]!.animation;
    act(() => animation.dispatchEvent(new Event("finish")));
    view.rerender(<Fixture navigation={{ ...nav, search: { ...nav.search, reveal: null } }} feed={next} seeks={seeks} />);
    expect(nav.search.reportReveal).toHaveBeenCalledTimes(1);
    expect(highlights[0]!.cancelCount()).toBe(0); // A finished animation is no longer retained by the bridge.
  });

  it("the real sidechat list/core lands on the actual message, not its grouped caption, without any feed reads", async () => {
    const state = feed(rows()); const nav = navigation();
    const view = render(realList(state, nav));
    await waitFor(() => expect(nav.search.reportReveal).toHaveBeenCalledWith(1, { status: "revealed" }));
    const row = targetOf(view);
    expect(row.textContent).toContain("Я ДОМ target");
    expect(highlights.some((entry) => entry.target === row)).toBe(true);
    expect(view.container.querySelectorAll("[data-virtuoso-scroller]")).toHaveLength(1);
    expect(draftOf(view).value).toBe("Unsent composer text");
    expect(view.getByRole("button", { name: "scroll_to_bottom" })).toBeDefined();
  });

  it.each(["wheel", "touch", "key", "thumb"] as const)("real %s intent cancels the search handle and closing cannot move or reset the pending draft", async (input) => {
    const state = feed(rows()); const nav = navigation();
    const view = render(realList(state, nav));
    await waitFor(() => expect(nav.search.reportReveal).toHaveBeenCalledTimes(1));
    const viewport = view.container.querySelector<HTMLElement>("[data-virtuoso-scroller]")!;
    Object.defineProperties(viewport, { clientHeight: { configurable: true, value: 400 }, scrollHeight: { configurable: true, value: 2000 },
      clientWidth: { configurable: true, value: 300 }, scrollWidth: { configurable: true, value: 300 } });
    await act(async () => { viewport.scrollTop = 300; fireEvent.scroll(viewport); });
    expect(nav.search.cancelReveal).not.toHaveBeenCalled();
    if (input === "wheel") fireEvent.wheel(viewport, { deltaY: -100 });
    else if (input === "touch") fireEvent.touchMove(viewport);
    else if (input === "key") fireEvent.keyDown(viewport, { key: "PageUp" });
    else {
      await waitFor(() => expect(view.container.querySelector("[data-scroll-thumb]")).not.toBeNull());
      fireEvent.pointerDown(view.container.querySelector("[data-scroll-thumb]")!, { button: 0, pointerId: 1 });
    }
    expect(nav.search.cancelReveal).toHaveBeenCalled();
    view.rerender(realList(state, { ...nav, search: { ...nav.search, isOpen: false, reveal: null } }));
    expect(viewport.scrollTop).toBe(300);
    expect(draftOf(view).value).toBe("Unsent composer text");
    expect(highlights[0]!.cancelCount()).toBe(1);
  });

  it("real search and feed hooks reveal an unloaded neighborhood once, without bridging or losing the composer", async () => {
    const headPage = agentFeedPageFromMessages(THREAD, [message("head")], { historyEpoch: 7, hasOlder: true }, 50);
    const aroundPage = agentFeedPageFromMessages(THREAD, rows(), { historyEpoch: 7, head: headPage.head, hasNewer: true });
    const reads: Parameters<typeof getAgentFeedPage>[1][] = [];
    let releaseAround: (page: AgentFeedResponse) => void = () => { throw new Error("Around read not parked"); };
    const parked = new Promise<AgentFeedResponse>((resolve) => { releaseAround = resolve; });
    const feedPage: typeof getAgentFeedPage = async (_thread, query) => {
      reads.push(query);
      if (query?.aroundMessageId) return parked;
      return headPage;
    };
    const searchPage: typeof getSidechatSearchPage = async () => ({ threadId: THREAD, historyEpoch: 7,
      head: headPage.head, results: navigation().search.results.slice(), hasMore: false, nextCursor: null, scanComplete: true });
    const jobs = new Set<() => void>();
    const schedule = (work: () => void) => { jobs.add(work); return () => { jobs.delete(work); }; };
    const active: { search: ReturnType<typeof useSidechatSearch> | null; feed: UseAgentFeedResult | null } = { search: null, feed: null };
    function Integrated() {
      const currentFeed = useAgentFeed({ kind: "sidechat-ooc", ownerKey: "owner", threadId: THREAD, feedPage });
      const search = useSidechatSearch({ kind: "sidechat-ooc", ownerKey: "owner", threadId: THREAD,
        search: searchPage, feed: currentFeed.feed, loadAround: currentFeed.loadAround, schedule });
      active.search = search; active.feed = currentFeed;
      return <TooltipProvider><VirtuosoMockContext.Provider value={{ viewportHeight: 400, itemHeight: 40 }}>
        <AgentFeedFeedbackProvider feed={currentFeed}><AgentMessageList kind="sidechat-ooc" threadId={THREAD}
          pageWindows={currentFeed.feed?.windows} pendingUserContent="" searchNavigation={{ sessionKey: SESSION, search }} />
        </AgentFeedFeedbackProvider></VirtuosoMockContext.Provider><textarea aria-label="Draft" defaultValue="Kept draft" /></TooltipProvider>;
    }
    const view = render(<Integrated />);
    try {
      await waitFor(() => expect(active.feed?.feed?.windows).toHaveLength(1));
      act(() => { active.search!.open(); active.search!.setQuery("я дом"); });
      act(() => { for (const job of [...jobs]) { jobs.delete(job); job(); } });
      await waitFor(() => expect(active.search?.results).toHaveLength(1));
      act(() => active.search!.selectHit(active.search!.results[0]!));
      expect(active.search?.reveal?.status).toBe("loading");
      expect(highlights).toHaveLength(0);
      await act(async () => { releaseAround(aroundPage); });
      await waitFor(() => expect(active.search?.reveal?.status).toBe("revealed"));
      expect(reads).toHaveLength(2);
      expect(reads[1]?.aroundMessageId).toBe("target");
      expect(active.feed?.feed?.windows).toHaveLength(2); // Disjoint windows stay disjoint: no load-all bridge.
      expect(targetOf(view).textContent).toContain("Я ДОМ target");
      const draft = draftOf(view);
      fireEvent.change(draft, { target: { value: "Still editing" } });
      fireEvent.click(view.getByRole("button", { name: "scroll_to_bottom" }));
      expect(active.search?.reveal?.status).toBe("cancelled");
      expect(view.queryByRole("button", { name: "scroll_to_bottom" })).toBeNull();
      act(() => active.search!.close());
      expect(draftOf(view)).toBe(draft);
      expect(draftOf(view).value).toBe("Still editing");
      expect(active.search?.results).toHaveLength(0);
      expect(reads).toHaveLength(2);
      expect(highlights[0]!.cancelCount()).toBe(1);
    } finally { releaseAround(aroundPage); view.unmount(); }
  });

  it("real virtualized prefix reveal mounts only a bounded window and addresses its exact message unit", async () => {
    const messages = Array.from({ length: 1000 }, (_, i) => message(`m${i}`, i % 2 === 0 ? "user" : "assistant"));
    const state = feed(messages); const nav = navigation(1, "m3", 3);
    const view = render(realList(state, nav));
    await waitFor(() => expect(nav.search.reportReveal).toHaveBeenCalledWith(1, { status: "revealed" }));
    expect(targetOf(view, "m3").textContent).toContain("Я ДОМ m3");
    // 100 stable-tail + 100 (4000px) overscan + 10 mock viewport rows.
    expect(view.container.querySelectorAll("[data-scroller-message-id]").length).toBeLessThanOrEqual(210);
    expect(highlights.some((entry) => entry.target.dataset.scrollerMessageId === "msg:m3")).toBe(true);
  });
});
