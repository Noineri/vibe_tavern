import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import { TestEventSource } from "../../test/event-source-seam.js";
import { createNotificationStreamClient } from "./notification-stream-client.js";

let revoked = false;
const revokedListeners = new Set<(value: boolean) => void>();
let gateway = "http://localhost:8787";

beforeEach(() => {
  TestEventSource.instances = [];
  revoked = false;
  revokedListeners.clear();
  gateway = "http://localhost:8787";
});

afterAll(() => {
  revokedListeners.clear();
});

function makeClient(fetchImpl: typeof fetch, scheduleRetry?: (callback: () => void, delay: number) => () => void) {
  return createNotificationStreamClient({
    createEventSource: (url) => new TestEventSource(url),
    getGateway: () => gateway,
    buildStreamUrl: (base) => `${base}/api/events`,
    fetchImpl,
    scheduleRetry,
    isRevoked: () => revoked,
    subscribeRevoked: (listener) => {
      revokedListeners.add(listener);
      return () => { revokedListeners.delete(listener); };
    },
  });
}

describe("createNotificationStreamClient", () => {
  it("opens one physical EventSource across multiple subscribers and closes only after the last leaves", () => {
    const fetchMock = mock(async () => Response.json({
      v: 1, connectionId: "c1", revision: 1, chatIds: [], summaries: { watermark: 0, active: [] },
    }));
    const client = makeClient(testFetch(fetchMock));
    const offA = client.subscribe({});
    const offB = client.subscribe({});
    const offC = client.subscribe({});
    expect(TestEventSource.instances).toHaveLength(1);
    expect(TestEventSource.instances[0]!.url).toBe("http://localhost:8787/api/events");

    offA();
    offB();
    expect(TestEventSource.instances[0]!.closed).toBe(false);
    offC();
    expect(TestEventSource.instances[0]!.closed).toBe(true);
  });

  it("coalesces rapid watch updates, discards stale acks, buffers summary events during ack, and resets on reconnect", async () => {
    const resolvers: Array<(res: Response) => void> = [];
    const sentBodies: Array<{ v: number; connectionId: string; revision: number; chatIds: string[] }> = [];
    const fetchMock = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)));
      return await new Promise<Response>((resolve) => { resolvers.push(resolve); });
    });
    const acks: Array<{ revision: number; buffered: number; afterReconnect: boolean }> = [];
    const client = makeClient(testFetch(fetchMock));
    const owner = Symbol("owner");
    const off = client.subscribe({
      onWatchAcknowledged: (ack) => {
        acks.push({
          revision: ack.response.revision,
          buffered: ack.bufferedSummaryEvents.length,
          afterReconnect: ack.afterReconnect,
        });
      },
    });

    const source = TestEventSource.instances[0]!;
    source.emit("ready", { v: 1, type: "ready", connectionId: "conn-1" });
    expect(sentBodies).toEqual([{ v: 1, connectionId: "conn-1", revision: 1, chatIds: [] }]);

    // Rapid synchronous updates coalesce into a single follow-up PUT.
    client.setChatWatches(owner, ["chat-a"]);
    client.setChatWatches(owner, ["chat-b", "chat-a", "chat-b"]);
    await Promise.resolve();
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1]).toEqual({ v: 1, connectionId: "conn-1", revision: 2, chatIds: ["chat-a", "chat-b"] });

    // Summary event arriving while revision 2 ack is in flight is buffered.
    source.emit("summary.started", {
      v: 1, type: "summary.started", chatId: "chat-b", source: "manual", attemptId: "att-1", seq: 6,
    });

    // Stale revision 1 ack arrives late and is discarded.
    resolvers[0]!(Response.json({
      v: 1, connectionId: "conn-1", revision: 1, chatIds: [], summaries: { watermark: 1, active: [] },
    }));
    await Promise.resolve();
    expect(acks).toEqual([]);

    // Current revision 2 ack delivers the buffered event alongside the snapshot.
    resolvers[1]!(Response.json({
      v: 1, connectionId: "conn-1", revision: 2, chatIds: ["chat-a", "chat-b"], summaries: { watermark: 5, active: [] },
    }));
    await new Promise((r) => setTimeout(r, 0));
    expect(acks).toEqual([{ revision: 2, buffered: 1, afterReconnect: true }]);

    // Reconnect issues a new handle and automatically reapplies current desired watches.
    source.emit("ready", { v: 1, type: "ready", connectionId: "conn-2" });
    expect(sentBodies[2]).toEqual({ v: 1, connectionId: "conn-2", revision: 1, chatIds: ["chat-a", "chat-b"] });
    off();
  });

  it("retries a transient watch failure without another UI update", async () => {
    const sent: string[][] = [];
    let acknowledged!: () => void;
    const ack = new Promise<void>((resolve) => { acknowledged = resolve; });
    const fetchMock = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { connectionId: string; revision: number; chatIds: string[] };
      sent.push(body.chatIds);
      if (sent.length === 1) return new Response(null, { status: 503 });
      return Response.json({ v: 1, ...body, summaries: { watermark: 5, active: [] } });
    });
    const client = makeClient(testFetch(fetchMock));
    client.setChatWatches(Symbol(), ["chat"]);
    const off = client.subscribe({ onWatchAcknowledged: acknowledged });
    TestEventSource.instances[0]!.emit("ready", { v: 1, type: "ready", connectionId: "conn" });
    await ack;
    expect(sent).toEqual([["chat"], ["chat"]]);
    expect(TestEventSource.instances).toHaveLength(1);
    off();
  });

  it("backs off network failures and cancels obsolete retries on intent changes, reconnect and logout", async () => {
    const timers: Array<{ callback: () => void; delay: number; cancelled: boolean }> = [];
    const schedule = (callback: () => void, delay: number) => {
      const timer = { callback, delay, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    };
    const sent: string[][] = [];
    const fetchMock = mock(async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body)) as { chatIds: string[] };
      sent.push(body.chatIds);
      throw new Error("offline");
    });
    const client = makeClient(testFetch(fetchMock), schedule);
    const owner = Symbol();
    client.setChatWatches(owner, ["a"]);
    const off = client.subscribe({});
    const source = TestEventSource.instances[0]!;
    source.emit("ready", { v: 1, type: "ready", connectionId: "one" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(timers[0]?.delay).toBe(500);
    timers[0]!.callback();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(timers[1]?.delay).toBe(1000);
    client.setChatWatches(owner, ["b"]);
    expect(timers[1]?.cancelled).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toEqual([["a"], ["a"], ["b"]]);
    expect(timers[2]?.delay).toBe(500);
    source.emit("ready", { v: 1, type: "ready", connectionId: "two" });
    expect(timers[2]?.cancelled).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent[3]).toEqual(["b"]);
    revoked = true;
    for (const listener of revokedListeners) listener(true);
    expect(timers[3]?.cancelled).toBe(true);
    expect(source.closed).toBe(true);
    off();
  });

  it("closes immediately on session revocation and ignores late callbacks from the closed source", () => {
    const fetchMock = mock(async () => Response.json({
      v: 1, connectionId: "c1", revision: 1, chatIds: [], summaries: { watermark: 0, active: [] },
    }));
    const client = makeClient(testFetch(fetchMock));
    const received: string[] = [];
    const off = client.subscribe({
      onQuotaBalanceUpdated: (ev) => { received.push(ev.providerProfileId); },
    });
    const source = TestEventSource.instances[0]!;
    const lateListener = source.listeners.get("provider.quota.account-balance-updated")?.[0];
    revoked = true;
    for (const listener of revokedListeners) listener(true);
    expect(source.closed).toBe(true);
    lateListener?.(new MessageEvent("provider.quota.account-balance-updated", {
      data: JSON.stringify({ v: 1, type: "provider.quota.account-balance-updated", providerProfileId: "stale" }),
    }));
    expect(received).toEqual([]);
    off();
  });
});
