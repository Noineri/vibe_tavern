/**
 * The runtime's configuration surface (extracted from server-runtime.ts at
 * DS-8 of the data-directory switch plan, when the boot identity pass's
 * wiring pushed that file past its 800-line arch-gate cap — extraction,
 * never compression, the same remedy the port pre-check, the shutdown
 * wiring and the boot maintenance passes each took before it). The types
 * and the cadence constants live here; server-runtime.ts re-exports them
 * so every importer keeps its path (the BR-4 re-export convention).
 */

import type { BootActiveLocation, DataDirectoryFacts } from "./data-directory/boot-resolution.js";
import type { StartupProgress } from "./startup-failure.js";

/** Planned daily freshness; injected into the owned oracle, never a UI cadence. */
export const MODEL_CATALOG_FRESHNESS_MS = 24 * 60 * 60 * 1000;
/** Owner ruling 2026-12-18: a manual warm takes its route from the local catalogue within its validity
 * period — no catalogue request before every click; the term is the one the local model catalogue already has. */
export const OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS = 24 * 60 * 60 * 1000;
/** Same keepalive cadence as the source agent-run events transport. */
export const MODEL_ORACLE_HEARTBEAT_MS = 15_000;

/**
 * Everything needed to build the live Hono application: data dirs, startup
 * file checks, stores, seed, tokenizers, domain services, feature registry.
 * Shared by the network-facing servers (prod/standalone, which wrap it in
 * `startServerRuntime`'s bind-first bootstrap) and the web dev server, which
 * mounts the returned app in-process next to the HMR frontend.
 */
export interface RuntimeAppConfig {
	readonly mode: "prod" | "standalone" | "dev";
	readonly siwcHeadlessPort?: number;
	readonly rootDir?: string;
	readonly dataDir: string;
	readonly assetsDir: string;
	/** Built frontend directory to serve. Omit for API-only mode (dev server,
	 *  `prod-server --api-only`) — the web-bundle startup checks are skipped. */
	readonly staticDir?: string;
	readonly logsDir?: string;
	readonly extraDataDirs?: readonly string[];
	/** Frontend files baked into the standalone binary, keyed by the URL
	 *  pathname each answers. When non-empty, the SPA is served from the binary
	 *  itself; no on-disk web/ folder is required. Sourced from
	 *  embedded-web-assets.ts. */
	readonly embeddedWebFiles?: ReadonlyMap<string, Blob>;
	/** Progress reporter for a start that goes wrong: how far the attempt got
	 *  (storage update state, store opened). The catch in startServerRuntime
	 *  and the dev server turn the collected events into the recovery state. */
	readonly onStartupProgress?: StartupProgress;
	/** DS-8's identity-pass input: the established record's facts when a
	 *  completed selection governs this boot (the entry point threads the
	 *  boot resolution's `activeLocation`); undefined for an overridden,
	 *  freshly initialized or unmanaged boot — the pass's halves
	 *  (startup-data-location.ts) skip, and today's behaviour stands. */
	readonly activeLocation?: BootActiveLocation;
	/** DS-12's capability facts carrier: the resolved boot's own answers
	 *  (dataDirectoryFactsOf) for the Data block's capability surface. The
	 *  composition in server-runtime builds the surface from it; undefined
	 *  for an unmanaged or refused boot, where no managed facts exist. */
	readonly dataDirectory?: DataDirectoryFacts;
}

export interface ServerRuntimeConfig {
	readonly mode: "prod" | "standalone";
	readonly rootDir?: string;
	readonly dataDir: string;
	readonly assetsDir: string;
	readonly staticDir: string;
	readonly staticEnabled: boolean;
	readonly host: string;
	readonly port: number;
	readonly logsDir?: string;
	readonly extraDataDirs?: readonly string[];
	readonly checkPortBeforeListen?: boolean;
	readonly shutdownSignals?: readonly NodeJS.Signals[];
	readonly missingFrontendMessage: string;
	readonly embeddedWebFiles?: ReadonlyMap<string, Blob>;
	/** DS-8's identity-pass input, threaded to createRuntimeApp (see
	 *  RuntimeAppConfig.activeLocation). */
	readonly activeLocation?: BootActiveLocation;
	/** DS-12's capability facts carrier, threaded to createRuntimeApp (see
	 *  RuntimeAppConfig.dataDirectory); the retryable resolution re-answers
	 *  it per attempt. */
	readonly dataDirectory?: DataDirectoryFacts;
	/** DS-12's recovery-surface input for a REFUSED boot: the channel's own
	 *  default data dir, derived by the entry point through the ONE pure
	 *  policy (standalone-paths.ts refusedBootChannelDefault) — the refused
	 *  resolution carried no facts carrier (dataDirectory stays undefined),
	 *  but the location_missing state's `start_over` creates the new
	 *  library at this default. The retryable resolution does not re-answer
	 *  it: the field belongs to the refused-boot config alone (a healthy
	 *  attempt carries the carrier's channelDefaultDataDir). */
	readonly refusedBootChannelDefault?: string;
	/**
	 * DS-8's retryable resolution, with DS-4b's correction: the managed entry
	 * points' ONE mapping of a fresh `resolveStandalonePaths` answer into the
	 * config fields the resolution owns. Present when the boot resolves
	 * through the seam. The entry point calls it ONCE before
	 * startServerRuntime and threads the answer in — that first resolution IS
	 * the first attempt's, and a healthy boot's first attempt never
	 * re-resolves (the decision: start-attempt-resolution.ts). Every RETRY
	 * calls it and continues from its answer, so the location states the
	 * resolution refuses with (DataLocationRefusedError — a missing drive, a
	 * write-locked library) reach the user through the recovery app and the
	 * retry genuinely re-resolves (reconnect the drive, press Retry); a
	 * REFUSED boot's first attempt calls it too — the entry's own resolution
	 * threw, the config carries no resolution, and the re-thrown refusal is
	 * what keeps the attempt creating nothing.
	 * Absent (prod-server, the unmanaged modes): today's behaviour — the
	 * passed config fields stand as given.
	 */
	readonly resolveBoot?: () => Promise<RuntimeBootPaths>;
}

/**
 * The config fields a boot resolution owns (DS-8) — what
 * `ServerRuntimeConfig.resolveBoot` answers: the data root and every
 * directory derived from it, plus the identity-pass input. The listen port
 * and host are NOT here: they are environment-derived, not
 * resolution-derived, and the early bind reads them before any attempt
 * runs.
 */
export interface RuntimeBootPaths {
	readonly dataDir: string;
	readonly assetsDir: string;
	readonly staticDir: string;
	readonly staticEnabled: boolean;
	readonly logsDir: string;
	readonly extraDataDirs: readonly string[];
	readonly activeLocation: BootActiveLocation | undefined;
	/** DS-12's capability facts carrier — the resolution's own answers
	 *  (dataDirectoryFactsOf); undefined for an unmanaged answer. */
	readonly dataDirectory: DataDirectoryFacts | undefined;
}

/**
 * The ONE mapping of a start attempt's config into the runtime app's —
 * what `startServerRuntime`'s attempt hands `createRuntimeApp`. Every
 * resolution-owned field rides it, the facts carrier included: a field
 * dropped here composes the channel-unavailable surface, whose loud check
 * refuses a managed launch (DS-15.1's ZIP smoke: the attempt's hand-built
 * literal omitted `dataDirectory`, so the compiled boot never finished —
 * it died in the recovery app behind the loading placeholder).
 */
export function runtimeAppConfigOf(
	config: ServerRuntimeConfig,
	parts: {
		readonly siwcHeadlessPort?: number;
		readonly onStartupProgress: StartupProgress;
	},
): RuntimeAppConfig {
	return {
		mode: config.mode,
		siwcHeadlessPort: parts.siwcHeadlessPort,
		rootDir: config.rootDir,
		dataDir: config.dataDir,
		assetsDir: config.assetsDir,
		staticDir: config.staticEnabled ? config.staticDir : undefined,
		logsDir: config.logsDir,
		extraDataDirs: config.extraDataDirs,
		embeddedWebFiles: config.embeddedWebFiles,
		activeLocation: config.activeLocation,
		dataDirectory: config.dataDirectory,
		onStartupProgress: parts.onStartupProgress,
	};
}
