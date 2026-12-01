/** fork #1 of createAgentRunEventsFeature (domain/agent/agent-run-events-feature.ts).
 * Correspondence: lifecycle bridge -> oracle subscription, active-run GET ->
 * catalog status, queued SSE -> typed model.oracle notices, same ready/heartbeat/
 * abort/deactivation ownership. The added POST is explicit manual consent.
 * Deliberate adaptations: settings contract instead of Miniapp RuntimeApi;
 * feature-local fanout instead of a domain EventBus topic containing wire DTOs;
 * injected heartbeat cadence; native stream abort also releases blocked writes.
 * Connections never own or cancel the underlying catalog operation. */
import { zValidator } from "@hono/zod-validator";
import { modelCatalogRefreshRequestSchema, type ModelOracleNotice } from "@vibe-tavern/api-contracts";
import { streamSSE } from "hono/streaming";
import type { ModelOracleApi } from "../contract/model-oracle-api.js";
import type { FeatureModule } from "../../shared/feature-module.js";
import { logSendDebug } from "../../shared/send-debug-log.js";

export function createModelOracleFeature(deps: {
  readonly api: ModelOracleApi;
  readonly heartbeatMs: number;
  readonly scheduleHeartbeat?: (send: () => void, delayMs: number) => () => void;
}): FeatureModule {
  let active = false;
  let unsubscribe: (() => void) | undefined;
  const connections = new Set<AbortController>();
  const listeners = new Set<(notice: ModelOracleNotice) => void>();
  const scheduleHeartbeat = deps.scheduleHeartbeat ?? ((send, delay) => {
    const timer = setInterval(send, delay);
    timer.unref();
    return () => clearInterval(timer);
  });
  return {
    id: "model-oracle",
    activate({ router }) {
      unsubscribe = deps.api.subscribeModelOracleNotices((notice) => {
        for (const listener of listeners) listener(notice);
      });
      active = true;
      // Routes stay mounted after deactivation; never attach a new dead stream.
      router.use("/api/settings/model-oracle/*", async (c, next) => {
        if (!active) return c.json({ error: "Model oracle is unavailable." }, 503);
        await next();
      });
      router.get("/api/settings/model-oracle/status", (c) => c.json(deps.api.getModelCatalogStatus()));
      router.post("/api/settings/model-oracle/refresh", zValidator("json", modelCatalogRefreshRequestSchema),
        async (c) => c.json(await deps.api.refreshModelCatalog()));
      router.get("/api/settings/model-oracle/events", (c) => streamSSE(c, async (stream) => {
        const controller = new AbortController();
        const abort = () => controller.abort();
        connections.add(controller);
        // Hono's native abort cancels the reader and unblocks a pending write,
        // including an unread handshake during request abort or app teardown.
        controller.signal.addEventListener("abort", () => stream.abort(), { once: true });
        stream.onAbort(abort);
        c.req.raw.signal.addEventListener("abort", abort, { once: true });
        if (c.req.raw.signal.aborted || stream.aborted) abort();
        let pending = Promise.resolve();
        const enqueue = (write: () => Promise<unknown>) => {
          pending = pending.then(async () => {
            if (!controller.signal.aborted) await write();
          }).catch(() => {
            logSendDebug("model-oracle.events.write.error", {});
            abort();
          });
          return pending;
        };
        const onNotice = (notice: ModelOracleNotice) => {
          void enqueue(() => stream.writeSSE({ event: "model.oracle", data: JSON.stringify(notice) }));
        };
        listeners.add(onNotice);
        let cancelHeartbeat: (() => void) | undefined;
        try {
          // Register FIRST, then enqueue the handshake before yielding to events.
          const ready = enqueue(() => stream.writeSSE({ event: "ready", data: "{}" }));
          cancelHeartbeat = scheduleHeartbeat(() => { void enqueue(() => stream.write(": ping\n\n")); }, deps.heartbeatMs);
          await ready;
          await new Promise<void>((resolve) => {
            if (controller.signal.aborted) resolve();
            else controller.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        } finally {
          cancelHeartbeat?.();
          abort();
          listeners.delete(onNotice);
          c.req.raw.signal.removeEventListener("abort", abort);
          connections.delete(controller);
        }
      }));
    },
    deactivate() {
      active = false;
      unsubscribe?.();
      unsubscribe = undefined;
      for (const controller of connections) controller.abort();
      connections.clear();
      listeners.clear();
    },
  };
}
