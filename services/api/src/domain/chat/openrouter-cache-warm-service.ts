import type { OpenRouterRequest } from "@vibe-tavern/db";
import type { ChatOpenRouterManualWarmProviderError, ChatOpenRouterWarmingLease } from "@vibe-tavern/api-contracts";
import {
  COAUTHOR_TRANSPORT, GENERATION_MODE, PROVIDER_AUTH_KIND, compareOpenRouterMoney, isImplicitOnlyGemini, isOpenRouterMoney, isPositiveOpenRouterDecimal, isRecord, log,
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
import type { OpenRouterKeyBudget } from "./openrouter-key-budget.js";
import type { OpenRouterMetering } from "./openrouter-metering.js";
import { openRouterWarmPromptBodyEquals, realClock, type ActiveEpisode, type Capture, type Echo, type Episode, type Estimate, type Flight, type ManualDispatch, type ManualDispatchRecord, type OpenRouterPreparedReplayBody, type OpenRouterWarmHistoryFreshness, type ReplayEpisode, type WarmClock, type WarmDispatchOutcome, type WarmProof } from "./openrouter-warm-episode-types.js";
import { episodeModel } from "./openrouter-warm-episode-types.js";
import { createOpenRouterWarmTokenSource, type OpenRouterWarmTokenSource } from "./openrouter-warm-token-sources.js";
import { buildOpenRouterWarmAllowance, resolveOpenRouterWarmTokenBound } from "./openrouter-warm-allowance.js";
import { dispatchWarmFlight } from "./openrouter-warm-dispatch.js";
import { decideOpenRouterWarm } from "./openrouter-warm-guard.js";
import { nextOpenRouterWarmLineage, openRouterSharedPrefixLowerBound, type OpenRouterWarmLineage } from "./openrouter-warm-lineage.js";
import { decideOpenRouterReplay, resolvePaidWarmRoute } from "./openrouter-replay-admission.js";
import { boundedWarmCompletion, classifyReplay, replayExpiresAt, replayRequestBudget, tightenWarmLimits, warmCountReached, type ObservedReplayOutcome, type SavedWarmLimits } from "./openrouter-warm-replay-schedule.js";
import { matchingManualWarmForeground, matchingReplayForeground, type ManualReplayIntent } from "./openrouter-manual-replay.js";
import { OpenRouterManualActions, type OpenRouterManualActionsDeps } from "./openrouter-manual-actions.js";

const COMPLETIONS = "https://openrouter.ai/api/v1/chat/completions";
const LEASE_MS = 30_000;
const LEAD_MS = 20_000;
const REQUEST_MS = 5_000;

/** The warm service's constructor deps; the production assembly lives in openrouter-cache-warm-factory.ts. */
export interface WarmDeps {
  meter: OpenRouterMetering;
  clock?: WarmClock;
  /** The cheap scope read every lane and every Quota readiness read runs — the chat/profile check
   * alone; the key budget never rides it. */
  resolveCurrent(scope: { chatId: string; branchId: string }): Promise<{ profile: StoredProviderProfileWithAuthorization } | null>;
  /** The key-pooled budget of the automatic limits (owner ruling 2026-12-18: one credential, one
   * budget) — a dependency of its own, resolved only where an automatic lane admits an attempt;
   * the manual lane has no money gate. The limit rides the freshest reading among the profiles
   * sharing the credential material (the supervisor's acceptance reading, 2026-12-18 batch
   * report), with the key's settled warm spend since that reading and the revision→pool map the
   * in-memory reservations pool through. Null without key material. */
  resolveKeyBudget(profile: StoredProviderProfileWithAuthorization): Promise<OpenRouterKeyBudget | null>;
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
  manual?: Pick<OpenRouterManualActionsDeps, "chatRuntime" | "lastMessage" | "selectedVariant" | "historyStamp" | "resolveCurrent"> & {
    /** The attachment media seam the warm's serialization needs (openrouter-manual-warm-prepare.ts).
     * Absent — a branch with attachments stays unsent; nothing is stripped. */
    media?: OpenRouterManualActionsDeps["media"];
    notify(chatId: string): void;
  };
}

function rowEcho(row: Pick<OpenRouterRequest, "provider" | "serviceTier" | "endpointTag" | "pinMismatch">): Echo {
  return { provider: row.provider, serviceTier: row.serviceTier, endpointTag: row.endpointTag, pinMismatch: row.pinMismatch };
}

function compatibleEcho(observed: Echo, expected: Echo, routeTag: string): boolean {
  return observed.pinMismatch !== true && observed.provider !== null && observed.provider === expected.provider
    && observed.serviceTier !== null && observed.serviceTier === expected.serviceTier
    && (observed.endpointTag === null || observed.endpointTag === routeTag);
}

/** ORR-63 owns authenticated lease/revocation calls; ORR-64/65 own the stop surfaces and ORR-66 supplies visible presence.
 * Nothing is resumed from storage on boot. Foreground always wins the shared run gate.
 */
export class OpenRouterCacheWarmService {
  private readonly clock: WarmClock;
  private readonly episodes = new Map<string, ActiveEpisode>();
  private readonly manualActions?: OpenRouterManualActions;
  private readonly manualEpisodes = new Map<string, { actionId: string; episode: ActiveEpisode }>();
  private readonly foreground = new Map<string, { count: number; invalidated?: boolean; autoRevoked?: boolean; authority?: string | null; freshness?: OpenRouterWarmHistoryFreshness; capture?: Capture<OpenRouterForegroundCandidate> }>();
  /** The identity of each manual dispatch (the record type carries the whole list); the deferral
   * compares its body against the claimed replay episode's saved prompt until the action's result
   * is reported (owner ruling 2026-12-18), and a manual hit's new series anchors on it (the
   * report's step 7). */
  private readonly manualDispatches = new Map<string, ManualDispatchRecord>();
  private readonly leases = new Map<string, Map<string, { branchId: string; expiresAt: number; profileId?: string; model?: string; route?: string }>>();
  private readonly leaseUpdates = new Map<string, { issuedAt: number; expiresAt: number }>();
  private leaseGeneration = 0;
  private readonly chatLeaseGenerations = new Map<string, number>();
  private readonly flights = new Map<string, Flight>();
  /** The prepared bodies this process dispatched, for the previous-identical-request token source
   * (owner ruling 2026-12-18); process-local memory, cleared with the service. */
  private readonly tokenSources: OpenRouterWarmTokenSource = createOpenRouterWarmTokenSource();
  private readonly attemptedRevisions = new Map<string, number>();
  private readonly detachCapture: () => void;
  private readonly detachSettlement: () => void;
  private readonly lineages = new Map<string, { binding: string; provider: string; tier: string; lineage: OpenRouterWarmLineage }>();
  private detachRuns?: () => void;
  private disposed = false;

  constructor(private readonly deps: WarmDeps) {
    this.clock = deps.clock ?? realClock;
    if (deps.manual && deps.authority) this.manualActions = new OpenRouterManualActions({ ...deps.manual, clock: this.clock,
      // The manual lane prefers its own naming scope read (ORR-108) when the construction gives one;
      // the shared fallback keeps every direct construction on the bare-null view.
      resolveCurrent: deps.manual.resolveCurrent ?? deps.resolveCurrent, authority: deps.authority,
      catalogue: deps.manualCatalogue ?? (async (model, transport, signal) => deps.refresh(model, transport, signal)),
      catalogueValidMs: deps.manualCatalogueValidMs, resolveFetch: deps.resolveFetch,
      blocked: (chatId) => !!deps.liveFailClosed || this.foreground.has(chatId)
        || (this.flights.has(chatId) && this.flights.get(chatId)?.lane !== "manual") || this.episodes.get(chatId)?.attempted === true,
      dispatch: (chatId, branchId, candidate, controller, transport, profile, decision, now, timeoutMs, authority, history, classify) => {
        // The action's authority hash and history stamp ride the dispatch (the report's step 7), so
        // a series started from the click reads its staleness against the inputs the dispatched
        // prompt was bound to; the ledger row id joins the record when the flight settles.
        const record: ManualDispatchRecord = { candidate, authority, history, requestId: "" };
        this.manualDispatches.set(chatId, record);
        return this.dispatchWarm({ lane: "manual", chatId, branchId, capture: { candidate, requestId: "" },
          foreground: { providerProfileId: candidate.providerProfileId, keyRevision: candidate.keyRevision }, attempts: 0, controller },
        transport, profile, decision, now, timeoutMs, classify).then((outcome) => {
          if (outcome?.row) record.requestId = outcome.row.requestId;
          return outcome;
        });
      },
      changed: (chatId, branchId, profileId, result, intent) => {
        this.deps.meter.notifyManualWarmState(chatId, branchId, profileId);
        const auto = this.episodes.get(chatId);
        if (!auto) {
          if (result && this.manualEpisodes.get(chatId)?.actionId === intent?.actionId) this.manualEpisodes.delete(chatId);
          // With no series running, a manual hit starts one for the prompt the click warmed (the
          // report's step 7); every other outcome starts nothing.
          if (result && intent) {
            const record = this.takeManualDispatch(chatId);
            if (record && result.outcome === "hit") this.manualHitSeries(chatId, branchId, record);
          }
          return;
        }
        if (!result && intent && this.manualActions?.ownPending(chatId) && !this.manualEpisodes.has(chatId)
          && auto.branchId === branchId && auto.foreground.providerProfileId === profileId
          && episodeModel(auto) === intent.model && auto.capture.candidate.routeTag === intent.route) {
          this.manualEpisodes.set(chatId, { actionId: intent.actionId, episode: auto });
        }
        const claimed = this.manualEpisodes.get(chatId);
        if (result && intent && claimed?.actionId === intent.actionId) {
          this.manualEpisodes.delete(chatId);
          const dispatched = this.takeManualDispatch(chatId);
          if (claimed.episode === auto && auto.lane === "replay" && result.outcome !== "not-sent") {
            if (result.outcome !== "hit" || !auto.limits) return this.stopEpisode(auto);
            // The deferral compares prompts (owner ruling 2026-12-18): a hit defers the series only
            // while the manual warm sent the prompt the episode saved — equal prepared bodies; a
            // stale saved prompt stops the series instead of spending on a prefix nothing will
            // read, and on an implicit-only Gemini route the hit then starts a new series for the
            // prompt the click warmed, in the stopped one's place (the report's step 7).
            if (!dispatched || !openRouterWarmPromptBodyEquals(dispatched.candidate, auto.capture.candidate)) {
              this.stopEpisode(auto);
              this.manualHitSeries(chatId, branchId, dispatched);
              return;
            }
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
        this.foreground.set(chatId, { count: 0 });
        this.invalidate(chatId);
        // One notification for the whole start (duplicate-removal ruling 2026-12-18): the action's
        // cancel already notifies through the manual lane's own changed callback, and a dying
        // episode notifies through invalidate; a second unconditional event repeated both.
        this.deps.manual?.notify(chatId);
      } else {
        const turn = this.foreground.get(chatId);
        this.foreground.delete(chatId);
        const capture = state === "finished" ? turn?.capture : undefined;
        this.deps.manual?.notify(chatId);
        if (capture && !("replayIdentity" in capture.candidate)) this.completed(chatId, { ...capture, candidate: capture.candidate });
        else {
          this.lineages.delete(chatId);
          if (capture && "replayIdentity" in capture.candidate && !turn?.autoRevoked) {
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

  /** Local read only; revalidate the active scope and snapshot before offering the action. */
  async getManualReplay(chatId: string, branchId: string) {
    return this.manualActions?.getManualReplay(chatId, branchId);
  }

  manualReplayBusy(chatId: string): boolean {
    return this.foreground.has(chatId) || !!this.manualActions?.busy(chatId) || this.flights.has(chatId) || this.episodes.get(chatId)?.attempted === true;
  }

  async startManualReplay(chatId: string, intent: ManualReplayIntent) {
    return this.manualActions?.startManualReplay(chatId, intent);
  }

  /** The user's cancel of the pending manual warm; undefined when no pending action matches. The legacy
   * capture lane has no cancellable pending action, so without the runtime actions it answers nothing. */
  cancelManualReplay(chatId: string, intent: ManualReplayIntent) {
    return this.manualActions?.cancelManualReplay(chatId, intent);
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
    this.deps.manual?.notify(chatId);
  }

  dispose(): void {
    this.disposed = true;
    this.detachRuns?.();
    this.detachCapture();
    this.detachSettlement();
    this.lineages.clear();
    this.manualActions?.dispose();
    this.manualEpisodes.clear();
    this.manualDispatches.clear();
    for (const chatId of this.episodes.keys()) this.invalidate(chatId);
    this.leases.clear();
    this.leaseUpdates.clear();
    this.chatLeaseGenerations.clear();
    this.foreground.clear();
    this.tokenSources.clear();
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
    // Owner, 2026-12-20 (implicit cache report, fix step 6): on an implicit-only Gemini route a
    // warming series starts only from a reported hit — an unread cache write there lives only
    // minutes, so the first automatic read after an ordinary reply would be a full-price miss, and
    // the owner chose zero establishing reads. A receipt without the count is not a hit; no episode
    // means no request. A miss, an unusable receipt, a limit or the end of the visible chat still
    // stops a running series below, with no retry; attemptReplay, the limits, the staleness checks
    // and the lease are unchanged.
    if (isImplicitOnlyGemini(candidate.model) && !((row.cacheReadTokens ?? 0) > 0)) return;
    this.armReplay(chatId, capture, row);
  }

  /** The arming tail both replay starts share (a foreground completion's capture and the report's
   * step-7 manual hit): the episode is lease-bound, its time limit counts from the anchor's
   * completion, its limits resolve through the preference as for any episode, and its first read is
   * due one interval after that completion. Without a live lease or resolved limits it stops at
   * once; the resolveCurrent continuation re-checks liveness before it arms anything. */
  private armReplay(chatId: string, capture: Capture<OpenRouterPreparedReplay>, row: OpenRouterRequest & { branchId: string }): void {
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

  /** Fix step 7 of the implicit cache report (the supervisor's recorded reading, 2026-12-20): on an
   * implicit-only Gemini route a manual hit starts a warming series for the prompt the click
   * warmed, so a cache established by hand does not expire while the user writes the next reply.
   * The click's own ledger row is the series' foreground, checked on the identity fields
   * matchingReplayForeground demands of a chat row; the action's authority hash and history stamp
   * ride the capture, so every later read is staleness-checked as any replay read is — an old
   * prompt never leaves after the context changed. The click itself is never repeated: the series'
   * first read is one interval after the hit, and the manual warm stays one request per click. */
  private manualHitSeries(chatId: string, branchId: string, record: ManualDispatchRecord | undefined): void {
    if (!record || this.episodes.has(chatId) || !isImplicitOnlyGemini(record.candidate.model)) return;
    const row = this.deps.meter.cacheReceipts(chatId).find((receipt) => receipt.requestId === record.requestId);
    if (!matchingManualWarmForeground(record.candidate, row) || (this.deps.authority && !record.authority)) return;
    if (!((row.cacheReadTokens ?? 0) > 0)) return;
    const capture: Capture<OpenRouterPreparedReplay> = { candidate: record.candidate, requestId: record.requestId, authority: record.authority,
      // The replay lane's staleness half reads the all-rows stamp alone (historyStale); the manual
      // binding covers every row of the branch and carries no prefix window, so the prefix fields
      // stay empty.
      freshness: { allRows: record.history, prefixRows: "", prefixRowsCount: 0 } };
    this.armReplay(chatId, capture, row);
  }

  /** The dispatched record the reported action consumed (owner ruling 2026-12-18: the body is kept
   * until the action's result is reported); a record of no live action is dropped. */
  private takeManualDispatch(chatId: string): ManualDispatchRecord | undefined {
    const record = this.manualDispatches.get(chatId);
    this.manualDispatches.delete(chatId);
    return record;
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
    const alarm = Math.min(end, lease, episode.attempted || this.manualActions?.ownPending(episode.chatId) ? end : Math.max(now, episode.nextAt));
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
    // The key budget (the owner's ruling of 2026-12-18: one credential, one budget) is read only
    // here, where the replay lane admits an attempt — the supervisor's acceptance moved it off the
    // cheaper scope reads (2026-12-18 batch report) — through its own dependency.
    const keyBudget = await this.deps.resolveKeyBudget(current.profile);
    const decision = decideOpenRouterReplay({ now, route, capture: candidate, captureRequestId: requestId, foreground: episode.foreground,
      binding: { chatId: episode.chatId, branchId: episode.branchId, providerProfileId: candidate.providerProfileId, keyRevision: candidate.keyRevision,
        model: candidate.model, connection, preference: { ...preference, warmingLimitMinutes: limits.minutes, warmingCaps: limits.caps } },
      allowance: { ...this.allowance(episode, keyBudget), requestTimeUpperBoundMs },
      inputTokensFallback: this.warmInputTokenBound(candidate, candidate.model, current.profile),
    });
    const pin = resolvePaidWarmRoute(gate);
    if (!decision.admissible || !pin) return stop();
    // Admission and reservation stay synchronous around the final reads: the key budget is read
    // where the lane admits an attempt, and no other flight can slip in between that read and
    // the single POST.
    const settled = await this.dispatchWarm(episode, fetcher, current.profile, decision, now, requestTimeUpperBoundMs, classifyReplay(decision, pin));
    if (settled?.outcome !== "hit" || !isOpenRouterMoney(settled.row?.cost) || !this.canAttempt(episode)) return stop();
    episode.settled = sumOpenRouterMoney([episode.settled, settled.row.cost]);
    episode.limits = { ...captured, ...limits };
    if (warmCountReached(episode.attempts, limits.caps) || (limits.caps.usd !== null && compareOpenRouterMoney(episode.settled, limits.caps.usd) >= 0)) return stop();
    episode.nextAt = this.clock.now() + captured.intervalSeconds * 1_000;
    episode.attempted = false;
    this.deps.manual?.notify(episode.chatId);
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
      && (ignoreManual || !this.manualActions?.ownPending(episode.chatId)) && this.clock.now() < this.leaseDeadline(episode);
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
    const alarm = !visible ? expiry : Math.min(expiry, lease, episode.attempted || this.manualActions?.ownPending(episode.chatId) ? expiry : Math.max(now, expiry - LEAD_MS));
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
    // The input-token bound resolves after the scope read below (owner ruling 2026-12-18: the
    // provider's statistics first, then the previous identical body, then the padded pre-estimate).
    if (!injectedProof && (!liveBound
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
    // The input-token number in the owner's order (owner ruling 2026-12-18): the foreground
    // receipt's own statistics first; when they are missing, the previous identical prepared
    // body's reported count, then the server tokenizer pre-estimate with the context margin.
    const foregroundTokens = foreground.inputTokens;
    const tokenBound = foregroundTokens !== null && foregroundTokens > 0
      ? { tokens: foregroundTokens, estimated: false }
      : this.warmInputTokenBound(candidate, model, current.profile);
    if (!injectedProof && !tokenBound) return stop();
    const limits = tightenWarmLimits({ minutes: candidate.limitMinutes, caps: { usd: candidate.limitUsd, attempts: candidate.limitAttempts } }, configured);
    const now = this.clock.now();
    const facts = this.facts(episode, now);
    if (!facts) return stop();
    const endpoint = refresh.snapshot?.catalog.endpoints.find((row) => row.tag === candidate.routeTag);
    const pricing = endpoint?.pricing;
    const proof: WarmProof | undefined = injectedProof ?? (pricing && liveBound && tokenBound ? {
      billingAuthScheme: "openrouter",
      priceBasis: [pricing.prompt, pricing.completion, pricing.input_cache_read, pricing.input_cache_write].every(isPositiveOpenRouterDecimal)
        ? "openrouter-usd-billing-token" : null,
      reusablePrefixTokensLowerBound: liveBound,
      // A locally estimated bound never rides the proof: the classification it would feed must
      // never reject the provider's reported counts for exceeding an estimate (owner 2026-12-18).
      inputTokensUpperBound: tokenBound.estimated ? null : tokenBound.tokens,
      hasReasoning: false,
      maxPriceSupported: false,
    } : undefined);
    const { cacheReadTokens, cacheWriteTokens } = episode.latestReceipt;
    // The usage facts read the resolved number: the estimate only sizes the reservation and the
    // sanity checks, it never claims receipt authority (owner ruling 2026-12-18).
    const inputTokens = tokenBound?.tokens ?? episode.latestReceipt.inputTokens;
    // The key budget (the owner's ruling of 2026-12-18: one credential, one budget) is read only
    // here, where the sliding lane admits an attempt — the supervisor's acceptance moved it off
    // the cheaper scope reads (2026-12-18 batch report) — through its own dependency.
    const keyBudget = await this.deps.resolveKeyBudget(current.profile);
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
        inputTokensUpperBound: injectedProof ? injectedProof.inputTokensUpperBound : tokenBound?.tokens ?? null, requestTimeUpperBoundMs: REQUEST_MS,
        hasTools: false, hasMedia: false, hasReasoning: proof?.hasReasoning ?? null },
      allowance: this.allowance(episode, keyBudget),
    });
    if (!decision.admissible || decision.wire.service_tier !== candidate.serviceTier || !facts.echo || !proof || !this.canAttempt(episode)) return stop();
    const withoutTagIsUnambiguous = !refresh.snapshot?.catalog.endpoints.some((endpoint) => endpoint.tag !== candidate.routeTag
      && endpoint.providerName === facts.echo?.provider && (endpoint.serviceTier === undefined || (endpoint.serviceTier ?? "default") === facts.echo.serviceTier));
    const echo = facts.echo;
    const result = await this.dispatchWarm(episode, fetcher, current.profile, decision, now, REQUEST_MS, (value, receipt) =>
      boundedWarmCompletion(value, 1, false) && receipt.cacheWriteTokens === 0
      && receipt.cacheReadTokens !== undefined && receipt.cacheReadTokens >= (proof.reusablePrefixTokensLowerBound ?? Infinity)
      && receipt.inputTokens !== undefined && receipt.cacheReadTokens <= receipt.inputTokens
      // A null bound is a locally estimated one: a local estimate is never grounds to reject the
      // provider's reported counts (owner ruling 2026-12-18).
      && (proof.inputTokensUpperBound === null || receipt.inputTokens <= proof.inputTokensUpperBound)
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
        this.deps.manual?.notify(episode.chatId);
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

  /** The allowance an automatic admission reads: the episode's own facts, the key-pooled
   * reservations and the key's settled spend since its reading — the shared budget is the owner's
   * ruling (2026-12-18), the freshest-reading window is the supervisor's acceptance reading
   * (2026-12-18 batch report); the assembly itself lives in openrouter-warm-allowance.ts. */
  private allowance(episode: ActiveEpisode, key: OpenRouterKeyBudget | null) {
    return buildOpenRouterWarmAllowance({ episode, foreground: episode.foreground, flights: [...this.flights.values()], key });
  }

  /** The input-token bound in the owner's source order minus its first source — see
   * resolveOpenRouterWarmTokenBound; the caller checks the foreground receipt first. */
  private warmInputTokenBound(body: OpenRouterPreparedReplayBody, model: string | undefined,
    profile: StoredProviderProfileWithAuthorization): { tokens: number; estimated: boolean } | null {
    return resolveOpenRouterWarmTokenBound({ body, model, tokenSources: this.tokenSources, receipt: (requestId) => this.deps.meter.receipt(requestId), profile });
  }

  /** The one flight all three lanes fly — registration, the metered POST, the observation's
   * settlement and the classification hand-off — lives in openrouter-warm-dispatch.ts; the class
   * hands it its own scheduling state and gates. A manual lane decision carries no reservation
   * (owner ruling 2026-12-18): the flight record keeps a reservation only where one exists, and
   * the cost-against-reservation check applies only then. */
  private dispatchWarm(episode: ActiveEpisode | ManualDispatch, fetcher: ProviderFetch, profile: StoredProviderProfileWithAuthorization,
    decision: { reservationUsd?: string | null; wire: OpenRouterPinWire | null }, now: number, timeoutMs: number,
    classify: (value: unknown, receipt: OpenRouterObservation) => ObservedReplayOutcome): Promise<WarmDispatchOutcome | undefined> {
    return dispatchWarmFlight({ flights: this.flights, clock: this.clock, meter: this.deps.meter,
      canAttempt: (candidate) => this.canAttempt(candidate),
      manualEligible: () => !this.foreground.has(episode.chatId) && !episode.controller.signal.aborted,
      stopEpisode: (candidate) => this.stopEpisode(candidate),
      record: (requestId, body) => this.tokenSources.record(requestId, body),
      episode, fetcher, profile, decision, now, timeoutMs, classify });
  }
}
