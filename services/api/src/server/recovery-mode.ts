/**
 * Recovery mode (SU-11/A — owner decision of 2026-12-07): what a refused or
 * failed start does instead of dead-ending. `startServerRuntime`'s catch
 * calls `startRecoveryMode`: it describes the failure from the boot's own
 * progress events (startup-failure.ts), logs ONE grep-able line, builds the
 * recovery app (the same bundle plus /api/recovery/status) and hands back its
 * fetch handler for the bind-first handler swap. If even the recovery app
 * cannot be built, the static error page below is the belt behind the belt —
 * nothing may throw out of the catch.
 *
 * STARTUP_ERROR_HTML moved VERBATIM from server-runtime.ts, which sits near
 * its 800-line arch-gate cap — the constant lives here now, where its only
 * fallback consumer is.
 */

import { createRecoveryApp, type RecoveryActions, type RecoveryAppDeps } from "./recovery-app.js";
import { readApplicationMigrationJournal, readJournalFromFile } from "./migration-journal-file.js";
import { stopRuntimeServer } from "./runtime-shutdown.js";
import { resolveRuntimeStorePaths } from "../runtime/session/session-runtime-store.js";
import {
	RECOVERY_MODE_MARKER,
	describeStartupFailure,
	type StartupFailure,
	type StartupProgressEvent,
} from "./startup-failure.js";

// The marker's home is startup-failure.ts — the import-free module where the
// recovery vocabulary starts, so scripts/test-instance.ts reads it without
// pulling this module's server graph. Re-exported so the recovery-mode log
// line and every importer keep the one literal.
export { RECOVERY_MODE_MARKER };

/**
 * The ONE recovery-mode log line: starts with `[<mode>] Recovery mode:` and
 * then carries the stage, the storage-update state, whether the store was
 * opened, and the reason. One line — scripts and people grep for it — so a
 * multi-line error message is flattened here (the StartupFailure keeps the
 * verbatim reason for the recovery endpoint).
 */
export function formatRecoveryModeLine(mode: string, failure: StartupFailure): string {
	const reason = failure.reason.replace(/\s+/g, " ").trim();
	return [
		`[${mode}] ${RECOVERY_MODE_MARKER}`,
		`stage=${failure.stage}`,
		`storageUpdate=${failure.storageUpdate}`,
		`storeOpened=${failure.storeOpened}`,
		`reason=${reason === "" ? "(none)" : reason}`,
	].join(" ");
}

/**
 * The restore action's seams (SU-11/B2) the runtime hands a refused start:
 * the data dir, the file-only journal reader bound to the seam-resolved DB
 * path (the same derivation the store open will use), and the updater's exit
 * path — stopRuntimeServer is what shutdownAfterUpdate awaits (the listener
 * hook, the runtime teardowns, the SOCKS bridges). The console logger is the
 * backup units' wiring idiom (the adapter's and the boot passes' shape).
 *
 * `retry` (SU-11/B3) is NOT here: running the start again is the WIRING's own
 * way — the caller spreads these seams and attaches the retry that calls its
 * attempt function (`{ ...runtimeRecoveryActions(config), retry }`).
 */
export function runtimeRecoveryActions(config: { readonly dataDir: string }): Omit<RecoveryActions, "retry"> {
	return {
		dataDir: config.dataDir,
		// The damaged marker's choice (OF-6): the live database file path from
		// the ONE derivation — the choice is offered only while the file
		// stands, and the start-anyway action hands the same path on.
		dbPath: resolveRuntimeStorePaths(config.dataDir).dbPath,
		readRunningMigrationJournal: readJournalFromFile(resolveRuntimeStorePaths(config.dataDir).dbPath),
		// The schema comparison's fallback (SU-12/A1): a restore may be staged
		// over an unreadable current database — the copy is compared with the
		// application's own migrations.
		readApplicationMigrationJournal: readApplicationMigrationJournal(),
		stopServer: stopRuntimeServer,
		// The REAL process.exit, by identity (SU-12/A2): a test pins the wiring
		// hands the real exit and never calls it — a wrapper lambda here would
		// be indistinguishable from a fake.
		exit: process.exit,
		log: (message, error) => {
			if (error !== undefined) console.error(message, error);
			else console.log(message);
		},
	};
}

export async function startRecoveryMode(input: {
	readonly error: unknown;
	readonly events: readonly StartupProgressEvent[];
	readonly mode: string;
	readonly staticDir?: string;
	readonly embeddedWebFiles?: ReadonlyMap<string, Blob>;
	/** The action seams incl. the retry (SU-11/B2/B3) — absent: the read-only SU-11/A app. */
	readonly actions?: RecoveryActions;
	/** DS-12's pre-store data-directory recovery slice, built by the
	 *  composition from the caught failure (server-runtime's catch) — passed
	 *  through to the recovery app verbatim; absent: no data-directory
	 *  routes are mounted (any other failure mounts nothing). */
	readonly dataDirectory?: RecoveryAppDeps["dataDirectory"];
	/** The running server's version (SU-11/B3) — the copied error description names it. */
	readonly appVersion: string | null;
	/** ISO UTC: when THIS process began its start (SU-11/B3) — how the screen tells a recorded restore outcome belongs to THIS start. */
	readonly bootStartedAt: string;
}): Promise<(req: Request, server: Bun.Server<undefined>) => Response | Promise<Response>> {
	const failure = describeStartupFailure(input.error, input.events);
	console.error(formatRecoveryModeLine(input.mode, failure));
	try {
		const app = await createRecoveryApp({
			failure,
			appVersion: input.appVersion,
			bootStartedAt: input.bootStartedAt,
			staticDir: input.staticDir,
			embeddedWebFiles: input.embeddedWebFiles,
			actions: input.actions,
			dataDirectory: input.dataDirectory,
		});
		return (req, server) => app.fetch(req, server);
	} catch (buildError) {
		// The belt behind the belt: even recovery mode must not dead-end the
		// start — serve the static error page instead, and stay alive.
		console.error(
			`[${input.mode}] ${RECOVERY_MODE_MARKER} the recovery app itself failed to build — serving the static error page.`,
			buildError,
		);
		return () => staticStartupErrorResponse();
	}
}

const STARTUP_ERROR_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Vibe Tavern — Startup Failed</title>
<style>
  *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
  body{
    display:flex;align-items:center;justify-content:center;min-height:100vh;padding:2rem;
    background:#141210;color:#d1d0ba;
    font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
  }
  .wrap{text-align:center;max-width:480px}
  .glyph{font-size:2.5rem;margin-bottom:1.25rem;opacity:.5}
  h1{font-size:1.2rem;font-weight:500;margin-bottom:.75rem}
  p{font-size:.95rem;line-height:1.6;color:#a3988f}
  code{font-family:ui-monospace,"SF Mono",Monaco,monospace;font-size:.85rem;
       background:#1f1d1a;padding:.15em .4em;border-radius:3px;color:#d1d0ba}
</style>
</head>
<body>
  <div class="wrap">
    <div class="glyph" aria-hidden="true">\u26A0\uFE0F</div>
    <h1>Vibe Tavern failed to start</h1>
    <p>Check the server console for error details. Press <code>Ctrl+C</code> to exit and try again.</p>
  </div>
</body>
</html>`;

function staticStartupErrorResponse(): Response {
	return new Response(STARTUP_ERROR_HTML, {
		status: 500,
		headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
	});
}
