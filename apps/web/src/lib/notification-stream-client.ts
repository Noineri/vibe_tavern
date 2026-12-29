/**
 * Single tab-and-gateway EventSource owner for `GET /api/events` and
 * connection-scoped chat watch replacement (`PUT /api/events/watches`).
 *
 * Replaces four separate native EventSource owners (quota, agent runs, model
 * oracle, per-chat notifications) with one authenticated persistent connection
 * per effective gateway. Survives route, chat, modal, and locale changes;
 * tears down immediately on session revocation or when the last subscriber
 * unmounts; rejects callbacks and watch acknowledgements from stale sessions
 * or superseded revisions.
 */
import {
  NOTIFICATION_STREAM_VERSION,
  notificationStreamEventSchema,
  notificationWatchResponseSchema,
  type ModelOracleNotice,
  type NotificationStreamEvent,
  type NotificationWatchResponse,
} from "@vibe-tavern/api-contracts";
import { apiFetch, getGatewayBaseUrl } from "../api/client.js";
import { appendTokenQuery } from "./mobile-token.js";
import { useSessionStore } from "../stores/session-store.js";

export type NotificationStreamState = "closed" | "connecting" | "open" | "error";

export type NotificationChatEvent = Extract<
  NotificationStreamEvent,
  {
    type:
      | "summary.started"
      | "summary.generated"
      | "summary.failed"
      | "summary.cancelled"
      | "queue.updated"
      | "openrouter.quota.updated";
  }
>;

export type NotificationSummaryEvent = Extract<
  NotificationChatEvent,
  {
    type:
      | "summary.started"
      | "summary.generated"
      | "summary.failed"
      | "summary.cancelled";
  }
>;

export interface NotificationWatchAck {
  readonly response: NotificationWatchResponse;
  readonly bufferedSummaryEvents: readonly NotificationSummaryEvent[];
  readonly afterReconnect: boolean;
}

export interface NotificationStreamHandlers {
  readonly onStateChange?: (state: NotificationStreamState) => void;
  readonly onReady?: (connectionId: string) => void;
  readonly onQuotaLowRemaining?: (
    event: Extract<NotificationStreamEvent, { type: "provider.quota.low-remaining" }>,
  ) => void;
  readonly onQuotaWindowReset?: (
    event: Extract<NotificationStreamEvent, { type: "provider.quota.window-reset" }>,
  ) => void;
  readonly onQuotaBalanceUpdated?: (
    event: Extract<NotificationStreamEvent, { type: "provider.quota.account-balance-updated" }>,
  ) => void;
  readonly onAgentRun?: (
    event: Extract<NotificationStreamEvent, { type: "agent.run" }>,
  ) => void;
  readonly onModelOracle?: (notice: ModelOracleNotice) => void;
  readonly onChatEvent?: (event: NotificationChatEvent) => void;
  readonly onWatchAcknowledged?: (ack: NotificationWatchAck) => void;
}

type EventSourceLike = Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
  close: () => void;
};

export interface NotificationStreamClientDeps {
  readonly createEventSource?: (url: string) => EventSourceLike;
  readonly getGateway?: () => string;
  readonly buildStreamUrl?: (gateway: string) => string;
  readonly fetchImpl?: typeof apiFetch;
  readonly isRevoked?: () => boolean;
  readonly subscribeRevoked?: (listener: (revoked: boolean) => void) => () => void;
}

const STREAM_EVENT_TYPES = [
  "ready",
  "provider.quota.low-remaining",
  "provider.quota.window-reset",
  "provider.quota.account-balance-updated",
  "agent.run",
  "model.oracle",
  "summary.started",
  "summary.generated",
  "summary.failed",
  "summary.cancelled",
  "queue.updated",
  "openrouter.quota.updated",
] as const;

interface ActiveSession {
  readonly id: symbol;
  readonly gateway: string;
  readonly source: EventSourceLike;
  readonly detachListeners: () => void;
  connectionId: string | null;
  watchRevision: number;
  watchInFlight: boolean;
  watchAbort: AbortController | null;
  afterReconnect: boolean;
  lastSentKey: string | null;
  bufferedSummaryEvents: NotificationSummaryEvent[];
}

function defaultCreateEventSource(url: string): EventSourceLike {
  return new EventSource(url);
}

export function createNotificationStreamClient(deps: NotificationStreamClientDeps = {}) {
  const createEventSource = deps.createEventSource ?? defaultCreateEventSource;
  const getGateway = deps.getGateway ?? getGatewayBaseUrl;
  const buildStreamUrl = deps.buildStreamUrl ?? ((gateway: string) => appendTokenQuery(`${gateway}/api/events`));
  const fetchImpl = deps.fetchImpl ?? apiFetch;
  const isRevoked = deps.isRevoked ?? (() => useSessionStore.getState().revoked);
  const subscribeRevoked = deps.subscribeRevoked ?? ((listener) =>
    useSessionStore.subscribe((state, previous) => {
      if (state.revoked !== previous.revoked) listener(state.revoked);
    }));

  const subscribers = new Set<NotificationStreamHandlers>();
  const watchesByOwner = new Map<symbol, readonly string[]>();
  let activeSession: ActiveSession | null = null;
  let state: NotificationStreamState = "closed";
  let flushScheduled = false;
  let unsubRevoked: (() => void) | null = null;

  const setState = (next: NotificationStreamState) => {
    state = next;
    for (const sub of [...subscribers]) sub.onStateChange?.(next);
  };

  const computeDesiredChatIds = (): string[] => {
    const unique = new Set<string>();
    for (const ids of watchesByOwner.values()) {
      for (const id of ids) {
        if (id) unique.add(id);
      }
    }
    return [...unique].sort();
  };

  const closeSession = () => {
    const closing = activeSession;
    if (!closing) return;
    activeSession = null;
    closing.watchAbort?.abort();
    closing.watchAbort = null;
    closing.bufferedSummaryEvents = [];
    closing.detachListeners();
    closing.source.close();
    setState("closed");
  };

  const sendWatchUpdate = async (session: ActiveSession, force = false): Promise<void> => {
    if (activeSession !== session || isRevoked() || !session.connectionId) return;
    const chatIds = computeDesiredChatIds();
    const key = chatIds.join("\0");
    if (!force && key === session.lastSentKey) return;

    const wasInFlight = session.watchInFlight;
    session.watchAbort?.abort();
    const controller = new AbortController();
    session.watchAbort = controller;
    const revision = ++session.watchRevision;
    const afterReconnect = session.afterReconnect;
    session.watchInFlight = true;
    session.lastSentKey = key;
    if (!wasInFlight) session.bufferedSummaryEvents = [];

    try {
      const response = await fetchImpl(`${session.gateway}/api/events/watches`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          v: NOTIFICATION_STREAM_VERSION,
          connectionId: session.connectionId,
          revision,
          chatIds,
        }),
        signal: controller.signal,
      });
      if (activeSession !== session || isRevoked() || revision !== session.watchRevision) return;
      if (!response.ok) {
        // Allow retry on next reconnect/update without blocking navigation.
        if (response.status !== 409) session.lastSentKey = null;
        return;
      }
      const parsed = notificationWatchResponseSchema.safeParse(await response.json());
      if (!parsed.success) return;
      if (activeSession !== session || isRevoked() || revision !== session.watchRevision) return;
      const buffered = session.bufferedSummaryEvents;
      session.bufferedSummaryEvents = [];
      session.watchInFlight = false;
      session.afterReconnect = false;
      for (const sub of [...subscribers]) {
        sub.onWatchAcknowledged?.({
          response: parsed.data,
          bufferedSummaryEvents: buffered,
          afterReconnect,
        });
      }
    } catch {
      if (activeSession === session && revision === session.watchRevision && !controller.signal.aborted) {
        session.lastSentKey = null;
      }
    } finally {
      if (activeSession === session && revision === session.watchRevision) {
        session.watchInFlight = false;
        session.watchAbort = null;
      }
    }
  };

  const scheduleWatchFlush = (force = false) => {
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      if (activeSession?.connectionId) {
        void sendWatchUpdate(activeSession, force);
      }
    });
  };

  const dispatchEvent = (session: ActiveSession, event: NotificationStreamEvent) => {
    if (activeSession !== session || isRevoked()) return;
    switch (event.type) {
      case "ready":
        session.connectionId = event.connectionId;
        session.watchRevision = 0;
        session.lastSentKey = null;
        session.afterReconnect = true;
        session.watchAbort?.abort();
        session.watchAbort = null;
        session.watchInFlight = false;
        session.bufferedSummaryEvents = [];
        setState("open");
        for (const sub of [...subscribers]) sub.onReady?.(event.connectionId);
        // Always reapply desired watches after every ready handshake so a reconnect
        // recovers server-side selection state even when the local set is empty.
        void sendWatchUpdate(session, true);
        return;
      case "provider.quota.low-remaining":
        for (const sub of [...subscribers]) sub.onQuotaLowRemaining?.(event);
        return;
      case "provider.quota.window-reset":
        for (const sub of [...subscribers]) sub.onQuotaWindowReset?.(event);
        return;
      case "provider.quota.account-balance-updated":
        for (const sub of [...subscribers]) sub.onQuotaBalanceUpdated?.(event);
        return;
      case "agent.run":
        for (const sub of [...subscribers]) sub.onAgentRun?.(event);
        return;
      case "model.oracle":
        for (const sub of [...subscribers]) sub.onModelOracle?.(event.notice);
        return;
      case "summary.started":
      case "summary.generated":
      case "summary.failed":
      case "summary.cancelled":
        if (session.watchInFlight) session.bufferedSummaryEvents.push(event);
        for (const sub of [...subscribers]) sub.onChatEvent?.(event);
        return;
      case "queue.updated":
      case "openrouter.quota.updated":
        for (const sub of [...subscribers]) sub.onChatEvent?.(event);
        return;
    }
  };

  const ensureConnection = () => {
    if (subscribers.size === 0 || isRevoked()) {
      closeSession();
      return;
    }
    const gateway = getGateway();
    if (activeSession && activeSession.gateway === gateway) return;
    if (activeSession) closeSession();

    const source = createEventSource(buildStreamUrl(gateway));
    const cleanups: Array<() => void> = [];
    const session: ActiveSession = {
      id: Symbol(),
      gateway,
      source,
      detachListeners: () => { for (const off of cleanups.splice(0)) off(); },
      connectionId: null,
      watchRevision: 0,
      watchInFlight: false,
      watchAbort: null,
      afterReconnect: false,
      lastSentKey: null,
      bufferedSummaryEvents: [],
    };
    activeSession = session;
    setState("connecting");

    const onOpen = () => {
      if (activeSession === session && !isRevoked()) setState("open");
    };
    const onError = () => {
      if (activeSession !== session || isRevoked()) return;
      session.connectionId = null;
      session.watchAbort?.abort();
      session.watchAbort = null;
      session.watchInFlight = false;
      setState("error");
    };
    source.addEventListener("open", onOpen);
    source.addEventListener("error", onError);
    cleanups.push(
      () => source.removeEventListener("open", onOpen),
      () => source.removeEventListener("error", onError),
    );

    for (const type of STREAM_EVENT_TYPES) {
      const handler: EventListener = (rawEvent) => {
        if (activeSession !== session || isRevoked()) return;
        if (!(rawEvent instanceof MessageEvent) || typeof rawEvent.data !== "string") return;
        let decoded: unknown;
        try {
          decoded = JSON.parse(rawEvent.data);
        } catch {
          return;
        }
        const parsed = notificationStreamEventSchema.safeParse(decoded);
        if (!parsed.success || parsed.data.type !== type) return;
        dispatchEvent(session, parsed.data);
      };
      source.addEventListener(type, handler);
      cleanups.push(() => source.removeEventListener(type, handler));
    }
  };

  const ensureRevokedSubscription = () => {
    if (unsubRevoked) return;
    unsubRevoked = subscribeRevoked((revoked) => {
      if (revoked) closeSession();
      else ensureConnection();
    });
  };

  return {
    subscribe(handlers: NotificationStreamHandlers): () => void {
      ensureRevokedSubscription();
      subscribers.add(handlers);
      if (activeSession) handlers.onStateChange?.(state);
      ensureConnection();
      return () => {
        subscribers.delete(handlers);
        if (subscribers.size === 0) {
          closeSession();
          unsubRevoked?.();
          unsubRevoked = null;
        }
      };
    },
    setChatWatches(owner: symbol, chatIds: readonly string[]): void {
      if (chatIds.length === 0) watchesByOwner.delete(owner);
      else watchesByOwner.set(owner, [...new Set(chatIds)]);
      scheduleWatchFlush();
    },
    clearChatWatches(owner: symbol): void {
      if (!watchesByOwner.delete(owner)) return;
      scheduleWatchFlush();
    },
    getState: () => state,
    getConnectionId: () => activeSession?.connectionId ?? null,
    resetForTests() {
      subscribers.clear();
      watchesByOwner.clear();
      closeSession();
      unsubRevoked?.();
      unsubRevoked = null;
    },
  };
}

export const notificationStreamClient = createNotificationStreamClient();
