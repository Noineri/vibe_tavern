/**
 * The restore hold (DATA_BACKUP_RESTORE_PLAN wave 9, RV-6): the ONE state
 * — idle, preparing, staged, applying — that says whether a restore staging is
 * running or has been staged and is awaiting the process's exit, or whether
 * a live merge is writing into the database right now. It
 * replaces the bare module flag `runStagingExclusive` used before: a flag
 * released the moment the staging RETURNED let a second staging overwrite
 * the first's pending marker within the exit grace (the review measured
 * 48 ms), and let every data-changing request write into a library that was
 * about to be replaced — the write landing in no library at all.
 *
 * States and the answers they produce:
 * - `idle` — nothing is staged; everything answers normally.
 * - `preparing` — a staging is in flight (set before the first await, so a
 *   second call in the same tick deterministically sees it). A second
 *   staging is the named Conflict `staging_in_progress`, exactly as before.
 * - `staged` — a staging COMPLETED: the marker is on disk and the process
 *   is about to exit for the swap. A further staging is the named Conflict
 *   `restore_already_staged` — a reason of its own, never the in-flight
 *   one. The API's grace-window middleware (restore-hold-middleware.ts,
 *   mounted in createApp) reads this state to answer every data-changing
 *   request with the named 503 `restore_staged_awaiting_restart` while it
 *   lasts; reads, the health check and the backup staging/upload routes
 *   pass (the staging routes to the domain, which answers with its own
 *   refusals — the upload path is how the user stages a repair, and the
 *   owner's rule of 2026-12-12 blocks nothing there).
 * - `applying` (BR-13) — a live merge (the merge without a restart — the
 *   owner's decisions quoted in DATA_BACKUP_RESTORE_PLAN item 17) is about
 *   to write, or is writing, into the live database. The merge's apply step
 *   enters it (`beginRestoreApply`, from `preparing` — the staging gate has
 *   then already refused every competing staging) and the merge's `finally`
 *   leaves it (`endRestoreApply`), EITHER WAY the merge ended; nothing may
 *   sit in this state after the merge's finally — there is no lift timer
 *   here, the finally is the only exit and the apply's caller owns it. The
 *   staging gate completes the merge's run as `applied` (runStaging-
 *   Exclusive's completion parameter): the hold never passes through
 *   `staged` on the merge's success path, and no lift timer is armed for
 *   a state that is not the merge's. While it
 *   lasts the middleware refuses every write with the named 503
 *   `restore_merge_in_progress` (same pass list as under `staged`), and a
 *   staging asked for during an apply is the named Conflict
 *   `staging_in_progress` — the apply is the in-flight work a second
 *   staging must not overwrite.
 *
 * A staging that FAILS returns the hold to `idle` — the server keeps
 * serving so the user can pick another archive (the BR-6 contract). The
 * gate's `staged` completion (the replace's and the recovery stagings'
 * default) leaves the hold at `staged` until the process ends — and NO
 * LONGER than the exit grace plus a short margin: the lift timer
 * below returns it to `idle` by itself. Why: an exit that did not happen
 * (a crash of the exit path, a test process, any future wiring that skips
 * the updater's ending) must not leave the owner with a Vibe Tavern that
 * refuses everything — the marker on disk is then what the next staging
 * supersedes, exactly as one staging supersedes another today. The margin
 * is the subject of its own fake-timer test; never a bare sleep.
 */

/** How long the process stays alive after a completed staging so the
 *  route's `{ restartRequired: true }` answer flushes to the client before
 *  the port closes — the updater's grace, applied to the restore route's
 *  single response. MOVED HERE from api/routes/backup.ts (RV-6): the lift
 *  window below is derived from it, and the domain cannot import from the
 *  api layer — the route re-exports it, so every importer keeps its path. */
export const RESTORE_EXIT_GRACE_MS = 1_500;

/** The short margin OVER the exit grace the staged hold may live: the exit
 *  is scheduled at the grace, so the lift at grace + margin fires only when
 *  the exit did not happen. One derivation of "no longer than the exit
 *  grace plus a short margin". */
export const RESTORE_HOLD_LIFT_MARGIN_MS = 500;

export type RestoreHoldState = "idle" | "preparing" | "staged" | "applying";

let hold: RestoreHoldState = "idle";
let liftTimer: ReturnType<typeof setTimeout> | null = null;

/** The current hold — what the single-flight gate and the grace-window
 *  middleware read. */
export function getRestoreHold(): RestoreHoldState {
	return hold;
}

/** `idle` → `preparing`. The caller (runStagingExclusive) has already
 *  refused the two non-idle states; this is the unconditional set. */
export function beginRestorePreparation(): void {
	if (liftTimer !== null) {
		clearTimeout(liftTimer);
		liftTimer = null;
	}
	hold = "preparing";
}

/** `preparing` → `staged`, arming the lift timer. The staged hold lives no
 *  longer than the exit grace plus the margin above: if the process is
 *  still alive after that, the hold lifts by itself and the marker on disk
 *  is what the next staging supersedes. The timer is NOT unref'd on
 *  purpose: the lift must happen in exactly the abnormal path where the
 *  process is alive and serving, and a completed staging always has the
 *  route's own exit scheduled ahead of it. */
export function completeRestoreStaging(): void {
	hold = "staged";
	if (liftTimer !== null) clearTimeout(liftTimer);
	liftTimer = setTimeout(liftStagedHold, RESTORE_EXIT_GRACE_MS + RESTORE_HOLD_LIFT_MARGIN_MS);
}

/** `preparing` → `idle` — a staging that failed releases everything at
 *  once (the old flag's finally, kept). */
export function abandonRestoreStaging(): void {
	hold = "idle";
}

/** `preparing` → `applying` (BR-13): a live merge is about to write into
 *  the live database. The caller is the merge's apply step (live-merge-
 *  restore.ts wires it, BR-13c) — by its staging gate's contract the hold
 *  is `preparing` when the apply begins, and the merge's own `finally` is
 *  the only path out (`endRestoreApply`). */
export function beginRestoreApply(): void {
	hold = "applying";
}

/** `applying` → `idle` — the merge's apply has ended, EITHER WAY it ended:
 *  the merge's `finally` calls this unconditionally, so no failure inside
 *  the apply can leave the server refusing every write. Nothing may sit in
 *  `applying` after the merge's finally. */
export function endRestoreApply(): void {
	hold = "idle";
}

function liftStagedHold(): void {
	liftTimer = null;
	if (hold === "staged") hold = "idle";
}

/**
 * Test seam: force the hold back to `idle` and drop the lift timer. The
 * hold is process-global on purpose (one install, one stager per process),
 * so every test file that completes a staging resets it between tests and
 * in `afterAll` — the same discipline as a registry reset, without which a
 * later file in the shared api-suite process would find the hold still
 * `staged` from a staging that completed milliseconds before.
 */
export function __resetRestoreHoldForTests(): void {
	if (liftTimer !== null) {
		clearTimeout(liftTimer);
		liftTimer = null;
	}
	hold = "idle";
}
