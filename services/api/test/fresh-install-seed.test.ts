/**
 * DS-3_zip_identity — the fresh-install seed
 * (`server/data-directory/fresh-install-seed.ts`): the package-only marker
 * the Windows ZIP build emits under the updater-protected `data/` root.
 *
 * Pins the format (deterministic bytes, the strict validator's refusals),
 * the emission (the build step's ONE writer: name and location under
 * `<dist>/data/`), and the plan's own separations — distinct from the
 * persistent selector (DS-2's ZIP settings file), and on the data-dir
 * exclusion list (a package-only marker is not user data).
 *
 * mkdtemp `vt-fresh-seed-` roots; no manual rm (the test:file wrapper's
 * private TEMP root is swept on exit). No env mutations, no doubles — the
 * module is pure bytes plus plain writes.
 */
import { describe, expect, it } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	FRESH_INSTALL_SEED_FILENAME,
	FRESH_INSTALL_SEED_FORMAT_VERSION,
	FRESH_INSTALL_SEED_KIND,
	freshInstallSeedBytes,
	freshInstallSeedPath,
	isFreshInstallSeed,
	writeFreshInstallSeed,
} from "../src/server/data-directory/fresh-install-seed.js";
import { ZIP_SETTINGS_FILENAME } from "../src/server/data-directory/location-policy.js";
import { DATA_DIR_EXCLUSIONS } from "../src/domain/backup/backup-inventory.js";

describe("the seed's bytes", () => {
	it("round-trip: the emitted bytes are a valid seed", () => {
		expect(isFreshInstallSeed(freshInstallSeedBytes())).toBe(true);
	});

	it("deterministic — the archive is byte-reproducible for a version", () => {
		expect(freshInstallSeedBytes()).toBe(freshInstallSeedBytes());
	});

	it("carries this build's format version and kind, nothing else", () => {
		const parsed = JSON.parse(freshInstallSeedBytes()) as Record<string, unknown>;
		expect(Object.keys(parsed).sort()).toEqual(["formatVersion", "kind"]);
		expect(parsed["formatVersion"]).toBe(FRESH_INSTALL_SEED_FORMAT_VERSION);
		expect(parsed["kind"]).toBe(FRESH_INSTALL_SEED_KIND);
	});
});

describe("the validator — nothing but this build's seed is a seed", () => {
	it("refuses: not JSON", () => {
		expect(isFreshInstallSeed("not json")).toBe(false);
	});

	it("refuses: a JSON array, string or number", () => {
		expect(isFreshInstallSeed("[1, 2]")).toBe(false);
		expect(isFreshInstallSeed("\"a seed\"")).toBe(false);
		expect(isFreshInstallSeed("1")).toBe(false);
	});

	it("refuses: the wrong kind", () => {
		expect(isFreshInstallSeed(JSON.stringify({ formatVersion: FRESH_INSTALL_SEED_FORMAT_VERSION, kind: "something-else" }))).toBe(false);
	});

	it("refuses: a missing kind or format version", () => {
		expect(isFreshInstallSeed(JSON.stringify({ formatVersion: FRESH_INSTALL_SEED_FORMAT_VERSION }))).toBe(false);
		expect(isFreshInstallSeed(JSON.stringify({ kind: FRESH_INSTALL_SEED_KIND }))).toBe(false);
	});

	it("refuses: a newer format version — a newer package's marker is not this build's seed", () => {
		expect(
			isFreshInstallSeed(JSON.stringify({ formatVersion: FRESH_INSTALL_SEED_FORMAT_VERSION + 1, kind: FRESH_INSTALL_SEED_KIND })),
		).toBe(false);
	});
});

describe("the emission — the build's one writer", () => {
	it("writes <dist>/data/<seed> with valid bytes, creating the directory", async () => {
		const dist = await mkdtemp(join(tmpdir(), "vt-fresh-seed-"));
		const seedPath = await writeFreshInstallSeed(dist);
		expect(seedPath).toBe(freshInstallSeedPath(join(dist, "data")));
		expect(await Bun.file(seedPath).exists()).toBe(true);
		expect(isFreshInstallSeed(await Bun.file(seedPath).text())).toBe(true);
	});
});

describe("the plan's separations", () => {
	it("distinct from the persistent selector (DS-2's ZIP settings file)", () => {
		expect(FRESH_INSTALL_SEED_FILENAME).not.toBe(ZIP_SETTINGS_FILENAME);
	});

	it("on the data-dir exclusion list as an exact entry — a package-only marker is not user data", () => {
		const entry = DATA_DIR_EXCLUSIONS.find((exclusion) => exclusion.entry === FRESH_INSTALL_SEED_FILENAME);
		expect(entry?.kind).toBe("exact");
		expect(entry?.reason.length ?? 0).toBeGreaterThan(0);
	});
});
