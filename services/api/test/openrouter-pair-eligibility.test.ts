import { expect, test } from "bun:test";
import { OpenRouterCacheObservationCollector } from "../src/domain/chat/openrouter-cache-observation-collector.js";
import type { OpenRouterCacheObservation, OpenRouterCacheObservationReceipt } from "../src/domain/chat/openrouter-cache-observation.js";
import { decideOpenRouterPair, OPENROUTER_PAIR_MIN_PREFIX_BYTES, type OpenRouterPairVerdict } from "../src/domain/chat/openrouter-pair-eligibility.js";
import { OPENROUTER_FINGERPRINT_HEAD_MESSAGES } from "../src/domain/chat/openrouter-prefix-fingerprint.js";
import { fingerprintOpenRouterRequest, type OpenRouterPrefixFingerprint } from "../src/domain/chat/openrouter-prefix-fingerprint.js";

// The pair-eligibility decision (implicit-cache report step 2). Pure-function tests: one per
// refusal (each with the smallest observation pair that produces it, built so removing that
// one rule would make the pair eligible and fail the test), one per kind, the tail allowance
// and the byte floor on both sides of their lines, the gap arithmetic with a late and an early
// dispatch, the bands at their edges, and the report Diagnosis's three owner examples rebuilt
// as synthetic observations after a previous request that hit. Collector tests: the verdict is
// decided once per settled observation against the settled observation before it in the same
// chat and branch, an intervening warm request is that previous member, and an ineligible pair
// yields no observation whatever its later member reported. No I/O, no clock, no doubles: the
// decision is pure and the collector is bounded memory, so every test is T0.

const KEY = "pair-eligibility-key";
const MODEL = "google/gemini-4-neon";
const PROVIDER = "Google AI Studio";
const TIER = "flex";
const ROUTE = "google";

/** A message whose canonical serialization is exactly `bytes` UTF-8 bytes (ASCII, so string
 * length is byte length) — the byte-controlled part of the prefix-band and floor tests. */
const emptyMessageBytes = JSON.stringify({ role: "user", content: "" }).length;
function messageOfBytes(bytes: number): { role: "user"; content: string } {
  return { role: "user", content: "x".repeat(bytes - emptyMessageBytes) };
}

function fingerprintOf(messages: unknown[], settings: Record<string, unknown> = {}): OpenRouterPrefixFingerprint {
  return fingerprintOpenRouterRequest(KEY, { messages, ...settings });
}

const hitReceipt: OpenRouterCacheObservationReceipt = {
  ok: true, inputTokens: 18_000, cacheReadTokens: 16_000, provider: PROVIDER, serviceTier: TIER, pinMismatch: false,
};

let nextRequestId = 0;
/** A settled chat observation that hit, with a long-enough unchanged prefix against another
 * default observation; every field overridable for the smallest pair of each rule. */
function observation(patch: Partial<OpenRouterCacheObservation> = {}): OpenRouterCacheObservation {
  return {
    requestId: `req-${nextRequestId++}`,
    sequence: 0,
    chatId: "chat",
    branchId: "branch",
    purpose: "chat",
    model: MODEL,
    providerProfileId: "profile",
    keyRevision: "key-1",
    routeTag: ROUTE,
    sentAt: 1_100_000,
    completedAt: 1_101_000,
    fingerprint: fingerprintOf([messageOfBytes(2_500), messageOfBytes(2_600)]),
    receipt: { ...hitReceipt },
    ...patch,
  };
}

function pair(patchPrevious: Partial<OpenRouterCacheObservation> = {}, patchNext: Partial<OpenRouterCacheObservation> = {}) {
  const previous = observation({ sentAt: 1_000_000, completedAt: 1_001_000, ...patchPrevious });
  const next = observation({ ...patchNext });
  return { previous, next, verdict: decideOpenRouterPair(previous, next) };
}

/** An eligible pair whose exact shared-prefix bytes and later input tokens are controlled —
 * the harness for the byte floor and the band edges. The two requests share their first
 * message exactly (the shared bytes), then diverge in the last message, which rule 6 allows. */
function verdictWithEdges(sharedBytes: number, inputTokens: number): OpenRouterPairVerdict {
  const shared = messageOfBytes(sharedBytes);
  const { verdict } = pair(
    { fingerprint: fingerprintOf([shared, messageOfBytes(2_600)]) },
    { fingerprint: fingerprintOf([shared, messageOfBytes(2_700)]), receipt: { ...hitReceipt, inputTokens } },
  );
  return verdict;
}

// Rule 1 — no previous observation is a cold start.
test("a pair with no previous observation is a cold start", () => {
  expect(decideOpenRouterPair(undefined, observation())).toEqual({ eligible: false, reason: "cold-start" });
});

// Rule 1 — one chat and one branch.
test("a pair across branches or across chats is cross-branch", () => {
  expect(pair({}, { branchId: "other-branch" }).verdict).toEqual({ eligible: false, reason: "cross-branch" });
  expect(pair({}, { chatId: "other-chat" }).verdict).toEqual({ eligible: false, reason: "cross-branch" });
});

// Rule 3's unsettled clause — nothing before the previous receipt to read.
test("an unsettled previous observation cannot pair", () => {
  expect(pair({ receipt: undefined, completedAt: undefined }).verdict).toEqual({ eligible: false, reason: "previous-unsettled" });
});

// Rule 2 — the previous request reported a hit (the supervisor's reading, named in the module).
test("a previous request that reported no cached tokens is previous-missed", () => {
  const reportedZero = { ...hitReceipt, inputTokens: 16_860, cacheReadTokens: 0 };
  expect(pair({ receipt: reportedZero }).verdict).toEqual({ eligible: false, reason: "previous-missed" });
  // A previous that failed also reports no cached tokens: it refuses here, not as failed —
  // the failed/no-usage refusals name the later member, whose outcome the pair would count.
  expect(pair({ receipt: { ok: false } }).verdict).toEqual({ eligible: false, reason: "previous-missed" });
});

// Rule 3 — the next request leaves at or after the previous one's completion.
test("a pair overlapping in time is refused, a dispatch at the completion is not", () => {
  expect(pair({}, { sentAt: 1_000_999 }).verdict).toEqual({ eligible: false, reason: "overlap" });
  const { verdict } = pair({}, { sentAt: 1_001_000 });
  expect(verdict.eligible).toBe(true);
});

// Rule 4 — the model is part of the pair's identity.
test("a changed model is refused", () => {
  expect(pair({}, { model: "other/model" }).verdict).toEqual({ eligible: false, reason: "model" });
});

// Rule 4 — the profile credential and its key revision are part of the identity.
test("a changed profile or key revision is refused", () => {
  expect(pair({}, { providerProfileId: "profile-2" }).verdict).toEqual({ eligible: false, reason: "credential" });
  expect(pair({}, { keyRevision: "key-2" }).verdict).toEqual({ eligible: false, reason: "credential" });
});

// Rule 4 — the pinned route is part of the identity.
test("a changed or unpinned route is refused", () => {
  expect(pair({}, { routeTag: "google-2" }).verdict).toEqual({ eligible: false, reason: "route" });
  expect(pair({}, { routeTag: null }).verdict).toEqual({ eligible: false, reason: "route" });
});

// Rule 4 — the reported service tier is part of the identity.
test("a changed reported service tier is refused", () => {
  expect(pair({}, { receipt: { ...hitReceipt, serviceTier: "priority" } }).verdict).toEqual({ eligible: false, reason: "tier" });
});

// Rule 4 — the reported route: a missing provider, a mismatched one, or a pin that did not
// hold leaves which cache the answer read ambiguous.
test("a missing, mismatched or mispinned reported route is ambiguous", () => {
  expect(pair({}, { receipt: { ...hitReceipt, provider: undefined } }).verdict).toEqual({ eligible: false, reason: "ambiguous-route" });
  expect(pair({}, { receipt: { ...hitReceipt, provider: "Other Provider" } }).verdict).toEqual({ eligible: false, reason: "ambiguous-route" });
  expect(pair({}, { receipt: { ...hitReceipt, pinMismatch: true } }).verdict).toEqual({ eligible: false, reason: "ambiguous-route" });
});

// Rule 5 — the prefix-shaping settings are equal; a changed tool set moves the prompt's start.
test("changed prefix-shaping settings are a changed early injection", () => {
  const { previous, next } = pair({});
  const withTools = fingerprintOf([messageOfBytes(2_500), messageOfBytes(2_600)], { tools: [{ name: "lookup" }] });
  expect(decideOpenRouterPair(previous, { ...next, fingerprint: withTools })).toEqual({ eligible: false, reason: "changed-early-injection" });
});

// Rule 6 — the shared leading messages must cover the shorter request except at most its last
// message; a change before the last one is a changed early injection. The shared bytes exceed
// the floor, so only the coverage line can refuse: removing it would make the pair eligible.
test("a change before the last message is a changed early injection", () => {
  const shared = Array.from({ length: 1 }, () => messageOfBytes(4_100));
  const { previous, next } = pair(
    { fingerprint: fingerprintOf([...shared, messageOfBytes(2_600), messageOfBytes(2_700)]) },
    { fingerprint: fingerprintOf([...shared, messageOfBytes(2_800), messageOfBytes(2_700)]) },
  );
  expect(decideOpenRouterPair(previous, next)).toEqual({ eligible: false, reason: "changed-early-injection" });
});

// Rule 6 — the tail allowance, on the eligible side of the line: the last message of the
// shorter request may move, and the longer request's extra tail messages are new tail.
test("the last message may move and the longer tail may grow", () => {
  const stable = [messageOfBytes(2_500), messageOfBytes(2_600)];
  const movedLast = pair(
    { fingerprint: fingerprintOf([...stable, messageOfBytes(2_700)]) },
    { fingerprint: fingerprintOf([...stable, messageOfBytes(2_800)]) },
  );
  expect(movedLast.verdict).toEqual({ eligible: true, kind: "growing-history", gapMs: 99_000, contextBand: "16k-32k", prefixBand: "4k-16k" });
  const grown = pair(
    { fingerprint: fingerprintOf(stable) },
    { fingerprint: fingerprintOf([...stable, messageOfBytes(2_700)]) },
  );
  expect(grown.verdict).toEqual({ eligible: true, kind: "growing-history", gapMs: 99_000, contextBand: "16k-32k", prefixBand: "4k-16k" });
});

// Rule 6 — the byte floor, on both sides of the line.
test("the shared prefix must reach the byte floor", () => {
  const atFloor = verdictWithEdges(OPENROUTER_PAIR_MIN_PREFIX_BYTES, 18_000);
  expect(atFloor).toEqual({ eligible: true, kind: "growing-history", gapMs: 99_000, contextBand: "16k-32k", prefixBand: "4k-16k" });
  const belowFloor = verdictWithEdges(OPENROUTER_PAIR_MIN_PREFIX_BYTES - 1, 18_000);
  expect(belowFloor).toEqual({ eligible: false, reason: "prefix-too-short" });
});

// Rule 6 over real chat lengths — the head must cover real chats (the acceptance round raised
// it from 64 to 1024 messages: the owner sends prompts of tens of thousands of tokens), so a
// long history stays pairable end to end. The 300-byte messages put the shared prefix past the
// byte floor, so only rule 6's coverage line can decide these.

test("a growing-history pair at 300 messages is eligible", () => {
  const shared = Array.from({ length: 300 }, () => messageOfBytes(300));
  const { previous, next } = pair(
    { fingerprint: fingerprintOf(shared) },
    { fingerprint: fingerprintOf([...shared, messageOfBytes(310)]) },
  );
  expect(decideOpenRouterPair(previous, next))
    .toEqual({ eligible: true, kind: "growing-history", gapMs: 99_000, contextBand: "16k-32k", prefixBand: "64k-256k" });
});

test("an exact replay at 300 messages is an exact replay", () => {
  const messages = Array.from({ length: 300 }, () => messageOfBytes(300));
  const { verdict } = pair(
    { fingerprint: fingerprintOf(messages) },
    { fingerprint: fingerprintOf(messages) },
  );
  expect(verdict).toEqual({ eligible: true, kind: "exact-replay", gapMs: 99_000, contextBand: "16k-32k", prefixBand: "64k-256k" });
});

// Above the head limit the coverage line refuses, however identical the body: the head
// (OPENROUTER_FINGERPRINT_HEAD_MESSAGES, 1024) cannot verify the middle. On the line itself
// the tail allowance still covers the one uncovered message — and a same-count identical
// body there is an EXACT replay, not a growing history: beyond the head the last message is
// not hashed, so the shared-in-full hashed head is read as the identical body a warm replay
// sends (the supervisor's reading, named in rule 8). One past it refuses.
test("a request above the head limit refuses as changed-early-injection", () => {
  const atLimitPlusOne = Array.from({ length: OPENROUTER_FINGERPRINT_HEAD_MESSAGES + 1 }, () => messageOfBytes(300));
  const withinTailAllowance = pair(
    { fingerprint: fingerprintOf(atLimitPlusOne) },
    { fingerprint: fingerprintOf(atLimitPlusOne) },
  );
  expect(withinTailAllowance.verdict).toEqual({ eligible: true, kind: "exact-replay", gapMs: 99_000, contextBand: "16k-32k", prefixBand: "over-256k" });
  const aboveLimit = Array.from({ length: OPENROUTER_FINGERPRINT_HEAD_MESSAGES + 2 }, () => messageOfBytes(300));
  const refused = pair(
    { fingerprint: fingerprintOf(aboveLimit) },
    { fingerprint: fingerprintOf(aboveLimit) },
  );
  expect(refused.verdict).toEqual({ eligible: false, reason: "changed-early-injection" });
});

// Rule 7 — a failed later request refuses as itself.
test("a failed later request is failed", () => {
  expect(pair({}, { receipt: { ok: false, inputTokens: 18_000, cacheReadTokens: 16_000, provider: PROVIDER, serviceTier: TIER, pinMismatch: false } }).verdict)
    .toEqual({ eligible: false, reason: "failed" });
});

// Rule 7 — a receipt without usage refuses as no-usage, whether it settled without usage
// fields or never settled at all (the absent fields keep the function total; production
// decides at settle, so the collector never sends the latter).
test("a later request without usage is no-usage", () => {
  expect(pair({}, { receipt: { ok: true } }).verdict).toEqual({ eligible: false, reason: "no-usage" });
  expect(pair({}, { receipt: { ok: true, inputTokens: 100 } }).verdict).toEqual({ eligible: false, reason: "no-usage" });
  expect(pair({}, { receipt: undefined }).verdict).toEqual({ eligible: false, reason: "no-usage" });
});

// Rule 8 — identical fingerprints with the same message count.
test("identical fingerprints with the same message count are an exact replay", () => {
  expect(pair().verdict).toEqual({ eligible: true, kind: "exact-replay", gapMs: 99_000, contextBand: "16k-32k", prefixBand: "4k-16k" });
});

// Rule 8 — the shorter request shared in full by the longer.
test("a shorter request shared in full by a longer one is a growing history", () => {
  const stable = [messageOfBytes(2_500), messageOfBytes(2_600)];
  const { verdict } = pair(
    { fingerprint: fingerprintOf(stable) },
    { fingerprint: fingerprintOf([...stable, messageOfBytes(2_700)]) },
  );
  expect(verdict).toEqual({ eligible: true, kind: "growing-history", gapMs: 99_000, contextBand: "16k-32k", prefixBand: "4k-16k" });
});

// Rule 8 — a warm request as the later member takes its recorded lane's kind, even when the
// bodies are identical enough to be an exact replay: the lane outranks the fingerprint shape.
test("a manual warm as the later member is a manual warm", () => {
  expect(pair({}, { purpose: "warm", warmKind: "manual" }).verdict).toEqual({ eligible: true, kind: "manual-warm", gapMs: 99_000, contextBand: "16k-32k", prefixBand: "4k-16k" });
});

test("an automatic warm as the later member is an automatic warm", () => {
  expect(pair({}, { purpose: "warm", warmKind: "automatic" }).verdict).toEqual({ eligible: true, kind: "automatic-warm", gapMs: 99_000, contextBand: "16k-32k", prefixBand: "4k-16k" });
});

// Rule 9 — the gap runs from the previous completion to the next dispatch, late or early.
test("the gap runs from the previous completion to the next dispatch", () => {
  const late = pair({}, { sentAt: 1_301_000 });
  expect(late.verdict).toEqual({ eligible: true, kind: "exact-replay", gapMs: 300_000, contextBand: "16k-32k", prefixBand: "4k-16k" });
  // The report's own near-instant dispatch: 0.227 s after the preceding reply finished.
  const early = pair({}, { sentAt: 1_001_227 });
  expect(early.verdict).toEqual({ eligible: true, kind: "exact-replay", gapMs: 227, contextBand: "16k-32k", prefixBand: "4k-16k" });
});

// Rule 10 — the bands split at their named edges: a value on an edge lands in the upper band.
test("the context and prefix bands split at their named edges", () => {
  const contextEdges: Array<[number, string]> = [
    [1_999, "under-2k"], [2_000, "2k-8k"], [8_000, "8k-16k"], [16_000, "16k-32k"], [31_999, "16k-32k"], [32_000, "over-32k"],
  ];
  for (const [inputTokens, band] of contextEdges) {
    const verdict = verdictWithEdges(5_000, inputTokens);
    expect(verdict).toEqual({ eligible: true, kind: "growing-history", gapMs: 99_000, contextBand: band, prefixBand: "4k-16k" });
  }
  const prefixEdges: Array<[number, string]> = [
    [4_000, "4k-16k"], [15_999, "4k-16k"], [16_000, "16k-64k"], [63_999, "16k-64k"], [64_000, "64k-256k"], [255_999, "64k-256k"], [256_000, "over-256k"],
  ];
  for (const [sharedBytes, band] of prefixEdges) {
    const verdict = verdictWithEdges(sharedBytes, 18_000);
    expect(verdict).toEqual({ eligible: true, kind: "growing-history", gapMs: 99_000, contextBand: "16k-32k", prefixBand: band });
  }
});

// The report Diagnosis's three owner examples (2026-12-18, OpenRouter → Google AI Studio Flex,
// Gemini 4 Neon), rebuilt as synthetic observations after a previous request that hit.

test("Diagnosis example 1: a next turn 5 min 12 s later, 14 of 15 messages shared, misses — the eligible pair whose miss counts", () => {
  const shared = Array.from({ length: 14 }, () => messageOfBytes(450));
  const previous = observation({
    sentAt: 970_000, completedAt: 1_000_000,
    fingerprint: fingerprintOf(shared),
    receipt: { ...hitReceipt, inputTokens: 16_000, cacheReadTokens: 15_500 },
  });
  const next = observation({
    sentAt: 1_312_000, // 5 min 12 s after the previous completion
    fingerprint: fingerprintOf([...shared, messageOfBytes(500)]),
    receipt: { ...hitReceipt, inputTokens: 16_860, cacheReadTokens: 0 }, // the miss: a reported zero
  });
  // The pair is eligible, so step 3 counts the reported zero; the report's own figures ride along.
  expect(decideOpenRouterPair(previous, next))
    .toEqual({ eligible: true, kind: "growing-history", gapMs: 312_000, contextBand: "16k-32k", prefixBand: "4k-16k" });
});

test("Diagnosis example 2, the block in the last message: a swipe 26 min later that misses is eligible — the tail is free", () => {
  const stable = Array.from({ length: 18 }, () => messageOfBytes(400));
  const previous = observation({
    sentAt: 970_000, completedAt: 1_000_000,
    fingerprint: fingerprintOf([...stable, messageOfBytes(410)]),
    receipt: { ...hitReceipt, inputTokens: 18_000, cacheReadTokens: 17_000 },
  });
  const next = observation({
    sentAt: 2_560_000, // 26 min after the previous completion
    fingerprint: fingerprintOf([...stable, messageOfBytes(420)]), // the final dynamic lore block moved
    receipt: { ...hitReceipt, inputTokens: 18_734, cacheReadTokens: 0 },
  });
  expect(decideOpenRouterPair(previous, next))
    .toEqual({ eligible: true, kind: "growing-history", gapMs: 1_560_000, contextBand: "16k-32k", prefixBand: "4k-16k" });
});

test("Diagnosis example 2, the block before the last message: the same swipe is a changed early injection", () => {
  const stable = Array.from({ length: 17 }, () => messageOfBytes(400));
  const previous = observation({
    sentAt: 970_000, completedAt: 1_000_000,
    fingerprint: fingerprintOf([...stable, messageOfBytes(430), messageOfBytes(410)]),
    receipt: { ...hitReceipt, inputTokens: 18_000, cacheReadTokens: 17_000 },
  });
  const next = observation({
    sentAt: 2_560_000,
    fingerprint: fingerprintOf([...stable, messageOfBytes(420), messageOfBytes(410)]), // the block sits deeper than the last message
    receipt: { ...hitReceipt, inputTokens: 18_734, cacheReadTokens: 0 },
  });
  expect(decideOpenRouterPair(previous, next)).toEqual({ eligible: false, reason: "changed-early-injection" });
});

test("Diagnosis example 3: an identical swipe 56 s later hits as an exact replay", () => {
  const messages = Array.from({ length: 19 }, () => messageOfBytes(400));
  const previous = observation({
    sentAt: 970_000, completedAt: 1_000_000,
    fingerprint: fingerprintOf(messages),
    receipt: { ...hitReceipt, inputTokens: 18_734, cacheReadTokens: 16_000 },
  });
  const next = observation({
    sentAt: 1_056_000, // 56 s after the previous completion
    fingerprint: fingerprintOf(messages),
    receipt: { ...hitReceipt, inputTokens: 18_734, cacheReadTokens: 16_465 },
  });
  expect(decideOpenRouterPair(previous, next))
    .toEqual({ eligible: true, kind: "exact-replay", gapMs: 56_000, contextBand: "16k-32k", prefixBand: "4k-16k" });
});

// The collector decides and exposes the verdicts.

function beginOf(
  requestId: string, sentAt: number, fingerprint: OpenRouterPrefixFingerprint,
  patch: Partial<Omit<OpenRouterCacheObservation, "sequence" | "completedAt" | "receipt" | "requestId" | "sentAt" | "fingerprint">> = {},
) {
  return {
    requestId, chatId: "chat", branchId: "branch", purpose: "chat" as const, model: MODEL,
    providerProfileId: "profile", keyRevision: "key-1", routeTag: ROUTE, sentAt, fingerprint, ...patch,
  };
}

test("the collector pairs each settled observation with the settled observation before it in the same chat and branch", () => {
  const collector = new OpenRouterCacheObservationCollector("collector-pair-key");
  const fingerprint = fingerprintOpenRouterRequest(collector.fingerprintKey, { messages: [messageOfBytes(2_500), messageOfBytes(2_600)] });
  // The collector stamps completedAt with its own clock at settle, so the dispatch stamps ride
  // the real clock too — spaced out so each request leaves after the previous one's completion.
  const base = Date.now();
  collector.begin(beginOf("req-1", base, fingerprint));
  collector.begin(beginOf("req-2", base + 100_000, fingerprint));
  collector.begin(beginOf("req-3", base + 200_000, fingerprint));
  collector.complete("req-2", { ...hitReceipt }); // settles first: no settled observation before it
  collector.complete("req-1", { ...hitReceipt });
  collector.complete("req-3", { ...hitReceipt }); // pairs with req-2, the settled one before it
  const completedAt = new Map(collector.observations("chat", "branch").map((record) => [record.requestId, record.completedAt] as const));
  const verdicts = collector.verdicts("chat", "branch");
  expect(verdicts.map((entry) => entry.requestId)).toEqual(["req-1", "req-2", "req-3"]);
  expect(verdicts[0]?.verdict).toEqual({ eligible: false, reason: "cold-start" });
  expect(verdicts[1]?.verdict).toEqual({ eligible: false, reason: "cold-start" });
  expect(verdicts[2]?.verdict).toEqual({
    eligible: true, kind: "exact-replay",
    gapMs: base + 200_000 - completedAt.get("req-2")!,
    contextBand: "16k-32k", prefixBand: "4k-16k",
  });
  // The counting view carries the one eligible pair with both of its observations.
  const pairs = collector.eligiblePairs("chat", "branch");
  expect(pairs).toHaveLength(1);
  expect(pairs[0]?.previous.requestId).toBe("req-2");
  expect(pairs[0]?.next.requestId).toBe("req-3");
  const settledVerdict = verdicts[2]?.verdict;
  if (!settledVerdict?.eligible) throw new Error("The third observation must hold an eligible verdict");
  expect(pairs[0]?.verdict).toEqual(settledVerdict);
});

test("observations of other branches never pair", () => {
  const collector = new OpenRouterCacheObservationCollector("collector-branch-key");
  const fingerprint = fingerprintOpenRouterRequest(collector.fingerprintKey, { messages: [messageOfBytes(2_500), messageOfBytes(2_600)] });
  collector.begin(beginOf("req-a", 1_000_000, fingerprint, { branchId: "branch-a" }));
  collector.begin(beginOf("req-b", 1_100_000, fingerprint, { branchId: "branch-b" }));
  collector.complete("req-a", { ...hitReceipt });
  collector.complete("req-b", { ...hitReceipt });
  expect(collector.verdicts("chat", "branch-a").map((entry) => entry.verdict)).toEqual([{ eligible: false, reason: "cold-start" }]);
  expect(collector.verdicts("chat", "branch-b").map((entry) => entry.verdict)).toEqual([{ eligible: false, reason: "cold-start" }]);
  expect(collector.eligiblePairs("chat", "branch-a")).toEqual([]);
  expect(collector.eligiblePairs("chat", "branch-b")).toEqual([]);
});

// The acceptance of report step 2's rule 11: a reported zero counts only for an eligible pair.
test("an ineligible pair whose later member reports a miss produces no observation", () => {
  const collector = new OpenRouterCacheObservationCollector("collector-refusal-key");
  const fingerprint = fingerprintOpenRouterRequest(collector.fingerprintKey, { messages: [messageOfBytes(2_500), messageOfBytes(2_600)] });
  collector.begin(beginOf("req-1", 1_000_000, fingerprint));
  collector.begin(beginOf("req-2", 1_100_000, fingerprint));
  collector.complete("req-1", { ...hitReceipt, cacheReadTokens: 0 }); // the previous reported no cached tokens
  collector.complete("req-2", { ...hitReceipt, inputTokens: 18_734, cacheReadTokens: 0 }); // the later member's reported miss
  expect(collector.eligiblePairs("chat", "branch")).toEqual([]);
  expect(collector.verdicts("chat", "branch").map((entry) => entry.verdict)).toEqual([
    { eligible: false, reason: "cold-start" },
    { eligible: false, reason: "previous-missed" },
  ]);
});

// Rule 9 in the collector: an intervening warm request is the previous member of the pair it
// starts — the next chat request pairs against the warm read, not against the older generation.
test("an intervening warm request is the previous member of the pair it starts", () => {
  const collector = new OpenRouterCacheObservationCollector("collector-warm-key");
  const warmBody = fingerprintOpenRouterRequest(collector.fingerprintKey, { messages: [messageOfBytes(2_500), messageOfBytes(2_600), messageOfBytes(2_700)] });
  const olderBody = fingerprintOpenRouterRequest(collector.fingerprintKey, { messages: [messageOfBytes(2_500), messageOfBytes(2_600)] });
  // Dispatch stamps ride the real clock, as the collector's settle clock does (see the pairing test).
  const base = Date.now();
  collector.begin(beginOf("req-gen", base, olderBody));
  collector.begin(beginOf("req-warm", base + 100_000, warmBody, { purpose: "warm", warmKind: "automatic" }));
  collector.begin(beginOf("req-next", base + 200_000, warmBody));
  collector.complete("req-gen", { ...hitReceipt });
  collector.complete("req-warm", { ...hitReceipt });
  collector.complete("req-next", { ...hitReceipt });
  const completedAt = new Map(collector.observations("chat", "branch").map((record) => [record.requestId, record.completedAt] as const));
  const verdicts = collector.verdicts("chat", "branch");
  // Paired with the warm read: identical fingerprints make an exact replay. Paired with the
  // older generation instead, the same request would refuse the shape as a growing history.
  expect(verdicts[2]?.verdict).toEqual({
    eligible: true, kind: "exact-replay",
    gapMs: base + 200_000 - completedAt.get("req-warm")!,
    contextBand: "16k-32k", prefixBand: "4k-16k",
  });
  const pairs = collector.eligiblePairs("chat", "branch");
  // Two pairs: the warm read paired against the generation before it, then the next generation
  // paired against the warm read — the warm is the previous member of the pair it starts.
  expect(pairs).toHaveLength(2);
  expect(pairs[0]?.previous.requestId).toBe("req-gen");
  expect(pairs[0]?.next.requestId).toBe("req-warm");
  expect(pairs[0]?.verdict.kind).toBe("automatic-warm"); // the warm read's own pair takes its lane's kind
  expect(pairs[1]?.previous.requestId).toBe("req-warm");
  expect(pairs[1]?.next.requestId).toBe("req-next");
  expect(pairs[1]?.previous.warmKind).toBe("automatic");
  expect(pairs[1]?.verdict.kind).toBe("exact-replay");
});

test("a verdict is a settle-time fact: a late settle of an earlier request does not rewrite it", () => {
  const collector = new OpenRouterCacheObservationCollector("collector-freeze-key");
  const fingerprint = fingerprintOpenRouterRequest(collector.fingerprintKey, { messages: [messageOfBytes(2_500), messageOfBytes(2_600)] });
  collector.begin(beginOf("req-1", 1_000_000, fingerprint));
  collector.begin(beginOf("req-2", 1_100_000, fingerprint));
  collector.complete("req-2", { ...hitReceipt }); // settles while req-1 is still pending
  collector.complete("req-1", { ...hitReceipt }); // settles late, out of order
  expect(collector.verdicts("chat", "branch").map((entry) => entry.verdict)).toEqual([
    { eligible: false, reason: "cold-start" },
    { eligible: false, reason: "cold-start" },
  ]);
  expect(collector.eligiblePairs("chat", "branch")).toEqual([]);
});
