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
 *   2. measure the freed-space accounting (the same call the preview makes,
 *      on the same captured ids — what makes the preview equal the run's
 *      reported bytes),
 *   3. delete the trace rows,
 *   4. `reclaimChunksForTraces(ids)` (scoped reclamation — the global
 *      `sweepOrphanedChunks` stays boot-only maintenance, never a request
 *      primitive),
 *   5. the explicit, user-requested `VACUUM` (+ truncating checkpoint).
 *
 * The freed-space numbers read actual compressed bytes (the store's
 * `estimateCleanupBytes`: compressed skeletons as stored, chunk
 * `byte_size`) — never inflated text lengths. While trace-storage v2 is
 * repairing legacy refs, reclamation is deferred to that pass and the
 * preview claims NO immediate chunk recovery: those bytes are reported as
 * `deferredChunkBytes`, never inside `estimatedFreeableBytes`.
 */

import { vacuumDatabase, type StoreContainer, type TraceCleanupByteEstimate } from "@vibe-tavern/db";
import type { StorageTraceCleanupScope } from "@vibe-tavern/api-contracts";

// ─── Wire shapes ─────────────────────────────────────────────────────────────

/** The accounting both the preview and the run report. */
interface TraceCleanupAccounting {
	/** How many traces the scope resolves to (the run deletes exactly these). */
	readonly traceCount: number;
	/** The compressed bytes this cleanup and its VACUUM will release NOW —
	 *  trace rows + refs + solely-owned chunks, unless reclamation is
	 *  deferred (see below). An estimate in stored bytes, page-rounded only
	 *  by VACUUM itself. */
	readonly estimatedFreeableBytes: number;
	/** Chunk bytes NOT freed by this run because trace-storage v2 is still
	 *  repairing legacy refs — the conversion pass reclaims them instead.
	 *  Zero on a converted install. */
	readonly deferredChunkBytes: number;
}

export interface TraceCleanupPreviewAll extends TraceCleanupAccounting {
	readonly scope: "all";
}

export interface TraceCleanupPreviewOlderThan extends TraceCleanupAccounting {
	readonly scope: "olderThan";
	readonly olderThanDays: number;
}

/** The dry-run answer: what `scope` would delete and free, changing nothing. */
export type TraceCleanupPreview = TraceCleanupPreviewAll | TraceCleanupPreviewOlderThan;

export interface TraceCleanupResultAll extends TraceCleanupAccounting {
	readonly scope: "all";
	readonly deletedTraceCount: number;
	/** False when nothing died (an empty scope runs no VACUUM). */
	readonly vacuumed: boolean;
}

export interface TraceCleanupResultOlderThan extends TraceCleanupAccounting {
	readonly scope: "olderThan";
	readonly olderThanDays: number;
	readonly deletedTraceCount: number;
	readonly vacuumed: boolean;
}

/** The real run's answer: what was deleted, the bytes reported (the same
 *  accounting the preview computed on the same state), and whether the
 *  explicit VACUUM ran. */
export type TraceCleanupResult = TraceCleanupResultAll | TraceCleanupResultOlderThan;

export interface TraceCleanupDeps {
	readonly stores: StoreContainer;
	/** Clock for the older-than cutoff; defaults to the wall clock. */
	readonly now?: () => Date;
}

// ─── Scope resolution ────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/** Capture the scope's trace ids — step 1, BEFORE anything is removed. */
async function captureScopeIds(deps: TraceCleanupDeps, scope: StorageTraceCleanupScope): Promise<string[]> {
	if (scope.scope === "all") return deps.stores.traces.listAllTraceIds();
	const cutoff = new Date((deps.now ?? (() => new Date()))().getTime() - scope.olderThanDays * DAY_MS).toISOString();
	return deps.stores.traces.listTraceIdsBefore(cutoff);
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

/** The dry run: resolve the scope, measure, change nothing. */
export async function previewTraceCleanup(deps: TraceCleanupDeps, scope: StorageTraceCleanupScope): Promise<TraceCleanupPreview> {
	const ids = await captureScopeIds(deps, scope);
	const accounting = accountingOf(await deps.stores.traces.estimateCleanupBytes(ids), ids.length);
	return scope.scope === "all"
		? { scope: "all", ...accounting }
		: { scope: "olderThan", olderThanDays: scope.olderThanDays, ...accounting };
}

/** The real run: capture → measure → delete → reclaim → the explicit,
 *  user-requested VACUUM. An empty scope runs nothing at all (no delete, no
 *  VACUUM — there is no space to free) and answers zeros. */
export async function runTraceCleanup(deps: TraceCleanupDeps, scope: StorageTraceCleanupScope): Promise<TraceCleanupResult> {
	const ids = await captureScopeIds(deps, scope);
	const accounting = accountingOf(await deps.stores.traces.estimateCleanupBytes(ids), ids.length);
	const vacuumed = ids.length > 0;
	if (vacuumed) {
		await deps.stores.traces.deleteTracesByIds(ids);
		await deps.stores.traces.reclaimChunksForTraces(ids);
		vacuumDatabase(deps.stores.db);
	}
	return scope.scope === "all"
		? { scope: "all", ...accounting, deletedTraceCount: ids.length, vacuumed }
		: { scope: "olderThan", olderThanDays: scope.olderThanDays, ...accounting, deletedTraceCount: ids.length, vacuumed };
}
