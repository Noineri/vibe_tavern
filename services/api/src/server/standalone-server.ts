/*
 * Standalone server entry point for Vibe Tavern .exe / Android distributions.
 *
 * Uses resolveStandalonePaths() for OS-specific data and web directory
 * resolution. Kept as a stable compile entrypoint for standalone, installer,
 * and Android build scripts; shared bootstrap lives in server-runtime.ts.
 *
 * Usage:
 *   vibe-tavern.exe
 *   bun services/api/src/server/standalone-server.ts
 */

import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { rememberBootedStorePaths, refusedBootChannelDefault, resolveStandalonePaths, standaloneListenPort, type StandalonePaths } from "./standalone-paths.js";
import { DataLocationRefusedError, DataRootUnresolvedError } from "./data-directory/boot-resolution.js";
import { startServerRuntime } from "./server-runtime.js";
import type { RuntimeBootPaths } from "./server-runtime-config.js";
import { loadEmbeddedWebFiles } from "./embedded-web-assets.js";
import {
	cleanupOldInstall,
	finalizeUpdatePending,
	getCurrentVersion,
	isUpdatePending,
	printVersion,
	runCheckUpdate,
	runRollback,
	runUpdate,
} from "./updater.js";

declare const VIBE_TAVERN_VERSION: string | undefined;
const _version: string = getCurrentVersion();

const rawArgs = process.argv.slice(2);
const options = {
	version: { type: "boolean", short: "v" },
	yes: { type: "boolean", short: "y" },
} as const;
const initial = parseArgs({
	args: rawArgs,
	options,
	strict: false,
	allowPositionals: true,
	tokens: true,
});
const args = [...new Set(initial.tokens.flatMap((token) =>
	token.kind === "option-terminator" ? [] : [token.index]
))].flatMap((index) => {
	const arg = rawArgs[index];
	return arg === undefined ? [] : [arg];
});
const { values, positionals } = parseArgs({
	args,
	options,
	strict: false,
	allowPositionals: true,
});
const subcommand = positionals[0];
const hasVersionFlag = values.version === true;

if (hasVersionFlag) {
	printVersion();
	process.exit(0);
}
if (subcommand === "check-update") {
	void runCheckUpdate();
} else if (subcommand === "update") {
	const yes = values.yes === true;
	void runUpdate({ yes });
} else if (subcommand === "rollback") {
	void runRollback();
} else {
	// DS-15.1: top-level await, not `void main()`. A Bun 1.4.4 bytecode
	// defect (DS-15.2's diagnosis, repro harness agent-work/ds/scratch-15/
	// repro-3) killed every exe compiled with the shipped bytecode options
	// on a fresh tree: the first-use transaction's fs-write callback resumes
	// the ENTRY chunk's async chain and the process exits 0 in silence at
	// ~200 ms, before its first log write. A top-level await splits the
	// module graph so the entry chunk stops carrying the resumed chain —
	// the compiled entry then survives a fresh tree (validated against the
	// built ZIP: scripts/build-windows-dist.ts + scripts/smoke-windows-zip.ts).
	await main();
}

async function main() {
	// DS-8: the retryable resolution — the entry point's ONE mapping of a
	// fresh resolveStandalonePaths answer into the config fields the
	// resolution owns. The call below is the boot's FIRST resolution: the
	// start attempt runs on its answer without re-resolving (DS-4b — a
	// second resolution refused a fresh boot its own initialization), and
	// every recovery retry re-runs it through the threaded seam, so the
	// typed location refusals it throws become the named recovery states.
	// The memo write rides the closure: the update orchestrator's pre-update
	// snapshot reads the root the CURRENT attempt booted with (DS-7's line —
	// a running process stays on the root it booted with until exit).
	const resolveBoot = async (): Promise<RuntimeBootPaths> => {
		// DS-4: the ONE data-root resolution (through resolveStandalonePaths →
		// the boot resolver) — before startServerRuntime, so every later
		// consumer (directories, checks, restore, store open) derives from it.
		const paths: StandalonePaths = await resolveStandalonePaths();
		rememberBootedStorePaths({ dataDir: paths.dataDir, dbPath: paths.dbPath });
		return {
			dataDir: paths.dataDir,
			assetsDir: paths.assetsDir,
			staticDir: paths.webDir,
			staticEnabled: paths.webEnabled,
			logsDir: paths.logsDir,
			extraDataDirs: [paths.traceDir],
			activeLocation: paths.location,
			dataDirectory: paths.dataDirectory,
		};
	};
	let boot: RuntimeBootPaths;
	try {
		boot = await resolveBoot();
	} catch (err) {
		// A refused data root (an explicit first-use choice owed, or a location
		// record this build refuses) never starts the runtime: no directory is
		// created and no store opens on a guessed root. DS-14: the refusal is
		// no longer a bare exit — the state serves NAMED through the recovery
		// app (the first-use choice's screen, the rejected record's repair),
		// like the typed location refusal below. The attempt config carries the
		// state's own dataDir — a first-use choice's DETECTED LIBRARY (the
		// status's library facts read its database and journal) — and creates
		// nothing: no logsDir, no extraDataDirs, so not even a logs folder
		// appears inside a library the user has not chosen for yet. The boot
		// re-resolution inside throws the same refusal before its first mkdir
		// (server-runtime's runStartAttempt resolves first), so the attempt
		// touches nothing at either location.
		if (err instanceof DataRootUnresolvedError) {
			console.error("[standalone] Start refused:", err.message);
			const resolution = err.resolution;
			const attemptDataDir = resolution.kind === "first-use-choice-required" ? resolution.legacyDataDir : refusedBootChannelDefault();
			await startServerRuntime({
				mode: "standalone",
				dataDir: attemptDataDir,
				assetsDir: join(attemptDataDir, "assets"),
				staticDir: join(dirname(process.execPath), "web"),
				staticEnabled: false,
				embeddedWebFiles: loadEmbeddedWebFiles(),
				host: process.env.VIBE_TAVERN_HOST ?? "0.0.0.0",
				port: standaloneListenPort(),
				extraDataDirs: [],
				shutdownSignals: ["SIGINT", "SIGTERM", "SIGHUP"],
				missingFrontendMessage: "Frontend not found. Install the web/ directory next to the executable.",
				resolveBoot,
				// DS-12: the recovery surface's start_over needs the channel
				// default; the refused resolution carried no facts carrier, so
				// the entry point derives it through the ONE policy
				// (standalone-paths.ts refusedBootChannelDefault).
				refusedBootChannelDefault: refusedBootChannelDefault(),
			}).catch((fatal: unknown) => {
				console.error("[standalone] Fatal error:", fatal);
				process.exit(1);
			});
			return;
		}
		// DS-8: a typed location refusal (the library missing, a write-locked
		// or unwritable location) serves its NAMED state through the recovery
		// app instead of a raw crash — the refused boot still binds its port
		// (the recovery app is what the browser reaches), and the retry
		// re-resolves (reconnect the drive, press Retry). No directory is
		// created and no store opens.
		if (err instanceof DataLocationRefusedError) {
			console.error("[standalone] Start refused:", err.message);
			await startServerRuntime({
				mode: "standalone",
				dataDir: err.facts.dataDir,
				assetsDir: join(err.facts.dataDir, "assets"),
				staticDir: join(dirname(process.execPath), "web"),
				staticEnabled: false,
				embeddedWebFiles: loadEmbeddedWebFiles(),
				host: process.env.VIBE_TAVERN_HOST ?? "0.0.0.0",
				port: standaloneListenPort(),
				logsDir: join(err.facts.dataDir, "logs"),
				extraDataDirs: [join(err.facts.dataDir, "traces")],
				shutdownSignals: ["SIGINT", "SIGTERM", "SIGHUP"],
				missingFrontendMessage: "Frontend not found. Install the web/ directory next to the executable.",
				resolveBoot,
				// DS-12: the recovery surface's start_over needs the channel
				// default; the refused resolution carried no facts carrier, so
				// the entry point derives it through the ONE policy
				// (standalone-paths.ts refusedBootChannelDefault).
				refusedBootChannelDefault: refusedBootChannelDefault(),
			}).catch((fatal: unknown) => {
				console.error("[standalone] Fatal error:", fatal);
				process.exit(1);
			});
			return;
		}
		throw err;
	}
	// Non-loopback default: mobile access is a shipped feature and it needs a
	// bind on all interfaces (the same default as the npm channel — see
	// npm-server.ts; the listen host is the entry point's concern, not
	// resolveStandalonePaths').
	const host = process.env.VIBE_TAVERN_HOST ?? "0.0.0.0";

	console.log(`[standalone] Vibe Tavern v${_version}`);

	const installDir = dirname(process.execPath);

	// Clear update backups left by a previous self-update — the legacy `.old/`
	// and every timestamped `.old-<epoch>/`. Best-effort: Windows may briefly
	// hold .exe handles, in which case this no-ops and retries next launch.
	//
	// EXCEPT on the first boot after an update: those backups are the only way
	// back, and this is precisely the boot that might fail. They are swept below
	// once the new build has actually answered a request.
	const updatePending = await isUpdatePending(installDir);
	if (updatePending) {
		console.log("[standalone] First start after an update — keeping rollback backups until this build is confirmed healthy.");
	} else {
		await cleanupOldInstall(installDir);
	}

	await startServerRuntime({
		mode: "standalone",
		dataDir: boot.dataDir,
		assetsDir: boot.assetsDir,
		staticDir: boot.staticDir,
		staticEnabled: boot.staticEnabled,
		embeddedWebFiles: loadEmbeddedWebFiles(),
		host,
		port: standaloneListenPort(),
		logsDir: boot.logsDir,
		extraDataDirs: boot.extraDataDirs,
		shutdownSignals: ["SIGINT", "SIGTERM", "SIGHUP"],
		missingFrontendMessage: "Frontend not found. Install the web/ directory next to the executable.",
		activeLocation: boot.activeLocation,
		dataDirectory: boot.dataDirectory,
		resolveBoot,
	}).catch((err) => {
		console.error("[standalone] Fatal error:", err);
		process.exit(1);
	});

	if (updatePending) {
		await confirmUpdateHealthy(installDir, standaloneListenPort());
	}
}

/**
 * Release the rollback backups, but only once the updated build is genuinely
 * serving.
 *
 * startServerRuntime resolves both when initialization succeeded AND when it
 * failed (it swaps in a static error page and keeps the process alive so the
 * user can read it), so its return is not a health signal. Asking the server
 * itself is: until the real app is mounted, the placeholder handler answers
 * every /api route with 503.
 */
async function confirmUpdateHealthy(installDir: string, port: number): Promise<void> {
	const url = `http://127.0.0.1:${port}/api/runtime/version`;
	for (let attempt = 0; attempt < 10; attempt++) {
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(3_000) });
			if (response.ok) {
				await finalizeUpdatePending(installDir);
				console.log("[standalone] Update confirmed healthy — previous version discarded.");
				return;
			}
		} catch (err) {
			// Not up yet, or refusing connections; retry below.
			if (attempt === 9) {
				console.error(
					"[standalone] Health probe never succeeded:",
					err instanceof Error ? err.message : String(err),
				);
			}
		}
		await Bun.sleep(1_000);
	}
	console.warn("[standalone] Could not confirm this build is healthy — keeping the previous version.");
	console.warn("[standalone] Run `vibe-tavern rollback` to go back to it.");
}
