import type { OpenRouterCacheObservation } from "./openrouter-cache-observation.js";
import { sharedOpenRouterPrefix } from "./openrouter-prefix-fingerprint.js";

// The pair-eligibility decision of the implicit-cache report's step 2 (IMPLICIT_CACHE_HIT_WINDOW_
// REPORT.md, Fix step 2): one pure decision says whether two consecutive observations of one chat
// and branch are a comparable pair — and of which kind — with a named reason for every refusal,
// so that only comparable requests teach anything. The design below is the supervisor's, fixed
// across the report's steps 2–5; where a rule left a choice (the check order, the refusals a
// missing fact takes, the kind of a tail-only-changed pair) the choice is named as the agent's
// reading, so the supervisor can overrule it. No I/O, no clock: every fact the verdict reads
// rides the two observations, and the gap is arithmetic on their own stamps.

/** What a comparable pair was, when it teaches: an identical re-send of the whole request, a
 * history that grew on an unchanged prefix, or a warm read of either lane as the later member.
 * The kind comes from the fingerprints and the recorded lane, never from a swipe or replay
 * label — the report's step 2: a swipe label alone proves nothing. */
export type OpenRouterPairKind = "exact-replay" | "growing-history" | "manual-warm" | "automatic-warm";

/** Why a pair refuses to teach. The union's order is the check order below. */
export type OpenRouterPairRefusalReason =
  | "cold-start" | "cross-branch" | "previous-unsettled" | "previous-missed" | "overlap"
  | "model" | "credential" | "route" | "tier" | "ambiguous-route"
  | "changed-early-injection" | "prefix-too-short" | "failed" | "no-usage";

export type OpenRouterPairVerdict =
  | { eligible: true; kind: OpenRouterPairKind; gapMs: number; contextBand: string; prefixBand: string }
  | { eligible: false; reason: OpenRouterPairRefusalReason };

/** The eligible half of the verdict, for views that only carry comparable pairs. */
export type OpenRouterEligiblePairVerdict = Extract<OpenRouterPairVerdict, { eligible: true }>;

/** The shared-prefix byte floor of step 2's rule 6. The supervisor's conservative reading of the
 * report — "around 4,000 bytes", with the report's own example caching 16,465 tokens — made
 * exact here as the agent's figure within that range, named so the owner can overrule it. Below
 * this many shared UTF-8 bytes a pair cannot be told apart from a coincidence of short prompts,
 * so it refuses as prefix-too-short instead of teaching. */
export const OPENROUTER_PAIR_MIN_PREFIX_BYTES = 4_000;

/** The context bands the verdict rides along (step 2's rule 10), keyed by the later request's
 * input tokens. The edges are the agent's — powers of two at the token scales a roleplay chat
 * actually sends, with the report's examples (16,860 and 18,734 tokens) landing in 16k-32k —
 * named so the owner can overrule them. Report step 3 pools by band. */
export const OPENROUTER_CONTEXT_BANDS = [
  { from: 0, band: "under-2k" },
  { from: 2_000, band: "2k-8k" },
  { from: 8_000, band: "8k-16k" },
  { from: 16_000, band: "16k-32k" },
  { from: 32_000, band: "over-32k" },
] as const;

/** The shared-prefix bands, keyed by the exact UTF-8 bytes the shared leading messages cover.
 * The first edge is the byte floor itself: an eligible pair always sits at or above it. */
export const OPENROUTER_PREFIX_BANDS = [
  { from: OPENROUTER_PAIR_MIN_PREFIX_BYTES, band: "4k-16k" },
  { from: 16_000, band: "16k-64k" },
  { from: 64_000, band: "64k-256k" },
  { from: 256_000, band: "over-256k" },
] as const;

/** The band a value lands in: the last band whose lower edge the value reaches. */
function bandOf(value: number, bands: readonly { readonly from: number; readonly band: string }[]): string {
  let name = bands[0]?.band ?? "";
  for (const band of bands) if (value >= band.from) name = band.band;
  return name;
}

/** Decide whether a settled observation and the settled observation before it — same chat, same
 * branch, nearest one before it — are a comparable pair. `previous` may be absent: with no
 * earlier observation the pair is a cold start (rule 1), which is how the first observation of
 * every chat and branch refuses. The check order follows the refusal union above: the packet's
 * rules 1–7 linearized with one forced hoist — `previous-unsettled` (rule 3's clause) must run
 * before `previous-missed` (rule 2), which reads the receipt an unsettled previous lacks. */
export function decideOpenRouterPair(
  previous: OpenRouterCacheObservation | undefined,
  next: OpenRouterCacheObservation,
): OpenRouterPairVerdict {
  // Rule 1 — one chat and one branch: the cache a branch reads is the one its own prompt wrote,
  // so a pair is two consecutive observations of the same chat and branch and nothing else.
  if (!previous) return { eligible: false, reason: "cold-start" };
  if (previous.chatId !== next.chatId || previous.branchId !== next.branchId) {
    return { eligible: false, reason: "cross-branch" };
  }
  // Rule 3's unsettled clause, hoisted above rule 2 by dependency (see the doc comment): the
  // checks below read the previous receipt and its completion stamp, which only a settled
  // observation carries. Production reaches this refusal only through direct calls — the
  // collector pairs against an observation that has already settled.
  if (!previous.receipt || previous.completedAt === undefined) {
    return { eligible: false, reason: "previous-unsettled" };
  }
  // Rule 2 — the previous request reported a hit. The supervisor's reading of the report, named
  // there for the owner: when the previous receipt reports no cached tokens the verdict is
  // previous-missed, because an unread write is a different question from how long an
  // established cache lives — the report's Diagnosis warns that a hit after a long gap does not
  // prove the immediately preceding call created or renewed that entry. A previous that failed
  // or settled without usage also reports no cached tokens, so it refuses here rather than as
  // failed/no-usage: those two refusals name the later member, whose reported outcome is what
  // the pair would count.
  if ((previous.receipt.cacheReadTokens ?? 0) <= 0) return { eligible: false, reason: "previous-missed" };
  // Rule 3 — no overlap: the next request must leave at or after the previous one's completion.
  // The collector's completedAt is its own clock at settle — the completion — not the ledger's
  // firstResponseAt (the first content time of a stream): a gap measured from the first token
  // would overstate the cache's life by the time the reply still had to generate (the report's
  // Diagnosis notes response duration matters when presenting time left).
  if (next.sentAt < previous.completedAt) return { eligible: false, reason: "overlap" };
  // Rule 7's gate on the later member, ahead of the identity checks so a failed or usage-less
  // receipt (which carries no provider or tier to compare) refuses as itself instead of as a
  // tier or route mismatch. A receipt without inputTokens and cacheReadTokens refuses as
  // no-usage read as "either absent": a present zero is a reported miss — exactly what an
  // eligible pair counts — while an absent one is no usage at all. An observation with no
  // receipt yet has neither field, so the same refusal covers it; production never sends one
  // here (the collector decides at settle), it only keeps the function total.
  if (!next.receipt) return { eligible: false, reason: "no-usage" };
  if (!next.receipt.ok) return { eligible: false, reason: "failed" };
  if (next.receipt.inputTokens === undefined || next.receipt.cacheReadTokens === undefined) {
    return { eligible: false, reason: "no-usage" };
  }
  // Rule 4 — one identity: a changed route or credential can change which cache an answer uses,
  // so the model, the profile and its key revision, the pinned route, the reported tier and the
  // reported provider must all match, and no pin mismatch may stand on either side. The first
  // three comparisons read only the dispatch facts; the last two read the receipts.
  if (previous.model !== next.model) return { eligible: false, reason: "model" };
  if (previous.providerProfileId !== next.providerProfileId || previous.keyRevision !== next.keyRevision) {
    return { eligible: false, reason: "credential" };
  }
  if (previous.routeTag !== next.routeTag) return { eligible: false, reason: "route" };
  if (previous.receipt.serviceTier !== next.receipt.serviceTier) return { eligible: false, reason: "tier" };
  // The reported route: a missing provider (the response named no provider on either request),
  // a mismatched one, or a pin that did not hold — any of these leaves which cache the answer
  // actually read ambiguous, which is the packet's ambiguous-route for "a missing or mismatched
  // reported route". An unpinned pair passes here when the responses agree — the route is then
  // verified by the reports themselves.
  if (previous.receipt.provider === undefined || next.receipt.provider === undefined
    || previous.receipt.provider !== next.receipt.provider
    || previous.receipt.pinMismatch === true || next.receipt.pinMismatch === true) {
    return { eligible: false, reason: "ambiguous-route" };
  }
  // Rules 5 and 6 read the fingerprints; an observation without one cannot prove its early
  // inputs or its prefix unchanged, so it refuses as a changed early injection (the packet
  // leaves the refusal for an absent fingerprint unnamed — named here as the agent's call; the
  // observation contract's own comment already treats an absent fingerprint as incomparable).
  if (!previous.fingerprint || !next.fingerprint) return { eligible: false, reason: "changed-early-injection" };
  const shared = sharedOpenRouterPrefix(previous.fingerprint, next.fingerprint);
  // Rule 5 — the prefix-shaping settings are equal: a changed system prompt, tool set or
  // thinking input moves the start of the prompt, whatever the messages do.
  if (!shared.sameSettings) return { eligible: false, reason: "changed-early-injection" };
  // Rule 6 — the unchanged prefix is long enough, with the tail free to change: the shared
  // leading messages must cover the shorter request except at most its last message. A pair
  // whose shorter request exceeds the fingerprint head — the limit is
  // OPENROUTER_FINGERPRINT_HEAD_MESSAGES, 1024 messages (raised from 64 by the acceptance
  // round: the head must cover real chats) — refuses here too, through this same reason: the
  // fingerprint cannot verify the middle of such a prompt, which is the supervisor's
  // conservative design, not a defect to work around. With the head at 1024, a request of up
  // to 1025 messages still pairs (the tail allowance covers its last message); anything longer
  // refuses however identical its body.
  const shorterMessages = Math.min(previous.fingerprint.messages, next.fingerprint.messages);
  if (shared.messages < shorterMessages - 1) return { eligible: false, reason: "changed-early-injection" };
  if (shared.bytes < OPENROUTER_PAIR_MIN_PREFIX_BYTES) return { eligible: false, reason: "prefix-too-short" };
  // Rule 8 — the kind comes from the fingerprints, never from a label. A warm request as the
  // later member takes its recorded lane's kind, ahead of the fingerprint shapes: step 3 pools
  // warm reads apart from chat traffic even when a warm read re-sent the identical body. Then
  // an exact replay is the same message count with the hashed prefix shared in full — at or
  // under the head that is the identical fingerprint; ABOVE the head (exactly head + 1) the
  // shared-in-full hashed head still reads as the identical body a warm replay sends, because
  // beyond the head the last message is not hashed — the supervisor's reading, named as one
  // (2026-12-20). Every other eligible shape is a growing history — the shorter request
  // shared in full by the longer, or all of it but the last message rule 6 lets move (the
  // report's second example, a swipe whose final dynamic lore block sits in the last
  // message). The packet names only the first two shapes; the tail-changed shape is eligible
  // by rule 6 and has no other kind to take, so it lands here — named as the agent's reading
  // for the supervisor to overrule.
  if (next.purpose === "warm") {
    return {
      eligible: true,
      kind: next.warmKind === "manual" ? "manual-warm" : "automatic-warm",
      gapMs: next.sentAt - previous.completedAt,
      contextBand: bandOf(next.receipt.inputTokens, OPENROUTER_CONTEXT_BANDS),
      prefixBand: bandOf(shared.bytes, OPENROUTER_PREFIX_BANDS),
    };
  }
  const exactReplay = previous.fingerprint.messages === next.fingerprint.messages
    && shared.messages === previous.fingerprint.head.length;
  return {
    eligible: true,
    kind: exactReplay ? "exact-replay" : "growing-history",
    // Rule 9 — the gap runs from the previous completion to the next dispatch. Rule 3 already
    // refused a negative gap, so this is never below zero. An intervening warm request is
    // simply the previous member of its pair: the warm read's own completion starts the next
    // gap, so a long idle gap is never credited past the last read that kept the cache alive.
    gapMs: next.sentAt - previous.completedAt,
    // Rule 10 — two bands ride along, from fixed named lists: the context band from the later
    // request's input tokens, the prefix band from the exact shared bytes.
    contextBand: bandOf(next.receipt.inputTokens, OPENROUTER_CONTEXT_BANDS),
    prefixBand: bandOf(shared.bytes, OPENROUTER_PREFIX_BANDS),
  };
}
