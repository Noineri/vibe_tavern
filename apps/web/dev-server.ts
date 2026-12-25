/**
 * Dev server — the everyday `bun run dev`.
 *
 * One process, one port (default :4173): Bun's HTML dev server with HMR for
 * the frontend, plus the full API mounted IN-PROCESS via createRuntimeApp().
 * No proxy, no second server, no static prod bundle — requests to /api and
 * /health are handed straight to the Hono app, everything else is the
 * hot-reloading frontend. API initialization (DB, tokenizers,
 * services) runs in the background; API calls get a structured 503 until it
 * completes, exactly like the prod bind-first bootstrap.
 *
 * Flags:
 *   --no-api   Standalone frontend, no backend mounted — for pure-UI
 *              surfaces like the theme tuner (`bun run dev:web`).
 *
 * Environment:
 *   VIBE_TAVERN_WEB_DEV_PORT   — listen port (default: 4173)
 *   VIBE_TAVERN_OPEN_BROWSER=0 — don't auto-open the browser
 */
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import indexHtml from "./index.html";
import { failedStartFallbackResponse, logFailedApiStart } from "./dev-server-failure.js";
import { resolveBootDataRoot } from "@vibe-tavern/api/data-directory/boot-resolution";
import {
	createRuntimeApp,
	createRecoveryApp,
	describeStartupFailure,
	formatRecoveryModeLine,
	getCurrentVersion,
	apiNotReadyResponse,
	serveErrorResponse,
	readApplicationMigrationJournal,
	readJournalFromFile,
	resolveRuntimeStorePaths,
	type StartupProgress,
	type StartupProgressEvent,
} from "@vibe-tavern/api/server-runtime";

const PUBLIC_DIR = join(import.meta.dir, "public");
const ROOT = resolve(import.meta.dir, "..", "..");

const { values: cli } = parseArgs({
	args: process.argv.slice(2),
	options: { "no-api": { type: "boolean" } },
	strict: true,
});
const apiEnabled = cli["no-api"] !== true;

const PORT = Number(process.env.VIBE_TAVERN_WEB_DEV_PORT ?? "4173");
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65_535) {
	throw new RangeError("VIBE_TAVERN_WEB_DEV_PORT must be an integer from 1 to 65535");
}

type ApiHandler = (req: Request, server: Bun.Server<undefined>) => Response | Promise<Response>;
type PublicRoute = ReturnType<typeof Bun.file> | { readonly dir: string };

function resolvePublicRoutes(publicDir: string): Readonly<Record<string, PublicRoute>> {
	const routes: Record<string, PublicRoute> = {};
	for (const entry of readdirSync(publicDir, { withFileTypes: true })) {
		const path = join(publicDir, entry.name);
		if (entry.isDirectory()) {
			routes[`/${entry.name}/*`] = { dir: path };
		} else if (entry.isFile()) {
			routes[`/${entry.name}`] = Bun.file(path);
		}
	}
	return routes;
}

let apiHandler: ApiHandler = () => apiNotReadyResponse();

if (apiEnabled) {
	// The same progress collector startServerRuntime keeps: on rejection it is
	// what tells the recovery state truthfully how far the failed start got.
	const startupEvents: StartupProgressEvent[] = [];
	const collectStartupProgress: StartupProgress = (event) => {
		startupEvents.push(event);
	};
	// When THIS process began its start (SU-11/B3), ISO UTC — the dev server
	// captures it where it begins, the same fact the packaged app carries.
	const bootStartedAt = new Date().toISOString();
	// DS-4 of the data-directory switch plan: the dev server classifies dev —
	// an unmanaged launch mode; the boot resolver's answer says so and today's
	// hardcoded <repo>/data stands. A managed answer would be a classification
	// change: it must be wired here explicitly, never silently defaulted.
	if ((await resolveBootDataRoot()).kind !== "unmanaged") {
		throw new Error(
			"dev-server resolved a managed data root — wire it here before changing the install-kind classification",
		);
	}
	const dataDir = resolve(ROOT, "data");

	// The ONE start attempt, runnable again by the recovery screen's retry
	// button (SU-11/B3) — the same shape as startServerRuntime's attempt: the
	// not-ready handler goes back FIRST (the browser's reload after the
	// retry's 202 must never land on the recovery app with the old failure),
	// the collected events empty, then createRuntimeApp runs again; a second
	// failure rebuilds the recovery app with the NEW failure and the SAME
	// actions, so a second retry stays possible.
	async function runStartAttempt(): Promise<void> {
		apiHandler = () => apiNotReadyResponse();
		startupEvents.length = 0;
		try {
			const app = await createRuntimeApp({
				mode: "dev",
				rootDir: ROOT,
				dataDir,
				assetsDir: resolve(ROOT, "data", "assets"),
				onStartupProgress: collectStartupProgress,
			});
			apiHandler = (req, server) => app.fetch(req, server);
		} catch (err) {
			// Recovery mode (SU-11/A): the failed start answers with its reason
			// instead of a dead 500 — API-only, the same state the packaged app
			// serves (see recovery-mode.ts). The plain-text 500 below stays only
			// as the fallback for when building the recovery app itself fails.
			// SU-12/A2: the ORIGINAL error goes to the console with its stack
			// BEFORE the recovery line (the packaged server's catch logs the
			// same shape), and that fallback is generic — no error text on the
			// wire, `Cache-Control: no-store`.
			const failure = describeStartupFailure(err, startupEvents);
			logFailedApiStart(err, formatRecoveryModeLine("dev", failure));
			try {
				// The action seams (SU-11/B2) with the retry (SU-11/B3): the same
				// actions the prod wiring hands over, with the dev server's own
				// stop seam — stopRuntimeServer has no hook registered in this
				// process, so the dev server stops its own listener instead.
				const recoveryApp = await createRecoveryApp({
					failure,
					actions: {
						dataDir,
						// The damaged marker's choice (OF-6): the live database
						// file path from the ONE derivation — the same seam the
						// journal reader above binds to.
						dbPath: resolveRuntimeStorePaths(dataDir).dbPath,
						readRunningMigrationJournal: readJournalFromFile(resolveRuntimeStorePaths(dataDir).dbPath),
						// The schema comparison's fallback (SU-12/A1): a restore may
						// be staged over an unreadable current database.
						readApplicationMigrationJournal: readApplicationMigrationJournal(),
						stopServer: () => {
							server.stop(true);
							return true;
						},
						exit: (code) => process.exit(code),
						log: (message, error) => {
							if (error !== undefined) console.error(message, error);
							else console.log(message);
						},
						retry: () => runStartAttempt(),
					},
					appVersion: getCurrentVersion(),
					bootStartedAt,
				});
				apiHandler = (req, server) => recoveryApp.fetch(req, server);
			} catch (buildError) {
				console.error("[dev] Recovery app failed to build:", buildError);
				apiHandler = () => failedStartFallbackResponse();
			}
		}
	}
	void runStartAttempt();
}

function handleApiRequest(
	req: Request,
	server: Bun.Server<undefined>,
): Response | Promise<Response> {
	return apiHandler(req, server);
}

// /assets/* deliberately stays on the frontend side. The dev API has no
// static directory, while public assets and HTML-bundle chunks belong here.
const apiRoutes = apiEnabled
	? {
			"/api": handleApiRequest,
			"/api/*": handleApiRequest,
			"/health": handleApiRequest,
		}
	: {
			"/api": indexHtml,
			"/api/*": indexHtml,
			"/health": indexHtml,
		};

const server = Bun.serve({
	port: PORT,
	hostname: "0.0.0.0",
	// Prod parity (server-runtime.ts): Bun's default 10s idleTimeout kills slow
	// non-streaming API responses (model effect runs routinely take 9–60s with
	// zero bytes flowing) — the connection dies, the request signal aborts, and
	// the effect persists as `cancelled`. 255s matches the prod server.
	idleTimeout: 255,

	routes: {
		...resolvePublicRoutes(PUBLIC_DIR),
		...apiRoutes,
		"/": indexHtml,
		"/*": indexHtml,
	},

	development: {
		hmr: true,
		console: true,
	},

	error(err) {
		return serveErrorResponse("[dev-server]", err);
	},
});

const ansi = Bun.enableANSIColors
	? { bold: "\x1b[1m", cyan: "\x1b[36m", yellow: "\x1b[33m", reset: "\x1b[0m" }
	: { bold: "", cyan: "", yellow: "", reset: "" };

console.log("");
console.log(`  ${ansi.bold}Vibe Tavern — Dev Server${ansi.reset}`);
console.log("  ────────────────────────────────────────────");
console.log(`  ${ansi.cyan}Local:${ansi.reset}    http://localhost:${server.port}`);
console.log(`  ${ansi.cyan}API:${ansi.reset}      ${apiEnabled ? "in-process (503 until ready)" : `${ansi.yellow}disabled${ansi.reset} (--no-api)`}`);
console.log(`  ${ansi.cyan}HMR:${ansi.reset}      enabled`);
console.log("");

if (process.env.VIBE_TAVERN_OPEN_BROWSER !== "0") {
	const url = `http://localhost:${server.port}`;
	const args =
		process.platform === "win32" ? ["cmd", "/c", "start", "", url]
		: process.platform === "darwin" ? ["open", url]
		: ["xdg-open", url];
	Bun.spawn(args, { stdout: "ignore", stderr: "ignore", stdin: "ignore", detached: true });
}
