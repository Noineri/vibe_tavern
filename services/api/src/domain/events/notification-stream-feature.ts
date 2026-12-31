/**
 * Unified authenticated notification SSE transport (`GET /api/events`) and
 * connection-scoped chat watch replacement (`PUT /api/events/watches`).
 *
 * Consolidates provider quota alerts, agent run lifecycle, model oracle
 * notices, and watched chat notifications onto one ordered writer per tab and
 * gateway so background work never exhausts HTTP/1.1 connection pools.
 *
 * Legacy GET routes remain mounted for already-open clients during this
 * release, sharing the same producers. Disconnects only clean up selection
 * state — underlying jobs remain owned by their services (AD-030).
 */
import type { Context } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import {
  NOTIFICATION_STREAM_VERSION,
  notificationReadyEventSchema,
  notificationWatchRequestSchema,
  notificationWatchResponseSchema,
  type ModelOracleNotice,
  type NotificationStreamEvent,
} from "@vibe-tavern/api-contracts";
import type { ChatStore } from "@vibe-tavern/db";
import {
  PROVIDER_QUOTA_EVENT_NAME,
  type ActiveSummarySnapshot,
  type AgentRunNotification,
  type ChatNotification,
  type ProviderQuotaLowRemainingEvent,
  type ProviderQuotaWindowResetEvent,
} from "@vibe-tavern/domain";
import type { FeatureModule } from "../../shared/feature-module.js";
import { logSendDebug } from "../../shared/send-debug-log.js";
import type { MobileAccessTokenSource } from "../mobile-access/mobile-auth.js";
import {
  adaptAgentRun,
  adaptChatNotification,
  adaptModelOracleNotice,
  adaptQuotaBalanceUpdated,
  adaptQuotaLowRemaining,
  adaptQuotaWindowReset,
  type AdaptedNotification,
} from "./notification-adapters.js";

const DEFAULT_MAX_PENDING_WRITES = 128;
const HEARTBEAT_COALESCE_KEY = "__heartbeat__";

export interface NotificationStreamFeatureDeps {
  readonly chats?: Pick<ChatStore, "getById">;
  readonly getActiveSummarySnapshot?: (chatIds: readonly string[]) => ActiveSummarySnapshot;
  readonly subscribeModelOracleNotices?: (listener: (notice: ModelOracleNotice) => void) => () => void;
  readonly mobileAccessToken?: MobileAccessTokenSource;
  readonly authorizeChat?: (chatId: string, principal: string) => boolean | Promise<boolean>;
  readonly heartbeatMs: number;
  readonly maxPendingWrites?: number;
  readonly onOverflow?: (connectionId: string) => void;
  readonly scheduleHeartbeat?: (send: () => void, delayMs: number) => () => void;
}

interface QueuedFrame {
  readonly coalesceKey?: string;
  write: () => Promise<unknown>;
}

interface ActiveConnection {
  readonly connectionId: string;
  readonly principal: string;
  readonly authTokenHash: string | null;
  readonly controller: AbortController;
  watchedChats: Set<string>;
  watchRevision: number;
  readonly queue: QueuedFrame[];
  draining: boolean;
  send: (adapted: AdaptedNotification) => void;
  close: () => void;
}

function resolveCurrentToken(source: MobileAccessTokenSource): string | undefined {
  const token = typeof source === "function" ? source() : source;
  return typeof token === "string" && token.trim() ? token : undefined;
}

function hashToken(token: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(token);
  return hasher.digest("hex");
}

function extractRequestToken(c: Context): string | undefined {
  const header = c.req.header("Authorization");
  const match = header?.match(/^Bearer\s+(.+)$/i);
  const bearer = match?.[1]?.trim();
  if (bearer) return bearer;
  const query = c.req.query("token")?.trim();
  return query || undefined;
}

function resolvePrincipal(c: Context): { principal: string; authTokenHash: string | null } {
  const token = extractRequestToken(c);
  if (token) {
    const tokenHash = hashToken(token);
    return { principal: `token:${tokenHash}`, authTokenHash: tokenHash };
  }
  const remoteIp = c.get("remoteIp");
  return { principal: `local:${typeof remoteIp === "string" && remoteIp ? remoteIp : "default"}`, authTokenHash: null };
}

function emptySummarySnapshot(): ActiveSummarySnapshot {
  return { watermark: 0, active: [] };
}

export function createNotificationStreamFeature(deps: NotificationStreamFeatureDeps): FeatureModule {
  const maxPendingWrites = deps.maxPendingWrites ?? DEFAULT_MAX_PENDING_WRITES;
  const scheduleHeartbeat = deps.scheduleHeartbeat ?? ((send, delay) => {
    const timer = setInterval(send, delay);
    timer.unref();
    return () => clearInterval(timer);
  });
  let active = false;
  let unsubscribeOracle: (() => void) | undefined;
  const connections = new Map<string, ActiveConnection>();

  const isConnectionTokenValid = (conn: ActiveConnection): boolean => {
    if (conn.authTokenHash === null || !deps.mobileAccessToken) return true;
    const current = resolveCurrentToken(deps.mobileAccessToken);
    if (!current) return false;
    return hashToken(current) === conn.authTokenHash;
  };

  const fanout = (adapted: AdaptedNotification | null): void => {
    if (!adapted || !active) return;
    for (const conn of [...connections.values()]) {
      if (conn.controller.signal.aborted) continue;
      if (!isConnectionTokenValid(conn)) {
        conn.close();
        continue;
      }
      if (adapted.chatId !== undefined && !conn.watchedChats.has(adapted.chatId)) continue;
      conn.send(adapted);
    }
  };

  return {
    id: "notification-stream",

    activate({ events, router }) {
      active = true;
      unsubscribeOracle = deps.subscribeModelOracleNotices?.((notice) => {
        fanout(adaptModelOracleNotice(notice));
      });

      // Routes stay mounted after deactivation; never attach a new dead stream.
      router.use("/api/events", async (c, next) => {
        if (!active) return c.json({ error: { kind: "Unavailable", message: "Notification stream is unavailable." } }, 503);
        await next();
      });
      router.use("/api/events/*", async (c, next) => {
        if (!active) return c.json({ error: { kind: "Unavailable", message: "Notification stream is unavailable." } }, 503);
        await next();
      });

      router.put("/api/events/watches", async (c) => {
        const rawBody: unknown = await c.req.json().catch(() => null);
        const parsed = notificationWatchRequestSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json({ error: { kind: "Validation", message: "Invalid notification watch payload." } }, 400);
        }
        const { connectionId, revision, chatIds } = parsed.data;
        const conn = connections.get(connectionId);
        if (!conn || conn.controller.signal.aborted) {
          return c.json({ error: { kind: "NotFound", message: "Notification connection not found or closed." } }, 404);
        }
        if (!isConnectionTokenValid(conn)) {
          conn.close();
          return c.json({ error: { kind: "Unauthorized", message: "Notification session token was revoked." } }, 401);
        }
        const { principal } = resolvePrincipal(c);
        if (conn.principal !== principal) {
          return c.json({ error: { kind: "Forbidden", message: "Notification connection belongs to a different client." } }, 403);
        }
        if (revision <= conn.watchRevision) {
          return c.json({
            error: { kind: "Conflict", message: "Stale watch revision." },
            currentRevision: conn.watchRevision,
          }, 409);
        }

        const acceptedChatIds: string[] = [];
        for (const chatId of chatIds) {
          if (deps.authorizeChat && !(await deps.authorizeChat(chatId, principal))) {
            return c.json({ error: { kind: "Forbidden", message: "Chat access denied." } }, 403);
          }
          if (deps.chats) {
            const exists = await deps.chats.getById(chatId);
            if (!exists) continue;
          }
          acceptedChatIds.push(chatId);
        }

        // Re-check after any async validation so a newer revision or disconnect wins.
        if (conn.controller.signal.aborted || connections.get(connectionId) !== conn) {
          return c.json({ error: { kind: "NotFound", message: "Notification connection closed." } }, 404);
        }
        if (!isConnectionTokenValid(conn)) {
          conn.close();
          return c.json({ error: { kind: "Unauthorized", message: "Notification session token was revoked." } }, 401);
        }
        if (revision <= conn.watchRevision) {
          return c.json({
            error: { kind: "Conflict", message: "Stale watch revision." },
            currentRevision: conn.watchRevision,
          }, 409);
        }

        // Install watch set and capture the watermarked summary snapshot atomically
        // (zero awaits between them): events before the watermark are reflected in
        // `summaries`, and events after the watermark flow to this connection live.
        conn.watchedChats = new Set(acceptedChatIds);
        conn.watchRevision = revision;
        const summaries = deps.getActiveSummarySnapshot?.(acceptedChatIds) ?? emptySummarySnapshot();

        return c.json(notificationWatchResponseSchema.parse({
          v: NOTIFICATION_STREAM_VERSION,
          connectionId,
          revision,
          chatIds: acceptedChatIds,
          summaries,
        }));
      });

      router.get("/api/events", (c) => {
        const { principal, authTokenHash } = resolvePrincipal(c);
        const connectionId = crypto.randomUUID();
        return streamSSE(c, async (stream: SSEStreamingApi) => {
          const controller = new AbortController();
          let cleaned = false;
          const abort = () => controller.abort();
          const queue: QueuedFrame[] = [];
          let cancelHeartbeat: (() => void) | undefined;
          let offQuotaLow: (() => void) | undefined;
          let offQuotaReset: (() => void) | undefined;
          let offQuotaBalance: (() => void) | undefined;
          let offAgentRun: (() => void) | undefined;
          let offChat: (() => void) | undefined;

          const conn: ActiveConnection = {
            connectionId,
            principal,
            authTokenHash,
            controller,
            watchedChats: new Set(),
            watchRevision: 0,
            queue,
            draining: false,
            send: () => undefined,
            close: abort,
          };

          const drain = async (): Promise<void> => {
            if (conn.draining) return;
            conn.draining = true;
            try {
              while (!controller.signal.aborted && queue.length > 0) {
                const item = queue.shift()!;
                await item.write();
              }
            } catch (error) {
              logSendDebug("events.stream.write.error", {
                connectionId,
                message: error instanceof Error ? error.message : String(error),
              });
              abort();
            } finally {
              conn.draining = false;
              if (!controller.signal.aborted && queue.length > 0) {
                void drain();
              }
            }
          };

          const enqueue = (write: () => Promise<unknown>, coalesceKey?: string): void => {
            if (controller.signal.aborted) return;
            if (coalesceKey !== undefined) {
              const existing = queue.find((item) => item.coalesceKey === coalesceKey);
              if (existing) {
                existing.write = write;
                return;
              }
            }
            if (queue.length >= maxPendingWrites) {
              logSendDebug("events.stream.overflow", { connectionId, maxPendingWrites });
              deps.onOverflow?.(connectionId);
              queue.length = 0;
              abort();
              return;
            }
            queue.push({ coalesceKey, write });
            void drain();
          };

          const writeEvent = (event: NotificationStreamEvent, coalesceKey?: string): void => {
            enqueue(() => stream.writeSSE({ event: event.type, data: JSON.stringify(event) }), coalesceKey);
          };

          conn.send = (adapted) => writeEvent(adapted.event, adapted.coalesceKey);

          const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            cancelHeartbeat?.();
            cancelHeartbeat = undefined;
            offQuotaLow?.();
            offQuotaReset?.();
            offQuotaBalance?.();
            offAgentRun?.();
            offChat?.();
            queue.length = 0;
            conn.watchedChats.clear();
            c.req.raw.signal.removeEventListener("abort", abort);
            connections.delete(connectionId);
          };

          connections.set(connectionId, conn);
          controller.signal.addEventListener("abort", () => {
            stream.abort();
            cleanup();
          }, { once: true });
          stream.onAbort(abort);
          c.req.raw.signal.addEventListener("abort", abort, { once: true });
          if (c.req.raw.signal.aborted || stream.aborted || !active) {
            abort();
            cleanup();
            return;
          }

          // Subscribe to all bus producers BEFORE enqueueing ready so no event
          // emitted during the handshake is lost.
          offQuotaLow = events.on(
            PROVIDER_QUOTA_EVENT_NAME.lowRemaining,
            (event: ProviderQuotaLowRemainingEvent) => {
              const adapted = adaptQuotaLowRemaining(event);
              if (adapted && isConnectionTokenValid(conn)) conn.send(adapted);
              else if (!isConnectionTokenValid(conn)) abort();
            },
            { signal: controller.signal },
          );
          offQuotaReset = events.on(
            PROVIDER_QUOTA_EVENT_NAME.windowReset,
            (event: ProviderQuotaWindowResetEvent) => {
              const adapted = adaptQuotaWindowReset(event);
              if (adapted && isConnectionTokenValid(conn)) conn.send(adapted);
              else if (!isConnectionTokenValid(conn)) abort();
            },
            { signal: controller.signal },
          );
          offQuotaBalance = events.on(
            PROVIDER_QUOTA_EVENT_NAME.accountBalanceUpdated,
            (event: { providerProfileId: string }) => {
              const adapted = adaptQuotaBalanceUpdated(event);
              if (adapted && isConnectionTokenValid(conn)) conn.send(adapted);
              else if (!isConnectionTokenValid(conn)) abort();
            },
            { signal: controller.signal },
          );
          offAgentRun = events.on(
            "agent.run",
            (event: AgentRunNotification) => {
              const adapted = adaptAgentRun(event);
              if (adapted && isConnectionTokenValid(conn)) conn.send(adapted);
              else if (!isConnectionTokenValid(conn)) abort();
            },
            { signal: controller.signal },
          );
          offChat = events.on(
            "chat.notification",
            (notification: ChatNotification) => {
              if (!conn.watchedChats.has(notification.chatId)) return;
              const adapted = adaptChatNotification(notification);
              if (adapted && isConnectionTokenValid(conn)) conn.send(adapted);
              else if (!isConnectionTokenValid(conn)) abort();
            },
            { signal: controller.signal },
          );

          try {
            const ready = notificationReadyEventSchema.parse({
              v: NOTIFICATION_STREAM_VERSION,
              type: "ready",
              connectionId,
            });
            writeEvent(ready);
            cancelHeartbeat = scheduleHeartbeat(() => {
              if (!isConnectionTokenValid(conn)) {
                abort();
                return;
              }
              enqueue(() => stream.write(": ping\n\n"), HEARTBEAT_COALESCE_KEY);
            }, deps.heartbeatMs);

            await new Promise<void>((resolve) => {
              if (controller.signal.aborted) resolve();
              else controller.signal.addEventListener("abort", () => resolve(), { once: true });
            });
          } finally {
            abort();
            cleanup();
          }
        });
      });
    },

    deactivate() {
      active = false;
      unsubscribeOracle?.();
      unsubscribeOracle = undefined;
      for (const conn of [...connections.values()]) conn.close();
      connections.clear();
    },
  };
}
