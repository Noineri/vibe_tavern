import type { OpenRouterPrefixFingerprint } from "./openrouter-prefix-fingerprint.js";

// The observation record of the implicit-cache report's step 1 (the agent's reading, named so the
// owner can overrule it): one record per dispatched OpenRouter request, pairing the bounded local
// dispatch facts with the request's own receipt. Steps 2–5 of the report read these shapes — a
// change here is a change of the contract between the units.

/** The receipt half, set when the request settles. `ok` says the provider answered the request
 * with a successful HTTP response — the settle sink carries it, because a payload alone cannot
 * tell a refusal's synthetic receipt (cost "0") from a free-model answer that genuinely cost
 * nothing. Absent usage stays absent: report step 2 excludes receipts without usage. */
export interface OpenRouterCacheObservationReceipt {
  ok: boolean;
  inputTokens?: number;
  cacheReadTokens?: number;
  provider?: string;
  serviceTier?: string;
  pinMismatch?: boolean;
}

export interface OpenRouterCacheObservation {
  requestId: string;
  /** The collector's own number, in dispatch order — the order `OpenRouterMetering.begin` runs
   * in. The ledger's `sentAt` is millisecond text, so the order of two rows in one millisecond is
   * not recoverable from the ledger; the sequence is. */
  sequence: number;
  /** Nullable because the ledger dispatch contract is: a chat row's branch id is whatever the
   * scope resolved (possibly none). The report's shape said plain strings; the code's dispatch
   * contract forced the null (named in the step-1 unit report). */
  chatId: string | null;
  branchId: string | null;
  purpose: "chat" | "warm";
  /** Set for a warm row: whose request it was — the manual lane's click or an automatic lane's
   * scheduled read (sliding or replay). */
  warmKind?: "manual" | "automatic";
  /** The model the request named in its body; "" where the dispatch genuinely had none (a sliding
   * warm whose foreground row carries no cache model). */
  model: string;
  providerProfileId: string;
  keyRevision: string;
  /** The route the request pinned; null on an unpinned (auto-routing) request. */
  routeTag: string | null;
  sentAt: number;
  /** Set when the receipt settled: the collector's clock at that moment. */
  completedAt?: number;
  /** Absent when the dispatch carried no fingerprint — only store-level callers outside the
   * request boundary can produce that (named in the step-1 unit report); production paths always
   * compute one. Report step 2 treats an absent fingerprint as incomparable. */
  fingerprint?: OpenRouterPrefixFingerprint;
  /** Set when the receipt settled. */
  receipt?: OpenRouterCacheObservationReceipt;
}
