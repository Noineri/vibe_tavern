/**
 * The recovery app (SU-11/A — owner decision of 2026-12-07): what a refused
 * or failed start serves instead of a dead end. The SAME app bundle as the
 * real app (through `mountStaticFrontend`) plus ONE read-only endpoint,
 * `/api/recovery/status`, that says what happened — the recovery screen (a
 * later unit) is drawn from it. Built by recovery-mode.ts for the prod/
 * standalone handler swap and by the web dev server for its in-process API.
 *
 * The restore action (SU-11/B2): with `actions` the app also serves the
 * restore button's server side — the backups list, the restore staging, the
 * exit for restart — and the status grows the action token and the last
 * restore's recorded outcome (contract shapes: api/contract/recovery-api.ts).
 * The restore endpoint has no login and cannot have one: the access password
 * lives in the database, and in recovery mode the database is never opened.
 * So it answers ONLY a request from the machine the server runs on (the ONE
 * `isDirectLocalRequest` predicate) AND only with the token this process
 * handed to that machine alone via the status. The token's job (SU-12/A2)
 * is that a FOREIGN PAGE cannot act: it cannot read the status through the
 * origin guard and so cannot learn the token, and it cannot attach a custom
 * header across origins without passing that same guard. It does NOT stop a
 * request the predicate itself admits — a request relayed by something on
 * this host that the predicate cannot see (a reverse proxy on the same
 * machine) receives the token in the status and can act; the predicate is
 * the boundary for that, not the token.
 *
 * The retry action (SU-11/B3): the same gate guards ONE more route,
 * POST /api/recovery/retry — run the start again in this same process. It is
 * safe exactly while the failed attempt had not opened the store yet (nothing
 * was created or touched, so the retry changes nothing but the outcome); past
 * that point the route answers the named 409 and the screen says "start the
 * application again" instead. One retry at a time. The 202 goes out BEFORE
 * the retry runs: the start takes seconds to minutes, and the loading page is
 * already the progress display — the wiring's retry puts it back in place for
 * the browser's reload, it polls `/health`, and reloads into whatever the
 * re-run start puts in the handler's place.
 *
 * The damaged marker's choice (OF-6 — the owner's decision of 2026-12-13,
 * with the explicit confirmation): a start refused over a damaged
 * pending-restore marker whose swap material the disk cannot explain no
 * longer dead-ends on the recovery screen. The status grows the choice as
 * the screen may offer it right now (`startAnyway`: the damaged-marker
 * module's own disk derivation — the marker the hook cannot act on, the
 * unexplained material, the live database standing — folded with the action
 * slot and the store's state, so the screen never offers what the action
 * route would refuse), and the same gate guards ONE more route,
 * POST /api/recovery/start-anyway: the confirmed press sets the damaged
 * marker aside by a rename through the ONE set-aside the boot's own
 * damaged-marker rule uses (exactly one thing moves, never deleted), records
 * the outcome the Data section renders as "the replacement may have reached
 * the database — check your data" (reason `damaged_marker_start_anyway`),
 * and runs the start again in this same process through the retry seam — the
 * 202 out before the rerun, the retry route's own contract. Restore, retry
 * and start-anyway share one action slot. The choice is offered only while the
 * live database file stands (the supervisor's reading of the owner's rule: a
 * start without it would open an empty install and look like a total loss;
 * the restore button stays the way in every case).
 *
 * The steps' truth over that refusal (OF-9, 2026-12-14): the live check of
 * OF-6's start showed the screen still telling the user to press Retry over
 * a damaged marker — a retry re-runs the start the marker refuses again. The
 * status carries the refusal as the wire fact `refusedOverDamagedMarker`
 * (the ONE reason list read on the server; the web never re-derives it), and
 * the screen's first step names what works there instead: restoring from a
 * backup, and — while `startAnyway.available` stands — the start without
 * restoring.
 *
 * These routes never answer 401: the web client's single fetch seam reads a
 * 401 from our API as a dead mobile token — a remote viewer of recovery mode
 * must see the 403 notice, not lose a valid token. `/health` keeps its
 * minimal `recovery` object for everyone — it is how the loading page learns
 * to reload. WITHOUT `actions` the app is exactly what SU-11/A built:
 * read-only, no gates, no token — and the status's `startAnyway` answers
 * `available: false` (there is no data dir to read).
 */

import { timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { compress } from "hono/compress";

import { RECOVERY_TOKEN_HEADER, recoveryRestoreRequestSchema } from "@vibe-tavern/api-contracts";

import { apiNotReadyResponse } from "./loading-placeholder.js";
import { readPendingRestoreResult } from "./pending-restore.js";
import { findDamagedMarkerChoice, isDamagedMarkerRefusalReason, startDamagedMarkerAnyway } from "./pending-restore-damaged-marker.js";
import { createRemoteAddressMiddleware, bunServerPeerAddress } from "./remote-address.js";
import { createConfiguredOriginGuardMiddleware } from "./request-origin-guard.js";
import { mountStaticFrontend } from "./static-frontend.js";
import type { StartupFailure } from "./startup-failure.js";
import { classifyStartupCause } from "./startup-failure.js";
import type { AutoBackupLog } from "../domain/backup/auto-backup-service.js";
import type { ReadRunningMigrationJournal } from "../domain/backup/backup-validator.js";
import { readRestoreProgressSnapshot } from "../domain/backup/restore-progress.js";
import { isDirectLocalRequest } from "../domain/mobile-access/direct-local.js";
import { listRestorableArchives, stageRecoveryRestore } from "../domain/backup/restore-service.js";
import { shutdownAfterUpdate } from "../domain/update/update-orchestrator.js";
import { RESTORE_EXIT_GRACE_MS } from "../api/routes/backup.js";
import { createDataDirectoryRoutes } from "../api/routes/data-directory.js";
import type { DataDirectoryRuntimeApi } from "../api/contract/data-directory-api.js";
import { conflict, domainErrorToJson, httpStatusForDomainError, isDomainError, unprocessable, validation } from "../shared/errors.js";

/**
 * What a recovery app needs to act (SU-11/B2). Absent: the app is SU-11/A's
 * read-only status app, byte for byte. Present: the recovery routes are
 * served and gated.
 */
export interface RecoveryActions {
	readonly dataDir: string;
	/**
	 * The install's live SQLite database file path, resolved by the wiring
	 * from the same seam the store open uses (`VIBE_TAVERN_DB_PATH` honoured
	 * there) — never recomputed here. The damaged marker's choice (OF-6) is
	 * offered only while the file stands, and the start-anyway action hands
	 * the same path to that derivation.
	 */
	readonly dbPath: string;
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/** The application's own migration journal (SU-12/A1): when the current
	 *  database cannot give its journal, the staging compares the copy with
	 *  this instead of refusing — a restore may run over a damaged file. */
	readonly readApplicationMigrationJournal: ReadRunningMigrationJournal;
	/** Stops serving and exits — the updater's path, scheduled once a restore is staged. */
	readonly stopServer: () => boolean | Promise<boolean>;
	readonly exit: (code: number) => void;
	/** Runs the shutdown after the grace window. Injectable so a test never waits on a timer. Default: the restore route's window (`RESTORE_EXIT_GRACE_MS`). */
	readonly scheduleShutdown?: (run: () => Promise<void>) => void;
	readonly log: AutoBackupLog;
	/** The request's peer address for the local gate. Default: the Bun server's `requestIP`; `"unknown"` without a server. */
	readonly peerAddress?: (request: Request, server: Bun.Server<undefined> | undefined) => string | undefined;
	/** Default: 32 cryptographically random bytes as hex. Injectable for tests. */
	readonly createToken?: () => string;
	/**
	 * The rename seam for the damaged-marker set-aside (OF-6) — the bounded
	 * sharing-violation retry by default (the same seam every other rename of
	 * the boot goes through); injectable so tests can fail the set-aside on a
	 * named destination without touching the filesystem.
	 */
	readonly rename?: (from: string, to: string) => Promise<void>;
	/**
	 * Runs the start again, the wiring's own way (SU-11/B3): the retry route
	 * accepts, answers, and calls this in the background. The wiring puts the
	 * loading page (the dev server: the not-ready handler) back in place and
	 * re-runs the start; on a second failure it builds a NEW recovery app with
	 * the NEW failure and the SAME actions — so a second retry stays possible.
	 */
	readonly retry: () => Promise<void>;
}

export interface RecoveryAppDeps {
	readonly failure: StartupFailure;
	/** The running server's version (the backup manifest's `getCurrentVersion`); null when unknown — the copied error description names it. */
	readonly appVersion: string | null;
	/** ISO UTC: when THIS process began its start — how the screen tells that a recorded restore outcome belongs to THIS start. */
	readonly bootStartedAt: string;
	readonly staticDir?: string;
	readonly embeddedWebFiles?: ReadonlyMap<string, Blob>;
	readonly actions?: RecoveryActions;
	/**
	 * DS-12's pre-store data-directory recovery slice — the boot's NAMED
	 * location states and their actions (api/routes/data-directory.ts's
	 * createDataDirectoryRoutes), mounted here when the composition built
	 * one from the caught failure (server-runtime's catch; any other
	 * failure mounts nothing). The routes carry their OWN direct-local
	 * gate — the recovery token is not theirs to demand.
	 */
	readonly dataDirectory?: Pick<DataDirectoryRuntimeApi, "readRecoveryStatus" | "runRecoveryAction">;
}

export const RECOVERY_STATUS_PATH = "/api/recovery/status";
export const RECOVERY_BACKUPS_PATH = "/api/recovery/backups";
export const RECOVERY_RESTORE_PATH = "/api/recovery/restore";
export const RECOVERY_RESTORE_PROGRESS_PATH = "/api/recovery/restore/progress";
export const RECOVERY_RETRY_PATH = "/api/recovery/retry";
export const RECOVERY_START_ANYWAY_PATH = "/api/recovery/start-anyway";

const RECOVERY_LOCAL_MESSAGE =
	"The recovery endpoints answer only on the machine running Vibe Tavern.";
const RECOVERY_TOKEN_MESSAGE = "This recovery action requires the recovery token from the status endpoint.";

/** 32 cryptographically random bytes, spelled as hex. */
function defaultCreateToken(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The restore route's window (RESTORE_EXIT_GRACE_MS): the answer flushes, then the exit. */
function defaultScheduleShutdown(run: () => Promise<void>): void {
	setTimeout(() => {
		void run();
	}, RESTORE_EXIT_GRACE_MS);
}

/** Constant-time token comparison — `timingSafeEqual` demands equal lengths, so unequal ones refuse first. */
function tokenMatches(provided: string, expected: string): boolean {
	const providedBytes = Buffer.from(provided, "utf8");
	const expectedBytes = Buffer.from(expected, "utf8");
	if (providedBytes.length !== expectedBytes.length) return false;
	return timingSafeEqual(providedBytes, expectedBytes);
}

/**
 * The recovery app's error mapping — exported because the never-401 contract
 * is pinned with a route that throws an unauthorized `DomainError` (no
 * recovery route can be made to throw one today, by design). The real app's
 * handler carries many domain-specific branches that cannot occur here —
 * compose the shared functions, never copy it.
 */
export function recoveryErrorResponse(err: Error, c: Context): Response {
	if (isDomainError(err)) {
		const json = domainErrorToJson(err);
		const status = httpStatusForDomainError(err);
		// The recovery contract (SU-11/B2, mechanical since SU-11/B3): these
		// routes NEVER answer 401 — the web's single fetch seam reads a 401
		// from our API as a dead mobile token and raises the "session revoked"
		// screen. No code path throws an unauthorized error here; if one ever
		// does, the SAME body answers 403 instead.
		// `wired`'s type is the mapping function's own return type, INFERRED —
		// no annotation, no hand-kept list anywhere (SU-12/A2).
		const wired = status === 401 ? 403 : status;
		// The ONE status outside Hono's own union is answered here, through
		// the same shape c.json builds — Hono's StatusCode carries no 499 (its
		// UnofficialStatusCode is -1), so a cast would have to lie by omitting
		// exactly this status (the old hand-kept list did). No cast anywhere:
		// `wired` IS the mapping function's own return type (SU-12/A2).
		if (wired === 499) {
			return new Response(JSON.stringify(json), {
				status: 499,
				headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
			});
		}
		return c.json(json, wired, { "Cache-Control": "no-store" });
	}
	console.error("[recovery] unhandled error:", err);
	return c.json({ error: { kind: "Internal", message: err instanceof Error ? err.message : "Unknown server error" } }, 500, {
		"Cache-Control": "no-store",
	});
}

export async function createRecoveryApp(deps: RecoveryAppDeps): Promise<Hono> {
	const app = new Hono();

	// The same middlewares createApp starts with: the recovery app is
	// reachable from browsers exactly like the real one, the peer address is
	// set through the ONE remote-address middleware, and the guard keeps
	// foreign sites from reading the recovery state.
	app.use("*", compress());
	app.use("*", createRemoteAddressMiddleware(deps.actions?.peerAddress ?? bunServerPeerAddress));
	app.use("*", createConfiguredOriginGuardMiddleware());

	app.onError(recoveryErrorResponse);

	// 503, NOT 200: docker's healthcheck, the smoke scripts and
	// scripts/test-instance.ts treat a 200 as "the app is usable" — in
	// recovery mode it is not. And NO Retry-After: nothing is still coming,
	// so a poller must not be told to wait (the loading page's poll reloads
	// on this shape instead of spinning forever). For everyone — it is how
	// the loading page learns to reload.
	app.get("/health", (c) => {
		return c.json(
			{
				ok: false,
				service: "vibe-tavern-api",
				error: "Server could not start — recovery mode",
				recovery: {
					stage: deps.failure.stage,
					storageUpdate: deps.failure.storageUpdate,
					storeOpened: deps.failure.storeOpened,
				},
			},
			503,
			{ "Cache-Control": "no-store" },
		);
	});

	// OF-9: the damaged-note refusal fact — derived from the failure alone
	// (THIS start's own recorded outcome was a refusal of a damaged-marker
	// kind, through the ONE reason list), so it is computed ONCE here and sent
	// by BOTH status branches: the actions branch folds it into the
	// startAnyway offer below, and the read-only branch sends it beside the
	// folded-shut choice. The recovery screen keys its steps on this wire fact
	// — the web never re-derives the server's reason list.
	const refusedOverDamagedMarker =
		deps.failure.restoreAtThisStart !== null &&
		deps.failure.restoreAtThisStart.status === "failed" &&
		isDamagedMarkerRefusalReason(deps.failure.restoreAtThisStart.reason);

	if (deps.actions) {
		const actions = deps.actions;
		// Created once per app, handed out HERE — to a local peer — and
		// nowhere else; the action endpoints demand it back.
		const actionToken = (actions.createToken ?? defaultCreateToken)();
		const isLocalPeer = (c: Context): boolean =>
			isDirectLocalRequest({ remoteIp: c.get("remoteIp"), url: new URL(c.req.url), headers: c.req.raw.headers });
		// The ONE 403 shape (SU-12/A2): an optional `details` extension — the
		// shared error kinds have no Forbidden, and a second response shape
		// beside this helper is forbidden. Only the token mismatch carries a
		// reason; the non-local answer stays bare.
		const forbidden = (c: Context, message: string, details?: Record<string, unknown>): Response =>
			c.json({ error: { kind: "Forbidden", message, ...(details === undefined ? {} : { details }) } }, 403, {
				"Cache-Control": "no-store",
			});
		// The ONE action gate (SU-11/B3): the local peer first (a non-local
		// request never even names an archive or reaches the retry), then the
		// token — one function, three callers (restore, retry, start-anyway),
		// so a refusal answers exactly the same on all of them. The token mismatch (SU-12/A2)
		// carries a code so the screen can tell a local operator with a stale
		// token apart from a remote viewer.
		const requireLocalActionPeer = (c: Context): Response | null => {
			if (!isLocalPeer(c)) return forbidden(c, RECOVERY_LOCAL_MESSAGE);
			const provided = c.req.header(RECOVERY_TOKEN_HEADER);
			if (provided === undefined || !tokenMatches(provided, actionToken)) {
				return forbidden(c, RECOVERY_TOKEN_MESSAGE, { reason: "token_mismatch" });
			}
			return null;
		};
		// App-local exclusion: the boot can consume the same marker that restore
		// writes and start-anyway moves. The stager still takes the separate,
		// process-wide restore hold. A completed staging keeps this slot through
		// shutdown grace so no other action can touch that marker before exit.
		let action: "idle" | "staging" | "rerunning" | "exitScheduled" = "idle";
		let rerunGeneration = 0;
		const requireExitNotScheduled = (): void => {
			if (action === "exitScheduled") {
				throw conflict("A restore is already staged — this process is about to exit; start the application again.", {
					reason: "exit_scheduled",
				});
			}
		};
		const requireIdle = (expectedRerun = rerunGeneration): void => {
			if (action === "staging") {
				throw conflict("A replace-restore staging is already in progress.", { reason: "staging_in_progress" });
			}
			if (action === "rerunning" || expectedRerun !== rerunGeneration) {
				throw conflict("A retry is already running.", { reason: "retry_in_progress" });
			}
		};
		const requireRetrySafe = (): void => {
			if (deps.failure.storeOpened !== false) {
				throw conflict("This failure has already opened the store — a same-process retry is not safe; start the application again.", {
					reason: "retry_not_safe",
				});
			}
		};

		app.get(RECOVERY_STATUS_PATH, async (c) => {
			if (!isLocalPeer(c)) return forbidden(c, RECOVERY_LOCAL_MESSAGE);
			const lastRestore = await readPendingRestoreResult(actions.dataDir);
			// OF-6: the damaged marker's choice — the ONE derivation (the
			// damaged-marker module's own disk scan) answers whether the screen
			// may offer Start anyway, and the offer stands only over THIS
			// start's own refusal of a damaged-marker kind (the hoisted
			// `refusedOverDamagedMarker`, OF-9's wire fact; a begun swap's
			// refusal or a start that never answered over a marker must not
			// offer it). The offer waits while another action owns the slot
			// and stays closed once the failed attempt opened the store — the
			// same preconditions the action route runs, so the screen never
			// offers what the route would refuse. The evidence rides only with
			// a STANDING offer: a folded one has no fact to stand on (the disk
			// below it may be about to change again).
			const choice = await findDamagedMarkerChoice({ dataDir: actions.dataDir, dbPath: actions.dbPath, log: actions.log });
			const choiceAvailable = choice !== null && refusedOverDamagedMarker && action === "idle" && deps.failure.storeOpened === false;
			return c.json(
				{
					ok: false,
					recovery: {
						failure: deps.failure,
						appVersion: deps.appVersion,
						bootStartedAt: deps.bootStartedAt,
						actionToken,
						lastRestore,
						refusedOverDamagedMarker,
						startAnyway: {
							available: choiceAvailable,
							evidence: choiceAvailable && choice !== null ? choice.evidence : null,
						},
					},
				},
				200,
				{ "Cache-Control": "no-store" },
			);
		});

		app.get(RECOVERY_BACKUPS_PATH, async (c) => {
			if (!isLocalPeer(c)) return forbidden(c, RECOVERY_LOCAL_MESSAGE);
			// SU-12/A1: a file vanished mid-list is skipped with one log line —
			// through the actions' own log, never a silent skip.
			return c.json({ backups: await listRestorableArchives(actions.dataDir, { log: actions.log }) }, 200, { "Cache-Control": "no-store" });
		});

		// OF-13: the running restore preparation's step facts — the same
		// record the healthy server's `GET /api/backup/restore/progress`
		// answers, read through the ONE snapshot (the recovery staging
		// reports its own steps into it). The restore dialog polls it while
		// its staging POST is in flight, at the loading placeholder's
		// one-second interval, so the waiting user sees the step the
		// preparation is at instead of one static sentence. Local-only like
		// the backups read beside it: the step facts are the local screen's
		// display; a remote viewer gets the same 403.
		app.get(RECOVERY_RESTORE_PROGRESS_PATH, (c) => {
			if (!isLocalPeer(c)) return forbidden(c, RECOVERY_LOCAL_MESSAGE);
			return c.json(readRestoreProgressSnapshot(), 200, { "Cache-Control": "no-store" });
		});

		app.post(RECOVERY_RESTORE_PATH, async (c) => {
			// In this order: the gate (local peer, token), then the exit window
			// (SU-12/A2), then the body, then the staging. A refusal before the
			// staging never schedules the exit — the server keeps serving so
			// the user can pick another archive.
			const refusal = requireLocalActionPeer(c);
			if (refusal !== null) return refusal;
			requireExitNotScheduled();
			requireIdle();
			const expectedRerun = rerunGeneration;
			// A slow or abandoned body must not occupy the action slot. Recheck
			// before taking it: even a settled rerun can have replaced this app.
			const raw = await c.req.text().catch(() => "");
			requireExitNotScheduled();
			requireIdle(expectedRerun);
			let json: unknown;
			try {
				json = JSON.parse(raw);
			} catch {
				throw validation("Recovery restore body must be JSON.");
			}
			const parsed = recoveryRestoreRequestSchema.safeParse(json);
			if (!parsed.success) throw validation("Invalid recovery restore request.", { issues: parsed.error.issues });
			let staged;
			action = "staging";
			try {
				staged = await stageRecoveryRestore({
					archiveName: parsed.data.name,
					dataDir: actions.dataDir,
					readRunningMigrationJournal: actions.readRunningMigrationJournal,
					readApplicationMigrationJournal: actions.readApplicationMigrationJournal,
					log: actions.log,
				});
			} catch (error) {
				action = "idle";
				// SU-11/P B3: a DomainError passes exactly as today — every named
				// refusal keeps its status, its code and its body. Anything else is
				// the staging's environment failure (the disk filled while the
				// archive was extracted, a folder refused access, a file was held):
				// it becomes the named 422 whose `details.cause` is the ONE
				// classifier's answer, so the dialog can say why in plain words.
				// A named answer no longer logs itself — the failure reaches the
				// actions' log here, with its error. The exit stays unscheduled: it
				// is only ever reached on a completed staging.
				if (isDomainError(error)) throw error;
				const reason = error instanceof Error ? error.message : String(error);
				const errorName = error instanceof Error ? (error.constructor?.name ?? error.name) : typeof error;
				actions.log("[recovery] the restore staging failed:", error);
				throw unprocessable("The restore could not be prepared.", {
					reason: "staging_failed",
					cause: classifyStartupCause({ reason, errorName }),
					detail: reason,
				});
			}
			// The staging completed — marker in place, no restore point BY
			// DEFINITION. ONLY NOW does the process end, through the updater's
			// path: stop serving, exit, never relaunch; the grace lets this
			// very answer reach the client first. The flag goes up BEFORE the
			// scheduling, synchronously — no second request can slip between
			// the check and it.
			action = "exitScheduled";
			// `outcome: "restore"` (FIX-V1): the exit's log line names the staged
			// restore, never an update.
			(actions.scheduleShutdown ?? defaultScheduleShutdown)(() =>
				shutdownAfterUpdate(actions.stopServer, actions.exit, { outcome: "restore" }),
			);
			return c.json(
				{ restartRequired: true, name: staged.archiveName, kind: staged.kind, createdAt: staged.createdAt },
				200,
				{ "Cache-Control": "no-store" },
			);
		});

		// Keep the slot until the background rerun settles, including a sync
		// throw (SU-12/A2). Both rerun routes use this path after reserving it.
		const runRetryInBackground = async (): Promise<void> => {
			rerunGeneration += 1;
			try {
				await actions.retry();
			} catch (error) {
				actions.log("[recovery] the retried start failed:", error);
			} finally {
				action = "idle";
			}
		};
		app.post(RECOVERY_RETRY_PATH, async (c) => {
			// 1. The SAME gate the restore route uses — one function, three
			//    callers (restore, retry, start-anyway); a refusal answers
			//    exactly what the others answer.
			const refusal = requireLocalActionPeer(c);
			if (refusal !== null) return refusal;
			// 2. The exit window (SU-12/A2): the exit's grace outranks every
			//    later check — the process is leaving.
			requireExitNotScheduled();
			// 3. Safe only while the failed attempt had not opened the store:
			//    nothing was created or touched, so running the start again in
			//    this same process changes nothing but the outcome. Past that
			//    point resources are behind — the screen says "start the
			//    application again" and has no button.
			requireRetrySafe();
			// 4. One at a time.
			requireIdle();
			action = "rerunning";
			// 5. The answer goes out first; the retry runs in the background.
			//    The promise is never left to reject unobserved — the failure
			//    goes to the actions' log, and the flag clears either way.
			void runRetryInBackground();
			return c.json({ accepted: true }, 202, { "Cache-Control": "no-store" });
		});

		// The damaged marker's choice (OF-6 — the owner's decision of
		// 2026-12-13, with the explicit confirmation): the screen's confirmed
		// "Start anyway" over a damaged pending-restore marker whose swap
		// material the disk cannot explain. The action moves EXACTLY one
		// thing — the damaged marker, set aside by a rename (never deleted),
		// through the ONE set-aside the boot's own damaged-marker rule uses —
		// records the outcome the Data section renders as the "check your
		// data" warning, and runs the start again in this same process
		// through the retry seam. Every refusal answers BEFORE anything moves.
		app.post(RECOVERY_START_ANYWAY_PATH, async (c) => {
			// 1. The SAME gate — one function, three callers.
			const refusal = requireLocalActionPeer(c);
			if (refusal !== null) return refusal;
			// 2. The exit window (SU-12/A2): the process is leaving.
			requireExitNotScheduled();
			// 3. Safe only while the failed attempt had not opened the store —
			//    the same precondition the retry route runs.
			requireRetrySafe();
			// 3b. The choice's first condition: THIS start's own outcome was a
			//     refusal over a marker the hook could not act on (a damaged-
			//     marker reason) — the same precondition the status fact folds,
			//     so a stale screen cannot act on a state the offer never
			//     stood for. The disk below is re-verified by the action.
			if (!refusedOverDamagedMarker) {
				throw conflict("The failed start was not a refusal over a damaged pending-restore marker — this choice does not apply.", {
					reason: "start_anyway_unavailable",
				});
			}
			// 4. Take the same slot the retry route holds; it
			//    goes up BEFORE the action so no second request can slip in
			//    behind the check, and clears on every refusal path below.
			requireIdle();
			action = "rerunning";
			try {
				// 5. The action itself — the disk re-checked NOW (the screen's
				//    fact may be stale), then the set-aside and the record. The
				//    answer waits for it: a failed set-aside must answer its
				//    named 422, never a 202 whose work then fails.
				const outcome = await startDamagedMarkerAnyway({
					dataDir: actions.dataDir,
					dbPath: actions.dbPath,
					move: actions.rename,
					log: actions.log,
				});
				if (outcome.kind === "unavailable") {
					throw conflict(
						"The damaged marker is no longer standing over unexplained swap material — this choice is out of date; use Retry or start the application again.",
						{ reason: "start_anyway_unavailable" },
					);
				}
				if (outcome.kind === "set-aside-failed") {
					throw unprocessable("The damaged marker could not be set aside — it may be held by another program.", {
						reason: "set_aside_failed",
					});
				}
			} catch (error) {
				action = "idle";
				throw error;
			}
			// 6. The answer goes out first; the rerun runs in the background —
			//    the start takes seconds to minutes and the loading page is
			//    already the progress display (the retry route's own contract,
			//    and the same never-unobserved-rejection shape).
			void runRetryInBackground();
			return c.json({ accepted: true }, 202, { "Cache-Control": "no-store" });
		});
	} else {
		app.get(RECOVERY_STATUS_PATH, (c) => {
			return c.json(
				{
					ok: false,
					recovery: {
						failure: deps.failure,
						appVersion: deps.appVersion,
						bootStartedAt: deps.bootStartedAt,
						// OF-9: the refusal fact rides here too — it derives from the
						// failure alone, no data dir needed.
						refusedOverDamagedMarker,
						// OF-6: the read-only app has no data dir to read — the
						// choice is never offered from here, but the status's
						// shape stays the one contract.
						startAnyway: { available: false, evidence: null },
					},
				},
				200,
				{ "Cache-Control": "no-store" },
			);
		});

		// OF-13: the progress route's read-only twin — no staging can run on
		// this app (there is no restore route), so the ONE snapshot answers
		// inactive; the shape stays the one contract. Ungated like the status
		// above: it carries no secret.
		app.get(RECOVERY_RESTORE_PROGRESS_PATH, (c) => {
			return c.json(readRestoreProgressSnapshot(), 200, { "Cache-Control": "no-store" });
		});
	}

	// DS-12: the boot's named location states — mounted when the composition
	// built the slice from the caught failure (the module doc's
	// `dataDirectory`). Before the catch-all below, so the recovery status
	// and action routes are not swallowed by the 503.
	if (deps.dataDirectory) {
		app.route("/", createDataDirectoryRoutes(deps.dataDirectory));
	}

	// Every other API request, any method: the same structured 503 the loading
	// placeholder answers while the runtime initializes. Registered before the
	// static mount so API traffic never falls into the SPA fallback.
	app.all("/api/*", () => apiNotReadyResponse());

	// The app bundle loads like on any other page (the recovery screen landed
	// in SU-11/C1). With neither source given — the dev server — the app is
	// API-only and `/` falls through to the catch-all.
	if (deps.staticDir !== undefined || deps.embeddedWebFiles !== undefined) {
		await mountStaticFrontend(app, {
			staticDir: deps.staticDir,
			embeddedWebFiles: deps.embeddedWebFiles,
		});
	}

	app.all("*", (c) => {
		const url = new URL(c.req.url);
		return c.json({ error: `Route not found: ${c.req.method} ${url.pathname}` }, 404);
	});

	return app;
}
