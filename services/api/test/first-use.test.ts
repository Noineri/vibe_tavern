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
 * replaced, and the installed channels' degenerate row — plus the
 * library's OWN stable identity (the supervisor's rework of 2026-12-25):
 * a valid stamp is read and reused, never re-minted (two installs
 * confirming one library in turn keep one token; a resume keeps the token
 * the crashed run wrote; an existing stamp survives byte for byte), a mint
 * lands only where the library has no valid stamp, and a newer format
 * version's stamp is reused when its shape is valid and never overwritten.
 *
 * mkdtemp `vt-first-use-` roots; no manual rm of the roots (the test:file
 * wrapper's private TEMP root is swept on exit). No env mutations, no
 * doubles — the resolver takes paths as arguments, so nothing here can
 * touch the owner's real locations even by accident.
 */
import { describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	freshInstallSeedBytes,
	freshInstallSeedPath,
	writeFreshInstallSeed,
} from "../src/server/data-directory/fresh-install-seed.js";
import {
	LIBRARY_STAMP_FORMAT_VERSION,
	libraryStampPath,
	readLibraryStamp,
	writeLibraryStamp,
} from "../src/server/data-directory/library-stamp.js";
import {
	mintLibraryIdentity,
	newSelectionRecord,
	readLocationSelection,
	writeLocationSelection,
} from "../src/server/data-directory/selection-store.js";
import { ZIP_SETTINGS_FILENAME } from "../src/server/data-directory/location-policy.js";
import { getCurrentVersion, performSwap } from "../src/server/updater.js";
import { resolveFirstUse, type FirstUseResolution } from "../src/server/data-directory/first-use.js";
import { DataLocationRefusedError } from "../src/server/data-directory/location-refusal.js";
import { classifyStartupCause } from "../src/server/startup-failure.js";
import { DomainError } from "../src/shared/errors.js";

const IS_WINDOWS = process.platform === "win32";

/** The DB file that marks a directory as an existing VT library — the
 *  legacy-library probe reads exactly this name (first-use.ts). */
const LIBRARY_DB_FILENAME = "vibe-tavern.db";

/** A token a NEWER Vibe Tavern stamped into a library — the reuse-and-
 *  never-overwrite carve-out's probe value. */
const NEWER_BUILD_TOKEN = "21212121-4242-6363-8484-a5a5a5a5a5a5";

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
		// The mint is a write (DS-3b): the fresh stamp names the running
		// version through the ONE accessor.
		expect(stamp?.appVersion).toBe(getCurrentVersion());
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
	it("resumes the named library, never re-decides, and keeps the token the crashed run wrote", async () => {
		const channel = await freshChannel();
		const resumedDir = await mkdtemp(join(tmpdir(), "vt-first-use-resumed-"));
		// A re-decide would answer first-use-choice-required (legacy library
		// + seed below); the in-flight record must win over the re-decide.
		await plantLegacyLibrary(channel.osDefaultDataDir);
		await writeFreshInstallSeed(channel.programDir);
		// The crash window between the in-flight write and the completion
		// write: the interrupted run's stamp is in the library, its record
		// still in-flight. The token the crashed run WROTE is the stamp's —
		// the library's own ID, which the resume keeps, never a fresh mint.
		const crashedToken = mintLibraryIdentity().libraryToken;
		await writeLibraryStamp(resumedDir, crashedToken);
		const interruptedRecordIdentity = mintLibraryIdentity();
		await writeLocationSelection(
			channel.settingsFile,
			newSelectionRecord({
				activeLocation: resumedDir,
				activeIdentity: interruptedRecordIdentity,
				completedInitialization: false,
			}),
		);

		const resolution = await resolveFirstUse(channel);
		const initialized = initializedOf(resolution);
		expect(initialized.via).toBe("resumed");
		expect(resolve(initialized.dataDir)).toBe(resolve(resumedDir));
		expect(initialized.record.completedInitialization).toBe(true);

		// The library's own token, kept: the stamp was never rewritten and
		// the completed record carries the token the crashed run stamped.
		const stamp = await readLibraryStamp(resumedDir);
		expect(stamp?.libraryToken).toBe(crashedToken);
		expect(initialized.record.activeIdentity.libraryToken).toBe(crashedToken);
	});
});

describe("the resume whose library is gone — DS-8's missing-location gate", () => {
	it("an in-flight record whose named location holds neither a stamp nor the database marker refuses with the typed location_missing state — nothing is created", async () => {
		const channel = await freshChannel();
		// A drive letter that left, or a folder deleted between crashes: the
		// in-flight record still names the location, and nothing of the
		// library stands there. Before the gate, the resume's stamp write
		// would have re-created the directory and the boot would have opened
		// an empty library as if it were the confirmed one.
		const goneDir = join(channel.programDir, "gone-with-the-drive");
		await writeLocationSelection(
			channel.settingsFile,
			newSelectionRecord({
				activeLocation: goneDir,
				activeIdentity: mintLibraryIdentity(),
				completedInitialization: false,
			}),
		);

		const error = await refusalOf(() => resolveFirstUse(channel));

		expect(error).toBeInstanceOf(DataLocationRefusedError);
		const refusal = error as DataLocationRefusedError;
		expect(refusal.code).toBe("location_missing");
		expect(refusal.facts.dataDir).toBe(goneDir);
		expect(classifyStartupCause({ reason: refusal.message, errorName: refusal.name })).toBe("location_missing");
		// Nothing was created at the missing location — never an empty
		// library opened as if it were the confirmed one.
		expect(await Bun.file(goneDir).stat().catch(() => null)).toBeNull();
		expect(await readLibraryStamp(goneDir)).toBeNull();
	});

	it("a resume beside a standing database with no stamp (a legacy library the crashed run never stamped) still mints and stamps INTO it — the gate does not fire", async () => {
		const channel = await freshChannel();
		const resumedDir = await mkdtemp(join(tmpdir(), "vt-first-use-unstamped-"));
		await plantLegacyLibrary(resumedDir);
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
		expect(initialized.record.completedInitialization).toBe(true);
		const stamp = await readLibraryStamp(resumedDir);
		expect(stamp).not.toBeNull();
	});
});

describe("the transaction's refused writes — DS-8's typed location refusals", () => {
	it.skipIf(IS_WINDOWS)(
		"POSIX: the settings location cannot be written — the typed settings_unwritable refusal, classified access_denied, and the library is not touched",
		async () => {
			const channel = await freshChannel();
			// The ZIP's program folder, read-only: the record's atomic temp
			// write is refused before anything else runs.
			await chmod(channel.programDir, 0o555);
			try {
				const error = await refusalOf(() => resolveFirstUse(channel));

				expect(error).toBeInstanceOf(DataLocationRefusedError);
				const refusal = error as DataLocationRefusedError;
				expect(refusal.code).toBe("settings_unwritable");
				expect(refusal.facts.settingsFile).toBe(channel.settingsFile);
				// The message quotes the OS refusal — the existing
				// access-denied family classifies it.
				expect(classifyStartupCause({ reason: refusal.message, errorName: refusal.name })).toBe("access_denied");
				// No record landed and no library was created.
				expect(await readLocationSelection(channel.settingsFile)).toEqual({ status: "missing" });
				expect(await readLibraryStamp(channel.channelDefaultDataDir)).toBeNull();
			} finally {
				// Restore before the sweep — an unwritable root would break
				// the wrapper's cleanup.
				await chmod(channel.programDir, 0o755);
			}
		},
	);

	it.skipIf(IS_WINDOWS)(
		"POSIX: the library's own location cannot be written (a write-locked drive) — the typed library_unwritable refusal, classified location_unwritable",
		async () => {
			const channel = await freshChannel();
			// The retained legacy library's location, write-locked: the
			// record write at the (writable) settings location succeeds, and
			// the mint's stamp write into the standing library is refused.
			await plantLegacyLibrary(channel.osDefaultDataDir);
			await chmod(channel.osDefaultDataDir, 0o555);
			try {
				const error = await refusalOf(() => resolveFirstUse(channel));

				expect(error).toBeInstanceOf(DataLocationRefusedError);
				const refusal = error as DataLocationRefusedError;
				expect(refusal.code).toBe("library_unwritable");
				expect(refusal.facts.dataDir).toBe(channel.osDefaultDataDir);
				expect(classifyStartupCause({ reason: refusal.message, errorName: refusal.name })).toBe("location_unwritable");
				// The in-flight record landed (the transaction's own crash
				// story); no stamp was forced into the locked location.
				const read = await readLocationSelection(channel.settingsFile);
				expect(read.status).toBe("ok");
				if (read.status === "ok") expect(read.record.completedInitialization).toBe(false);
				expect(await readLibraryStamp(channel.osDefaultDataDir)).toBeNull();
			} finally {
				await chmod(channel.osDefaultDataDir, 0o755);
			}
		},
	);

	// The classification helpers are pure — pinned cross-platform with
	// synthetic errors, so the typed-refusal CONTRACT is exercised on every
	// OS even where the real refusal rows above are POSIX-only (the
	// suite's own skipIf precedent for permission surfaces).
	it("an access-class errno re-types through the helpers; anything else passes through untouched", async () => {
		const { libraryWriteRefusal, settingsWriteRefusal } = await import("../src/server/data-directory/location-refusal.js");
		const facts = { settingsFile: "settings/selection.json", dataDir: "data-root" };
		const access = Object.assign(new Error("permission denied, open 'x'"), { code: "EACCES" });

		const typedSettings = settingsWriteRefusal(access, facts) as DataLocationRefusedError;
		expect(typedSettings).toBeInstanceOf(DataLocationRefusedError);
		expect(typedSettings.code).toBe("settings_unwritable");
		expect(classifyStartupCause({ reason: typedSettings.message, errorName: typedSettings.name })).toBe("access_denied");

		const typedLibrary = libraryWriteRefusal(Object.assign(new Error("read-only file system"), { code: "EROFS" }), facts) as DataLocationRefusedError;
		expect(typedLibrary.code).toBe("library_unwritable");
		expect(classifyStartupCause({ reason: typedLibrary.message, errorName: typedLibrary.name })).toBe("location_unwritable");

		// The store's own typed conflicts are not environment failures —
		// they pass through untouched, and so does any error without an
		// access-class errno.
		const domain = new DomainError({ kind: "Conflict", message: "the record exists but was rejected" });
		expect(settingsWriteRefusal(domain, facts)).toBe(domain);
		const notAccess = libraryWriteRefusal(new Error("ENOENT: no such file"), facts);
		expect(notAccess).toBeInstanceOf(Error);
		expect((notAccess as DataLocationRefusedError).code).toBeUndefined();
	});
});

describe("the library's identity is its own — never re-minted by a later confirmation", () => {
	it("two settings files confirming the same library in turn end with ONE token — in the stamp and in both records", async () => {
		// Today the installer, npm and a legacy ZIP all resolve the same
		// per-user default: ONE library, confirmed in turn by two settings
		// files — npm's per-user record (VibeTavernLocation/<kind>.json,
		// sibling of the OS default's parent) and the ZIP's beside its
		// executable. The second confirmation must reuse the first one's
		// token, or DS-8's identity check would refuse the first install
		// its own library.
		const profile = await mkdtemp(join(tmpdir(), "vt-first-use-profile-"));
		const sharedLibrary = join(profile, "VibeTavern");
		await mkdir(sharedLibrary, { recursive: true });
		await plantLegacyLibrary(sharedLibrary);
		const npmSettingsFile = join(profile, "VibeTavernLocation", "npm.json");
		const zipProgramDir = await mkdtemp(join(tmpdir(), "vt-first-use-zip-"));

		// Install 1 — npm: the installed channels' channel default IS the
		// per-user default, so it confirms the shared library first.
		const first = initializedOf(
			await resolveFirstUse({
				settingsFile: npmSettingsFile,
				channelDefaultDataDir: sharedLibrary,
				osDefaultDataDir: sharedLibrary,
			}),
		);
		// Install 2 — the ZIP: the same shared per-user library, its own
		// settings file beside its own executable.
		const second = initializedOf(
			await resolveFirstUse({
				settingsFile: join(zipProgramDir, ZIP_SETTINGS_FILENAME),
				channelDefaultDataDir: join(zipProgramDir, "data"),
				osDefaultDataDir: sharedLibrary,
			}),
		);

		// One token in the stamp and in both records — each confirmation
		// records the library's own token; confirmedAt stays each
		// confirmation's own instant (provenance, never a comparison fact).
		const stamp = await readLibraryStamp(sharedLibrary);
		expect(stamp?.libraryToken).toBe(first.record.activeIdentity.libraryToken);
		expect(stamp?.libraryToken).toBe(second.record.activeIdentity.libraryToken);
		expect(first.record.activeIdentity.libraryToken).toBe(second.record.activeIdentity.libraryToken);
	});

	it("an existing valid stamp survives a first-use transaction byte for byte", async () => {
		const channel = await freshChannel();
		await plantLegacyLibrary(channel.osDefaultDataDir);
		// A library another install already confirmed — its stamp is the
		// library's identity, not this install's state.
		const confirmedToken = mintLibraryIdentity().libraryToken;
		await writeLibraryStamp(channel.osDefaultDataDir, confirmedToken);
		const stampBytes = await Bun.file(libraryStampPath(channel.osDefaultDataDir)).text();

		const initialized = initializedOf(await resolveFirstUse(channel));
		expect(initialized.via).toBe("retained-legacy");

		// The confirmation never rewrote the library's stamp, and the
		// record carries the library's OWN token, not a fresh mint.
		expect(await Bun.file(libraryStampPath(channel.osDefaultDataDir)).text()).toBe(stampBytes);
		expect(initialized.record.activeIdentity.libraryToken).toBe(confirmedToken);
	});

	it("bytes that are not a stamp (malformed JSON) are no identity — the library is minted one", async () => {
		const channel = await freshChannel();
		await plantLegacyLibrary(channel.osDefaultDataDir);
		await Bun.write(libraryStampPath(channel.osDefaultDataDir), "{not a stamp");

		const initialized = initializedOf(await resolveFirstUse(channel));
		expect(initialized.via).toBe("retained-legacy");
		const stamp = await readLibraryStamp(channel.osDefaultDataDir);
		expect(stamp?.libraryToken).toBe(initialized.record.activeIdentity.libraryToken);
	});

	it("a stamp this build does not read (a garbage token in its own version) is replaced by the mint", async () => {
		const channel = await freshChannel();
		await plantLegacyLibrary(channel.osDefaultDataDir);
		await Bun.write(
			libraryStampPath(channel.osDefaultDataDir),
			`${JSON.stringify({ formatVersion: LIBRARY_STAMP_FORMAT_VERSION, libraryToken: "zzz-not-a-uuid" })}\n`,
		);

		const initialized = initializedOf(await resolveFirstUse(channel));
		expect(initialized.via).toBe("retained-legacy");
		const stamp = await readLibraryStamp(channel.osDefaultDataDir);
		expect(stamp?.libraryToken).toBe(initialized.record.activeIdentity.libraryToken);
	});

	it("a NEWER format version's stamp with a valid token is reused and never overwritten", async () => {
		const channel = await freshChannel();
		await plantLegacyLibrary(channel.osDefaultDataDir);
		const newerBytes = `${JSON.stringify({
			formatVersion: LIBRARY_STAMP_FORMAT_VERSION + 1,
			libraryToken: NEWER_BUILD_TOKEN,
		})}\n`;
		await Bun.write(libraryStampPath(channel.osDefaultDataDir), newerBytes);

		const initialized = initializedOf(await resolveFirstUse(channel));
		expect(initialized.via).toBe("retained-legacy");
		// The token is read and reused — the record carries the newer
		// build's token; confirmedAt is this confirmation's own instant.
		expect(initialized.record.activeIdentity.libraryToken).toBe(NEWER_BUILD_TOKEN);
		// The file is never overwritten — byte for byte — and the strict
		// comparison reader (DS-8's) still refuses the newer version as
		// such; only the confirmation path reads its token.
		expect(await Bun.file(libraryStampPath(channel.osDefaultDataDir)).text()).toBe(newerBytes);
		expect(await readLibraryStamp(channel.osDefaultDataDir)).toBeNull();
	});

	it("a NEWER format version whose token shape is invalid is never overwritten — the transaction refuses loudly", async () => {
		const channel = await freshChannel();
		await plantLegacyLibrary(channel.osDefaultDataDir);
		const newerBytes = `${JSON.stringify({
			formatVersion: LIBRARY_STAMP_FORMAT_VERSION + 1,
			libraryToken: "zzz",
		})}\n`;
		await Bun.write(libraryStampPath(channel.osDefaultDataDir), newerBytes);

		const error = await refusalOf(() => resolveFirstUse(channel));
		expect(error).toBeInstanceOf(DomainError);
		if (!(error instanceof DomainError)) throw new Error("the refusal is not a DomainError");
		expect(error.kind).toBe("Conflict");
		expect(error.details?.["reason"]).toBe("newer_stamp_unreadable");
		// Nothing was written: the newer build's stamp untouched, no record
		// on disk — a boot never lands half-initialized on a library whose
		// identity it can neither read nor replace.
		expect(await Bun.file(libraryStampPath(channel.osDefaultDataDir)).text()).toBe(newerBytes);
		expect(await readLocationSelection(channel.settingsFile)).toEqual({ status: "missing" });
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
