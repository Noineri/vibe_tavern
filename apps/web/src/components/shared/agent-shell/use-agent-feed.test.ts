/**
 * AFP-13 — pins for the feed lifecycle hook (`use-agent-feed.ts`): the
 * session-atomic initial commit, settle bridging over >100-record appends,
 * A→B→A late-result rejection, error/retry with a non-destructive failure
 * surface, single-flight older pages, overlap refresh with stable row
 * references, the typed stale-window 409 (invalidation + reading-neighborhood
 * revalidation), around-island reads and local-outcome invalidation.
 *
 * The transport is the hook's DI seam: a scripted `feedPage` double with a
 * call log (T1 — no fetch mocks, no mock.module); every page is a literal
 * AFP-7 `AgentFeedResponse`. DOM via `useDomEnv()` (renderHook needs React
 * DOM rendering); RTL auto-cleanup drains between tests.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { AgentFeedBoundary, AgentFeedQuery, AgentFeedOrderPosition, AgentFeedResponse, ExperienceCopilotMessageWire } from "@vibe-tavern/api-contracts";
import { useDomEnv } from "../../../../test/dom-env.js";
import { AgentFeedStaleError } from "../../../api/agent-feed-api.js";
import { useAgentFeed, type AgentFeedAroundOperation } from "./use-agent-feed.js";
import { RpcError } from "../../../api/unwrap.js";

useDomEnv();
const { act, renderHook, waitFor } = await import("@testing-library/react");

// ─── Scripted transport (the DI double) ──────────────────────────────────────

let script: ((threadId: string, query: AgentFeedQuery) => AgentFeedResponse | Promise<AgentFeedResponse>) | null = null;
const calls: Array<{ threadId: string; query: AgentFeedQuery }> = [];

function fakeFeedPage(threadId: string, query: AgentFeedQuery = {}): Promise<AgentFeedResponse> {
  calls.push({ threadId, query });
  const handler = script;
  if (handler === null) return Promise.reject(new Error("no script installed"));
  return Promise.resolve(handler(threadId, query));
}

beforeEach(() => {
  script = null;
  calls.length = 0;
});

afterAll(() => {
  script = null;
});

// ─── Fixtures ────────────────────────────────────────────────────────────────

const BASE = Date.parse("2026-11-05T14:00:00.000Z");
const ts = (seq: number) => new Date(BASE + seq * 1000).toISOString();
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

const BOUNDARY: AgentFeedBoundary = {
  startsMidTurn: false,
  endsMidTurn: false,
  turnOpenerMessageId: null,
  continuedToolCalls: [],
  lastUserMessageId: null,
  digest: { totalInThread: 0, unloadedOlderCount: 0, lastAnchor: null },
};

function message(id: string, seq: number, over: Partial<ExperienceCopilotMessageWire> = {}): ExperienceCopilotMessageWire {
  return {
    id,
    threadId: "A",
    role: "assistant",
    content: `body of ${id}`,
    toolCallsJson: null,
    toolCallId: null,
    reasoning: null,
    reasoningDurationMs: null,
    createdAt: ts(seq),
    ...over,
  };
}

function msgPos(id: string, seq: number): AgentFeedOrderPosition {
  return { record: "message", seq, createdAt: ts(seq), id };
}

/** A newest/`before` page over `seqs` of thread "A" (threadId overridable). */
function seqPage(seqs: number[], over: Partial<AgentFeedResponse> = {}): AgentFeedResponse {
  const first = seqs[0];
  const last = seqs[seqs.length - 1];
  return {
    threadId: "A",
    historyEpoch: 0,
    head: last === undefined ? null : msgPos(`m${last}`, last),
    range: {
      oldest: first === undefined ? null : msgPos(`m${first}`, first),
      newest: last === undefined ? null : msgPos(`m${last}`, last),
    },
    messages: seqs.map((seq) => message(`m${seq}`, seq)),
    events: [],
    hasOlder: first !== undefined && first > 0,
    hasNewer: false,
    cursors: { before: first !== undefined && first > 0 ? `cb-${first}` : null, after: null },
    boundary: BOUNDARY,
    ...over,
  };
}

function renderFeed(threadId: string | null) {
  return renderHook<ReturnType<typeof useAgentFeed>, { thread: string | null; ownerKey?: string }>(
    ({ thread, ownerKey = "own" }) =>
      useAgentFeed({ kind: "sidechat-ooc", ownerKey, threadId: thread, feedPage: fakeFeedPage }),
    { initialProps: { thread: threadId } },
  );
}

const idsOf = (result: { messages: readonly ExperienceCopilotMessageWire[] }) => result.messages.map((m) => m.id);

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("use-agent-feed — initial load & session identity", () => {
  it("mounts the session's first page atomically: loading → the newest window", async () => {
    script = () => seqPage([8, 9, 10]);
    const { result } = renderFeed("A");
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(idsOf(result.current)).toEqual(["m8", "m9", "m10"]);
    expect(result.current.feed?.windows).toHaveLength(1);
    expect(result.current.error).toBeNull();
    // The initial read carries no paging params:
    expect(calls).toEqual([{ threadId: "A", query: {} }]);
  });

  it("a null thread is a resting session — no read, no loading", async () => {
    const { result } = renderFeed(null);
    expect(result.current.loading).toBe(false);
    expect(result.current.feed).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("a foreign-thread response never stitches rows into this session", async () => {
    script = () => seqPage([1, 2], { threadId: "B" });
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.feed?.threadId).toBe("A");
    expect(result.current.feed?.windows).toHaveLength(0);
    expect(result.current.messages).toEqual([]);
  });

  it("A→B→A: the B page resolving after both switches is rejected — no B rows under A", async () => {
    script = (_threadId) => seqPage([1, 2, 3]);
    const { result, rerender } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(idsOf(result.current)).toEqual(["m1", "m2", "m3"]);

    let resolveB!: (page: AgentFeedResponse) => void;
    script = (threadId) => {
      if (threadId === "B") return new Promise<AgentFeedResponse>((resolve) => { resolveB = resolve; });
      return seqPage([1, 2, 3]);
    };
    rerender({ thread: "B" }); // B's initial read parks
    expect(result.current.loading).toBe(true);
    rerender({ thread: "A" }); // back to A before B ever landed
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      resolveB(seqPage([1, 2], { threadId: "B" }));
    });
    expect(result.current.feed?.threadId).toBe("A");
    expect(idsOf(result.current)).toEqual(["m1", "m2", "m3"]); // exactly A's rows
  });
});

describe("use-agent-feed — settle refresh, bridging and reconciliation", () => {
  it("a >100-record settle bridges with several bounded before-walks — no gap, no duplicates", async () => {
    script = () => seqPage(range(131, 230)); // the retained newest window
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));

    // The settle appended 200 records (231..430): the newest page is
    // [331..430], leaving a 100-record interval to bridge at 40 per page.
    script = (_threadId, query) => {
      if (query.before !== undefined) {
        const anchor = Number(query.before.slice(3)); // "cb-331" → 331
        return seqPage(range(anchor - 40, anchor - 1));
      }
      return seqPage(range(331, 430));
    };
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));

    const ids = idsOf(result.current);
    expect(ids).toHaveLength(300); // 131..430 — continuous
    expect(new Set(ids).size).toBe(300); // deduped across overlaps
    expect(ids[0]).toBe("m131");
    expect(ids[299]).toBe("m430");
    expect(result.current.feed?.windows).toHaveLength(1); // coalesced into one covered range
    // ONE newest read + exactly three bridge pages (100 records / 40 per page):
    expect(calls.filter((call) => call.query.before !== undefined)).toHaveLength(3);
    expect(result.current.refreshError).toBeNull();
  });

  it("an overlapping refresh dedupes, swaps edited rows and keeps unchanged row REFERENCES", async () => {
    script = () => seqPage([1, 2, 3, 4, 5]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    const retainedRow = result.current.messages[0]!; // m1

    const edited = seqPage([1, 2, 3, 4, 5, 6]);
    edited.messages[2] = { ...edited.messages[2]!, content: "edited body" };
    script = () => edited;
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));

    expect(idsOf(result.current)).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
    expect(result.current.messages[0]).toBe(retainedRow); // stable reference
    expect(result.current.messages[2]!.content).toBe("edited body"); // swapped in
    expect(result.current.feed?.windows).toHaveLength(1);
  });

  it("the typed stale 409 invalidates, revalidates the reading neighborhood and reconciles the retry", async () => {
    script = () => seqPage([1, 2, 3, 4, 5]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => {
      result.current.setReadingAnchor("m2"); // AFP-14 wires the reader's position
    });

    let staleThrown = false;
    script = (_threadId, query) => {
      if (!staleThrown && query.before === undefined && query.aroundMessageId === undefined) {
        staleThrown = true;
        return Promise.reject(new AgentFeedStaleError("stale window", "AGENT_FEED_STALE_WINDOW", 7));
      }
      if (query.aroundMessageId !== undefined) return seqPage([1, 2, 3], { historyEpoch: 7 });
      const retry = seqPage([1, 2, 3, 4, 6], { historyEpoch: 7 }); // m5 deleted, m6 appended
      return retry;
    };
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));

    expect(calls.some((call) => call.query.aroundMessageId === "m2")).toBe(true); // the neighborhood re-read ran
    expect(idsOf(result.current)).toEqual(["m1", "m2", "m3", "m4", "m6"]); // m5's deletion reconciled
    expect(result.current.feed?.historyEpoch).toBe(7);
    expect(result.current.feed?.windows.every((window) => !window.stale)).toBe(true); // revalidated
    expect(result.current.refreshError).toBeNull();
  });

  it("a plain refresh failure surfaces as refreshError and empties nothing", async () => {
    script = () => seqPage([1, 2, 3], { hasOlder: false, cursors: { before: null, after: null } });
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    script = () => Promise.reject(new Error("gateway down"));
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.refreshError).toBe("gateway down"));
    expect(idsOf(result.current)).toEqual(["m1", "m2", "m3"]);
    expect(result.current.canLoadOlder).toBe(false); // thread start was already reached
  });

  it("a destructive epoch change stales untouched windows; loadOlder routes through around-revalidation", async () => {
    script = () => seqPage([10, 11, 12]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    script = (_threadId, query) =>
      query.aroundMessageId !== undefined ? seqPage([30, 31, 32]) : seqPage([10, 11, 12]);
    await act(async () => {
      result.current.loadAround("m31"); // a fresh island above the loaded window
    });
    await waitFor(() => expect(result.current.loadingAround).toBe(false));
    expect(result.current.feed?.windows).toHaveLength(2);

    // The settle re-read touched only the island's range under a bumped epoch.
    script = (_threadId, query) => {
      if (query.aroundMessageId !== undefined) return seqPage([8, 9], { historyEpoch: 1 });
      return seqPage([30, 31, 32], { historyEpoch: 1 });
    };
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    const [older, head] = result.current.feed?.windows ?? [];
    expect(older!.stale).toBe(true); // untouched by the epoch-1 page, rows retained
    expect(older!.messages).toHaveLength(3);
    expect(head!.stale).toBe(false);

    // loadOlder on the stale oldest window revalidates its neighborhood
    // instead of paging from a dead cursor:
    await act(async () => {
      result.current.loadOlder();
    });
    await waitFor(() => expect(result.current.loadingAround).toBe(false));
    expect(calls.some((call) => call.query.aroundMessageId === "m10")).toBe(true);
    expect(idsOf(result.current)).toEqual(["m8", "m9", "m10", "m11", "m12", "m30", "m31", "m32"]);
  });
});

describe("use-agent-feed — older pages, around reads, local outcomes", () => {
  it("loadOlder is single-flight per cursor; a failure preserves rows and retryability", async () => {
    script = () => seqPage([10, 11, 12]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));

    let failOnce = true;
    script = (_threadId, query) => {
      if (query.before !== undefined) {
        if (failOnce) {
          failOnce = false;
          return Promise.reject(new Error("offline"));
        }
        return seqPage([7, 8, 9]);
      }
      return seqPage([10, 11, 12]);
    };
    await act(async () => {
      result.current.loadOlder();
      result.current.loadOlder(); // same cursor — must not issue a second fetch
    });
    await waitFor(() => expect(result.current.olderError).toBe("offline"));
    expect(calls.filter((call) => call.query.before !== undefined)).toHaveLength(1);
    expect(idsOf(result.current)).toEqual(["m10", "m11", "m12"]); // nothing emptied
    expect(result.current.canLoadOlder).toBe(true); // hasOlder survived the failure

    await act(async () => {
      result.current.loadOlder(); // retry — the cursor is fetchable again
    });
    await waitFor(() => expect(result.current.loadingOlder).toBe(false));
    expect(idsOf(result.current)).toEqual(["m7", "m8", "m9", "m10", "m11", "m12"]);
    expect(result.current.olderError).toBeNull();
    expect(result.current.feed?.windows).toHaveLength(1); // coalesced with the target
  });

  it("an around read inserts a bounded island — no eager bridging toward it", async () => {
    script = () => seqPage([10, 11, 12]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    script = (_threadId, query) =>
      query.aroundMessageId !== undefined ? seqPage([20, 21, 22]) : seqPage([10, 11, 12]);
    await act(async () => {
      result.current.loadAround("m21");
    });
    await waitFor(() => expect(result.current.loadingAround).toBe(false));
    expect(idsOf(result.current)).toEqual(["m10", "m11", "m12", "m20", "m21", "m22"]);
    expect(result.current.feed?.windows).toHaveLength(2);
    expect(calls.filter((call) => call.query.before !== undefined)).toHaveLength(0); // no bridge chase
    expect(result.current.canLoadOlder).toBe(true); // the oldest window's cursor is untouched
  });

  it("a local deletion leaves immediately and the refresh reconciles the window clear", async () => {
    script = () => seqPage([1, 2, 3, 4, 5]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => {
      result.current.applyLocalOutcome({ deletedMessageIds: ["m3"] });
    });
    expect(idsOf(result.current)).toEqual(["m1", "m2", "m4", "m5"]); // gone NOW
    expect(result.current.feed?.windows[0]!.stale).toBe(true); // cursors dead until revalidated

    script = () => seqPage([1, 2, 4, 5], { historyEpoch: 1 });
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(idsOf(result.current)).toEqual(["m1", "m2", "m4", "m5"]);
    expect(result.current.feed?.windows.every((window) => !window.stale)).toBe(true);
    expect(result.current.feed?.historyEpoch).toBe(1);
  });

  it("an initial-load failure surfaces for retry without inventing state", async () => {
    script = () => Promise.reject(new Error("boom"));
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.error).toBe("boom"));
    expect(result.current.loading).toBe(false);
    expect(result.current.feed).toBeNull();
    expect(result.current.messages).toEqual([]);

    script = () => seqPage([4, 5, 6]);
    await act(async () => {
      result.current.retry();
    });
    await waitFor(() => expect(idsOf(result.current)).toEqual(["m4", "m5", "m6"]));
    expect(result.current.error).toBeNull();
  });
});

describe("use-agent-feed — observable scoped neighborhoods (SQC-5a)", () => {
  function park() {
    let resolve!: (page: AgentFeedResponse) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<AgentFeedResponse>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }
  const targets = () => calls.flatMap(({ query }) => query.aroundMessageId === undefined ? [] : [query.aroundMessageId]);

  it("starts the second target, cancels the first and never lets its late result clear the current load", async () => {
    script = () => seqPage([10]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    const first = park(), second = park();
    script = (_thread, query) => query.aroundMessageId === "m1" ? first.promise : second.promise;
    let one!: AgentFeedAroundOperation, two!: AgentFeedAroundOperation;
    try {
      act(() => { one = result.current.loadAround("m1"); two = result.current.loadAround("m2"); });
      expect(targets()).toEqual(["m1", "m2"]);
      expect(one).toBeDefined(); expect(two).toBeDefined();
      expect("then" in two).toBe(false);
      const cancelled = await one.completion;
      expect(cancelled).toMatchObject({ status: "cancelled", reason: "superseded", threadId: "A", messageId: "m1" });
      await act(async () => { first.resolve(seqPage([1])); });
      expect(result.current.loadingAround).toBe(true);
      expect(idsOf(result.current)).not.toContain("m1");
      await act(async () => { second.resolve(seqPage([2])); });
      const ready = await two.completion;
      expect(ready).toMatchObject({ status: "ready", threadId: "A", messageId: "m2", historyEpoch: 0 });
      expect(ready.requestId).toBeGreaterThan(cancelled.requestId);
      expect(ready.sessionKey).toBe(cancelled.sessionKey);
      expect(result.current.loadingAround).toBe(false);
      expect(idsOf(result.current)).toContain("m2");
    } finally { await act(async () => { first.resolve(seqPage([1])); second.resolve(seqPage([2])); }); }
  });

  it("waits for the same session's initial page and only dispatches its latest queued target", async () => {
    const initial = park();
    script = (_thread, query) => query.aroundMessageId === undefined ? initial.promise : seqPage([2]);
    const { result } = renderFeed("A");
    let one!: AgentFeedAroundOperation, two!: AgentFeedAroundOperation;
    try {
      act(() => { one = result.current.loadAround("m1"); two = result.current.loadAround("m2"); });
      expect(result.current.loadingAround).toBe(true);
      expect(targets()).toEqual([]);
      expect(one).toBeDefined(); expect(two).toBeDefined();
      expect(await one.completion).toMatchObject({ status: "cancelled", reason: "superseded" });
      await act(async () => { initial.resolve(seqPage([10])); });
      expect(await two.completion).toMatchObject({ status: "ready", threadId: "A", messageId: "m2", historyEpoch: 0 });
      expect(targets()).toEqual(["m2"]);
      expect(calls.every(({ threadId }) => threadId === "A")).toBe(true);
      expect(result.current.loading).toBe(false);
      expect(result.current.loadingAround).toBe(false);
    } finally { await act(async () => { initial.resolve(seqPage([10])); }); }
  });

  it("cancels a queued initial-load target without dispatching it later", async () => {
    const initial = park();
    script = () => initial.promise;
    const { result } = renderFeed("A");
    let operation!: AgentFeedAroundOperation;
    try {
      act(() => { operation = result.current.loadAround("m1"); });
      expect(operation).toBeDefined();
      act(() => operation.cancel());
      expect(await operation.completion).toMatchObject({ status: "cancelled", reason: "explicit", messageId: "m1" });
      await act(async () => { initial.resolve(seqPage([10])); });
      expect(targets()).toEqual([]);
      expect(result.current.loadingAround).toBe(false);
      expect(result.current.aroundError).toBeNull();
    } finally { await act(async () => { initial.resolve(seqPage([10])); }); }
  });

  it("settles an initial-load failure instead of hanging or inventing another session", async () => {
    const initial = park();
    script = () => initial.promise;
    const { result } = renderFeed("A");
    let operation!: AgentFeedAroundOperation;
    try {
      act(() => { operation = result.current.loadAround("m1"); });
      expect(operation).toBeDefined();
      await act(async () => { initial.reject(new Error("initial offline")); });
      expect(await operation.completion).toMatchObject({ status: "failure", error: "initial offline", messageId: "m1" });
      expect(targets()).toEqual([]);
      expect(result.current.feed).toBeNull();
      expect(result.current.loadingAround).toBe(false);
      expect(result.current.aroundError).toBe("initial offline");
    } finally { await act(async () => { initial.resolve(seqPage([10])); }); }
  });

  it("explicit cancellation settles immediately, is idempotent and rejects an uncancellable late transport result", async () => {
    script = () => seqPage([10]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    const pending = park();
    script = () => pending.promise;
    let operation!: AgentFeedAroundOperation;
    try {
      act(() => { operation = result.current.loadAround("m1"); });
      expect(operation).toBeDefined();
      act(() => { operation.cancel(); operation.cancel(); });
      const cancelled = await operation.completion;
      expect(cancelled).toMatchObject({ status: "cancelled", reason: "explicit", messageId: "m1" });
      expect(result.current.loadingAround).toBe(false);
      await act(async () => { pending.resolve(seqPage([1], { historyEpoch: 9 })); });
      expect(await operation.completion).toBe(cancelled);
      expect(idsOf(result.current)).toEqual(["m10"]);
      expect(result.current.feed?.historyEpoch).toBe(0);
      expect(result.current.aroundError).toBeNull();
    } finally { await act(async () => { pending.resolve(seqPage([1])); }); }
  });

  for (const missing of ["404", "absent-target"] as const) {
    it(`reports a missing target, never a neighboring substitute (${missing})`, async () => {
      script = () => seqPage([10]);
      const { result } = renderFeed("A");
      await waitFor(() => expect(result.current.loading).toBe(false));
      script = () => missing === "404" ? Promise.reject(new RpcError("message gone", 404)) : seqPage([3]);
      let operation!: AgentFeedAroundOperation;
      act(() => { operation = result.current.loadAround("m1"); });
      expect(operation).toBeDefined();
      const outcome = await operation.completion;
      expect(outcome).toMatchObject({ status: "missing", messageId: "m1", threadId: "A", historyEpoch: 0 });
      expect(result.current.messages.some((row) => row.id === "m10")).toBe(true);
      expect(targets()).toEqual(["m1"]);
      await waitFor(() => expect(result.current.loadingAround).toBe(false));
    });
  }

  it("fulfills a plain failure, retains rows and permits an explicit successful retry", async () => {
    script = () => seqPage([10]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    const retained = result.current.messages;
    script = () => Promise.reject(new Error("around offline"));
    let failed!: AgentFeedAroundOperation, retry!: AgentFeedAroundOperation;
    act(() => { failed = result.current.loadAround("m1"); });
    expect(failed).toBeDefined();
    const failure = await failed.completion;
    expect(failure).toMatchObject({ status: "failure", error: "around offline", messageId: "m1" });
    await waitFor(() => expect(result.current.aroundError).toBe("around offline"));
    expect(result.current.messages).toBe(retained);
    script = () => seqPage([1]);
    act(() => { retry = result.current.loadAround("m1"); });
    const ready = await retry.completion;
    expect(ready.status).toBe("ready");
    expect(ready.requestId).toBeGreaterThan(failure.requestId);
    await waitFor(() => expect(result.current.aroundError).toBeNull());
    expect(targets()).toEqual(["m1", "m1"]);
  });

  it("returns a typed stale refusal, adopts its epoch and never retries the target implicitly", async () => {
    script = () => seqPage([10]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    script = () => Promise.reject(new AgentFeedStaleError("stale target", "AGENT_FEED_STALE_WINDOW", 4));
    let operation!: AgentFeedAroundOperation;
    act(() => { operation = result.current.loadAround("m1"); });
    expect(operation).toBeDefined();
    expect(await operation.completion).toMatchObject({ status: "stale", historyEpoch: 4, messageId: "m1" });
    await waitFor(() => expect(result.current.feed?.historyEpoch).toBe(4));
    expect(result.current.feed?.windows.every((window) => window.stale)).toBe(true);
    expect(idsOf(result.current)).toEqual(["m10"]);
    expect(targets()).toEqual(["m1"]);
    expect(result.current.aroundError).toBe("stale target");
  });

  it("does not report ready when a concurrent refresh has already advanced the epoch", async () => {
    script = () => seqPage([10]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    const pending = park();
    script = (_thread, query) => query.aroundMessageId === undefined ? seqPage([10, 11], { historyEpoch: 3 }) : pending.promise;
    let operation!: AgentFeedAroundOperation;
    try {
      act(() => { operation = result.current.loadAround("m1"); result.current.refresh(); });
      expect(operation).toBeDefined();
      await waitFor(() => expect(result.current.refreshing).toBe(false));
      await act(async () => { pending.resolve(seqPage([1])); });
      expect(await operation.completion).toMatchObject({ status: "stale", historyEpoch: 3 });
      expect(result.current.feed?.historyEpoch).toBe(3);
      expect(idsOf(result.current)).toEqual(["m10", "m11"]);
    } finally { await act(async () => { pending.resolve(seqPage([1])); }); }
  });

  it("refuses a known older expected snapshot without another neighborhood read", async () => {
    script = () => seqPage([10], { historyEpoch: 2 });
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    script = () => seqPage([1], { historyEpoch: 2 });
    let operation!: AgentFeedAroundOperation;
    act(() => { operation = result.current.loadAround("m1", 1); });
    expect(await operation.completion).toMatchObject({ status: "stale", historyEpoch: 2, messageId: "m1" });
    expect(targets()).toEqual([]);
    expect(idsOf(result.current)).toEqual(["m10"]);
  });

  it("loads forward when the selected search snapshot is ahead of the initial feed", async () => {
    const initial = park();
    script = (_thread, query) => query.aroundMessageId === undefined ? initial.promise : seqPage([1], { historyEpoch: 2 });
    const { result } = renderFeed("A");
    let operation!: AgentFeedAroundOperation;
    try {
      act(() => { operation = result.current.loadAround("m1", 2); });
      await act(async () => { initial.resolve(seqPage([10])); });
      expect(await operation.completion).toMatchObject({ status: "ready", historyEpoch: 2, messageId: "m1" });
      expect(targets()).toEqual(["m1"]);
      expect(result.current.feed?.historyEpoch).toBe(2);
    } finally { await act(async () => { initial.resolve(seqPage([10])); }); }
  });

  it("reports a newly applied epoch as stale rather than claiming the old snapshot is ready", async () => {
    script = () => seqPage([10]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    script = () => seqPage([1], { historyEpoch: 2, head: msgPos("m10", 10) });
    let operation!: AgentFeedAroundOperation;
    act(() => { operation = result.current.loadAround("m1", 0); });
    expect(operation).toBeDefined();
    expect(await operation.completion).toMatchObject({ status: "stale", historyEpoch: 2, messageId: "m1" });
    await waitFor(() => expect(result.current.feed?.historyEpoch).toBe(2));
    expect(idsOf(result.current)).toContain("m1");
  });

  it("rejects A-B-A results and old callback closures without clearing a new A request", async () => {
    const old = park(), current = park();
    script = (thread, query) => query.aroundMessageId === "m1" ? old.promise
      : query.aroundMessageId === "m2" ? current.promise
      : seqPage([10], { threadId: thread, messages: [message("m10", 10, { threadId: thread })] });
    const { result, rerender } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    const oldCallback = result.current.loadAround;
    let one!: AgentFeedAroundOperation, two!: AgentFeedAroundOperation, obsolete!: AgentFeedAroundOperation;
    try {
      act(() => { one = oldCallback("m1"); });
      expect(one).toBeDefined();
      rerender({ thread: "B" }); rerender({ thread: "A" });
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(await one.completion).toMatchObject({ status: "cancelled", reason: "scope-changed" });
      act(() => { two = result.current.loadAround("m2"); obsolete = oldCallback("m3"); });
      expect(await obsolete.completion).toMatchObject({ status: "cancelled", reason: "scope-changed", messageId: "m3" });
      expect(targets()).toEqual(["m1", "m2"]);
      await act(async () => { old.resolve(seqPage([1], { historyEpoch: 9 })); });
      expect(result.current.loadingAround).toBe(true);
      expect(result.current.feed?.historyEpoch).toBe(0);
      await act(async () => { current.resolve(seqPage([2])); });
      const ready = await two.completion;
      expect(ready).toMatchObject({ status: "ready", messageId: "m2", historyEpoch: 0 });
      expect(ready.generation).toBeGreaterThan((await one.completion).generation);
      expect(idsOf(result.current)).not.toContain("m1");
    } finally { await act(async () => { old.resolve(seqPage([1])); current.resolve(seqPage([2])); }); }
  });

  it("does not confuse different owners of the same thread ID", async () => {
    script = () => seqPage([10]);
    const { result, rerender } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    const pending = park();
    script = (_thread, query) => query.aroundMessageId === "m1" ? pending.promise : seqPage(query.aroundMessageId === "m2" ? [2] : [10]);
    let one!: AgentFeedAroundOperation, two!: AgentFeedAroundOperation;
    try {
      act(() => { one = result.current.loadAround("m1"); });
      expect(one).toBeDefined();
      rerender({ thread: "A", ownerKey: "other" });
      await waitFor(() => expect(result.current.loading).toBe(false));
      act(() => { two = result.current.loadAround("m2"); });
      const cancelled = await one.completion, ready = await two.completion;
      expect(cancelled.status).toBe("cancelled"); expect(ready.status).toBe("ready");
      expect(ready.sessionKey).not.toBe(cancelled.sessionKey);
      await act(async () => { pending.resolve(seqPage([1], { historyEpoch: 9 })); });
      expect(result.current.feed?.historyEpoch).toBe(0);
      expect(idsOf(result.current)).not.toContain("m1");
    } finally { await act(async () => { pending.resolve(seqPage([1])); }); }
  });

  it("local invalidation cancels the old request and its late result cannot resurrect a deletion or unlock the next request", async () => {
    script = () => seqPage([1, 2, 10]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    const old = park(), current = park();
    script = (_thread, query) => query.aroundMessageId === "m1" ? old.promise : current.promise;
    let one!: AgentFeedAroundOperation, two!: AgentFeedAroundOperation;
    try {
      act(() => { one = result.current.loadAround("m1"); });
      expect(one).toBeDefined();
      act(() => { result.current.applyLocalOutcome({ deletedMessageIds: ["m1"] }); two = result.current.loadAround("m2"); });
      expect(await one.completion).toMatchObject({ status: "cancelled", reason: "invalidated" });
      await act(async () => { old.resolve(seqPage([1])); });
      expect(result.current.loadingAround).toBe(true);
      expect(idsOf(result.current)).not.toContain("m1");
      await act(async () => { current.resolve(seqPage([2], { historyEpoch: 1 })); });
      expect(await two.completion).toMatchObject({ status: "ready", messageId: "m2", historyEpoch: 1 });
      expect(result.current.loadingAround).toBe(false);
    } finally { await act(async () => { old.resolve(seqPage([1])); current.resolve(seqPage([2])); }); }
  });

  for (const phase of ["initial", "active"] as const) {
    it(`settles cancellation on unmount with a parked ${phase} read`, async () => {
      const initial = park(), around = park();
      script = (_thread, query) => query.aroundMessageId !== undefined ? around.promise : phase === "initial" ? initial.promise : seqPage([10]);
      const view = renderFeed("A");
      if (phase === "active") await waitFor(() => expect(view.result.current.loading).toBe(false));
      let operation!: AgentFeedAroundOperation;
      try {
        act(() => { operation = view.result.current.loadAround("m1"); });
        expect(operation).toBeDefined();
        view.unmount();
        expect(await operation.completion).toMatchObject({ status: "cancelled", reason: "scope-changed" });
        expect(targets()).toHaveLength(phase === "active" ? 1 : 0);
      } finally { await act(async () => { initial.resolve(seqPage([10])); around.resolve(seqPage([1])); }); }
    });
  }

  it("never binds a request made without a resolved thread to a later session", async () => {
    const { result, rerender } = renderFeed(null);
    let operation!: AgentFeedAroundOperation;
    act(() => { operation = result.current.loadAround("m1"); });
    expect(operation).toBeDefined();
    expect(await operation.completion).toMatchObject({ status: "cancelled", threadId: null, messageId: "m1" });
    script = () => seqPage([10]);
    rerender({ thread: "A" });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(targets()).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("refuses a foreign-thread neighborhood without reporting ready or stitching its rows", async () => {
    script = () => seqPage([10]);
    const { result } = renderFeed("A");
    await waitFor(() => expect(result.current.loading).toBe(false));
    script = () => seqPage([1], { threadId: "B", messages: [message("m1", 1, { threadId: "B" })] });
    let operation!: AgentFeedAroundOperation;
    act(() => { operation = result.current.loadAround("m1"); });
    expect(operation).toBeDefined();
    expect((await operation.completion).status).toBe("failure");
    expect(idsOf(result.current)).toEqual(["m10"]);
    expect(result.current.feed?.threadId).toBe("A");
  });
});
