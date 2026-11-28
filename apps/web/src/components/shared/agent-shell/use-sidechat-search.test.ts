/** SQC-5b: real search/feed hooks and shared grammar, per-test transport and
 * clock adapters. No module/global mocks, real timers, DB or model calls.
 * The deliberately abort-ignoring reads prove late guards independently.
 */
import { describe, expect, it } from "bun:test";
import type { AgentFeedQuery, AgentFeedResponse, SidechatSearchResponse, SidechatSearchResult } from "@vibe-tavern/api-contracts";
import { useDomEnv } from "../../../../test/dom-env.js";
import { SidechatSearchStaleError, type getSidechatSearchPage } from "../../../api/sidechat-search-api.js";
import { agentFeedSessionKey, useAgentFeed, type AgentFeedAroundOperation, type AgentFeedAroundOutcome } from "./use-agent-feed.js";
import { useSidechatSearch, type UseSidechatSearchArgs, type SidechatSearchSchedule } from "./use-sidechat-search.js";

useDomEnv();
const { act, renderHook } = await import("@testing-library/react");
const BASE = Date.parse("2026-11-28T00:00:00.000Z");
const position = (n: number): SidechatSearchResult["position"] => ({ record: "message", id: `m${n}`, seq: n, createdAt: new Date(BASE + n).toISOString() });
const TOP = position(1000);
function hit(n: number): SidechatSearchResult {
  return { messageId: `m${n}`, role: "assistant", createdAt: position(n).createdAt, position: position(n), snippet: `needle m${n}`, matches: [{ start: 0, end: 6 }] };
}
function page(ids: number[], over: Partial<SidechatSearchResponse> = {}): SidechatSearchResponse {
  return { threadId: "A", historyEpoch: 0, head: TOP, results: ids.map(hit), hasMore: false, nextCursor: null, scanComplete: true, ...over };
}
function parked<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function clock() {
  let now = 0;
  const tasks: Array<{ at: number; delay: number; active: boolean; work: () => void }> = [];
  const schedule: SidechatSearchSchedule = (work, delay) => {
    const task = { at: now + delay, delay, active: true, work }; tasks.push(task);
    return () => { task.active = false; };
  };
  return { tasks, schedule, advance(ms: number) {
    now += ms;
    for (const task of [...tasks]) if (task.active && task.at <= now) { task.active = false; task.work(); }
  } };
}
type AroundIdentity = Pick<AgentFeedAroundOutcome, "sessionKey" | "threadId" | "messageId" | "generation" | "requestId"> & { threadId: string };
function heldAround(identity: AroundIdentity) {
  const pending = parked<AgentFeedAroundOutcome>();
  let cancellations = 0;
  // Intentionally ignores cancel, just as the scripted search ignores abort.
  const operation: AgentFeedAroundOperation = { completion: pending.promise, cancel: () => { cancellations += 1; } };
  return { operation, pending, cancelled: () => cancellations, ready: (epoch = 0): AgentFeedAroundOutcome => ({ ...identity, status: "ready", historyEpoch: epoch }) };
}
function harness(over: Partial<UseSidechatSearchArgs> = {}) {
  const time = clock();
  const calls: Array<{ threadId: string; query: Parameters<typeof getSidechatSearchPage>[1]; signal: AbortSignal }> = [];
  const aroundCalls: Array<{ identity: AroundIdentity; expected: number | undefined }> = [];
  let handler: (call: typeof calls[number]) => SidechatSearchResponse | Promise<SidechatSearchResponse> = () => page([3, 2, 1]);
  let aroundHandler = (identity: AroundIdentity, expected: number | undefined): AgentFeedAroundOperation => ({ completion: Promise.resolve({ ...identity, status: "ready", historyEpoch: expected ?? 0 }), cancel: () => {} });
  const search: typeof getSidechatSearchPage = async (threadId, query, signal) => {
    if (signal === undefined) throw new Error("The controller must provide its native abort signal");
    const call = { threadId, query: { ...query }, signal }; calls.push(call); return handler(call);
  };
  let props: UseSidechatSearchArgs;
  const loadAround: UseSidechatSearchArgs["loadAround"] = (messageId, expected) => {
    if (props.threadId === null) throw new Error("No thread was resolved");
    const identity = { sessionKey: agentFeedSessionKey(props.kind, props.ownerKey, props.threadId), threadId: props.threadId, messageId, generation: 1, requestId: aroundCalls.length + 1 };
    aroundCalls.push({ identity, expected }); return aroundHandler(identity, expected);
  };
  props = { kind: "sidechat-ooc", ownerKey: "own", threadId: "A", search, loadAround, feed: { threadId: "A", historyEpoch: 0, head: TOP }, schedule: time.schedule, ...over };
  const view = renderHook<ReturnType<typeof useSidechatSearch>, UseSidechatSearchArgs>((next) => { props = next; return useSidechatSearch(next); }, { initialProps: props });
  return { ...view, calls, aroundCalls, time,
    searchWith: (next: typeof handler) => { handler = next; },
    aroundWith: (next: typeof aroundHandler) => { aroundHandler = next; },
    rerenderWith: (next: Partial<UseSidechatSearchArgs>) => view.rerender({ ...props, ...next }),
    async advance(ms = 200) { await act(async () => { time.advance(ms); }); },
    async start(query = "needle") { act(() => { view.result.current.open(); view.result.current.setQuery(query); }); await act(async () => { time.advance(200); }); },
  };
}
const ids = (state: ReturnType<typeof useSidechatSearch>) => state.results.map((row) => row.messageId);

it("shares the existing feed's exact session identity instead of copying a search-only formula", () => {
  expect(agentFeedSessionKey("sidechat-ooc", "own", "A")).toBe("sidechat-ooc\nown\nA");
  expect(agentFeedSessionKey("sidechat-ooc", "own", null)).toBe("sidechat-ooc\nown\n");
  expect(agentFeedSessionKey("sidechat-ooc", "other", "A")).not.toBe(agentFeedSessionKey("sidechat-ooc", "own", "A"));
});

describe("query and debounce", () => {
  it("does not search a closed panel and dispatches the exact raw input only after 200ms", async () => {
    const h = harness();
    act(() => h.result.current.setQuery("  NeEdLe  "));
    await h.advance(1000); expect(h.calls).toHaveLength(0);
    act(() => h.result.current.open());
    expect(h.result.current.phase).toBe("debouncing");
    await h.advance(199); expect(h.calls).toHaveLength(0);
    await h.advance(1);
    expect(h.calls).toHaveLength(1); expect(h.calls[0]?.query).toEqual({ q: "  NeEdLe  " });
    expect(h.calls[0]?.signal.aborted).toBe(false); expect(h.result.current.phase).toBe("ready");
  });
  it("rejects a cancelled debounce callback even if the clock invokes it late", async () => {
    const h = harness();
    act(() => { h.result.current.open(); h.result.current.setQuery("first"); });
    const old = h.time.tasks.at(-1)!;
    act(() => h.result.current.setQuery("second"));
    expect(old.active).toBe(false);
    act(() => old.work()); expect(h.calls).toHaveLength(0);
    await h.advance(); expect(h.calls.map((call) => call.query.q)).toEqual(["second"]);
  });
  for (const [query, error] of [
    ["", "empty"], ["  ", "empty"], ["ab", "too-short"], ['""', "empty-phrase"],
    ['"needle', "unterminated-quote"], ['a"bc', "quote-boundary"], ["a".repeat(257), "too-long"],
  ] as const) {
    it(`keeps ${error} as grammar feedback, never an exhausted zero-result search (${JSON.stringify(query.slice(0, 12))})`, async () => {
      const h = harness(); await h.start(); expect(h.result.current.results).toHaveLength(3);
      act(() => h.result.current.setQuery(query)); await h.advance(1000);
      expect(h.calls).toHaveLength(1); expect(h.result.current.results).toHaveLength(0);
      expect(h.result.current.validation).toEqual({ ok: false, error });
      expect(h.result.current.phase).toBe(error === "empty" ? "empty" : "invalid");
      expect(h.result.current.scanComplete).toBe(false); expect(h.result.current.nextCursor).toBeNull();
    });
  }
  for (const query of ["a b", "\u044f \u043e\u043d", '"\u044f \u0434\u043e\u043c"', '"\u0442\u044b \u0438 \u044f"', '"a""bc"', "OR NOT NEAR * % _", "\u0130ab"]) {
    it(`uses the shared grammar without per-term restrictions for ${JSON.stringify(query)}`, async () => {
      const h = harness(); await h.start(query);
      expect(h.result.current.validation.ok).toBe(true); expect(h.calls[0]?.query.q).toBe(query);
      expect(h.result.current.phase).toBe("ready"); expect(h.calls).toHaveLength(1);
    });
  }
  it("pauses IME dispatch and hit activation, then debounces the final composition", async () => {
    const h = harness(); await h.start(); const oldHit = h.result.current.results[0]!;
    act(() => { h.result.current.setComposing(true); h.result.current.setQuery("intermediate"); h.result.current.selectHit(oldHit); });
    await h.advance(1000); expect(h.calls).toHaveLength(1); expect(h.aroundCalls).toHaveLength(0);
    expect(h.result.current.phase).toBe("composing");
    act(() => { h.result.current.setQuery("final text"); h.result.current.setComposing(false); });
    await h.advance(199); expect(h.calls).toHaveLength(1);
    await h.advance(1); expect(h.calls.at(-1)?.query.q).toBe("final text");
  });
  it("waits for the actual resolved thread without creating or choosing another session", async () => {
    const h = harness({ threadId: null, feed: null }); await h.start();
    expect(h.result.current.phase).toBe("waiting"); expect(h.calls).toHaveLength(0);
    h.searchWith(() => page([1], { threadId: "B" })); h.rerenderWith({ threadId: "B" });
    await h.advance(); expect(h.calls.map((call) => call.threadId)).toEqual(["B"]);
    expect(h.result.current.query).toBe("needle"); expect(h.result.current.phase).toBe("ready");
  });
  it("does not emulate a missing host capability with any other transport", async () => {
    const h = harness({ search: undefined }); await h.start();
    expect(h.result.current.phase).toBe("unavailable"); expect(h.calls).toHaveLength(0); expect(h.aroundCalls).toHaveLength(0);
  });
});

describe("explicit pages and snapshot authority", () => {
  it("distinguishes completed emptiness from an incomplete empty scan and never auto-scans", async () => {
    const h = harness(); h.searchWith(() => page([])); await h.start();
    expect(h.result.current.phase).toBe("ready"); expect(h.result.current.scanComplete).toBe(true);
    act(() => h.result.current.loadMore()); expect(h.calls).toHaveLength(1);
    h.searchWith(({ query }) => query.before === undefined ? page([], { hasMore: true, nextCursor: "c1", scanComplete: false })
      : query.before === "c1" ? page([], { hasMore: true, nextCursor: "c2", scanComplete: false }) : page([1]));
    await act(async () => h.result.current.refresh());
    expect(h.result.current.scanComplete).toBe(false); expect(h.result.current.hasMore).toBe(true);
    await h.advance(10000); expect(h.calls).toHaveLength(2);
    await act(async () => h.result.current.loadMore());
    expect(h.result.current.results).toHaveLength(0); expect(h.result.current.nextCursor).toBe("c2");
    await act(async () => h.result.current.loadMore());
    expect(ids(h.result.current)).toEqual(["m1"]); expect(h.result.current.scanComplete).toBe(true);
    expect(h.calls.map((call) => call.query.before)).toEqual([undefined, undefined, "c1", "c2"]);
  });
  it("appends in server order and deduplicates overlap without replacing earlier hit references", async () => {
    const h = harness(); h.searchWith(({ query }) => query.before === undefined
      ? page([3, 2], { hasMore: true, nextCursor: "c1", scanComplete: false }) : page([2, 1]));
    await h.start(); const first = h.result.current.results[0], second = h.result.current.results[1];
    await act(async () => h.result.current.loadMore());
    expect(ids(h.result.current)).toEqual(["m3", "m2", "m1"]);
    expect(h.result.current.results[0]).toBe(first); expect(h.result.current.results[1]).toBe(second);
    expect(h.calls.at(-1)?.query).toEqual({ q: "needle", before: "c1" });
  });
  it("retains every explicitly requested page beyond a sliding-window-sized result set", async () => {
    const h = harness(); let index = 0;
    h.searchWith(() => { const at = index++; return page(Array.from({ length: 30 }, (_, i) => 1000 - at * 30 - i),
      { hasMore: at < 13, nextCursor: at < 13 ? `c${at + 1}` : null, scanComplete: at === 13 }); });
    await h.start(); const first = h.result.current.results[0];
    for (let i = 0; i < 13; i++) await act(async () => h.result.current.loadMore());
    expect(h.calls).toHaveLength(14); expect(h.result.current.results).toHaveLength(420);
    expect(h.result.current.results[0]).toBe(first); expect(h.result.current.results.at(-1)?.messageId).toBe("m581");
    await h.advance(10000); expect(h.calls).toHaveLength(14);
    act(() => h.result.current.close());
    expect(h.result.current.results).toHaveLength(0); expect(h.result.current.snapshot).toBeNull(); expect(h.result.current.nextCursor).toBeNull();
  });
  it("keeps one active continuation and an old response cannot clear a newer query's loading state", async () => {
    const h = harness(); const older = parked<SidechatSearchResponse>(), latest = parked<SidechatSearchResponse>();
    h.searchWith(() => page([3], { hasMore: true, nextCursor: "c1", scanComplete: false })); await h.start();
    h.searchWith(({ query }) => query.before === "c1" ? older.promise : latest.promise);
    try {
      act(() => { h.result.current.loadMore(); h.result.current.loadMore(); }); expect(h.calls).toHaveLength(2);
      act(() => h.result.current.setQuery("changed")); await h.advance(); expect(h.calls[1]?.signal.aborted).toBe(true);
      await act(async () => older.resolve(page([2])));
      expect(h.result.current.phase).toBe("loading"); expect(h.result.current.results).toHaveLength(0);
      await act(async () => latest.resolve(page([1]))); expect(ids(h.result.current)).toEqual(["m1"]);
    } finally { await act(async () => { older.resolve(page([2])); latest.resolve(page([1])); }); }
  });
  it("retains prefix/query/cursor on continuation failure and retries only that exact cursor", async () => {
    const h = harness(); h.searchWith(() => page([3], { hasMore: true, nextCursor: "opaque+/=", scanComplete: false })); await h.start();
    const prefix = h.result.current.results, snapshot = h.result.current.snapshot;
    h.searchWith(() => Promise.reject(new Error("page offline"))); await act(async () => h.result.current.loadMore());
    expect(h.result.current.phase).toBe("ready"); expect(h.result.current.moreError).toBe("page offline");
    expect(h.result.current.results).toBe(prefix); expect(h.result.current.snapshot).toBe(snapshot);
    expect(h.result.current.nextCursor).toBe("opaque+/="); expect(h.result.current.query).toBe("needle");
    h.searchWith(() => page([2])); await act(async () => h.result.current.retry());
    expect(h.calls.map((call) => call.query.before)).toEqual([undefined, "opaque+/=", "opaque+/="]);
    expect(ids(h.result.current)).toEqual(["m3", "m2"]); expect(h.result.current.moreError).toBeNull();
  });
  it("reports a first-page failure and permits explicit retry without an implicit loop", async () => {
    const h = harness(); h.searchWith(() => Promise.reject(new Error("first offline"))); await h.start();
    expect(h.result.current.phase).toBe("error"); expect(h.result.current.error).toBe("first offline");
    await h.advance(10000); expect(h.calls).toHaveLength(1);
    h.searchWith(() => page([1])); await act(async () => h.result.current.retry());
    expect(h.result.current.phase).toBe("ready"); expect(h.calls.map((call) => call.query)).toEqual([{ q: "needle" }, { q: "needle" }]);
  });
  it("refuses a foreign thread response instead of caching or revealing its rows", async () => {
    const h = harness(); h.searchWith(() => page([1], { threadId: "B" })); await h.start();
    expect(h.result.current.phase).toBe("error"); expect(h.result.current.results).toHaveLength(0); expect(h.aroundCalls).toHaveLength(0);
  });
  it("requires explicit refresh after typed stale, then replaces instead of mixing snapshots", async () => {
    const h = harness(); h.searchWith(() => page([3], { hasMore: true, nextCursor: "old", scanComplete: false })); await h.start();
    const retained = h.result.current.results;
    h.searchWith(() => Promise.reject(new SidechatSearchStaleError("expired", "SIDECHAT_SEARCH_STALE", 2)));
    await act(async () => h.result.current.loadMore());
    expect(h.result.current.phase).toBe("stale"); expect(h.result.current.results).toBe(retained);
    expect(h.result.current.hasMore).toBe(false); expect(h.result.current.nextCursor).toBeNull();
    await act(async () => h.result.current.retry()); await h.advance(10000); expect(h.calls).toHaveLength(2);
    h.searchWith(() => page([1], { historyEpoch: 2, head: position(1001) })); await act(async () => h.result.current.refresh());
    expect(ids(h.result.current)).toEqual(["m1"]); expect(h.result.current.snapshot?.historyEpoch).toBe(2);
    expect(h.calls.at(-1)?.query).toEqual({ q: "needle" }); expect(h.result.current.phase).toBe("ready");
  });
  for (const changed of ["epoch", "head"] as const) {
    it(`refuses a continuation from another ${changed} without merging it`, async () => {
      const h = harness(); h.searchWith(() => page([3], { hasMore: true, nextCursor: "c1", scanComplete: false })); await h.start();
      h.searchWith(() => page([2], changed === "epoch" ? { historyEpoch: 1 } : { head: position(1001) }));
      await act(async () => h.result.current.loadMore());
      expect(h.result.current.phase).toBe("stale"); expect(ids(h.result.current)).toEqual(["m3"]); expect(h.result.current.nextCursor).toBeNull();
    });
    it(`invalidates cached hits on observed feed ${changed}, not on equal metadata or token-only rerenders`, async () => {
      const h = harness(); await h.start(); const retained = h.result.current.results;
      for (let i = 0; i < 4; i++) h.rerenderWith({ feed: { threadId: "A", historyEpoch: 0, head: { ...TOP } } });
      expect(h.result.current.phase).toBe("ready"); expect(h.calls).toHaveLength(1); expect(h.result.current.results).toBe(retained);
      h.rerenderWith({ feed: { threadId: "A", historyEpoch: changed === "epoch" ? 1 : 0, head: changed === "head" ? position(1001) : TOP } });
      expect(h.result.current.phase).toBe("stale"); expect(h.result.current.results).toBe(retained); await h.advance(); expect(h.calls).toHaveLength(1);
    });
  }
  it("aborts a first read when a known append head changes and refuses its late response", async () => {
    const h = harness(); const pending = parked<SidechatSearchResponse>(); h.searchWith(() => pending.promise);
    try {
      await h.start(); h.rerenderWith({ feed: { threadId: "A", historyEpoch: 0, head: position(1001) } });
      expect(h.calls[0]?.signal.aborted).toBe(true); expect(h.result.current.phase).toBe("stale");
      await act(async () => pending.resolve(page([1]))); expect(h.result.current.results).toHaveLength(0);
      await h.advance(); expect(h.calls).toHaveLength(1);
    } finally { await act(async () => pending.resolve(page([1]))); }
  });
  it("refuses an initial search response behind the newly resolved feed epoch", async () => {
    const h = harness({ feed: null }); const pending = parked<SidechatSearchResponse>(); h.searchWith(() => pending.promise);
    try {
      await h.start(); h.rerenderWith({ feed: { threadId: "A", historyEpoch: 2, head: TOP } });
      await act(async () => pending.resolve(page([1])));
      expect(h.result.current.phase).toBe("stale"); expect(h.result.current.results).toHaveLength(0); expect(h.result.current.staleEpoch).toBe(2);
    } finally { await act(async () => pending.resolve(page([1]))); }
  });
  it("retains displayed rows on an explicit refresh failure and retries page one without mixing", async () => {
    const h = harness(); await h.start(); const retained = h.result.current.results;
    h.searchWith(() => Promise.reject(new Error("refresh offline"))); await act(async () => h.result.current.refresh());
    expect(h.result.current.phase).toBe("error"); expect(h.result.current.results).toBe(retained); expect(h.result.current.query).toBe("needle");
    h.searchWith(() => page([99])); await act(async () => h.result.current.retry());
    expect(ids(h.result.current)).toEqual(["m99"]); expect(h.calls.at(-1)?.query).toEqual({ q: "needle" });
  });
  it("does not mistake a covered-page head regression for a new append", async () => {
    const h = harness(); await h.start();
    h.rerenderWith({ feed: { threadId: "A", historyEpoch: 0, head: position(999) } });
    expect(h.result.current.phase).toBe("ready"); expect(h.calls).toHaveLength(1);
    h.rerenderWith({ feed: { threadId: "A", historyEpoch: 0, head: position(1001) } });
    expect(h.result.current.phase).toBe("stale");
  });
  it("allows a feed head to catch up exactly to an already newer search head", async () => {
    const h = harness(); h.searchWith(() => page([1], { head: position(1001) })); await h.start();
    h.rerenderWith({ feed: { threadId: "A", historyEpoch: 0, head: position(1001) } });
    expect(h.result.current.phase).toBe("ready");
    h.rerenderWith({ feed: { threadId: "A", historyEpoch: 0, head: position(1002) } });
    expect(h.result.current.phase).toBe("stale"); expect(h.calls).toHaveLength(1);
  });
  it("does not equate an eligible search head with the first merged feed event head", async () => {
    const h = harness({ feed: null }); await h.start();
    h.rerenderWith({ feed: { threadId: "A", historyEpoch: 0, head: { ...position(1001), record: "event" } } });
    expect(h.result.current.phase).toBe("ready"); expect(h.result.current.snapshot?.head).toEqual(TOP);
    h.rerenderWith({ feed: { threadId: "A", historyEpoch: 0, head: { ...position(1002), record: "event" } } });
    expect(h.result.current.phase).toBe("stale"); expect(h.calls).toHaveLength(1);
  });
  it("allows the feed to catch up to an already newer search snapshot without falsely expiring it", async () => {
    const h = harness(); h.searchWith(() => page([1], { historyEpoch: 2 })); await h.start();
    h.rerenderWith({ feed: { threadId: "A", historyEpoch: 2, head: TOP } });
    expect(h.result.current.phase).toBe("ready"); expect(h.result.current.snapshot?.historyEpoch).toBe(2);
    h.rerenderWith({ feed: { threadId: "A", historyEpoch: 2, head: position(1001) } });
    expect(h.result.current.phase).toBe("stale"); expect(h.calls).toHaveLength(1);
  });
});

describe("late reads and real scope lifetime", () => {
  it("rejects query A-B-A responses and late errors independently of transport abort", async () => {
    const h = harness(); const first = parked<SidechatSearchResponse>(), middle = parked<SidechatSearchResponse>(), last = parked<SidechatSearchResponse>();
    h.searchWith(() => h.calls.length === 1 ? first.promise : h.calls.length === 2 ? middle.promise : last.promise);
    try {
      await h.start("alpha"); act(() => h.result.current.setQuery("bravo")); await h.advance();
      act(() => h.result.current.setQuery("alpha")); await h.advance();
      expect(h.calls.map((call) => call.signal.aborted)).toEqual([true, true, false]);
      await act(async () => first.resolve(page([3]))); expect(h.result.current.phase).toBe("loading");
      await act(async () => last.resolve(page([1]))); await act(async () => middle.reject(new Error("late error")));
      expect(ids(h.result.current)).toEqual(["m1"]); expect(h.result.current.error).toBeNull(); expect(h.result.current.query).toBe("alpha");
    } finally { await act(async () => { first.resolve(page([3])); middle.resolve(page([2])); last.resolve(page([1])); }); }
  });
  it("rejects owner A-B-A responses and obsolete action closures even with the same thread ID", async () => {
    const h = harness(); const old = parked<SidechatSearchResponse>();
    h.searchWith(() => h.calls.length === 1 ? old.promise : page([h.calls.length]));
    try {
      await h.start(); const obsolete = h.result.current.setQuery;
      h.rerenderWith({ ownerKey: "other" }); await h.advance(); h.rerenderWith({ ownerKey: "own" }); await h.advance();
      const retained = h.result.current.results;
      act(() => obsolete("foreign query")); await act(async () => old.resolve(page([99])));
      expect(h.result.current.query).toBe("needle"); expect(h.result.current.results).toBe(retained);
      expect(h.calls).toHaveLength(3); expect(h.calls[0]?.signal.aborted).toBe(true); expect(ids(h.result.current)).toEqual(["m3"]);
    } finally { await act(async () => old.resolve(page([99]))); }
  });
  it("clears the cache on close, aborts its read and does not accept a late page or restart by itself", async () => {
    const h = harness(); const pending = parked<SidechatSearchResponse>(); h.searchWith(() => pending.promise);
    try {
      await h.start(); act(() => h.result.current.close()); expect(h.calls[0]?.signal.aborted).toBe(true);
      await act(async () => pending.resolve(page([1]))); await h.advance(10000);
      expect(h.result.current.phase).toBe("closed"); expect(h.result.current.results).toHaveLength(0); expect(h.calls).toHaveLength(1);
      h.searchWith(() => page([2])); act(() => h.result.current.open()); await h.advance();
      expect(ids(h.result.current)).toEqual(["m2"]); expect(h.calls.at(-1)?.query.before).toBeUndefined();
    } finally { await act(async () => pending.resolve(page([1]))); }
  });
  it("aborts a mounted read and rejects later action calls after unmount", async () => {
    const h = harness(); const pending = parked<SidechatSearchResponse>(); h.searchWith(() => pending.promise);
    try {
      await h.start(); const old = h.result.current.refresh; h.unmount();
      expect(h.calls[0]?.signal.aborted).toBe(true); act(() => old()); await h.advance(10000); expect(h.calls).toHaveLength(1);
    } finally { await act(async () => pending.resolve(page([1]))); }
  });
});

describe("scoped reveal intent, not a second feed loader", () => {
  it("loads the exact current hit at its search epoch and exposes the authoritative ready identity", async () => {
    const h = harness(); await h.start(); const selected = h.result.current.results[1]!;
    await act(async () => h.result.current.selectHit(selected));
    expect(h.aroundCalls.map((call) => [call.identity.messageId, call.expected])).toEqual([["m2", 0]]);
    const reveal = h.result.current.reveal;
    expect(reveal?.status).toBe("ready");
    if (reveal?.status !== "ready") throw new Error("Expected a ready reveal intent");
    expect(reveal.intent).toMatchObject({ messageId: "m2", threadId: "A", sessionKey: agentFeedSessionKey("sidechat-ooc", "own", "A"), historyEpoch: 0, query: { terms: ["needle"] } });
    act(() => h.result.current.reportReveal(reveal.id + 1, { status: "revealed" })); expect(h.result.current.reveal?.status).toBe("ready");
    act(() => h.result.current.reportReveal(reveal.id, { status: "revealed" }));
    const finished = h.result.current.reveal;
    expect(finished?.status).toBe("revealed");
    if (finished?.status !== "revealed") throw new Error("Expected revealed state");
    expect(finished.intent).toBe(reveal.intent);
    act(() => h.result.current.cancelReveal(reveal.id + 1)); expect(h.result.current.reveal?.status).toBe("revealed");
    act(() => h.result.current.cancelReveal(reveal.id)); expect(h.result.current.reveal?.status).toBe("cancelled");
    expect(h.calls).toHaveLength(1); expect(h.aroundCalls).toHaveLength(1);
  });
  it("cancels an earlier target and independently refuses its late ready completion", async () => {
    const h = harness(); await h.start(); const held: ReturnType<typeof heldAround>[] = [];
    h.aroundWith((identity) => { const job = heldAround(identity); held.push(job); return job.operation; });
    try {
      act(() => h.result.current.selectHit(h.result.current.results[0]!));
      act(() => h.result.current.selectHit(h.result.current.results[1]!));
      expect(held[0]?.cancelled()).toBe(1);
      await act(async () => held[0]!.pending.resolve(held[0]!.ready())); expect(h.result.current.reveal?.status).toBe("loading");
      await act(async () => held[1]!.pending.resolve(held[1]!.ready()));
      expect(h.result.current.reveal).toMatchObject({ status: "ready", messageId: "m2" });
    } finally { await act(async () => { for (const job of held) job.pending.resolve(job.ready()); }); }
  });
  it("rejects an obsolete selection callback even when the host reuses the same hit objects", async () => {
    const h = harness(); const shared = page([3, 2, 1]); h.searchWith(() => shared); await h.start();
    const oldSelect = h.result.current.selectHit, oldHit = h.result.current.results[0]!;
    act(() => h.result.current.setQuery("NEEDLE")); await h.advance();
    expect(h.result.current.results[0]).toBe(oldHit);
    await act(async () => oldSelect(oldHit)); expect(h.aroundCalls).toHaveLength(0);
    await act(async () => h.result.current.selectHit(h.result.current.results[0]!)); expect(h.aroundCalls).toHaveLength(1);
  });
  it("cancels only the selected pending reveal and cannot unlock or clear its successor", async () => {
    const h = harness(); await h.start(); const held: ReturnType<typeof heldAround>[] = [];
    h.aroundWith((identity) => { const job = heldAround(identity); held.push(job); return job.operation; });
    try {
      act(() => h.result.current.selectHit(h.result.current.results[0]!)); const firstId = h.result.current.reveal!.id;
      act(() => h.result.current.cancelReveal(firstId));
      expect(held[0]?.cancelled()).toBe(1); expect(h.result.current.reveal?.status).toBe("cancelled");
      act(() => h.result.current.selectHit(h.result.current.results[1]!));
      act(() => h.result.current.cancelReveal(firstId)); expect(held[1]?.cancelled()).toBe(0);
      await act(async () => held[0]!.pending.resolve(held[0]!.ready())); expect(h.result.current.reveal?.status).toBe("loading");
      await act(async () => held[1]!.pending.resolve(held[1]!.ready()));
      expect(h.result.current.reveal).toMatchObject({ status: "ready", messageId: "m2" });
    } finally { await act(async () => { for (const job of held) job.pending.resolve(job.ready()); }); }
  });
  for (const exit of ["close", "unmount"] as const) {
    it(`cancels pending reveal on ${exit} and rejects its ignored-cancel completion`, async () => {
      const h = harness(); await h.start(); const held: ReturnType<typeof heldAround>[] = [];
      h.aroundWith((identity) => { const job = heldAround(identity); held.push(job); return job.operation; });
      try {
        act(() => h.result.current.selectHit(h.result.current.results[0]!)); const old = h.result.current.selectHit, hit = h.result.current.results[0]!;
        if (exit === "close") act(() => h.result.current.close()); else h.unmount();
        expect(held[0]?.cancelled()).toBe(1);
        await act(async () => { held[0]!.pending.resolve(held[0]!.ready()); old(hit); });
        expect(h.aroundCalls).toHaveLength(1); expect(h.calls).toHaveLength(1);
        if (exit === "close") { expect(h.result.current.phase).toBe("closed"); expect(h.result.current.reveal).toBeNull(); }
      } finally { await act(async () => { for (const job of held) job.pending.resolve(job.ready()); }); }
    });
  }
  it("cancels a pending reveal when its feed loader lifetime changes without expiring the search cache", async () => {
    const h = harness(); await h.start(); let job!: ReturnType<typeof heldAround>;
    h.aroundWith((identity) => { job = heldAround(identity); return job.operation; });
    try {
      act(() => h.result.current.selectHit(h.result.current.results[0]!));
      h.rerenderWith({ loadAround: () => { throw new Error("Replacement loader is not called automatically"); } });
      expect(job.cancelled()).toBe(1); expect(h.result.current.reveal?.status).toBe("cancelled");
      await act(async () => job.pending.resolve(job.ready()));
      expect(h.result.current.reveal?.status).toBe("cancelled"); expect(h.result.current.phase).toBe("ready"); expect(h.calls).toHaveLength(1);
    } finally { await act(async () => job.pending.resolve(job.ready())); }
  });
  it("rejects owner A-B-A reveal completions even when thread and query values return", async () => {
    const h = harness(); await h.start(); let job!: ReturnType<typeof heldAround>;
    h.aroundWith((identity) => { job = heldAround(identity); return job.operation; });
    try {
      act(() => h.result.current.selectHit(h.result.current.results[0]!));
      h.rerenderWith({ ownerKey: "other" }); await h.advance(); h.rerenderWith({ ownerKey: "own" }); await h.advance();
      expect(job.cancelled()).toBe(1);
      await act(async () => job.pending.resolve(job.ready()));
      expect(h.result.current.reveal).toBeNull(); expect(h.result.current.phase).toBe("ready"); expect(h.aroundCalls).toHaveLength(1);
    } finally { await act(async () => job.pending.resolve(job.ready())); }
  });
  it("clears pending reveal on a new query and rejects a same-ID hit object from old results", async () => {
    const h = harness(); await h.start(); const oldHit = h.result.current.results[0]!;
    const held: ReturnType<typeof heldAround>[] = [];
    h.aroundWith((identity) => { const job = heldAround(identity); held.push(job); return job.operation; });
    try {
      act(() => h.result.current.selectHit(oldHit)); act(() => h.result.current.setQuery("changed")); await h.advance();
      expect(held[0]?.cancelled()).toBe(1); expect(h.result.current.reveal).toBeNull();
      act(() => h.result.current.selectHit(oldHit)); expect(h.aroundCalls).toHaveLength(1);
      await act(async () => held[0]!.pending.resolve(held[0]!.ready())); expect(h.result.current.reveal).toBeNull();
      act(() => h.result.current.selectHit(h.result.current.results[0]!)); expect(h.aroundCalls).toHaveLength(2);
    } finally { await act(async () => { for (const job of held) job.pending.resolve(job.ready()); }); }
  });
  for (const changed of ["sessionKey", "threadId", "messageId", "historyEpoch"] as const) {
    it(`refuses a ready completion for a foreign ${changed}`, async () => {
      const h = harness(); await h.start();
      h.aroundWith((identity) => ({ completion: Promise.resolve({ ...identity, status: "ready", historyEpoch: 0,
        ...{ [changed]: changed === "historyEpoch" ? 1 : "foreign" } }), cancel: () => {} }));
      await act(async () => h.result.current.selectHit(h.result.current.results[0]!));
      expect(h.result.current.reveal?.status).toBe(changed === "historyEpoch" ? "stale" : "failure");
      expect(h.calls).toHaveLength(1);
    });
  }
  for (const status of ["missing", "stale", "failure", "cancelled"] as const) {
    it(`keeps ${status} around outcomes distinct and never implicitly retries search`, async () => {
      const h = harness(); await h.start();
      h.aroundWith((identity) => {
        const outcome: AgentFeedAroundOutcome = status === "missing" ? { ...identity, status, historyEpoch: 0 }
          : status === "stale" ? { ...identity, status, historyEpoch: 1 }
          : status === "failure" ? { ...identity, status, error: "around offline" }
          : { ...identity, status, reason: "explicit" };
        return { completion: Promise.resolve(outcome), cancel: () => {} };
      });
      await act(async () => h.result.current.selectHit(h.result.current.results[0]!));
      expect(h.result.current.reveal?.status).toBe(status);
      expect(h.result.current.phase).toBe(status === "missing" || status === "stale" ? "stale" : "ready");
      await h.advance(1000); expect(h.calls).toHaveLength(1); expect(h.aroundCalls).toHaveLength(1);
    });
  }
  for (const reason of ["explicit", "superseded", "scope-changed", "invalidated"] as const) {
    it(`distinguishes native ${reason} cancellation from an invented server epoch`, async () => {
      const h = harness(); h.searchWith(() => page([3], { hasMore: true, nextCursor: "c1", scanComplete: false })); await h.start();
      const retained = h.result.current.results;
      h.aroundWith((identity) => ({ completion: Promise.resolve({ ...identity, status: "cancelled", reason }), cancel: () => {} }));
      await act(async () => h.result.current.selectHit(h.result.current.results[0]!));
      expect(h.result.current.reveal?.status).toBe("cancelled"); expect(h.result.current.results).toBe(retained);
      expect(h.result.current.phase).toBe(reason === "invalidated" ? "stale" : "ready");
      expect(h.result.current.nextCursor).toBe(reason === "invalidated" ? null : "c1");
      expect(h.result.current.snapshot?.historyEpoch).toBe(0); expect(h.result.current.staleEpoch).toBeNull();
      if (reason === "invalidated") expect(h.result.current.staleReason).toBe("invalidated");
      await h.advance(1000); expect(h.calls).toHaveLength(1);
    });
  }
  it("accepts only current bridge feedback and makes a changed hit explicitly stale", async () => {
    const h = harness(); await h.start(); await act(async () => h.result.current.selectHit(h.result.current.results[0]!));
    const reveal = h.result.current.reveal;
    if (reveal === null) throw new Error("Expected reveal");
    act(() => h.result.current.reportReveal(reveal.id, { status: "changed" }));
    expect(h.result.current.phase).toBe("stale"); expect(h.result.current.reveal?.status).toBe("changed");
    expect(h.result.current.results).toHaveLength(3); expect(h.result.current.nextCursor).toBeNull();
    expect(h.calls).toHaveLength(1);
  });
  it("uses the real feed hook to wait for initial loading and apply only the unloaded hit's neighborhood", async () => {
    const time = clock(), initial = parked<AgentFeedResponse>();
    const feedCalls: Array<string | undefined> = [];
    const boundary: AgentFeedResponse["boundary"] = { startsMidTurn: false, endsMidTurn: false, turnOpenerMessageId: null, continuedToolCalls: [], lastUserMessageId: null, digest: { totalInThread: 0, unloadedOlderCount: 0, lastAnchor: null } };
    const feedPage = (n: number): AgentFeedResponse => ({ threadId: "A", historyEpoch: 0, head: TOP,
      range: { oldest: position(n), newest: position(n) }, events: [], hasOlder: true, hasNewer: n < 1000,
      cursors: { before: `before-${n}`, after: n < 1000 ? `after-${n}` : null }, boundary,
      messages: [{ id: `m${n}`, threadId: "A", role: "assistant", content: "needle", toolCallsJson: null, toolCallId: null, reasoning: null, reasoningDurationMs: null, createdAt: position(n).createdAt }] });
    const view = renderHook(() => {
      const feed = useAgentFeed({ kind: "sidechat-ooc", ownerKey: "own", threadId: "A", feedPage: readFeed });
      const search = useSidechatSearch({ kind: "sidechat-ooc", ownerKey: "own", threadId: "A", feed: feed.feed, loadAround: feed.loadAround, search: readSearch, schedule: time.schedule });
      return { feed, search };
    });
    async function readFeed(_thread: string, query: AgentFeedQuery = {}) {
      feedCalls.push(query.aroundMessageId); return query.aroundMessageId === undefined ? initial.promise : feedPage(1);
    }
    async function readSearch() { return page([1]); }
    try {
      act(() => { view.result.current.search.open(); view.result.current.search.setQuery("needle"); });
      await act(async () => time.advance(200));
      act(() => view.result.current.search.selectHit(view.result.current.search.results[0]!));
      expect(view.result.current.search.reveal?.status).toBe("loading"); expect(feedCalls).toEqual([undefined]);
      await act(async () => initial.resolve(feedPage(1000)));
      expect(feedCalls).toEqual([undefined, "m1"]); expect(view.result.current.search.reveal?.status).toBe("ready");
      expect(view.result.current.feed.messages.some((row) => row.id === "m1")).toBe(true);
    } finally { await act(async () => initial.resolve(feedPage(1000))); }
  });
});
