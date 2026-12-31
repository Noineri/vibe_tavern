import {
  BULK_CONTENT_MAX_IDS,
  bulkContentIdSchema,
  bulkContentResponseSchema,
  type BulkContentCleanupWarning,
  type BulkContentConflictCode,
  type BulkContentCounts,
  type BulkContentItemResult,
  type BulkContentResponse,
} from "@vibe-tavern/api-contracts";
import { tallyBulkContentOutcomes } from "@vibe-tavern/domain";

/**
 * THE ONE BATCH RUNNER for every bulk content action in the web app
 * (BULK_CONTENT_ACTIONS_PLAN.md, Wave 1 unit BC-13; the wire family it speaks
 * is packages/api-contracts/src/schemas/bulk-content-schema.ts, unit BC-11).
 *
 * A host hands this module ONE frozen confirm and gets back a per-ID report.
 * Chunking, single flight and the ambiguous-outcome reread live HERE and only
 * here — no host may re-derive them. This module deliberately has no React,
 * no store access and no network code: every request travels through the
 * injected `send`, so the module needs neither the hono RPC client
 * (api/client.ts) nor `unwrapRpc` (api/unwrap.ts).
 *
 * ── WHAT A HOST PASSES (all captured at confirm time, never re-read here) ──
 *
 * `ids`  the frozen selection: ordered entity IDs exactly as the confirming
 *        view snapshotted them. Never expanded when new rows arrive — this
 *        module cannot re-read any list. Duplicated IDs collapse to their
 *        first occurrence; an EMPTY selection or an ID violating the wire ID
 *        rules (`bulkContentIdSchema` — the one derivation of the ID rules)
 *        THROWS before any request is sent: a host bug, fail loud.
 * `scope` an opaque scope/owner token the host builds from the endpoint
 *        scope and the owning view (e.g. "lorebook-entries:<bookId>:editor").
 *        Never parsed here: it keys single flight and is passed back verbatim
 *        to `isStale`.
 * `send` sends ONE chunk of at most `BULK_CONTENT_MAX_IDS` IDs and resolves
 *        with that chunk's wire body (`BulkContentResponse`). Build it on the
 *        hono RPC client (the apiFetch choke point in api/client.ts) plus
 *        `unwrapRpc` (api/unwrap.ts); parsing the body with
 *        `bulkContentResponseSchema` there is good practice but optional —
 *        THIS runner validates every body against that schema itself, so a
 *        host that skipped the parse cannot slip a malformed body through
 *        (a bare `fetch` to /api is still blocked by
 *        scripts/check-bare-api-fetch.ts). A send that REJECTS (network
 *        error, RpcError, lost response) stays the ambiguous outcome below:
 *        it must never swallow a transport failure and invent a body.
 * `rereadScope` used ONLY after an ambiguous outcome: handed the submitted
 *        IDs whose fate is unknown, resolves with the subset the reread could
 *        settle from the live scope (the rest stay unresolved, for an
 *        explicit user retry). A reread that itself fails leaves every handed
 *        ID unresolved — the run still terminates with a typed result.
 * `isStale` the stale-owner fence, mirroring the active-id re-check in
 *        stores/api-actions/character-actions.ts ("Only ingest if the user
 *        has not since switched chats"): handed the scope token captured at
 *        confirm time, compares it with the live one. Called ONCE, right
 *        before the result is handed back for ingestion. This is what keeps a
 *        selected row from targeting a different book or branch through
 *        navigation during a long run.
 *
 * ── WHAT THE HOST GETS: `BulkContentMutationResult` ────────────────────────
 *
 * "completed"  every chunk got a usable answer. `items` carries exactly one
 *              definitive record per input ID the wire answered, in input
 *              order, plus the derived per-outcome ID lists, per-applied-ID
 *              cleanup warnings and counts — read the buckets, never
 *              re-derive them. `conflict` is present iff a request-level
 *              conflict stopped the run (zero writes for that chunk); the
 *              IDs of that chunk and every later one ride `notSubmittedIds`.
 * "ambiguous"  a chunk failed without a trustworthy response: send
 *              rejected, a body that fails this runner's own
 *              `bulkContentResponseSchema` validation (an unknown status,
 *              a malformed item, a failed row without a reason, counts
 *              that disagree with the items), or a body violating the
 *              per-chunk request/response ID-set equality this runner
 *              re-asserts (Zod cannot check equality across two
 *              documents). The run STOPPED; it never retries on its own,
 *              because an unapproved retry could repeat a write that
 *              already landed.
 *              `rereadScope` ran ONCE: `resolvedIds` are settled (the live
 *              scope is their truth), `unresolvedIds` are unknown, and every
 *              later chunk rides `notSubmittedIds`.
 * "busy"       a run is already in flight for this scope with a DIFFERENT
 *              selection; nothing was sent. The same selection re-confirmed
 *              JOINS the running promise instead — a double click must not
 *              delete twice or interleave (the module-level Map-of-promises
 *              idiom of hooks/use-active-regex-presets.ts). A joined confirm
 *              observes the original run; its own callbacks are not consulted.
 * "stale"      the owning view moved on during the run. Carries NO
 *              ingestible data on purpose: drop it and refetch the live scope.
 *
 * ── WHAT THE HOST MUST DO PER TERMINAL STATE ──────────────────────────────
 *
 * completed    ingest the tally into the owning view (drop applied and
 *              already-absent rows, surface failed rows by reason code,
 *              surface cleanup warnings), then clear the selection. With
 *              `conflict` set: keep `notSubmittedIds` selected for an
 *              EXPLICIT user retry — never auto-retry.
 * ambiguous    ingest the definitive `items`, show `resolvedIds` as settled
 *              by the reread, and leave `unresolvedIds` + `notSubmittedIds`
 *              as the remaining rows the user retries explicitly. Never
 *              claim an all-or-nothing transaction across chunks.
 * busy         the confirm did not start a run; tell the user an action is
 *              already running in this scope. The selection stays frozen.
 * stale        discard; nothing here may be applied anywhere. Refetch the
 *              live scope when the view next needs it.
 * (rejection)  a malformed selection — host bug, nothing was sent. Fix the
 *              caller; do not surface it as a user-facing bulk failure.
 *
 * Sequencing: chunks go out strictly one after another (each send is awaited
 * before the next chunk is built — never one request per row, never parallel
 * chunks), so the server's admission stays predictable and stopping after
 * one bad chunk means something. No timeout, abort or retry logic lives here:
 * hosts that need them wire them into `send`.
 */

/** Opaque to this module: the host builds it, the runner never parses it. */
export type BulkContentScopeToken = string;

/**
 * Sends ONE chunk of at most `BULK_CONTENT_MAX_IDS` IDs and resolves with
 * that chunk's wire body. Rejects on any transport failure — a rejection is
 * the ambiguous outcome, never a fabricated body. The declared return type is
 * a claim, not a guarantee: the runner re-validates every body against
 * `bulkContentResponseSchema`, so the claim is enforced at runtime.
 */
export type BulkContentSendFn = (chunkIds: readonly string[]) => Promise<BulkContentResponse>;

/**
 * Called ONLY after an ambiguous chunk: handed the submitted IDs whose fate
 * is unknown, resolves with the subset the reread settled. Rejecting (the
 * reread failed too) leaves every handed ID unresolved.
 */
export type BulkContentRereadScopeFn = (submittedIds: readonly string[]) => Promise<readonly string[]>;

/**
 * The stale-owner fence: handed the scope token captured at confirm time,
 * returns whether the live owner has since moved on.
 */
export type BulkContentStaleCheckFn = (capturedScope: BulkContentScopeToken) => boolean;

/** Everything one confirm captured — read once at entry, never re-read. */
export interface BulkContentMutationRequest {
  ids: readonly string[];
  scope: BulkContentScopeToken;
  send: BulkContentSendFn;
  rereadScope: BulkContentRereadScopeFn;
  isStale: BulkContentStaleCheckFn;
}

/**
 * The definitive part of a run's report: one record per input ID the wire
 * answered, in input order, plus every bucket a host renders. Derived ONCE
 * here (the shared-data-source rule): hosts read these fields and never
 * re-tally.
 */
export interface BulkContentTally {
  /** One definitive record per answered input ID, in input order. */
  items: readonly BulkContentItemResult[];
  /** Input-ordered ID lists per outcome. */
  appliedIds: readonly string[];
  unchangedIds: readonly string[];
  alreadyAbsentIds: readonly string[];
  failedIds: readonly string[];
  /** Cleanup warnings per applied ID — only IDs with ≥1 warning are keys. */
  warningsById: ReadonlyMap<string, readonly BulkContentCleanupWarning[]>;
  /** Per-outcome counts matching `items` (the domain counts shape —
   *  tallied by the domain's `tallyBulkContentOutcomes`, BC-14). */
  counts: BulkContentCounts;
}

export interface BulkContentCompletedResult extends BulkContentTally {
  status: "completed";
  /**
   * Present iff a request-level conflict stopped the run (zero writes for
   * that chunk); that chunk and every later one ride `notSubmittedIds`.
   */
  conflict?: { code: BulkContentConflictCode; detail?: string };
  /** Input-ordered IDs no request of this run ever carried. */
  notSubmittedIds: readonly string[];
}

export interface BulkContentAmbiguousResult extends BulkContentTally {
  status: "ambiguous";
  /** Submitted IDs the one reread settled — the live scope is their truth. */
  resolvedIds: readonly string[];
  /** Submitted IDs whose fate is unknown: the user retries explicitly. */
  unresolvedIds: readonly string[];
  /** Chunks after the ambiguous one — never submitted by this run. */
  notSubmittedIds: readonly string[];
}

/** A different selection confirmed while a run is in flight for this scope. */
export interface BulkContentBusyResult {
  status: "busy";
  scope: BulkContentScopeToken;
}

/**
 * The owning view moved on: NO ingestible data rides this arm on purpose —
 * the host must drop the whole run and refetch the live scope.
 */
export interface BulkContentStaleResult {
  status: "stale";
  scope: BulkContentScopeToken;
}

export type BulkContentMutationResult =
  | BulkContentCompletedResult
  | BulkContentAmbiguousResult
  | BulkContentBusyResult
  | BulkContentStaleResult;

/** In-flight dedupe, keyed by the opaque scope token. */
interface InflightRun {
  ids: readonly string[];
  run: Promise<BulkContentMutationResult>;
}
const inflightRuns = new Map<BulkContentScopeToken, InflightRun>();

/** Shared reference-stable empty (hosts may bail out on identity). */
const NO_IDS: readonly string[] = [];

/**
 * Door check before ANY request: a non-empty list of wire-valid IDs
 * (`bulkContentIdSchema` — the ONE derivation of the ID rules, reused rather
 * than re-implemented). Duplicates collapse to their first occurrence, which
 * keeps the per-ID tally well defined without punishing a host that hands a
 * repeated ID. A violated rule or an empty list throws: a host bug, and
 * nothing is sent.
 */
function freezeSelection(ids: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const frozen: string[] = [];
  for (const id of ids) {
    if (!bulkContentIdSchema.safeParse(id).success) {
      throw new Error(`bulk-content-mutation: selection ID violates the wire ID rules: ${JSON.stringify(id)}`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      frozen.push(id);
    }
  }
  if (frozen.length === 0) {
    throw new Error("bulk-content-mutation: refusing an empty selection — nothing would be sent");
  }
  return frozen;
}

/** Identity or element-wise equality — the join test for a duplicate confirm. */
function sameSelection(a: readonly string[], b: readonly string[]): boolean {
  return a === b || (a.length === b.length && a.every((id, index) => id === b[index]));
}

/** Derive the report buckets ONCE; every list preserves input ID order. The
 *  counts are the domain tally (`tallyBulkContentOutcomes`, BC-14) — never
 *  re-derived here; only the per-outcome ID lists and the warnings map are
 *  this module's own report shape. */
function buildTally(items: readonly BulkContentItemResult[]): BulkContentTally {
  const appliedIds: string[] = [];
  const unchangedIds: string[] = [];
  const alreadyAbsentIds: string[] = [];
  const failedIds: string[] = [];
  const warningsById = new Map<string, readonly BulkContentCleanupWarning[]>();
  const counts: BulkContentCounts = tallyBulkContentOutcomes(items);
  for (const item of items) {
    switch (item.outcome) {
      case "applied":
        appliedIds.push(item.id);
        if (item.warnings !== undefined) warningsById.set(item.id, item.warnings);
        break;
      case "unchanged":
        unchangedIds.push(item.id);
        break;
      case "already-absent":
        alreadyAbsentIds.push(item.id);
        break;
      case "failed":
        failedIds.push(item.id);
        break;
    }
  }
  return { items, appliedIds, unchangedIds, alreadyAbsentIds, failedIds, warningsById, counts };
}

/**
 * The stale-owner fence at hand-back: the captured scope is compared with
 * the live one ONCE, and a stale run carries no data to apply — the host must
 * refetch the live scope instead of ingesting a capture that outlived its
 * view. Runs after the ambiguous reread too (the reread is a host-side
 * refetch, not ingestion — same shape as character-actions.ts, which fetches
 * first and gates only the ingest).
 */
function gateStale(
  request: BulkContentMutationRequest,
  fresh: () => Exclude<BulkContentMutationResult, BulkContentBusyResult | BulkContentStaleResult>,
): BulkContentMutationResult {
  if (request.isStale(request.scope)) return { status: "stale", scope: request.scope };
  return fresh();
}

/**
 * The terminal state for a chunk that failed without a usable response.
 * STOP — no retry of our own. Hand the chunk's submitted IDs to ONE
 * `rereadScope` call and split them: resolved (the reread settled their fate)
 * vs unresolved (unknown). The reread's own failure degrades to "everything
 * unresolved" — the run must still end in a typed result, not a rejection.
 * Foreign IDs the reread may name are ignored: only submitted IDs classify.
 */
async function finishAmbiguousRun(
  request: BulkContentMutationRequest,
  items: readonly BulkContentItemResult[],
  ambiguousChunkIds: readonly string[],
  laterIds: readonly string[],
): Promise<BulkContentMutationResult> {
  let resolvedIds: readonly string[] = NO_IDS;
  try {
    resolvedIds = await request.rereadScope(ambiguousChunkIds);
  } catch {
    resolvedIds = NO_IDS;
  }
  const resolvedSet = new Set(resolvedIds);
  const resolved = ambiguousChunkIds.filter((id) => resolvedSet.has(id));
  const unresolved = ambiguousChunkIds.filter((id) => !resolvedSet.has(id));
  return gateStale(request, () => ({
    status: "ambiguous",
    ...buildTally(items),
    resolvedIds: resolved,
    unresolvedIds: unresolved,
    notSubmittedIds: laterIds,
  }));
}

/**
 * The run itself. Chunks are bounded by `BULK_CONTENT_MAX_IDS` and go out
 * strictly one after another: each send is awaited before the next chunk is
 * built, so a request-level conflict or an ambiguous chunk stops everything
 * behind it.
 */
async function executeRun(
  request: BulkContentMutationRequest,
  frozenIds: readonly string[],
): Promise<BulkContentMutationResult> {
  try {
    const items: BulkContentItemResult[] = [];
    for (let offset = 0; offset < frozenIds.length; offset += BULK_CONTENT_MAX_IDS) {
      const chunkIds = frozenIds.slice(offset, offset + BULK_CONTENT_MAX_IDS);
      let response: BulkContentResponse;
      try {
        response = await request.send(chunkIds);
      } catch {
        // No usable response (network error, lost response). STOP: never
        // retry on our own — an unapproved retry could repeat a write that
        // already landed. The one reread decides what is safe to report.
        return await finishAmbiguousRun(request, items, chunkIds, frozenIds.slice(offset + chunkIds.length));
      }
      // The response net: EVERY body is validated against the wire schema
      // here, not trusted from the host's parse (the declared
      // `BulkContentResponse` type is a claim — a host that skipped the
      // parse can hand back anything at runtime). A body an envelope-shape
      // check would have accepted — a well-formed envelope with a malformed
      // item, a failed row without a reason, counts that disagree with the
      // items — would land in `items` and be counted in NO bucket, so the
      // host's tally would under-report; a failed parse is therefore exactly
      // as unusable as a rejected send → the same ambiguous path.
      const parsed = bulkContentResponseSchema.safeParse(response);
      if (!parsed.success) {
        return await finishAmbiguousRun(request, items, chunkIds, frozenIds.slice(offset + chunkIds.length));
      }
      const body = parsed.data;
      if (body.status === "conflict") {
        // Request-level conflict: zero writes for this chunk. Stop the run;
        // this chunk and every later one were never submitted by this run.
        const conflict: BulkContentCompletedResult["conflict"] =
          body.detail !== undefined
            ? { code: body.conflict, detail: body.detail }
            : { code: body.conflict };
        return gateStale(request, () => ({
          status: "completed",
          ...buildTally(items),
          conflict,
          notSubmittedIds: frozenIds.slice(offset),
        }));
      }
      // The per-chunk one-outcome-per-ID re-assertion the contract assigns to
      // this runner (bulk-content-schema.ts module header): the response ID
      // set must equal the REQUEST's chunk set — Zod parses one document per
      // call and cannot check equality across two. A violating body is
      // untrustworthy per ID, so the whole chunk goes ambiguous (writes may
      // have landed; the reread settles what it can).
      const itemsById = new Map<string, BulkContentItemResult>();
      for (const item of body.result.results) itemsById.set(item.id, item);
      const missing = chunkIds.filter((id) => !itemsById.has(id));
      if (itemsById.size !== chunkIds.length || missing.length > 0) {
        return await finishAmbiguousRun(request, items, chunkIds, frozenIds.slice(offset + chunkIds.length));
      }
      for (const id of chunkIds) {
        const item = itemsById.get(id);
        // Guarded by the set assertion above; the undefined check keeps the
        // type honest without a non-null assertion.
        if (item !== undefined) items.push(item);
      }
    }
    return gateStale(request, () => ({
      status: "completed",
      ...buildTally(items),
      notSubmittedIds: NO_IDS,
    }));
  } finally {
    // Release the single-flight lane for this scope. Identity-guarded: a
    // later run for the same scope can only register after this entry is
    // gone, so the guard is belt-and-braces against re-entry refactors.
    const current = inflightRuns.get(request.scope);
    if (current !== undefined && current.ids === frozenIds) {
      inflightRuns.delete(request.scope);
    }
  }
}

/**
 * Run one confirmed bulk action. NOT an `async` function on purpose: the
 * in-flight promise is passed through by identity, so a duplicate confirm of
 * the same scope+selection receives the very promise the running confirm
 * holds (the strongest observable form of "joins the running one").
 */
export function runBulkContentMutation(request: BulkContentMutationRequest): Promise<BulkContentMutationResult> {
  const frozenIds = freezeSelection(request.ids);
  const existing = inflightRuns.get(request.scope);
  if (existing !== undefined && sameSelection(existing.ids, frozenIds)) {
    // Duplicate confirm of the same frozen selection: join. The joiner's own
    // send/rereadScope/isStale are NOT consulted — the original run's capture
    // decides, and a double click observes exactly one run.
    return existing.run;
  }
  if (existing !== undefined) {
    // Same scope, different selection: refuse — never interleave two runs.
    return Promise.resolve({ status: "busy", scope: request.scope });
  }
  const run = executeRun(request, frozenIds);
  inflightRuns.set(request.scope, { ids: frozenIds, run });
  return run;
}
