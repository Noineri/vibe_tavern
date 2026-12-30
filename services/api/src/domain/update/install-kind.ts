/**
 * Install-kind classification — the one leaf every consumer reads.
 *
 * Moved here from update-orchestrator.ts (DS-1, the data-directory switch
 * plan) so the update orchestrator AND the location policy
 * (server/data-directory/location-policy.ts) share ONE classifier without an
 * updater → paths → updater import cycle: this module imports no services
 * module, so server/updater.ts and server/standalone-paths.ts can both read
 * it. The one repo-internal import is downward (DS-3b): the kinds'
 * `InstallKind` type is DERIVED from the contract's
 * `DATA_DIRECTORY_INSTALL_KINDS` (api-contracts is a leaf below it) — the
 * list is written once, in the contract, and can no longer drift from the
 * classifier. The orchestrator and api/adapters/system-adapter.ts keep
 * importing it — never a second classification.
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DataDirectoryInstallKind } from "@vibe-tavern/api-contracts";

declare const VIBE_TAVERN_VERSION: string | undefined;
declare const VIBE_TAVERN_INSTALL_KIND: string | undefined;

/**
 * Defined once here and imported back by server/updater.ts (its former home)
 * and the update orchestrator: the classifier's one compiled-input. Every
 * module reads the same Bun `define` — build-standalone.ts,
 * build-windows-dist.ts and build-npm-dist.ts stamp VIBE_TAVERN_VERSION into
 * the whole bundle — so the value is identical everywhere by construction.
 */
export const IS_COMPILED = typeof VIBE_TAVERN_VERSION !== "undefined";

/**
 * Install kind declared at build time via Bun's `define` (build-npm-dist.ts
 * and build-android-native.ts). Undefined in every other build, where
 * classifyInstallKind falls back to inference. See the classifier for why the
 * npm channel cannot be inferred.
 */
const DECLARED_INSTALL_KIND: string | undefined =
	typeof VIBE_TAVERN_INSTALL_KIND !== "undefined" ? VIBE_TAVERN_INSTALL_KIND : undefined;

/**
 * Install-kind classification surfaced to the UI so the modal can fall back
 * to "Open release page" when self-update is not supported (Inno Setup,
 * Docker, dev builds).
 *
 * Docker MUST be checked before IS_COMPILED: the Docker image runs
 * `bun prod-server.js` (not a compiled binary), so IS_COMPILED is false —
 * checking IS_COMPILED first would mislabel Docker as "dev". The Dockerfile
 * sets VIBE_TAVERN_DOCKER=1 in the release stage.
 *
 * The npm build must be checked before EVERYTHING that reads execPath, and it
 * cannot be inferred — it has to be declared. An npm install is a JS bundle run
 * by the user's own bun, so process.execPath is ~/.bun/bin/bun: `IS_COMPILED`
 * is true (build-npm-dist.ts defines VIBE_TAVERN_VERSION to stamp the version),
 * no Inno marker exists, and the classifier would happily answer "standalone".
 * That answer is not merely a wrong label — it would authorise the binary-swap
 * updater to rename files inside the user's ~/.bun/bin. Hence the explicit
 * VIBE_TAVERN_INSTALL_KIND define, baked at build time by build-npm-dist.ts.
 * The Android native build declares `android` for the same reason: its binary
 * is inside the APK's read-only nativeLibraryDir and cannot be swapped.
 */
/** The install kinds — the contract's ONE list (`DATA_DIRECTORY_INSTALL_
 *  KINDS`, api-contracts), derived here since DS-3b: this module no longer
 *  writes its own copy, and a kind added or renamed in the contract moves
 *  the classifier's type with it (the literals below that name a kind are
 *  compiler-checked against this union). */
export type InstallKind = DataDirectoryInstallKind;

const INNO_MARKER_FILENAME = ".vibe-tavern-install";

/** Pure classifier — exported for unit testing (detection inputs are otherwise
 *  pinned at module load: IS_COMPILED, process.platform, process.execPath). */
export function classifyInstallKind(input: {
	declaredKind: string | undefined;
	dockerEnv: string | undefined;
	isCompiled: boolean;
	platform: string;
	execPath: string;
	hasInnoMarker: boolean;
}): InstallKind {
	if (input.declaredKind === "npm" || input.declaredKind === "android") return input.declaredKind;
	if (input.dockerEnv === "1") return "docker";
	if (!input.isCompiled) return "dev";
	if (input.hasInnoMarker) return "inno-setup";
	if (input.platform === "win32" && /Program Files[\\/]/i.test(input.execPath)) {
		return "inno-setup";
	}
	return "standalone";
}

export function detectInstallKind(): InstallKind {
	return classifyInstallKind({
		declaredKind: DECLARED_INSTALL_KIND,
		dockerEnv: process.env.VIBE_TAVERN_DOCKER,
		isCompiled: IS_COMPILED,
		platform: process.platform,
		execPath: process.execPath,
		hasInnoMarker: existsSync(join(dirname(process.execPath), INNO_MARKER_FILENAME)),
	});
}

/** Two channels can update themselves: standalone swaps its binary and npm
 * delegates to its package manager. Every other kind is updated by its
 * installer or deployment channel. */
export function canSelfUpdateInstallKind(kind: InstallKind): kind is "standalone" | "npm" {
	return kind === "standalone" || kind === "npm";
}
