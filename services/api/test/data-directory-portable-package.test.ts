/**
 * DS-10 part 1 — the portable package composition's program movement
 * (`domain/data-directory/portable-package.ts`): the new dedicated package
 * directory composed through DS-7's reservation with the DS-9 inventory —
 * the verified local executable and runtime resources staged into it.
 *
 * Pins the ask's two: WHAT LANDS (exactly the source's verified inventory,
 * byte-equal, the shipped manifest written after the verification, and
 * none of the source's surroundings — the installer marker, the
 * uninstaller, the updater's scratch, the data root, logs, a prior copy;
 * the claim stays held for the composition's continuation) and WHAT IS
 * REFUSED (an unverifiable source — no shipped manifest, a resource
 * replaced from another build, a quarantined executable; a target held by
 * another operation or by this operation's own later material; the
 * coordination's boundaries — the restore hold, a self-update, a second
 * movement in this process; a staged tree that does not verify; a
 * streamed entry that disagrees with the verified inventory; the loud
 * input validations).
 *
 * mkdtemp `vt-portable-` roots; no manual rm (the test:file wrapper's
 * private TEMP root is swept on exit). The process-global guards (the
 * restore hold, the composition's own) reset in `afterAll`. No env
 * mutations, no sleeps — the admission's same-tick observability is the
 * copy operation test's own deterministic pattern.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	getActivePortableComposition,
	stagePortableProgram,
	__resetPortableCompositionForTests,
	type PortableProgramInput,
	type PortableProgramRefused,
	type PortableProgramResult,
	type PortableProgramStaged,
	type ShippedProgramRefusal,
} from "../src/domain/data-directory/portable-package.js";
import { COPY_IN_PROGRESS } from "../src/domain/data-directory/copy-operation.js";
import { claimCopyOperation, COPY_OPERATION_DIR_PREFIX, readCopyJournal, recordCopyPhase, type CopyJournalRead } from "../src/domain/data-directory/copy-journal.js";
import {
	collectWindowsPayloadInventory,
	WINDOWS_EXECUTABLE_NAME,
	type WindowsPayloadInventory,
} from "../src/domain/data-directory/windows-payload-inventory.js";
import {
	readWindowsPayloadManifest,
	verifyShippedWindowsPayload as verifyProgramAgainstItsManifest,
	WINDOWS_PAYLOAD_MANIFEST_FILENAME,
	writeWindowsPayloadManifest,
	type WindowsPayloadManifestRead,
} from "../src/domain/data-directory/windows-payload-manifest.js";
import { beginRestorePreparation, __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";

const OPERATION = "33333333-3333-4333-8333-333333333333";
const OTHER_OPERATION = "44444444-4444-4444-8444-444444444444";

/** The drizzle journal's real shape (packages/db/drizzle/meta/_journal.json):
 *  every entry's `tag` names the `<tag>.sql` the migrator will apply. */
const JOURNAL_BYTES = `${JSON.stringify(
	{
		version: "7",
		dialect: "sqlite",
		entries: [
			{ idx: 0, version: "6", when: 1782435577546, tag: "0000_baseline", breakpoints: true },
			{ idx: 1, version: "6", when: 1782536341006, tag: "0001_preset_default_flag", breakpoints: true },
		],
	},
)}\n`;

/** One synthetic runnable Windows distribution — ASCII-only so a file's
 *  byte size is its string length and the totals pin exactly (the DS-9
 *  inventory test's own fixture, verbatim: the one distribution shape this
 *  family's tests already proved the inventory over). */
const PAYLOAD_FILES: Readonly<Record<string, string>> = {
	[WINDOWS_EXECUTABLE_NAME]: "synthetic-compiled-server-v1",
	"web/index.html": "<html>vibe tavern v1</html>",
	"web/assets/app-DLm4qz.js": "console.log('chunk v1');",
	"web/fonts/inter.woff2": "font-bytes-v1",
	"tokenizers/claude.json": "{\"name\":\"claude\"}",
	"tokenizers/qwen2.json": "{\"name\":\"qwen2\"}",
	"drizzle/meta/_journal.json": JOURNAL_BYTES,
	"drizzle/0000_baseline.sql": "CREATE TABLE baseline;",
	"drizzle/0001_preset_default_flag.sql": "ALTER TABLE presets ADD default_flag;",
	"prompts/summary-ai-prompt.md": "Summarize the scene. (v1)",
	"prompts/coauthor/base.md": "Coauthor base prompt (v1).",
	"prompts/experience-copilot/skills/scene.md": "Copilot scene skill (v1).",
};

/** What a real installation's folder holds BESIDE the payload — every name
 *  the enumeration must never see land in the package: the installer
 *  marker, the uninstaller, the updater's aside copy and pending marker,
 *  the data root with the fresh-install seed and a settled database, a
 *  log, a prior copy's stale executable. */
const SURROUNDING_FILES: Readonly<Record<string, string>> = {
	".vibe-tavern-install": "installed-by-inno-setup",
	"unins000.exe": "uninstaller-stub",
	"vibe-tavern.exe.old": "the updater's aside copy",
	".update-pending": "the updater's pending marker",
	"data/.vibe-tavern-fresh-install.json": "{\"kind\":\"vibe-tavern-fresh-install-seed\",\"formatVersion\":1}",
	"data/vibe-tavern.db": "a settled library's database",
	"logs/app.log": "a settled log line",
	"prior-copy/vibe-tavern.exe": "a prior copy's stale executable",
};

/** The inventory's fixed sort puts the baseline migration first — the
 *  hook-driven tests' named entry. */
const FIRST_ENTRY_PATH = "drizzle/0000_baseline.sql";

const PAYLOAD_TOTAL_BYTES = Object.values(PAYLOAD_FILES).reduce((sum, content) => sum + content.length, 0);
const PAYLOAD_ENTRY_COUNT = Object.keys(PAYLOAD_FILES).length;

async function writeFiles(dir: string, files: Readonly<Record<string, string>>): Promise<void> {
	for (const [relativePath, content] of Object.entries(files)) {
		const absolutePath = join(dir, ...relativePath.split("/"));
		await mkdir(dirname(absolutePath), { recursive: true });
		await Bun.write(absolutePath, content);
	}
}

/** One disposable local Windows installation — the payload plus its
 *  shipped manifest, written from the inventory that verified it (DS-9
 *  part 3's ship step, the build scripts' own discipline). */
async function buildProgramDir(files: Readonly<Record<string, string>>): Promise<string> {
	const programDir = await mkdtemp(join(tmpdir(), "vt-portable-program-"));
	await writeFiles(programDir, files);
	const collected = await collectWindowsPayloadInventory(programDir);
	if (collected.kind !== "ok") throw new Error(`fixture: the synthetic program must verify (${JSON.stringify(collected)})`);
	await writeWindowsPayloadManifest(programDir, collected);
	return programDir;
}

/** One disposable package target — the new dedicated directory under its
 *  own root, not yet existing (the preview's ordinary answer). */
async function freshPackageTarget(): Promise<{ root: string; target: string }> {
	const root = await mkdtemp(join(tmpdir(), "vt-portable-package-"));
	return { root, target: join(root, "VibeTavernPortable") };
}

async function pathExists(absolutePath: string): Promise<boolean> {
	return stat(absolutePath).then(
		() => true,
		() => false,
	);
}

function stagedOf(result: PortableProgramResult): PortableProgramStaged {
	if (result.status !== "staged") throw new Error(`expected a staged answer; got ${JSON.stringify(result)}`);
	return result;
}

function refusedOf(result: PortableProgramResult): PortableProgramRefused {
	if (result.status !== "refused") throw new Error(`expected a refusal; got ${JSON.stringify(result)}`);
	return result;
}

function journalOf(read: CopyJournalRead): Extract<CopyJournalRead, { status: "ok" }>["journal"] {
	if (read.status !== "ok") throw new Error(`expected an ok journal read; got ${JSON.stringify(read)}`);
	return read.journal;
}

function sourceOf(refused: PortableProgramRefused): ShippedProgramRefusal {
	if (refused.source === undefined) throw new Error(`expected the source's own refusal; got ${JSON.stringify(refused)}`);
	return refused.source;
}

function manifestOf(read: WindowsPayloadManifestRead): WindowsPayloadInventory {
	if (read.kind !== "ok") throw new Error(`expected an ok manifest read; got ${JSON.stringify(read)}`);
	return read.inventory;
}

function sha256Of(content: string): string {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(content);
	return hasher.digest("hex");
}

function programInput(programDir: string, target: string, overrides: Partial<PortableProgramInput> = {}): PortableProgramInput {
	return { programDir, target, operationId: OPERATION, ...overrides };
}

describe("the program staged — the package composed from the verified source", () => {
	it("stages exactly the verified inventory, byte-equal, manifest included — and none of the source's surroundings", async () => {
		const programDir = await buildProgramDir({ ...PAYLOAD_FILES, ...SURROUNDING_FILES });
		const { target } = await freshPackageTarget();

		const staged = stagedOf(await stagePortableProgram(programInput(programDir, target)));

		expect(staged.filesStaged).toBe(PAYLOAD_ENTRY_COUNT);
		expect(staged.bytesStaged).toBe(PAYLOAD_TOTAL_BYTES);
		expect(staged.target).toBe(target);
		// Every staged entry is the source's own bytes.
		for (const entry of staged.inventory.entries) {
			const stagedText = await Bun.file(join(staged.stagingDir, ...entry.path.split("/"))).text();
			expect(stagedText, entry.path).toBe(PAYLOAD_FILES[entry.path]);
		}
		// The top level is the distribution's shape: the four trees, the
		// executable and the shipped manifest — nothing else.
		expect((await readdir(staged.stagingDir)).sort()).toEqual([
			WINDOWS_PAYLOAD_MANIFEST_FILENAME,
			"drizzle",
			"prompts",
			"tokenizers",
			WINDOWS_EXECUTABLE_NAME,
			"web",
		]);
		// The manifest is the verified inventory, and the composed package
		// answers the shipped check in its own right — a distribution
		// checkable on another PC the same way this composition checked its
		// source.
		expect(manifestOf(await readWindowsPayloadManifest(staged.stagingDir)).entries).toEqual(staged.inventory.entries);
		const shippedCheck = await verifyProgramAgainstItsManifest(staged.stagingDir);
		expect(shippedCheck.kind).toBe("ok");
		// None of the source's surroundings land — the enumeration, never a
		// mirror of the folder.
		for (const surrounding of Object.keys(SURROUNDING_FILES)) {
			expect(await pathExists(join(staged.stagingDir, ...surrounding.split("/"))), surrounding).toBe(false);
		}
		// The claim stays HELD for the composition's continuation, and the
		// journal records the movement's boundary with its accounting.
		const journal = journalOf(await readCopyJournal(target));
		expect(journal.operationId).toBe(OPERATION);
		expect(journal.phase).toBe("program-staged");
		expect(journal.filesWalked).toBe(PAYLOAD_ENTRY_COUNT);
		expect(journal.walkedBytes).toBe(PAYLOAD_TOTAL_BYTES);
	});

	it("composes a target under a not-yet-existing parent — the claim creates the chain", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		const { root } = await freshPackageTarget();
		const target = join(root, "new", "deeper", "VibeTavernPortable");

		const staged = stagedOf(await stagePortableProgram(programInput(programDir, target)));
		expect(journalOf(await readCopyJournal(target)).phase).toBe("program-staged");
		expect(await pathExists(join(staged.stagingDir, WINDOWS_EXECUTABLE_NAME))).toBe(true);
	});

	it("re-claims its own journal at the claim phase, clears the interrupted staging and re-runs clean", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		const { target } = await freshPackageTarget();
		// An interrupted earlier run: its journal stands at `claimed`, and
		// its staging holds half-streamed litter.
		await claimCopyOperation(target, { operationId: OPERATION });
		const staging = join(dirname(target), `${COPY_OPERATION_DIR_PREFIX}VibeTavernPortable`, "staging");
		await mkdir(join(staging, "web", "assets"), { recursive: true });
		await Bun.write(join(staging, "web", "assets", "app-DLm4qz.js"), "half-streamed litter");

		const staged = stagedOf(await stagePortableProgram(programInput(programDir, target)));

		// The litter is gone (positively identified operation-owned
		// material), and the re-run's tree verifies.
		expect(await pathExists(join(staged.stagingDir, "web", "assets", "app-DLm4qz.js"))).toBe(true);
		expect(await Bun.file(join(staged.stagingDir, "web", "assets", "app-DLm4qz.js")).text()).toBe(PAYLOAD_FILES["web/assets/app-DLm4qz.js"]);
	});
});

describe("what is refused — the source", () => {
	it("refuses a source with no shipped manifest — an unverifiable program never composes", async () => {
		const programDir = await mkdtemp(join(tmpdir(), "vt-portable-program-"));
		await writeFiles(programDir, PAYLOAD_FILES);
		const { target } = await freshPackageTarget();

		const refused = refusedOf(await stagePortableProgram(programInput(programDir, target)));

		expect(refused.reason).toBe("source_program_refused");
		expect(sourceOf(refused).reason).toBe("payload_manifest_missing");
		// Nothing was claimed or staged, and the process guard is clear.
		expect(await readCopyJournal(target)).toMatchObject({ status: "missing" });
		expect(getActivePortableComposition()).toBeNull();
	});

	it("refuses a source whose resource was replaced from another build, the offender's digests carried", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		await Bun.write(join(programDir, "web", "assets", "app-DLm4qz.js"), "bytes from another build");
		const { target } = await freshPackageTarget();

		const refused = refusedOf(await stagePortableProgram(programInput(programDir, target)));

		expect(refused.reason).toBe("source_program_refused");
		const source = sourceOf(refused);
		if (source.reason !== "mixed_version_payload") throw new Error(`expected a mixed-version refusal; got ${JSON.stringify(source)}`);
		expect(source.offenders[0]?.path).toBe("web/assets/app-DLm4qz.js");
		expect(source.offenders[0]?.expectedSha256).toBe(sha256Of(PAYLOAD_FILES["web/assets/app-DLm4qz.js"] ?? ""));
		expect(source.offenders[0]?.actualSha256).toBe(sha256Of("bytes from another build"));
		expect(await readCopyJournal(target)).toMatchObject({ status: "missing" });
	});

	it("refuses a source whose executable left — the offender named", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		await rm(join(programDir, WINDOWS_EXECUTABLE_NAME));
		const { target } = await freshPackageTarget();

		const refused = refusedOf(await stagePortableProgram(programInput(programDir, target)));

		expect(refused.reason).toBe("source_program_refused");
		const source = sourceOf(refused);
		if (source.reason !== "partial_payload") throw new Error(`expected a partial refusal; got ${JSON.stringify(source)}`);
		expect(source.offenders[0]?.path).toBe(WINDOWS_EXECUTABLE_NAME);
		expect(await readCopyJournal(target)).toMatchObject({ status: "missing" });
	});
});

describe("what is refused — the reservation", () => {
	it("refuses a target held by another operation, with the holder's facts", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		const { target } = await freshPackageTarget();
		await claimCopyOperation(target, { operationId: OTHER_OPERATION });

		const refused = refusedOf(await stagePortableProgram(programInput(programDir, target)));

		expect(refused.reason).toBe("target_reserved");
		expect(refused.holderOperationId).toBe(OTHER_OPERATION);
		// The holder's journal stands untouched.
		expect(journalOf(await readCopyJournal(target)).operationId).toBe(OTHER_OPERATION);
	});

	it("refuses an OCCUPIED target at the entry — before any byte of the program is staged (DS-7b)", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		const { target } = await freshPackageTarget();
		// The folder filled between the preview and the confirm: another
		// user's material stands in the package directory.
		await mkdir(target, { recursive: true });
		await Bun.write(join(target, "a-foreign-file.txt"), "another user's material");
		const staged: string[] = [];
		const refused = refusedOf(await stagePortableProgram(programInput(programDir, target, {
			onProgramFileStaged: async (relativePath) => {
				staged.push(relativePath);
			},
		})));

		expect(refused.reason).toBe("target_occupied");
		// Not one program entry moved: the stream never fired — the refusal
		// answered before the staging began, with the publication's own
		// code.
		expect(staged).toEqual([]);
		// The foreign contents stand exactly as planted, and the fresh
		// claim released — nothing durable beside them.
		expect(await Bun.file(join(target, "a-foreign-file.txt")).text()).toBe("another user's material");
		expect(await readCopyJournal(target)).toMatchObject({ status: "missing" });
	});

	it("refuses a re-run over this operation's own later material — the resume is the recovery's", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		const { target } = await freshPackageTarget();
		await claimCopyOperation(target, { operationId: OPERATION });
		await recordCopyPhase(target, OPERATION, { phase: "snapshotted" });

		const refused = refusedOf(await stagePortableProgram(programInput(programDir, target)));

		expect(refused.reason).toBe("target_reserved");
		// The journal the earlier run left stands exactly as it was.
		const journal = journalOf(await readCopyJournal(target));
		expect(journal.operationId).toBe(OPERATION);
		expect(journal.phase).toBe("snapshotted");
	});

	it("refuses a re-run over a published package — never a second copy over a published one", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		const { target } = await freshPackageTarget();
		await claimCopyOperation(target, { operationId: OPERATION });
		await recordCopyPhase(target, OPERATION, { phase: "published", publishedAt: "2026-12-26T12:00:00.000Z" });

		const refused = refusedOf(await stagePortableProgram(programInput(programDir, target)));

		expect(refused.reason).toBe("target_reserved");
		expect(journalOf(await readCopyJournal(target)).phase).toBe("published");
	});
});

describe("what is refused — the coordination", () => {
	it("refuses while the restore hold is active, carrying the hold's state", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		const { target } = await freshPackageTarget();
		beginRestorePreparation();

		const refused = refusedOf(await stagePortableProgram(programInput(programDir, target)));

		expect(refused.reason).toBe("restore_hold_active");
		expect(refused.holdState).toBe("preparing");
		__resetRestoreHoldForTests();
	});

	it("refuses while a self-update is in flight", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		const { target } = await freshPackageTarget();

		const refused = refusedOf(await stagePortableProgram(programInput(programDir, target, { updateInFlight: () => true })));

		expect(refused.reason).toBe("update_in_progress");
		expect(await readCopyJournal(target)).toMatchObject({ status: "missing" });
	});

	it("refuses a second movement while the first runs — deterministically, from the same tick", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		const firstWorld = await freshPackageTarget();
		const secondWorld = await freshPackageTarget();
		let nestedAnswer: PortableProgramResult | null = null;

		const first = stagePortableProgram({
			programDir,
			target: firstWorld.target,
			operationId: OPERATION,
			onProgramFileStaged: async (relativePath) => {
				if (relativePath !== FIRST_ENTRY_PATH) return;
				expect(getActivePortableComposition()?.operationId).toBe(OPERATION);
				nestedAnswer = await stagePortableProgram(programInput(programDir, secondWorld.target, { operationId: OTHER_OPERATION }));
			},
		});
		// The admission and the active-set are one synchronous block: the
		// first movement is already the process's composition before its
		// first await, with no sleep needed to observe it.
		expect(getActivePortableComposition()?.operationId).toBe(OPERATION);

		const firstResult = await first;
		expect(stagedOf(firstResult).status).toBe("staged");
		if (nestedAnswer === null) throw new Error("the nested movement never answered");
		const nested = refusedOf(nestedAnswer);
		expect(nested.reason).toBe(COPY_IN_PROGRESS);
		// The refused movement touched nothing of its own.
		expect(await readCopyJournal(secondWorld.target)).toMatchObject({ status: "missing" });
		// The first movement's completion clears the per-movement guard: the
		// composition's durable state is the held journal, never the process.
		expect(getActivePortableComposition()).toBeNull();
	});
});

describe("what is refused — the staged tree and the stream", () => {
	it("refuses a staged file whose bytes do not verify, both digests carried, and releases its own material", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		const { target } = await freshPackageTarget();

		const refused = refusedOf(await stagePortableProgram(programInput(programDir, target, {
			onProgramFileStaged: async (relativePath, stagedPath) => {
				if (relativePath !== FIRST_ENTRY_PATH) return;
				await Bun.write(stagedPath, "torn staged bytes");
			},
		})));

		expect(refused.reason).toBe("staged_program_mismatch");
		if (refused.verification === undefined) throw new Error(`expected the staged tree's own refusal; got ${JSON.stringify(refused)}`);
		if (refused.verification.reason !== "mixed_version_payload") {
			throw new Error(`expected a mixed-version refusal; got ${JSON.stringify(refused.verification)}`);
		}
		expect(refused.verification.offenders[0]?.path).toBe(FIRST_ENTRY_PATH);
		expect(refused.verification.offenders[0]?.expectedSha256).toBe(sha256Of(PAYLOAD_FILES[FIRST_ENTRY_PATH] ?? ""));
		expect(refused.verification.offenders[0]?.actualSha256).toBe(sha256Of("torn staged bytes"));
		// This run's fresh claim is released — the target is free again.
		expect(await readCopyJournal(target)).toMatchObject({ status: "missing" });
	});

	it("refuses a staged file that vanished — the partial family, the entry named", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		const { target } = await freshPackageTarget();

		const refused = refusedOf(await stagePortableProgram(programInput(programDir, target, {
			onProgramFileStaged: async (relativePath, stagedPath) => {
				if (relativePath !== FIRST_ENTRY_PATH) return;
				await rm(stagedPath, { force: true });
			},
		})));

		expect(refused.reason).toBe("staged_program_mismatch");
		if (refused.verification === undefined) throw new Error(`expected the staged tree's own refusal; got ${JSON.stringify(refused)}`);
		if (refused.verification.reason !== "partial_payload") {
			throw new Error(`expected a partial refusal; got ${JSON.stringify(refused.verification)}`);
		}
		expect(refused.verification.offenders.some((offender) => offender.path === FIRST_ENTRY_PATH)).toBe(true);
	});

	it("refuses a streamed entry that disagrees with the verified inventory, the file named", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		const { target } = await freshPackageTarget();

		const refused = refusedOf(await stagePortableProgram(programInput(programDir, target, {
			streamFile: async () => ({ size: "swapped bytes".length, sha256: sha256Of("swapped bytes") }),
		})));

		expect(refused.reason).toBe("source_program_changed");
		expect(refused.path).toBe(FIRST_ENTRY_PATH);
		expect(await readCopyJournal(target)).toMatchObject({ status: "missing" });
	});
});

describe("the loud input validations", () => {
	it("refuses relative inputs loudly — a CWD-anchored composition is the ambiguity the plan forbids", async () => {
		const programDir = await buildProgramDir(PAYLOAD_FILES);
		const { target } = await freshPackageTarget();

		let thrown: unknown;
		try {
			await stagePortableProgram(programInput("relative/program", target));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);

		thrown = undefined;
		try {
			await stagePortableProgram(programInput(programDir, "relative/target"));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
	});
});

afterAll(() => {
	__resetRestoreHoldForTests();
	__resetPortableCompositionForTests();
});
