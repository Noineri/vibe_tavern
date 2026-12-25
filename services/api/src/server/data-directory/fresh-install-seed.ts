/**
 * The ZIP channel's fresh-install seed (DS-3 of the data-directory switch
 * plan) — the package-only marker that says "this data directory arrived
 * with the archive; no one has ever used it".
 *
 * Distinct from the persistent selector (DS-2's record at
 * `<programDir>/.vibe-tavern-location.json`, location-policy.ts
 * ZIP_SETTINGS_FILENAME): the selector is state a boot WRITES; the seed is
 * a marker the BUILD writes. It sits under `data/` — the one top-level
 * name every updater version skips (server/updater.ts PROTECTED_NAMES, set
 * unchanged since the updater's introduction), so a self-update never
 * plants one (the swap skips the whole `data` tree), and a seed present
 * after a version change means a manual extraction over an older build.
 *
 * ZIP-only, absent in the installer: scripts/build-windows-dist.ts is the
 * one emitter; the installed channels (installer/vibe-tavern.iss packaging
 * scripts/build-standalone.ts's out/standalone, which never writes one)
 * keep the per-user OS default as their fresh root and need no marker.
 * The Linux standalone (build-linux-dist.ts) ships no seed either — its
 * fresh boot initializes at the same channel default through the
 * resolver's no-seed branch (first-use.ts).
 *
 * Consumed by the first-use resolver (first-use.ts): a VALID seed beside a
 * detected legacy library is the manual-extraction-over-an-older-build
 * case and goes to the explicit first-use choice; every other branch
 * ignores it. After initialization the record's completedInitialization
 * is the state (the plan's line), never this file's presence: it is not
 * deleted (a removal is one more write that can fail on read-only media,
 * and it changes nothing) and never depended on — a saved choice wins
 * over any seed.
 *
 * A package-only marker is not user data:
 * domain/backup/backup-inventory.ts's DATA_DIR_EXCLUSIONS carries the name
 * (the one list of what the data dir holds that is not content), so
 * backups never carry it.
 *
 * Self-contained on purpose — no repository imports: the build script
 * reads this module without pulling the selection store or the DB package
 * into the build's graph.
 */

import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

export const FRESH_INSTALL_SEED_FORMAT_VERSION = 1;

/** The marker string — the seed's own kind, not any install's state. */
export const FRESH_INSTALL_SEED_KIND = "vibe-tavern-fresh-install-seed";

export const FRESH_INSTALL_SEED_FILENAME = ".vibe-tavern-fresh-install.json";

/** The seed's bytes — deterministic on purpose (no timestamps): the
 *  distribution archive stays byte-reproducible for a version. */
export function freshInstallSeedBytes(): string {
	return `${JSON.stringify({ formatVersion: FRESH_INSTALL_SEED_FORMAT_VERSION, kind: FRESH_INSTALL_SEED_KIND }, null, 2)}\n`;
}

function isJsonObject(raw: unknown): raw is Record<string, unknown> {
	return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

/**
 * Validate seed bytes strictly: the marker string AND this build's format
 * version. A newer version's seed is a newer package's marker — not this
 * build's seed; the resolver treats it as no seed, and the boot falls to
 * the legacy-retention branch, never to a wrong switch.
 */
export function isFreshInstallSeed(raw: string): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return false;
	}
	if (!isJsonObject(parsed)) return false;
	const kind = parsed["kind"];
	const formatVersion = parsed["formatVersion"];
	return kind === FRESH_INSTALL_SEED_KIND && formatVersion === FRESH_INSTALL_SEED_FORMAT_VERSION;
}

/** The seed's path inside a data root — the ONE derivation (the build
 *  writes it there; the resolver probes it there). */
export function freshInstallSeedPath(dataDir: string): string {
	return join(dataDir, FRESH_INSTALL_SEED_FILENAME);
}

/**
 * The build's emission — the ONE writer of the seed (the packaging step of
 * scripts/build-windows-dist.ts): `<distRoot>/data/<seed>`, the directory
 * created with it. Returns the written path for the build log.
 */
export async function writeFreshInstallSeed(distRoot: string): Promise<string> {
	const seedPath = freshInstallSeedPath(join(distRoot, "data"));
	await mkdir(dirname(seedPath), { recursive: true });
	await Bun.write(seedPath, freshInstallSeedBytes());
	return seedPath;
}
