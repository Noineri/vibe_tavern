import { randomBytes } from "node:crypto";
import { log } from "@vibe-tavern/domain";
import type { OpenRouterCacheObservation, OpenRouterCacheObservationReceipt } from "./openrouter-cache-observation.js";
import { decideOpenRouterPair, type OpenRouterEligiblePairVerdict, type OpenRouterPairVerdict } from "./openrouter-pair-eligibility.js";

// The bounded in-memory observation collector of the implicit-cache report's step 1 (the agent's
// reading, named so the owner can overrule it): it numbers the observations in dispatch order —
// the order OpenRouterMetering.begin runs in — and pairs each with its own receipt exactly once,
// however late or out of order the receipts settle. No I/O, no awaits: OpenRouterMetering feeds
// it from `begin` and `settle` on the hot path, isolated so a collector failure never breaks a
// request or the ledger write. Bounded: a per-chat window of the latest observations plus a
// global cap — the rest is forgotten, and a receipt for a forgotten request is dropped with it.
// Report step 3 persists the fingerprint key (and reads these observations back): since step 3
// the collector also restores persisted latest observations (`restore`) so a pair can span a
// restart, and hands each eligible pair to registered listeners (`onEligiblePair`) — the seam
// the step-3 learner records through, isolated exactly like the settlement observers so a
// failed write never fails a request. The latest-observation unit adds the second seam,
// `onObservationSettled`: every settled observation is handed to its listeners, under the same
// isolation, so the branch's latest-observation row persists at EVERY settle — not only at
// eligible pairs. This unit captures (step 1) and, since step 2, decides
// each settled observation's pair verdict against the settled observation before it in the same
// chat and branch, as a settle-time fact.

/** How many observations one chat keeps — the latest few of the report's step-1 design (the
 * agent's figure, named so the owner can overrule it). */
export const OPENROUTER_CACHE_OBSERVATIONS_PER_CHAT = 8;

/** How many observations the collector keeps in total across every chat. */
export const OPENROUTER_CACHE_OBSERVATIONS_MAX = 256;

/** The `begin` input: an observation without its collector-assigned sequence and without the
 * settlement half. */
export type OpenRouterCacheObservationBegin = Omit<OpenRouterCacheObservation, "sequence" | "completedAt" | "receipt">;

/** One eligible comparable pair with both of its observations — the shape the collector hands
 * to registered listeners (the step-3 learner records through this) and `eligiblePairs` returns. */
export interface OpenRouterCacheEligiblePair {
  previous: OpenRouterCacheObservation;
  next: OpenRouterCacheObservation;
  verdict: OpenRouterEligiblePairVerdict;
}

export class OpenRouterCacheObservationCollector {
  /** The HMAC key the prefix fingerprints are computed with. Generated once per process here —
   * the collector is constructed once per process in server-runtime — until report step 3
   * persists it so fingerprints stay comparable across restarts. */
  readonly fingerprintKey: string;

  /** By request id; Map insertion order is sequence order because begin inserts in order. */
  private readonly byRequest = new Map<string, OpenRouterCacheObservation>();
  /** Per chat: the retained request ids in sequence order. */
  private readonly byChat = new Map<string, string[]>();
  /** Per settled request: the step-2 pair verdict, decided once when the receipt settled, plus
   * the id of the observation it was decided against. Never recomputed: a later settle of an
   * older request does not rewrite it (report step 3 reads these frozen verdicts). */
  private readonly pairVerdicts = new Map<string, { previousRequestId: string | undefined; verdict: OpenRouterPairVerdict }>();
  /** The listeners each eligible pair is handed to — the step-3 learner registers one; every
   * listener is isolated so a failed write never fails a request (report step 3). */
  private readonly pairListeners = new Set<(pair: OpenRouterCacheEligiblePair) => void>();
  /** The listeners every settled observation is handed to — the step-3 learner registers one so
   * the branch's latest-observation row persists at EVERY settle, not only at eligible pairs
   * (the row anchors the quota display and pairs a post-restart request with the branch's actual
   * last request). Isolated exactly like the pair listeners. */
  private readonly settleListeners = new Set<(observation: OpenRouterCacheObservation) => void>();
  private next = 0;

  constructor(fingerprintKey: string = randomBytes(32).toString("hex")) {
    this.fingerprintKey = fingerprintKey;
  }

  /** Record a dispatched request. Called from OpenRouterMetering.begin after the row's id
   * exists; numbers the observation and keeps it. */
  begin(observation: OpenRouterCacheObservationBegin): void {
    const record: OpenRouterCacheObservation = { ...observation, sequence: this.next++ };
    this.byRequest.set(record.requestId, record);
    if (record.chatId !== null) {
      const ids = this.byChat.get(record.chatId);
      if (ids) ids.push(record.requestId);
      else this.byChat.set(record.chatId, [record.requestId]);
    }
    this.enforceRetention(record);
  }

  /** Settle a dispatched request with its own receipt. Idempotent: a second call for one request
   * id changes nothing; a request id that was never begun (or was forgotten) pairs with nothing.
   * Called from OpenRouterMetering.settle. */
  complete(requestId: string, receipt: OpenRouterCacheObservationReceipt): void {
    const record = this.byRequest.get(requestId);
    if (!record || record.receipt) return;
    record.receipt = receipt;
    record.completedAt = Date.now();
    this.recordPairVerdict(record);
    // The settle persist runs before the pair recording, so for an eligible pair's later member
    // the pair's own write — the one that also names the pool — is the row's final state.
    this.notifySettled(record);
    this.notifyEligiblePair(record);
  }

  /** Register a listener every newly decided eligible pair is handed to — the step-3 learner
   * records the pair through it. Returns the unsubscribe. Listeners are isolated like the
   * settlement observers: a throwing listener is logged and skipped, never fails the request. */
  onEligiblePair(listener: (pair: OpenRouterCacheEligiblePair) => void): () => void {
    this.pairListeners.add(listener);
    return () => { this.pairListeners.delete(listener); };
  }

  /** Register a listener every settled observation is handed to — the step-3 learner persists
   * the branch's latest observation through it, at EVERY settle of a request of a branch (a
   * miss, a failed request, a cold start included — the row must carry the branch's actual
   * last request, not only its last eligible pair's). Returns the unsubscribe. Listeners are
   * isolated exactly like the pair listeners: a throwing listener is logged and skipped, never
   * fails the request. A restored observation never fires this — it was persisted before the
   * restart, and its row is already in the store. */
  onObservationSettled(listener: (observation: OpenRouterCacheObservation) => void): () => void {
    this.settleListeners.add(listener);
    return () => { this.settleListeners.delete(listener); };
  }

  /** Load a persisted observation so a pair can span a restart (report step 3): the persisted
   * latest observations are restored at startup, before any dispatch, and the first request
   * after the restart pairs with the last observation before it. Idempotent: a request id
   * already retained is left exactly as it is. A restored observation carries its own receipt
   * and fingerprint and is paired against, but its own pair is never re-counted — it was
   * persisted before the restart, and the counts are derived from the rows, so no pair verdict
   * is (re)computed and no listener fires for it (neither seam — the settle persist would
   * only rewrite the very row that came from). The fingerprint format is the learner's
   * gate, not this one: restoredObservations drops a persisted observation whose fingerprint
   * carries another format version, so everything handed here is comparable under the
   * process's key and format. */
  restore(record: OpenRouterCacheObservation): void {
    if (this.byRequest.has(record.requestId)) return;
    const restored: OpenRouterCacheObservation = { ...record, sequence: this.next++ };
    this.byRequest.set(restored.requestId, restored);
    if (restored.chatId !== null) {
      const ids = this.byChat.get(restored.chatId);
      if (ids) ids.push(restored.requestId);
      else this.byChat.set(restored.chatId, [restored.requestId]);
    }
    this.enforceRetention(restored);
  }

  /** One chat and branch's retained observations, settled or not, in sequence order — the read
   * report step 2 starts from. */
  observations(chatId: string, branchId: string | null): OpenRouterCacheObservation[] {
    return this.retained(chatId, branchId).slice();
  }

  /** The same chat and branch's observations still waiting for their receipt. */
  pending(chatId: string, branchId: string | null): OpenRouterCacheObservation[] {
    return this.retained(chatId, branchId).filter((record) => !record.receipt);
  }

  /** The chat and branch's settled observations with their pair verdicts, in sequence order —
   * the exposure report step 3 reads. Every settled observation has a verdict (a cold start for
   * the first one); an observation still waiting for its receipt has none yet. */
  verdicts(chatId: string, branchId: string | null): Array<{ requestId: string; sequence: number; verdict: OpenRouterPairVerdict }> {
    const found: Array<{ requestId: string; sequence: number; verdict: OpenRouterPairVerdict }> = [];
    for (const record of this.retained(chatId, branchId)) {
      const stored = this.pairVerdicts.get(record.requestId);
      if (stored) found.push({ requestId: record.requestId, sequence: record.sequence, verdict: stored.verdict });
    }
    return found;
  }

  /** The chat and branch's eligible comparable pairs in sequence order, each with both of its
   * observations and its verdict — the counting view of step 2's rule 11: an ineligible pair
   * yields no entry here, whatever its later member reported, so a reported zero can only ever
   * be counted from a pair that passed every rule. */
  eligiblePairs(chatId: string, branchId: string | null): OpenRouterCacheEligiblePair[] {
    const pairs: OpenRouterCacheEligiblePair[] = [];
    for (const entry of this.verdicts(chatId, branchId)) {
      const stored = this.pairVerdicts.get(entry.requestId);
      if (!stored || !stored.verdict.eligible) continue;
      const previous = stored.previousRequestId === undefined ? undefined : this.byRequest.get(stored.previousRequestId);
      const next = this.byRequest.get(entry.requestId);
      // The retention window can forget the previous half of a recorded pair; the pair is then
      // no longer readable and drops out of the counting view with it.
      if (!previous || !next) continue;
      pairs.push({ previous, next, verdict: stored.verdict });
    }
    return pairs;
  }

  /** The retention bounds, shared by begin and restore (the per-chat window and the global cap —
   * the rest is forgotten, and a receipt for a forgotten request is dropped with it). */
  private enforceRetention(record: OpenRouterCacheObservation): void {
    while (record.chatId !== null && (this.byChat.get(record.chatId)?.length ?? 0) > OPENROUTER_CACHE_OBSERVATIONS_PER_CHAT) {
      const ids = this.byChat.get(record.chatId);
      const oldest = ids?.shift();
      if (oldest === undefined) break;
      this.forget(oldest);
    }
    while (this.byRequest.size > OPENROUTER_CACHE_OBSERVATIONS_MAX) {
      const oldest = this.byRequest.keys().next();
      if (oldest.done) break;
      this.forget(oldest.value);
    }
  }

  /** Hand every settled observation to the registered listeners — isolated so a failed write
   * (the step-3 learner's store) is logged and skipped, never fails the request or the ledger
   * write. Runs for every settle, whatever the pair verdict said. */
  private notifySettled(record: OpenRouterCacheObservation): void {
    if (this.settleListeners.size === 0) return;
    for (const listener of this.settleListeners) {
      try {
        listener(record);
      } catch (error) {
        log.tag("openrouter-cache-observations").error("Cache observation learner failed: %s", error instanceof Error ? error.message : String(error));
      }
    }
  }

  /** Hand the newly decided pair, if it is eligible, to every registered listener — isolated so
   * a failed write (the step-3 learner's store) is logged and skipped, never fails the request
   * or the ledger write. */
  private notifyEligiblePair(record: OpenRouterCacheObservation): void {
    if (this.pairListeners.size === 0) return;
    const stored = this.pairVerdicts.get(record.requestId);
    if (!stored || !stored.verdict.eligible) return;
    const previous = stored.previousRequestId === undefined ? undefined : this.byRequest.get(stored.previousRequestId);
    if (!previous) return;
    const pair: OpenRouterCacheEligiblePair = { previous, next: record, verdict: stored.verdict };
    for (const listener of this.pairListeners) {
      try {
        listener(pair);
      } catch (error) {
        log.tag("openrouter-cache-observations").error("Cache observation learner failed: %s", error instanceof Error ? error.message : String(error));
      }
    }
  }

  /** The step-2 decision, run once per settled observation against the settled observation
   * before it in the same chat and branch — the nearest earlier retained observation that
   * already has its receipt (an intervening warm request is simply that previous member). The
   * verdict is stored as a settle-time fact and never recomputed, so a receipt settling late
   * and out of order never rewrites the history already decided. */
  private recordPairVerdict(record: OpenRouterCacheObservation): void {
    let previous: OpenRouterCacheObservation | undefined;
    const ids = record.chatId === null ? undefined : this.byChat.get(record.chatId);
    if (ids) {
      const position = ids.indexOf(record.requestId);
      for (let index = position - 1; index >= 0; index--) {
        const id = ids[index];
        if (id === undefined) continue;
        const candidate = this.byRequest.get(id);
        if (candidate && candidate.branchId === record.branchId && candidate.receipt) {
          previous = candidate;
          break;
        }
      }
    }
    this.pairVerdicts.set(record.requestId, { previousRequestId: previous?.requestId, verdict: decideOpenRouterPair(previous, record) });
  }

  private retained(chatId: string, branchId: string | null): OpenRouterCacheObservation[] {
    const ids = this.byChat.get(chatId) ?? [];
    const found: OpenRouterCacheObservation[] = [];
    for (const id of ids) {
      const record = this.byRequest.get(id);
      if (record && record.branchId === branchId) found.push(record);
    }
    return found;
  }

  private forget(requestId: string): void {
    const record = this.byRequest.get(requestId);
    if (!record) return;
    this.byRequest.delete(requestId);
    this.pairVerdicts.delete(requestId);
    if (record.chatId === null) return;
    const ids = this.byChat.get(record.chatId);
    if (!ids) return;
    const index = ids.indexOf(requestId);
    if (index >= 0) ids.splice(index, 1);
    if (ids.length === 0) this.byChat.delete(record.chatId);
  }
}
