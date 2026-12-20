import { and, eq, inArray, lt } from 'drizzle-orm';
import type { AppDb, DbTransaction } from '../db-connection.js';
import {
	openrouterCacheFingerprintKeys,
	openrouterCacheLatestObservations,
	openrouterCachePairObservations,
	type OpenRouterCacheFingerprintData,
} from '../db-schema.js';
import { resolveStoreRuntime, type StoreClock, type StoreRuntimeOptions } from '../persistence.js';

/** One comparable pair's persisted observation — the countable fact. */
export type OpenRouterCachePairObservationRow = typeof openrouterCachePairObservations.$inferSelect;
export type OpenRouterCachePairObservationInsert = typeof openrouterCachePairObservations.$inferInsert;

/** The latest settled observation of one branch — the pair-deciding facts plus
 *  the fingerprint hashes, ready to pair a post-restart request against. */
export type OpenRouterCacheLatestObservationRow = typeof openrouterCacheLatestObservations.$inferSelect;
export type OpenRouterCacheLatestObservationInsert = typeof openrouterCacheLatestObservations.$inferInsert;
export type { OpenRouterCacheFingerprintData };

/** How pruning trims one pool when it is written: rows older than the horizon
 *  go, then everything beyond the newest `maxRows` goes — oldest first, but a
 *  row whose elapsed band would fall below `minRowsPerBand` stays, so a flood
 *  of fast pairs cannot wash the slower bands out of the pool. The cap is
 *  honored in full whenever the per-band floors together fit under it; where
 *  they cannot, the floors win and the pool sits above the cap. `nowMs` is the
 *  write-time clock; every limit is the learner's policy, not the store's. */
export interface PrunePoolOptions {
	nowMs: number;
	horizonMs?: number;
	maxRows?: number;
	minRowsPerBand?: number;
}

/**
 * Persistence of the implicit-cache report's step 3: the comparable-pair
 * observations (one row per pair, counts derived from rows), the latest
 * settled observation of each branch (so a pair can span a restart), and the
 * fingerprint secret (persisted once, generated on first use).
 *
 * Idempotency contract: the pair row's primary key IS the pair id (the later
 * request's id), and recording is insert-or-ignore — first write wins — so a
 * replayed pair, in one run or across a restart, leaves the counts as they
 * were. All timestamps here are epoch ms, the arithmetic the gap and the
 * horizon run on (the ledger's ISO text is a different contract).
 */
export class OpenRouterCacheObservationStore {
	private readonly clock: StoreClock;

	constructor(private readonly db: AppDb | DbTransaction, options: StoreRuntimeOptions = {}) {
		this.clock = resolveStoreRuntime(options).clock;
	}

	// ─── Fingerprint secret ───────────────────────────────────────────────────

	/** The persisted HMAC secret for the prefix fingerprints, or `null` before
	 *  the first use generates it. */
	getFingerprintKey(): string | null {
		const row = this.db
			.select()
			.from(openrouterCacheFingerprintKeys)
			.where(eq(openrouterCacheFingerprintKeys.id, FINGERPRINT_KEY_ID))
			.get();
		return row?.secret ?? null;
	}

	/** Persist the secret once. Insert-or-ignore: the first write wins, so a
	 *  second caller's generation is discarded and comparability holds. */
	setFingerprintKey(secret: string): void {
		const now = this.clock.now();
		this.db
			.insert(openrouterCacheFingerprintKeys)
			.values({ id: FINGERPRINT_KEY_ID, secret, createdAt: now, updatedAt: now })
			.onConflictDoNothing()
			.run();
	}

	// ─── Pair observations ────────────────────────────────────────────────────

	/** Record one eligible pair. Idempotent by primary key: recording the same
	 *  pair twice changes nothing (the store-level half of the replay/backfill
	 *  contract; the learner owns when pruning runs). */
	recordPairObservation(row: OpenRouterCachePairObservationInsert): void {
		this.db.insert(openrouterCachePairObservations).values(row).onConflictDoNothing().run();
	}

	/** One pool's rows, oldest first — the raw facts the counts derive from. */
	listPoolObservations(poolKey: string): OpenRouterCachePairObservationRow[] {
		return this.db
			.select()
			.from(openrouterCachePairObservations)
			.where(eq(openrouterCachePairObservations.poolKey, poolKey))
			.orderBy(openrouterCachePairObservations.observedAt)
			.all();
	}

	/** One pair row by its pair id — the later request's id — or null when that request was
	 *  never the later member of an eligible pair. (The quota read model names a branch's pool
	 *  from the latest row's carried `lastPairPoolKey` instead: the row persists at every
	 *  settle, so its own request need not be a pair member.) */
	getPairObservation(requestId: string): OpenRouterCachePairObservationRow | null {
		return (
			this.db
				.select()
				.from(openrouterCachePairObservations)
				.where(eq(openrouterCachePairObservations.requestId, requestId))
				.get() ?? null
		);
	}

	/** Apply the pool's bounds when the pool is written: drop rows older than
	 *  the horizon, then trim to the newest `maxRows` — oldest go first (the
	 *  request id breaks observedAt ties so the trim is deterministic), but a
	 *  row whose elapsed band would fall below `minRowsPerBand` is skipped, so
	 *  the rare slow bands survive a flood of fast pairs. */
	prunePoolObservations(poolKey: string, options: PrunePoolOptions): void {
		if (options.horizonMs !== undefined) {
			this.db
				.delete(openrouterCachePairObservations)
				.where(
					and(
						eq(openrouterCachePairObservations.poolKey, poolKey),
						lt(openrouterCachePairObservations.observedAt, options.nowMs - options.horizonMs),
					),
				)
				.run();
		}
		if (options.maxRows !== undefined) {
			// The pool's rows oldest first; per-band counts walk beside the trim.
			const rows = this.db
				.select({ requestId: openrouterCachePairObservations.requestId, elapsedBand: openrouterCachePairObservations.elapsedBand })
				.from(openrouterCachePairObservations)
				.where(eq(openrouterCachePairObservations.poolKey, poolKey))
				.orderBy(openrouterCachePairObservations.observedAt, openrouterCachePairObservations.requestId)
				.all();
			const bandCounts = new Map<string, number>();
			for (const row of rows) bandCounts.set(row.elapsedBand, (bandCounts.get(row.elapsedBand) ?? 0) + 1);
			// Mark oldest-first deletions until the cap fits, skipping rows whose
			// band would fall below the share (their bands' rare observations are
			// what a window needs — the learner's policy, passed per write).
			const doomed: string[] = [];
			let remaining = rows.length;
			for (const row of rows) {
				if (remaining <= options.maxRows) break;
				const bandCount = bandCounts.get(row.elapsedBand) ?? 0;
				if (options.minRowsPerBand !== undefined && bandCount <= options.minRowsPerBand) continue;
				bandCounts.set(row.elapsedBand, bandCount - 1);
				doomed.push(row.requestId);
				remaining -= 1;
			}
			if (doomed.length > 0) {
				this.db
					.delete(openrouterCachePairObservations)
					.where(
						and(
							eq(openrouterCachePairObservations.poolKey, poolKey),
							inArray(openrouterCachePairObservations.requestId, doomed),
						),
					)
					.run();
			}
		}
	}

	// ─── Latest observation per branch ────────────────────────────────────────

	/** Replace a branch's latest observation. The caller owns recency (which
	 *  observation is the latest) — the row is keyed by branch, so an upsert
	 *  is the whole mechanism. */
	upsertLatestObservation(row: OpenRouterCacheLatestObservationInsert): void {
		const { branchId, ...columns } = row;
		this.db
			.insert(openrouterCacheLatestObservations)
			.values(row)
			.onConflictDoUpdate({
				target: openrouterCacheLatestObservations.branchId,
				set: columns,
			})
			.run();
	}

	getLatestObservation(branchId: string): OpenRouterCacheLatestObservationRow | null {
		return (
			this.db
				.select()
				.from(openrouterCacheLatestObservations)
				.where(eq(openrouterCacheLatestObservations.branchId, branchId))
				.get() ?? null
		);
	}

	/** Every branch's latest observation — the restore set a new process loads
	 *  at startup so the first request after a restart pairs with the last
	 *  observation before it. */
	listLatestObservations(): OpenRouterCacheLatestObservationRow[] {
		return this.db.select().from(openrouterCacheLatestObservations).all();
	}
}

/** The singleton row id of the fingerprint secret. */
const FINGERPRINT_KEY_ID = 'openrouter-prefix-fingerprint';
