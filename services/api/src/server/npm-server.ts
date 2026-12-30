/*
 * Entry point for the npm distribution (`bun install -g vibe-tavern`).
 *
 * Unlike every other channel, this one is NOT a compiled binary — it is a JS
 * bundle executed by the user's own bun. Two consequences drive this file:
 *
 *   1. process.execPath points at the user's bun (~/.bun/bin/bun), not at
 *      anything belonging to Vibe Tavern. Every "next to the program" lookup
 *      must be anchored on import.meta.dir instead, which build-npm-dist.ts
 *      guarantees is the package root (web/, tokenizers/, drizzle/ and the
 *      prompt .md files are all siblings of the bundle).
 *
 *   2. There is nothing to swap. Updating is `bun add -g vibe-tavern@X.Y.Z`,
 *      which the package manager does far better than a hand-rolled installer,
 *      so the download/verify/extract/swap pipeline and its rollback machinery
 *      are deliberately absent here.
 *
 * Usage:
 *   vibe-tavern
 *   vibe-tavern --version
 */

import { parseArgs } from "node:util";
import { join } from "node:path";
import { rememberBootedStorePaths, refusedBootChannelDefault, resolveStandalonePaths, standaloneListenPort, type StandalonePaths } from "./standalone-paths.js";
import { DataLocationRefusedError, DataRootUnresolvedError } from "./data-directory/boot-resolution.js";
import { startServerRuntime } from "./server-runtime.js";
import type { RuntimeBootPaths } from "./server-runtime-config.js";
import { getCurrentVersion, printVersion } from "./updater.js";
import { runNpmCheckUpdate, runNpmUpdate } from "../domain/update/npm-update.js";

const PACKAGE_ROOT = import.meta.dir;

const { values, positionals } = parseArgs({
	args: process.argv.slice(2),
	options: {
		version: { type: "boolean", short: "v" },
		yes: { type: "boolean", short: "y" },
	},
	strict: false,
	allowPositionals: true,
});

if (values.version === true) {
	printVersion();
	process.exit(0);
}

const subcommand = positionals[0];
if (subcommand === "check-update") {
	void runNpmCheckUpdate();
} else if (subcommand === "update") {
	void runNpmUpdate({ yes: values.yes === true });
} else if (subcommand === "rollback") {
	// The binary channel rolls back by restoring the tree its last swap
	// replaced. Nothing here keeps a copy of the previous version — but the
	// package manager can fetch any published one, which is strictly better
	// than a single-step undo.
	console.log(`Vibe Tavern v${getCurrentVersion()} was installed with bun.`);
	console.log("");
	console.log("  Roll back to a specific version: bun add -g vibe-tavern@<version>");
	console.log("  Published versions:              bun pm view vibe-tavern versions");
	console.log("");
	console.log("Releases: https://github.com/Noineri/vibe_tavern/releases");
	process.exit(1);
} else {
	// DS-15.1: the same `await main()` shape as standalone-server.ts — its
	// comment carries the reason (a Bun 1.4.4 bytecode defect that a
	// top-level await dodges). This channel's bundle runs under the user's
	// own bun and is never compiled to bytecode, so the defect cannot
	// manifest here; the entries keep one boot contract.
	await main();
}

async function main() {
	// DS-8: the retryable resolution — the same contract as
	// standalone-server.ts, anchored on the package root (this channel's
	// program directory — the web bundle's and the settings file's anchor).
	const resolveBoot = async (): Promise<RuntimeBootPaths> => {
		// DS-4: the ONE data-root resolution, before startServerRuntime.
		const paths: StandalonePaths = await resolveStandalonePaths({ baseDir: PACKAGE_ROOT });
		// DS-7 of the data-directory switch plan: the process stays on the
		// root it booted with until exit — recorded per resolution, so the
		// update orchestrator's pre-update snapshot reads THIS root and never
		// re-derives one from disk.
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
		// The same refusal contract as standalone-server.ts: a data root the
		// wiring will not resolve silently (an explicit first-use choice owed,
		// or a rejected location record) never starts the runtime. DS-14: the
		// refusal serves NAMED through the recovery app (the first-use
		// choice's screen, the rejected record's repair) instead of a bare
		// exit, mirroring the typed location refusal below — with the same
		// creates-nothing rule: no logsDir, no extraDataDirs, and the attempt
		// dataDir is a first-use choice's DETECTED LIBRARY (the status's
		// library facts read its database) or the channel default when no
		// library stands. The boot re-resolution inside throws the same
		// refusal before its first mkdir, so the attempt touches nothing.
		if (err instanceof DataRootUnresolvedError) {
			console.error("[npm] Start refused:", err.message);
			const resolution = err.resolution;
			const attemptDataDir = resolution.kind === "first-use-choice-required" ? resolution.legacyDataDir : refusedBootChannelDefault(PACKAGE_ROOT);
			await startServerRuntime({
				mode: "standalone",
				dataDir: attemptDataDir,
				assetsDir: join(attemptDataDir, "assets"),
				staticDir: join(PACKAGE_ROOT, "web"),
				staticEnabled: await Bun.file(join(PACKAGE_ROOT, "web", "index.html")).exists(),
				host: process.env.VIBE_TAVERN_HOST ?? "0.0.0.0",
				port: standaloneListenPort(),
				extraDataDirs: [],
				shutdownSignals: ["SIGINT", "SIGTERM", "SIGHUP"],
				missingFrontendMessage:
					"Frontend not found in the installed package. Reinstall with: bun add -g vibe-tavern@latest",
				resolveBoot,
				// DS-12: the recovery surface's start_over needs the channel
				// default; the refused resolution carried no facts carrier, so
				// the entry point derives it through the ONE policy over the
				// package root (standalone-paths.ts refusedBootChannelDefault).
				refusedBootChannelDefault: refusedBootChannelDefault(PACKAGE_ROOT),
			}).catch((fatal: unknown) => {
				console.error("[npm] Fatal error:", fatal);
				process.exit(1);
			});
			return;
		}
		// DS-8: the typed location refusal serves its NAMED state through the
		// recovery app — the npm channel's bundle sits in the package root,
		// so the refused boot serves it from there; the retry re-resolves.
		if (err instanceof DataLocationRefusedError) {
			console.error("[npm] Start refused:", err.message);
			await startServerRuntime({
				mode: "standalone",
				dataDir: err.facts.dataDir,
				assetsDir: join(err.facts.dataDir, "assets"),
				staticDir: join(PACKAGE_ROOT, "web"),
				staticEnabled: await Bun.file(join(PACKAGE_ROOT, "web", "index.html")).exists(),
				host: process.env.VIBE_TAVERN_HOST ?? "0.0.0.0",
				port: standaloneListenPort(),
				logsDir: join(err.facts.dataDir, "logs"),
				extraDataDirs: [join(err.facts.dataDir, "traces")],
				shutdownSignals: ["SIGINT", "SIGTERM", "SIGHUP"],
				missingFrontendMessage:
					"Frontend not found in the installed package. Reinstall with: bun add -g vibe-tavern@latest",
				resolveBoot,
				// DS-12: the recovery surface's start_over needs the channel
				// default; the refused resolution carried no facts carrier, so
				// the entry point derives it through the ONE policy over the
				// package root (standalone-paths.ts refusedBootChannelDefault).
				refusedBootChannelDefault: refusedBootChannelDefault(PACKAGE_ROOT),
			}).catch((fatal: unknown) => {
				console.error("[npm] Fatal error:", fatal);
				process.exit(1);
			});
			return;
		}
		throw err;
	}
	// Same default as the standalone build: mobile access is a shipped feature
	// and it needs a non-loopback bind. Deviating here would make "mobile access
	// doesn't work" depend on which channel the user installed from.
	const host = process.env.VIBE_TAVERN_HOST ?? "0.0.0.0";

	console.log(`[npm] Vibe Tavern v${getCurrentVersion()}`);

	await startServerRuntime({
		mode: "standalone",
		dataDir: boot.dataDir,
		assetsDir: boot.assetsDir,
		staticDir: boot.staticDir,
		staticEnabled: boot.staticEnabled,
		host,
		port: standaloneListenPort(),
		logsDir: boot.logsDir,
		extraDataDirs: boot.extraDataDirs,
		shutdownSignals: ["SIGINT", "SIGTERM", "SIGHUP"],
		missingFrontendMessage:
			"Frontend not found in the installed package. Reinstall with: bun add -g vibe-tavern@latest",
		activeLocation: boot.activeLocation,
		dataDirectory: boot.dataDirectory,
		resolveBoot,
	}).catch((err) => {
		console.error("[npm] Fatal error:", err);
		process.exit(1);
	});
}
