/**
 * Trace cleanup (DATA_BACKUP_RESTORE_PLAN wave 6, BR-9) — the domain behind
 * the cleanup routes: a dry-run preview of the space to be freed, and the
 * real run that deletes prompt traces on the user's EXPLICIT request.
 *
 * There is no automatic cleanup here, and nothing in this module ever
 * deletes a chat, a message, or anything but traces: the scope resolves to
 * trace ids through the store's retention listings, and the run follows the
 * plan's documented order —
 *
 *   1. capture the affected ids (BEFORE anything is removed),
 *   2. verify the confirmation against the captured set (RV-14): the run's
 *      `previewToken` must be the digest of exactly the scope's current id
 *      set — the set the user's preview showed. A trace saved (or removed
 *      by other means) between the preview and the confirmation changes the
 *      digest and the run refuses with the stable reason `preview_stale`
 *      BEFORE deleting anything; the client refreshes the preview and the
 *      user confirms again. This is what keeps "only confirmed traces are
 *      deleted" true under a concurrent save.
 *   3. measure the freed-space accounting (the same call the preview makes,
 *      on the same captured ids — what makes the preview equal the run's
 *      reported bytes),
 *   4. delete the trace rows,
 *   5. `reclaimChunksForTraces(ids)` (scoped reclamation — the global
 *      `sweepOrphanedChunks` stays boot-only maintenance, never a request
 *      primitive; OF-2: its outcome — bytes actually freed, a failure mark —
 *      is what prices the answer, so a reclamation that lost a part is never
 *      counted as freed),
 *   6. the explicit, user-requested `VACUUM` (+ truncating checkpoint).
 *      Blocking by design. The deletion is ALREADY committed when it runs,
 *      so its outcome is reported as the three-way `compaction` status
 *      (RV-14): `vacuumed`, or `failed` with the error — a committed
 *      deletion is never reported as though nothing changed.
 *
 * The freed-space numbers read actual compressed bytes (the store's
 * `estimateCleanupBytes`: compressed skeletons as stored, chunk
 * `byte_size`) — never inflated text lengths. While trace-storage v2 is
 * repairing legacy refs, reclamation is deferred to that pass and the
 * preview claims NO immediate chunk recovery: those bytes are reported as
 * `deferredChunkBytes`, never inside `estimatedFreeableBytes`. And the run
 * reports what it truly freed (OF-2, owner decision 2026-12-13): its
 * `estimatedFreeableBytes` is priced from the reclamation's own outcome —
 * bytes whose reclamation failed are not counted — with the mark in
 * `chunkReclaimFailed`.
 */

import { vacuumDatabase, type StoreContainer, type TraceCleanupByteEstimate } from "@vibe-tavern/db";
import {
	type StorageTraceCleanupRunRequest,
	type StorageTraceCleanupScope,
} from "@vibe-tavern/api-contracts";
import { conflict, validation } from "../../shared/errors.js";

// ─── Wire shapes ─────────────────────────────────────────────────────────────

/** The accounting both the preview and the run report. */
interface TraceCleanupAccounting {
	/** How many traces the scope resolves to (the run deletes exactly these). */
	readonly traceCount: number;
	/** The compressed bytes this cleanup and its VACUUM will release NOW —
	 *  trace rows + refs + solely-owned chunks, unless reclamation is
	 *  deferred (see below). An estimate in stored bytes, page-rounded only
	 *  by VACUUM itself. The PREVIEW's number is the estimate; the RUN's
	 *  number is what the run actually released (see
	 *  {@link TraceCleanupRunAccounting}). Still the deleted rows' bytes when
	 *  the compaction failed — the compaction status carries that truth
	 *  separately. */
	readonly estimatedFreeableBytes: number;
	/** Chunk bytes NOT freed by this run because trace-storage v2 is still
	 *  repairing legacy refs — the conversion pass reclaims them instead.
	 *  Zero on a converted install. */
	readonly deferredChunkBytes: number;
}

/** The run's accounting on top of the preview's numbers (OF-2, owner
 *  decision 2026-12-13): the freed number is what the run REALLY released —
 *  the dying rows, the dying refs only when the reclamation removed them,
 *  and only the chunk bytes the reclamation actually deleted — and a
 *  reclamation that lost a part is named, never silent. */
interface TraceCleanupRunAccounting extends TraceCleanupAccounting {
	/** True when the scoped reclamation failed for a part of the chunks: the
	 *  freed number above carries only the bytes that really died, and the
	 *  boot sweep reclaims the remainder at the next start. Never true in the
	 *  conversion's deferred window — the reclamation is deliberately left to
	 *  that pass, a deferral, not a failure. */
	readonly chunkReclaimFailed: boolean;
}

/** The confirmation's stable handle: the digest of the previewed set. */
export type TraceCleanupToken = string;

/** The explicit compaction's outcome (RV-14): the deletion commits before
 *  the blocking VACUUM, so the result must say which of the three happened. */
export type TraceCleanupCompaction =
	/** VACUUM + truncating checkpoint ran over the container's connection. */
	| { readonly status: "vacuumed" }
	/** The deletion is committed, but the compaction threw — the space is
	 *  not freed yet; `error` carries the failure's message. */
	| { readonly status: "failed"; readonly error: string }
	/** An empty scope ran nothing (no delete, no VACUUM). */
	| { readonly status: "skipped" };

export interface TraceCleanupPreviewAll extends TraceCleanupAccounting {
	readonly scope: "all";
	/** The digest of the previewed set — pass it back as the run's
	 *  `previewToken` to confirm THIS set. */
	readonly previewToken: TraceCleanupToken;
}

export interface TraceCleanupPreviewOlderThan extends TraceCleanupAccounting {
	readonly scope: "olderThan";
	readonly olderThanDays: number;
	readonly previewToken: TraceCleanupToken;
}

/** The dry-run answer: what `scope` would delete and free, changing nothing. */
export type TraceCleanupPreview = TraceCleanupPreviewAll | TraceCleanupPreviewOlderThan;

export interface TraceCleanupResultAll extends TraceCleanupRunAccounting {
	readonly scope: "all";
	readonly deletedTraceCount: number;
	readonly compaction: TraceCleanupCompaction;
}

export interface TraceCleanupResultOlderThan extends TraceCleanupRunAccounting {
	readonly scope: "olderThan";
	readonly olderThanDays: number;
	readonly deletedTraceCount: number;
	readonly compaction: TraceCleanupCompaction;
}

/** The real run's answer: what was deleted (exactly the confirmed set), the
 *  bytes reported (the same accounting the preview computed on the same
 *  state), and the compaction's three-way outcome. */
export type TraceCleanupResult = TraceCleanupResultAll | TraceCleanupResultOlderThan;

/** The run's input: the confirmed scope plus the preview's token. */
export type TraceCleanupRunRequest = StorageTraceCleanupRunRequest;

export interface TraceCleanupDeps {
	readonly stores: StoreContainer;
	/** Clock for the older-than cutoff; defaults to the wall clock. */
	readonly now?: () => Date;
	/** The compaction seam (RV-14): defaults to the real, blocking
	 *  `vacuumDatabase` over the container's connection; tests inject a
	 *  failing replacement to pin the `compaction: failed` reporting. */
	readonly vacuum?: () => void;
}

// ─── Scope resolution ────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/** Capture the scope's trace ids — step 1, BEFORE anything is removed. */
async function captureScopeIds(deps: TraceCleanupDeps, scope: StorageTraceCleanupScope): Promise<string[]> {
	if (scope.scope === "all") return deps.stores.traces.listAllTraceIds();
	const cutoffMs = (deps.now ?? (() => new Date()))().getTime() - scope.olderThanDays * DAY_MS;
	const cutoff = new Date(cutoffMs);
	// The schema bounds `olderThanDays` (STORAGE_TRACE_CLEANUP_MAX_DAYS), but
	// this function is the domain's own door: refuse an out-of-range day
	// count here too, so no caller can ever turn the cutoff into an
	// `Invalid Date` (the review's one-billion-days reproduction).
	if (Number.isNaN(cutoff.getTime())) {
		throw validation("olderThanDays is out of the representable date range.", {
			reason: "older_than_days_out_of_range",
			olderThanDays: scope.olderThanDays,
		});
	}
	return deps.stores.traces.listTraceIdsBefore(cutoff.toISOString());
}

/** The confirmation token: the digest of the scope's resolved id set,
 *  order-independent (sorted) and collision-free (SHA-256 over the newline-
 *  terminated ids — no concatenation ambiguity between different sets).
 *  Equal tokens mean the re-resolved set IS the previewed set, which is what
 *  lets the run delete by re-resolution while deleting exactly the confirmed
 *  set. */
function scopeToken(ids: readonly string[]): TraceCleanupToken {
	const hasher = new Bun.CryptoHasher("sha256");
	for (const id of [...ids].sort()) hasher.update(`${id}\n`);
	return hasher.digest("hex");
}

/** The user-facing accounting over the store's four measured numbers: chunk
 *  bytes count toward the immediate claim ONLY when reclamation is not
 *  deferred — the preview never claims immediate chunk recovery while the
 *  trace-storage v2 pass is repairing legacy refs. */
function accountingOf(estimate: TraceCleanupByteEstimate, traceCount: number): TraceCleanupAccounting {
	const deferredChunkBytes = estimate.chunkReclaimDeferred ? estimate.reclaimableChunkBytes : 0;
	return {
		traceCount,
		estimatedFreeableBytes: estimate.traceRowBytes + estimate.traceRefBytes + estimate.reclaimableChunkBytes - deferredChunkBytes,
		deferredChunkBytes,
	};
}

// ─── Operations ──────────────────────────────────────────────────────────────

/** The dry run: resolve the scope, measure, change nothing. The token binds
 *  the confirmation to exactly this resolved set. */
export async function previewTraceCleanup(deps: TraceCleanupDeps, scope: StorageTraceCleanupScope): Promise<TraceCleanupPreview> {
	const ids = await captureScopeIds(deps, scope);
	const accounting = accountingOf(await deps.stores.traces.estimateCleanupBytes(ids), ids.length);
	const previewToken = scopeToken(ids);
	return scope.scope === "all"
		? { scope: "all", ...accounting, previewToken }
		: { scope: "olderThan", olderThanDays: scope.olderThanDays, ...accounting, previewToken };
}

/** The real run: capture → verify the confirmation → measure → delete →
 *  reclaim → the explicit, user-requested VACUUM. A token that no longer
 *  matches the resolved set refuses with `preview_stale` BEFORE anything is
 *  deleted (refresh the preview, confirm again). An empty scope runs
 *  nothing at all (no delete, no VACUUM — there is no space to free) and
 *  answers zeros with `compaction: skipped`. A VACUUM failure does NOT
 *  undo the committed deletion and is reported as `compaction: failed`
 *  with its error — never as though nothing changed. OF-2 (owner decision
 *  2026-12-13): the freed number is what the run REALLY released, priced
 *  from the reclamation's own outcome — a reclamation that lost a part is
 *  reported as `chunkReclaimFailed` with only the really-freed bytes
 *  counted, never the preview's plan. */
export async function runTraceCleanup(deps: TraceCleanupDeps, request: TraceCleanupRunRequest): Promise<TraceCleanupResult> {
	const scope = request.scope;
	const ids = await captureScopeIds(deps, scope);
	const token = scopeToken(ids);
	if (token !== request.previewToken) {
		throw conflict("The confirmed trace set no longer matches the preview. Refresh the preview and confirm again.", {
			reason: "preview_stale",
		});
	}
	const estimate = await deps.stores.traces.estimateCleanupBytes(ids);
	const accounting = accountingOf(estimate, ids.length);
	let compaction: TraceCleanupCompaction = { status: "skipped" };
	// The run's freed bytes (OF-2): the preview's estimate only until the
	// reclamation's own outcome re-prices them below.
	let freedBytes = accounting.estimatedFreeableBytes;
	let chunkReclaimFailed = false;
	if (ids.length > 0) {
		await deps.stores.traces.deleteTracesByIds(ids);
		const reclaim = await deps.stores.traces.reclaimChunksForTraces(ids);
		if (!estimate.chunkReclaimDeferred) {
			// The honest price: the rows always died (the delete committed
			// above), the dying refs only when the reclamation removed them,
			// and only the chunk bytes it actually deleted. In the deferred
			// window the answer keeps the preview's numbers — leaving the
			// reclamation to the conversion pass is a deferral, never a
			// failure, so no mark is raised there.
			freedBytes = estimate.traceRowBytes + (reclaim.refsRemoved ? estimate.traceRefBytes : 0) + reclaim.freedChunkBytes;
			chunkReclaimFailed = reclaim.failed;
		}
		try {
			(deps.vacuum ?? (() => vacuumDatabase(deps.stores.db)))();
			compaction = { status: "vacuumed" };
		} catch (error: unknown) {
			// The deletion committed before the blocking compaction — the answer
			// names both facts (RV-14), it does not fail as though nothing
			// changed, and it does not retry (a failed VACUUM is disk or lock
			// state, not a transient hiccup the run can clear).
			compaction = { status: "failed", error: error instanceof Error ? error.message : String(error) };
		}
	}
	return scope.scope === "all"
		? { scope: "all", traceCount: accounting.traceCount, estimatedFreeableBytes: freedBytes, deferredChunkBytes: accounting.deferredChunkBytes, chunkReclaimFailed, deletedTraceCount: ids.length, compaction }
		: { scope: "olderThan", olderThanDays: scope.olderThanDays, traceCount: accounting.traceCount, estimatedFreeableBytes: freedBytes, deferredChunkBytes: accounting.deferredChunkBytes, chunkReclaimFailed, deletedTraceCount: ids.length, compaction };
}
