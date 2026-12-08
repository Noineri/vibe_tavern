/**
 * The fire-and-forget boot-maintenance passes that run AFTER «Application
 * ready» (DATA_BACKUP_RESTORE_PLAN BR-3b): each one is started from
 * createRuntimeApp, never delays readiness, never throws into the boot
 * sequence, and takes its dependencies structurally so the wiring test
 * passes fakes (the TokenCountBackfillDeps discipline). Extracted from
 * server-runtime.ts when the automatic-backup wiring pushed the file past
 * its 800-line cap — the boot passes are one cohesive concern.
 */

import type { AutoBackupLog, AutoBackupOutcome } from "../domain/backup/auto-backup-service.js";
import type { ApplyPendingRestoreInput, PendingRestoreOutcome } from "./pending-restore.js";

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
 * `<dataDir>/backups/staging/` is removed once per boot. Like the automatic
 * backup above, it starts only AFTER the passed conversion promise resolves
 * (no backup-area work while the trace-storage converter is running), is
 * fire-and-forget with the never-fail-boot contract — a rejection is caught
 * and logged with the stable prefix, never surfaced into startup — and is
 * silent on success (boot maintenance, like the boot chunk sweep). The
 * sweep's deletion contract itself (every direct child of staging/, nothing
 * else) lives in the staging module and is pinned in upload-staging.test.ts.
 * Structural deps on purpose: the real caller passes the domain function,
 * the wiring test passes fakes.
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
 * The pending-restore swap's boot wiring (DATA_BACKUP_RESTORE_PLAN BR-6,
 * stage 4): unlike every wrapper above this one is AWAITED by the boot, not
 * fire-and-forget — the swap must run to completion BEFORE
 * `createRuntimeStore` opens any connection to the old database (a
 * fire-and-forget swap would race the store open onto a half-replaced
 * install), and before the readiness-gated staging sweep could delete the
 * staged extraction. The hook itself never throws (every outcome — applied,
 * rolled back, refused, no marker — is a value it records); the try/catch
 * here is the belt under that contract, exactly like the automatic-backup
 * wrapper's: a rejecting hook (or a test-injected one) is caught and logged
 * with the stable prefix, and the boot continues.
 *
 * The outcome travels (SU-12/A1): the wrapper RESOLVES WITH the hook's
 * outcome so the start can report it as the `pending-restore` progress
 * event — the recovery screen's "a restore of this start" fact. A
 * `no-marker` outcome resolves as itself (the caller reports nothing); the
 * belt's crash path resolves `undefined` (nothing is known — no event).
 * The hook's injected log carries the outcome lines; the wrapper adds only
 * the crash line. Structural deps on purpose: the real caller passes the
 * domain function, the wiring test passes fakes.
 */
export async function swapPendingRestoreBeforeStore(deps: {
	readonly dataDir: string;
	/** The DB file path from resolveRuntimeStorePaths — never recomputed. */
	readonly dbPath: string;
	/** The hook function — injectable so the wiring test can record or reject. */
	readonly applyPendingRestore: (input: ApplyPendingRestoreInput) => Promise<PendingRestoreOutcome>;
}): Promise<PendingRestoreOutcome | undefined> {
	try {
		return await deps.applyPendingRestore({
			dataDir: deps.dataDir,
			dbPath: deps.dbPath,
			log: (message, error) => {
				if (error !== undefined) console.error(message, error);
				else console.log(message);
			},
		});
	} catch (error) {
		console.error("[restore] pending-restore swap crashed:", error);
		return undefined;
	}
}
