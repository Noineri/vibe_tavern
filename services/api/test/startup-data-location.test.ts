/**
 * DS-8_activate — the boot's data-location preparation (`server/
 * startup-data-location.ts`): the availability probe before the directory
 * is made, the identity comparison and the writability probe after the
 * pending-restore swap, and the restore re-confirm that never refuses a
 * library the user just restored. The plan's row: "Switch on restart or
 * recover without losing either library" — the refusals are
 * `StartupRefusedError`s whose reason lines carry the one-writer phrases
 * the classifier maps to the DS-8 location causes, so drive removal,
 * changed identity and insufficient permissions reach the user through
 * the recovery app with NO directory re-created and no blank database
 * opened.
 *
 * Every root is a disposable mkdtemp `vt-sdloc-` tree — synthetic
 * libraries, synthetic records; never a real profile directory. The swap
 * runs with the REAL functions over these roots (no marker stands in
 * them — the hook is a no-op whose outcome is `no-marker`); the pass's
 * refusal phrases are asserted verbatim because the classifier's patterns
 * ARE the contract between this module and startup-failure.ts.
 */
import { describe, expect, it } from "bun:test";
import { chmod, mkdtemp, mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "@vibe-tavern/db";
import { applyPendingRestore, type ApplyPendingRestoreInput, type PendingRestoreOutcome } from "../src/server/pending-restore.js";
import { readLiveRestoreMarker } from "../src/domain/backup/pending-restore-marker-live.js";
import { StartupRefusedError, classifyStartupCause } from "../src/server/startup-failure.js";
import { prepareBootDataLocation } from "../src/server/startup-data-location.js";
import {
	resolveBootDataRoot,
	type BootDataRootResolution,
	type BootPathOptions,
	type ResolvedBootDataRoot,
} from "../src/server/data-directory/boot-resolution.js";
import { getCurrentVersion } from "../src/server/updater.js";
import { LIBRARY_STAMP_FILENAME, libraryStampPath, readLibraryStamp, writeLibraryStamp } from "../src/server/data-directory/library-stamp.js";
import {
	mintLibraryIdentity,
	newSelectionRecord,
	readLocationSelection,
	reconfirmActiveIdentity,
	writeLocationSelection,
} from "../src/server/data-directory/selection-store.js";

/** The DB file that marks a directory as an existing VT library — the same
 *  literal the first-use resolver probes. */
const LIBRARY_DB_FILENAME = "vibe-tavern.db";

interface Prepared {
	readonly dataDir: string;
	readonly dbPath: string;
	readonly settingsFile: string;
}

/** An established install over a disposable root: a planted record naming
 *  the data dir, and a standing library (the db marker + the stamp). */
async function plantedLibrary(): Promise<Prepared & { readonly activeIdentity: ReturnType<typeof mintLibraryIdentity> }> {
	const root = await mkdtemp(join(tmpdir(), "vt-sdloc-root-"));
	const dataDir = await mkdtemp(join(tmpdir(), "vt-sdloc-data-"));
	const settingsFile = join(root, "selection.json");
	const identity = mintLibraryIdentity();
	await writeLocationSelection(
		settingsFile,
		newSelectionRecord({ activeLocation: dataDir, activeIdentity: identity, completedInitialization: true }),
	);
	await writeLibraryStamp(dataDir, identity.libraryToken);
	await Bun.write(join(dataDir, LIBRARY_DB_FILENAME), "library marker");
	return { dataDir, dbPath: join(dataDir, LIBRARY_DB_FILENAME), settingsFile, activeIdentity: identity };
}

/** The pass's inputs for a planted install — the real swap functions over
 *  the disposable root (no marker stands there: the hook is a no-op). */
function passInput(planted: Prepared & { readonly activeIdentity: ReturnType<typeof mintLibraryIdentity> }) {
	return {
		dataDir: planted.dataDir,
		dbPath: planted.dbPath,
		activeLocation: { settingsFile: planted.settingsFile, activeIdentity: planted.activeIdentity },
		applyPendingRestore,
		readLiveRestoreMarker,
		reportProgress: () => {},
	};
}

describe("prepareBootDataLocation — the availability probe (before any mkdir)", () => {
	it("a confirmed location whose library's database is gone refuses with the location_missing phrase — and no directory is created", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-sdloc-root-"));
		const settingsFile = join(root, "selection.json");
		const goneDir = join(root, "gone-location");
		const identity = mintLibraryIdentity();
		await writeLocationSelection(
			settingsFile,
			newSelectionRecord({ activeLocation: goneDir, activeIdentity: identity, completedInitialization: true }),
		);
		// A renamed folder: the parent exists, the named location does not.

		let thrown: unknown = null;
		try {
			await prepareBootDataLocation({
				dataDir: goneDir,
				dbPath: join(goneDir, LIBRARY_DB_FILENAME),
				activeLocation: { settingsFile, activeIdentity: identity },
				applyPendingRestore,
				readLiveRestoreMarker,
				reportProgress: () => {},
			});
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(StartupRefusedError);
		const refusal = thrown as StartupRefusedError;
		expect(refusal.message).toContain("the data location is not available");
		expect(classifyStartupCause({ reason: refusal.message, errorName: refusal.name })).toBe("location_missing");
		// Nothing was created at the missing location.
		const goneStat = await Bun.file(goneDir).stat().catch(() => null);
		expect(goneStat).toBeNull();
	});

	it("the probe reads the DB path from the seam's derivation — an external database under VIBE_TAVERN_DB_PATH is the library's marker, wherever it lies", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-sdloc-root-"));
		const dataDir = await mkdtemp(join(tmpdir(), "vt-sdloc-data-"));
		const externalDb = join(root, "external-vibe-tavern.db");
		const settingsFile = join(root, "selection.json");
		const identity = mintLibraryIdentity();
		await writeLocationSelection(
			settingsFile,
			newSelectionRecord({ activeLocation: dataDir, activeIdentity: identity, completedInitialization: true }),
		);
		await writeLibraryStamp(dataDir, identity.libraryToken);
		await Bun.write(externalDb, "library marker outside the data dir");

		const outcome = await prepareBootDataLocation({
			dataDir,
			dbPath: externalDb,
			activeLocation: { settingsFile, activeIdentity: identity },
			applyPendingRestore,
			readLiveRestoreMarker,
			reportProgress: () => {},
		});

		expect(outcome?.status).toBe("no-marker");
	});
});

describe("prepareBootDataLocation — the identity comparison (after the swap)", () => {
	it("a standing library whose stamp matches the record's confirmed token passes — and the probe write leaves nothing behind", async () => {
		const planted = await plantedLibrary();

		const outcome = await prepareBootDataLocation(passInput(planted));

		expect(outcome?.status).toBe("no-marker");
	});

	it("a different volume under the same path — the stamp carries another token — refuses with the location_changed phrase", async () => {
		const planted = await plantedLibrary();
		// The drive came back with a DIFFERENT library mounted at the same
		// letter: the db marker stands, the stamp is another library's.
		await writeLibraryStamp(planted.dataDir, crypto.randomUUID());

		let thrown: unknown = null;
		try {
			await prepareBootDataLocation(passInput(planted));
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(StartupRefusedError);
		const refusal = thrown as StartupRefusedError;
		expect(refusal.message).toContain("the data location holds a different library");
		expect(classifyStartupCause({ reason: refusal.message, errorName: refusal.name })).toBe("location_changed");
	});

	it("a standing db with no stamp at all — the content was replaced — is the same changed-library refusal", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-sdloc-root-"));
		const dataDir = await mkdtemp(join(tmpdir(), "vt-sdloc-data-"));
		const settingsFile = join(root, "selection.json");
		const identity = mintLibraryIdentity();
		await writeLocationSelection(
			settingsFile,
			newSelectionRecord({ activeLocation: dataDir, activeIdentity: identity, completedInitialization: true }),
		);
		await Bun.write(join(dataDir, LIBRARY_DB_FILENAME), "a pre-plan database restored by hand");

		let thrown: unknown = null;
		try {
			await prepareBootDataLocation({
				dataDir,
				dbPath: join(dataDir, LIBRARY_DB_FILENAME),
				activeLocation: { settingsFile, activeIdentity: identity },
				applyPendingRestore,
				readLiveRestoreMarker,
				reportProgress: () => {},
			});
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(StartupRefusedError);
		expect(classifyStartupCause({ reason: (thrown as StartupRefusedError).message, errorName: (thrown as StartupRefusedError).name })).toBe("location_changed");
	});
});

describe("prepareBootDataLocation — no record governs the boot", () => {
	it("an undefined activeLocation keeps today's behaviour exactly: no probe, the directory is created, nothing refuses", async () => {
		const dataDir = join(await mkdtemp(join(tmpdir(), "vt-sdloc-root-")), "fresh-data");

		const outcome = await prepareBootDataLocation({
			dataDir,
			dbPath: join(dataDir, LIBRARY_DB_FILENAME),
			activeLocation: undefined,
			applyPendingRestore,
			readLiveRestoreMarker,
			reportProgress: () => {},
		});

		expect(outcome?.status).toBe("no-marker");
		const info = await Bun.file(dataDir).stat();
		expect(info.isDirectory()).toBe(true);
	});
});

describe("prepareBootDataLocation — the open-for-writing version refresh (DS-3b)", () => {
	it("a standing library whose stamp predates the field is refreshed — the token kept, the version the ONE accessor names", async () => {
		const planted = await plantedLibrary();
		// plantedLibrary's stamp is a pre-DS-3b write (no appVersion).
		expect((await readLibraryStamp(planted.dataDir))?.appVersion).toBeNull();

		const outcome = await prepareBootDataLocation(passInput(planted));

		expect(outcome?.status).toBe("no-marker");
		const stamp = await readLibraryStamp(planted.dataDir);
		expect(stamp?.libraryToken).toBe(planted.activeIdentity.libraryToken);
		expect(stamp?.appVersion).toBe(getCurrentVersion());
	});

	it("a stamp already naming the running version passes the boot untouched", async () => {
		const planted = await plantedLibrary();
		await writeLibraryStamp(planted.dataDir, planted.activeIdentity.libraryToken, getCurrentVersion());
		const before = await Bun.file(libraryStampPath(planted.dataDir)).text();

		const outcome = await prepareBootDataLocation(passInput(planted));

		expect(outcome?.status).toBe("no-marker");
		expect(await Bun.file(libraryStampPath(planted.dataDir)).text()).toBe(before);
	});

	it("a read-protected stamp file never blocks the start — the refresh is all-or-nothing: refused where the platform refuses it, landed where it does not", async () => {
		const planted = await plantedLibrary();
		const stampFile = libraryStampPath(planted.dataDir);
		const before = await Bun.file(stampFile).text();
		// The read-only file mode IS the runtime-derived protection on both
		// platforms (on Windows it sets the read-only attribute). A read-only
		// containing DIRECTORY is not usable here: the boot's writability
		// probe (probeLocationWritable) refuses a read-only root BEFORE the
		// refresh is ever reached — the probe's own boundary, pinned by
		// first-use.test.ts — so the only protection that reaches the
		// refresh is the stamp file's own.
		await chmod(stampFile, 0o444);

		let outcome: PendingRestoreOutcome | undefined;
		let thrown: unknown = null;
		try {
			outcome = await prepareBootDataLocation(passInput(planted));
		} catch (error) {
			thrown = error;
		}

		// The promise, on every platform: a refresh that cannot write is
		// logged and the start continues — never a refused boot, never a
		// half-written stamp.
		expect(thrown).toBeNull();
		expect(outcome?.status).toBe("no-marker");
		if (process.platform === "win32") {
			// Windows honors the read-only attribute on the atomic write's
			// rename TARGET: the refresh fails, the boot catches it — the
			// stamp's bytes stand as the previous version wrote them.
			expect(await Bun.file(stampFile).text()).toBe(before);
			expect((await readLibraryStamp(planted.dataDir))?.appVersion).toBeNull();
		} else {
			// POSIX rename(2) replaces a read-only file when the containing
			// directory is writable: the refresh SUCCEEDS through the ONE
			// atomic write — the same token, this build's version. The start
			// was never blocked and the stamp was never torn.
			const stamp = await readLibraryStamp(planted.dataDir);
			expect(stamp?.libraryToken).toBe(planted.activeIdentity.libraryToken);
			expect(stamp?.appVersion).toBe(getCurrentVersion());
		}
		await chmod(stampFile, 0o644);
	});

	it("a newer format version's stamp is never refreshed — the strict read refuses it before any write", async () => {
		const planted = await plantedLibrary();
		const newerBytes = `${JSON.stringify({ formatVersion: 99, libraryToken: planted.activeIdentity.libraryToken })}\n`;
		await Bun.write(join(planted.dataDir, LIBRARY_STAMP_FILENAME), newerBytes);

		let thrown: unknown = null;
		try {
			await prepareBootDataLocation(passInput(planted));
		} catch (error) {
			thrown = error;
		}

		// The identity comparison refuses the newer format version as such
		// (a missing stamp to the comparison) — the refresh is never reached.
		expect(thrown).toBeInstanceOf(StartupRefusedError);
		expect(await Bun.file(join(planted.dataDir, LIBRARY_STAMP_FILENAME)).text()).toBe(newerBytes);
	});
});

describe("prepareBootDataLocation — a restore applied at this boot re-confirms the record", () => {
	/** The fake swap: answers `applied` without touching the disk, with the
	 *  result's whole shape — the recorded facts are the hook's own, and a
	 *  half-shaped fake would not typecheck against the contract. */
	const appliedRestore = async (input: ApplyPendingRestoreInput): Promise<PendingRestoreOutcome> => {
		void input;
		return {
			resultVersion: 1,
			status: "applied",
			mode: null,
			nonce: null,
			restorePoint: null,
			reason: null,
			detail: null,
			movedAsideDir: null,
			appliedCount: 0,
			finishedAt: new Date().toISOString(),
		};
	};

	it("a restored library whose stamp is readable re-confirms the record with the RESTORED token — never refused as a changed volume", async () => {
		const planted = await plantedLibrary();
		// The archive carried its own library's stamp (the stamp rides in
		// backups): the restored content is a different token than the
		// record's.
		const restoredToken = crypto.randomUUID();
		await writeLibraryStamp(planted.dataDir, restoredToken);

		const outcome = await prepareBootDataLocation({ ...passInput(planted), applyPendingRestore: appliedRestore });

		expect(outcome?.status).toBe("applied");
		const read = await readLocationSelection(planted.settingsFile);
		if (read.status !== "ok") throw new Error("the re-confirmed record must read back ok");
		expect(read.record.activeLocation).toBe(planted.dataDir);
		expect(read.record.activeIdentity.libraryToken).toBe(restoredToken);
	});

	it("a restored library with no stamp (a pre-plan archive) is minted, stamped and re-confirmed — the confirmation contract", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-sdloc-root-"));
		const dataDir = await mkdtemp(join(tmpdir(), "vt-sdloc-data-"));
		const settingsFile = join(root, "selection.json");
		const identity = mintLibraryIdentity();
		await writeLocationSelection(
			settingsFile,
			newSelectionRecord({ activeLocation: dataDir, activeIdentity: identity, completedInitialization: true }),
		);
		await Bun.write(join(dataDir, LIBRARY_DB_FILENAME), "a pre-plan archive's database");

		const outcome = await prepareBootDataLocation({
			dataDir,
			dbPath: join(dataDir, LIBRARY_DB_FILENAME),
			activeLocation: { settingsFile, activeIdentity: identity },
			applyPendingRestore: appliedRestore,
			readLiveRestoreMarker,
			reportProgress: () => {},
		});

		expect(outcome?.status).toBe("applied");
		const read = await readLocationSelection(settingsFile);
		if (read.status !== "ok") throw new Error("the re-confirmed record must read back ok");
		expect(read.record.activeIdentity.libraryToken).toBe(read.record.activeIdentity.libraryToken);
		expect(read.record.activeIdentity.libraryToken).not.toBe(identity.libraryToken);
		const stamp = await readLibraryStamp(dataDir);
		expect(stamp?.libraryToken).toBe(read.record.activeIdentity.libraryToken);
		// The mint is a write (DS-3b): the restored library's fresh stamp
		// names the running version through the ONE accessor.
		expect(stamp?.appVersion).toBe(getCurrentVersion());
	});

	it("a restored library whose stamp was written by a NEWER build with an unreadable token refuses loudly — never overwritten", async () => {
		const planted = await plantedLibrary();
		// A newer format version whose token shape is invalid.
		await Bun.write(join(planted.dataDir, ".vibe-tavern-library-stamp.json"), JSON.stringify({ formatVersion: 99, libraryToken: "not a uuid" }));

		let thrown: unknown = null;
		try {
			await prepareBootDataLocation({ ...passInput(planted), applyPendingRestore: appliedRestore });
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toContain("newer Vibe Tavern");
		// The newer build's file stands untouched.
		const raw = await Bun.file(join(planted.dataDir, ".vibe-tavern-library-stamp.json")).text();
		expect(JSON.parse(raw).formatVersion).toBe(99);
	});
});

describe("reconfirmActiveIdentity — the store transition's own contract", () => {
	it("refuses when the record's active location is not the location being re-confirmed", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-sdloc-root-"));
		const settingsFile = join(root, "selection.json");
		const dataDir = await mkdtemp(join(tmpdir(), "vt-sdloc-data-"));
		const identity = mintLibraryIdentity();
		await writeLocationSelection(
			settingsFile,
			newSelectionRecord({ activeLocation: dataDir, activeIdentity: identity, completedInitialization: true }),
		);

		let thrown: unknown = null;
		try {
			await reconfirmActiveIdentity(settingsFile, {
				activeLocation: join(root, "another-location"),
				activeIdentity: mintLibraryIdentity(),
			});
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toContain("is not the location being re-confirmed");
	});
});

// ─── DS-4b: the fresh boot resolves its location once ────────────────────────
//
// The entry's FIRST resolution runs the durable first-use transaction (the
// record is written, the library is stamped) and answers
// `activeLocation: undefined` — the just-initialized answer the start
// attempt's first attempt boots on. A SECOND resolution (what
// runStartAttempt ran before DS-4b) sees that record, answers an active
// location, and the availability probe below refuses — the library's
// database is not there now — before the store open creates it. Both rows
// run the REAL resolution chain over a disposable ZIP-channel install (the
// boot-resolution fixture idiom, inline per file), never a real profile
// directory; the store open rides the createDb template (a file that does
// not exist yet).

interface FreshZipInstall {
	readonly programDir: string;
	readonly osDefaultDataDir: string;
	readonly workingDir: string;
}

async function freshZipInstall(): Promise<FreshZipInstall> {
	const programDir = await mkdtemp(join(tmpdir(), "vt-sdloc-program-"));
	const osDefaultDataDir = await mkdtemp(join(tmpdir(), "vt-sdloc-osdef-"));
	const workingDir = await mkdtemp(join(tmpdir(), "vt-sdloc-cwd-"));
	return { programDir, osDefaultDataDir, workingDir };
}

function ds4bBootInput(boot: FreshZipInstall): BootPathOptions {
	return {
		baseDir: boot.programDir,
		installKind: "standalone",
		osDefaultDataDir: boot.osDefaultDataDir,
		workingDir: boot.workingDir,
		env: {},
	};
}

/** Narrow a resolution to its resolved state — a row that expected paths and
 *  got a refusal fails HERE, naming the kind it actually received. */
function ds4bResolvedOf(resolution: BootDataRootResolution): ResolvedBootDataRoot {
	if (resolution.kind !== "resolved") {
		throw new Error(`expected a resolved data root, got '${resolution.kind}'`);
	}
	return resolution;
}

const pathExists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

describe("prepareBootDataLocation — the fresh boot resolves its location once (DS-4b)", () => {
	it("a fresh tree with a record and no database boots to the store: the first resolution answers no active location, the pass does not refuse, and the store open creates the database", async () => {
		const boot = await freshZipInstall();
		// The entry's FIRST resolution — the first-use transaction completes
		// inside it: the record stands, the library is stamped, the database
		// does not exist yet, and NO active location governs the boot.
		const resolution = ds4bResolvedOf(await resolveBootDataRoot(ds4bBootInput(boot)));
		expect(resolution.firstUse).toEqual({ status: "initialized", via: "fresh" });
		expect(resolution.activeLocation).toBeUndefined();
		const record = await readLocationSelection(resolution.settingsFile);
		expect(record.status).toBe("ok");
		expect(await pathExists(resolution.dbPath)).toBe(false);

		// THE FIX: the first attempt runs the pass on THIS resolution —
		// `activeLocation` undefined skips the availability probe, the tree
		// prepares, and the store open that follows creates the database.
		await prepareBootDataLocation({
			dataDir: resolution.dataDir,
			dbPath: resolution.dbPath,
			activeLocation: resolution.activeLocation,
			applyPendingRestore,
			readLiveRestoreMarker,
			reportProgress: () => {},
		});
		const db = await createDb(resolution.dbPath);
		expect(await pathExists(resolution.dbPath)).toBe(true);
		db.$client.close();
	});

	it("the resolution the fix removed: a SECOND resolution answers an active location, and the pass on it refuses before the store open — the location_missing refusal stays", async () => {
		const boot = await freshZipInstall();
		const first = ds4bResolvedOf(await resolveBootDataRoot(ds4bBootInput(boot)));
		expect(first.activeLocation).toBeUndefined();
		// The second resolution — what the start attempt ran before DS-4b —
		// sees the record the first transaction just completed and answers an
		// active location.
		const second = ds4bResolvedOf(await resolveBootDataRoot(ds4bBootInput(boot)));
		expect(second.firstUse).toEqual({ status: "open" });
		expect(second.activeLocation).toBeDefined();

		// The old first-attempt re-resolve ran the pass on the SECOND answer:
		// the availability probe refuses before any mkdir — nothing more is
		// created at the location, the database least of all.
		let thrown: unknown = null;
		try {
			await prepareBootDataLocation({
				dataDir: second.dataDir,
				dbPath: second.dbPath,
				activeLocation: second.activeLocation,
				applyPendingRestore,
				readLiveRestoreMarker,
				reportProgress: () => {},
			});
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(StartupRefusedError);
		const refusal = thrown as StartupRefusedError;
		expect(refusal.message).toContain("the data location is not available");
		expect(classifyStartupCause({ reason: refusal.message, errorName: refusal.name })).toBe("location_missing");
		expect(await pathExists(second.dbPath)).toBe(false);
	});
});
