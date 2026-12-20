/**
 * The fire-and-forget boot-maintenance passes that run AFTER «Application
 * ready» (DATA_BACKUP_RESTORE_PLAN BR-3b): each one is started from
 * createRuntimeApp, never delays readiness, never throws into the boot
 * sequence, and takes its dependencies structurally so the wiring test
 * passes fakes (the TokenCountBackfillDeps discipline). Extracted from
 * server-runtime.ts when the automatic-backup wiring pushed the file past
 * its 800-line cap — the boot passes are one cohesive concern.
 */

import type { StoreContainer } from "@vibe-tavern/db";
import type { AssetService } from "../domain/asset/asset-service.js";
import { scheduleAvatarThumbnailBackfill } from "../domain/asset/avatar-thumbnail-backfill.js";
import type { AutoBackupLog, AutoBackupOutcome } from "../domain/backup/auto-backup-service.js";
import { readLiveRestoreMarker, type LiveRestoreMarker } from "../domain/backup/pending-restore-marker-live.js";
import { scheduleOpenRouterCacheBackfill, type OpenRouterCacheBackfillDeps } from "../infrastructure/ai/openrouter-cache-backfill.js";
import { scheduleTokenCountBackfill, type TokenCountBackfillDeps } from "../infrastructure/ai/token-count-backfill.js";
import type { ApplyPendingRestoreInput, PendingRestoreOutcome } from "./pending-restore.js";
import { StartupRefusedError, type StartupProgressEvent } from "./startup-failure.js";

/**
 * The fire-and-forget boot BACKFILL passes, started as one block from
 * createRuntimeApp right after «Application ready»:
 *   - LB-1C: normalize pre-existing avatar thumbnails in the background;
 *   - TOKEN_COUNT_ONCE_PLAN TC-6: pre-count every stored message/variant and
 *     its history piece forms in ≤ 15 ms background slices, freshest chats
 *     first, then mark the pass complete (app_data_migrations marker — later
 *     boots skip the scan);
 *   - IMPLICIT_CACHE_HIT_WINDOW_REPORT Fix step 3b: backfill the
 *     comparable-pair cache observations once from verifiable local history
 *     (prompt traces + ledger rows joined by an exact response id), missing
 *     evidence staying unknown.
 * Each pass is idempotent (a second startup is a no-op), deliberately
 * fire-and-forget — it never delays server readiness — and never throws into
 * startup; per-entity failures are logged, not fatal. Extracted here (with
 * the passes' own comments carried along) when the step-3b wiring pushed
 * server-runtime.ts against its 800-line cap — the same extraction this file
 * exists for. The step-3b pass additionally waits for the trace-storage
 * conversion to finish (the `conversion` promise): a legacy trace mid-repair
 * would fail its own verification and — the marker being written anyway —
 * stay unknown forever. Structural deps on purpose (the
 * TokenCountBackfillDeps discipline): the real StoreContainer satisfies the
 * shapes; a wiring test passes fakes.
 */
export function scheduleStartupBackfills(deps: {
	/** The trace-storage conversion's completion — the step-3b pass waits for it. */
	readonly conversion: Promise<unknown>;
	readonly stores: StoreContainer;
	readonly assetService: AssetService;
	readonly tokenCounts: TokenCountBackfillDeps["tokenCounts"];
	readonly cacheBackfill: OpenRouterCacheBackfillDeps;
}): void {
	// LB-1C: per-entity failures are logged inside the pass, never fatal.
	scheduleAvatarThumbnailBackfill(deps.stores, deps.assetService);

	// TC-6: like the avatar pass it never delays readiness and never throws
	// into startup; started here so standalone, android and test-instance
	// boots run it the same way.
	scheduleTokenCountBackfill({
		chats: deps.stores.chats,
		messages: deps.stores.messages,
		tokenCounts: deps.tokenCounts,
		db: deps.stores.db,
	});

	// Step 3b: offline and bounded like the two passes above; the conversion
	// wait keeps the pass off half-repaired trace storage (see this file's
	// doc comment), the marker keeps it to one scan per install.
	scheduleOpenRouterCacheBackfill({ conversion: deps.conversion, ...deps.cacheBackfill });
}

/**
 * Fire-and-forget wrapper for the boot-time orphan-chunk sweep (called from
 * createRuntimeApp right after «Application ready», next to the avatar and
 * token-count backfills): the store method itself is best-effort (it catches
 * and logs its own failures), and this wrapper adds the same never-fail-
 * startup contract the other boot passes carry — a rejection here is caught
 * and logged, never surfaced into the boot sequence. Structural `stores` on
 * purpose (the TokenCountBackfillDeps discipline): the real StoreContainer
 * satisfies it; the wiring test passes a fake.
 */
export function scheduleBootChunkSweep(stores: {
	readonly traces: { sweepOrphanedChunks(): Promise<void> };
}): void {
	void stores.traces.sweepOrphanedChunks().catch((error: unknown) => {
		console.error("[db] boot orphan-chunk sweep crashed:", error);
	});
}

/**
 * The automatic DB-only backup's boot wiring (DATA_BACKUP_RESTORE_PLAN
 * BR-3b): read the toggle and the keep count from the live settings store
 * and start the unit — but only AFTER the passed conversion promise resolves
 * (the trace-storage converter runs at the very boot on which a user
 * upgrading from an older version gets the first automatic backup, and the
 * snapshot must never capture a half-converted trace storage). Fire-and-
 * forget with the never-fail-boot contract: nothing here is awaited by the
 * boot sequence, and a rejection anywhere in the chain — the settings read
 * or the injected unit — is caught and logged with the stable prefix, never
 * surfaced into startup. The unit itself reports its failures as outcomes
 * through the log argument (a rejection of it is still guarded here, so a
 * test can inject a rejecting fake). Every dependency is structural: the
 * real runtime satisfies the shape, the wiring test passes fakes.
 */
export function scheduleAutomaticStartupBackup(deps: {
	/** The trace-storage conversion's completion — the backup waits for it. */
	readonly conversion: Promise<unknown>;
	readonly dataDir: string;
	/** The DB file path from resolveRuntimeStorePaths — never recomputed. */
	readonly dbPath: string;
	/** The live settings store, read structurally so tests pass fakes. */
	readonly settings: {
		get(): Promise<{ autoBackupsEnabled: boolean; autoBackupKeepCount: number }>;
	};
	/** The running VT version for the archive's manifest (updater seam). */
	readonly vtVersion: string;
	/** The unit function — injectable so the wiring test can drive rejects. */
	readonly runAutomaticBackup: (input: {
		readonly dataDir: string;
		readonly dbPath: string;
		readonly enabled: boolean;
		readonly keepCount: number;
		readonly vtVersion: string;
		readonly log: AutoBackupLog;
	}) => Promise<AutoBackupOutcome>;
}): void {
	void deps.conversion
		.then(() => deps.settings.get())
		.then((settings) =>
			deps.runAutomaticBackup({
				dataDir: deps.dataDir,
				dbPath: deps.dbPath,
				enabled: settings.autoBackupsEnabled,
				keepCount: settings.autoBackupKeepCount,
				vtVersion: deps.vtVersion,
				// The unit's own outcome lines: failures (with an error) belong on
				// the error stream, the daily written line on the plain log.
				log: (message, error) => {
					if (error !== undefined) console.error(message, error);
					else console.log(message);
				},
			}),
		)
		.catch((error: unknown) => {
			console.error("[backup] automatic startup backup crashed:", error);
		});
}

/**
 * The staging sweep's boot wiring (DATA_BACKUP_RESTORE_PLAN BR-4): abandoned
 * restore uploads never survive a restart — every direct child of
 * `<dataDir>/backups/staging/` that no live pending-restore marker
 * references and this process never began is removed once per boot (RV-3:
 * the sweep spares what a kept marker names; OF-2, owner 2026-12-13: it
 * spares every upload the running process accepted, so one begun in the
 * readiness-to-conversion window this pass runs at the end of survives and
 * completes; and a boot that finds such a marker is refused before
 * readiness, so this pass only ever runs on a resolved install). Like the
 * automatic backup above, it starts only AFTER the passed conversion promise
 * resolves (no backup-area work while the trace-storage converter is
 * running), is fire-and-forget with the never-fail-boot contract — a
 * rejection is caught and logged with the stable prefix, never surfaced into
 * startup — and is silent on success (boot maintenance, like the boot chunk
 * sweep). The sweep's deletion contract itself (every unreferenced,
 * un-begun child of staging/, nothing else) lives in the staging module and
 * is pinned in upload-staging.test.ts. Structural deps on purpose: the real
 * caller passes the domain function, the wiring test passes fakes.
 */
export function scheduleStagingSweep(deps: {
	/** The trace-storage conversion's completion — the sweep waits for it. */
	readonly conversion: Promise<unknown>;
	readonly dataDir: string;
	/** The unit function — injectable so the wiring test can record or reject. */
	readonly sweepStagedUploads: (dataDir: string) => Promise<{ readonly removedUploadIds: readonly string[] }>;
}): void {
	void deps.conversion
		.then(() => deps.sweepStagedUploads(deps.dataDir))
		.catch((error: unknown) => {
			console.error("[backup] startup staging sweep crashed:", error);
		});
}

/**
 * The restore extraction's leftover sweep's boot wiring (DATA_BACKUP_RESTORE_PLAN
 * wave 9, CF-2): the temporary folders and file a process death during a
 * restore-point extraction leaves directly in `backups/` — the rollback
 * fallback's `.tmp-restore-item-<uuid>/` and the old-marker reconcile's
 * `.tmp-reconcile-<uuid>/` extraction roots (both hold the unpacked restore
 * point) and the marker write's `.tmp-pending-restore.json` — never survive
 * past a start.
 *
 * Unlike the wrappers above, this one is scheduled from the AWAITED boot
 * section — the caller (server-runtime.ts) calls it BETWEEN
 * `swapPendingRestoreBeforeStore` and the store open — and the placement is
 * the safety proof, not a convenience:
 *  - the swap hook above has resolved the install by the time this runs — a
 *    boot that finds a live marker is REFUSED inside the wrapper (RV-3), so
 *    everything a pending restore still needs is never reached by this
 *    sweep; and
 *  - no request-handling app exists yet (it binds only after
 *    createRuntimeApp returns), so no staging of this process can be
 *    mid-marker-write — every entry the sweep's readdir sees was left by a
 *    dead process.
 * The sweep itself is bounded (one readdir of `backups/`, removals only of
 * leftover-shaped names), but a large leftover extraction can take a while
 * to delete, so the call stays fire-and-forget with the never-fail-boot
 * contract: a rejection is caught and logged with the stable prefix, never
 * surfaced into startup, and the next start's sweep is the safety net. It
 * waits for no conversion promise: the trace-storage converter starts only
 * after the stores open (strictly later), and this sweep touches nothing
 * outside `backups/`. Structural deps on purpose: the real caller passes
 * the domain function, the wiring test passes fakes.
 */
export function scheduleRestoreLeftoverSweep(deps: {
	readonly dataDir: string;
	/** The unit function — injectable so the wiring test can record or reject. */
	readonly sweepRestoreExtractionLeftovers: (dataDir: string) => Promise<{ readonly removedNames: readonly string[] }>;
}): void {
	void deps.sweepRestoreExtractionLeftovers(deps.dataDir).catch((error: unknown) => {
		console.error("[backup] startup restore-leftover sweep crashed:", error);
	});
}

/**
 * The pending-restore swap's boot wiring (DATA_BACKUP_RESTORE_PLAN BR-6,
 * stage 4): unlike every wrapper above this one is AWAITED by the boot, not
 * fire-and-forget — the swap must run to completion BEFORE
 * `createRuntimeStore` opens any connection to the old database (a
 * fire-and-forget swap would race the store open onto a half-replaced
 * install), and before the readiness-gated staging sweep — which no longer
 * touches what a live marker names (RV-3) — runs after readiness. The hook
 * itself never throws (every outcome — applied, rolled back, refused, no
 * marker — is a value it records); the try/catch here is the belt under that
 * contract, exactly like the automatic-backup wrapper's: a rejecting hook
 * (or a test-injected one) is caught and logged with the stable prefix — and
 * then the same liveness check below runs over the disk, so a crash that
 * leaves the marker live refuses the start too.
 *
 * RV-3, the unresolved swap's refusal: after the hook ran, the DISK decides
 * (the hook's marker removals are best-effort, so its outcome's word alone
 * is not the truth) — a marker still on disk without a finished-outcome
 * record (SU-12/A1's `swapCompleted`/`swapRolledBack`, the reader's
 * liveness rule) means the install stands between two whole states of a
 * restore, and the start is REFUSED through the existing typed refusal
 * before the reconcile gate writes a restore point or any store opens
 * (owner decision AD-033 of 2026-12-07: a refused start serves recovery
 * mode — the reason on screen, a retry where the same-process restart is
 * safe — never a dead end). The retry re-runs the start, the hook resumes
 * under RV-2's journal reconciliation, and a start that reaches one whole
 * state proceeds exactly as before. A resolved install — the marker gone,
 * or one carrying a finished-outcome record — resolves with the hook's
 * outcome as always.
 *
 * The outcome travels (SU-12/A1) — reported HERE, by this wrapper, through
 * the injected reporter: the boot never gets past a refusal (the throw
 * below IS the refusal), so the `pending-restore` progress event — the
 * recovery screen's "a restore of this start" fact, the difference between
 * "your restore did not go through" and the false "your data was not
 * touched" on a mixed install — must go out BEFORE the throw. Every
 * recorded outcome is reported as it lands; on the refusal path the
 * recorded outcome is reported one last time, and an outcome-less refusal
 * (the belt caught the hook, or a recorded no-marker contradicts the live
 * disk marker) reports `failed` with the recorded crash vocabulary
 * (`hook_crashed`, `unresolved_swap`) — never silence, never "untouched".
 * The hook's injected log carries the outcome lines; the wrapper adds only
 * the crash line. Structural deps on purpose: the real caller passes the
 * domain functions, the wiring test passes fakes.
 */
export async function swapPendingRestoreBeforeStore(deps: {
	readonly dataDir: string;
	/** The DB file path from resolveRuntimeStorePaths — never recomputed. */
	readonly dbPath: string;
	/** The hook function — injectable so the wiring test can record or reject. */
	readonly applyPendingRestore: (input: ApplyPendingRestoreInput) => Promise<PendingRestoreOutcome>;
	/** The marker liveness reader — injectable so the wiring test answers for
	 *  the disk. The real caller passes the ONE leaf reader. */
	readonly readLiveRestoreMarker: (dataDir: string) => Promise<LiveRestoreMarker | null>;
	/** The boot's progress reporter — the wrapper reports the pass's OWN
	 *  `pending-restore` event (SU-12/A1): every recorded outcome as it
	 *  lands, and one last time on the refusal path, before the throw. */
	readonly reportProgress: (event: StartupProgressEvent) => void;
}): Promise<PendingRestoreOutcome | undefined> {
	let outcome: PendingRestoreOutcome | undefined;
	try {
		outcome = await deps.applyPendingRestore({
			dataDir: deps.dataDir,
			dbPath: deps.dbPath,
			log: (message, error) => {
				if (error !== undefined) console.error(message, error);
				else console.log(message);
			},
		});
	} catch (error) {
		console.error("[restore] pending-restore swap crashed:", error);
	}
	// The disk's truth about the install, whatever the hook reported: a live
	// marker means the swap never reached one whole state, and no store may
	// open on it.
	const live = await deps.readLiveRestoreMarker(deps.dataDir);
	if (live !== null) {
		// The refusal's event FIRST — the throw ends the boot, and this event
		// is the screen's only record that a restore ran at this start.
		deps.reportProgress({ type: "pending-restore", status: "failed", ...outcomelessEventReason(outcome) });
		throw new StartupRefusedError(unresolvedSwapReason(outcome, live));
	}
	if (outcome !== undefined && outcome.status !== "no-marker") {
		deps.reportProgress({ type: "pending-restore", status: outcome.status, reason: outcome.reason });
	}
	return outcome;
}

/**
 * The refusal event's reason when the hook recorded nothing quotable: the
 * belt caught the hook (`hook_crashed`, the crash code the hook's own belt
 * records) or a recorded no-marker contradicts the live disk marker
 * (`unresolved_swap`). A recorded outcome spreads as itself — the spread of
 * a defined `reason` overrides the fallback below.
 */
function outcomelessEventReason(outcome: PendingRestoreOutcome | undefined): { readonly reason: string | null } {
	if (outcome !== undefined && outcome.status !== "no-marker") return { reason: outcome.reason };
	return { reason: outcome === undefined ? "hook_crashed" : "unresolved_swap" };
}

/**
 * The refusal's reason: the plain-words fact first (the recovery screen's
 * `restore_unresolved` classifier pattern lives in the leading phrase),
 * then the hook's own recorded code and human detail — both null-safe,
 * because a belt-caught crash leaves no outcome to quote.
 */
function unresolvedSwapReason(outcome: PendingRestoreOutcome | undefined, live: LiveRestoreMarker): string {
	const recorded =
		outcome === undefined || outcome.status === "no-marker"
			? "the hook recorded no outcome"
			: `${outcome.status}: ${outcome.reason ?? "no reason code"}`;
	const detail =
		outcome !== undefined && outcome.status !== "no-marker" && outcome.detail !== null
			? outcome.detail
			: `the marker on disk names the material the next start must reconcile (extraction: ${live.extractionDir ?? "unreadable"}, restore point: ${live.restorePoint ?? (live.extractionDir === null ? "unreadable" : "none")})`;
	return `the pending restore swap is unresolved (${recorded}): the install stands between two whole states of a restore — ${detail}`;
}
