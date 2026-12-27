/**
 * UI-triggered self-update orchestrator.
 *
 * Wraps the existing updater pipeline (checkForUpdate → downloadAndSwap) with:
 *   - In-memory status state machine polled by the SPA during update
 *   - Verbose error capture (full stack + phase context) surfaced to the UI
 *   - Soft vs fatal failure distinction (install-untouched vs corrupted-state)
 *
 * After a successful swap the orchestrator sets phase to "done", holds the
 * process alive briefly so the SPA can poll that status, then stops serving
 * and exits for good. It does NOT relaunch itself — see shutdownAfterUpdate
 * for why the previous detached respawn was withdrawn.
 */

import {
	checkForUpdate,
	cleanupOldInstall,
	downloadAndSwap,
	fetchReleaseAssets,
	getCurrentVersion,
	resolveInstallDir,
	SoftUpdateError,
	type UpdatePhase,
} from "../../server/updater.js";
import { bootedStorePaths } from "../../server/standalone-paths.js";
import { COPY_IN_PROGRESS, getActiveCopyOperation } from "../data-directory/copy-operation.js";
import { stopRuntimeServer } from "../../server/runtime-shutdown.js";
import { awaitWithDeadline, StepDeadlineExceeded } from "../../shared/step-deadline.js";
import { snapshotDatabase } from "./update-db-snapshot.js";
import { installPackageVersion, isVersionPublished } from "./npm-update.js";
import {
	canSelfUpdateInstallKind,
	detectInstallKind,
	IS_COMPILED,
	type InstallKind,
} from "./install-kind.js";

/** The pre-update snapshot's target — the process's BOOTED root, never a
 *  re-derivation from disk (DS-7 of the data-directory switch plan, the
 *  corrections' line: "hand the process the root it booted with, never a
 *  re-derivation"). The answer is the memo the boot entry points wrote
 *  after their one resolution (standalone-paths.ts
 *  `rememberBootedStorePaths`); a process that never recorded one refuses
 *  the snapshot by name rather than guessing a root the disk may have
 *  re-pointed since the boot. The decision lives here as ONE exported
 *  function so both pipelines read the same answer and the tests pin it
 *  without driving a networked update. */
export type UpdateSnapshotTarget =
	| { readonly ok: true; readonly dataDir: string; readonly dbPath: string }
	| { readonly ok: false; readonly refusal: string };

export function resolveUpdateSnapshotTarget(): UpdateSnapshotTarget {
	const booted = bootedStorePaths();
	if (booted === null) {
		return {
			ok: false,
			refusal: "The boot did not record this process's data paths; the pre-update database snapshot is refused rather than taken against a re-derived root.",
		};
	}
	return { ok: true, dataDir: booted.dataDir, dbPath: booted.dbPath };
}

export type UpdateOrchestratorPhase =
	| "idle"
	| "checking"
	| UpdatePhase
	| "done"
	| "error";

export type UpdateFailureKind = "soft" | "fatal";

export interface UpdateFailureDetail {
	readonly kind: UpdateFailureKind;
	readonly message: string;
	readonly phase: UpdateOrchestratorPhase;
	readonly stack: string | null;
	readonly raw: string | null;
}

export interface UpdateStatus {
	readonly phase: UpdateOrchestratorPhase;
	readonly startedAt: number | null;
	readonly currentVersion: string;
	readonly targetVersion: string | null;
	readonly downloadProgress: { readonly receivedBytes: number; readonly totalBytes: number | null } | null;
	readonly error: UpdateFailureDetail | null;
}

const INITIAL_STATUS: UpdateStatus = {
	phase: "idle",
	startedAt: null,
	currentVersion: getCurrentVersion(),
	targetVersion: null,
	downloadProgress: null,
	error: null,
};

/**
 * How long the process stays alive after the swap so the SPA can poll the
 * final "done" status. The SPA polls every 500 ms.
 */
const EXIT_GRACE_MS = 1_500;

/**
 * How long the updater's shutdown waits on the server stop before continuing
 * the exit anyway (SU-12/A2, the supervisor's hardening): a hanging teardown
 * closes the port while the process never exits — the screen says the
 * application will close, and it must. Injectable per call through
 * {@link ShutdownAfterUpdateOptions.deadlineMs}.
 */
export const STOP_SERVER_DEADLINE_MS = 10_000;

/**
 * The one exit code a staged restore leaves the process with — the server's
 * restart REQUEST, spoken by the exit alone.
 *
 * Why 75 — the supervisor's reading (the restart-after-restore plan): it is
 * the `sysexits.h` value of `EX_TEMPFAIL`, which service supervisors read as
 * "start me again", and it collides with nothing this repository exits with
 * (0 the update and ordinary answers, 1 fatal errors, 2 usage errors, 64
 * db-verify, 159 Android's seccomp kill). Who reads it: the Android launcher
 * reads that one code and nothing else — no file, no log line, no timer: its
 * ServerService starts the server again once on it (RS-2), and
 * MobilePackagingTest keeps the two constants equal; a container supervisor
 * with `restart: unless-stopped` comes back on any exit anyway. The code is
 * additive: a supervisor that does not know it sees an ordinary nonzero exit
 * and behaves as it does today. The update's own exit keeps 0.
 *
 * Declared once, here. The exit derives the code from the outcome alone —
 * no second constant, no second parameter restating what the outcome says.
 */
export const RESTART_REQUESTED_EXIT_CODE = 75;

export interface ShutdownAfterUpdateOptions {
	/** Overrides {@link STOP_SERVER_DEADLINE_MS} — for the tests. */
	readonly deadlineMs?: number;
	/** What ended, for the final log line (FIX-V1 — the live defect: a staged
	 *  restore's exit logged "update complete", a lie on that path). A real
	 *  update keeps its own line; a restore exit (the backup route's staging
	 *  answers, the recovery screen's staging) passes `"restore"` and the
	 *  line says what happened: the restore is staged, start again to apply
	 *  it. The outcome is also the exit code's one source: `"restore"` exits
	 *  with {@link RESTART_REQUESTED_EXIT_CODE} — the restart request —
	 *  anything else exits 0. Default `"update"`. */
	readonly outcome?: "update" | "restore";
}

/**
 * Terminal step of a successful update: stop serving, then exit for good.
 *
 * The process deliberately does NOT relaunch itself. An earlier revision
 * spawned the replaced binary with `detached: true`; on POSIX that is setsid(),
 * so the new process left the shell's foreground process group and lost the
 * controlling terminal — Ctrl+C in the launching console no longer stopped Vibe
 * Tavern and the user needed `pkill` to find and kill an invisible orphan.
 * Windows `DETACHED_PROCESS` produces the same orphan without a console.
 *
 * Exiting is the one ending that behaves identically on both platforms and
 * leaves nothing behind. The modal tells the user to start Vibe Tavern again
 * and refuses to be dismissed, so the instruction cannot be missed.
 *
 * The awaited stop is bounded by {@link STOP_SERVER_DEADLINE_MS} (SU-12/A2):
 * when the bound passes, one log line names the step and the exit continues.
 * The order of the steps does not change.
 *
 * The exit code is the restart request (the restart-after-restore plan): a
 * staged restore exits with {@link RESTART_REQUESTED_EXIT_CODE} and every
 * other ending of this path — the update — exits 0.
 *
 * Exported for testing: `process.exit` cannot be exercised in-process.
 */
export async function shutdownAfterUpdate(
	stopServer: () => boolean | Promise<boolean>,
	exit: (code: number) => void,
	options: ShutdownAfterUpdateOptions = {},
): Promise<void> {
	const deadlineMs = options.deadlineMs ?? STOP_SERVER_DEADLINE_MS;
	try {
		const stopped = await awaitWithDeadline("stopServer", deadlineMs, stopServer);
		if (!stopped) {
			console.warn("[update-orchestrator] no server was registered to stop.");
		}
	} catch (err) {
		if (err instanceof StepDeadlineExceeded) {
			// The bound passed — the exit continues; the step stays pending.
			console.warn(`[update-orchestrator] ${err.message}`);
		} else {
			// A server that refuses to stop must not keep the old build alive.
			console.error(
				"[update-orchestrator] could not stop the server cleanly:",
				err instanceof Error ? err.message : String(err),
			);
		}
	}
	// FIX-V1: the line names what ended — a real update's exit is not a
	// restore's, and a restore's exit is not an update's.
	const outcome = options.outcome ?? "update";
	if (outcome === "restore") {
		console.log("[update-orchestrator] restore staged — start Vibe Tavern again to apply it.");
	} else {
		console.log("[update-orchestrator] update complete — start Vibe Tavern again to run the new version.");
	}
	// One request, spoken by this exit alone (the restart-after-restore plan):
	// a staged restore leaves RESTART_REQUESTED_EXIT_CODE — the one code the
	// supervisor reads as "start me again"; the update's ending keeps 0, an
	// ordinary exit for a supervisor that does not know the code. The process
	// never restarts itself — no detached child, no respawn.
	exit(outcome === "restore" ? RESTART_REQUESTED_EXIT_CODE : 0);
}

export class UpdateOrchestrator {
	private status: UpdateStatus = INITIAL_STATUS;
	private running = false;
	/** Where this run's pre-update database snapshot landed, for the UI/logs. */
	private dbSnapshotPath: string | null = null;

	constructor(private readonly detectInstallKindForRun: () => InstallKind = detectInstallKind) {}

	getStatus(): UpdateStatus {
		return this.status;
	}

	/** Whether a self-update is running right now — DS-12's coordination
	 *  seam: the data-directory composition wires `() =>
	 *  getUpdateOrchestrator().isRunning()` into the copy operation's
	 *  `updateInFlight` (copy-operation.ts refuses `update_in_progress` on
	 *  exactly this flag), so a copy never starts beside a running update.
	 *  A reader only — the flag stays the orchestrator's own. */
	isRunning(): boolean {
		return this.running;
	}

	getDbSnapshotPath(): string | null {
		return this.dbSnapshotPath;
	}

	triggerUpdate(): { accepted: boolean; reason?: string } {
		if (this.running) {
			return { accepted: false, reason: "An update is already in progress." };
		}

		// DS-7 of the data-directory switch plan: a running copy operation
		// holds the library's consistent view until its publication — an
		// update started beside it would swap the program (and exit the
		// process) mid-copy. The coordinator's own gate answers the mirror
		// refusal (a copy never starts beside a running update); this is
		// the update's half of the same boundary. A stable reason code,
		// never a sentence: wave 4's interface maps it.
		if (getActiveCopyOperation() !== null) {
			return { accepted: false, reason: COPY_IN_PROGRESS };
		}

		const installKind = this.detectInstallKindForRun();
		if (!canSelfUpdateInstallKind(installKind)) {
			return { accepted: false, reason: selfUpdateUnavailableReason(installKind) };
		}

		// The npm channel updates through the package manager, which needs no
		// install directory and cannot use the swap pipeline. Branch before the
		// IS_COMPILED/installDir guards below — both are about a binary install
		// and would reject a perfectly updatable npm one.
		if (installKind === "npm") {
			this.running = true;
			void this.runNpmPipeline();
			return { accepted: true };
		}

		if (!IS_COMPILED) {
			return { accepted: false, reason: "Self-update is unavailable in dev builds." };
		}
		const installDir = resolveInstallDir();
		if (!installDir) {
			return { accepted: false, reason: "Could not resolve install directory." };
		}

		this.running = true;
		void this.runPipeline(installDir);
		return { accepted: true };
	}

	/**
	 * Update pipeline for the npm channel: check → confirm the version is on
	 * npm → snapshot the DB → `bun add -g` → exit.
	 *
	 * Structurally the same as runPipeline, minus everything that exists to
	 * make a file swap survivable. Note there is no fatal branch: see
	 * npm-update.ts for why every failure here leaves the install intact.
	 */
	private async runNpmPipeline(): Promise<void> {
		this.status = {
			...INITIAL_STATUS,
			phase: "checking",
			startedAt: Date.now(),
			currentVersion: getCurrentVersion(),
		};

		try {
			// requirePlatformAsset:false — the registry, not the release page,
			// is where this channel gets its bits. macOS and arm64 have no
			// release archive at all and must still see updates.
			const check = await checkForUpdate({ requirePlatformAsset: false });
			if (!check) {
				this.fail("soft", "Could not reach GitHub to look up the latest release.", "checking", null);
				return;
			}
			if (!check.updateAvailable) {
				this.fail("soft", "Already running the latest version.", "checking", null);
				return;
			}

			this.status = { ...this.status, targetVersion: check.latestVersion, phase: "preflight" };

			// A GitHub release becomes visible the instant it is published, but
			// the npm publish job runs after that. Installing here would 404.
			const lookup = await isVersionPublished(check.latestVersion);
			if (lookup.kind === "not-published") {
				this.fail(
					"soft",
					`v${check.latestVersion} has been released but is not on npm yet. It usually appears within a few minutes — try again shortly.`,
					"preflight",
					null,
				);
				return;
			}
			if (lookup.kind === "lookup-failed") {
				this.fail(
					"soft",
					`Could not reach the npm registry to confirm v${check.latestVersion} is available (${lookup.detail}).`,
					"preflight",
					null,
				);
				return;
			}

			// Same recovery point the binary pipeline takes. `bun add -g` cannot
			// corrupt the install, but the NEW version's migrations run against
			// the existing database on first boot, and that is not reversible.
			// DS-7: the snapshot targets the BOOTED root (the memo the boot
			// wrote), never a re-derivation — the running process stays on its
			// confirmed root until exit.
			const snapshotTarget = resolveUpdateSnapshotTarget();
			if (!snapshotTarget.ok) {
				this.fail("soft", snapshotTarget.refusal, "preflight", null);
				return;
			}
			const snapshot = await snapshotDatabase(snapshotTarget.dbPath, snapshotTarget.dataDir, check.latestVersion);
			if (!snapshot.ok) {
				this.fail("soft", snapshot.message ?? "Could not create a pre-update database backup.", "preflight", null);
				return;
			}
			this.dbSnapshotPath = snapshot.path;
			console.log(`[update-orchestrator] pre-update database snapshot: ${snapshot.path}`);

			this.status = { ...this.status, phase: "installing-package", downloadProgress: null };
			await installPackageVersion(check.latestVersion, (output) => {
				console.log(`[npm-update] ${output}`);
			});

			this.status = {
				...this.status,
				phase: "done",
				downloadProgress: null,
				targetVersion: check.latestVersion,
			};
			this.finishAndExit();
		} catch (err) {
			this.fail(
				"soft",
				err instanceof Error ? err.message : String(err),
				this.status.phase,
				err,
			);
		}
	}

	private async runPipeline(installDir: string): Promise<void> {
		this.status = {
			...INITIAL_STATUS,
			phase: "checking",
			startedAt: Date.now(),
			currentVersion: getCurrentVersion(),
		};

		try {
			await cleanupOldInstall(installDir);

			const check = await checkForUpdate();
			if (!check) {
				this.fail("soft", "Could not reach GitHub to look up the latest release.", "checking", null);
				return;
			}
			if (!check.updateAvailable) {
				this.fail("soft", "Already running the latest version.", "checking", null);
				return;
			}

			this.status = { ...this.status, targetVersion: check.latestVersion };

			const release = await fetchReleaseAssets(check.latestTag);
			if (!release) {
				this.fail("soft", "Could not fetch the release asset list from GitHub.", "checking", null);
				return;
			}

			// Recovery point before anything touches the install. Failing to take
			// one aborts rather than proceeding: an update with no way back is
			// exactly what this plan exists to prevent. DS-7: the snapshot
			// targets the BOOTED root (the memo the boot wrote), never a
			// re-derivation — the running process stays on its confirmed root
			// until exit.
			const snapshotTarget = resolveUpdateSnapshotTarget();
			if (!snapshotTarget.ok) {
				this.fail("soft", snapshotTarget.refusal, "checking", null);
				return;
			}
			const snapshot = await snapshotDatabase(snapshotTarget.dbPath, snapshotTarget.dataDir, check.latestVersion);
			if (!snapshot.ok) {
				this.fail("soft", snapshot.message ?? "Could not create a pre-update database backup.", "checking", null);
				return;
			}
			this.dbSnapshotPath = snapshot.path;
			console.log(`[update-orchestrator] pre-update database snapshot: ${snapshot.path}`);

			const newVersion = await downloadAndSwap(release, installDir, {
				onPhase: (phase) => {
					this.status = { ...this.status, phase, downloadProgress: null };
				},
				onDownloadProgress: (_url, receivedBytes, totalBytes) => {
					if (receivedBytes === undefined) return;
					this.status = {
						...this.status,
						downloadProgress: {
							receivedBytes,
							totalBytes: totalBytes ?? null,
						},
					};
				},
			});

			// Swap completed. Set phase to "done" so the SPA can show the
			// "Updated to X.X.X — Restart Vibe Tavern" screen, then exit.
			this.status = {
				...this.status,
				phase: "done",
				downloadProgress: null,
				targetVersion: newVersion,
			};

			this.finishAndExit();
		} catch (err) {
			const phase = this.status.phase;
			if (err instanceof SoftUpdateError) {
				// Pre-swap failure: install untouched, safe to retry.
				this.fail(
					"soft",
					err.message,
					phase,
					err.cause instanceof Error ? err.cause : err,
				);
				return;
			}
			// Swap failure or any other unexpected throw: the install may be in
			// a mixed old/new state. Treat as fatal — user must re-download.
			this.fail(
				"fatal",
				err instanceof Error ? err.message : String(err),
				phase,
				err,
			);
		}
	}

	private fail(
		kind: UpdateFailureKind,
		message: string,
		phase: UpdateOrchestratorPhase,
		cause: unknown,
	): void {
		const errObj = cause instanceof Error ? cause : null;
		this.status = {
			...this.status,
			phase: "error",
			error: {
				kind,
				message,
				phase,
				stack: errObj?.stack ?? null,
				raw: cause !== null && cause !== undefined ? String(cause) : null,
			},
			downloadProgress: null,
		};
		this.running = false;
		// Verbose server-side log for diagnosis — the UI gets the same payload.
		console.error(`[update-orchestrator] ${kind} failure at "${phase}":`, message);
		if (errObj?.stack) console.error(errObj.stack);
	}

	/**
	 * Let the SPA observe the terminal "done" status, then shut down.
	 *
	 * The grace period is longer than the SPA's 500 ms status poll so the happy
	 * path is deterministic rather than a race. Missing it is still safe: the
	 * SPA treats a dropped connection after "swapping" as a completed update.
	 */
	private finishAndExit(): void {
		setTimeout(() => {
			// shutdownAfterUpdate is async: it awaits the registered shutdown hook
			// (server stop + bridge close) before calling exit(0). The `void` keeps
			// the setTimeout callback synchronous; the awaited cleanup completes
			// before process.exit runs inside the function.
			void shutdownAfterUpdate(stopRuntimeServer, (code) => process.exit(code));
		}, EXIT_GRACE_MS);
	}

	reset(): void {
		if (this.running) return;
		this.status = INITIAL_STATUS;
	}
}

let singleton: UpdateOrchestrator | null = null;

export function getUpdateOrchestrator(): UpdateOrchestrator {
	if (!singleton) singleton = new UpdateOrchestrator();
	return singleton;
}

// The install-kind classifier (InstallKind, classifyInstallKind,
// detectInstallKind, canSelfUpdateInstallKind) lives in ./install-kind.js —
// the leaf this file and the location policy both read (see its header).

function selfUpdateUnavailableReason(kind: Exclude<InstallKind, "standalone" | "npm">): string {
	return kind === "dev"
		? "Self-update is unavailable in dev builds."
		: `Self-update is unavailable for ${kind} installations.`;
}

export function canSelfUpdate(): boolean {
	return canSelfUpdateInstallKind(detectInstallKind());
}
