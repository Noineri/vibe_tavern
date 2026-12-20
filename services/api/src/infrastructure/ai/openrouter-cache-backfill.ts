/**
 * OB step 3b — the once-at-startup backfill of the comparable-pair cache
 * observations from existing local history (IMPLICIT_CACHE_HIT_WINDOW_REPORT,
 * Fix step 3's closing sentences: "Backfill once from existing local history
 * only where request identity, prefix and receipt are verifiable; missing
 * evidence stays unknown. Replays and backfills must be idempotent.").
 *
 * The live path pairs a dispatch with its receipt in memory (the step-1
 * collector). History keeps the two halves in different tables: the prompt
 * trace holds the request — its finalPayload is the payload the pass hashes —
 * and its provider-response steps can carry OpenRouter's response id, while
 * the openrouter_requests ledger row holds the receipt facts whose
 * `generationId` IS that response id. A historical pair is recorded only when
 * BOTH of its requests verify:
 *   - the trace has a final request payload (a `messages` array to hash),
 *   - the trace and the row join by an EXACT response id that pins the id to
 *     exactly one trace and one row (an id two traces claim, or two rows —
 *     the unique index makes the row side unreachable in a healthy database,
 *     the check stays as the belt — is doubt),
 *   - the row carries a receipt with usage (`inputTokens` and
 *     `cacheReadTokens`; only an ok response reaches the receipt path at all
 *     — the guard at the top of openrouter-observation.ts — so a row with
 *     usage proves `ok: true`, while a failed request settles without either
 *     field),
 *   - the model facts agree wherever two records both carry one (the payload's
 *     `model` key against the trace's `model` column; the trace column against
 *     the row's settle-written `cacheModel` when it has one — the ledger row
 *     of an implicit route otherwise carries no model, which is why the trace
 *     column is the observation's model fact),
 *   - and the times agree: the trace's save stamp must postdate both the row's
 *     dispatch stamp and its first-response stamp, and the row's dispatch must
 *     fall inside the trace's latency window [createdAt − latencyMs,
 *     createdAt]. A trace and a row that contradict each other about when the
 *     request happened cannot prove they describe the SAME request.
 * Any doubt — a missing field, a trace whose steps carry no response id, a
 * same-millisecond tie the ledger stamps cannot order — leaves the pair
 * unknown: nothing is recorded through it.
 *
 * The same derivations, never a second one: the fingerprints come from step
 * 1's `fingerprintOpenRouterRequest` under the PERSISTED secret (the learner's
 * `ensureFingerprintKey` — the same key the live collector hashes with), the
 * verdict from step 2's `decideOpenRouterPair`, and the recording through
 * step 3's `learner.recordPair`, idempotent by pair id (insert-or-ignore), so
 * a replayed or repeated pass leaves the counts as they were. No text leaves
 * the traces: payloads are read only to hash them — hashes, numbers and ids
 * are all that is kept (the step-3 rows are anonymous per-pool statistics).
 *
 * Semantics matched to the live collector where history can prove them:
 *   - a pair is two CONSECUTIVE verified requests of one chat and branch —
 *     and consecutive only when NO other ledger row of that chat and branch
 *     (a warm read, a failed or unverifiable request, a row whose sentAt
 *     cannot be parsed) sits between them: the live collector would have
 *     paired the later request with that intervening one, so a pair recorded
 *     across it would teach a gap the live counts never saw; a row whose
 *     stamp cannot be parsed sits at an unknowable place in the branch's
 *     order and blocks for exactly that reason — any doubt leaves the pair
 *     unknown;
 *   - two verified requests sharing one millisecond of `sentAt` stay
 *     unpaired — the ledger's millisecond stamps cannot say which dispatched
 *     first (the collector's sequence order is not recoverable from history);
 *   - the completion stamp history cannot recover exactly: the collector's
 *     `completedAt` is its settle-time clock and the ledger's
 *     `firstResponseAt` is explicitly NOT the completion (rule 3 of the
 *     step-2 decision refuses it as a gap start). The trace's save stamp —
 *     the earliest stored clock mark that postdates the completion — stands
 *     in; named as the agent's reading for the supervisor to overrule. It can
 *     only overstate the previous completion, which understates the gap and
 *     refuses more pairs — the safe direction.
 *
 * Mechanics (the token-count-backfill discipline, same file pattern):
 * - Time-sliced: the injected clock is consulted after every trace; once
 *   15 ms of work have accumulated the pass yields through setTimeout(0) so
 *   requests interleave, and at most {@link OPENROUTER_CACHE_BACKFILL_TRACES_PER_SLICE}
 *   traces are processed between yields even when each is fast — startup
 *   never waits on this pass (named maximum of traces per slice).
 * - Once: the `app_data_migrations` marker (`openrouter-cache-backfill-v1`)
 *   is written only after the pass has gone through the history; a boot with
 *   the marker skips the scan entirely, and a crash before it reruns the
 *   pass, which is idempotent by pair id.
 * - Bounded: the walk is scoped to the learner's ageing horizon
 *   (OPENROUTER_CACHE_HORIZON_DAYS — one source) — the pool's own bounds
 *   prune any older pair on the first write, so scanning further back would
 *   only record rows the store deletes again.
 * - Offline: no network call, no credential, no paid request — the pass
 *   reads local tables only.
 * - Per-branch failures are logged and skipped, never fatal: one corrupt
 *   branch (unreadable trace JSON) must not block the marker forever — its
 *   pairs stay unknown, exactly like the live path's unseen history, while
 *   the chat's OTHER branches still record (the isolation is per branch: the
 *   catch sits inside the branch loop, and failedBranchIds holds branch ids).
 *   The branch LISTING is guarded per chat beside that (the final fix unit's
 *   finding: the listing sat in the loop header outside any try, so one chat
 *   whose listing threw aborted the whole pass with no marker and every boot
 *   retried it) — a failed listing logs under the chat id, failedChatIds
 *   holds the chat, and the pass goes on to the other chats.
 */

import type { OpenRouterCacheEligiblePair } from "../../domain/chat/openrouter-cache-observation-collector.js";
import type { OpenRouterCacheObservation } from "../../domain/chat/openrouter-cache-observation.js";
import { OPENROUTER_CACHE_HORIZON_DAYS } from "../../domain/chat/openrouter-cache-observation-learner.js";
import { decideOpenRouterPair } from "../../domain/chat/openrouter-pair-eligibility.js";
import { fingerprintOpenRouterRequest } from "../../domain/chat/openrouter-prefix-fingerprint.js";
import { isRecord } from "@vibe-tavern/domain";
import type { AppDb, Chat, ChatBranch, OpenRouterRequest, PromptTrace } from "@vibe-tavern/db";

const MARKER_TABLE = "app_data_migrations";
const MARKER_NAME = "openrouter-cache-backfill-v1";
/** The plan's non-negotiable, shared with the token-count pass: no background
 *  slice holds the single Bun thread longer. */
const SLICE_BUDGET_MS = 15;
/** The named maximum of traces processed between two yields (rule 5): even a
 *  branch of trivially cheap traces cannot stretch a slice past this many. */
export const OPENROUTER_CACHE_BACKFILL_TRACES_PER_SLICE = 25;

/**
 * One trace's lean read — the shape `PromptTraceStore.listTraceResponseMeta`
 * returns: the identity/timing columns and the DECODED provider-response
 * skeleton (chunk markers still encoded, never hydrated). Declared
 * structurally so this module, like its precedent, orchestrates without a
 * runtime import of the db package's internals.
 */
export interface TraceResponseMeta {
	readonly id: string;
	readonly chatId: string;
	readonly branchId: string;
	readonly model: string;
	readonly createdAt: string;
	readonly latencyMs: number;
	readonly providerResponse: unknown;
}

/** Structural on purpose (the same discipline as the token-count pass): the
 *  real StoreContainer stores, the OpenRouterRequestStore and the step-3
 *  learner satisfy it; tests pass the real seams over a template database.
 *  No db-package runtime import — this module orchestrates, the stores own
 *  SQL. */
export interface OpenRouterCacheBackfillDeps {
	readonly chats: {
		listAll(): Promise<Array<Pick<Chat, "id">>>;
		getBranches(chatId: string): Promise<Array<Pick<ChatBranch, "id">>>;
	};
	readonly traces: {
		listTraceResponseMeta(chatId: string, branchId: string, createdAfter?: string): Promise<TraceResponseMeta[]>;
		getTrace(id: string): Promise<PromptTrace | null>;
	};
	readonly requests: {
		listByChatBranch(chatId: string, branchId: string, sentAfter?: string): Array<OpenRouterRequest>;
	};
	/** The step-3 learner: the persisted fingerprint secret and the recording
	 *  of each eligible pair (idempotent by pair id). */
	readonly learner: {
		ensureFingerprintKey(): string;
		recordPair(pair: OpenRouterCacheEligiblePair): void;
	};
	/** Raw handle for the marker table (same pattern as the db boot passes). */
	readonly db: AppDb;
}

export interface OpenRouterCacheBackfillOptions {
	/** Default: performance.now(). Budgets the slices only — never a source
	 *  of truth for the history's stamps. */
	readonly clock?: { now(): number };
	/** Macrotask yield between slices — default setTimeout(0), so requests
	 *  interleave. */
	readonly yieldToEventLoop?: () => Promise<void>;
}

export interface OpenRouterCacheBackfillStats {
	/** The completion marker was already present — nothing was scanned. */
	readonly skippedByMarker: boolean;
	readonly chatsScanned: number;
	readonly branchesScanned: number;
	readonly processedBranchIds: readonly string[];
	/** Branches whose processing threw (logged; their pairs stay unknown,
	 *  while the chat's other branches still record). */
	readonly failedBranchIds: readonly string[];
	/** Chats whose branch listing threw (logged; their branches stay
	 *  unscanned, while the other chats still record). */
	readonly failedChatIds: readonly string[];
	readonly tracesConsidered: number;
	/** Traces that verified all the way to a fingerprinted observation. */
	readonly tracesVerified: number;
	// The rule-1 refusals, one counter each — every refusal is observable, so
	// each has a test that fails if its check is removed.
	readonly refusedMissingResponseId: number;
	readonly refusedAmbiguousId: number;
	readonly refusedNoPayload: number;
	readonly refusedNoUsage: number;
	readonly refusedModelMismatch: number;
	readonly refusedTimesDisagree: number;
	/** Pairs the step-2 decision refused (the decision's own named reasons). */
	readonly pairsRefusedByDecision: number;
	/** Consecutive verified pairs left unrecorded because history cannot
	 *  prove them (a same-millisecond tie, an intervening row). */
	readonly pairsBlocked: number;
	readonly pairsRecorded: number;
	readonly slices: number;
	/** Sync-work duration per completed slice — the ≤ 15 ms budget evidence. */
	readonly sliceDurationsMs: readonly number[];
	readonly markedComplete: boolean;
}

/** Raw handle access for the marker table — the same pattern as the db
 *  package's boot passes and the token-count pass above; drizzle-orm is not
 *  a direct dependency concern here. All statements are synchronous
 *  (bun:sqlite) and touch a one-row table. */
function markerClient(db: AppDb): import("bun:sqlite").Database {
	return db.$client;
}

async function isCacheBackfillApplied(db: AppDb): Promise<boolean> {
	const client = markerClient(db);
	client.run(`CREATE TABLE IF NOT EXISTS ${MARKER_TABLE} (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`);
	// bun:sqlite returns null (not undefined) when no row matches.
	const row = client.query(`SELECT name FROM ${MARKER_TABLE} WHERE name = ?`).get(MARKER_NAME);
	return row !== undefined && row !== null;
}

async function markCacheBackfillApplied(db: AppDb): Promise<void> {
	markerClient(db)
		.query(`INSERT OR REPLACE INTO ${MARKER_TABLE} (name, applied_at) VALUES (?, ?)`)
		.run(MARKER_NAME, new Date().toISOString());
}

/** The response ids a trace's provider-response steps carry: the single
 *  distinct id, `undefined` when no step names one, MULTI_RESPONSE_IDS when
 *  two steps disagree (a tool loop's separate calls — which row would the
 *  trace's payload then belong to?). The skeleton is shape-checked here, not
 *  trusted: chunk markers and older shapes must refuse, never throw. */
const MULTI_RESPONSE_IDS = Symbol("multi-response-ids");
function singleResponseId(providerResponse: unknown): string | undefined | typeof MULTI_RESPONSE_IDS {
	if (!isRecord(providerResponse)) return undefined;
	const steps = providerResponse.steps;
	if (!Array.isArray(steps) || steps.length === 0) return undefined;
	let found: string | undefined;
	for (const step of steps) {
		if (!isRecord(step)) continue;
		const response = step.response;
		if (!isRecord(response)) continue;
		const id = response.id;
		if (typeof id !== "string" || id.length === 0) continue;
		if (found === undefined) found = id;
		else if (found !== id) return MULTI_RESPONSE_IDS;
	}
	return found;
}

/** The payload's own `model` key, when it carries one — the assembled RP
 *  payloads normally do not (the pipeline's finalPayload is the messages
 *  list), so absence is the norm and names no disagreement. */
function payloadModel(payload: Record<string, unknown>): string | undefined {
	const model = payload.model;
	return typeof model === "string" && model.length > 0 ? model : undefined;
}

/** One verified request: its ledger row (the receipt identity) and the
 *  observation built from the trace + row agreement. */
interface VerifiedEntry {
	readonly row: OpenRouterRequest;
	readonly sentAtMs: number;
	readonly observation: OpenRouterCacheObservation;
}

const defaultClock = { now: () => performance.now() };

function defaultYieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * One full backfill pass. Rejects only on a total failure (marker read/
 * write, chat listing); per-branch failures are collected in the stats.
 */
export async function runOpenRouterCacheBackfill(
	deps: OpenRouterCacheBackfillDeps,
	options: OpenRouterCacheBackfillOptions = {},
): Promise<OpenRouterCacheBackfillStats> {
	const clock = options.clock ?? defaultClock;
	const yieldToEventLoop = options.yieldToEventLoop ?? defaultYieldToEventLoop;

	if (await isCacheBackfillApplied(deps.db)) {
		return {
			skippedByMarker: true,
			chatsScanned: 0,
			branchesScanned: 0,
			processedBranchIds: [],
			failedBranchIds: [],
			failedChatIds: [],
			tracesConsidered: 0,
			tracesVerified: 0,
			refusedMissingResponseId: 0,
			refusedAmbiguousId: 0,
			refusedNoPayload: 0,
			refusedNoUsage: 0,
			refusedModelMismatch: 0,
			refusedTimesDisagree: 0,
			pairsRefusedByDecision: 0,
			pairsBlocked: 0,
			pairsRecorded: 0,
			slices: 0,
			sliceDurationsMs: [],
			markedComplete: false,
		};
	}

	// The fingerprints' secret: the PERSISTED one (the learner's insert-or-
	// ignore keeps the first write wins) — the same key the live collector
	// hashes with, so a backfilled fingerprint is derived exactly like a live
	// one. The learner's pruning clock is the real clock, so the walk's
	// lookback reads the real clock too: pairs older than the horizon are
	// pruned by the pool's own bounds on the first write.
	const fingerprintKey = deps.learner.ensureFingerprintKey();
	const sinceIso = new Date(Date.now() - OPENROUTER_CACHE_HORIZON_DAYS * 86_400_000).toISOString();

	let chatsScanned = 0;
	let branchesScanned = 0;
	const processedBranchIds: string[] = [];
	const failedBranchIds: string[] = [];
	const failedChatIds: string[] = [];
	let tracesConsidered = 0;
	let tracesVerified = 0;
	let refusedMissingResponseId = 0;
	let refusedAmbiguousId = 0;
	let refusedNoPayload = 0;
	let refusedNoUsage = 0;
	let refusedModelMismatch = 0;
	let refusedTimesDisagree = 0;
	let pairsRefusedByDecision = 0;
	let pairsBlocked = 0;
	let pairsRecorded = 0;
	let slices = 0;
	const sliceDurationsMs: number[] = [];

	let sliceStart = clock.now();
	let tracesSinceYield = 0;
	/** Set when the yield/timer infrastructure itself fails — the pass then
	 *  aborts WITHOUT the marker (a killed process is exactly a yield that
	 *  never returns; the next boot resumes), unlike a single branch's data
	 *  failure, which is logged and skipped. */
	let passAborted = false;
	const yieldIfDue = async (): Promise<void> => {
		const elapsed = clock.now() - sliceStart;
		if (elapsed < SLICE_BUDGET_MS && tracesSinceYield < OPENROUTER_CACHE_BACKFILL_TRACES_PER_SLICE) return;
		if (elapsed >= SLICE_BUDGET_MS) sliceDurationsMs.push(elapsed);
		slices += 1;
		tracesSinceYield = 0;
		try {
			await yieldToEventLoop();
		} catch (error) {
			passAborted = true;
			throw error;
		}
		sliceStart = clock.now();
	};

	const processBranch = async (chatId: string, branchId: string): Promise<void> => {
		const rows = await deps.requests.listByChatBranch(chatId, branchId, sinceIso);
		if (rows.length === 0) return;
		branchesScanned += 1;
		processedBranchIds.push(branchId);

		// The receipt-identity index: response id → row. The unique index on
		// generation_id keeps this 1:1 in a healthy database; a second entry
		// is corruption and parks the id as ambiguous (null) — the belt that
		// refuses rather than guesses. Stamps parse once for the blocker pass
		// below.
		const rowByGenerationId = new Map<string, OpenRouterRequest | null>();
		const sentAtMsByRequestId = new Map<string, number>();
		for (const row of rows) {
			sentAtMsByRequestId.set(row.requestId, Date.parse(row.sentAt));
			if (row.generationId === null) continue;
			const existing = rowByGenerationId.get(row.generationId);
			rowByGenerationId.set(row.generationId, existing === undefined ? row : null);
		}

		// The cheap pass over the branch's traces: response ids and times off
		// the lean meta read (no payload hydration). Each trace claims its
		// row's receipt identity; a claim by a second trace withdraws the
		// first (which payload the row belongs to is then unknowable) and
		// both stay unknown.
		const metas = await deps.traces.listTraceResponseMeta(chatId, branchId, sinceIso);
		tracesConsidered += metas.length;
		const claimByResponseId = new Map<string, { traceId: string; requestId: string }>();
		const verifiedByRequestId = new Map<string, VerifiedEntry>();
		for (const meta of metas) {
			// Every considered trace is a slice unit: the named per-slice cap
			// yields even when each trace is too cheap to trip the clock.
			tracesSinceYield += 1;
			const responseId = singleResponseId(meta.providerResponse);
			if (responseId === MULTI_RESPONSE_IDS) {
				refusedAmbiguousId += 1;
				continue;
			}
			if (responseId === undefined) {
				refusedMissingResponseId += 1;
				continue;
			}
			const row = rowByGenerationId.get(responseId);
			if (row === undefined) continue; // no row claims this id: missing evidence, not a doubt
			if (row === null) {
				// The id matches two rows — unreachable under the unique index,
				// refused here so a corrupted database teaches nothing.
				refusedAmbiguousId += 1;
				continue;
			}
			if (row.purpose !== "chat") continue; // only a chat send is a comparable observation; the row still blocks below
			const prior = claimByResponseId.get(responseId);
			if (prior !== undefined) {
				// A second trace claims the same receipt identity: withdraw the
				// first claim's verification (if it reached one) and refuse both.
				verifiedByRequestId.delete(prior.requestId);
				refusedAmbiguousId += 2;
				continue;
			}
			claimByResponseId.set(responseId, { traceId: meta.id, requestId: row.requestId });

			// The cheap time agreement — the trace and the row must agree on
			// when this request happened before the payload is even loaded.
			// Equal stamps agree (one clock writes both sides); only a
			// contradiction refuses.
			const sentAtMs = Date.parse(row.sentAt);
			const createdAtMs = Date.parse(meta.createdAt);
			if (
				Number.isNaN(sentAtMs) || Number.isNaN(createdAtMs)
				|| !(createdAtMs >= sentAtMs)
				|| row.firstResponseAt === null || row.firstResponseAt > createdAtMs
				|| meta.latencyMs < 0 || sentAtMs < createdAtMs - meta.latencyMs
			) {
				refusedTimesDisagree += 1;
				continue;
			}
			// The receipt with usage (rule 1): a row without both counts is no
			// receipt at all. Only an ok response reaches the receipt path, so
			// a usage row proves ok: true.
			if (row.inputTokens === null || row.cacheReadTokens === null) {
				refusedNoUsage += 1;
				continue;
			}
			// The model facts agree wherever two records both carry one.
			if (row.cacheModel !== null && row.cacheModel !== meta.model) {
				refusedModelMismatch += 1;
				continue;
			}

			// The expensive half, only for the traces that passed the cheap
			// gates: the full payload, hashed by step 1's function.
			const full = await deps.traces.getTrace(meta.id);
			await yieldIfDue();
			if (!full) continue; // vanished mid-pass: unknown
			const payload = full.finalPayload;
			if (!isRecord(payload) || !Array.isArray(payload.messages)) {
				refusedNoPayload += 1;
				continue;
			}
			const model = payloadModel(payload);
			if (model !== undefined && model !== meta.model) {
				refusedModelMismatch += 1;
				continue;
			}
			const observation: OpenRouterCacheObservation = {
				requestId: row.requestId,
				// History has no collector sequence; the decision never reads
				// one. The trace walk's order is the stable chronological read.
				sequence: verifiedByRequestId.size,
				chatId: row.chatId,
				branchId: row.branchId,
				purpose: "chat",
				model: meta.model,
				providerProfileId: row.providerProfileId,
				keyRevision: row.keyRevision,
				routeTag: row.cacheRouteTag,
				sentAt: sentAtMs,
				// The completion's stand-in: the trace's save stamp (the agent's
				// reading, named in the module comment) — the earliest stored
				// clock mark that postdates the completion.
				completedAt: createdAtMs,
				fingerprint: fingerprintOpenRouterRequest(fingerprintKey, payload),
				receipt: {
					ok: true,
					inputTokens: row.inputTokens,
					cacheReadTokens: row.cacheReadTokens,
					...(row.provider !== null ? { provider: row.provider } : {}),
					...(row.serviceTier !== null ? { serviceTier: row.serviceTier } : {}),
					...(row.pinMismatch !== null ? { pinMismatch: row.pinMismatch } : {}),
				},
			};
			verifiedByRequestId.set(row.requestId, { row, sentAtMs, observation });
			tracesVerified += 1;
		}

		// Dispatch order is the sentAt order; the requestId tie-break is
		// deterministic, and a tie itself refuses the pair below (the stamps
		// cannot say which dispatched first).
		const verified = [...verifiedByRequestId.values()].sort((a, b) =>
			a.sentAtMs !== b.sentAtMs ? a.sentAtMs - b.sentAtMs : (a.row.requestId < b.row.requestId ? -1 : 1),
		);

		for (let index = 1; index < verified.length; index++) {
			const previous = verified[index - 1]!;
			const next = verified[index]!;
			if (previous.sentAtMs === next.sentAtMs) {
				pairsBlocked += 1;
				continue;
			}
			// No other ledger row of this chat and branch may sit between the
			// two members (endpoints included — a row tied with a member's
			// stamp sits at an unknowable side of it): the live collector would
			// have paired the later member with that intervening request, so a
			// pair recorded across it would teach a gap the live counts never
			// saw. Any doubt leaves the pair unknown: a row whose stamp cannot
			// be parsed sits at an unknowable PLACE in the branch's order and
			// may be between the members — it blocks, never waves the pair
			// through.
			const between = rows.some((row) => {
				if (row.requestId === previous.row.requestId || row.requestId === next.row.requestId) return false;
				const sentAtMs = sentAtMsByRequestId.get(row.requestId);
				if (sentAtMs === undefined || Number.isNaN(sentAtMs)) return true;
				return sentAtMs >= previous.sentAtMs && sentAtMs <= next.sentAtMs;
			});
			if (between) {
				pairsBlocked += 1;
				continue;
			}
			// The step-2 decision — the one verdict derivation, unmodified.
			const verdict = decideOpenRouterPair(previous.observation, next.observation);
			if (!verdict.eligible) {
				pairsRefusedByDecision += 1;
				continue;
			}
			// The step-3 learner — the one recording path, idempotent by pair id.
			deps.learner.recordPair({ previous: previous.observation, next: next.observation, verdict });
			pairsRecorded += 1;
			await yieldIfDue();
		}
	};

	const chats = await deps.chats.listAll();
	for (const chat of chats) {
		chatsScanned += 1;
		// The branch listing is guarded per chat, beside the per-branch catch
		// below (the final fix unit's finding): it sat in the loop header
		// OUTSIDE any try, so one chat whose listing threw aborted the whole
		// pass with no marker — every boot retried it and the other chats'
		// pairs stayed unrecorded, while the code this pass replaced skipped
		// the chat and completed. Logged under the chat id, named in
		// failedChatIds, and the pass goes on.
		let branches: Array<Pick<ChatBranch, "id">>;
		try {
			branches = await deps.chats.getBranches(chat.id);
		} catch (error) {
			failedChatIds.push(chat.id);
			console.warn(`[openrouter-cache-backfill] branch listing of chat ${chat.id} failed, its branches stay unscanned:`, error);
			continue;
		}
		for (const branch of branches) {
			try {
				await processBranch(chat.id, branch.id);
			} catch (error) {
				// Per-branch isolation (the acceptance's finding, matching the
				// module header and the failedBranchIds field): one branch's bad
				// data must not abandon the chat's other branches forever — the
				// failure is logged under the BRANCH id the field names and the
				// walk goes on. A yield/timer failure is infrastructure, not
				// branch data: passAborted makes it rethrow and abort the whole
				// pass without the marker.
				if (passAborted) throw error;
				failedBranchIds.push(branch.id);
				console.warn(`[openrouter-cache-backfill] branch ${branch.id} of chat ${chat.id} failed, its pairs stay unknown:`, error);
			}
			await yieldIfDue();
		}
	}

	await markCacheBackfillApplied(deps.db);
	return {
		skippedByMarker: false,
		chatsScanned,
		branchesScanned,
		processedBranchIds,
		failedBranchIds,
		failedChatIds,
		tracesConsidered,
		tracesVerified,
		refusedMissingResponseId,
		refusedAmbiguousId,
		refusedNoPayload,
		refusedNoUsage,
		refusedModelMismatch,
		refusedTimesDisagree,
		pairsRefusedByDecision,
		pairsBlocked,
		pairsRecorded,
		slices,
		sliceDurationsMs,
		markedComplete: true,
	};
}

/**
 * Fire-and-forget wrapper for server startup: like the token-count and
 * avatar passes, this never delays or fails startup. It starts only AFTER
 * the passed trace-storage conversion resolves — a legacy trace mid-repair
 * would fail its own verification and, the marker being written anyway,
 * stay unknown forever — and a crash of the whole pass is caught and logged
 * here.
 */
export function scheduleOpenRouterCacheBackfill(
	deps: OpenRouterCacheBackfillDeps & { readonly conversion: Promise<unknown> },
	options?: OpenRouterCacheBackfillOptions,
): void {
	void deps.conversion
		.then(() => runOpenRouterCacheBackfill(deps, options))
		.then((stats) => {
			if (stats.skippedByMarker) {
				console.log("[openrouter-cache-backfill] completion marker present — scan skipped.");
				return;
			}
			const maxSlice = stats.sliceDurationsMs.length > 0 ? Math.max(...stats.sliceDurationsMs) : 0;
			console.log(
				`[openrouter-cache-backfill] ${stats.branchesScanned} branch(es): ` +
					`${stats.tracesVerified} trace(s) verified, ${stats.pairsRecorded} pair(s) recorded, ` +
					`${stats.pairsRefusedByDecision} refused by the decision, ${stats.pairsBlocked} blocked, ` +
					`${stats.slices} slice(s), max slice ${Math.round(maxSlice)} ms` +
					(stats.failedBranchIds.length > 0
						? `, ${stats.failedBranchIds.length} branch(es) failed (see warnings above)`
						: "") +
					(stats.failedChatIds.length > 0
						? `, ${stats.failedChatIds.length} chat(s) failed branch listing (see warnings above)`
						: "") +
					".",
			);
		})
		.catch((error) => {
			console.error("[openrouter-cache-backfill] pass crashed:", error);
		});
}
