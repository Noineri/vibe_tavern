import type { OpenRouterRequest, StoreContainer } from "@vibe-tavern/db";
import type { ChatOpenRouterWarmingLease } from "@vibe-tavern/api-contracts";
import {
  COAUTHOR_TRANSPORT, OPENROUTER_WARMING_DEFAULT_ATTEMPTS, PROVIDER_AUTH_KIND, compareOpenRouterMoney, isOpenRouterMoney, isPositiveOpenRouterDecimal, isRecord, log,
  resolveProviderAuthorization, sumOpenRouterMoney, type AgentRunOwner, type StoredProviderProfileWithAuthorization,
} from "@vibe-tavern/domain";
import { observeOpenRouterResponse } from "../../infrastructure/ai/openrouter-observation.js";
import type { OpenRouterObservation, OpenRouterPreparedWarmCandidate } from "../../infrastructure/ai/provider-execution-types.js";
import type { AgentRunRegistry } from "../agent/agent-run-registry.js";
import { deriveOpenRouterCachePolicy } from "../providers/openrouter-cache-policy.js";
import { refreshOpenRouterEndpoints } from "../providers/openrouter-endpoints-lookup.js";
import type { OpenRouterEndpointsMirror, OpenRouterEndpointsRefresh } from "../providers/openrouter-endpoints-mirror.js";
import { resolveProviderFetchForProfile, type ProviderFetch } from "../providers/provider-fetch-factory.js";
import { buildHeaders, isOfficialOpenRouterApiBaseUrl } from "../providers/provider-transport.js";
import { estimateOpenRouterCache } from "./openrouter-cache-state.js";
import type { OpenRouterMetering } from "./openrouter-metering.js";
import { decideOpenRouterWarm, type OpenRouterWarmDecision, type OpenRouterWarmGuardInput } from "./openrouter-warm-guard.js";
import { nextOpenRouterWarmLineage, openRouterSharedPrefixLowerBound, type OpenRouterWarmLineage } from "./openrouter-warm-lineage.js";
import { snapshotOpenRouterWarmAuthority } from "./openrouter-warm-authority.js";

const COMPLETIONS = "https://openrouter.ai/api/v1/chat/completions";
const LEASE_MS = 30_000;
const LEAD_MS = 20_000;
const REQUEST_MS = 5_000;

interface WarmClock {
  now(): number;
  schedule(at: number, run: () => void | Promise<void>): () => void;
}
const realClock: WarmClock = {
  now: Date.now,
  schedule(at, run) {
    const timer = setTimeout(() => { void run(); }, Math.max(0, at - Date.now()));
    timer.unref();
    return () => clearTimeout(timer);
  },
};

type Allowance = OpenRouterWarmGuardInput["allowance"];
type Echo = NonNullable<OpenRouterWarmGuardInput["prefix"]["reportedRoute"]>;
type Estimate = NonNullable<OpenRouterWarmGuardInput["prefix"]["estimate"]>;
type Admission = Extract<OpenRouterWarmDecision, { admissible: true }>;

/** A verified, receipt-based interpretation for this prepared body, not a catalogue assertion or a tokenizer guess. */
interface WarmProof {
  billingAuthScheme: OpenRouterWarmGuardInput["binding"]["billingAuthScheme"];
  priceBasis: OpenRouterWarmGuardInput["route"]["priceBasis"];
  reusablePrefixTokensLowerBound: number | null;
  inputTokensUpperBound: number | null;
  hasReasoning: boolean | null;
  maxPriceSupported: boolean;
}

interface WarmDeps {
  meter: OpenRouterMetering;
  clock?: WarmClock;
  resolveCurrent(scope: { chatId: string; branchId: string }): Promise<{
    profile: StoredProviderProfileWithAuthorization;
    keySpendLimit: Allowance["keySpendLimit"];
  } | null>;
  refresh(model: string, transport: ProviderFetch, signal: AbortSignal): Promise<OpenRouterEndpointsRefresh>;
  resolveFetch(profile: StoredProviderProfileWithAuthorization): Promise<ProviderFetch | undefined>;
  authority?(chatId: string): Promise<string | null>;
  prove?(candidate: OpenRouterPreparedWarmCandidate, foreground: OpenRouterRequest): WarmProof;
  liveFailClosed?: boolean;
}

interface Capture {
  candidate: OpenRouterPreparedWarmCandidate;
  requestId: string;
  observation?: OpenRouterObservation;
  authority?: string | null;
  lineage?: OpenRouterWarmLineage;
}
interface Episode {
  chatId: string;
  branchId: string;
  capture: Capture;
  foreground: OpenRouterRequest;
  foregroundCompletedAt: number;
  latestReceipt: OpenRouterRequest;
  estimate: Estimate;
  settled: string;
  attempts: number;
  attempted: boolean;
  leaseBound: boolean;
  controller: AbortController;
  cancelTimer?: () => void;
}
interface Flight {
  profileId: string;
  keyRevision: string;
  reservation: string;
  wait: Promise<void>;
}

function rowEcho(row: Pick<OpenRouterRequest, "provider" | "serviceTier" | "endpointTag" | "pinMismatch">): Echo {
  return { provider: row.provider, serviceTier: row.serviceTier, endpointTag: row.endpointTag, pinMismatch: row.pinMismatch };
}

function compatibleEcho(observed: Echo, expected: Echo, routeTag: string): boolean {
  return observed.pinMismatch !== true && observed.provider !== null && observed.provider === expected.provider
    && observed.serviceTier !== null && observed.serviceTier === expected.serviceTier
    && (observed.endpointTag === null || observed.endpointTag === routeTag);
}

function boundedCompletion(value: unknown): boolean {
  if (!isRecord(value) || value.error || !Array.isArray(value.choices) || value.choices.length !== 1 || !isRecord(value.choices[0]) || !isRecord(value.usage)) return false;
  const { finish_reason, message } = value.choices[0];
  const output = value.usage.completion_tokens;
  const details = value.usage.completion_tokens_details;
  return (finish_reason === "stop" || finish_reason === "length") && isRecord(message) && message.role === "assistant"
    && !message.tool_calls && !message.reasoning && !message.reasoning_details
    && (output === 0 || output === 1) && (details == null || (isRecord(details) && (details.reasoning_tokens == null || details.reasoning_tokens === 0)));
}

function bodyFor(candidate: OpenRouterPreparedWarmCandidate, wire: Admission["wire"]): string {
  const envelope = JSON.stringify({ ...candidate.settings, ...wire, max_tokens: 1, stream: false });
  // Replay the foreground messages exactly, without persisting or rebuilding their serialized text.
  return `${envelope.slice(0, -1)},"messages":${candidate.messagesBytes}}`;
}

/** ORR-63 owns authenticated lease/revocation calls; ORR-64/65 own the stop surfaces and ORR-66 supplies visible presence.
 * Nothing is resumed from storage on boot. Foreground always wins the shared run gate.
 */
export class OpenRouterCacheWarmService {
  private readonly clock: WarmClock;
  private readonly episodes = new Map<string, Episode>();
  private readonly foreground = new Map<string, { count: number; invalidated?: boolean; authority?: string | null; capture?: Capture }>();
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
  private detachAgentRuns?: () => void;
  private agentRunRegistry?: AgentRunRegistry<AgentRunOwner>;
  private disposed = false;

  constructor(private readonly deps: WarmDeps) {
    this.clock = deps.clock ?? realClock;
    this.detachCapture = deps.meter.observeForegroundDispatch((chatId, requestId, candidate) => {
      const turn = this.foreground.get(chatId);
      if (!turn) return;
      turn.count++;
      turn.capture = !turn.invalidated && turn.count === 1 && candidate ? { requestId, candidate, authority: turn.authority } : undefined;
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
        this.foreground.set(chatId, { count: 0 });
        this.invalidate(chatId);
      } else {
        const turn = this.foreground.get(chatId);
        this.foreground.delete(chatId);
        if (state === "finished" && turn?.capture) this.completed(chatId, turn.capture);
        else this.lineages.delete(chatId);
      }
    });
  }

  /** Only a visible lease requests authority reads; chats without warming incur no authority I/O. */
  prepareForegroundAuthority(chatId: string, branchId: string): Promise<void> | undefined {
    const turn = this.foreground.get(chatId);
    const authority = this.deps.authority;
    if (!turn || !authority || ![...(this.leases.get(chatId)?.values() ?? [])].some((lease) => lease.branchId === branchId && lease.expiresAt > this.clock.now())) return undefined;
    return authority(chatId).then((value) => { if (this.foreground.get(chatId) === turn) turn.authority = value; }, (error: unknown) => {
      log.tag("openrouter-warm").error("Failed to capture prompt authority: %s", error instanceof Error ? error.message : String(error));
      if (this.foreground.get(chatId) === turn) turn.authority = null;
    });
  }

  bindAgentRuns(registry: AgentRunRegistry<AgentRunOwner>): void {
    this.detachAgentRuns?.();
    this.agentRunRegistry = registry;
    this.detachAgentRuns = registry.onLifecycle(({ owner, state }) => {
      if (this.disposed || owner.kind !== "chat" || !("agentKind" in owner)) return;
      const episode = this.episodes.get(owner.chatId);
      if (state === "started" && this.flights.has(owner.chatId)) this.invalidate(owner.chatId);
      else if (episode) this.schedule(episode);
    });
  }

  /** A non-allocating idle check; only an interrupted transport can delay foreground, bounded by its original deadline. */
  waitForWarm(chatId: string): Promise<void> | undefined { return this.flights.get(chatId)?.wait; }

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
      if (episode.foreground.providerProfileId === profileId && episode.foreground.cacheModel === model) this.invalidate(chatId);
    }
  }

  invalidateChat(chatId: string): void {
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
  }

  dispose(): void {
    this.disposed = true;
    this.detachRuns?.();
    this.detachAgentRuns?.();
    this.agentRunRegistry = undefined;
    this.detachCapture();
    this.detachSettlement();
    this.lineages.clear();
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
    const episode: Episode = { chatId, branchId: row.branchId, capture, foreground: row, latestReceipt: row, estimate,
      foregroundCompletedAt: now, settled: "0", attempts: 0, attempted: false, leaseBound: false, controller: new AbortController() };
    this.episodes.set(chatId, episode);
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

  private leaseDeadline(episode: Episode): number {
    let deadline = 0;
    for (const lease of this.leases.get(episode.chatId)?.values() ?? []) {
      if (lease.branchId === episode.branchId && (lease.profileId === undefined || (lease.profileId === episode.foreground.providerProfileId
        && lease.model === episode.foreground.cacheModel && lease.route === episode.capture.candidate.routeTag))) deadline = Math.max(deadline, lease.expiresAt);
    }
    return deadline;
  }

  private hasAgentRun(chatId: string): boolean {
    return this.agentRunRegistry?.active().some(({ owner }) => owner.kind === "chat" && "agentKind" in owner && owner.chatId === chatId) ?? false;
  }

  private canAttempt(episode: Episode): boolean {
    return this.episodes.get(episode.chatId) === episode && !this.foreground.has(episode.chatId) && !this.hasAgentRun(episode.chatId)
      && this.clock.now() < this.leaseDeadline(episode);
  }

  private schedule(episode: Episode): void {
    episode.cancelTimer?.();
    const now = this.clock.now();
    const expiry = Date.parse(episode.estimate.warmUntil);
    const lease = this.leaseDeadline(episode);
    const visible = lease > now;
    if (now >= expiry || (episode.leaseBound && !visible)) return this.invalidate(episode.chatId);
    episode.leaseBound ||= visible;
    const alarm = !visible ? expiry : Math.min(expiry, lease, episode.attempted || this.hasAgentRun(episode.chatId) ? expiry : Math.max(now, expiry - LEAD_MS));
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
    // Durable fail-closed invariant: without live billing/prefix proof the
    // attempt stops before catalogue I/O or transport; the guard then checks
    // route, price, budget and timing, so an unproven warm read never dispatches.
    if (this.deps.liveFailClosed) return stop();
    if (this.deps.authority && (!episode.capture.authority || await this.deps.authority(episode.chatId) !== episode.capture.authority)) return stop();
    const injectedProof = this.deps.prove?.(candidate, foreground);
    const liveBound = episode.capture.lineage && openRouterSharedPrefixLowerBound(episode.capture.lineage,
      episode.latestReceipt.cacheReadTokens, episode.latestReceipt.cacheWriteTokens);
    const earlyFacts = this.facts(episode, this.clock.now());
    if (!injectedProof && (episode.capture.observation?.isByok !== false || !liveBound || !foreground.inputTokens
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
    const current = await this.deps.resolveCurrent(episode);
    if (!current || !this.canAttempt(episode) || !this.matchesCurrent(current.profile, foreground, candidate, model)
      || current.profile.proxyMode !== profile.proxyMode || current.profile.proxyId !== profile.proxyId) return stop();
    const preference = current.profile.openRouterModelPreferences?.[model];
    if (!preference?.warmingLimitUsd || !preference.warmingLimitMinutes || !isOpenRouterMoney(preference.warmingLimitUsd)
      || episode.attempts >= Math.min(candidate.limitAttempts, preference.warmingLimitAttempts ?? OPENROUTER_WARMING_DEFAULT_ATTEMPTS)) return stop();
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
    const maxUsd = compareOpenRouterMoney(preference.warmingLimitUsd, candidate.limitUsd) <= 0 ? preference.warmingLimitUsd : candidate.limitUsd;
    const maxMinutes = Number(preference.warmingLimitMinutes) <= Number(candidate.limitMinutes) ? preference.warmingLimitMinutes : candidate.limitMinutes;
    const decision = decideOpenRouterWarm({
      now,
      binding: {
        chatId: episode.chatId, branchId: episode.branchId, providerProfileId, keyRevision, model, prefixIdentity: candidate.prefixIdentity,
        connection: { endpoint: current.profile.endpoint, generationMode: current.profile.generationMode, providerPreset: current.profile.providerPreset,
          authKind: resolveProviderAuthorization(current.profile.authorization).authKind },
        billingAuthScheme: proof?.billingAuthScheme ?? null,
        preference: { ...preference, warmingLimitUsd: maxUsd, warmingLimitMinutes: maxMinutes },
      },
      prefix: { chatId: episode.chatId, estimate: facts.estimate, reportedRoute: facts.echo,
        usage: { inputTokens, cacheReadTokens, cacheWriteTokens, reusablePrefixTokensLowerBound: proof?.reusablePrefixTokensLowerBound ?? null } },
      route: { refresh, pricesFreshSince, priceBasis: proof?.priceBasis ?? null, maxPriceSupported: proof?.maxPriceSupported ?? false,
        cachePolicy: deriveOpenRouterCachePolicy({ model, transport: COAUTHOR_TRANSPORT.chatCompletions,
          endpoint: refresh.snapshot?.catalog.endpoints.find((endpoint) => endpoint.tag === candidate.routeTag) }) },
      warmBody: { transport: COAUTHOR_TRANSPORT.chatCompletions, cacheTtl: "5m", maxTokens: 1, outputTokensUpperBound: 1,
        inputTokensUpperBound: proof?.inputTokensUpperBound ?? null, requestTimeUpperBoundMs: REQUEST_MS,
        hasTools: false, hasMedia: false, hasReasoning: proof?.hasReasoning ?? null },
      allowance: { foregroundCompletedAt: episode.foregroundCompletedAt, settledWarmChargesUsd: episode.settled,
        outstandingReservationsUsd: sumOpenRouterMoney([...this.flights.values()].filter((flight) => flight.profileId === providerProfileId
          && flight.keyRevision === keyRevision).map((flight) => flight.reservation)), keySpendLimit: current.keySpendLimit },
    });
    if (!decision.admissible || decision.wire.service_tier !== candidate.serviceTier || !facts.echo || !proof || !this.canAttempt(episode)) return stop();
    const withoutTagIsUnambiguous = !refresh.snapshot?.catalog.endpoints.some((endpoint) => endpoint.tag !== candidate.routeTag
      && endpoint.providerName === facts.echo?.provider && (endpoint.serviceTier === undefined || (endpoint.serviceTier ?? "default") === facts.echo.serviceTier));
    await this.send(episode, fetcher, current.profile, now, decision, facts.echo, withoutTagIsUnambiguous, proof);
  }

  private matchesCurrent(profile: StoredProviderProfileWithAuthorization, row: OpenRouterRequest, candidate: OpenRouterPreparedWarmCandidate, model: string) {
    const preference = profile.openRouterModelPreferences?.[model];
    return profile.id === row.providerProfileId && "keyRevision" in profile && profile.keyRevision === row.keyRevision
      && profile.defaultModel === model && profile.apiKey && isOfficialOpenRouterApiBaseUrl(profile.endpoint)
      && resolveProviderAuthorization(profile.authorization).authKind === PROVIDER_AUTH_KIND.apiKey
      && preference?.routeTag === candidate.routeTag && preference.warmingEnabled && preference.cache?.enabled && preference.cache.ttl === "5m";
  }

  private async send(episode: Episode, fetcher: ProviderFetch, expected: StoredProviderProfileWithAuthorization, now: number,
    decision: Admission, echo: Echo, withoutTagIsUnambiguous: boolean, proof: WarmProof): Promise<void> {
    const { chatId, branchId, capture: { candidate }, foreground: { providerProfileId, keyRevision, cacheModel } } = episode;
    const fresh = async () => {
      const current = await this.deps.resolveCurrent(episode);
      const authorityMatches = !this.deps.authority || (!!episode.capture.authority && await this.deps.authority(chatId) === episode.capture.authority);
      return authorityMatches && !!current && !!cacheModel && this.canAttempt(episode) && this.matchesCurrent(current.profile, episode.foreground, candidate, cacheModel)
        && current.profile.proxyMode === expected.proxyMode && current.profile.proxyId === expected.proxyId
        && JSON.stringify(current.profile.openRouterModelPreferences?.[cacheModel]) === JSON.stringify(expected.openRouterModelPreferences?.[cacheModel]);
    };
    if (!(await fresh())) return this.invalidate(chatId);
    const deadline = now + REQUEST_MS;
    const joined = Promise.withResolvers<void>();
    this.flights.set(chatId, { profileId: providerProfileId, keyRevision, reservation: decision.reservationUsd, wait: joined.promise });
    const timeout = this.clock.schedule(deadline, () => {
      if (this.episodes.get(chatId) === episode) this.invalidate(chatId);
      joined.resolve();
    });
    try {
      const { requestId, settle } = this.deps.meter.begin({ chatId, branchId, providerProfileId, keyRevision, model: cacheModel ?? undefined,
        sentAt: now, purpose: "warm", freeAttempt: false });
      let receipt: OpenRouterObservation = { sentAt: now };
      let hit = false;
      const signal = episode.controller.signal;
      try {
        if (!(await fresh())) { receipt.cost = "0"; return; }
        episode.attempts++;
        const response = await fetcher(COMPLETIONS, { method: "POST", redirect: "error", headers: buildHeaders(expected.apiKey ?? "", true, COMPLETIONS),
          body: bodyFor(candidate, decision.wire), signal });
        if (response.ok && response.headers.get("content-type")?.includes("application/json")) {
          const observed = observeOpenRouterResponse(response, [], now, undefined, { settle: (value) => { receipt = value; } });
          hit = boundedCompletion(await observed.json()) && this.canAttempt(episode) && this.clock.now() < deadline
            && !!receipt.generationId && isOpenRouterMoney(receipt.cost) && receipt.cacheWriteTokens === 0
            && receipt.cacheReadTokens !== undefined && receipt.cacheReadTokens >= (proof.reusablePrefixTokensLowerBound ?? Infinity)
            && receipt.inputTokens !== undefined && receipt.cacheReadTokens <= receipt.inputTokens && receipt.inputTokens <= (proof.inputTokensUpperBound ?? -1)
            && (receipt.endpointTag !== undefined || withoutTagIsUnambiguous)
            && compatibleEcho({ provider: receipt.provider ?? null, serviceTier: receipt.serviceTier ?? null, endpointTag: receipt.endpointTag ?? null,
              pinMismatch: receipt.pinMismatch ?? null }, echo, candidate.routeTag);
        } else {
          if ([400, 401, 402, 403, 404, 422, 429, 503].includes(response.status)) receipt.cost = "0";
          await response.body?.cancel();
        }
      } finally {
        settle(hit ? { ...receipt, cachePolicy: "claude", cacheRequestTtl: "5m", cachePrefixIdentity: candidate.prefixIdentity, cacheRouteTag: candidate.routeTag, cacheEventAt: now } : receipt);
      }
      if (hit && this.canAttempt(episode)) {
        const rows = this.deps.meter.cacheReceipts(chatId);
        const recorded = rows.find((row) => row.requestId === requestId);
        const revised = this.estimate(rows, branchId, this.clock.now());
        if (recorded?.cost != null && revised?.state === "warm" && revised.provenance.requestId === episode.estimate.provenance.requestId
          && revised.warmUntil > episode.estimate.warmUntil && compareOpenRouterMoney(recorded.cost, decision.reservationUsd) <= 0) {
          episode.settled = sumOpenRouterMoney([episode.settled, recorded.cost]);
          episode.latestReceipt = recorded;
          episode.capture.observation = receipt;
          episode.estimate = revised;
          episode.attempted = false;
          if (episode.attempts >= Math.min(candidate.limitAttempts, expected.openRouterModelPreferences?.[cacheModel ?? ""]?.warmingLimitAttempts ?? OPENROUTER_WARMING_DEFAULT_ATTEMPTS)) this.invalidate(chatId);
          else this.schedule(episode);
          return;
        }
      }
    } finally {
      timeout();
      this.flights.delete(chatId);
      joined.resolve();
      if (episode.attempted && this.episodes.get(chatId) === episode) this.invalidate(chatId);
    }
  }
}

/** Production admission uses observed receipt facts; absent or contradictory proof never opens a paid transport. */
export function createOpenRouterCacheWarmService(meter: OpenRouterMetering, endpoints: OpenRouterEndpointsMirror,
  stores: Pick<StoreContainer, "chats" | "quota" | "characters" | "presets" | "personas" | "lorebooks">, resolveActive: () => Promise<StoredProviderProfileWithAuthorization | null>,
  options: { clock?: WarmClock; resolveFetch?: WarmDeps["resolveFetch"] } = {}) {
  return new OpenRouterCacheWarmService({
    meter, clock: options.clock, authority: (chatId) => snapshotOpenRouterWarmAuthority(stores, chatId),
    resolveFetch: options.resolveFetch ?? resolveProviderFetchForProfile,
    refresh: (model, transport, signal) => refreshOpenRouterEndpoints(endpoints, model, transport, signal),
    async resolveCurrent({ chatId, branchId }) {
      const [chat, profile] = await Promise.all([stores.chats.getById(chatId), resolveActive()]);
      if (!chat || chat.mode !== "rp" || chat.activeBranchId !== branchId || !profile) return null;
      const stored = await stores.quota.getSnapshot(profile.id);
      const snapshot = stored?.snapshot;
      const keySpendLimit = "keyRevision" in profile && stored?.transitionState?.keyRevision === profile.keyRevision
        && snapshot?.kind === "windowed" && snapshot.capabilityId === "openrouter" ? snapshot.openRouterKey?.spendLimit ?? null : null;
      return { profile, keySpendLimit };
    },
  });
}
