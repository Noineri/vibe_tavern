import { randomUUID } from "node:crypto";
import { isOpenRouterMoney, resolveProviderAuthorization, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import type { ChatOpenRouterManualWarmOutcome } from "@vibe-tavern/api-contracts";
import type { OpenRouterRequest } from "@vibe-tavern/db";
import type { OpenRouterObservation, OpenRouterPreparedReplay } from "../../infrastructure/ai/provider-execution-types.js";
import { FLEX_BUDGET_MS } from "../../infrastructure/ai/openrouter-flex-retry.js";
import type { OpenRouterEndpointsRefresh } from "../providers/openrouter-endpoints-mirror.js";
import type { ProviderFetch } from "../providers/provider-fetch-factory.js";
import { decideOpenRouterReplay, resolvePaidWarmRoute, type OpenRouterWarmAllowance } from "./openrouter-replay-admission.js";
import { classifyReplay, type ApprovedReplay, type ObservedReplayOutcome, type WarmDispatchResult } from "./openrouter-warm-replay-schedule.js";

export interface ManualReplayCapture {
  readonly actionId: string;
  readonly candidate: OpenRouterPreparedReplay;
  readonly foreground: OpenRouterRequest & { branchId: string };
  readonly authority: string;
  state?: "pending" | ManualReplayResult;
}

export interface ManualReplayIntent {
  actionId: string;
  requestId: string;
  branchId: string;
  profileId: string;
  model: string;
  route: string;
}

/** The legacy capture lane's settled state: the contract's manual-warm outcome list — `provider-error`
 * reaches it through the shared manual lane of dispatchWarm, with the provider's message living only on
 * the runtime result, not on this settled shape. */
export interface ManualReplayResult {
  outcome: ChatOpenRouterManualWarmOutcome;
  costUsd: string | null;
}

export type ManualReplayScope = { chatId: string; branchId: string };
type Current = { profile: StoredProviderProfileWithAuthorization; keySpendLimit: OpenRouterWarmAllowance["keySpendLimit"] };
type Classifier = (value: unknown, receipt: OpenRouterObservation) => ObservedReplayOutcome;
type ManualTransport = (transport: ProviderFetch, profile: Current["profile"], admission: ApprovedReplay, now: number,
  timeoutMs: number, classify: Classifier) => Promise<WarmDispatchResult | undefined>;

export const manualReplayIntent = ({ actionId, foreground, candidate }: ManualReplayCapture): ManualReplayIntent => ({
  actionId, requestId: foreground.requestId, branchId: foreground.branchId, profileId: candidate.providerProfileId,
  model: candidate.model, route: candidate.routeTag,
});

export function matchesManualReplayIntent(capture: ManualReplayCapture, intent: ManualReplayIntent): boolean {
  const current = manualReplayIntent(capture);
  return current.actionId === intent.actionId && current.requestId === intent.requestId && current.branchId === intent.branchId
    && current.profileId === intent.profileId && current.model === intent.model && current.route === intent.route;
}

const notSent: ManualReplayResult = { outcome: "not-sent", costUsd: null };

/** Local one-shot ownership from claim through preparation and the existing shared flight. */
export class OpenRouterManualRuns {
  private readonly pending = new Map<string, AbortController>();

  busy(chatId: string): boolean { return this.pending.has(chatId); }
  cancel(chatId: string): void { this.pending.get(chatId)?.abort(); }
  dispose(): void { for (const controller of this.pending.values()) controller.abort(); }

  start(chatId: string, captured: ManualReplayCapture, deps: {
    now(): number;
    schedule(at: number, run: () => void): () => void;
    current(): Promise<Current | null>;
    refresh(model: string, transport: ProviderFetch, signal: AbortSignal): Promise<OpenRouterEndpointsRefresh>;
    resolveFetch(profile: Current["profile"]): Promise<ProviderFetch | undefined>;
    reservations(): string;
    dispatch(controller: AbortController): ManualTransport;
    changed(result?: ManualReplayResult): void;
  }): Promise<ManualReplayResult> {
    const controller = new AbortController();
    this.pending.set(chatId, controller);
    captured.state = "pending";
    const completed = Promise.withResolvers<ManualReplayResult>();
    const deadline = deps.now() + FLEX_BUDGET_MS;
    let dispatched = false;
    const cancelTimer = deps.schedule(deadline, () => controller.abort());
    controller.signal.addEventListener("abort", () => completed.resolve(dispatched ? { outcome: "unknown", costUsd: null } : notSent), { once: true });
    deps.changed();
    const run = async (): Promise<ManualReplayResult> => {
      const { candidate, foreground } = captured;
      const before = await deps.current();
      if (!before || controller.signal.aborted) return notSent;
      const fetcher = await deps.resolveFetch(before.profile) ?? fetch;
      if (controller.signal.aborted) return notSent;
      const pricesFreshSince = deps.now();
      const refresh = await deps.refresh(candidate.model, fetcher, controller.signal);
      const current = await deps.current();
      if (!current || controller.signal.aborted || current.profile.proxyMode !== before.profile.proxyMode || current.profile.proxyId !== before.profile.proxyId) return notSent;
      const { profile, keySpendLimit } = current;
      const now = deps.now();
      const requestTimeUpperBoundMs = deadline - now;
      const route = { refresh, pricesFreshSince };
      const connection = { endpoint: profile.endpoint, generationMode: profile.generationMode, providerPreset: profile.providerPreset,
        authKind: resolveProviderAuthorization(profile.authorization).authKind };
      const decision = decideOpenRouterReplay({ now, route, foreground, capture: candidate, captureRequestId: foreground.requestId,
        binding: { chatId, branchId: foreground.branchId, providerProfileId: profile.id, keyRevision: candidate.keyRevision, model: candidate.model,
          connection, preference: profile.openRouterModelPreferences?.[candidate.model] },
        allowance: { foregroundCompletedAt: now, settledWarmChargesUsd: "0", outstandingReservationsUsd: deps.reservations(), keySpendLimit,
          // The legacy capture lane keeps its own admission untouched (owner ruling 2026-12-18):
          // its key check counts outstanding reservations only, no settled key spend.
          settledKeySpendUsd: "0",
          attemptsUsed: 0, requestTimeUpperBoundMs },
      }, "manual");
      const pin = resolvePaidWarmRoute({ ...route, now, model: candidate.model, tag: candidate.routeTag, connection });
      if (!decision.admissible || !pin) return notSent;
      dispatched = true;
      const receipt = await deps.dispatch(controller)(fetcher, profile, decision, now, requestTimeUpperBoundMs, classifyReplay(decision, pin));
      return receipt ? { outcome: receipt.outcome, costUsd: receipt.row?.cost ?? null } : notSent;
    };
    return Promise.race([completed.promise, run().catch(() => dispatched ? { outcome: "unknown" as const, costUsd: null } : notSent)]).then((result) => {
      cancelTimer();
      this.pending.delete(chatId);
      captured.state = result;
      deps.changed(result);
      return result;
    });
  }
}

export function matchingReplayForeground(candidate: OpenRouterPreparedReplay, row: OpenRouterRequest | undefined): row is ManualReplayCapture["foreground"] {
  return !!row?.branchId && row.purpose === "chat" && !!row.generationId && isOpenRouterMoney(row.cost)
    && Number.isSafeInteger(row.inputTokens) && (row.inputTokens ?? 0) > 0 && !!row.provider
    && row.pinMismatch !== true && row.serviceTier === candidate.serviceTier && (row.endpointTag === null || row.endpointTag === candidate.routeTag)
    && row.providerProfileId === candidate.providerProfileId && row.keyRevision === candidate.keyRevision;
}

/** Process-local only. Retain the newest successful capture per chat and evict oldest first by count and byte budget. */
export class OpenRouterManualCaptures {
  private readonly entries = new Map<string, { bytes: number; capture: ManualReplayCapture }>();
  private bytes = 0;

  constructor(private readonly maxEntries = 24, private readonly maxBytes = 32 * 1024 * 1024) {}

  get(chatId: string): ManualReplayCapture | undefined { return this.entries.get(chatId)?.capture; }

  keep(chatId: string, candidate: OpenRouterPreparedReplay, row: OpenRouterRequest | undefined, authority: string | null | undefined): void {
    this.discard(chatId);
    const echo = candidate.manualEcho;
    if (!authority || !echo || !matchingReplayForeground(candidate, row) || row.chatId !== chatId
      || row.provider !== echo.provider || (row.endpointTag === null && !echo.tagMayBeOmitted)) return;
    const bytes = 2 * candidate.messagesBytes.length + 2 * JSON.stringify(candidate.settings).length;
    if (bytes > this.maxBytes) return;
    this.entries.set(chatId, { bytes, capture: { actionId: randomUUID(), candidate, foreground: row, authority } });
    this.bytes += bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.discard(oldest.value);
    }
  }

  discard(chatId: string): void {
    const entry = this.entries.get(chatId);
    if (entry) this.bytes -= entry.bytes;
    this.entries.delete(chatId);
  }

  clear(): void { this.entries.clear(); this.bytes = 0; }
}
