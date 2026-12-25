/**
 * DS-3_zip_identity — the first-use resolver
 * (`server/data-directory/first-use.ts`): the plan's DS-3 decision table
 * and the durable first-use transaction, exercised through the real seam
 * DS-4 will call (resolveFirstUse) over disposable roots — never a real
 * settings location, never a real profile directory.
 *
 * The unit's self-check is the plan's row: simulate the old updater (the
 * REAL performSwap of server/updater.ts, staging a payload whose data/
 * carries the seed — the protected-name skip is the mechanism under test,
 * not a reimplementation) and manual extraction (the package copied over
 * an older build). Every other row of the table is pinned beside them:
 * fresh initialization beside the executable, the saved choice that wins
 * over any seed (the carried library on a new PC), legacy retention
 * without a seed, the explicit first-use choice, the in-flight record the
 * transaction's re-run owns, the rejected record that is never silently
 * replaced, and the installed channels' degenerate row.
 *
 * mkdtemp `vt-first-use-` roots; no manual rm of the roots (the test:file
 * wrapper's private TEMP root is swept on exit). No env mutations, no
 * doubles — the resolver takes paths as arguments, so nothing here can
 * touch the owner's real locations even by accident.
 */
import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	freshInstallSeedBytes,
	freshInstallSeedPath,
	writeFreshInstallSeed,
} from "../src/server/data-directory/fresh-install-seed.js";
import { readLibraryStamp, writeLibraryStamp } from "../src/server/data-directory/library-stamp.js";
import {
	mintLibraryIdentity,
	newSelectionRecord,
	readLocationSelection,
	writeLocationSelection,
} from "../src/server/data-directory/selection-store.js";
import { ZIP_SETTINGS_FILENAME } from "../src/server/data-directory/location-policy.js";
import { performSwap } from "../src/server/updater.js";
import { resolveFirstUse, type FirstUseResolution } from "../src/server/data-directory/first-use.js";
import { DomainError } from "../src/shared/errors.js";

/** The DB file that marks a directory as an existing VT library — the
 *  legacy-library probe reads exactly this name (first-use.ts). */
const LIBRARY_DB_FILENAME = "vibe-tavern.db";

/** A ZIP-channel install: the program directory (extraction folder), its
 *  settings file beside the executable, the channel default `<programDir>/
 *  data`, and a per-user OS default standing in for the real profile
 *  location — every path disposable. */
interface Channel {
	readonly programDir: string;
	readonly settingsFile: string;
	readonly channelDefaultDataDir: string;
	readonly osDefaultDataDir: string;
}

async function freshChannel(): Promise<Channel> {
	const programDir = await mkdtemp(join(tmpdir(), "vt-first-use-program-"));
	const osDefaultDataDir = await mkdtemp(join(tmpdir(), "vt-first-use-osdefault-"));
	return {
		programDir,
		settingsFile: join(programDir, ZIP_SETTINGS_FILENAME),
		channelDefaultDataDir: join(programDir, "data"),
		osDefaultDataDir,
	};
}

/** The legacy-library marker — the file the first boot of every version
 *  creates, so its presence is the signal the resolver probes. */
async function plantLegacyLibrary(dataDir: string): Promise<void> {
	await Bun.write(join(dataDir, LIBRARY_DB_FILENAME), "legacy library marker");
}

/** An established install's record — the saved choice every later boot
 *  opens. */
async function plantSavedChoice(settingsFile: string, dataDir: string): Promise<void> {
	await writeLocationSelection(
		settingsFile,
		newSelectionRecord({
			activeLocation: dataDir,
			activeIdentity: mintLibraryIdentity(),
			completedInitialization: true,
		}),
	);
}

/** Run the action and capture its refusal — never a resolved call mistaken
 *  for a pass, and never a second invocation of a side-effecting action. */
async function refusalOf(action: () => Promise<unknown>): Promise<unknown> {
	try {
		await action();
	} catch (error) {
		return error;
	}
	throw new Error("expected the call to refuse; it resolved instead");
}

/** Narrow a resolution to its initialized state — a row that expected the
 *  transaction and got another status fails HERE, naming the status. */
function initializedOf(resolution: FirstUseResolution): {
	via: "fresh" | "retained-legacy" | "resumed";
	dataDir: string;
	record: { completedInitialization: boolean; activeLocation: string; activeIdentity: { libraryToken: string } };
} {
	if (resolution.status !== "initialized") {
		throw new Error(`expected an initialized resolution, got '${resolution.status}'`);
	}
	return resolution;
}

describe("a fresh ZIP on a PC with no library anywhere", () => {
	it("initializes beside the executable and stamps the new library", async () => {
		const channel = await freshChannel();
		await writeFreshInstallSeed(channel.programDir);

		const resolution = await resolveFirstUse(channel);
		const initialized = initializedOf(resolution);
		expect(initialized.via).toBe("fresh");
		expect(resolve(initialized.dataDir)).toBe(resolve(channel.channelDefaultDataDir));
		expect(initialized.record.completedInitialization).toBe(true);
		expect(resolve(initialized.record.activeLocation)).toBe(resolve(channel.channelDefaultDataDir));

		const stamp = await readLibraryStamp(channel.channelDefaultDataDir);
		expect(stamp?.libraryToken).toBe(initialized.record.activeIdentity.libraryToken);
	});

	it("the seed file is never deleted — the record, not the seed, is the state", async () => {
		const channel = await freshChannel();
		await writeFreshInstallSeed(channel.programDir);
		await resolveFirstUse(channel);
		expect(await Bun.file(freshInstallSeedPath(channel.channelDefaultDataDir)).exists()).toBe(true);
	});

	it("never depends on the seed's continued presence after initialization", async () => {
		const channel = await freshChannel();
		await writeFreshInstallSeed(channel.programDir);
		await resolveFirstUse(channel);
		await rm(freshInstallSeedPath(channel.channelDefaultDataDir));

		const second = await resolveFirstUse(channel);
		expect(second.status).toBe("open");
		if (second.status !== "open") throw new Error("unreachable — narrowed above");
		expect(resolve(second.dataDir)).toBe(resolve(channel.channelDefaultDataDir));
		expect(second.record.completedInitialization).toBe(true);
	});
});

describe("a saved choice — the record wins over any seed", () => {
	it("a carried library with valid portable state opens immediately, regardless of that PC's own AppData", async () => {
		const channel = await freshChannel();
		const carriedDir = await mkdtemp(join(tmpdir(), "vt-first-use-carried-"));
		await Bun.write(join(carriedDir, LIBRARY_DB_FILENAME), "carried library");
		await plantSavedChoice(channel.settingsFile, carriedDir);
		// The new PC's own per-user library and a re-extracted seed are both
		// present — neither may reopen the question.
		await plantLegacyLibrary(channel.osDefaultDataDir);
		await writeFreshInstallSeed(channel.programDir);

		const resolution = await resolveFirstUse(channel);
		expect(resolution.status).toBe("open");
		if (resolution.status !== "open") throw new Error("unreachable — narrowed above");
		expect(resolve(resolution.dataDir)).toBe(resolve(carriedDir));

		// Opening a saved choice writes nothing anywhere.
		expect(await readLibraryStamp(channel.osDefaultDataDir)).toBeNull();
		expect(await readLibraryStamp(carriedDir)).toBeNull();
		const read = await readLocationSelection(channel.settingsFile);
		if (read.status !== "ok") throw new Error(`expected a readable record, got '${read.status}'`);
		expect(read.record.activeLocation).not.toBe(channel.osDefaultDataDir);
	});
});

describe("a legacy ZIP — its library is per-user, not beside the executable", () => {
	it("no seed: retains its old root and records the choice", async () => {
		const channel = await freshChannel();
		await plantLegacyLibrary(channel.osDefaultDataDir);

		const resolution = await resolveFirstUse(channel);
		const initialized = initializedOf(resolution);
		expect(initialized.via).toBe("retained-legacy");
		expect(resolve(initialized.dataDir)).toBe(resolve(channel.osDefaultDataDir));
		expect(initialized.record.completedInitialization).toBe(true);
		expect(resolve(initialized.record.activeLocation)).toBe(resolve(channel.osDefaultDataDir));

		const stamp = await readLibraryStamp(channel.osDefaultDataDir);
		expect(stamp?.libraryToken).toBe(initialized.record.activeIdentity.libraryToken);
	});

	it("invalid bytes at the seed path are no seed", async () => {
		const channel = await freshChannel();
		await plantLegacyLibrary(channel.osDefaultDataDir);
		await Bun.write(freshInstallSeedPath(channel.channelDefaultDataDir), "garbage, not a seed");

		const resolution = await resolveFirstUse(channel);
		expect(initializedOf(resolution).via).toBe("retained-legacy");
	});

	it("the old updater's swap never plants the seed — data/ is protected, the legacy root is retained", async () => {
		const channel = await freshChannel();
		await Bun.write(join(channel.programDir, "vibe-tavern.exe"), "old binary");
		await plantLegacyLibrary(channel.osDefaultDataDir);

		// The new version's staged payload: a new binary and a data/ tree
		// carrying the fresh seed. The REAL swap runs — the mechanism under
		// test is performSwap's protected-name skip, not a reimplementation.
		const staging = await mkdtemp(join(tmpdir(), "vt-first-use-staging-"));
		await Bun.write(join(staging, "vibe-tavern.exe"), "new binary");
		await writeFreshInstallSeed(staging);
		await performSwap(channel.programDir, staging);

		expect(await Bun.file(join(channel.programDir, "vibe-tavern.exe")).text()).toBe("new binary");
		expect(await Bun.file(freshInstallSeedPath(join(channel.programDir, "data"))).exists()).toBe(false);

		const resolution = await resolveFirstUse(channel);
		const initialized = initializedOf(resolution);
		expect(initialized.via).toBe("retained-legacy");
		expect(resolve(initialized.dataDir)).toBe(resolve(channel.osDefaultDataDir));
	});

	it("manual extraction over an older build: an existing library plus an unconsumed seed goes to the explicit first-use choice", async () => {
		const channel = await freshChannel();
		await plantLegacyLibrary(channel.osDefaultDataDir);
		// Manual extraction copies the archive's children into the program
		// directory — data/ with the seed included.
		await writeFreshInstallSeed(channel.programDir);

		const resolution = await resolveFirstUse(channel);
		expect(resolution.status).toBe("first-use-choice-required");
		if (resolution.status !== "first-use-choice-required") throw new Error("unreachable — narrowed above");
		expect(resolve(resolution.legacyDataDir)).toBe(resolve(channel.osDefaultDataDir));
		expect(resolve(resolution.portableDataDir)).toBe(resolve(channel.channelDefaultDataDir));

		// The choice is the user's: nothing is written by the resolver.
		expect(await readLocationSelection(channel.settingsFile)).toEqual({ status: "missing" });
		expect(await readLibraryStamp(channel.osDefaultDataDir)).toBeNull();
		expect(await readLibraryStamp(channel.channelDefaultDataDir)).toBeNull();
	});
});

describe("an in-flight record — the transaction's re-run owns it", () => {
	it("resumes the named library, never re-decides, and re-stamps it", async () => {
		const channel = await freshChannel();
		const resumedDir = await mkdtemp(join(tmpdir(), "vt-first-use-resumed-"));
		// A re-decide would answer first-use-choice-required (legacy library
		// + seed below); the in-flight record must win over the re-decide.
		await plantLegacyLibrary(channel.osDefaultDataDir);
		await writeFreshInstallSeed(channel.programDir);
		// The crash window between the in-flight write and the completion
		// write, with a stale stamp from the interrupted run.
		await writeLibraryStamp(resumedDir, mintLibraryIdentity().libraryToken);
		await writeLocationSelection(
			channel.settingsFile,
			newSelectionRecord({
				activeLocation: resumedDir,
				activeIdentity: mintLibraryIdentity(),
				completedInitialization: false,
			}),
		);

		const resolution = await resolveFirstUse(channel);
		const initialized = initializedOf(resolution);
		expect(initialized.via).toBe("resumed");
		expect(resolve(initialized.dataDir)).toBe(resolve(resumedDir));
		expect(initialized.record.completedInitialization).toBe(true);

		const stamp = await readLibraryStamp(resumedDir);
		expect(stamp?.libraryToken).toBe(initialized.record.activeIdentity.libraryToken);
	});
});

describe("corrupt settings — never a silent replacement", () => {
	it("a rejected record is reported and nothing is initialized", async () => {
		const channel = await freshChannel();
		const garbage = "{not a record";
		await Bun.write(channel.settingsFile, garbage);
		await plantLegacyLibrary(channel.osDefaultDataDir);
		await writeFreshInstallSeed(channel.programDir);

		const resolution = await resolveFirstUse(channel);
		expect(resolution.status).toBe("settings-rejected");
		if (resolution.status !== "settings-rejected") throw new Error("unreachable — narrowed above");
		expect(resolution.reason).toBe("malformed");

		// The file is untouched and no automatic branch wrote anything.
		expect(await Bun.file(channel.settingsFile).text()).toBe(garbage);
		expect(await readLibraryStamp(channel.osDefaultDataDir)).toBeNull();
		expect(await readLibraryStamp(channel.channelDefaultDataDir)).toBeNull();
	});
});

describe("the installed channels' degenerate row", () => {
	it("a planted seed where the channel default IS the per-user default is no choice", async () => {
		const shared = await mkdtemp(join(tmpdir(), "vt-first-use-installed-"));
		await Bun.write(freshInstallSeedPath(shared), freshInstallSeedBytes());
		await plantLegacyLibrary(shared);

		const resolution = await resolveFirstUse({
			settingsFile: join(shared, ZIP_SETTINGS_FILENAME),
			channelDefaultDataDir: shared,
			osDefaultDataDir: shared,
		});
		const initialized = initializedOf(resolution);
		expect(initialized.via).toBe("retained-legacy");
		expect(resolve(initialized.dataDir)).toBe(resolve(shared));
	});
});

describe("wiring bugs are loud, never CWD-anchored", () => {
	it("refuses relative inputs", async () => {
		const channel = await freshChannel();
		const error = await refusalOf(() =>
			resolveFirstUse({
				settingsFile: channel.settingsFile,
				channelDefaultDataDir: "data",
				osDefaultDataDir: channel.osDefaultDataDir,
			}),
		);
		expect(error).toBeInstanceOf(DomainError);
		if (!(error instanceof DomainError)) throw new Error("the refusal is not a DomainError");
		expect(error.kind).toBe("Validation");
		expect(error.details?.["reason"]).toBe("path_not_absolute");
	});
});
