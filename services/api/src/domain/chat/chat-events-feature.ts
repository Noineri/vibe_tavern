import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  chatOpenRouterQuotaQuerySchema,
  chatOpenRouterManualWarmIntentSchema,
  chatOpenRouterWarmingLeaseSchema,
  type ChatOpenRouterLastReply,
  type ChatOpenRouterManualWarmState,
  type ChatOpenRouterQuotaRecord,
  type ChatOpenRouterSpendSummary,
} from "@vibe-tavern/api-contracts";
import type { ChatStore, OpenRouterCacheObservationStore, OpenRouterRequest, OpenRouterRequestStore, ProviderStore } from "@vibe-tavern/db";
import { GENERATION_MODE, PROVIDER_AUTH_KIND, normalizeOpenRouterMoney, resolveProviderAuthorization, sumOpenRouterMoney, type ChatNotification, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import { FLEX_BUDGET_MS } from "../../infrastructure/ai/openrouter-flex-retry.js";
import { conflict, notFound, validation } from "../../shared/errors.js";
import type { FeatureModule, FeatureDeps } from "../../shared/feature-module.js";
import { logSendDebug } from "../../shared/send-debug-log.js";
import { isOfficialOpenRouterApiBaseUrl } from "../providers/provider-transport.js";
import { estimateOpenRouterCache } from "./openrouter-cache-state.js";
import { estimateOpenRouterLearnedWindow } from "./openrouter-cache-window-estimator.js";
import type { OpenRouterCacheWarmService } from "./openrouter-cache-warm-service.js";

// ────────────────────────────────────────────────────────────────────────────
// Chat Events Feature — reusable per-chat SSE channel + chat-scoped Quota read
// ────────────────────────────────────────────────────────────────────────────
// Mounts GET /api/chats/:chatId/events (forwards typed `chat.notification`
// EventBus events filtered by chatId, including `openrouter.quota.updated`
// invalidations) and, when store dependencies are provided, mounts the
// authenticated GET /api/chats/:chatId/quota read model over persisted
// OpenRouter dispatch/settlement facts (never querying upstream providers).
//
// The SSE transport is intentionally generic so future background events
// ride the same channel by adding a variant to `ChatNotification` — no new
// endpoint (auto-summary was the first producer; see chat-summary-service.ts).
//
// Lifecycle: each request subscribes to the bus filtered by chatId and stays
// open until the client disconnects. A per-connection AbortController
// unsubscribes on disconnect or on a failed write so handlers never leak.
// ────────────────────────────────────────────────────────────────────────────

export interface ChatEventsFeatureDeps {
  readonly chats: Pick<ChatStore, "getById" | "getBranches">;
  readonly providers: Pick<ProviderStore, "getById">;
  readonly openRouterRequests: Pick<OpenRouterRequestStore, "listByChat">;
  /** The observation store of the implicit-cache report's step 3 — the quota read model reads
   *  the branch's latest observation row and, off it, the pool for the learned cache window
   *  (step 5). */
  readonly cacheObservations?: Pick<OpenRouterCacheObservationStore, "getLatestObservation" | "listPoolObservations">;
  readonly warm?: Pick<OpenRouterCacheWarmService, "leaseVersion" | "updateLease"> & Partial<Pick<OpenRouterCacheWarmService, "getManualReplay" | "manualReplayBusy" | "startManualReplay" | "cancelManualReplay">>;
  readonly resolveActive?: () => Promise<StoredProviderProfileWithAuthorization | null>;
}

function summarizeSpend(rows: readonly OpenRouterRequest[]): ChatOpenRouterSpendSummary {
  const knownCosts: string[] = [];
  let unknownCount = 0;
  for (const row of rows) {
    if (row.cost === null) {
      unknownCount += 1;
    } else {
      knownCosts.push(row.cost);
    }
  }
  return {
    requestCount: rows.length,
    knownCount: knownCosts.length,
    unknownCount,
    knownCostUsd: sumOpenRouterMoney(knownCosts),
  };
}

function hasAnswerEvidence(row: OpenRouterRequest): boolean {
  return row.generationId !== null
    || row.provider !== null
    || row.serviceTier !== null
    || row.endpointTag !== null
    || row.firstResponseAt !== null
    || row.inputTokens !== null
    || row.cacheReadTokens !== null
    || row.cacheWriteTokens !== null
    || row.pinMismatch !== null;
}

function nonEmptyOrNull(value: string | null): string | null {
  return value !== null && value.length > 0 ? value : null;
}

function toLastReply(row: OpenRouterRequest): ChatOpenRouterLastReply {
  return {
    requestId: row.requestId,
    providerProfileId: row.providerProfileId,
    sentAt: new Date(row.sentAt).toISOString(),
    firstResponseAt: row.firstResponseAt !== null ? new Date(row.firstResponseAt).toISOString() : null,
    generationId: nonEmptyOrNull(row.generationId),
    provider: nonEmptyOrNull(row.provider),
    serviceTier: nonEmptyOrNull(row.serviceTier),
    endpointTag: nonEmptyOrNull(row.endpointTag),
    costUsd: row.cost !== null ? normalizeOpenRouterMoney(row.cost) : null,
    inputTokens: row.inputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    pinMismatch: row.pinMismatch === true,
  };
}

/**
 * The learned cache window (implicit-cache report step 5): what the step-4 estimator says
 * about the pool of the branch's last eligible pair — named on the row itself, which the
 * learner persists at EVERY settle, so the branch's latest observation need not be a pair's
 * later member for its pool to be found — with the completion of the branch's actual latest
 * request as the display's anchor: it reports a hit, the anchor is its completion; it does
 * not, the anchor is null (a miss after a hit counts down from nothing, never from an older
 * hit). The caller computes it only when no evidence-backed `cacheEstimate` is shown — the
 * estimate stays authoritative and alone. A rotated key or a deleted profile retires it
 * exactly as they retire the estimate (`undefined`: the field is left out); with no
 * observation of the branch at all the field is `null`. The time origin is the learner's
 * own — a gap counts from a completion to the next dispatch, so the time a reply spent
 * generating is never lent to the cache.
 */
async function readLearnedCacheWindow(
  cacheObservations: Pick<OpenRouterCacheObservationStore, "getLatestObservation" | "listPoolObservations">,
  providers: Pick<ProviderStore, "getById">,
  branchId: string,
): Promise<ChatOpenRouterQuotaRecord["cacheWindow"]> {
  const latest = cacheObservations.getLatestObservation(branchId);
  if (!latest) return null;
  // The branch's pool comes off the row — the pool key of its last eligible pair, carried
  // across the settles that were not pair members (the learner keeps it fresh). Null: no
  // eligible pair ever landed — learning has begun and there is nothing to count yet.
  const poolKey = latest.lastPairPoolKey;
  const estimate = poolKey === null
    ? null
    : estimateOpenRouterLearnedWindow(cacheObservations.listPoolObservations(poolKey), Date.now());
  // The estimator's own null — every row of the pool outside the ageing horizon — leaves the
  // field null, exactly like a pool with no observation at all.
  if (poolKey !== null && !estimate) return null;
  // The credential revision stays internal — only the match is read, never sent on the wire.
  const profile = await providers.getById(latest.providerProfileId);
  if (profile?.keyRevision !== latest.keyRevision) return undefined;
  // The estimator's union is shaped by what it can promise: a supported window carries the
  // window and the pooled rate, a collecting one only the count so far. No pool reads as the
  // collecting state with a zero sample.
  const supported = estimate !== null && "windowMs" in estimate ? estimate : null;
  return {
    providerProfileId: latest.providerProfileId,
    model: latest.model,
    routeTag: latest.routeTag,
    // While collecting the estimator promises nothing: the two figures it has not earned are
    // zeros, and the row shows the compact collecting state instead of a countdown.
    windowMs: supported?.windowMs ?? 0,
    hitRatePercent: supported?.hitRatePercent ?? 0,
    sampleCount: estimate?.sampleCount ?? 0,
    lastHitCompletedAt: (latest.cacheReadTokens ?? 0) > 0 ? new Date(latest.completedAt).toISOString() : null,
    collecting: !supported,
  };
}

async function readChatOpenRouterQuota(
  deps: ChatEventsFeatureDeps,
  chatId: string,
  requestedBranchId?: string,
): Promise<ChatOpenRouterQuotaRecord> {
  const chat = await deps.chats.getById(chatId);
  if (!chat) {
    throw notFound("Chat", `Chat '${chatId}' was not found.`);
  }

  let branchId = chat.activeBranchId;
  if (requestedBranchId !== undefined) {
    const branches = await deps.chats.getBranches(chatId);
    if (!branches.some((branch) => branch.id === requestedBranchId)) {
      throw notFound("Branch", `Branch '${requestedBranchId}' was not found for chat '${chatId}'.`);
    }
    branchId = requestedBranchId;
  }

  let manualWarm: ChatOpenRouterManualWarmState | undefined;
  if (branchId && branchId === chat.activeBranchId) {
    const action = await deps.warm?.getManualReplay?.(chatId, branchId);
    if (action) {
      // The scope read's named absence (ORR-108) projects as `unavailable`; the page says why.
      if ("unavailable" in action) manualWarm = { status: "unavailable", reason: action.unavailable };
      else manualWarm = action.state === "pending" ? { status: "pending", intent: action.intent }
        : deps.warm?.manualReplayBusy?.(chatId) ? { status: "busy" }
          : { status: "ready", intent: action.intent, ...(action.lastResult ? { lastResult: action.lastResult } : {}) };
    } else if (deps.warm?.manualReplayBusy?.(chatId)) {
      manualWarm = { status: "busy" };
    }
  }
  const rows = deps.openRouterRequests.listByChat(chatId);
  const chatRows: OpenRouterRequest[] = [];
  const warmRows: OpenRouterRequest[] = [];
  let latest: OpenRouterRequest | null = null;

  for (const row of rows) {
    if (row.purpose === "chat") {
      chatRows.push(row);
      if (row.branchId === branchId && hasAnswerEvidence(row)) {
        if (latest === null || row.sentAt >= latest.sentAt) {
          latest = row;
        }
      }
    } else if (row.purpose === "warm") {
      warmRows.push(row);
    }
  }

  // Only a confirmed same-entry warm is stamped with cache facts by the metering writer.
  const estimate = estimateOpenRouterCache([...chatRows, ...warmRows], branchId, Date.now());
  let cacheEstimate: ChatOpenRouterQuotaRecord["cacheEstimate"];
  if (estimate) {
    // A key rotation invalidates the previous estimate even before the next
    // dispatch. Both the credential revision and the prompt digest stay internal.
    const { keyRevision, prefixIdentity: _prefixIdentity, ...provenance } = estimate.provenance;
    const profile = await deps.providers.getById(provenance.providerProfileId);
    if (profile?.keyRevision === keyRevision) cacheEstimate = { ...estimate, provenance };
  }
  // The learned window is computed only where no evidence-backed estimate is shown: the
  // estimate stays authoritative and alone. A retired estimate retires it too.
  let cacheWindow: ChatOpenRouterQuotaRecord["cacheWindow"];
  if (!cacheEstimate && deps.cacheObservations) {
    cacheWindow = await readLearnedCacheWindow(deps.cacheObservations, deps.providers, branchId);
  }
  return {
    chatId,
    branchId,
    totals: summarizeSpend(rows),
    byPurpose: {
      chat: summarizeSpend(chatRows),
      warm: summarizeSpend(warmRows),
    },
    lastReply: latest ? toLastReply(latest) : null,
    ...(manualWarm ? { manualWarm } : {}),
    ...(cacheEstimate ? { cacheEstimate } : {}),
    ...(cacheWindow !== undefined ? { cacheWindow } : {}),
  };
}

/** Split out so route tests can mount the chat-scoped Quota endpoint independently of SSE. */
export function createChatQuotaRoutes(deps: ChatEventsFeatureDeps) {
  return new Hono().post("/api/chats/:chatId/warming-lease", async (c) => {
    const parsed = chatOpenRouterWarmingLeaseSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || !deps.warm || !deps.resolveActive) throw validation("Invalid warming lease.");
    const lease = parsed.data;
    const now = Date.now();
    if (lease.issuedAt > now || lease.issuedAt <= now - 30_000 || lease.expiresAt <= now
      || lease.expiresAt > lease.issuedAt + 30_000) throw validation("Expired warming lease.");
    const chatId = c.req.param("chatId");
    const version = deps.warm.leaseVersion(chatId);
    const [chat, profile] = await Promise.all([deps.chats.getById(chatId), deps.resolveActive()]);
    const preference = profile?.openRouterModelPreferences?.[lease.model];
    if (!chat || chat.mode !== "rp" || chat.activeBranchId !== lease.branchId || !profile || profile.id !== lease.profileId
      || profile.defaultModel !== lease.model || !profile.apiKey || profile.generationMode !== GENERATION_MODE.chat
      || !isOfficialOpenRouterApiBaseUrl(profile.endpoint) || resolveProviderAuthorization(profile.authorization).authKind !== PROVIDER_AUTH_KIND.apiKey
      || preference?.routeTag !== lease.route || !preference.warmingEnabled
      || !deps.warm.updateLease({ ...lease, chatId }, version)) throw validation("Invalid warming lease scope.");
    return c.json({ ok: true });
  }).post("/api/chats/:chatId/warming-once", async (c) => {
    const parsed = chatOpenRouterManualWarmIntentSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw validation("Invalid one-shot warming intent.");
    const action = await deps.warm?.startManualReplay?.(c.req.param("chatId"), parsed.data);
    if (!action) throw conflict("One-shot warming is unavailable for this request.");
    // The same number the manual action's deadline is armed with (openrouter-manual-actions.ts
    // clock.now() + FLEX_BUDGET_MS). The client arms its backstop cancel from this acknowledged
    // number, and no deadline number is copied into the web application — the supervisor's
    // acceptance reading (2026-12-18 batch report).
    return c.json({ actionId: action.actionId, deadlineMs: FLEX_BUDGET_MS }, 202);
  }).post("/api/chats/:chatId/warming-once/stop", async (c) => {
    const parsed = chatOpenRouterManualWarmIntentSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw validation("Invalid one-shot warming stop intent.");
    const stopped = deps.warm?.cancelManualReplay?.(c.req.param("chatId"), parsed.data);
    if (!stopped) throw conflict("No pending one-shot warming matches this intent.");
    return c.json(stopped, 202);
  }).get("/api/chats/:chatId/quota", async (c) => {
    const rawBranchId = c.req.query("branchId");
    let branchId: string | undefined;
    if (rawBranchId !== undefined) {
      const parsed = chatOpenRouterQuotaQuerySchema.safeParse({ branchId: rawBranchId });
      if (!parsed.success) {
        throw validation("Invalid branchId query parameter.");
      }
      branchId = parsed.data.branchId;
    }
    return c.json(await readChatOpenRouterQuota(deps, c.req.param("chatId"), branchId));
  });
}

function toLegacyChatEventPayload(notification: ChatNotification): Record<string, unknown> {
  if (
    notification.kind === "summary.started"
    || notification.kind === "summary.generated"
    || notification.kind === "summary.failed"
    || notification.kind === "summary.cancelled"
  ) {
    const { chatId: _chatId, kind: _kind, attemptId: _attemptId, seq: _seq, source, ...rest } = notification;
    return source === "manual" ? { ...rest, source } : rest;
  }
  const { chatId: _chatId, kind: _kind, ...rest } = notification;
  return rest;
}

export function createChatEventsFeature(deps?: ChatEventsFeatureDeps): FeatureModule {
  return {
    id: "chat-events",

    activate({ events, router }: FeatureDeps): void {
      if (deps) {
        router.route("/", createChatQuotaRoutes(deps));
      }

      router.get("/api/chats/:chatId/events", (c) => {
        const chatId = c.req.param("chatId");

        return streamSSE(c, async (stream) => {
          // Per-connection abort controller. Fires when the client disconnects
          // (Hono surfaces request abort via stream.onAbort) or a write fails;
          // the bus subscription auto-unsubscribes via the signal.
          const controller = new AbortController();
          const abort = () => controller.abort();
          controller.signal.addEventListener("abort", () => stream.abort(), { once: true });
          stream.onAbort(abort);
          c.req.raw.signal.addEventListener("abort", abort, { once: true });
          if (c.req.raw.signal.aborted || stream.aborted) abort();

          let pending = Promise.resolve();
          const enqueue = (write: () => Promise<unknown>) => {
            pending = pending.then(async () => {
              if (!controller.signal.aborted) await write();
            }).catch((err: unknown) => {
              logSendDebug("chat.events.write.error", {
                chatId,
                message: err instanceof Error ? err.message : String(err),
              });
              abort();
            });
            return pending;
          };

          // Subscribe FIRST, then enqueue the handshake before yielding so a
          // transition emitted during handshake is never lost.
          const off = events.on(
            "chat.notification",
            (n: ChatNotification) => {
              if (controller.signal.aborted || n.chatId !== chatId) return;
              // Preserve legacy per-chat wire payloads: strip routing/recovery metadata
              // (`chatId`, `attemptId`, `seq`, and `source: "auto"`) on the old route.
              const legacyPayload = toLegacyChatEventPayload(n);
              void enqueue(() => stream.writeSSE({ event: n.kind, data: JSON.stringify(legacyPayload) }));
            },
            { signal: controller.signal },
          );
          const ready = enqueue(() => stream.writeSSE({ event: "ready", data: "{}" }));

          try {
            await ready;
            // Keep the SSE response open until the client disconnects. Without
            // this await the handler returns immediately and Hono closes the
            // connection before any event can be forwarded.
            await new Promise<void>((resolve) => {
              if (controller.signal.aborted) return resolve();
              controller.signal.addEventListener("abort", () => resolve(), { once: true });
            });
          } finally {
            abort();
            off();
            c.req.raw.signal.removeEventListener("abort", abort);
          }
        });
      });
    },

    deactivate(): void {
      // Routes live on the shared router; nothing per-instance to clean up.
    },
  };
}
