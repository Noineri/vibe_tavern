import type { OpenRouterRequest } from "@vibe-tavern/db";
import type { ChatOpenRouterManualWarmProviderError, ChatOpenRouterWarmingLease } from "@vibe-tavern/api-contracts";
import {
  COAUTHOR_TRANSPORT, GENERATION_MODE, PROVIDER_AUTH_KIND, compareOpenRouterMoney, isOpenRouterMoney, isPositiveOpenRouterDecimal, isRecord, log,
  resolveOpenRouterWarmingLimits, resolveProviderAuthorization, sumOpenRouterMoney, type AgentRunOwner, type StoredProviderProfileWithAuthorization,
} from "@vibe-tavern/domain";
import { observeOpenRouterResponse } from "../../infrastructure/ai/openrouter-observation.js";
import { extractProviderErrorBodyText, readProviderErrorBody } from "../../infrastructure/ai/provider-error-body.js";
import { serializeOpenRouterWarmRequest } from "../../infrastructure/ai/openrouter-warm-request.js";
import type { OpenRouterForegroundCandidate, OpenRouterObservation, OpenRouterPreparedReplay, OpenRouterPreparedWarmCandidate } from "../../infrastructure/ai/provider-execution-types.js";
import type { AgentRunRegistry } from "../agent/agent-run-registry.js";
import { deriveOpenRouterCachePolicy } from "../providers/openrouter-cache-policy.js";
import type { OpenRouterEndpointsRefresh } from "../providers/openrouter-endpoints-mirror.js";
import type { ProviderFetch } from "../providers/provider-fetch-factory.js";
import { buildHeaders, isOfficialOpenRouterApiBaseUrl, type OpenRouterPinWire } from "../providers/provider-transport.js";
import { estimateOpenRouterCache } from "./openrouter-cache-state.js";
import type { OpenRouterMetering } from "./openrouter-metering.js";
import { openRouterWarmPromptBodyEquals, realClock, type ActiveEpisode, type Allowance, type Capture, type Echo, type Episode, type Estimate, type Flight, type ManualDispatch, type OpenRouterPreparedReplayBody, type OpenRouterWarmHistoryFreshness, type ReplayEpisode, type WarmClock, type WarmDispatchOutcome, type WarmProof } from "./openrouter-warm-episode-types.js";
import { decideOpenRouterWarm } from "./openrouter-warm-guard.js";
import { nextOpenRouterWarmLineage, openRouterSharedPrefixLowerBound, type OpenRouterWarmLineage } from "./openrouter-warm-lineage.js";
import { decideOpenRouterReplay, resolvePaidWarmRoute } from "./openrouter-replay-admission.js";
import { boundedWarmCompletion, classifyReplay, replayExpiresAt, replayRequestBudget, tightenWarmLimits, warmCountReached, type ObservedReplayOutcome, type SavedWarmLimits } from "./openrouter-warm-replay-schedule.js";
import { matchingReplayForeground, matchesManualReplayIntent, OpenRouterManualCaptures, OpenRouterManualRuns, type ManualReplayCapture, type ManualReplayIntent } from "./openrouter-manual-replay.js";
import { OpenRouterManualActions, type OpenRouterManualActionsDeps } from "./openrouter-manual-actions.js";

const COMPLETIONS = "https://openrouter.ai/api/v1/chat/completions";
const LEASE_MS = 30_000;
const LEAD_MS = 20_000;
const REQUEST_MS = 5_000;

/** The warm service's constructor deps; the production assembly lives in openrouter-cache-warm-factory.ts. */
export interface WarmDeps {
  meter: OpenRouterMetering;
  clock?: WarmClock;
  resolveCurrent(scope: { chatId: string; branchId: string }): Promise<{
    profile: StoredProviderProfileWithAuthorization;
    keySpendLimit: Allowance["keySpendLimit"];
  } | null>;
  refresh(model: string, transport: ProviderFetch, signal: AbortSignal): Promise<OpenRouterEndpointsRefresh>;
  /** Where one manual click's catalogue comes from (resolveManualWarmCatalogue). When a direct
   * construction gives none, the class wraps the construction's `refresh` dep — one keyless lookup
   * before every click, the behaviour the owner ruling of 2026-12-18 replaced with the local-catalogue window. */
  manualCatalogue?: OpenRouterManualActionsDeps["catalogue"];
  /** Validity of the local route catalogue for a manual warm; the pin accepts observations from now minus this window. */
  manualCatalogueValidMs: number;
  resolveFetch(profile: StoredProviderProfileWithAuthorization): Promise<ProviderFetch | undefined>;
  authority?(chatId: string): Promise<string | null>;
  /** The branch's history freshness (owner ruling 2026-12-18), one derivation shared with the
   * manual binding; read once per foreground capture. Undefined when the branch has no rows.
   * Absent dep: the staleness check skips the history half. */
  historyStamp?(branchId: string): Promise<OpenRouterWarmHistoryFreshness | undefined>;
  /** Re-stamps exactly the first `rows` rows of the branch (the same derivation); the dispatch-
   * time comparison against a sliding capture's prefix stamp, so an append beyond the covered
   * window moves nothing. */
  historyStampThrough?(branchId: string, rows: number): Promise<string>;
  prove?(candidate: OpenRouterPreparedWarmCandidate, foreground: OpenRouterRequest): WarmProof;
  liveFailClosed?: boolean;
  manual?: Pick<OpenRouterManualActionsDeps, "chatRuntime" | "lastMessage" | "selectedVariant" | "branchHasAttachments" | "historyStamp"> & { notify(chatId: string): void };
}

function rowEcho(row: Pick<OpenRouterRequest, "provider" | "serviceTier" | "endpointTag" | "pinMismatch">): Echo {
  return { provider: row.provider, serviceTier: row.serviceTier, endpointTag: row.endpointTag, pinMismatch: row.pinMismatch };
}

function compatibleEcho(observed: Echo, expected: Echo, routeTag: string): boolean {
  return observed.pinMismatch !== true && observed.provider !== null && observed.provider === expected.provider
    && observed.serviceTier !== null && observed.serviceTier === expected.serviceTier
    && (observed.endpointTag === null || observed.endpointTag === routeTag);
}

const episodeModel = (episode: ActiveEpisode | ManualDispatch) => episode.lane === "sliding" ? episode.foreground.cacheModel : episode.capture.candidate.model;

/** ORR-63 owns authenticated lease/revocation calls; ORR-64/65 own the stop surfaces and ORR-66 supplies visible presence.
 * Nothing is resumed from storage on boot. Foreground always wins the shared run gate.
 */
export class OpenRouterCacheWarmService {
  private readonly clock: WarmClock;
  private readonly episodes = new Map<string, ActiveEpisode>();
  private readonly manualCaptures = new OpenRouterManualCaptures();
  private readonly manualRuns = new OpenRouterManualRuns();
  private readonly manualActions?: OpenRouterManualActions;
  private readonly manualEpisodes = new Map<string, { actionId: string; episode: ActiveEpisode }>();
  private readonly foreground = new Map<string, { count: number; invalidated?: boolean; autoRevoked?: boolean; authority?: string | null; freshness?: OpenRouterWarmHistoryFreshness; capture?: Capture<OpenRouterForegroundCandidate> }>();
  /** The prepared body each manual dispatch sent; the deferral compares it against the claimed
   * replay episode's saved prompt until the action's result is reported (owner ruling 2026-12-18). */
  private readonly manualDispatches = new Map<string, OpenRouterPreparedReplayBody>();
  private readonly leases = new Map<string, Map<string, { branchId: string; expiresAt: number; profileId?: string; model?: string; route?: string }>>();
  private readonly leaseUpdates = new Map<string, { issuedAt: number; expiresAt: number }>();
  private leaseGeneration = 0;
  private readonly chatLeaseGenerations = new Map<string, number>();
  private readonly flights = new Map<string, Flight>();
  private readonly attemptedRevisions = new Map<string, number>();
  private readonly detachCapture: () => void;
  private readonly detachSettlement: () => void;
  private readonly lineages = new Map<string, { binding: string; provider: string; tier: string; lineage: OpenRouterWarmLineage }>();
  private detachRuns?: () => void;
  private disposed = false;

  constructor(private readonly deps: WarmDeps) {
    this.clock = deps.clock ?? realClock;
    if (deps.manual && deps.authority) this.manualActions = new OpenRouterManualActions({ ...deps.manual, clock: this.clock,
      resolveCurrent: deps.resolveCurrent, authority: deps.authority,
      catalogue: deps.manualCatalogue ?? (async (model, transport, signal) => deps.refresh(model, transport, signal)),
      catalogueValidMs: deps.manualCatalogueValidMs, resolveFetch: deps.resolveFetch,
      blocked: (chatId) => !!deps.liveFailClosed || this.foreground.has(chatId) || this.manualRuns.busy(chatId)
        || (this.flights.has(chatId) && this.flights.get(chatId)?.lane !== "manual") || this.episodes.get(chatId)?.attempted === true,
      dispatch: (chatId, branchId, candidate, controller, transport, profile, decision, now, timeoutMs, classify) => {
        this.manualDispatches.set(chatId, candidate);
        return this.dispatchWarm({ lane: "manual", chatId, branchId, capture: { candidate, requestId: "" },
          foreground: { providerProfileId: candidate.providerProfileId, keyRevision: candidate.keyRevision }, attempts: 0, controller },
        transport, profile, decision, now, timeoutMs, classify);
      },
      changed: (chatId, branchId, profileId, result, intent) => {
        this.deps.meter.notifyManualWarmState(chatId, branchId, profileId);
        const auto = this.episodes.get(chatId);
        if (!auto) { if (result && this.manualEpisodes.get(chatId)?.actionId === intent?.actionId) this.manualEpisodes.delete(chatId); return; }
        if (!result && intent && this.manualActions?.ownPending(chatId) && !this.manualEpisodes.has(chatId)
          && auto.branchId === branchId && auto.foreground.providerProfileId === profileId
          && episodeModel(auto) === intent.model && auto.capture.candidate.routeTag === intent.route) {
          this.manualEpisodes.set(chatId, { actionId: intent.actionId, episode: auto });
        }
        const claimed = this.manualEpisodes.get(chatId);
        if (result && intent && claimed?.actionId === intent.actionId) {
          this.manualEpisodes.delete(chatId);
          const dispatched = this.manualDispatches.get(chatId);
          this.manualDispatches.delete(chatId);
          if (claimed.episode === auto && auto.lane === "replay" && result.outcome !== "not-sent") {
            if (result.outcome !== "hit" || !auto.limits) return this.stopEpisode(auto);
            // The deferral compares prompts (owner ruling 2026-12-18): a hit defers the series only
            // while the manual warm sent the prompt the episode saved — equal prepared bodies; a
            // stale saved prompt stops the series instead of spending on a prefix nothing will read.
            if (!dispatched || !openRouterWarmPromptBodyEquals(dispatched, auto.capture.candidate)) return this.stopEpisode(auto);
            auto.nextAt = this.clock.now() + auto.limits.intervalSeconds * 1_000;
          }
        }
        this.schedule(auto);
      },
    });
    this.detachCapture = deps.meter.observeForegroundDispatch((chatId, requestId, candidate) => {
      const turn = this.foreground.get(chatId);
      if (!turn) return;
      turn.count++;
      turn.capture = !turn.invalidated && turn.count === 1 && candidate ? { requestId, candidate, authority: turn.authority, freshness: turn.freshness } : undefined;
    });
    this.detachSettlement = deps.meter.observeForegroundSettlement((chatId, requestId, observation) => {
      const capture = this.foreground.get(chatId)?.capture;
      if (capture?.requestId === requestId) capture.observation = observation;
    });
  }

  bindForegroundRuns(registry: AgentRunRegistry<AgentRunOwner>): void {
    this.detachRuns?.();
    this.detachRuns = registry.onLifecycle(({ owner, state }) => {
      if (this.disposed || owner.kind !== "chat" || !("mode" in owner)) return;
      const { chatId } = owner;
      if (state === "started") {
        this.manualEpisodes.delete(chatId);
        this.manualActions?.cancel(chatId);
        this.manualRuns.cancel(chatId);
        const discarded = this.manualCaptures.get(chatId);
        this.manualCaptures.discard(chatId);
        this.foreground.set(chatId, { count: 0 });
        this.notifyManualState(chatId, discarded);
        this.invalidate(chatId);
        this.deps.manual?.notify(chatId);
      } else {
        const turn = this.foreground.get(chatId);
        this.foreground.delete(chatId);
        const capture = state === "finished" ? turn?.capture : undefined;
        const replay = capture && ("replayIdentity" in capture.candidate ? capture.candidate : capture.candidate.manualReplay);
        if (!this.manualActions && capture && replay) {
          const row = this.deps.meter.cacheReceipts(chatId).find((receipt) => receipt.requestId === capture.requestId);
          this.manualCaptures.keep(chatId, replay, row, capture.authority);
          this.notifyManualState(chatId);
        }
        this.deps.manual?.notify(chatId);
        if (capture && !("replayIdentity" in capture.candidate)) this.completed(chatId, { ...capture, candidate: capture.candidate });
        else {
          this.lineages.delete(chatId);
          if (capture && "replayIdentity" in capture.candidate && !capture.candidate.manualOnly && !turn?.autoRevoked) {
            this.completeReplay(chatId, { ...capture, candidate: capture.candidate });
          }
        }
      }
    });
  }

  /** A lease or an eligible saved pin can request local authority reads; neither starts provider work. */
  prepareForegroundAuthority(chatId: string, branchId: string): Promise<void> | undefined {
    const turn = this.foreground.get(chatId);
    const authority = this.deps.authority;
    if (!turn || !authority) return undefined;
    const leased = [...(this.leases.get(chatId)?.values() ?? [])].some((lease) => lease.branchId === branchId && lease.expiresAt > this.clock.now());
    const snapshot = async () => {
      if (!leased) {
        const current = await this.deps.resolveCurrent({ chatId, branchId });
        const profile = current?.profile;
        if (!profile?.defaultModel || !profile.openRouterModelPreferences?.[profile.defaultModel]?.routeTag
          || !isOfficialOpenRouterApiBaseUrl(profile.endpoint) || profile.generationMode !== GENERATION_MODE.chat
          || resolveProviderAuthorization(profile.authorization).authKind !== PROVIDER_AUTH_KIND.apiKey) return [null, undefined] as const;
      }
      return Promise.all([authority(chatId), this.deps.historyStamp?.(branchId)] as const);
    };
    return snapshot().then(([value, freshness]) => {
      if (this.foreground.get(chatId) === turn) { turn.authority = value; turn.freshness = freshness; }
    }, (error: unknown) => {
      log.tag("openrouter-warm").error("Failed to capture prompt authority: %s", error instanceof Error ? error.message : String(error));
      if (this.foreground.get(chatId) === turn) turn.authority = null;
    });
  }

  /** A non-allocating idle check; a stuck warm cannot hold the foreground for the replay's full wall budget. */
  waitForWarm(chatId: string): Promise<void> | undefined {
    const flight = this.flights.get(chatId);
    if (!flight) return undefined;
    const bound = Promise.withResolvers<void>();
    const now = this.clock.now();
    if (now >= flight.deadline) return undefined;
    const cancel = this.clock.schedule(Math.min(flight.deadline, now + REQUEST_MS), () => bound.resolve());
    return Promise.race([flight.wait, bound.promise]).finally(cancel);
  }

  /** Local read only; revalidate the active scope and snapshot before offering a capture. */
  async getManualReplay(chatId: string, branchId: string) {
    if (this.manualActions) return this.manualActions.getManualReplay(chatId, branchId);
    const captured = this.manualCaptures.get(chatId);
    if (!captured || captured.foreground.branchId !== branchId || this.foreground.has(chatId)) return;
    return await this.resolveManualBinding(chatId, captured) ? captured : undefined;
  }

  private async resolveManualBinding(chatId: string, captured: ManualReplayCapture) {
    const { candidate, foreground, authority } = captured;
    const currentAuthority = await this.deps.authority?.(chatId);
    const current = await this.deps.resolveCurrent({ chatId, branchId: foreground.branchId });
    if (this.manualCaptures.get(chatId) !== captured || this.foreground.has(chatId)) return null;
    if (authority !== currentAuthority || !current || !this.matchesConnection(current.profile, foreground, candidate.model)
      || current.profile.openRouterModelPreferences?.[candidate.model]?.routeTag !== candidate.routeTag) {
      this.manualCaptures.discard(chatId);
      return null;
    }
    return current;
  }

  manualReplayBusy(chatId: string): boolean {
    return this.foreground.has(chatId) || this.manualRuns.busy(chatId) || !!this.manualActions?.busy(chatId) || this.flights.has(chatId) || this.episodes.get(chatId)?.attempted === true;
  }

  async startManualReplay(chatId: string, intent: ManualReplayIntent) {
    if (this.manualActions) return this.manualActions.startManualReplay(chatId, intent);
    const captured = this.manualCaptures.get(chatId);
    if (!captured || captured.foreground.branchId !== intent.branchId || !await this.resolveManualBinding(chatId, captured)) return;
    if (this.disposed || this.deps.liveFailClosed || !captured || captured.state || this.manualReplayBusy(chatId)
      || this.manualCaptures.get(chatId) !== captured || !matchesManualReplayIntent(captured, intent)) return;
    const done = this.manualRuns.start(chatId, captured, {
      now: this.clock.now, schedule: (at, run) => this.clock.schedule(at, run),
      current: () => this.resolveManualBinding(chatId, captured), refresh: this.deps.refresh, resolveFetch: this.deps.resolveFetch,
      reservations: () => this.reservations(captured.foreground),
      dispatch: (controller) => (fetcher, profile, admission, now, timeoutMs, classify) => this.dispatchWarm({ lane: "manual", chatId,
        branchId: intent.branchId, capture: { candidate: captured.candidate, requestId: intent.requestId }, foreground: captured.foreground,
        controller, attempts: 0 }, fetcher, profile, admission, now, timeoutMs, classify),
      changed: (result) => {
        this.notifyManualState(chatId, captured);
        const auto = this.episodes.get(chatId);
        if (!auto) return;
        if (result && result.outcome !== "not-sent" && auto.lane === "replay" && auto.capture.requestId === intent.requestId) {
          if (result.outcome !== "hit" || !auto.limits) return this.stopEpisode(auto);
          auto.nextAt = this.clock.now() + auto.limits.intervalSeconds * 1_000;
        }
        this.schedule(auto);
      },
    });
    return { actionId: captured.actionId, done };
  }

  /** The user's cancel of the pending manual warm; undefined when no pending action matches. The legacy
   * capture lane has no cancellable pending action, so without the runtime actions it answers nothing. */
  cancelManualReplay(chatId: string, intent: ManualReplayIntent) {
    return this.manualActions?.cancelManualReplay(chatId, intent);
  }

  private notifyManualState(chatId: string, captured = this.manualCaptures.get(chatId)): void {
    if (this.manualActions) return this.deps.manual?.notify(chatId);
    if (captured) this.deps.meter.notifyManualWarmState(chatId, captured.foreground.branchId, captured.foreground.providerProfileId);
  }

  /** Server-granted TTL; renewing another device's lease neither admits nor duplicates an attempt. */
  setVisible(chatId: string, branchId: string, clientId: string, visible: boolean): void {
    if (this.disposed) return;
    this.pruneExpiredState();
    const episode = this.episodes.get(chatId);
    if (episode?.leaseBound && this.leaseDeadline(episode) <= this.clock.now()) this.invalidate(chatId);
    const clients = this.leases.get(chatId) ?? new Map();
    if (visible) clients.set(clientId, { branchId, expiresAt: this.clock.now() + LEASE_MS });
    else if (clients.get(clientId)?.branchId === branchId) clients.delete(clientId);
    if (clients.size) this.leases.set(chatId, clients); else this.leases.delete(chatId);
    if (episode && this.episodes.get(chatId) === episode) this.schedule(episode);
  }

  leaseVersion(chatId: string): string { return `${this.leaseGeneration}:${this.chatLeaseGenerations.get(chatId) ?? 0}`; }

  updateLease(lease: ChatOpenRouterWarmingLease & { chatId: string }, version = this.leaseVersion(lease.chatId)): boolean {
    const now = this.clock.now();
    this.pruneExpiredState();
    const key = JSON.stringify([lease.chatId, lease.clientId]);
    const last = this.leaseUpdates.get(key);
    if (this.disposed || version !== this.leaseVersion(lease.chatId) || lease.issuedAt > now || lease.issuedAt <= now - LEASE_MS
      || lease.expiresAt <= now || lease.expiresAt > lease.issuedAt + LEASE_MS || (last && lease.issuedAt <= last.issuedAt)) return false;
    const active = this.episodes.get(lease.chatId);
    if (active?.leaseBound && this.leaseDeadline(active) <= now) this.stopEpisode(active);
    this.leaseUpdates.set(key, { issuedAt: lease.issuedAt, expiresAt: lease.issuedAt + LEASE_MS });
    const clients = this.leases.get(lease.chatId) ?? new Map();
    if (lease.visible) clients.set(lease.clientId, lease); else clients.delete(lease.clientId);
    if (clients.size) this.leases.set(lease.chatId, clients); else this.leases.delete(lease.chatId);
    const episode = this.episodes.get(lease.chatId);
    if (episode) this.schedule(episode);
    return true;
  }

  revoke(profileId: string, model: string): void {
    this.leaseGeneration++;
    for (const [chatId, clients] of this.leases) {
      for (const [clientId, lease] of clients) if (lease.profileId === profileId && lease.model === model) clients.delete(clientId);
      if (!clients.size) this.leases.delete(chatId);
    }
    for (const [chatId, episode] of this.episodes) {
      if (episode.foreground.providerProfileId === profileId && episodeModel(episode) === model) this.invalidate(chatId);
    }
    for (const turn of this.foreground.values()) {
      const candidate = turn.capture?.candidate;
      if (candidate && "replayIdentity" in candidate && candidate.providerProfileId === profileId && candidate.model === model) {
        turn.autoRevoked = true;
      }
    }
  }

  invalidateChat(chatId: string): void {
    this.manualEpisodes.delete(chatId);
    this.manualActions?.cancel(chatId);
    this.deps.manual?.notify(chatId);
    this.manualRuns.cancel(chatId);
    const discarded = this.manualCaptures.get(chatId);
    this.manualCaptures.discard(chatId);
    if (discarded) this.notifyManualState(chatId, discarded);
    const turn = this.foreground.get(chatId);
    if (turn) { turn.invalidated = true; turn.capture = undefined; }
    this.lineages.delete(chatId);
    this.chatLeaseGenerations.set(chatId, (this.chatLeaseGenerations.get(chatId) ?? 0) + 1);
    this.leases.delete(chatId);
    this.invalidate(chatId);
  }

  invalidate(chatId: string): void {
    const episode = this.episodes.get(chatId);
    if (!episode) return;
    this.episodes.delete(chatId);
    episode.cancelTimer?.();
    episode.controller.abort();
    this.notifyManualState(chatId);
  }

  dispose(): void {
    this.disposed = true;
    this.detachRuns?.();
    this.detachCapture();
    this.detachSettlement();
    this.lineages.clear();
    this.manualCaptures.clear();
    this.manualRuns.dispose();
    this.manualActions?.dispose();
    this.manualEpisodes.clear();
    this.manualDispatches.clear();
    for (const chatId of this.episodes.keys()) this.invalidate(chatId);
    this.leases.clear();
    this.leaseUpdates.clear();
    this.chatLeaseGenerations.clear();
    this.foreground.clear();
    this.attemptedRevisions.clear();
  }

  private completed(chatId: string, capture: Capture): void {
    const rows = this.deps.meter.cacheReceipts(chatId);
    const row = rows.find((receipt) => receipt.requestId === capture.requestId);
    const now = this.clock.now();
    if (row?.branchId && row.cacheEventAt !== null && row.provider && row.serviceTier && row.pinMismatch !== true
      && row.cacheModel && row.cacheRouteTag === capture.candidate.routeTag && row.cachePrefixIdentity === capture.candidate.prefixIdentity) {
      const binding = JSON.stringify([row.branchId, row.providerProfileId, row.keyRevision, row.cacheModel, row.cacheRouteTag]);
      const previous = this.lineages.get(chatId);
      capture.lineage = nextOpenRouterWarmLineage(previous?.binding === binding && previous.provider === row.provider && previous.tier === row.serviceTier
        ? previous.lineage : undefined, capture.candidate.messagesBytes, row.cacheReadTokens);
      this.lineages.set(chatId, { binding, provider: row.provider, tier: row.serviceTier, lineage: capture.lineage });
    } else this.lineages.delete(chatId);
    if (!row?.branchId || row.cost === null || !row.generationId || row.cachePrefixIdentity !== capture.candidate.prefixIdentity
      || !((row.cacheReadTokens ?? 0) > 0 || (row.cacheWriteTokens ?? 0) > 0)) return;
    const estimate = this.estimate(rows, row.branchId, now);
    if (!estimate || estimate.state !== "warm" || estimate.provenance.prefixIdentity !== capture.candidate.prefixIdentity) return;
    this.pruneExpiredState();
    const episode: Episode = { lane: "sliding", chatId, branchId: row.branchId, capture, foreground: row, latestReceipt: row, estimate,
      foregroundCompletedAt: now, settled: "0", attempts: 0, attempted: false, leaseBound: false, controller: new AbortController() };
    this.episodes.set(chatId, episode);
    this.schedule(episode);
  }

  private completeReplay(chatId: string, capture: Capture<OpenRouterPreparedReplay>): void {
    const row = this.deps.meter.cacheReceipts(chatId).find((receipt) => receipt.requestId === capture.requestId);
    const { candidate } = capture;
    if (!matchingReplayForeground(candidate, row) || (this.deps.authority && !capture.authority)) return;
    const episode: ReplayEpisode = { lane: "replay", chatId, branchId: row.branchId, capture, foreground: row, foregroundCompletedAt: this.clock.now(),
      nextAt: 0, settled: "0", attempts: 0, attempted: false, leaseBound: true, controller: new AbortController() };
    if (this.leaseDeadline(episode) <= this.clock.now()) return;
    this.episodes.set(chatId, episode);
    void this.deps.resolveCurrent(episode).then((current) => {
      if (this.episodes.get(chatId) !== episode) return;
      const limits = current && this.currentReplayLimits(current.profile, episode);
      if (!limits || !this.canAttempt(episode, true)) return this.stopEpisode(episode);
      episode.limits = limits;
      episode.nextAt = episode.foregroundCompletedAt + limits.intervalSeconds * 1_000;
      this.schedule(episode);
    }).catch(() => this.stopEpisode(episode));
  }

  private stopEpisode(episode: ActiveEpisode): void {
    if (this.episodes.get(episode.chatId) === episode) this.invalidate(episode.chatId);
  }

  private scheduleReplay(episode: ReplayEpisode): void {
    const limits = episode.limits;
    const lease = this.leaseDeadline(episode);
    const now = this.clock.now();
    if (lease <= now) return this.stopEpisode(episode);
    if (!limits) return;
    const end = replayExpiresAt(episode.foregroundCompletedAt, limits.minutes);
    if (now >= end || episode.nextAt >= end || warmCountReached(episode.attempts, limits.caps)) return this.stopEpisode(episode);
    const alarm = Math.min(end, lease, episode.attempted || this.manualRuns.busy(episode.chatId) || this.manualActions?.ownPending(episode.chatId) ? end : Math.max(now, episode.nextAt));
    episode.cancelTimer = this.clock.schedule(alarm, async () => {
      if (this.episodes.get(episode.chatId) !== episode) return;
      if (!episode.attempted && this.canAttempt(episode) && this.clock.now() >= episode.nextAt && this.clock.now() < end) {
        episode.attempted = true;
        this.schedule(episode);
        try { await this.attemptReplay(episode, limits); }
        catch { this.stopEpisode(episode); }
      } else this.schedule(episode);
    });
  }

  private currentReplayLimits(profile: StoredProviderProfileWithAuthorization, episode: ReplayEpisode): SavedWarmLimits | undefined {
    const { candidate } = episode.capture;
    const preference = profile.openRouterModelPreferences?.[candidate.model];
    return this.matchesConnection(profile, episode.foreground, candidate.model) && preference?.routeTag === candidate.routeTag
      && preference.warmingEnabled === true ? resolveOpenRouterWarmingLimits(preference) : undefined;
  }

  private async authorityMatches(episode: ActiveEpisode): Promise<boolean> {
    return !this.deps.authority || (!!episode.capture.authority && await this.deps.authority(episode.chatId) === episode.capture.authority);
  }

  /** The history half of the staleness check (owner ruling 2026-12-18): the branch rows the capture
   * covered must be unchanged — a replay capture covers the whole branch, so any row change stales
   * it; a sliding capture covers its prefix, so an append beyond the covered window moves neither
   * stamp. A read that fails counts as stale: an old prompt is never sent on doubt. */
  private async historyStale(episode: ActiveEpisode): Promise<boolean> {
    const { freshness } = episode.capture;
    if (!this.deps.historyStamp || !this.deps.historyStampThrough || !freshness) return false;
    try {
      if (episode.lane === "sliding") return await this.deps.historyStampThrough(episode.branchId, freshness.prefixRowsCount) !== freshness.prefixRows;
      const current = await this.deps.historyStamp(episode.branchId);
      return !current || current.allRows !== freshness.allRows;
    } catch { return true; }
  }

  private async attemptReplay(episode: ReplayEpisode, captured: SavedWarmLimits): Promise<void> {
    const stop = () => this.stopEpisode(episode);
    const { candidate, requestId } = episode.capture;
    if (this.deps.liveFailClosed || !(await this.authorityMatches(episode)) || (await this.historyStale(episode))) return stop();
    const before = await this.deps.resolveCurrent(episode);
    const configured = before && this.currentReplayLimits(before.profile, episode);
    if (!before || !configured || !this.canAttempt(episode) || this.flights.has(episode.chatId)) return stop();
    const early = tightenWarmLimits(captured, configured);
    if (warmCountReached(episode.attempts, early.caps) || replayRequestBudget(this.clock.now(), episode.foregroundCompletedAt, early.minutes) === 0) return stop();
    const { profile } = before;
    const fetcher = await this.deps.resolveFetch(profile) ?? fetch;
    if (!this.canAttempt(episode)) return stop();
    const pricesFreshSince = this.clock.now();
    const refresh = await this.deps.refresh(candidate.model, fetcher, episode.controller.signal);
    if (!(await this.authorityMatches(episode)) || (await this.historyStale(episode))) return stop();
    const current = await this.deps.resolveCurrent(episode);
    if (!current || !this.canAttempt(episode) || !this.sameProxy(profile, current.profile)) return stop();
    const saved = this.currentReplayLimits(current.profile, episode);
    const preference = current.profile.openRouterModelPreferences?.[candidate.model];
    if (!saved || !preference || !this.canAttempt(episode)) return stop();
    const limits = tightenWarmLimits(early, saved);
    const now = this.clock.now();
    const requestTimeUpperBoundMs = replayRequestBudget(now, episode.foregroundCompletedAt, limits.minutes);
    const route = { refresh, pricesFreshSince };
    const connection = { endpoint: current.profile.endpoint, generationMode: current.profile.generationMode, providerPreset: current.profile.providerPreset,
      authKind: resolveProviderAuthorization(current.profile.authorization).authKind };
    const gate = { ...route, now, model: candidate.model, tag: candidate.routeTag, connection };
    const decision = decideOpenRouterReplay({ now, route, capture: candidate, captureRequestId: requestId, foreground: episode.foreground,
      binding: { chatId: episode.chatId, branchId: episode.branchId, providerProfileId: candidate.providerProfileId, keyRevision: candidate.keyRevision,
        model: candidate.model, connection, preference: { ...preference, warmingLimitMinutes: limits.minutes, warmingCaps: limits.caps } },
      allowance: { ...this.allowance(episode, current.keySpendLimit), requestTimeUpperBoundMs },
    });
    const pin = resolvePaidWarmRoute(gate);
    if (!decision.admissible || !pin) return stop();
    // Admission and reservation are synchronous after the final authority/profile read. No other flight
    // can slip in between the key-budget calculation and the single POST.
    const settled = await this.dispatchWarm(episode, fetcher, current.profile, decision, now, requestTimeUpperBoundMs, classifyReplay(decision, pin));
    if (settled?.outcome !== "hit" || !isOpenRouterMoney(settled.row?.cost) || !this.canAttempt(episode)) return stop();
    episode.settled = sumOpenRouterMoney([episode.settled, settled.row.cost]);
    episode.limits = { ...captured, ...limits };
    if (warmCountReached(episode.attempts, limits.caps) || (limits.caps.usd !== null && compareOpenRouterMoney(episode.settled, limits.caps.usd) >= 0)) return stop();
    episode.nextAt = this.clock.now() + captured.intervalSeconds * 1_000;
    episode.attempted = false;
    this.notifyManualState(episode.chatId);
    this.schedule(episode);
  }

  private estimate(rows: readonly OpenRouterRequest[], branchId: string, now: number) {
    return estimateOpenRouterCache(rows.filter((row) => row.purpose === "chat" || row.purpose === "warm"), branchId, now);
  }

  private pruneExpiredState(): void {
    const now = this.clock.now();
    for (const [revision, expiry] of this.attemptedRevisions) if (expiry <= now) this.attemptedRevisions.delete(revision);
    for (const [key, update] of this.leaseUpdates) if (update.expiresAt <= now) this.leaseUpdates.delete(key);
    for (const [chat, clients] of this.leases) {
      for (const [client, lease] of clients) if (lease.expiresAt <= now) clients.delete(client);
      if (!clients.size) this.leases.delete(chat);
    }
  }

  private leaseDeadline(episode: ActiveEpisode): number {
    let deadline = 0;
    for (const lease of this.leases.get(episode.chatId)?.values() ?? []) {
      if (lease.branchId === episode.branchId && (lease.profileId === undefined || (lease.profileId === episode.foreground.providerProfileId
        && lease.model === episodeModel(episode) && lease.route === episode.capture.candidate.routeTag))) deadline = Math.max(deadline, lease.expiresAt);
    }
    return deadline;
  }

  private canAttempt(episode: ActiveEpisode, ignoreManual = false): boolean {
    return this.episodes.get(episode.chatId) === episode && !this.foreground.has(episode.chatId)
      && (ignoreManual || !this.manualRuns.busy(episode.chatId) && !this.manualActions?.ownPending(episode.chatId)) && this.clock.now() < this.leaseDeadline(episode);
  }

  private schedule(episode: ActiveEpisode): void {
    episode.cancelTimer?.();
    if (episode.lane === "replay") return this.scheduleReplay(episode);
    const now = this.clock.now();
    const expiry = Date.parse(episode.estimate.warmUntil);
    const lease = this.leaseDeadline(episode);
    const visible = lease > now;
    if (now >= expiry || (episode.leaseBound && !visible)) return this.invalidate(episode.chatId);
    episode.leaseBound ||= visible;
    const alarm = !visible ? expiry : Math.min(expiry, lease, episode.attempted || this.manualRuns.busy(episode.chatId) || this.manualActions?.ownPending(episode.chatId) ? expiry : Math.max(now, expiry - LEAD_MS));
    episode.cancelTimer = this.clock.schedule(alarm, async () => {
      if (this.episodes.get(episode.chatId) !== episode) return;
      if (!episode.attempted && this.canAttempt(episode) && this.clock.now() >= expiry - LEAD_MS) {
        const { providerProfileId, keyRevision, model, routeTag, prefixIdentity } = episode.estimate.provenance;
        const revision = JSON.stringify([episode.chatId, episode.branchId, providerProfileId, keyRevision, model, routeTag, prefixIdentity, expiry]);
        if (this.attemptedRevisions.has(revision)) return this.invalidate(episode.chatId);
        this.attemptedRevisions.set(revision, expiry);
        episode.attempted = true;
        this.schedule(episode);
        try { await this.attempt(episode); }
        catch { if (this.episodes.get(episode.chatId) === episode) this.invalidate(episode.chatId); }
      } else this.schedule(episode);
    });
  }

  private facts(episode: Episode, now: number): { estimate: Estimate; echo: Echo | null } | null {
    const rows = this.deps.meter.cacheReceipts(episode.chatId);
    const estimate = this.estimate(rows, episode.branchId, now);
    if (!estimate || estimate.warmUntil !== episode.estimate.warmUntil || estimate.provenance.requestId !== episode.estimate.provenance.requestId) return null;
    const anchor = rows.find((row) => row.requestId === estimate.provenance.requestId);
    if (!anchor) return null;
    const echo = rowEcho(episode.latestReceipt);
    // The displayed estimate trusts the outbound identity. A paid read also requires uncontradicted echoes
    // for the original write and all reads which could have renewed this same cache entry.
    const supporting = rows.filter((row) => row.branchId === anchor.branchId && row.sentAt >= anchor.sentAt
      && row.sentAt <= episode.latestReceipt.sentAt && row.cachePrefixIdentity === anchor.cachePrefixIdentity
      && row.cacheRouteTag === anchor.cacheRouteTag && (row.cacheReadTokens ?? 0) > 0);
    const lineage = [anchor, ...supporting, episode.latestReceipt];
    return { estimate, echo: lineage.every((row) => compatibleEcho(rowEcho(row), echo, estimate.provenance.routeTag))
      ? { ...echo, endpointTag: lineage.every((row) => row.endpointTag !== null) ? echo.endpointTag : null } : null };
  }

  private async attempt(episode: Episode): Promise<void> {
    const stop = () => { if (this.episodes.get(episode.chatId) === episode) this.invalidate(episode.chatId); };
    const { foreground, capture: { candidate }, controller: { signal } } = episode;
    // Durable fail-closed invariant: without live prefix proof the
    // attempt stops before catalogue I/O or transport; the guard then checks
    // route, price, budget and timing, so an unproven warm read never dispatches.
    if (this.deps.liveFailClosed) return stop();
    if (!(await this.authorityMatches(episode)) || (await this.historyStale(episode))) return stop();
    const injectedProof = this.deps.prove?.(candidate, foreground);
    const liveBound = episode.capture.lineage && openRouterSharedPrefixLowerBound(episode.capture.lineage,
      episode.latestReceipt.cacheReadTokens, episode.latestReceipt.cacheWriteTokens);
    const earlyFacts = this.facts(episode, this.clock.now());
    if (!injectedProof && (!liveBound || !foreground.inputTokens
      || !(foreground.cacheWriteTokens && foreground.cacheWriteTokens > 0) || !earlyFacts?.echo
      || earlyFacts.echo.serviceTier !== candidate.serviceTier || foreground.cacheEventAt === null)) return stop();
    const before = await this.deps.resolveCurrent(episode);
    if (!before || !this.canAttempt(episode) || this.flights.has(episode.chatId)
      || this.clock.now() + REQUEST_MS >= Date.parse(episode.estimate.warmUntil)) return stop();
    const { profile } = before;
    const model = foreground.cacheModel;
    if (!model || !this.matchesCurrent(profile, foreground, candidate, model)) return stop();
    const fetcher = await this.deps.resolveFetch(profile) ?? fetch;
    if (!this.canAttempt(episode)) return stop();
    const pricesFreshSince = this.clock.now();
    const refresh = await this.deps.refresh(model, fetcher, signal);
    if (!(await this.authorityMatches(episode)) || (await this.historyStale(episode))) return stop();
    const current = await this.deps.resolveCurrent(episode);
    if (!current || !this.canAttempt(episode) || !this.matchesCurrent(current.profile, foreground, candidate, model)
      || !this.sameProxy(profile, current.profile)) return stop();
    const preference = current.profile.openRouterModelPreferences?.[model];
    const configured = resolveOpenRouterWarmingLimits(preference);
    if (!preference || !configured) return stop();
    const limits = tightenWarmLimits({ minutes: candidate.limitMinutes, caps: { usd: candidate.limitUsd, attempts: candidate.limitAttempts } }, configured);
    const now = this.clock.now();
    const facts = this.facts(episode, now);
    if (!facts) return stop();
    const endpoint = refresh.snapshot?.catalog.endpoints.find((row) => row.tag === candidate.routeTag);
    const pricing = endpoint?.pricing;
    const proof: WarmProof | undefined = injectedProof ?? (pricing && liveBound ? {
      billingAuthScheme: "openrouter",
      priceBasis: [pricing.prompt, pricing.completion, pricing.input_cache_read, pricing.input_cache_write].every(isPositiveOpenRouterDecimal)
        ? "openrouter-usd-billing-token" : null,
      reusablePrefixTokensLowerBound: liveBound,
      inputTokensUpperBound: foreground.inputTokens,
      hasReasoning: false,
      maxPriceSupported: false,
    } : undefined);
    const { inputTokens, cacheReadTokens, cacheWriteTokens } = episode.latestReceipt;
    const { providerProfileId, keyRevision } = foreground;
    const decision = decideOpenRouterWarm({
      now,
      binding: {
        chatId: episode.chatId, branchId: episode.branchId, providerProfileId, keyRevision, model, prefixIdentity: candidate.prefixIdentity,
        connection: { endpoint: current.profile.endpoint, generationMode: current.profile.generationMode, providerPreset: current.profile.providerPreset,
          authKind: resolveProviderAuthorization(current.profile.authorization).authKind },
        billingAuthScheme: proof?.billingAuthScheme ?? null,
        preference: { ...preference, warmingLimitMinutes: limits.minutes, warmingCaps: limits.caps },
      },
      prefix: { chatId: episode.chatId, estimate: facts.estimate, reportedRoute: facts.echo,
        usage: { inputTokens, cacheReadTokens, cacheWriteTokens, reusablePrefixTokensLowerBound: proof?.reusablePrefixTokensLowerBound ?? null } },
      route: { refresh, pricesFreshSince, priceBasis: proof?.priceBasis ?? null, maxPriceSupported: proof?.maxPriceSupported ?? false,
        cachePolicy: deriveOpenRouterCachePolicy({ model, transport: COAUTHOR_TRANSPORT.chatCompletions,
          endpoint: refresh.snapshot?.catalog.endpoints.find((endpoint) => endpoint.tag === candidate.routeTag) }) },
      warmBody: { transport: COAUTHOR_TRANSPORT.chatCompletions, cacheTtl: "5m", maxTokens: 1, outputTokensUpperBound: 1,
        inputTokensUpperBound: proof?.inputTokensUpperBound ?? null, requestTimeUpperBoundMs: REQUEST_MS,
        hasTools: false, hasMedia: false, hasReasoning: proof?.hasReasoning ?? null },
      allowance: this.allowance(episode, current.keySpendLimit),
    });
    if (!decision.admissible || decision.wire.service_tier !== candidate.serviceTier || !facts.echo || !proof || !this.canAttempt(episode)) return stop();
    const withoutTagIsUnambiguous = !refresh.snapshot?.catalog.endpoints.some((endpoint) => endpoint.tag !== candidate.routeTag
      && endpoint.providerName === facts.echo?.provider && (endpoint.serviceTier === undefined || (endpoint.serviceTier ?? "default") === facts.echo.serviceTier));
    const echo = facts.echo;
    const result = await this.dispatchWarm(episode, fetcher, current.profile, decision, now, REQUEST_MS, (value, receipt) =>
      boundedWarmCompletion(value, 1, false) && receipt.cacheWriteTokens === 0
      && receipt.cacheReadTokens !== undefined && receipt.cacheReadTokens >= (proof.reusablePrefixTokensLowerBound ?? Infinity)
      && receipt.inputTokens !== undefined && receipt.cacheReadTokens <= receipt.inputTokens && receipt.inputTokens <= (proof.inputTokensUpperBound ?? -1)
      && (receipt.endpointTag !== undefined || withoutTagIsUnambiguous)
      && compatibleEcho({ provider: receipt.provider ?? null, serviceTier: receipt.serviceTier ?? null, endpointTag: receipt.endpointTag ?? null,
        pinMismatch: receipt.pinMismatch ?? null }, echo, candidate.routeTag) ? "hit" : "unknown");
    const { row: recorded, receipt } = result ?? {};
    if (result?.outcome === "hit" && recorded?.cost != null && this.canAttempt(episode)) {
      const revised = this.estimate(this.deps.meter.cacheReceipts(episode.chatId), episode.branchId, this.clock.now());
      if (revised?.state === "warm" && revised.provenance.requestId === episode.estimate.provenance.requestId && revised.warmUntil > episode.estimate.warmUntil) {
        episode.settled = sumOpenRouterMoney([episode.settled, recorded.cost]);
        episode.latestReceipt = recorded;
        episode.capture.observation = receipt;
        episode.estimate = revised;
        episode.attempted = false;
        this.notifyManualState(episode.chatId);
        if (warmCountReached(episode.attempts, limits.caps)) stop();
        else this.schedule(episode);
        return;
      }
    }
    stop();
  }

  private matchesCurrent(profile: StoredProviderProfileWithAuthorization, row: OpenRouterRequest, candidate: OpenRouterPreparedWarmCandidate, model: string) {
    const preference = profile.openRouterModelPreferences?.[model];
    return this.matchesConnection(profile, row, model)
      && preference?.routeTag === candidate.routeTag && preference.warmingEnabled && preference.cache?.enabled && preference.cache.ttl === "5m";
  }

  private matchesConnection(profile: StoredProviderProfileWithAuthorization, row: OpenRouterRequest, model: string) {
    return profile.id === row.providerProfileId && "keyRevision" in profile && profile.keyRevision === row.keyRevision
      && profile.defaultModel === model && !!profile.apiKey && profile.generationMode === GENERATION_MODE.chat
      && isOfficialOpenRouterApiBaseUrl(profile.endpoint) && resolveProviderAuthorization(profile.authorization).authKind === PROVIDER_AUTH_KIND.apiKey;
  }

  private sameProxy(before: StoredProviderProfileWithAuthorization, after: StoredProviderProfileWithAuthorization): boolean {
    return before.proxyMode === after.proxyMode && before.proxyId === after.proxyId;
  }

  private reservations({ providerProfileId, keyRevision }: Pick<OpenRouterRequest, "providerProfileId" | "keyRevision">) {
    return sumOpenRouterMoney([...this.flights.values()].filter((flight): flight is Flight & { reservation: string } =>
      flight.profileId === providerProfileId && flight.keyRevision === keyRevision && flight.reservation !== null)
      .map((flight) => flight.reservation));
  }

  private allowance(episode: ActiveEpisode, keySpendLimit: Allowance["keySpendLimit"]) {
    return { foregroundCompletedAt: episode.foregroundCompletedAt, settledWarmChargesUsd: episode.settled, attemptsUsed: episode.attempts,
      outstandingReservationsUsd: this.reservations(episode.foreground), keySpendLimit };
  }

  /** A manual lane decision carries no reservation (owner ruling 2026-12-18): the flight record keeps a
   * reservation only where one exists, and the cost-against-reservation check applies only then. */
  private async dispatchWarm(episode: ActiveEpisode | ManualDispatch, fetcher: ProviderFetch, profile: StoredProviderProfileWithAuthorization,
    decision: { reservationUsd?: string | null; wire: OpenRouterPinWire }, now: number, timeoutMs: number,
    classify: (value: unknown, receipt: OpenRouterObservation) => ObservedReplayOutcome): Promise<WarmDispatchOutcome | undefined> {
    const { chatId, branchId, capture: { candidate }, foreground: { providerProfileId, keyRevision } } = episode;
    const eligible = () => episode.lane === "manual" ? !this.foreground.has(chatId) && !episode.controller.signal.aborted : this.canAttempt(episode);
    if (!eligible() || this.flights.has(chatId)) return;
    const deadline = now + timeoutMs;
    const joined = Promise.withResolvers<void>();
    const flight: Flight = { lane: episode.lane, profileId: providerProfileId, keyRevision, reservation: decision.reservationUsd ?? null, wait: joined.promise, deadline };
    this.flights.set(chatId, flight);
    const timeout = episode.lane === "manual" ? undefined : this.clock.schedule(deadline, () => this.stopEpisode(episode));
    // The manual lane's flight leaves `flights` the moment the lane's signal aborts (owner ruling
    // 2026-12-18): the deadline and the user's cancel free the chat at once, whatever the transport does
    // next — the transport promise runs on and settles the ledger row when it answers. The automatic
    // lanes keep their flights until they settle, as before.
    const release = () => { if (this.flights.get(chatId) === flight) this.flights.delete(chatId); };
    if (episode.lane === "manual") episode.controller.signal.addEventListener("abort", release, { once: true });
    try {
      const { requestId, settle } = this.deps.meter.begin({ chatId, branchId, providerProfileId, keyRevision, model: episodeModel(episode) ?? undefined,
        sentAt: now, purpose: "warm", freeAttempt: false });
      let receipt: OpenRouterObservation = { sentAt: now };
      let outcome: ObservedReplayOutcome = "unknown";
      /** Assigned when the provider's own answer is a failure; the outcome string and the failure answer
       * live in one value so the settlement's type carries their correlation. */
      let failure: { outcome: "provider-error"; providerError: ChatOpenRouterManualWarmProviderError } | undefined;
      const signal = episode.controller.signal;
      try {
        episode.attempts++;
        const response = await fetcher(COMPLETIONS, { method: "POST", redirect: "error", headers: buildHeaders(profile.apiKey ?? "", true, COMPLETIONS),
           body: serializeOpenRouterWarmRequest(candidate, decision.wire), signal });
        if (episode.lane === "manual" && !response.ok) {
          // A refused manual warm is the provider's error with the provider's message (owner ruling
          // 2026-12-18): no cost is stamped, so the receipt keeps what the provider reported — normally
          // nothing — the ledger row keeps a null cost and the spend summary counts the request as one
          // of unknown cost. Never retried; Retry-After is not read.
          failure = { outcome: "provider-error", providerError: { status: response.status, message: await readProviderErrorBody(response) } };
        } else if (response.ok && response.headers.get("content-type")?.includes("application/json")) {
          const observed = observeOpenRouterResponse(response, [], now, undefined, { settle: (value) => { receipt = value; } });
          // The body is read once as text: the parsed value classifies, and a 2xx envelope that carries
          // an `error` gets its message from the shared reader's parsed-envelope half, with the raw body
          // text as the reader's own fallback message.
          const body = await observed.text();
          const value: unknown = JSON.parse(body);
          if (episode.lane === "manual" && isRecord(value) && value.error) {
            const message = extractProviderErrorBodyText(value);
            failure = { outcome: "provider-error", providerError: { status: response.status, message: message === null ? body.trim() : message.trim() } };
          } else if (eligible() && this.clock.now() < deadline && !!receipt.generationId && (episode.lane === "manual"
            || (isOpenRouterMoney(receipt.cost) && (decision.reservationUsd == null
              || compareOpenRouterMoney(receipt.cost, decision.reservationUsd) <= 0)))) {
            // The manual lane classifies on the reported counts alone (owner ruling 2026-12-18): a known
            // cost is no longer a precondition and the reservation never gates a manual request; the
            // automatic lanes keep requiring a money cost under the reservation.
            outcome = classify(value, receipt);
          }
        } else {
          if ([400, 401, 402, 403, 404, 422, 429, 503].includes(response.status)) receipt.cost = "0";
          await response.body?.cancel();
        }
      } catch {
        // A transport abort or malformed body is not evidence of a cache read; keep any observed spend.
        outcome = "unknown";
        failure = undefined;
      } finally {
        settle(outcome === "hit" && episode.lane === "sliding" ? { ...receipt, cachePolicy: "claude", cacheRequestTtl: "5m",
          cachePrefixIdentity: episode.capture.candidate.prefixIdentity, cacheRouteTag: candidate.routeTag, cacheEventAt: now } : receipt);
      }
      const row = this.deps.meter.cacheReceipts(chatId).find((row) => row.requestId === requestId);
      return failure ? { ...failure, receipt, row } : { outcome, receipt, row };
    } finally {
      timeout?.();
      if (episode.lane === "manual") episode.controller.signal.removeEventListener("abort", release);
      // A settled transport removes only the flight it registered, never a flight registered later for
      // the same chat.
      if (this.flights.get(chatId) === flight) this.flights.delete(chatId);
      joined.resolve();
    }
  }
}
