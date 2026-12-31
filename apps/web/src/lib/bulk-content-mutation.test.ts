import { describe, expect, test } from "bun:test";
import {
  BULK_CONTENT_MAX_IDS,
  type BulkContentCleanupWarning,
  type BulkContentFailureReason,
  type BulkContentItemResult,
  type BulkContentResponse,
} from "@vibe-tavern/api-contracts";
import {
  runBulkContentMutation,
  type BulkContentAmbiguousResult,
  type BulkContentCompletedResult,
  type BulkContentMutationRequest,
  type BulkContentMutationResult,
  type BulkContentRereadScopeFn,
  type BulkContentSendFn,
  type BulkContentStaleResult,
} from "./bulk-content-mutation.js";

// Design note (pure logic, T0 — no doubles beyond the module's own injection
// seam, no DOM, no globals, no timers):
// - Observable contract: one confirm → sequential bounded chunks → one typed
//   per-ID report; duplicate confirms join/refuse; ambiguity rereads once.
// - Boundary: `send`/`rereadScope`/`isStale` are the module's own constructor
//   seams — test-local spies with parked deferreds, visible in the type.
// - Evidence: expected chunk slices and outcome buckets are derived from the
//   CONTRACT constant (BULK_CONTENT_MAX_IDS) and hand-counted fixture rules,
//   never from a second run of the implementation.
// - When it is safe to assert: the runner only ever awaits test-controlled
//   promises, so a microtask drain (`settleUntil`) deterministically reaches
//   any state the test has unblocked — zero timers, zero sleeps. Parked
//   invariants (no chunk N+1 before chunk N resolves) hold under any drain.
// - A failure names the broken guarantee in the test's title.

const MAX = BULK_CONTENT_MAX_IDS;

// ── Fixture helpers ─────────────────────────────────────────────────────────

/** `id-0000`-style IDs: stable, ordered, unique. */
function makeIds(count: number, prefix = "id-"): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(4, "0")}`);
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface ParkedSendCall {
  ids: readonly string[];
  deferred: Deferred<BulkContentResponse>;
}

/**
 * The send seam: records every call (order + exact chunk IDs) and parks each
 * response on a test-held deferred. Chunk N+1 can only exist after this test
 * resolves chunk N — that is what pins sequential flight.
 */
function createParkedSend(): { send: BulkContentSendFn; calls: ParkedSendCall[] } {
  const calls: ParkedSendCall[] = [];
  const send: BulkContentSendFn = (chunkIds) => {
    const deferred = createDeferred<BulkContentResponse>();
    calls.push({ ids: chunkIds, deferred });
    return deferred.promise;
  };
  return { send, calls };
}

/** The reread seam: records each call's submitted IDs; behavior is per test. */
function createRecordedReread(
  respond: BulkContentRereadScopeFn,
): { rereadScope: BulkContentRereadScopeFn; calls: (readonly string[])[] } {
  const calls: (readonly string[])[] = [];
  const rereadScope: BulkContentRereadScopeFn = (submittedIds) => {
    calls.push(submittedIds);
    return respond(submittedIds);
  };
  return { rereadScope, calls };
}

const allApplied = (id: string): BulkContentItemResult => ({ id, outcome: "applied" });

/** A schema-valid `done` body for one chunk: counts match its own results. */
function doneBody(chunkIds: readonly string[], itemFor: (id: string) => BulkContentItemResult): BulkContentResponse {
  const results = chunkIds.map(itemFor);
  const counts = { applied: 0, unchanged: 0, alreadyAbsent: 0, failed: 0 };
  for (const item of results) {
    if (item.outcome === "applied") counts.applied += 1;
    else if (item.outcome === "unchanged") counts.unchanged += 1;
    else if (item.outcome === "already-absent") counts.alreadyAbsent += 1;
    else counts.failed += 1;
  }
  return { status: "done", result: { results, counts } };
}

function makeRequest(fields: {
  ids: readonly string[];
  scope?: string;
  send: BulkContentSendFn;
  rereadScope: BulkContentRereadScopeFn;
  isStale?: (captured: string) => boolean;
}): BulkContentMutationRequest {
  return {
    ids: fields.ids,
    scope: fields.scope ?? "test-scope",
    send: fields.send,
    rereadScope: fields.rereadScope,
    isStale: fields.isStale ?? (() => false),
  };
}

/** Named narrowing guards: a wrong status fails with the status it got. */
function expectCompleted(result: BulkContentMutationResult): BulkContentCompletedResult {
  if (result.status !== "completed") throw new Error(`expected completed, got ${result.status}`);
  return result;
}
function expectAmbiguous(result: BulkContentMutationResult): BulkContentAmbiguousResult {
  if (result.status !== "ambiguous") throw new Error(`expected ambiguous, got ${result.status}`);
  return result;
}
function expectStale(result: BulkContentMutationResult): BulkContentStaleResult {
  if (result.status !== "stale") throw new Error(`expected stale, got ${result.status}`);
  return result;
}

/**
 * Deterministic microtask convergence — never a timer, never a sleep: the
 * runner only ever awaits test-controlled promises, so draining one microtask
 * per spin reaches any state the test has unblocked. The spin cap turns a
 * would-be silent hang into a named failure.
 */
async function settleUntil(condition: () => boolean, label: string): Promise<void> {
  for (let spins = 0; !condition(); spins += 1) {
    if (spins > 10000) throw new Error(`runner never reached the expected state: ${label}`);
    await Promise.resolve();
  }
}

/**
 * Drive a parked sequential run to completion. Before resolving each chunk it
 * asserts the runner is parked on EXACTLY that call — a runner that fired
 * chunks in parallel or per row would show extra calls here and go red.
 */
async function driveAndCollect(
  run: Promise<BulkContentMutationResult>,
  calls: ParkedSendCall[],
  expectedChunks: readonly (readonly string[])[],
  bodyFor: (call: ParkedSendCall) => BulkContentResponse,
  /** Index of this run's first call when the spy log is shared (base 0). */
  base = 0,
): Promise<BulkContentMutationResult> {
  for (const [index, expectedChunk] of expectedChunks.entries()) {
    await settleUntil(() => calls.length >= base + index + 1, `chunk ${index + 1} sent`);
    expect(calls.length).toBe(base + index + 1);
    expect(calls[base + index].ids).toEqual(expectedChunk);
    calls[base + index].deferred.resolve(bodyFor(calls[base + index]));
  }
  return await run;
}

/** Assert the observed sends cover exactly the input: no repeat, no loss. */
function expectExactCoverage(calls: ParkedSendCall[], ids: readonly string[]): void {
  const sentIds = calls.flatMap((call) => [...call.ids]);
  expect(sentIds.length).toBe(ids.length);
  const sentSet = new Set(sentIds);
  expect(sentSet.size).toBe(sentIds.length);
  for (const id of ids) expect(sentSet.has(id)).toBe(true);
}

/**
 * Resolve a parked send with a body that violates the wire schema. The send
 * seam's TYPE claims a valid `BulkContentResponse`; a host that skipped the
 * schema parse breaks that claim at runtime — the single cast here is the
 * simulated lie the runner's own response net exists to catch.
 */
function resolveSchemaViolatingBody(call: ParkedSendCall, body: unknown): void {
  call.deferred.resolve(body as BulkContentResponse);
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("runBulkContentMutation", () => {
  test("sends 257 IDs as two sequential chunks (256 then 1) with no repeat and no loss", async () => {
    const ids = makeIds(257);
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => []);
    const run = runBulkContentMutation(makeRequest({ ids, send, rereadScope: reread.rereadScope }));

    const result = expectCompleted(
      await driveAndCollect(run, calls, [ids.slice(0, MAX), ids.slice(MAX)], (call) => doneBody(call.ids, allApplied)),
    );

    expect(calls.map((call) => call.ids.length)).toEqual([MAX, 1]);
    expectExactCoverage(calls, ids);
    expect(reread.calls.length).toBe(0);
    expect(result.items.map((item) => item.id)).toEqual(ids);
    expect(result.appliedIds).toEqual(ids);
    expect(result.unchangedIds).toEqual([]);
    expect(result.alreadyAbsentIds).toEqual([]);
    expect(result.failedIds).toEqual([]);
    expect(result.warningsById.size).toBe(0);
    expect(result.counts).toEqual({ applied: 257, unchanged: 0, alreadyAbsent: 0, failed: 0 });
    expect(result.notSubmittedIds).toEqual([]);
    expect(result.conflict).toBeUndefined();
  });

  test("sends 1,024 IDs as four sequential chunks of 256, strictly one after another", async () => {
    const ids = makeIds(1024);
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => []);
    const run = runBulkContentMutation(makeRequest({ ids, send, rereadScope: reread.rereadScope }));

    const result = expectCompleted(
      await driveAndCollect(
        run,
        calls,
        [ids.slice(0, MAX), ids.slice(MAX, 2 * MAX), ids.slice(2 * MAX, 3 * MAX), ids.slice(3 * MAX)],
        (call) => doneBody(call.ids, allApplied),
      ),
    );

    expect(calls.map((call) => call.ids.length)).toEqual([MAX, MAX, MAX, MAX]);
    expectExactCoverage(calls, ids);
    expect(reread.calls.length).toBe(0);
    expect(result.items.length).toBe(1024);
    expect(result.items.map((item) => item.id)).toEqual(ids);
    expect(result.counts).toEqual({ applied: 1024, unchanged: 0, alreadyAbsent: 0, failed: 0 });
    expect(result.items.length + result.notSubmittedIds.length).toBe(1024);
  });

  test("tallies exactly one outcome per input ID across mixed outcomes and chunk boundaries", async () => {
    const ids = makeIds(300);
    const warn: BulkContentCleanupWarning[] = ["cascaded-children"];
    const mixedItem = (id: string): BulkContentItemResult => {
      if (id === ids[0] || id === ids[1] || id === ids[299]) return { id, outcome: "applied", warnings: warn };
      if (id === ids[2] || id === ids[3] || id === ids[260]) return { id, outcome: "unchanged" };
      if (id === ids[4] || id === ids[261]) return { id, outcome: "already-absent" };
      if (id === ids[5]) return { id, outcome: "failed", reason: "constraint" };
      if (id === ids[262]) return { id, outcome: "failed", reason: "internal" };
      return { id, outcome: "applied" };
    };
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => []);
    const run = runBulkContentMutation(makeRequest({ ids, send, rereadScope: reread.rereadScope }));

    const result = expectCompleted(
      await driveAndCollect(run, calls, [ids.slice(0, MAX), ids.slice(MAX)], (call) => doneBody(call.ids, mixedItem)),
    );

    // Hand-counted fixture arithmetic: 3 unchanged, 2 already-absent, 2 failed
    // (one per chunk), 3 applied-with-warnings (two in chunk 1, one in
    // chunk 2), everything else applied plain.
    expect(result.items.length).toBe(300);
    expect(result.items.map((item) => item.id)).toEqual(ids);
    expect(result.unchangedIds).toEqual([ids[2], ids[3], ids[260]]);
    expect(result.alreadyAbsentIds).toEqual([ids[4], ids[261]]);
    expect(result.failedIds).toEqual([ids[5], ids[262]]);
    expect(result.items.find((item) => item.id === ids[5])?.reason).toBe("constraint");
    expect(result.items.find((item) => item.id === ids[262])?.reason).toBe("internal");
    expect(result.warningsById.size).toBe(3);
    expect(result.warningsById.get(ids[0])).toEqual(warn);
    expect(result.warningsById.get(ids[1])).toEqual(warn);
    expect(result.warningsById.get(ids[299])).toEqual(warn);
    expect(result.warningsById.has(ids[2])).toBe(false);
    expect(result.counts).toEqual({ applied: 293, unchanged: 3, alreadyAbsent: 2, failed: 2 });
    const tallySum =
      result.counts.applied + result.counts.unchanged + result.counts.alreadyAbsent + result.counts.failed;
    expect(tallySum).toBe(300);
    expect(result.appliedIds.length).toBe(293);
    expect(result.items.length + result.notSubmittedIds.length).toBe(300);
  });

  test("a duplicate confirm of the same scope and selection joins the in-flight run", async () => {
    const ids = makeIds(300);
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => []);
    const request = makeRequest({ ids, send, rereadScope: reread.rereadScope });
    const first = runBulkContentMutation(request);
    await settleUntil(() => calls.length >= 1, "first chunk sent");

    // The joiner's callbacks must never be consulted: a throwing isStale
    // proves the original run's capture is the only one that decides.
    const second = runBulkContentMutation({
      ...request,
      isStale: () => {
        throw new Error("a joined confirm's callbacks must not be consulted");
      },
    });
    expect(second).toBe(first);
    expect(calls.length).toBe(1);

    calls[0].deferred.resolve(doneBody(calls[0].ids, allApplied));
    await settleUntil(() => calls.length >= 2, "second chunk after resolving the first");
    calls[1].deferred.resolve(doneBody(calls[1].ids, allApplied));
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toBe(secondResult);
    expect(firstResult.status).toBe("completed");
    expect(calls.length).toBe(2);
  });

  test("refuses a second confirm with a different selection under the same scope without sending", async () => {
    const idsA = makeIds(300);
    const idsB = makeIds(50, "other-");
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => []);
    const first = runBulkContentMutation(makeRequest({ ids: idsA, send, rereadScope: reread.rereadScope }));
    await settleUntil(() => calls.length >= 1, "run A's first chunk sent");

    const refused = await runBulkContentMutation(makeRequest({ ids: idsB, send, rereadScope: reread.rereadScope }));
    expect(refused.status).toBe("busy");
    if (refused.status !== "busy") throw new Error("unreachable");
    expect(refused.scope).toBe("test-scope");
    expect(calls.length).toBe(1);

    // The in-flight run is unaffected and drives to completion.
    calls[0].deferred.resolve(doneBody(calls[0].ids, allApplied));
    await settleUntil(() => calls.length >= 2, "run A's second chunk");
    calls[1].deferred.resolve(doneBody(calls[1].ids, allApplied));
    const result = expectCompleted(await first);
    expect(result.items.map((item) => item.id)).toEqual(idsA);
    expect(calls.length).toBe(2);
  });

  test("a request-level conflict on chunk 2 stops the run and reports chunks 2 and 3 as not submitted", async () => {
    const ids = makeIds(600);
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => []);
    const run = runBulkContentMutation(makeRequest({ ids, send, rereadScope: reread.rereadScope }));

    await settleUntil(() => calls.length >= 1, "chunk 1 sent");
    expect(calls.length).toBe(1);
    calls[0].deferred.resolve(doneBody(calls[0].ids, allApplied));
    await settleUntil(() => calls.length >= 2, "chunk 2 sent");
    expect(calls.length).toBe(2);
    calls[1].deferred.resolve({ status: "conflict", conflict: "busy", detail: "a generation run holds the chat" });

    const result = expectCompleted(await run);
    expect(calls.length).toBe(2);
    expect(result.conflict).toEqual({ code: "busy", detail: "a generation run holds the chat" });
    expect(result.items.map((item) => item.id)).toEqual(ids.slice(0, MAX));
    expect(result.notSubmittedIds).toEqual(ids.slice(MAX));
    expect(result.counts).toEqual({ applied: MAX, unchanged: 0, alreadyAbsent: 0, failed: 0 });
    expect(result.items.length + result.notSubmittedIds.length).toBe(600);
    expect(reread.calls.length).toBe(0);
  });

  test("an ambiguous chunk stops the run, rereads once, and splits resolved from unresolved", async () => {
    const ids = makeIds(600);
    const chunk2 = ids.slice(MAX, 2 * MAX);
    const resolvedPart = chunk2.slice(0, 100);
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => resolvedPart);
    const run = runBulkContentMutation(makeRequest({ ids, send, rereadScope: reread.rereadScope }));

    await settleUntil(() => calls.length >= 1, "chunk 1 sent");
    calls[0].deferred.resolve(doneBody(calls[0].ids, allApplied));
    await settleUntil(() => calls.length >= 2, "chunk 2 sent");
    calls[1].deferred.reject(new Error("network gone"));

    const result = expectAmbiguous(await run);
    expect(calls.length).toBe(2);
    expect(reread.calls.length).toBe(1);
    expect(reread.calls[0]).toEqual(chunk2);
    expect(result.resolvedIds).toEqual(resolvedPart);
    expect(result.unresolvedIds).toEqual(chunk2.slice(100));
    expect(result.notSubmittedIds).toEqual(ids.slice(2 * MAX));
    expect(result.items.map((item) => item.id)).toEqual(ids.slice(0, MAX));
    expect(result.counts).toEqual({ applied: MAX, unchanged: 0, alreadyAbsent: 0, failed: 0 });
    expect(reread.calls.length).toBe(1);
  });

  test("a failed reread leaves every submitted ID of the ambiguous chunk unresolved", async () => {
    const ids = makeIds(600);
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => {
      throw new Error("the reread failed too");
    });
    const run = runBulkContentMutation(makeRequest({ ids, send, rereadScope: reread.rereadScope }));

    await settleUntil(() => calls.length >= 1, "chunk 1 sent");
    calls[0].deferred.resolve(doneBody(calls[0].ids, allApplied));
    await settleUntil(() => calls.length >= 2, "chunk 2 sent");
    calls[1].deferred.reject(new Error("network gone"));

    const result = expectAmbiguous(await run);
    expect(reread.calls.length).toBe(1);
    expect(result.resolvedIds).toEqual([]);
    expect(result.unresolvedIds).toEqual(ids.slice(MAX, 2 * MAX));
    expect(result.notSubmittedIds).toEqual(ids.slice(2 * MAX));
  });

  test("a chunk body whose result IDs do not match the request is treated as ambiguous", async () => {
    // (a) The body omits one requested ID.
    const idsA = ["a1", "a2", "a3"];
    const sendA = createParkedSend();
    const rereadA = createRecordedReread(async () => []);
    const runA = runBulkContentMutation(makeRequest({ ids: idsA, send: sendA.send, rereadScope: rereadA.rereadScope }));
    await settleUntil(() => sendA.calls.length >= 1, "run A's single chunk sent");
    sendA.calls[0].deferred.resolve(doneBody(["a1", "a2"], allApplied));

    const resultA = expectAmbiguous(await runA);
    expect(rereadA.calls.length).toBe(1);
    expect(rereadA.calls[0]).toEqual(idsA);
    expect(resultA.items).toEqual([]);
    expect(resultA.unresolvedIds).toEqual(idsA);
    expect(resultA.resolvedIds).toEqual([]);
    expect(resultA.notSubmittedIds).toEqual([]);

    // (b) The body swaps a requested ID for a foreign one: the sizes match,
    // but the missing-ID half of the set re-assertion still catches it.
    const idsB = ["b1", "b2"];
    const sendB = createParkedSend();
    const rereadB = createRecordedReread(async () => ["b1"]);
    const runB = runBulkContentMutation(makeRequest({ ids: idsB, send: sendB.send, rereadScope: rereadB.rereadScope }));
    await settleUntil(() => sendB.calls.length >= 1, "run B's single chunk sent");
    sendB.calls[0].deferred.resolve(doneBody(["b1", "foreign-1"], allApplied));

    const resultB = expectAmbiguous(await runB);
    expect(rereadB.calls.length).toBe(1);
    // The reread is still the authority after a corrupt body: it settles b1
    // even though the body itself could not be trusted.
    expect(resultB.resolvedIds).toEqual(["b1"]);
    expect(resultB.unresolvedIds).toEqual(["b2"]);
  });

  test('a done body with a malformed item (outcome "deleted") is ambiguous: one reread, no further send, later chunks not submitted', async () => {
    // A well-formed envelope around ONE malformed item: `outcome: "deleted"`
    // is outside the outcome enum. The results cover the chunk's ID set, so
    // the per-chunk ID-set re-assertion cannot be what fires — the body must
    // fail the runner's `bulkContentResponseSchema` validation itself (the
    // row would otherwise land in `items` and be counted in no bucket).
    const ids = makeIds(300);
    const chunk1 = ids.slice(0, MAX);
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => []);
    const run = runBulkContentMutation(makeRequest({ ids, send, rereadScope: reread.rereadScope }));

    await settleUntil(() => calls.length >= 1, "chunk 1 sent");
    resolveSchemaViolatingBody(calls[0], {
      status: "done",
      result: {
        results: [
          { id: chunk1[0], outcome: "deleted" },
          ...chunk1.slice(1).map((id) => ({ id, outcome: "applied" })),
        ],
        counts: { applied: MAX, unchanged: 0, alreadyAbsent: 0, failed: 0 },
      },
    });

    const result = expectAmbiguous(await run);
    expect(calls.length).toBe(1);
    expect(reread.calls.length).toBe(1);
    expect(reread.calls[0]).toEqual(chunk1);
    expect(result.items).toEqual([]);
    expect(result.resolvedIds).toEqual([]);
    expect(result.unresolvedIds).toEqual(chunk1);
    expect(result.notSubmittedIds).toEqual(ids.slice(MAX));
    expect(result.counts).toEqual({ applied: 0, unchanged: 0, alreadyAbsent: 0, failed: 0 });
  });

  test("a failed row without a reason code is ambiguous: one reread, no further send, later chunks not submitted", async () => {
    // Otherwise schema-valid, except the failed row omits its REQUIRED reason
    // code (the item refinement "a failed row requires a reason code"): a
    // failure with no renderable cause must not reach the host's tally.
    const ids = makeIds(600);
    const chunk2 = ids.slice(MAX, 2 * MAX);
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => chunk2.slice(0, 50));
    const run = runBulkContentMutation(makeRequest({ ids, send, rereadScope: reread.rereadScope }));

    await settleUntil(() => calls.length >= 1, "chunk 1 sent");
    calls[0].deferred.resolve(doneBody(calls[0].ids, allApplied));
    await settleUntil(() => calls.length >= 2, "chunk 2 sent");
    resolveSchemaViolatingBody(calls[1], {
      status: "done",
      result: {
        results: [
          ...chunk2.slice(1).map((id) => ({ id, outcome: "applied" })),
          { id: chunk2[0], outcome: "failed" },
        ],
        counts: { applied: MAX - 1, unchanged: 0, alreadyAbsent: 0, failed: 1 },
      },
    });

    const result = expectAmbiguous(await run);
    expect(calls.length).toBe(2);
    expect(reread.calls.length).toBe(1);
    expect(reread.calls[0]).toEqual(chunk2);
    expect(result.items.map((item) => item.id)).toEqual(ids.slice(0, MAX));
    expect(result.resolvedIds).toEqual(chunk2.slice(0, 50));
    expect(result.unresolvedIds).toEqual(chunk2.slice(50));
    expect(result.notSubmittedIds).toEqual(ids.slice(2 * MAX));
    expect(result.counts).toEqual({ applied: MAX, unchanged: 0, alreadyAbsent: 0, failed: 0 });
  });

  test("counts that disagree with the per-item tally are ambiguous (the domain tally decides end to end)", async () => {
    // Every ITEM is schema-valid (the failed row carries its reason); only
    // the counts lie: `applied` claims all three rows while the per-outcome
    // tally is 2 applied + 1 failed. A naive item-count check would accept
    // this body — the counts-equals-tally refinement runs the domain's
    // `tallyBulkContentOutcomes` (BC-14), and this test proves that
    // refinement end to end on the web side.
    const ids = ["c1", "c2", "c3"];
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => []);
    const run = runBulkContentMutation(makeRequest({ ids, send, rereadScope: reread.rereadScope }));

    await settleUntil(() => calls.length >= 1, "the single chunk sent");
    resolveSchemaViolatingBody(calls[0], {
      status: "done",
      result: {
        results: [
          { id: "c1", outcome: "applied" },
          { id: "c2", outcome: "applied" },
          { id: "c3", outcome: "failed", reason: "constraint" },
        ],
        counts: { applied: 3, unchanged: 0, alreadyAbsent: 0, failed: 0 },
      },
    });

    const result = expectAmbiguous(await run);
    expect(calls.length).toBe(1);
    expect(reread.calls.length).toBe(1);
    expect(reread.calls[0]).toEqual(ids);
    expect(result.items).toEqual([]);
    expect(result.resolvedIds).toEqual([]);
    expect(result.unresolvedIds).toEqual(ids);
    expect(result.notSubmittedIds).toEqual([]);
    expect(result.counts).toEqual({ applied: 0, unchanged: 0, alreadyAbsent: 0, failed: 0 });
  });

  test("a stale owner hands back a result that cannot be ingested", async () => {
    const ids = makeIds(300);
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => []);
    const staleChecks: string[] = [];
    const run = runBulkContentMutation(
      makeRequest({
        ids,
        send,
        rereadScope: reread.rereadScope,
        isStale: (captured) => {
          staleChecks.push(captured);
          return true;
        },
      }),
    );

    const result = await driveAndCollect(run, calls, [ids.slice(0, MAX), ids.slice(MAX)], (call) =>
      doneBody(call.ids, allApplied),
    );

    const stale = expectStale(result);
    expect(stale.scope).toBe("test-scope");
    expect("items" in result).toBe(false);
    expect("notSubmittedIds" in result).toBe(false);
    expect("appliedIds" in result).toBe(false);
    expect(staleChecks).toEqual(["test-scope"]);
    // The fence guards ingestion, not the writes: both chunks still went out.
    expect(calls.length).toBe(2);
  });

  test("an ambiguous run for a stale owner also hands back nothing", async () => {
    const ids = makeIds(300);
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => ids.slice(0, MAX));
    const run = runBulkContentMutation(
      makeRequest({ ids, send, rereadScope: reread.rereadScope, isStale: () => true }),
    );

    await settleUntil(() => calls.length >= 1, "chunk 1 sent");
    calls[0].deferred.resolve(doneBody(calls[0].ids, allApplied));
    await settleUntil(() => calls.length >= 2, "chunk 2 sent");
    calls[1].deferred.reject(new Error("network gone"));

    const result = await run;
    const stale = expectStale(result);
    expect(stale.scope).toBe("test-scope");
    expect(reread.calls.length).toBe(1);
    expect("resolvedIds" in result).toBe(false);
    expect("items" in result).toBe(false);
  });

  test("refuses a malformed selection before any request is sent", () => {
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => []);
    expect(() => runBulkContentMutation(makeRequest({ ids: [], send, rereadScope: reread.rereadScope }))).toThrow(
      "empty selection",
    );
    expect(() => runBulkContentMutation(makeRequest({ ids: ["ok-1", "  "], send, rereadScope: reread.rereadScope }))).toThrow(
      "wire ID rules",
    );
    expect(() =>
      runBulkContentMutation(makeRequest({ ids: ["x".repeat(257)], send, rereadScope: reread.rereadScope })),
    ).toThrow("wire ID rules");
    expect(calls.length).toBe(0);
  });

  test("collapses a duplicated selection to one request and one outcome per unique ID", async () => {
    const ids = ["dup", "a", "dup", "b"];
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => []);
    const run = runBulkContentMutation(makeRequest({ ids, send, rereadScope: reread.rereadScope }));

    const result = expectCompleted(
      await driveAndCollect(run, calls, [["dup", "a", "b"]], (call) => doneBody(call.ids, allApplied)),
    );

    expect(calls[0].ids).toEqual(["dup", "a", "b"]);
    expect(result.items.map((item) => item.id)).toEqual(["dup", "a", "b"]);
    expect(result.counts.applied).toBe(3);
  });

  test("admits a new run for the same scope once the previous run settled", async () => {
    const idsA = makeIds(300);
    const { send, calls } = createParkedSend();
    const reread = createRecordedReread(async () => []);
    const first = runBulkContentMutation(makeRequest({ ids: idsA, send, rereadScope: reread.rereadScope }));
    await driveAndCollect(first, calls, [idsA.slice(0, MAX), idsA.slice(MAX)], (call) => doneBody(call.ids, allApplied));

    const idsB = makeIds(50, "next-");
    // Capture the log length BEFORE starting run 2: its first chunk fires
    // synchronously inside the call, so reading it afterwards would already
    // count run 2's own first send.
    const base = calls.length;
    const second = runBulkContentMutation(makeRequest({ ids: idsB, send, rereadScope: reread.rereadScope }));
    const result = expectCompleted(
      await driveAndCollect(second, calls, [idsB], (call) => doneBody(call.ids, allApplied), base),
    );

    expect(calls.length).toBe(3);
    expect(result.items.map((item) => item.id)).toEqual(idsB);
  });
});
