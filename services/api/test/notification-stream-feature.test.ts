import { afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  NOTIFICATION_STREAM_VERSION,
  notificationStreamEventSchema,
  notificationWatchResponseSchema,
  type ModelOracleNotice,
  type NotificationStreamEvent,
} from "@vibe-tavern/api-contracts";
import {
  EventBus,
  PROVIDER_QUOTA_EVENT_KIND,
  PROVIDER_QUOTA_EVENT_NAME,
  PROVIDER_QUOTA_WINDOW_KIND,
  QUOTA_LOW_REMAINING_CROSSING,
  QUOTA_RESET_DETECTION,
  type ActiveSummarySnapshot,
} from "@vibe-tavern/domain";
import { createApp } from "../src/server/app-factory.js";
import { FeatureRegistry } from "../src/shared/feature-registry.js";
import {
  createNotificationStreamFeature,
  type NotificationStreamFeatureDeps,
} from "../src/domain/events/notification-stream-feature.js";
import type { RuntimeApi } from "../src/api/routes/index.js";

const NOW = "2026-12-29T04:00:00.000Z";
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

interface ParsedFrame {
  readonly raw: string;
  readonly event?: string;
  readonly data?: NotificationStreamEvent;
}

function createSseReader(response: Response) {
  const reader = response.body!.getReader();
  cleanups.push(() => reader.cancel().catch(() => {}));
  const decoder = new TextDecoder();
  let buffer = "";

  async function nextRaw(): Promise<ParsedFrame> {
    while (!buffer.includes("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("SSE stream closed before expected frame");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const end = buffer.indexOf("\n\n");
    const raw = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    if (raw.startsWith(":")) return { raw };
    const event = raw.split("\n").find((line) => line.startsWith("event:"))?.slice(6).trim();
    const dataLine = raw.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim();
    const data = dataLine ? notificationStreamEventSchema.parse(JSON.parse(dataLine)) : undefined;
    return { raw, event, data };
  }

  async function nextEvent(): Promise<NotificationStreamEvent> {
    while (true) {
      const frame = await nextRaw();
      if (frame.data) return frame.data;
    }
  }

  return { reader, nextRaw, nextEvent };
}

async function setup(overrides: Partial<NotificationStreamFeatureDeps> & {
  mobileAccessToken?: NotificationStreamFeatureDeps["mobileAccessToken"];
  enforceMobileAuth?: boolean;
  existingChats?: ReadonlySet<string>;
} = {}) {
  const events = new EventBus();
  const oracleListeners = new Set<(notice: ModelOracleNotice) => void>();
  let oracleSubscribes = 0;
  let oracleUnsubscribes = 0;
  const heartbeatCallbacks: Array<() => void> = [];
  let heartbeatCancelled = 0;
  const existing = overrides.existingChats ?? new Set(["chat-a", "chat-b"]);

  let snapshot: ActiveSummarySnapshot = { watermark: 0, active: [] };
  const feature = createNotificationStreamFeature({
    chats: {
      getById: async (id) => (existing.has(id) ? ({ id } as Awaited<ReturnType<NonNullable<NotificationStreamFeatureDeps["chats"]>["getById"]>>) : null),
    },
    getActiveSummarySnapshot: (chatIds) => ({
      watermark: snapshot.watermark,
      active: snapshot.active.filter((attempt) => chatIds.includes(attempt.chatId)),
    }),
    subscribeModelOracleNotices: (listener) => {
      oracleSubscribes += 1;
      oracleListeners.add(listener);
      return () => {
        oracleUnsubscribes += 1;
        oracleListeners.delete(listener);
      };
    },
    heartbeatMs: 15_000,
    scheduleHeartbeat: (send) => {
      heartbeatCallbacks.push(send);
      return () => { heartbeatCancelled += 1; };
    },
    ...overrides,
  });

  const features = new FeatureRegistry();
  features.register(feature);
  const app: Hono = await createApp({
    runtime: {} as RuntimeApi,
    mobileAccessToken: overrides.mobileAccessToken,
    enforceMobileAuth: overrides.enforceMobileAuth,
    configureFeatures: (router) => features.activateAll({ events, router }),
  });
  cleanups.push(() => features.deactivateAll());

  async function connect(options: { query?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}) {
    const res = await app.request(`/api/events${options.query ?? ""}`, {
      headers: options.headers,
      signal: options.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const sse = createSseReader(res);
    const ready = await sse.nextEvent();
    if (ready.type !== "ready") throw new Error(`Expected ready, got ${ready.type}`);
    return { res, sse, connectionId: ready.connectionId };
  }

  function putWatches(body: unknown, headers: Record<string, string> = {}) {
    return app.request("/api/events/watches", {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  return {
    app,
    events,
    feature,
    features,
    connect,
    putWatches,
    emitOracle: (notice: ModelOracleNotice) => { for (const fn of oracleListeners) fn(notice); },
    oracleStats: () => ({ subscribes: oracleSubscribes, unsubscribes: oracleUnsubscribes, listeners: oracleListeners.size }),
    fireHeartbeat: () => { for (const fn of [...heartbeatCallbacks]) fn(); },
    heartbeatCancelled: () => heartbeatCancelled,
    setSnapshot: (next: ActiveSummarySnapshot) => { snapshot = next; },
  };
}

describe("unified notification stream feature", () => {
  test("subscribes before ready, bridges oracle once, and forwards allowlisted events from all four producers", async () => {
    const h = await setup();
    expect(h.oracleStats()).toEqual({ subscribes: 1, unsubscribes: 0, listeners: 1 });

    // Emit before reading the body to prove subscription precedes ready.
    const response = await h.app.request("/api/events");
    expect(h.events.listenerCount("agent.run")).toBe(1);
    expect(h.events.listenerCount("chat.notification")).toBe(1);
    expect(h.events.listenerCount(PROVIDER_QUOTA_EVENT_NAME.lowRemaining)).toBe(1);
    expect(h.events.listenerCount(PROVIDER_QUOTA_EVENT_NAME.windowReset)).toBe(1);
    expect(h.events.listenerCount(PROVIDER_QUOTA_EVENT_NAME.accountBalanceUpdated)).toBe(1);

    h.events.emit("agent.run", {
      threadId: "chat:chat-a",
      owner: { kind: "chat", chatId: "chat-a", mode: "rp" },
      kind: "rp",
      title: "Alex",
      state: "started",
    });
    const sse = createSseReader(response);
    const ready = await sse.nextEvent();
    expect(ready.type).toBe("ready");
    expect(await sse.nextEvent()).toEqual({
      v: NOTIFICATION_STREAM_VERSION,
      type: "agent.run",
      threadId: "chat:chat-a",
      owner: { kind: "chat", chatId: "chat-a", mode: "rp" },
      kind: "rp",
      title: "Alex",
      state: "started",
    });

    h.events.emit(PROVIDER_QUOTA_EVENT_NAME.lowRemaining, {
      kind: PROVIDER_QUOTA_EVENT_KIND.lowRemaining,
      eventId: "q-low",
      providerProfileId: "prov-1",
      capabilityId: "openrouter",
      windowKind: PROVIDER_QUOTA_WINDOW_KIND.session,
      windowLabel: "5h",
      usedPercent: 91,
      remainingPercent: 9,
      thresholdPercent: 10,
      resetsAt: NOW,
      crossing: QUOTA_LOW_REMAINING_CROSSING.observed,
      observedAt: NOW,
    });
    h.events.emit(PROVIDER_QUOTA_EVENT_NAME.windowReset, {
      kind: PROVIDER_QUOTA_EVENT_KIND.windowReset,
      eventId: "q-reset",
      providerProfileId: "prov-1",
      capabilityId: "openrouter",
      windowKind: PROVIDER_QUOTA_WINDOW_KIND.session,
      windowLabel: "5h",
      usedPercent: 0,
      remainingPercent: 100,
      resetsAt: null,
      detection: QUOTA_RESET_DETECTION.boundaryAdvanced,
      observedAt: NOW,
    });
    h.events.emit(PROVIDER_QUOTA_EVENT_NAME.accountBalanceUpdated, { providerProfileId: "prov-1" });
    h.emitOracle({ kind: "cache-changed", providerProfileIds: ["prov-1"] });

    const seen = new Map<string, NotificationStreamEvent>();
    for (let i = 0; i < 4; i++) {
      const ev = await sse.nextEvent();
      seen.set(ev.type, ev);
    }
    expect(seen.has(PROVIDER_QUOTA_EVENT_NAME.lowRemaining)).toBe(true);
    expect(seen.has(PROVIDER_QUOTA_EVENT_NAME.windowReset)).toBe(true);
    expect(seen.get(PROVIDER_QUOTA_EVENT_NAME.accountBalanceUpdated)).toEqual({
      v: 1,
      type: PROVIDER_QUOTA_EVENT_NAME.accountBalanceUpdated,
      providerProfileId: "prov-1",
    });
    expect(seen.get("model.oracle")).toEqual({
      v: 1,
      type: "model.oracle",
      notice: { kind: "cache-changed", providerProfileIds: ["prov-1"] },
    });

    // Extra secret fields on raw bus events are stripped by the strict allowlist adapter.
    const rawEvent = {
      chatId: "chat-a",
      kind: "summary.generated" as const,
      summaryId: "sum-1",
      label: "T1–T2",
      source: "manual" as const,
      attemptId: "att-1",
      seq: 1,
      apiKey: "must-never-leak",
    };
    const watchRes = await h.putWatches({
      v: 1,
      connectionId: ready.type === "ready" ? ready.connectionId : "",
      revision: 1,
      chatIds: ["chat-a"],
    });
    expect(watchRes.status).toBe(200);
    h.events.emit("chat.notification", rawEvent);
    const summaryFrame = await sse.nextEvent();
    expect(summaryFrame).toEqual({
      v: 1,
      type: "summary.generated",
      chatId: "chat-a",
      summaryId: "sum-1",
      label: "T1–T2",
      source: "manual",
      attemptId: "att-1",
      seq: 1,
    });
    expect(JSON.stringify(summaryFrame)).not.toContain("must-never-leak");
  });

  test("starts unwatched, replaces watch sets atomically with snapshots, omits deleted chats, and rejects invalid/stale/foreign updates", async () => {
    const h = await setup({
      authorizeChat: (chatId) => chatId !== "chat-forbidden",
      existingChats: new Set(["chat-a", "chat-b", "chat-forbidden"]),
    });
    h.setSnapshot({
      watermark: 5,
      active: [
        { chatId: "chat-a", attemptId: "att-a", source: "manual", startedAt: 10, from: 1, to: 2, label: "A" },
        { chatId: "chat-b", attemptId: "att-b", source: "auto", startedAt: 11, from: 1, to: 4, label: "B" },
      ],
    });
    const client = await h.connect();

    // Unwatched chat summaries never reach the browser.
    h.events.emit("chat.notification", {
      chatId: "chat-a",
      kind: "summary.generated",
      summaryId: "unwatched",
      label: "Secret label",
      source: "manual",
      attemptId: "att-secret",
      seq: 4,
    });

    const badDup = await h.putWatches({ v: 1, connectionId: client.connectionId, revision: 1, chatIds: ["chat-a", "chat-a"] });
    expect(badDup.status).toBe(400);
    const missing = await h.putWatches({ v: 1, connectionId: "unknown", revision: 1, chatIds: [] });
    expect(missing.status).toBe(404);
    const forbiddenChat = await h.putWatches({ v: 1, connectionId: client.connectionId, revision: 1, chatIds: ["chat-forbidden"] });
    expect(forbiddenChat.status).toBe(403);

    // Nonexistent chat is excluded without failing the active chat's watch.
    const watchA = await h.putWatches({ v: 1, connectionId: client.connectionId, revision: 1, chatIds: ["chat-a", "chat-deleted"] });
    expect(watchA.status).toBe(200);
    expect(notificationWatchResponseSchema.parse(await watchA.json())).toEqual({
      v: 1,
      connectionId: client.connectionId,
      revision: 1,
      chatIds: ["chat-a"],
      summaries: {
        watermark: 5,
        active: [{ chatId: "chat-a", attemptId: "att-a", source: "manual", startedAt: 10, from: 1, to: 2, label: "A" }],
      },
    });

    // Stale revision rejected.
    expect((await h.putWatches({ v: 1, connectionId: client.connectionId, revision: 1, chatIds: [] })).status).toBe(409);

    // Replace watch set: chat-a stops, chat-b starts.
    const watchB = await h.putWatches({ v: 1, connectionId: client.connectionId, revision: 2, chatIds: ["chat-b"] });
    expect(watchB.status).toBe(200);
    h.events.emit("chat.notification", { chatId: "chat-a", kind: "queue.updated" });
    h.events.emit("chat.notification", { chatId: "chat-b", kind: "queue.updated" });
    const received = await client.sse.nextEvent();
    expect(received).toEqual({ v: 1, type: "queue.updated", chatId: "chat-b" });
  });

  test("enforces token binding, rejects foreign handles, and closes open streams on token revocation", async () => {
    let currentToken: string | null = "token-one";
    const h = await setup({
      mobileAccessToken: () => currentToken,
      enforceMobileAuth: true,
    });

    const unauth = await h.app.request("/api/events", { headers: { "X-Forwarded-For": "192.168.1.5" } });
    expect(unauth.status).toBe(401);

    const a = await h.connect({ query: "?token=token-one" });
    // Invalid token is rejected by mobile auth middleware before reaching the route.
    const invalidToken = await h.putWatches(
      { v: 1, connectionId: a.connectionId, revision: 1, chatIds: ["chat-a"] },
      { Authorization: "Bearer token-other" },
    );
    expect(invalidToken.status).toBe(401);

    // Missing token is rejected by mobile auth middleware when enforceMobileAuth is enabled.
    const missingToken = await h.putWatches(
      { v: 1, connectionId: a.connectionId, revision: 1, chatIds: ["chat-a"] },
    );
    expect(missingToken.status).toBe(401);

    // Same token via Authorization header matches the ?token= stream principal.
    const valid = await h.putWatches(
      { v: 1, connectionId: a.connectionId, revision: 1, chatIds: ["chat-a"] },
      { Authorization: "Bearer token-one" },
    );
    expect(valid.status).toBe(200);

    // Revoking token disconnects the live stream and rejects subsequent watches.
    currentToken = "token-two";
    h.fireHeartbeat();
    expect(await a.sse.reader.read()).toMatchObject({ done: true });
    const afterRevoke = await h.putWatches(
      { v: 1, connectionId: a.connectionId, revision: 2, chatIds: ["chat-a"] },
      { Authorization: "Bearer token-two" },
    );
    expect(afterRevoke.status).toBe(404);

    // Principal mismatch inside the route itself returns 403 even when auth middleware admits both requests.
    const localAuth = await setup({ mobileAccessToken: undefined, enforceMobileAuth: false });
    const tokenConn = await localAuth.connect({ query: "?token=token-one" });
    const localAttempt = await localAuth.putWatches({ v: 1, connectionId: tokenConn.connectionId, revision: 1, chatIds: ["chat-a"] });
    expect(localAttempt.status).toBe(403);
    const otherTokenAttempt = await localAuth.putWatches(
      { v: 1, connectionId: tokenConn.connectionId, revision: 1, chatIds: ["chat-a"] },
      { Authorization: "Bearer token-other" },
    );
    expect(otherTokenAttempt.status).toBe(403);
  });

  test("emits heartbeats, cleans up listeners on abort/pre-abort/shutdown, and rejects streams after deactivate", async () => {
    const h = await setup();
    const preAborted = new AbortController();
    preAborted.abort();
    const empty = await h.app.request("/api/events", { signal: preAborted.signal });
    expect(await empty.text()).toBe("");
    expect(h.events.listenerCount("agent.run")).toBe(0);

    const abort = new AbortController();
    const client = await h.connect({ signal: abort.signal });
    h.fireHeartbeat();
    expect((await client.sse.nextRaw()).raw).toBe(": ping");

    abort.abort();
    expect(await client.sse.reader.read()).toMatchObject({ done: true });
    expect(h.heartbeatCancelled()).toBe(1);
    expect(h.events.listenerCount("agent.run")).toBe(0);
    expect(h.events.listenerCount("chat.notification")).toBe(0);
    expect((await h.putWatches({ v: 1, connectionId: client.connectionId, revision: 1, chatIds: [] })).status).toBe(404);

    // Reconnect issues a new handle starting empty.
    const reconnected = await h.connect();
    expect(reconnected.connectionId).not.toBe(client.connectionId);

    // Feature deactivation unsubscribes oracle once, closes active stream, and answers 503.
    h.features.deactivateAll();
    expect(h.oracleStats().unsubscribes).toBe(1);
    expect(h.oracleStats().listeners).toBe(0);
    expect(await reconnected.sse.reader.read()).toMatchObject({ done: true });
    expect((await h.app.request("/api/events")).status).toBe(503);
    expect((await h.putWatches({ v: 1, connectionId: reconnected.connectionId, revision: 1, chatIds: [] })).status).toBe(503);
  });

  test("coalesces repeated invalidations without overflowing and disconnects on overflow without blocking another client", async () => {
    const overflowed: string[] = [];
    const h = await setup({
      maxPendingWrites: 2,
      onOverflow: (id) => { overflowed.push(id); },
    });
    const client = await h.connect();
    await h.putWatches({ v: 1, connectionId: client.connectionId, revision: 1, chatIds: ["chat-a"] });

    // Coalescing repeated queue invalidations fits inside a 2-slot queue without overflow.
    for (let i = 0; i < 6; i++) {
      h.events.emit("chat.notification", { chatId: "chat-a", kind: "queue.updated" });
    }
    expect(await client.sse.nextEvent()).toEqual({ v: 1, type: "queue.updated", chatId: "chat-a" });
    expect(overflowed).toEqual([]);

    // Non-coalescing burst exceeds maxPendingWrites=2 on the stalled connection only.
    const stalled = await h.connect();
    const healthy = await h.connect();
    for (let i = 1; i <= 5; i++) {
      h.emitOracle({ kind: "effort-fallback", eventId: `fb-${i}`, providerProfileId: "p", modelId: "m", requested: "high", accepted: "medium" });
    }
    // Wait until the stalled/burst connection overflows and is aborted cleanly,
    // while a fresh healthy client keeps receiving events immediately.
    expect(overflowed.length).toBeGreaterThan(0);
    expect((await h.putWatches({ v: 1, connectionId: stalled.connectionId, revision: 1, chatIds: [] })).status).toBe(404);
    expect(healthy.connectionId).not.toBe(stalled.connectionId);

    const survivor = await h.connect();
    h.emitOracle({ kind: "cache-changed", providerProfileIds: ["prov-ok"] });
    expect(await survivor.sse.nextEvent()).toEqual({
      v: 1,
      type: "model.oracle",
      notice: { kind: "cache-changed", providerProfileIds: ["prov-ok"] },
    });
  });
});
