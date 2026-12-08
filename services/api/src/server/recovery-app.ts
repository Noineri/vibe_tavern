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
 * handed to that machine alone via the status — a request that reached the
 * server through something the predicate cannot see (a reverse proxy on the
 * same host) still cannot act, and a foreign page cannot attach a custom
 * header across origins without passing the origin guard. Belt and braces,
 * each cheap.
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
 * These routes never answer 401: the web client's single fetch seam reads a
 * 401 from our API as a dead mobile token — a remote viewer of recovery mode
 * must see the 403 notice, not lose a valid token. `/health` keeps its
 * minimal `recovery` object for everyone — it is how the loading page learns
 * to reload. WITHOUT `actions` the app is exactly what SU-11/A built:
 * read-only, no gates, no token.
 */

import { timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { compress } from "hono/compress";

import { RECOVERY_TOKEN_HEADER, recoveryRestoreRequestSchema } from "@vibe-tavern/api-contracts";

import { apiNotReadyResponse } from "./loading-placeholder.js";
import { readPendingRestoreResult } from "./pending-restore.js";
import { createRemoteAddressMiddleware, bunServerPeerAddress } from "./remote-address.js";
import { createConfiguredOriginGuardMiddleware } from "./request-origin-guard.js";
import { mountStaticFrontend } from "./static-frontend.js";
import type { StartupFailure } from "./startup-failure.js";
import { classifyStartupCause } from "./startup-failure.js";
import type { AutoBackupLog } from "../domain/backup/auto-backup-service.js";
import type { ReadRunningMigrationJournal } from "../domain/backup/backup-validator.js";
import { isDirectLocalRequest } from "../domain/mobile-access/direct-local.js";
import { listRestorableArchives, stageRecoveryRestore } from "../domain/backup/restore-service.js";
import { shutdownAfterUpdate } from "../domain/update/update-orchestrator.js";
import { RESTORE_EXIT_GRACE_MS } from "../api/routes/backup.js";
import { conflict, domainErrorToJson, httpStatusForDomainError, isDomainError, unprocessable, validation } from "../shared/errors.js";

/**
 * What a recovery app needs to act (SU-11/B2). Absent: the app is SU-11/A's
 * read-only status app, byte for byte. Present: the recovery routes are
 * served and gated.
 */
export interface RecoveryActions {
	readonly dataDir: string;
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
}

export const RECOVERY_STATUS_PATH = "/api/recovery/status";
export const RECOVERY_BACKUPS_PATH = "/api/recovery/backups";
export const RECOVERY_RESTORE_PATH = "/api/recovery/restore";
export const RECOVERY_RETRY_PATH = "/api/recovery/retry";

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
		const wired = status === 401 ? 403 : status;
		return c.json(json, wired as 400 | 403 | 404 | 409 | 422 | 500 | 502, { "Cache-Control": "no-store" });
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

	if (deps.actions) {
		const actions = deps.actions;
		// Created once per app, handed out HERE — to a local peer — and
		// nowhere else; the action endpoints demand it back.
		const actionToken = (actions.createToken ?? defaultCreateToken)();
		const isLocalPeer = (c: Context): boolean =>
			isDirectLocalRequest({ remoteIp: c.get("remoteIp"), url: new URL(c.req.url), headers: c.req.raw.headers });
		const forbidden = (c: Context, message: string): Response =>
			c.json({ error: { kind: "Forbidden", message } }, 403, { "Cache-Control": "no-store" });
		// The ONE action gate (SU-11/B3): the local peer first (a non-local
		// request never even names an archive or reaches the retry), then the
		// token — one function, two callers (restore, retry), so a refusal
		// answers exactly the same on both.
		const requireLocalActionPeer = (c: Context): Response | null => {
			if (!isLocalPeer(c)) return forbidden(c, RECOVERY_LOCAL_MESSAGE);
			const provided = c.req.header(RECOVERY_TOKEN_HEADER);
			if (provided === undefined || !tokenMatches(provided, actionToken)) return forbidden(c, RECOVERY_TOKEN_MESSAGE);
			return null;
		};

		app.get(RECOVERY_STATUS_PATH, async (c) => {
			if (!isLocalPeer(c)) return forbidden(c, RECOVERY_LOCAL_MESSAGE);
			const lastRestore = await readPendingRestoreResult(actions.dataDir);
			return c.json(
				{
					ok: false,
					recovery: {
						failure: deps.failure,
						appVersion: deps.appVersion,
						bootStartedAt: deps.bootStartedAt,
						actionToken,
						lastRestore,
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

		app.post(RECOVERY_RESTORE_PATH, async (c) => {
			// In this order: the gate (local peer, token), then the body, then
			// the staging. A refusal before the staging never schedules the
			// exit — the server keeps serving so the user can pick another
			// archive.
			const refusal = requireLocalActionPeer(c);
			if (refusal !== null) return refusal;
			const raw = await c.req.text().catch(() => "");
			let json: unknown;
			try {
				json = JSON.parse(raw);
			} catch {
				throw validation("Recovery restore body must be JSON.");
			}
			const parsed = recoveryRestoreRequestSchema.safeParse(json);
			if (!parsed.success) throw validation("Invalid recovery restore request.", { issues: parsed.error.issues });
			let staged;
			try {
				staged = await stageRecoveryRestore({
					archiveName: parsed.data.name,
					dataDir: actions.dataDir,
					readRunningMigrationJournal: actions.readRunningMigrationJournal,
					readApplicationMigrationJournal: actions.readApplicationMigrationJournal,
					log: actions.log,
				});
			} catch (error) {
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
			// very answer reach the client first.
			(actions.scheduleShutdown ?? defaultScheduleShutdown)(() => shutdownAfterUpdate(actions.stopServer, actions.exit));
			return c.json(
				{ restartRequired: true, name: staged.archiveName, kind: staged.kind, createdAt: staged.createdAt },
				200,
				{ "Cache-Control": "no-store" },
			);
		});

		// One at a time (SU-11/B3): the flag is set synchronously with the
		// acceptance — no second request can slip between the check and the
		// flag — and cleared when the retry settles, either way.
		let retryInFlight = false;
		app.post(RECOVERY_RETRY_PATH, async (c) => {
			// 1. The SAME gate the restore route uses — one function, two
			//    callers; a refusal answers exactly what the restore answers.
			const refusal = requireLocalActionPeer(c);
			if (refusal !== null) return refusal;
			// 2. Safe only while the failed attempt had not opened the store:
			//    nothing was created or touched, so running the start again in
			//    this same process changes nothing but the outcome. Past that
			//    point resources are behind — the screen says "start the
			//    application again" and has no button.
			if (deps.failure.storeOpened !== false) {
				throw conflict("This failure has already opened the store — a same-process retry is not safe; start the application again.", {
					reason: "retry_not_safe",
				});
			}
			// 3. One at a time.
			if (retryInFlight) {
				throw conflict("A retry is already running.", { reason: "retry_in_progress" });
			}
			retryInFlight = true;
			// 4. The answer goes out first; the retry runs in the background.
			//    The promise is never left to reject unobserved — the failure
			//    goes to the actions' log, and the flag clears either way.
			void actions
				.retry()
				.catch((error) => actions.log("[recovery] the retried start failed:", error))
				.finally(() => {
					retryInFlight = false;
				});
			return c.json({ accepted: true }, 202, { "Cache-Control": "no-store" });
		});
	} else {
		app.get(RECOVERY_STATUS_PATH, (c) => {
			return c.json(
				{ ok: false, recovery: { failure: deps.failure, appVersion: deps.appVersion, bootStartedAt: deps.bootStartedAt } },
				200,
				{ "Cache-Control": "no-store" },
			);
		});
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
