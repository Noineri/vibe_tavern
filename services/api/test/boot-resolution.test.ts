/**
 * DS-4_boot_paths — the boot wiring (`server/data-directory/
 * boot-resolution.ts` and its wiring through `resolveStandalonePaths`): the
 * plan's row is "All launch and update paths agree before any data access".
 * The ONE resolution the standalone/npm entry points, the update
 * orchestrator's pre-update snapshot and the rollback CLI's listing share,
 * pinned through the boot states over disposable roots — never a real
 * profile directory, never a real settings location (every base is an
 * injected input; the OS-default stand-in is a mkdtemp root).
 *
 * The rows mirror first-use.test.ts's channel fixture (the ZIP channel's
 * program directory, its settings file beside the executable, the channel
 * default `<programDir>/data`, a per-user OS-default stand-in) because the
 * wiring composes exactly that resolver with the DS-1 policy; what is NEW
 * here is the precedence the wiring owns — the explicit override above the
 * record (the first-use resolver never consulted for it), the dbPath
 * agreement with the runtime-store seam (the derivation the store open
 * uses), the web bundle's anchor agreement (the carried webBundleAnchor the
 * seam's web dir reads — one derivation, whatever override or selection
 * moved the data root), and the refusal answers the entry points must
 * refuse on.
 *
 * The in-process seam pins (resolveStandalonePaths under this bun-test
 * process) only ever see the unmanaged `dev` kind — the compiled-input
 * classifier is pinned at module load — so the managed end-to-end rows run
 * through resolveBootDataRoot's injected inputs, and the ENTRY POINTS are
 * pinned by source (the recovery-wiring idiom: no test boots the real
 * runtime).
 *
 * mkdtemp `vt-boot-` roots; no manual rm of the roots (the test:file
 * wrapper's private TEMP root is swept on exit). Env mutations are captured
 * at module scope and restored in afterAll (R9): the seam-agreement rows
 * need VIBE_TAVERN_DB_PATH/VIBE_TAVERN_ROOT_DIR pointed at the same
 * disposable roots the wiring's injected env names; the unmanaged web row
 * deletes VIBE_TAVERN_WEB_DIR so the default anchor derivation runs.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { chmod } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { stat } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLibraryStamp, writeLibraryStamp } from "../src/server/data-directory/library-stamp.js";
import { claimCopyOperation, recordCopyPhase } from "../src/domain/data-directory/copy-journal.js";
import {
	mintLibraryIdentity,
	newSelectionRecord,
	readLocationSelection,
	writeLocationSelection,
} from "../src/server/data-directory/selection-store.js";
import {
	locationSettingsDirName,
	ZIP_SETTINGS_FILENAME,
	type SwitchingUnavailableReason,
} from "../src/server/data-directory/location-policy.js";
import { writeFreshInstallSeed } from "../src/server/data-directory/fresh-install-seed.js";
import type { InstallKind } from "../src/domain/update/install-kind.js";
import type { SelectionRejectionReason } from "../src/server/data-directory/selection-store.js";
import {
	DataLocationRefusedError,
	DataRootUnresolvedError,
	describeBootRefusal,
	resolveBootDataRoot,
	zipFallbackSettingsFile,
	type BootDataRootResolution,
	type BootPathEnv,
	type BootPathOptions,
	type ResolvedBootDataRoot,
} from "../src/server/data-directory/boot-resolution.js";
import { resolveStandalonePaths } from "../src/server/standalone-paths.js";
import { resolveRuntimeStorePaths } from "../src/runtime/session/session-runtime-store.js";

/** The DB file that marks a directory as an existing VT library — the
 *  legacy-library probe reads exactly this name (first-use.ts). */
const LIBRARY_DB_FILENAME = "vibe-tavern.db";

/** The permission-surface rows are POSIX-only — the suite family's own
 *  precedent (selection-store.test.ts): Windows' directory permissions do
 *  not refuse writes the way a read-only program folder does. */
const IS_WINDOWS = process.platform === "win32";

const SOURCE_ROOT = join(import.meta.dir, "..", "src");
const DEV_SERVER_SOURCE = join(import.meta.dir, "..", "..", "..", "apps", "web", "dev-server.ts");

/** Comment-stripped source for the wiring pins — CRLF-safe (the recovery-
 *  wiring idiom: a `/gm` line-strip leaves whole comment lines on CRLF). */
async function readSource(...segments: string[]): Promise<string> {
	const source = await readFile(join(...segments), "utf8");
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

// The seam-agreement rows mutate the environment; the captured originals are
// restored in afterAll (R9). Captured BEFORE any test runs, keyed by the REAL
// variable names — the restore writes exactly these keys and no others: a
// restore keyed by anything else leaks the mutation into the shared suite
// process, where every createRuntimeStore/resolveRuntimeStorePaths consumer
// collapses onto ONE database file and every later fixture reads foreign rows
// (the poisoning the whole-suite gate round 1 caught).
const CAPTURED_ENV: Record<string, string | undefined> = {
	VIBE_TAVERN_DATA_DIR: process.env.VIBE_TAVERN_DATA_DIR,
	VIBE_TAVERN_DB_PATH: process.env.VIBE_TAVERN_DB_PATH,
	VIBE_TAVERN_ROOT_DIR: process.env.VIBE_TAVERN_ROOT_DIR,
	VIBE_TAVERN_WEB_DIR: process.env.VIBE_TAVERN_WEB_DIR,
};

afterAll(() => {
	for (const [key, original] of Object.entries(CAPTURED_ENV)) {
		if (original === undefined) delete process.env[key];
		else process.env[key] = original;
	}
});

const pathExists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/** A ZIP-channel install, every base disposable: the program directory (the
 *  extraction folder), its settings file beside the executable, the channel
 *  default `<programDir>/data`, a per-user OS-default stand-in, and a shell
 *  working directory the portable default must ignore. */
interface ManagedBoot {
	readonly programDir: string;
	readonly osDefaultDataDir: string;
	readonly workingDir: string;
	readonly settingsFile: string;
	readonly channelDefaultDataDir: string;
}

async function freshManagedBoot(): Promise<ManagedBoot> {
	const programDir = await mkdtemp(join(tmpdir(), "vt-boot-program-"));
	const osDefaultDataDir = await mkdtemp(join(tmpdir(), "vt-boot-osdefault-"));
	const workingDir = await mkdtemp(join(tmpdir(), "vt-boot-cwd-"));
	return {
		programDir,
		osDefaultDataDir,
		workingDir,
		settingsFile: join(programDir, ZIP_SETTINGS_FILENAME),
		channelDefaultDataDir: join(programDir, "data"),
	};
}

/** The wiring's inputs for a synthetic install — every env value explicit, so
 *  no row can read the real environment by accident. */
function bootInput(
	boot: ManagedBoot,
	env: BootPathEnv = {},
	installKind: InstallKind = "standalone",
): BootPathOptions {
	return {
		baseDir: boot.programDir,
		installKind,
		osDefaultDataDir: boot.osDefaultDataDir,
		workingDir: boot.workingDir,
		env,
	};
}

/** An established install's record — the saved choice a later boot opens. */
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

/** Narrow a resolution to its resolved state — a row that expected paths and
 *  got a refusal fails HERE, naming the kind it actually received. */
function resolvedOf(resolution: BootDataRootResolution): ResolvedBootDataRoot {
	if (resolution.kind !== "resolved") {
		throw new Error(`expected a resolved data root, got '${resolution.kind}'`);
	}
	return resolution;
}

describe("resolveBootDataRoot — unmanaged launch modes", () => {
	for (const kind of ["dev", "docker", "android"] as const) {
		it(`answers the stable reason code alone and resolves no paths (${kind})`, async () => {
			const boot = await freshManagedBoot();
			const resolution = await resolveBootDataRoot(bootInput(boot, {}, kind));
			expect(resolution).toEqual({ kind: "unmanaged", switchingUnavailableReason: kind satisfies SwitchingUnavailableReason });
		});
	}
});

describe("resolveBootDataRoot — the managed precedence", () => {
	it("a fresh ZIP initializes beside the executable and records the choice", async () => {
		const boot = await freshManagedBoot();
		const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot)));

		expect(resolution.dataDir).toBe(boot.channelDefaultDataDir);
		expect(resolution.dbPath).toBe(join(boot.channelDefaultDataDir, LIBRARY_DB_FILENAME));
		expect(resolution.settingsFile).toBe(boot.settingsFile);
		expect(resolution.webBundleAnchor).toBe(boot.programDir);
		expect(resolution.firstUse).toEqual({ status: "initialized", via: "fresh" });

		const read = await readLocationSelection(boot.settingsFile);
		expect(read.status).toBe("ok");
		if (read.status === "ok") {
			expect(read.record.completedInitialization).toBe(true);
			expect(read.record.activeLocation).toBe(boot.channelDefaultDataDir);
		}
		const stamp = await readLibraryStamp(boot.channelDefaultDataDir);
		expect(stamp).not.toBeNull();
	});

	it("a completed record opens its location and the transaction never re-runs", async () => {
		const boot = await freshManagedBoot();
		const chosen = await mkdtemp(join(tmpdir(), "vt-boot-chosen-"));
		await plantSavedChoice(boot.settingsFile, chosen);
		const before = await readFile(boot.settingsFile, "utf8");

		const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot)));

		expect(resolution.dataDir).toBe(chosen);
		expect(resolution.decision).toBe("selected-location");
		expect(resolution.firstUse).toEqual({ status: "open" });
		// No re-stamp, no re-write: the record stands byte for byte.
		expect(await readFile(boot.settingsFile, "utf8")).toBe(before);
	});

	it("an interrupted first-use resumes at the record's named location and completes — where the crashed run's stamp write landed (DS-8: the resume's standing-library window)", async () => {
		const boot = await freshManagedBoot();
		const chosen = await mkdtemp(join(tmpdir(), "vt-boot-resume-"));
		// The crash window AFTER the transaction's stamp write: the library's
		// first durable write stands, the record is still in-flight. DS-8's
		// resume gate does not fire (a readable stamp means the library is
		// there), and the transaction completes at the named location.
		const crashedToken = mintLibraryIdentity().libraryToken;
		await writeLibraryStamp(chosen, crashedToken);
		await writeLocationSelection(
			boot.settingsFile,
			newSelectionRecord({
				activeLocation: chosen,
				activeIdentity: mintLibraryIdentity(),
				completedInitialization: false,
			}),
		);

		const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot)));

		expect(resolution.dataDir).toBe(chosen);
		expect(resolution.firstUse).toEqual({ status: "initialized", via: "resumed" });
		const read = await readLocationSelection(boot.settingsFile);
		expect(read.status).toBe("ok");
		if (read.status === "ok") expect(read.record.completedInitialization).toBe(true);
	});

	it("an interrupted first-use whose library is GONE refuses with the typed location_missing state — never re-created, never an empty library opened as the confirmed one (DS-8, the corrections' defect)", async () => {
		const boot = await freshManagedBoot();
		const chosen = await mkdtemp(join(tmpdir(), "vt-boot-resume-gone-"));
		await writeLocationSelection(
			boot.settingsFile,
			newSelectionRecord({
				activeLocation: chosen,
				activeIdentity: mintLibraryIdentity(),
				completedInitialization: false,
			}),
		);

		let thrown: unknown = null;
		try {
			await resolveBootDataRoot(bootInput(boot));
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(DataLocationRefusedError);
		const refusal = thrown as DataLocationRefusedError;
		expect(refusal.code).toBe("location_missing");
		expect(refusal.facts.dataDir).toBe(chosen);
		// Nothing was created at the named location and the record stands
		// untouched — the state is recoverable, not silently replaced.
		expect(await readLibraryStamp(chosen)).toBeNull();
		const read = await readLocationSelection(boot.settingsFile);
		if (read.status !== "ok") throw new Error("the in-flight record must still stand");
		expect(read.record.completedInitialization).toBe(false);
	});

	it("a legacy standalone library is retained, never replaced by an empty portable default", async () => {
		const boot = await freshManagedBoot();
		await Bun.write(join(boot.osDefaultDataDir, LIBRARY_DB_FILENAME), "legacy library marker");

		const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot)));

		expect(resolution.dataDir).toBe(boot.osDefaultDataDir);
		expect(resolution.firstUse).toEqual({ status: "initialized", via: "retained-legacy" });
		expect(await pathExists(boot.channelDefaultDataDir)).toBe(false);
	});

	it("an explicit data override wins above the record and the first-use resolver is never consulted", async () => {
		const boot = await freshManagedBoot();
		// An IN-FLIGHT record: if the wiring (wrongly) consulted the resolver,
		// the transaction would resume and complete it — the pin is that it
		// stands untouched.
		const chosen = await mkdtemp(join(tmpdir(), "vt-boot-inflight-"));
		await writeLocationSelection(
			boot.settingsFile,
			newSelectionRecord({
				activeLocation: chosen,
				activeIdentity: mintLibraryIdentity(),
				completedInitialization: false,
			}),
		);
		const overrideDir = await mkdtemp(join(tmpdir(), "vt-boot-override-"));

		const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot, { dataDir: overrideDir })));

		expect(resolution.decision).toBe("explicit-data-override");
		expect(resolution.dataDir).toBe(overrideDir);
		expect(resolution.dbPath).toBe(join(overrideDir, LIBRARY_DB_FILENAME));
		expect(resolution.firstUse).toEqual({ status: "overridden" });
		const read = await readLocationSelection(boot.settingsFile);
		expect(read.status).toBe("ok");
		if (read.status === "ok") expect(read.record.completedInitialization).toBe(false);
		expect(await readLibraryStamp(chosen)).toBeNull();
	});

	it("a blank data override is unset — a saved choice wins over it", async () => {
		const boot = await freshManagedBoot();
		const chosen = await mkdtemp(join(tmpdir(), "vt-boot-blank-"));
		await plantSavedChoice(boot.settingsFile, chosen);

		const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot, { dataDir: "" })));

		expect(resolution.decision).toBe("selected-location");
		expect(resolution.dataDir).toBe(chosen);
		expect(resolution.firstUse).toEqual({ status: "open" });
	});

	it("a record's pending choice applies at the boot when its target verifies — the boot opens the TARGET and the old active moves into the previous working location (DS-8)", async () => {
		const boot = await freshManagedBoot();
		const active = await mkdtemp(join(tmpdir(), "vt-boot-active-"));
		await plantSavedChoice(boot.settingsFile, active);
		// A copy's staged switch: a published journal at the target naming
		// the operation, and the target library stamped with the same token.
		const target = await mkdtemp(join(tmpdir(), "vt-boot-target-"));
		const operationId = crypto.randomUUID();
		const stampToken = crypto.randomUUID();
		await writeLibraryStamp(target, stampToken);
		const claim = await claimCopyOperation(target, { operationId });
		if (claim.status !== "claimed") throw new Error(`the planted journal must claim, got '${claim.status}'`);
		await recordCopyPhase(target, operationId, { phase: "published", libraryToken: stampToken });
		const read = await readLocationSelection(boot.settingsFile);
		if (read.status !== "ok") throw new Error("the planted record must read back ok");
		await writeLocationSelection(boot.settingsFile, {
			...read.record,
			pendingChoice: { location: target, operationId, chosenAt: new Date().toISOString() },
		});

		const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot)));

		expect(resolution.dataDir).toBe(target);
		expect(resolution.dbPath).toBe(join(target, LIBRARY_DB_FILENAME));
		expect(resolution.firstUse).toEqual({ status: "open" });
		expect(resolution.switchApplied?.state).toBe("applied");
		expect(resolution.activeLocation?.settingsFile).toBe(boot.settingsFile);
		expect(resolution.activeLocation?.activeIdentity.libraryToken).toBe(stampToken);
		const applied = await readLocationSelection(boot.settingsFile);
		if (applied.status !== "ok") throw new Error("the applied record must read back ok");
		expect(applied.record.activeLocation).toBe(target);
		expect(applied.record.pendingChoice).toBeNull();
		expect(applied.record.previousWorkingLocation?.location).toBe(active);
	});

	it("a pending choice whose target does not verify leaves the boot on the record's active location — the pending stays for a later restart (DS-8)", async () => {
		const boot = await freshManagedBoot();
		const active = await mkdtemp(join(tmpdir(), "vt-boot-active-"));
		await plantSavedChoice(boot.settingsFile, active);
		// The target holds nothing at all — no journal, no library.
		const target = await mkdtemp(join(tmpdir(), "vt-boot-empty-"));
		const read = await readLocationSelection(boot.settingsFile);
		if (read.status !== "ok") throw new Error("the planted record must read back ok");
		await writeLocationSelection(boot.settingsFile, {
			...read.record,
			pendingChoice: { location: target, operationId: crypto.randomUUID(), chosenAt: new Date().toISOString() },
		});

		const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot)));

		expect(resolution.dataDir).toBe(active);
		expect(resolution.switchApplied?.state).toBe("not-applied");
		const kept = await readLocationSelection(boot.settingsFile);
		if (kept.status !== "ok") throw new Error("the record must read back ok");
		expect(kept.record.activeLocation).toBe(active);
		expect(kept.record.pendingChoice?.location).toBe(target);
	});

	it("while the data override is set the boot opens the override's root and leaves the pending choice untouched — never applied, never cancelled (DS-8)", async () => {
		const boot = await freshManagedBoot();
		const active = await mkdtemp(join(tmpdir(), "vt-boot-active-"));
		await plantSavedChoice(boot.settingsFile, active);
		const target = await mkdtemp(join(tmpdir(), "vt-boot-target-"));
		const stampToken = crypto.randomUUID();
		await writeLibraryStamp(target, stampToken);
		const operationId = crypto.randomUUID();
		const claim = await claimCopyOperation(target, { operationId });
		if (claim.status !== "claimed") throw new Error(`the planted journal must claim, got '${claim.status}'`);
		await recordCopyPhase(target, operationId, { phase: "published", libraryToken: stampToken });
		const read = await readLocationSelection(boot.settingsFile);
		if (read.status !== "ok") throw new Error("the planted record must read back ok");
		await writeLocationSelection(boot.settingsFile, {
			...read.record,
			pendingChoice: { location: target, operationId, chosenAt: new Date().toISOString() },
		});
		const overrideDir = await mkdtemp(join(tmpdir(), "vt-boot-override-"));

		const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot, { dataDir: overrideDir })));

		expect(resolution.decision).toBe("explicit-data-override");
		expect(resolution.dataDir).toBe(overrideDir);
		expect(resolution.switchApplied).toBeNull();
		expect(resolution.activeLocation).toBeUndefined();
		const untouched = await readLocationSelection(boot.settingsFile);
		if (untouched.status !== "ok") throw new Error("the record must read back ok");
		expect(untouched.record.activeLocation).toBe(active);
		expect(untouched.record.pendingChoice?.operationId).toBe(operationId);
	});

	it("a relative data override resolves against the shell's working directory — today's meaning", async () => {
		const boot = await freshManagedBoot();
		const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot, { dataDir: "picked-data" })));

		expect(resolution.decision).toBe("explicit-data-override");
		expect(resolution.dataDir).toBe(join(boot.workingDir, "picked-data"));
	});

	it("the fallback settings file is per copy — two program directories never share one record, and the installed channels' naming rule is the one home", () => {
		const osDefault = join("profile", "VibeTavern");
		const copyA = zipFallbackSettingsFile({ platform: "win32", osDefaultDataDir: osDefault, programDir: "program-copy-a" });
		const copyB = zipFallbackSettingsFile({ platform: "win32", osDefaultDataDir: osDefault, programDir: "program-copy-b" });
		expect(copyA).not.toBe(copyB);
		expect(copyA).toBe(zipFallbackSettingsFile({ platform: "win32", osDefaultDataDir: osDefault, programDir: "program-copy-a" }));
		expect(copyA).toContain(join("profile", "VibeTavernLocation", "standalone-"));
		const linux = zipFallbackSettingsFile({ platform: "linux", osDefaultDataDir: osDefault, programDir: "program-copy-a" });
		expect(linux).toContain("vibe-tavern-location");
	});

	it.skipIf(IS_WINDOWS)(
		"POSIX: a read-only program folder falls back — the record takes the per-user settings file and a fresh library initializes at the per-user OS default (DS-8, the owner's decision of 2026-12-25)",
		async () => {
			const boot = await freshManagedBoot();
			await chmod(boot.programDir, 0o555);
			try {
				const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot)));

				const fallbackFile = zipFallbackSettingsFile({
					platform: process.platform,
					osDefaultDataDir: boot.osDefaultDataDir,
					programDir: boot.programDir,
				});
				expect(resolution.dataDir).toBe(boot.osDefaultDataDir);
				expect(resolution.channelDefaultDataDir).toBe(boot.osDefaultDataDir);
				expect(resolution.settingsFile).toBe(fallbackFile);
				expect(resolution.settingsFallback).toEqual({
					file: fallbackFile,
					reason: "program_dir_unwritable",
					programDir: boot.programDir,
				});
				expect(resolution.firstUse).toEqual({ status: "initialized", via: "fresh" });
				// The record stands at the fallback file, the library is stamped
				// at the OS default, and nothing landed at the primary or beside
				// the executable.
				const record = await readLocationSelection(fallbackFile);
				expect(record.status).toBe("ok");
				expect(await readLibraryStamp(boot.osDefaultDataDir)).not.toBeNull();
				expect(await readLocationSelection(boot.settingsFile)).toEqual({ status: "missing" });
				expect(await readLibraryStamp(boot.channelDefaultDataDir)).toBeNull();

				// The second boot coherently reads the SAME fallback record —
				// the primary is still unwritable and still missing, so the
				// fallback is consulted again and answers `open`.
				const second = resolvedOf(await resolveBootDataRoot(bootInput(boot)));
				expect(second.dataDir).toBe(boot.osDefaultDataDir);
				expect(second.firstUse).toEqual({ status: "open" });
				expect(second.settingsFile).toBe(fallbackFile);
				expect(second.settingsFallback?.file).toBe(fallbackFile);
			} finally {
				await chmod(boot.programDir, 0o755);
			}
		},
	);

	it.skipIf(IS_WINDOWS)(
		"POSIX: a legacy library is retained under the fallback exactly as everywhere else — never an empty portable default",
		async () => {
			const boot = await freshManagedBoot();
			await Bun.write(join(boot.osDefaultDataDir, LIBRARY_DB_FILENAME), "legacy library marker");
			await chmod(boot.programDir, 0o555);
			try {
				const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot)));

				expect(resolution.dataDir).toBe(boot.osDefaultDataDir);
				expect(resolution.firstUse).toEqual({ status: "initialized", via: "retained-legacy" });
				expect(resolution.settingsFallback?.reason).toBe("program_dir_unwritable");
				expect(await readLibraryStamp(boot.channelDefaultDataDir)).toBeNull();
			} finally {
				await chmod(boot.programDir, 0o755);
			}
		},
	);

	it.skipIf(IS_WINDOWS)(
		"POSIX: a record standing at the primary is never guessed past — the unwritable refusal propagates and no fallback record is written",
		async () => {
			const boot = await freshManagedBoot();
			// An in-flight record whose library stands (the crashed run's stamp
			// write landed): the resume runs the transaction, its record write
			// is refused by the read-only program folder — and because a record
			// STANDS at the primary, the fallback is never consulted.
			const chosen = await mkdtemp(join(tmpdir(), "vt-boot-resumed-"));
			await writeLibraryStamp(chosen, mintLibraryIdentity().libraryToken);
			await writeLocationSelection(
				boot.settingsFile,
				newSelectionRecord({
					activeLocation: chosen,
					activeIdentity: mintLibraryIdentity(),
					completedInitialization: false,
				}),
			);
			await chmod(boot.programDir, 0o555);
			try {
				let thrown: unknown = null;
				try {
					await resolveBootDataRoot(bootInput(boot));
				} catch (error) {
					thrown = error;
				}

				expect(thrown).toBeInstanceOf(DataLocationRefusedError);
				const refusal = thrown as DataLocationRefusedError;
				expect(refusal.code).toBe("settings_unwritable");
				const fallbackFile = zipFallbackSettingsFile({
					platform: process.platform,
					osDefaultDataDir: boot.osDefaultDataDir,
					programDir: boot.programDir,
				});
				expect(await readLocationSelection(fallbackFile)).toEqual({ status: "missing" });
			} finally {
				await chmod(boot.programDir, 0o755);
			}
		},
	);

	it("a legacy library beside an unconsumed fresh seed answers the explicit-choice facts and decides nothing", async () => {
		const boot = await freshManagedBoot();
		await Bun.write(join(boot.osDefaultDataDir, LIBRARY_DB_FILENAME), "legacy library marker");
		await writeFreshInstallSeed(boot.programDir);

		const resolution = await resolveBootDataRoot(bootInput(boot));

		expect(resolution).toEqual({
			kind: "first-use-choice-required",
			legacyDataDir: boot.osDefaultDataDir,
			portableDataDir: boot.channelDefaultDataDir,
			settingsFile: boot.settingsFile,
		});
		// No record, no stamp, no library created anywhere.
		expect(await pathExists(boot.settingsFile)).toBe(false);
		expect(await readLibraryStamp(boot.osDefaultDataDir)).toBeNull();
		expect(await readLibraryStamp(boot.channelDefaultDataDir)).toBeNull();
	});

	it("a record this build refuses answers the rejection facts and initializes nothing", async () => {
		const boot = await freshManagedBoot();
		await Bun.write(boot.settingsFile, "{ not a selection record");

		const resolution = await resolveBootDataRoot(bootInput(boot));

		expect(resolution.kind).toBe("settings-rejected");
		if (resolution.kind === "settings-rejected") {
			const reason: SelectionRejectionReason = resolution.reason;
			expect(reason).toBe("malformed");
			expect(resolution.detail.length).toBeGreaterThan(0);
		}
		expect(await pathExists(boot.channelDefaultDataDir)).toBe(false);
		expect(await readLibraryStamp(boot.osDefaultDataDir)).toBeNull();
	});

	it("the installed channels (inno-setup, npm) keep the per-user default and its channel-scoped settings file", async () => {
		const boot = await freshManagedBoot();
		for (const kind of ["inno-setup", "npm"] as const) {
			const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot, {}, kind)));
			expect(resolution.channelDefaultDataDir).toBe(boot.osDefaultDataDir);
			// The settings file lives in the per-user settings directory under
			// the platform's own name for it — the ONE rule the policy derives
			// (locationSettingsDirName: `VibeTavernLocation` on Windows/macOS,
			// `vibe-tavern-location` on Linux) — with the channel's own
			// `<kind>.json` name.
			expect(resolution.settingsFile).toContain(locationSettingsDirName(process.platform));
			expect(resolution.settingsFile).toContain(`${kind}.json`);
		}
	});
});

describe("the resolved dbPath agrees with the runtime-store seam", () => {
	// The seam (session-runtime-store.ts resolveDbPath) reads the real
	// environment; the wiring's injected env must name the same values for the
	// two derivations to be compared at all. VIBE_TAVERN_ROOT_DIR names the
	// disposable base both use for a RELATIVE DB override.
	const seamRoot = join(tmpdir(), "vt-boot-root-");

	it("without a DB override the database follows the effective data root", async () => {
		delete process.env.VIBE_TAVERN_DB_PATH;
		delete process.env.VIBE_TAVERN_ROOT_DIR;
		const boot = await freshManagedBoot();
		const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot, {})));
		expect(resolution.dbPath).toBe(resolveRuntimeStorePaths(resolution.dataDir).dbPath);
	});

	it("a blank DB override is unset on both sides — the database follows the data root", async () => {
		process.env.VIBE_TAVERN_DB_PATH = "";
		delete process.env.VIBE_TAVERN_ROOT_DIR;
		const boot = await freshManagedBoot();
		const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot, { dbPath: "" })));
		expect(resolution.dbPath).toBe(resolveRuntimeStorePaths(resolution.dataDir).dbPath);
	});

	it("a relative DB override resolves against rootDir on both sides", async () => {
		process.env.VIBE_TAVERN_DB_PATH = "custom-vt.db";
		process.env.VIBE_TAVERN_ROOT_DIR = seamRoot;
		const boot = await freshManagedBoot();
		const resolution = resolvedOf(
			await resolveBootDataRoot(bootInput(boot, { dbPath: "custom-vt.db", rootDir: seamRoot })),
		);
		expect(resolution.dbPath).toBe(resolveRuntimeStorePaths(resolution.dataDir).dbPath);
		expect(resolution.dbPath).toBe(join(seamRoot, "custom-vt.db"));
	});

	it("an absolute DB override re-points only the database on both sides", async () => {
		const elsewhere = join(tmpdir(), "vt-boot-elsewhere-vt.db");
		process.env.VIBE_TAVERN_DB_PATH = elsewhere;
		delete process.env.VIBE_TAVERN_ROOT_DIR;
		const boot = await freshManagedBoot();
		const resolution = resolvedOf(await resolveBootDataRoot(bootInput(boot, { dbPath: elsewhere })));
		expect(resolution.dbPath).toBe(resolveRuntimeStorePaths(resolution.dataDir).dbPath);
		expect(resolution.dbPath).toBe(elsewhere);
	});
});

describe("the web bundle's anchor — one derivation, the policy's answer", () => {
	it("a managed boot whose data root was moved still answers the program directory's web, from the anchor the policy carried", async () => {
		const boot = await freshManagedBoot();
		const movedByOverride = await mkdtemp(join(tmpdir(), "vt-boot-web-override-"));
		const movedBySelection = await mkdtemp(join(tmpdir(), "vt-boot-web-selection-"));
		await plantSavedChoice(boot.settingsFile, movedBySelection);

		// The policy's answer under both moves: the data root is elsewhere,
		// the web bundle's anchor stays the program directory — switching the
		// library never moves the frontend (location-policy.ts's contract).
		const byOverride = resolvedOf(await resolveBootDataRoot(bootInput(boot, { dataDir: movedByOverride })));
		expect(byOverride.dataDir).toBe(movedByOverride);
		expect(byOverride.webBundleAnchor).toBe(boot.programDir);

		const bySelection = resolvedOf(await resolveBootDataRoot(bootInput(boot)));
		expect(bySelection.dataDir).toBe(movedBySelection);
		expect(bySelection.webBundleAnchor).toBe(boot.programDir);

		// And the seam derives the web dir from that carried answer. The
		// in-process seam below only ever classifies dev (the compiled-input
		// classifier is pinned at module load), so the managed consumption
		// is pinned by source — this file's recovery-wiring idiom: the
		// resolved branch reads the anchor the policy carried, never a
		// second derivation through the caller's baseDir.
		const source = await readSource(join(SOURCE_ROOT, "server", "standalone-paths.ts"));
		expect(source).toContain("webBundleAnchor = resolution.webBundleAnchor");
		expect(source).toContain("defaultWebDir(webBundleAnchor)");
		expect(source).not.toContain("defaultWebDir(options.baseDir)");
	});

	it("an unmanaged launch keeps today's options.baseDir anchor for web", async () => {
		const baseDir = await mkdtemp(join(tmpdir(), "vt-boot-web-unmanaged-"));
		await mkdir(join(baseDir, "web"), { recursive: true });
		await Bun.write(join(baseDir, "web", "index.html"), "<!doctype html>");
		delete process.env.VIBE_TAVERN_WEB_DIR;
		try {
			const paths = await resolveStandalonePaths({ baseDir });
			expect(paths.webDir).toBe(join(baseDir, "web"));
			expect(paths.webEnabled).toBe(true);
		} finally {
			if (CAPTURED_ENV.VIBE_TAVERN_WEB_DIR === undefined) delete process.env.VIBE_TAVERN_WEB_DIR;
			else process.env.VIBE_TAVERN_WEB_DIR = CAPTURED_ENV.VIBE_TAVERN_WEB_DIR;
		}
	});
});

describe("resolveStandalonePaths keeps today's derivation for an unmanaged launch", () => {
	it("this bun-test process classifies dev: the env data dir stands, no record is consulted", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-boot-unmanaged-"));
		process.env.VIBE_TAVERN_DATA_DIR = dataDir;
		try {
			const paths = await resolveStandalonePaths({ baseDir: dataDir });
			expect(paths.dataDir).toBe(dataDir);
			expect(paths.dbPath).toBe(join(dataDir, LIBRARY_DB_FILENAME));
		} finally {
			if (CAPTURED_ENV.VIBE_TAVERN_DATA_DIR === undefined) delete process.env.VIBE_TAVERN_DATA_DIR;
			else process.env.VIBE_TAVERN_DATA_DIR = CAPTURED_ENV.VIBE_TAVERN_DATA_DIR;
		}
	});
});

describe("the refusal error and its fact line", () => {
	it("DataRootUnresolvedError carries the refusal answer whole", () => {
		const refusal: BootDataRootResolution = {
			kind: "settings-rejected",
			reason: "unreadable",
			detail: "the settings file exists but its bytes cannot be read",
			settingsFile: join(tmpdir(), "vt-boot-synthetic.json"),
		};
		const error = new DataRootUnresolvedError(refusal, "the fact line");
		expect(error).toBeInstanceOf(Error);
		expect(error.name).toBe("DataRootUnresolvedError");
		expect(error.resolution.kind).toBe("settings-rejected");
		expect(error.message).toBe("the fact line");
	});

	it("the explicit-choice refusal names both candidate libraries and the settings file", async () => {
		const boot = await freshManagedBoot();
		await Bun.write(join(boot.osDefaultDataDir, LIBRARY_DB_FILENAME), "legacy library marker");
		await writeFreshInstallSeed(boot.programDir);
		const resolution = await resolveBootDataRoot(bootInput(boot));
		if (resolution.kind !== "first-use-choice-required") {
			throw new Error(`expected the explicit-choice refusal, got '${resolution.kind}'`);
		}
		const description = describeBootRefusal(resolution);
		expect(description).toContain(boot.osDefaultDataDir);
		expect(description).toContain(boot.channelDefaultDataDir);
		expect(description).toContain(boot.settingsFile);
	});

	it("the settings-rejected refusal names the rejection reason and the settings file", async () => {
		const boot = await freshManagedBoot();
		await Bun.write(boot.settingsFile, "{ not a selection record");
		const resolution = await resolveBootDataRoot(bootInput(boot));
		if (resolution.kind !== "settings-rejected") {
			throw new Error(`expected a settings rejection, got '${resolution.kind}'`);
		}
		const description = describeBootRefusal(resolution);
		expect(description).toContain("malformed");
		expect(description).toContain(boot.settingsFile);
	});
});

describe("the entry points resolve through the ONE seam — pinned by source", () => {
	it("resolveStandalonePaths itself resolves through the boot resolver and throws the refusal", async () => {
		const source = await readSource(join(SOURCE_ROOT, "server", "standalone-paths.ts"));
		expect(source).toContain("resolveBootDataRoot(");
		expect(source).toContain("new DataRootUnresolvedError(");
		// The unmanaged branch keeps today's derivation verbatim.
		expect(source).toContain("process.env.VIBE_TAVERN_DATA_DIR");
		expect(source).toContain("defaultDataDir()");
	});

	it("standalone-server resolves through it and refuses before the runtime starts", async () => {
		const source = await readSource(join(SOURCE_ROOT, "server", "standalone-server.ts"));
		expect(source).toContain("await resolveStandalonePaths()");
		expect(source).toContain("instanceof DataRootUnresolvedError");
		expect(source).toContain("Start refused");
		// The health probe still asks the real application's version route —
		// a recovery-only boot must never be called healthy. The URL is pinned
		// on the RAW source: it contains "//", which the comment-stripper
		// would eat as a comment start.
		const raw = await readFile(join(SOURCE_ROOT, "server", "standalone-server.ts"), "utf8");
		expect(raw).toContain("api/runtime/version");
		expect(raw).toContain("response.ok");
	});

	it("npm-server anchors the resolution on its package root and refuses the same way", async () => {
		const source = await readSource(join(SOURCE_ROOT, "server", "npm-server.ts"));
		expect(source).toContain("resolveStandalonePaths({ baseDir: PACKAGE_ROOT })");
		expect(source).toContain("instanceof DataRootUnresolvedError");
		expect(source).toContain("Start refused");
	});

	it("the update orchestrator snapshots the BOOTED root and never re-derives one", async () => {
		// DS-7 of the data-directory switch plan (the corrections' line: "hand
		// the process the root it booted with, never a re-derivation"): the
		// pre-update snapshot reads the memo the boot wrote, through ONE
		// decision function both pipelines share — a location record changed
		// on disk mid-process can never move a running process's snapshot
		// target. The pin was the re-derivation itself (two
		// resolveStandalonePaths calls) before DS-7; the boundary is the
		// same one this file has pinned since DS-4 — the boot and the update
		// agree about which library this process works in.
		const source = await readSource(
			join(SOURCE_ROOT, "domain", "update", "update-orchestrator.ts"),
		);
		const snapshotSites = source.match(/= resolveUpdateSnapshotTarget\(\);/g) ?? [];
		expect(snapshotSites.length).toBe(2);
		expect(source).toContain("bootedStorePaths()");
		// The re-derivation is GONE — never a second resolution from disk.
		expect(source).not.toContain("resolveStandalonePaths(");
		expect(source).not.toContain("instanceof DataRootUnresolvedError");
		// A memo the boot never wrote refuses the snapshot SOFTLY, by name —
		// the same soft-answer contract the re-derived refusal kept.
		const softRefusals = source.match(/this\.fail\("soft", snapshotTarget\.refusal/g) ?? [];
		expect(softRefusals.length).toBe(2);
		// The memo's one writer is the boot entry points, after their single
		// resolution — the CLI fixture pins the write's effect for real.
		const standaloneServer = await readSource(join(SOURCE_ROOT, "server", "standalone-server.ts"));
		const npmServer = await readSource(join(SOURCE_ROOT, "server", "npm-server.ts"));
		expect(standaloneServer).toContain("rememberBootedStorePaths({ dataDir: paths.dataDir, dbPath: paths.dbPath })");
		expect(npmServer).toContain("rememberBootedStorePaths({ dataDir: paths.dataDir, dbPath: paths.dbPath })");
	});

	it("the rollback CLI lists snapshots through the same seam and survives a refused root", async () => {
		// The listing moved to its own module at DS-8 (the oversized
		// updater's ratchet: extract the part being changed) — the boundary
		// is the same one this row has pinned since DS-4, read at the
		// listing's new home.
		const source = await readSource(join(SOURCE_ROOT, "server", "rollback-db-snapshot-listing.ts"));
		expect(source).toContain("paths = await resolveStandalonePaths();");
		expect(source).toContain("instanceof DataRootUnresolvedError");
		// DS-8: the typed location refusals are the same soft answer.
		expect(source).toContain("instanceof DataLocationRefusedError");
		// And the CLI's output still calls it.
		const updater = await readSource(join(SOURCE_ROOT, "server", "updater.ts"));
		expect(updater).toContain("await listDbSnapshots()");
	});

	it("the updater's protected set reads every protected name from its ONE home — the policy's and the rollback leaf's exports", async () => {
		const source = await readSource(join(SOURCE_ROOT, "server", "updater.ts"));
		expect(source).toContain("ZIP_SETTINGS_FILENAME");
		// The rollback names spread from their ONE leaf (update-rollback-names.ts,
		// extracted when DS-5's inspection began refusing them as directories —
		// the same export-not-second-copy convention as the ZIP selector's
		// name). `.old`/`.next` keep their pre-existing inline uses elsewhere
		// (the legacy `.old/` listing, the `.next/` staging dir); the SET
		// itself reads them through the leaf, and the swap marker is the
		// leaf's everywhere — never re-spelled here.
		expect(source).toMatch(/new Set\(\[\.\.\.ROLLBACK_DIR_NAMES, "data", "logs", ZIP_SETTINGS_FILENAME\]\)/);
		expect(source).toContain("update-rollback-names.js");
		expect(source).not.toContain('".update-pending"');
		// Never a second copy of the ZIP selector's name.
		expect(source).not.toContain('".vibe-tavern-location.json"');
	});

	it("prod-server consults the resolver and keeps its own unmanaged root", async () => {
		const source = await readSource(join(SOURCE_ROOT, "server", "prod-server.ts"));
		expect(source).toContain("await resolveBootDataRoot()");
		expect(source).toContain("kind !== \"unmanaged\"");
		// Today's derivation stands verbatim beside the guard.
		expect(source).toContain("resolve(process.env.VIBE_TAVERN_DATA_DIR ?? resolve(rootDir, \"data\"))");
	});

	it("the web dev server consults the resolver and keeps its hardcoded root", async () => {
		const source = await readSource(DEV_SERVER_SOURCE);
		expect(source).toContain("resolveBootDataRoot()");
		expect(source).toContain("kind !== \"unmanaged\"");
		expect(source).toContain("resolve(ROOT, \"data\")");
	});

	it("the runtime derives the store paths ONCE per attempt and every consumer reads them", async () => {
		const source = await readSource(join(SOURCE_ROOT, "server", "server-runtime.ts"));
		expect(source).toContain("const storePaths = resolveRuntimeStorePaths(config.dataDir);");
		const consumers = source.match(/dbPath: storePaths\.dbPath,/g) ?? [];
		// Still three since DS-8: the location preparation
		// (startup-data-location's call site) REPLACED the pending-restore
		// swap's slot as a reader when the swap moved into it — the census
		// did not grow, and no consumer re-derives the seam.
		expect(consumers.length).toBe(3);
		// No consumer re-derives the seam inline anymore.
		expect(source).not.toContain("dbPath: resolveRuntimeStorePaths(config.dataDir).dbPath");
	});
});
