import { randomBytes } from "node:crypto";
import type {
  OpenRouterCacheLatestObservationInsert,
  OpenRouterCacheLatestObservationRow,
  OpenRouterCachePairObservationInsert,
  OpenRouterCachePairObservationRow,
  PrunePoolOptions,
} from "@vibe-tavern/db";
import type { OpenRouterCacheEligiblePair } from "./openrouter-cache-observation-collector.js";
import type { OpenRouterCacheObservation, OpenRouterCacheObservationReceipt } from "./openrouter-cache-observation.js";
import type { OpenRouterPairKind } from "./openrouter-pair-eligibility.js";
import { OPENROUTER_FINGERPRINT_FORMAT_VERSION } from "./openrouter-prefix-fingerprint.js";

// The observation learner of the implicit-cache report's step 3 (IMPLICIT_CACHE_HIT_WINDOW_
// REPORT.md, Fix step 3 — this unit is the recording half; the backfill is the next unit's).
// The supervisor's design, fixed across the report's steps 3–5: eligible pairs pool by a key
// built from the later request's model, the reported provider, the reported service tier, the
// pair's kind and its two bands; observations are ROWS (one per pair, counts derived from the
// rows) in an elapsed-time band; the store bounds each pool by a cap and an ageing horizon on
// every write; and the latest settled observation of each branch is persisted so a pair can
// span a restart. Recording is idempotent by pair id — a replayed pair, in one run, across a
// restart or after the backfill, leaves the counts as they were. Where the design left a
// figure open, the choice is named as the agent's reading, so the supervisor can overrule it.

/** The elapsed-time bands a pair's gap lands in — the fixed named edges of the report's step 3,
 * in minutes, open-ended above the last edge. The edges are the packet's example list taken as
 * given (0, 1, 3, 5, 10, 15, 30, 60, 180 and open-ended), named so the owner can overrule them:
 * they cover the scales an implicit cache actually lives (seconds to a few hours) without
 * fragmenting the counts. */
export const OPENROUTER_ELAPSED_BANDS = [
  { fromMinutes: 0, band: "under-1m" },
  { fromMinutes: 1, band: "1-3m" },
  { fromMinutes: 3, band: "3-5m" },
  { fromMinutes: 5, band: "5-10m" },
  { fromMinutes: 10, band: "10-15m" },
  { fromMinutes: 15, band: "15-30m" },
  { fromMinutes: 30, band: "30-60m" },
  { fromMinutes: 60, band: "1-3h" },
  { fromMinutes: 180, band: "over-3h" },
] as const;

/** The named maximum of observation rows per pool (the agent's figure — generous enough for
 *  stable per-band counts, bounded so a hot route cannot grow the table without end); beyond it
 *  the oldest rows go on the next write to that pool, except that every elapsed band keeps at
 *  least OPENROUTER_CACHE_POOL_MIN_ROWS_PER_BAND of its rows. */
export const OPENROUTER_CACHE_POOL_MAX_ROWS = 200;

/** The named per-band share pruning always keeps (the acceptance round's finding: with only
 *  the row cap, a stream of fast pairs erases the rare slow pairs a learned window needs, so
 *  the cap now protects a floor of every band on each write). The figure is the agent's
 *  reading, named so the supervisor can overrule it: it equals the estimator's
 *  OPENROUTER_WINDOW_MIN_BAND_SAMPLE, so a band the pool has begun to measure is never washed
 *  out by faster traffic before it can reach sample size; and nine bands at this floor (180
 *  rows) fit under the 200-row cap, so the cap stays exactly honorable even when every band
 *  sits at its floor. */
export const OPENROUTER_CACHE_POOL_MIN_ROWS_PER_BAND = 20;

/** The named ageing horizon in days (the agent's figure: weeks of history answer "how long do
 * hits tend to last" without keeping stale rows forever); older rows go when the pool is
 * written. */
export const OPENROUTER_CACHE_HORIZON_DAYS = 14;

/** The horizon in milliseconds — the same figure the write-side pruning and the step-4
 * estimator's read (openrouter-cache-window-estimator.ts) apply, so what the learner counts
 * as current is what the estimator counts as current. */
export const OPENROUTER_CACHE_HORIZON_MS = OPENROUTER_CACHE_HORIZON_DAYS * 86_400_000;

/** The band a gap lands in: the last band whose lower edge (in minutes) the gap reaches. */
export function openRouterElapsedTimeBand(gapMs: number): string {
  const minutes = gapMs / 60_000;
  let band: string = OPENROUTER_ELAPSED_BANDS[0]?.band ?? "";
  for (const edge of OPENROUTER_ELAPSED_BANDS) if (minutes >= edge.fromMinutes) band = edge.band;
  return band;
}

/** The pool key — built in one function, as the design fixes it: one model on one reported
 * route and tier, one pair kind, one context and prefix band. A coarser pool can come later;
 * the counts stay keyed by elapsed-time band inside the pool. */
export function openRouterPoolKey(parts: {
  model: string;
  provider: string;
  serviceTier: string;
  kind: OpenRouterPairKind;
  contextBand: string;
  prefixBand: string;
}): string {
  return [parts.model, parts.provider, parts.serviceTier, parts.kind, parts.contextBand, parts.prefixBand].join("|");
}

/** Whether a settle that did not close a pair may carry the stored row's pool key forward —
 *  the supervisor's reading, named as one (2026-12-20): the key is carried only while the
 *  settling observation does not prove another route than the row's pair ran on. The model
 *  and the route tag are always present and must equal the stored row's; a reported provider
 *  or tier breaks the carry only when the stored row has one and the two differ — a failed
 *  or usage-less request reports neither and keeps the pool, so the fix the column exists
 *  for (the quota read model reading the branch's last pair's pool) keeps working across
 *  unsettled gaps. A row that loses its key reads as collecting with a zero count — the
 *  state the read model already gives a branch with no pair yet. */
function provesSameStoredRoute(stored: OpenRouterCacheLatestObservationRow, next: OpenRouterCacheObservation): boolean {
  if (next.model !== stored.model) return false;
  if (next.routeTag !== stored.routeTag) return false;
  const reportedProvider = next.receipt?.provider;
  if (stored.provider !== null && reportedProvider !== undefined && reportedProvider !== stored.provider) return false;
  const reportedTier = next.receipt?.serviceTier;
  if (stored.serviceTier !== null && reportedTier !== undefined && reportedTier !== stored.serviceTier) return false;
  return true;
}

/** Per-band counts derived from the rows — the read the estimator of step 4 consumes. Hits,
 * eligible totals and token reuse are kept distinct by band, never collapsed into one number. */
export interface OpenRouterCacheBandCounts {
  band: string;
  hits: number;
  eligible: number;
  cachedTokens: number;
  inputTokens: number;
}

/** The store seam the learner writes through — the real store satisfies it structurally, and a
 * test passes a stub (the throwing-store isolation test does exactly that). */
export interface OpenRouterCacheLearnerStore {
  getFingerprintKey(): string | null;
  setFingerprintKey(secret: string): void;
  recordPairObservation(row: OpenRouterCachePairObservationInsert): void;
  prunePoolObservations(poolKey: string, options: PrunePoolOptions): void;
  upsertLatestObservation(row: OpenRouterCacheLatestObservationInsert): void;
  getLatestObservation(branchId: string): OpenRouterCacheLatestObservationRow | null;
  listLatestObservations(): OpenRouterCacheLatestObservationRow[];
  listPoolObservations(poolKey: string): OpenRouterCachePairObservationRow[];
}

export interface OpenRouterCacheLearnerOptions {
  /** The learner's clock, in ms — the horizon reads it. Injectable for tests. */
  now?: () => number;
}

export class OpenRouterCacheObservationLearner {
  private readonly now: () => number;

  constructor(private readonly store: OpenRouterCacheLearnerStore, options: OpenRouterCacheLearnerOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  /** The fingerprints' HMAC secret, loaded from the store and created on first use (report
   * step 3): a fingerprint persisted before a restart stays comparable with one computed after
   * it. The secret is persisted once — insert-or-ignore in the store means the first write
   * wins — and read back, so a concurrent first use can only ever converge on one key. */
  ensureFingerprintKey(): string {
    const stored = this.store.getFingerprintKey();
    if (stored) return stored;
    this.store.setFingerprintKey(randomBytes(32).toString("hex"));
    return this.store.getFingerprintKey() ?? randomBytes(32).toString("hex");
  }

  /** Record one eligible pair: the observation row (idempotent by pair id), the pool's bounds
   * (cap and horizon hold when the pool is written), and the branch's latest observation —
   * carrying this pair's pool key on the row (the branch's last pair whose later member
   * belonged to it). Runs outside the request's hot path — the collector's listener isolation
   * makes a failed write a logged skip, never a failed request. */
  recordPair(pair: OpenRouterCacheEligiblePair): void {
    const { next, verdict } = pair;
    const row: OpenRouterCachePairObservationInsert = {
      requestId: next.requestId,
      poolKey: openRouterPoolKey({
        model: next.model,
        // An eligible verdict proves the reported provider — rule 4 refuses a missing or
        // mismatched one as ambiguous-route — but not the tier: rule 4 refuses only a
        // MISMATCH there, so an absent tier on both sides stays eligible and pools under
        // the empty string. The fallbacks keep the function total.
        provider: next.receipt?.provider ?? "",
        serviceTier: next.receipt?.serviceTier ?? "",
        kind: verdict.kind,
        contextBand: verdict.contextBand,
        prefixBand: verdict.prefixBand,
      }),
      elapsedBand: openRouterElapsedTimeBand(verdict.gapMs),
      gapMs: verdict.gapMs,
      hit: (next.receipt?.cacheReadTokens ?? 0) > 0,
      cachedTokens: next.receipt?.cacheReadTokens ?? 0,
      inputTokens: next.receipt?.inputTokens ?? 0,
      // The later request's dispatch time — deterministic, so a replay reconstructs the same row.
      observedAt: next.sentAt,
    };
    this.store.recordPairObservation(row);
    this.store.prunePoolObservations(row.poolKey, {
      nowMs: this.now(),
      horizonMs: OPENROUTER_CACHE_HORIZON_MS,
      maxRows: OPENROUTER_CACHE_POOL_MAX_ROWS,
      minRowsPerBand: OPENROUTER_CACHE_POOL_MIN_ROWS_PER_BAND,
    });
    this.recordLatest(next, row.poolKey);
  }

  /** Persist the branch's latest settled observation at EVERY settle of one of its requests —
   * the settle seam the collector hands each settled observation through
   * (onObservationSettled; server-runtime registers it beside the pair listener). A miss, a
   * failed request, a usage-less request or a cold start persists exactly like an eligible
   * pair's later member: the row anchors the quota display to the branch's ACTUAL latest
   * request, and the first request after a restart pairs with that actual last observation —
   * in memory a failed request between two hits refuses the next pair, so after a restart it
   * must refuse it too, never pool across the gap. Recording a pair does more (the pair row);
   * this only keeps the latest-observation row fresh. */
  recordSettled(observation: OpenRouterCacheObservation): void {
    this.recordLatest(observation);
  }

  /** Per-band counts for one pool, in band order — hits, eligible totals and token reuse kept
   * apart by band, derived from the rows. */
  counts(poolKey: string): OpenRouterCacheBandCounts[] {
    const byBand = new Map<string, OpenRouterCacheBandCounts>();
    for (const row of this.store.listPoolObservations(poolKey)) {
      const bucket = byBand.get(row.elapsedBand) ?? { band: row.elapsedBand, hits: 0, eligible: 0, cachedTokens: 0, inputTokens: 0 };
      bucket.eligible += 1;
      if (row.hit) bucket.hits += 1;
      bucket.cachedTokens += row.cachedTokens;
      bucket.inputTokens += row.inputTokens;
      byBand.set(row.elapsedBand, bucket);
    }
    return OPENROUTER_ELAPSED_BANDS
      .map((edge) => byBand.get(edge.band))
      .filter((counts): counts is OpenRouterCacheBandCounts => counts !== undefined);
  }

  /** The persisted latest observations as collector records — what a new process loads at
   * startup so the first request after a restart pairs with the last observation before it.
   * A persisted observation of another fingerprint format version is ignored here rather
   * than compared (the gate is OPENROUTER_FINGERPRINT_FORMAT_VERSION): hash width and head
   * bound are part of the format, so a cross-version prefix comparison would read two
   * different shapes. Ignoring costs the branch one lost pairing — its next recorded
   * observation re-persists the latest row in the current format. */
  restoredObservations(): OpenRouterCacheObservation[] {
    const restored: OpenRouterCacheObservation[] = [];
    for (const row of this.store.listLatestObservations()) {
      const observation = this.toObservation(row);
      if (observation) restored.push(observation);
    }
    return restored;
  }

  /** The latest settled observation of the observation's branch, kept fresh: an observation
   * only replaces the stored one when it is not older (sentAt is the recency key — sequence
   * numbers reset across a restart, wall time does not), so a late-settling older request
   * never rolls the branch's latest back. `pairPoolKey` rides only from recordPair — the pool
   * key of the eligible pair this observation is the later member of; every other settle
   * carries the stored row's key forward only while the observation does not prove another
   * route (provesSameStoredRoute — the model and route tag must equal the stored row's, and a
   * reported provider or tier breaks the carry only when the stored row has one and the two
   * differ), so the row keeps naming the branch's last pair until the branch moves to another
   * route, and a row that loses its key reads as collecting with a zero count (null until a
   * first pair lands). The persisted row carries the fingerprint's own facts — its format
   * version, head hashes truncated to OPENROUTER_FINGERPRINT_HASH_BYTES (16, enough for
   * equality under a local key), counts and byte lengths, never text — so the row stays
   * kilobytes even at the 1024-message head. A settled request's chat and branch are null
   * only where the ledger's dispatch contract allows none; the guard only keeps the mapping
   * total. */
  private recordLatest(next: OpenRouterCacheObservation, pairPoolKey?: string): void {
    if (next.chatId === null || next.branchId === null) return;
    const stored = this.store.getLatestObservation(next.branchId);
    if (stored && next.sentAt < stored.sentAt) return;
    // Production dispatches always compute a fingerprint (the observation contract treats an
    // absent one as a store-level caller outside the request boundary); without one there is
    // no persisted observation to pair a restart against, so the write is skipped.
    const fingerprint = next.fingerprint;
    if (!fingerprint) return;
    const receipt = next.receipt;
    this.store.upsertLatestObservation({
      branchId: next.branchId,
      chatId: next.chatId,
      requestId: next.requestId,
      purpose: next.purpose,
      warmKind: next.warmKind ?? null,
      model: next.model,
      providerProfileId: next.providerProfileId,
      keyRevision: next.keyRevision,
      routeTag: next.routeTag,
      sentAt: next.sentAt,
      completedAt: next.completedAt ?? next.sentAt,
      ok: receipt?.ok ?? false,
      inputTokens: receipt?.inputTokens ?? null,
      cacheReadTokens: receipt?.cacheReadTokens ?? null,
      provider: receipt?.provider ?? null,
      serviceTier: receipt?.serviceTier ?? null,
      pinMismatch: receipt?.pinMismatch ?? null,
      // A pair's own key always names the pool. Every other settle carries the stored row's
      // key forward only while the observation does not prove another route (see
      // provesSameStoredRoute): the old carry rode across EVERY settle, so after a model
      // switch in a branch the first request on the new model refused the pair and still
      // rewrote the row — the old route's pool key stood beside the new model's name, and
      // the quota read model showed the old route's learned window as the new route's until
      // a pair landed on the new model, although the tooltip says "on this route".
      lastPairPoolKey: pairPoolKey ?? (stored && provesSameStoredRoute(stored, next) ? stored.lastPairPoolKey : null),
      fingerprintJson: fingerprint,
    });
  }

  private toObservation(row: OpenRouterCacheLatestObservationRow): OpenRouterCacheObservation | null {
    const fingerprint = row.fingerprintJson;
    // The format gate: a row of another version — a versionless row of the pre-versioning
    // commits included, whose version reads as undefined — is dropped, never compared (see
    // restoredObservations).
    if (fingerprint.version !== OPENROUTER_FINGERPRINT_FORMAT_VERSION) return null;
    const receipt: OpenRouterCacheObservationReceipt = { ok: row.ok };
    if (row.inputTokens !== null) receipt.inputTokens = row.inputTokens;
    if (row.cacheReadTokens !== null) receipt.cacheReadTokens = row.cacheReadTokens;
    if (row.provider !== null) receipt.provider = row.provider;
    if (row.serviceTier !== null) receipt.serviceTier = row.serviceTier;
    if (row.pinMismatch !== null) receipt.pinMismatch = row.pinMismatch;
    return {
      requestId: row.requestId,
      // The collector assigns its own sequence on restore.
      sequence: 0,
      chatId: row.chatId,
      branchId: row.branchId,
      purpose: row.purpose,
      warmKind: row.warmKind ?? undefined,
      model: row.model,
      providerProfileId: row.providerProfileId,
      keyRevision: row.keyRevision,
      routeTag: row.routeTag,
      sentAt: row.sentAt,
      completedAt: row.completedAt,
      fingerprint,
      receipt,
    };
  }
}
