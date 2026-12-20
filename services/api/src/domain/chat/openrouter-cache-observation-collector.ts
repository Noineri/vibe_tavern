import { randomBytes } from "node:crypto";
import type { OpenRouterCacheObservation, OpenRouterCacheObservationReceipt } from "./openrouter-cache-observation.js";

// The bounded in-memory observation collector of the implicit-cache report's step 1 (the agent's
// reading, named so the owner can overrule it): it numbers the observations in dispatch order —
// the order OpenRouterMetering.begin runs in — and pairs each with its own receipt exactly once,
// however late or out of order the receipts settle. No I/O, no awaits: OpenRouterMetering feeds
// it from `begin` and `settle` on the hot path, isolated so a collector failure never breaks a
// request or the ledger write. Bounded: a per-chat window of the latest observations plus a
// global cap — the rest is forgotten, and a receipt for a forgotten request is dropped with it.
// Report step 3 persists the fingerprint key (and reads these observations back); this unit only
// captures.

/** How many observations one chat keeps — the latest few of the report's step-1 design (the
 * agent's figure, named so the owner can overrule it). */
export const OPENROUTER_CACHE_OBSERVATIONS_PER_CHAT = 8;

/** How many observations the collector keeps in total across every chat. */
export const OPENROUTER_CACHE_OBSERVATIONS_MAX = 256;

/** The `begin` input: an observation without its collector-assigned sequence and without the
 * settlement half. */
export type OpenRouterCacheObservationBegin = Omit<OpenRouterCacheObservation, "sequence" | "completedAt" | "receipt">;

export class OpenRouterCacheObservationCollector {
  /** The HMAC key the prefix fingerprints are computed with. Generated once per process here —
   * the collector is constructed once per process in server-runtime — until report step 3
   * persists it so fingerprints stay comparable across restarts. */
  readonly fingerprintKey: string;

  /** By request id; Map insertion order is sequence order because begin inserts in order. */
  private readonly byRequest = new Map<string, OpenRouterCacheObservation>();
  /** Per chat: the retained request ids in sequence order. */
  private readonly byChat = new Map<string, string[]>();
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

  /** Settle a dispatched request with its own receipt. Idempotent: a second call for one request
   * id changes nothing; a request id that was never begun (or was forgotten) pairs with nothing.
   * Called from OpenRouterMetering.settle. */
  complete(requestId: string, receipt: OpenRouterCacheObservationReceipt): void {
    const record = this.byRequest.get(requestId);
    if (!record || record.receipt) return;
    record.receipt = receipt;
    record.completedAt = Date.now();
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
    if (record.chatId === null) return;
    const ids = this.byChat.get(record.chatId);
    if (!ids) return;
    const index = ids.indexOf(requestId);
    if (index >= 0) ids.splice(index, 1);
    if (ids.length === 0) this.byChat.delete(record.chatId);
  }
}
