/*
 * Production server entry point.
 *
 * Serves the built frontend + API from one Bun process. Kept as a stable
 * entrypoint for prod (`bun run prod`), Docker, and production bundles;
 * shared bootstrap lives in server-runtime.ts.
 *
 * Usage:
 *   bun services/api/src/server/prod-server.ts [--api-only]
 *   bun out/services/api/prod-server.js
 *
 * Flags:
 *   --api-only   Skip serving the built frontend even when out/apps/web
 *                exists — the process answers /api, /assets and /health only
 *                (used by `bun run dev:api` for split backend development).
 *
 * Environment:
 *   VIBE_TAVERN_ROOT_DIR   — project root (default: cwd)
 *   VIBE_TAVERN_DATA_DIR   — user data dir (default: <root>/data)
 *   VIBE_TAVERN_HOST       — listen host (default: 0.0.0.0)
 *   VIBE_TAVERN_PORT       — listen port (default: 8787)
 *   VIBE_TAVERN_QUOTA_POLLING — "0" skips the provider quota poller (set by
 *                          scripts/test-instance.ts for snapshot instances)
 */

import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolveBootDataRoot } from "./data-directory/boot-resolution.js";
import { startServerRuntime } from "./server-runtime.js";

const { values: cli } = parseArgs({
	args: process.argv.slice(2),
	options: { "api-only": { type: "boolean" } },
	strict: true,
});

// DS-4 of the data-directory switch plan: this entry point's launch modes —
// `bun run prod`, Docker, the test instance — are unmanaged (the install-kind
// classifier answers dev/docker), and the boot resolver's answer says so;
// today's own resolution below stands untouched, its environment overrides
// keeping today's meaning. A managed answer would be a classification change:
// it must be wired here explicitly, never silently defaulted.
if ((await resolveBootDataRoot()).kind !== "unmanaged") {
	throw new Error(
		"prod-server resolved a managed data root — wire it here before changing the install-kind classification",
	);
}

const rootDir = resolve(process.env.VIBE_TAVERN_ROOT_DIR ?? process.cwd());
const staticDir = resolve(rootDir, "out", "apps", "web");
const dataDir = resolve(process.env.VIBE_TAVERN_DATA_DIR ?? resolve(rootDir, "data"));
const assetsDir = resolve(dataDir, "assets");
const staticEnabled =
	cli["api-only"] !== true &&
	(await Bun.file(resolve(staticDir, "index.html")).exists());

startServerRuntime({
	mode: "prod",
	rootDir,
	dataDir,
	assetsDir,
	staticDir,
	staticEnabled,
	host: process.env.VIBE_TAVERN_HOST ?? "0.0.0.0",
	port: Number(process.env.VIBE_TAVERN_PORT ?? "8787"),
	checkPortBeforeListen: true,
	shutdownSignals: ["SIGINT", "SIGTERM", "SIGHUP"],
	missingFrontendMessage: 'Frontend not built. Run "bun run build:web" first, or use dev mode.',
}).catch((err) => {
	console.error("[prod] Fatal error:", err);
	process.exit(1);
});
