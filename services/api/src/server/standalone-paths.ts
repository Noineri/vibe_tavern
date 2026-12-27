/**
 * Standalone path resolution for Vibe Tavern.
 *
 * Centralizes all directory resolution for the standalone .exe build — and,
 * since DS-4 of the data-directory switch plan, the ONE seam the managed
 * channels' data root resolves through: `resolveStandalonePaths` asks the
 * boot resolver (`server/data-directory/boot-resolution.ts` — the DS-1
 * location policy, the DS-2 selection record and the DS-3 first-use
 * transaction composed once per launch) before anything else, so the boot,
 * the update orchestrator's pre-update snapshot and the rollback CLI's
 * listing — this function's callers — cannot disagree about which library
 * this install works in. The web dir follows the same one-derivation rule:
 * a resolved boot anchors `web/` on the anchor the policy carried
 * (`webBundleAnchor` — the web bundle is independent of the selected root),
 * an unmanaged launch keeps today's `baseDir` anchor below. Unmanaged
 * launch modes (docker; the dev family; android) keep today's derivation
 * below, untouched: the resolver answers the stable reason code and
 * resolves no paths for them.
 *
 * Environment variables (the overrides keep today's meaning at their seams):
 *   VIBE_TAVERN_DATA_DIR  — all user data (DB, assets, traces, logs)
 *   VIBE_TAVERN_DB_PATH   — re-points the database alone (honored for a
 *                           managed resolution through the policy, the same
 *                           meaning the runtime-store seam applies)
 *   VIBE_TAVERN_WEB_DIR   — built frontend static files
 *   VIBE_TAVERN_PORT      — listen port (default: 8787)
 *
 * The listen host is NOT resolved here: each server entry point reads
 * VIBE_TAVERN_HOST itself (standalone-server.ts, npm-server.ts — both
 * defaulting to 0.0.0.0 so mobile access works in every channel;
 * prod-server.ts builds its own config and never calls this module).
 *
 * OS convention defaults:
 *   Windows: %LOCALAPPDATA%\VibeTavern
 *   macOS:   ~/Library/Application Support/VibeTavern
 *   Linux:   ~/.local/share/vibe-tavern
 */

import { homedir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { detectInstallKind } from "../domain/update/install-kind.js";
import {
	DataRootUnresolvedError,
	describeBootRefusal,
	resolveBootDataRoot,
	dataDirectoryFactsOf,
	type BootActiveLocation,
	type DataDirectoryFacts,
} from "./data-directory/boot-resolution.js";
import { resolveLocationPolicy } from "./data-directory/location-policy.js";

export interface StandalonePaths {
	/** Root directory for all user data. */
	readonly dataDir: string;
	/** SQLite database file path. */
	readonly dbPath: string;
	/** Avatar/image assets directory. */
	readonly assetsDir: string;
	/** Prompt trace export directory. */
	readonly traceDir: string;
	/** Debug log file directory. */
	readonly logsDir: string;
	/** Built frontend static files directory. May not exist in API-only mode. */
	readonly webDir: string;
	/** Whether the frontend static dir exists and contains index.html. */
	readonly webEnabled: boolean;
	/** Listen port. */
	readonly port: number;
	/** DS-8's identity-pass input: the established record's facts when a
	 *  completed selection governs this boot (the entry point threads it
	 *  into the runtime config); undefined for an overridden, freshly
	 *  initialized or unmanaged boot. */
	readonly location: BootActiveLocation | undefined;
	/** DS-12's capability facts carrier — the resolved boot's own answers
	 *  (dataDirectoryFactsOf), threaded to the runtime config for the Data
	 *  block's capability surface; undefined for an unmanaged launch, which
	 *  resolves no managed facts at all. */
	readonly dataDirectory?: DataDirectoryFacts;
}

/** The OS-convention per-user default data dir — exported since DS-4: the
 *  ONE copy of this table, read by `resolveStandalonePaths` itself when it
 *  supplies the boot resolver's `osDefaultDataDir` input (a test injects a
 *  disposable root instead; never a second copy of the table). */
export function defaultDataDir(): string {
	const platform = process.platform;

	if (platform === "win32") {
		const localAppData = process.env.LOCALAPPDATA;
		if (localAppData) {
			return resolve(localAppData, "VibeTavern");
		}
		return resolve(homedir(), "AppData", "Local", "VibeTavern");
	}

	if (platform === "darwin") {
		return resolve(homedir(), "Library", "Application Support", "VibeTavern");
	}

	// Linux and other POSIX
	const xdgData = process.env.XDG_DATA_HOME;
	if (xdgData) {
		return resolve(xdgData, "vibe-tavern");
	}
	return resolve(homedir(), ".local", "share", "vibe-tavern");
}

/**
 * Where `web/` sits relative to the running program.
 *
 * `baseDir` exists because the anchor is not the same in every distribution.
 * A compiled binary keeps web/ next to the executable, so process.execPath is
 * right. An npm install runs under the USER'S bun — process.execPath points at
 * ~/.bun/bin/bun, nowhere near the package — so npm-server.ts passes its own
 * import.meta.dir instead.
 */
async function defaultWebDir(baseDir: string | undefined): Promise<string> {
	const anchor = baseDir ?? resolve(process.execPath, "..");
	const anchoredWebDir = resolve(anchor, "web");
	if (await Bun.file(resolve(anchoredWebDir, "index.html")).exists()) {
		return anchoredWebDir;
	}

	return resolve(process.cwd(), "out", "apps", "web");
}

export interface StandalonePathOptions {
	/** Anchor for `web/`. Defaults to the executable's directory. */
	readonly baseDir?: string;
}

/** The listen port's ONE derivation (VIBE_TAVERN_PORT, default 8787) —
 *  environment-derived, never resolution-derived, so the entry points read
 *  it for a REFUSED boot too (DS-8: a typed location refusal surfaces before
 *  the resolution answered paths, and the refused boot still binds its
 *  port to serve the named state through the recovery app). */
export function standaloneListenPort(): number {
	return Number(process.env.VIBE_TAVERN_PORT ?? "8787");
}

/**
 * The channel's default data dir for a REFUSED boot (DS-12's recovery
 * surface): the resolution that threw carried no facts carrier, but the
 * recovery state's `start_over` creates the new library at the channel
 * default. Derived through the ONE pure policy (location-policy.ts) over
 * the channel's own inputs — the same inputs `resolveStandalonePaths`
 * passes the boot resolver (the executable's directory unless the caller
 * passes the npm channel's package root, the OS default from
 * `defaultDataDir`'s one table), so the derivation agrees with the boot's
 * by construction. A refusal happens only on a managed resolution; a
 * policy that answers unmanaged here is a wiring bug, refused loudly.
 */
export function refusedBootChannelDefault(baseDir?: string): string {
	const policy = resolveLocationPolicy({
		platform: process.platform,
		installKind: detectInstallKind(),
		workingDir: process.cwd(),
		rootDir: process.cwd(),
		programDir: baseDir ?? dirname(process.execPath),
		osDefaultDataDir: defaultDataDir(),
	});
	if (!policy.managed) {
		throw new Error("a location refusal on an unmanaged channel — a wiring bug: the recovery surface has no channel default");
	}
	return policy.channelDefaultDataDir;
}

// ─── The booted store paths — the process's own root until exit ──────────────

/**
 * The process's BOOTED data root and database — the ONE process-scoped
 * memo of the resolution this process launched with (DS-7 of the
 * data-directory switch plan, the corrections' line: "hand the process
 * the root it booted with, never a re-derivation"). The boot entry points
 * write it once, right after their single `resolveStandalonePaths` call;
 * the update orchestrator's pre-update snapshot reads it, so a location
 * record changed on disk mid-process (a staged switch another route
 * wrote) can never move THIS process's snapshot target — the plan's line
 * that a running process stays on its confirmed root until exit.
 *
 * The memo is deliberately NOT written inside `resolveStandalonePaths`
 * itself: tests and the rollback CLI re-resolve per call under mutated
 * environments, and a self-writing resolution would poison those. The
 * entry points own the write; a process that never wrote one (a test
 * context) answers null and the consumer refuses by name, never guesses.
 */
export interface BootedStorePaths {
	/** The booted data root — the library this process works in. */
	readonly dataDir: string;
	/** The booted database file, the `VIBE_TAVERN_DB_PATH` seam honored. */
	readonly dbPath: string;
}

let bootedMemo: BootedStorePaths | null = null;

/** Record this process's booted root — the boot entry points' one write,
 *  after their single resolution and before anything else runs. */
export function rememberBootedStorePaths(paths: BootedStorePaths): void {
	bootedMemo = paths;
}

/** The booted root this process launched with, or null when this process
 *  never recorded one (a test context; a wiring that skipped the boot). */
export function bootedStorePaths(): BootedStorePaths | null {
	return bootedMemo;
}

/** Test seam — the memo is process-global; every test file that pins it
 *  resets it so a later file in the shared api-suite process never reads
 *  a stale boot. */
export function __resetBootedStorePathsForTests(): void {
	bootedMemo = null;
}

export async function resolveStandalonePaths(
	options: StandalonePathOptions = {},
): Promise<StandalonePaths> {
	// DS-4: the ONE data-root resolution, before this process's first mkdir.
	// The osDefaultDataDir input is this module's own defaultDataDir() value —
	// the one copy of the OS-convention table; the resolver never derives it.
	const resolution = await resolveBootDataRoot({
		baseDir: options.baseDir,
		osDefaultDataDir: defaultDataDir(),
	});

	let dataDir: string;
	let dbPath: string;
	// DS-8's identity-pass input — the established record's facts for a
	// resolved `open` boot; undefined for every other answer (an unmanaged
	// launch resolves nothing, an override outranks the record, a
	// first-use initialization just created it).
	let location: BootActiveLocation | undefined;
	// DS-12's capability facts carrier — the resolved managed boot's answers,
	// mapped once (dataDirectoryFactsOf); absent for every other answer.
	let dataDirectory: DataDirectoryFacts | undefined;
	// The web bundle's anchor — ONE derivation, the policy's answer: a
	// resolved boot reads the anchor the policy carried (webBundleAnchor —
	// the web bundle is independent of the selected root, so whatever
	// override or selection moved the data directory, the frontend stays
	// beside the program; location-policy.ts's contract); an unmanaged
	// launch keeps today's options.baseDir anchor — its resolution carries
	// no paths, and defaultWebDir's own execPath default applies when the
	// caller passes no baseDir.
	let webBundleAnchor: string | undefined;
	if (resolution.kind === "unmanaged") {
		location = undefined;
		// Today's derivation, untouched, for the launch modes the policy
		// leaves unmanaged (docker; the dev family; android — its launcher
		// injects VIBE_TAVERN_DATA_DIR and the kind stays unmanaged).
		dataDir = process.env.VIBE_TAVERN_DATA_DIR
			? resolve(process.env.VIBE_TAVERN_DATA_DIR)
			: defaultDataDir();
		dbPath = resolve(dataDir, "vibe-tavern.db");
		webBundleAnchor = options.baseDir;
	} else if (resolution.kind === "resolved") {
		// A managed channel: the resolver's root, the policy's database
		// derivation (the same meaning the runtime-store seam applies when
		// the store opens — agreement pinned in boot-resolution.test.ts) and
		// the anchor the policy carried for web/ — never re-derived here.
		dataDir = resolution.dataDir;
		dbPath = resolution.dbPath;
		webBundleAnchor = resolution.webBundleAnchor;
		location = resolution.activeLocation;
		dataDirectory = dataDirectoryFactsOf(resolution);
	} else {
		// The two states a boot must never resolve a root for: the explicit
		// first-use choice the machine never makes, and a location record
		// this build refuses. No directory is created, no store opens on a
		// guessed root — the entry point logs the fact line and refuses.
		throw new DataRootUnresolvedError(resolution, describeBootRefusal(resolution));
	}

	// VIBE_TAVERN_WEB_DIR keeps today's meaning above the anchor (the
	// explicit web override wins; the policy's answer carries no web path);
	// defaultWebDir keeps its index.html probe and its <cwd>/out/apps/web
	// fallback exactly as they are.
	const webDir = process.env.VIBE_TAVERN_WEB_DIR
		? resolve(process.env.VIBE_TAVERN_WEB_DIR)
		: await defaultWebDir(webBundleAnchor);

	const webEnabled = await Bun.file(resolve(webDir, "index.html")).exists();

	return {
		dataDir,
		dbPath,
		assetsDir: resolve(dataDir, "assets"),
		traceDir: resolve(dataDir, "traces"),
		logsDir: resolve(dataDir, "logs"),
		webDir,
		webEnabled,
		port: standaloneListenPort(),
		location,
		dataDirectory,
	};
}
