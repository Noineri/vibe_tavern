/**
 * DS-10 part 3 — the portable package composition's publication movement
 * (`domain/data-directory/portable-package.ts`, `publishPortablePackage`):
 * the combined verification of the WHOLE staged tree, then the rename into
 * the target — the composition's completion, the plan's own sentence
 * "publish the package only after the combined verification succeeds".
 *
 * WHY ITS OWN FILE: the part-1 test (data-directory-portable-package.test.ts)
 * would pass the 800-line cap with these tests in it — the size gate's one
 * remedy is extraction, never compression, so the publication's tests land
 * here, beside the family's per-movement files (portable-package = the
 * program movement, portable-data = the library half, this file = the
 * publication).
 *
 * Pins the plan's line and the ask's two: WHAT LANDS (the whole staged
 * tree renamed into the target — the distribution, the package's own data
 * and its own selection record; the answer finishes with the launch
 * location's facts — the target path, the program name — and the
 * independent-copy explanation's stable fact codes, each standing for one
 * owner-agreed sentence in wave 4's ui-texts.json, never the sentence
 * itself; the operation directory released behind the published package),
 * A FAILED VERIFICATION LEAVES NOTHING PUBLISHED (each half's
 * failure — the program against the staging's own manifest, the snapshot
 * against the journal's recorded digest, the selection read back — refuses
 * with the target path absent and the journal kept at its `data-staged`
 * boundary for the retry), WHAT IS REFUSED (the occupied target —
 * foreign contents never replaced, the retry after it is cleared
 * publishes; the entry guard's every state; the coordination's
 * boundaries), and THE SOURCE STAYS (its own record byte-unchanged
 * through the whole composition — the plan's line 116: the source stays
 * on its current library with no pending switch, also when the new copy
 * is created by a ZIP installation already using an external path).
 *
 * The program fixture is the part-1 test's own shape, verbatim, and the
 * source library is the data movement test's plantSource shape, verbatim
 * (the copy family's discipline: the one distribution shape the inventory
 * tests proved and the one source-library shape the copy operation test
 * proved). mkdtemp `vt-portable-` roots; the process-global guards (the
 * restore hold, the composition's own) reset in `afterAll`; no env
 * mutations, no sleeps — the admission's same-tick observability is the
 * family's own deterministic pattern.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDb, type AppDb } from "@vibe-tavern/db";
import {
	getActivePortableComposition,
	publishPortablePackage,
	stagePortableProgram,
	__resetPortableCompositionForTests,
	type PortablePackagePublished,
	type PortablePublicationInput,
	type PortablePublicationRefused,
	type PortablePublicationResult,
} from "../src/domain/data-directory/portable-package.js";
import { stagePortableData } from "../src/domain/data-directory/portable-package-data.js";
import { COPY_IN_PROGRESS } from "../src/domain/data-directory/copy-operation.js";
import { claimCopyOperation, COPY_OPERATION_DIR_PREFIX, readCopyJournal, recordCopyPhase, type CopyJournalRead } from "../src/domain/data-directory/copy-journal.js";
import { collectWindowsPayloadInventory, WINDOWS_EXECUTABLE_NAME } from "../src/domain/data-directory/windows-payload-inventory.js";
import {
	verifyShippedWindowsPayload as verifyProgramAgainstItsManifest,
	WINDOWS_PAYLOAD_MANIFEST_FILENAME,
	writeWindowsPayloadManifest,
} from "../src/domain/data-directory/windows-payload-manifest.js";
import { beginRestorePreparation, __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { confirmInitialSelection, identityForLibraryToken, readLocationSelection } from "../src/server/data-directory/selection-store.js";
import { LIBRARY_STAMP_FILENAME, writeLibraryStamp } from "../src/server/data-directory/library-stamp.js";
import { ZIP_SETTINGS_FILENAME } from "../src/server/data-directory/location-policy.js";

const OPERATION = "33333333-3333-4333-8333-333333333333";
const OTHER_OPERATION = "44444444-4444-4444-8444-444444444444";
const SOURCE_TOKEN = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

/** The drizzle journal's real shape (packages/db/drizzle/meta/_journal.json):
 *  every entry's `tag` names the `<tag>.sql` the migrator will apply — the
 *  part-1 test's fixture, verbatim. */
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

/** One synthetic runnable Windows distribution — the part-1 test's fixture,
 *  verbatim (the DS-9 inventory test's own shape). */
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

const openDbs: AppDb[] = [];

async function writeFiles(dir: string, files: Readonly<Record<string, string>>): Promise<void> {
	for (const [relativePath, content] of Object.entries(files)) {
		const absolutePath = join(dir, ...relativePath.split("/"));
		await mkdir(dirname(absolutePath), { recursive: true });
		await Bun.write(absolutePath, content);
	}
}

/** One disposable local Windows installation — the part-1 fixture, verbatim:
 *  the payload plus the manifest written from the inventory that verified it. */
async function buildProgramDir(files: Readonly<Record<string, string>>): Promise<string> {
	const programDir = await mkdtemp(join(tmpdir(), "vt-portable-program-"));
	await writeFiles(programDir, files);
	const collected = await collectWindowsPayloadInventory(programDir);
	if (collected.kind !== "ok") throw new Error(`fixture: the synthetic program must verify (${JSON.stringify(collected)})`);
	await writeWindowsPayloadManifest(programDir, collected);
	return programDir;
}

/** The synthetic source library — the data movement test's plantSource shape,
 *  verbatim (the copy family's discipline: the one source-library shape the
 *  copy operation test proved, so the publication's compositions run over
 *  the same real VT database the family always staged). */
async function plantSource(root: string): Promise<{ sourceDataDir: string; liveDbPath: string }> {
	const sourceDataDir = join(root, "source-data");
	await mkdir(join(sourceDataDir, "assets"), { recursive: true });
	await mkdir(join(sourceDataDir, "logs"), { recursive: true });
	await mkdir(join(sourceDataDir, "models", "cache"), { recursive: true });
	await mkdir(join(sourceDataDir, "local-provider-auth"), { recursive: true });
	const db = await createDb(join(sourceDataDir, "vibe-tavern.db"));
	openDbs.push(db);
	db.$client.run("INSERT INTO characters (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)", [
		"char-fixture",
		"Fixture Character",
		"2026-12-01T00:00:00.000Z",
		"2026-12-01T00:00:00.000Z",
	]);
	// One helper pairing with its profile binding — the portable
	// disconnect's real cargo (copy-credential-policy's rows).
	db.$client.run(
		"INSERT INTO provider_profiles (id, name, provider_preset, endpoint, api_key, oauth_account_id, oauth_link_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		["prov-fixture", "Fixture Provider", "openrouter", "https://example.invalid", "sk-fixture-key", "reg-fixture", "link-fixture", "2026-12-02T00:00:00.000Z", "2026-12-02T00:00:00.000Z"],
	);
	db.$client.run(
		"INSERT INTO provider_oauth_registrations (id, issuer, subject, client_id, display_label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		["reg-fixture", "https://issuer.invalid", "subject-fixture", "client-fixture", "Fixture account", "2026-12-02T00:00:00.000Z", "2026-12-02T00:00:00.000Z"],
	);
	db.$client.run(
		"INSERT INTO provider_oauth_links (id, alias, remote_instance_id, local_account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		["link-fixture", "phone", "remote-instance-fixture", "reg-fixture", "2026-12-02T00:00:00.000Z", "2026-12-02T00:00:00.000Z"],
	);
	await writeFile(join(sourceDataDir, "assets", "portrait.png"), "portrait-bytes");
	await writeFile(join(sourceDataDir, "logs", "app.log"), "log-line\n");
	await writeFile(join(sourceDataDir, "models", "cache", "model.bin"), "cache-bytes");
	await writeFile(join(sourceDataDir, "local-provider-auth", "vault.json"), "{\"synthetic\":true}");
	await writeFile(join(sourceDataDir, "mobile-access.json"), "{\"token\":\"synthetic\"}");
	// The seed is a package marker — never library content, never copied.
	await writeFile(join(sourceDataDir, ".vibe-tavern-fresh-install.json"), "{\"seed\":true}");
	await mkdir(join(sourceDataDir, "themes-target"));
	await symlink(join(sourceDataDir, "themes-target"), join(sourceDataDir, "themes-link"), process.platform === "win32" ? "junction" : "dir");
	await writeLibraryStamp(sourceDataDir, SOURCE_TOKEN);
	return { sourceDataDir, liveDbPath: join(sourceDataDir, "vibe-tavern.db") };
}

interface CompositionWorld {
	readonly root: string;
	readonly sourceDataDir: string;
	readonly liveDbPath: string;
	readonly programDir: string;
	readonly target: string;
}

async function freshCompositionWorld(): Promise<CompositionWorld> {
	const root = await mkdtemp(join(tmpdir(), "vt-portable-publish-"));
	const programDir = await buildProgramDir(PAYLOAD_FILES);
	const source = await plantSource(root);
	return { root, programDir, target: join(root, "VibeTavernPortable"), ...source };
}

/** The composition's ordinary prefix — both staging movements answered, the
 *  claim held for the publication. */
async function stageProgramThenData(world: CompositionWorld): Promise<{ readonly stagingDir: string; readonly dataDir: string }> {
	const program = await stagePortableProgram({ programDir: world.programDir, target: world.target, operationId: OPERATION });
	if (program.status !== "staged") throw new Error(`fixture: the program movement must answer staged; got ${JSON.stringify(program)}`);
	const data = await stagePortableData({ sourceDataDir: world.sourceDataDir, liveDbPath: world.liveDbPath, target: world.target, operationId: OPERATION });
	if (data.status !== "staged") throw new Error(`fixture: the data movement must answer staged; got ${JSON.stringify(data)}`);
	return { stagingDir: program.stagingDir, dataDir: data.dataDir };
}

function publishInputFor(target: string, overrides: Partial<PortablePublicationInput> = {}): PortablePublicationInput {
	return { target, operationId: OPERATION, ...overrides };
}

async function pathExists(absolutePath: string): Promise<boolean> {
	return stat(absolutePath).then(
		() => true,
		() => false,
	);
}

function publishedOf(result: PortablePublicationResult): PortablePackagePublished {
	if (result.status !== "published") throw new Error(`expected a published answer; got ${JSON.stringify(result)}`);
	return result;
}

function refusedPublicationOf(result: PortablePublicationResult): PortablePublicationRefused {
	if (result.status !== "refused") throw new Error(`expected a publication refusal; got ${JSON.stringify(result)}`);
	return result;
}

function journalOf(read: CopyJournalRead): Extract<CopyJournalRead, { status: "ok" }>["journal"] {
	if (read.status !== "ok") throw new Error(`expected an ok journal read; got ${JSON.stringify(read)}`);
	return read.journal;
}

describe("the publication — the composed package verified whole, then renamed", () => {
	it("publishes the whole package with the launch location's facts, and releases the operation directory", async () => {
		const world = await freshCompositionWorld();
		await stageProgramThenData(world);

		const published = publishedOf(await publishPortablePackage(publishInputFor(world.target)));

		// The answer finishes with the launch location (the plan's line):
		// the package directory, the program the user launches, the
		// package's own data directory and the carried library's identity.
		expect(published.target).toBe(world.target);
		expect(published.dataDir).toBe(join(world.target, "data"));
		expect(published.programName).toBe(WINDOWS_EXECUTABLE_NAME);
		expect(published.identity.libraryToken).toBe(SOURCE_TOKEN);
		expect(Number.isNaN(Date.parse(published.publishedAt))).toBe(false);
		// The answer finishes with the independent-copy explanation's fact
		// codes (the plan's line 117) — each code stands for one sentence the
		// owner agreed, wave 4's ui-texts.json: the private material
		// (settings_data_portable_private) and the independence of
		// subsequent edits (settings_data_portable_independent). The answer
		// carries the codes, never the sentences.
		expect([...published.explanation]).toEqual(["contains_private_chats_and_api_keys", "subsequent_edits_independent"]);
		// The target holds the whole composed package: the distribution, the
		// package's own data and its own selection record.
		expect((await readdir(world.target)).sort()).toEqual(
			[WINDOWS_PAYLOAD_MANIFEST_FILENAME, ZIP_SETTINGS_FILENAME, "data", "drizzle", "prompts", "tokenizers", WINDOWS_EXECUTABLE_NAME, "web"].sort(),
		);
		expect(await Bun.file(join(world.target, WINDOWS_EXECUTABLE_NAME)).text()).toBe(PAYLOAD_FILES[WINDOWS_EXECUTABLE_NAME] ?? "");
		expect(await Bun.file(join(world.target, "data", "assets", "portrait.png")).text()).toBe("portrait-bytes");
		expect(await pathExists(join(world.target, "data", LIBRARY_STAMP_FILENAME))).toBe(true);
		// The package answers the shipped check in its own right — a
		// distribution another PC verifies the same way this composition
		// verified its source.
		expect((await verifyProgramAgainstItsManifest(world.target)).kind).toBe("ok");
		// The carried library opens from the record: completed, naming the
		// PUBLISHED package's own data directory, the source's token.
		const read = await readLocationSelection(join(world.target, ZIP_SETTINGS_FILENAME));
		if (read.status !== "ok") throw new Error(`expected the package's selection to read ok; got ${JSON.stringify(read)}`);
		expect(read.record.completedInitialization).toBe(true);
		expect(read.record.activeLocation).toBe(join(world.target, "data"));
		expect(read.record.activeIdentity.libraryToken).toBe(SOURCE_TOKEN);
		expect(read.record.pendingChoice).toBeNull();
		// The published package is its own record: the operation directory
		// beside the target is released whole.
		expect(await pathExists(join(dirname(world.target), `${COPY_OPERATION_DIR_PREFIX}VibeTavernPortable`))).toBe(false);
		expect(await readCopyJournal(world.target)).toMatchObject({ status: "missing" });
	});

	it("a failed verification leaves nothing published — a staged program file torn after the movements", async () => {
		const world = await freshCompositionWorld();
		const { stagingDir } = await stageProgramThenData(world);
		await Bun.write(join(stagingDir, "web", "assets", "app-DLm4qz.js"), "torn staged bytes");

		const refused = refusedPublicationOf(await publishPortablePackage(publishInputFor(world.target)));

		expect(refused.reason).toBe("staged_program_mismatch");
		if (refused.verification === undefined || refused.verification.reason !== "mixed_version_payload") {
			throw new Error(`expected the shipped check's mixed-version refusal; got ${JSON.stringify(refused.verification)}`);
		}
		expect(refused.verification.offenders[0]?.path).toBe("web/assets/app-DLm4qz.js");
		// The ask's pin: NOTHING published — the target path does not stand,
		// and the journal keeps the composition's boundary for the retry.
		expect(await pathExists(world.target)).toBe(false);
		expect(journalOf(await readCopyJournal(world.target)).phase).toBe("data-staged");
	});

	it("a failed verification leaves nothing published — the staged snapshot's bytes changed after the boundary", async () => {
		const world = await freshCompositionWorld();
		const { stagingDir } = await stageProgramThenData(world);
		await Bun.write(join(stagingDir, "data", "vibe-tavern.db"), "torn snapshot bytes");

		const refused = refusedPublicationOf(await publishPortablePackage(publishInputFor(world.target)));

		expect(refused.reason).toBe("staged_content_mismatch");
		expect(refused.path).toBe("vibe-tavern.db");
		expect(await pathExists(world.target)).toBe(false);
		expect(journalOf(await readCopyJournal(world.target)).phase).toBe("data-staged");
	});

	it("a failed verification leaves nothing published — the staged selection record vanished", async () => {
		const world = await freshCompositionWorld();
		const { stagingDir } = await stageProgramThenData(world);
		await rm(join(stagingDir, ZIP_SETTINGS_FILENAME), { force: true });

		const refused = refusedPublicationOf(await publishPortablePackage(publishInputFor(world.target)));

		expect(refused.reason).toBe("staged_selection_mismatch");
		expect(await pathExists(world.target)).toBe(false);
		expect(journalOf(await readCopyJournal(world.target)).phase).toBe("data-staged");
	});

	it("the occupied-target refusal — foreign contents never replaced, and the retry publishes once cleared", async () => {
		const world = await freshCompositionWorld();
		await stageProgramThenData(world);
		await mkdir(world.target, { recursive: true });
		await Bun.write(join(world.target, "a-foreign-file.txt"), "another user's material");

		const refused = refusedPublicationOf(await publishPortablePackage(publishInputFor(world.target)));

		expect(refused.reason).toBe("target_occupied");
		// The foreign contents stand untouched — nothing of the staging
		// landed beside them.
		expect(await Bun.file(join(world.target, "a-foreign-file.txt")).text()).toBe("another user's material");
		expect((await readdir(world.target)).sort()).toEqual(["a-foreign-file.txt"]);
		expect(journalOf(await readCopyJournal(world.target)).phase).toBe("data-staged");
		// The way forward: the folder cleared, the retry re-enters at the
		// movement's own boundary and publishes.
		await rm(join(world.target, "a-foreign-file.txt"));
		const published = publishedOf(await publishPortablePackage(publishInputFor(world.target)));
		expect(published.target).toBe(world.target);
		expect(await pathExists(join(world.target, WINDOWS_EXECUTABLE_NAME))).toBe(true);
	});

	it("an empty existing target is cleared and the package lands in it — the preview's ordinary answer", async () => {
		const world = await freshCompositionWorld();
		await stageProgramThenData(world);
		await mkdir(world.target, { recursive: true });

		const published = publishedOf(await publishPortablePackage(publishInputFor(world.target)));

		expect(published.status).toBe("published");
		expect(await pathExists(join(world.target, WINDOWS_EXECUTABLE_NAME))).toBe(true);
	});

	it("the source's own record is byte-unchanged through the whole composition — also when it names an external path", async () => {
		const world = await freshCompositionWorld();
		// A ZIP installation already using an EXTERNAL path: its record
		// lives at its own settings location and names a library outside
		// the program folder (the data movement's pin, verbatim — here the
		// composition runs past it, through the publication, to the copy's
		// completion).
		const sourceSettings = join(world.root, "source-settings", "location.json");
		const externalLibrary = join(world.root, "external-library");
		await confirmInitialSelection(sourceSettings, {
			activeLocation: externalLibrary,
			activeIdentity: identityForLibraryToken(SOURCE_TOKEN),
		});
		const before = await Bun.file(sourceSettings).text();

		await stageProgramThenData(world);
		await publishPortablePackage(publishInputFor(world.target));

		// The source stays on its current library with no pending switch
		// (the plan's line 116): the record still names the external path,
		// byte-unchanged, and no pending choice was staged into it.
		expect(await Bun.file(sourceSettings).text()).toBe(before);
		const read = await readLocationSelection(sourceSettings);
		if (read.status !== "ok") throw new Error(`expected the source's record to read ok; got ${JSON.stringify(read)}`);
		expect(read.record.activeLocation).toBe(externalLibrary);
		expect(read.record.pendingChoice).toBeNull();
	});
});

describe("what is refused — the publication's boundary", () => {
	it("refuses a target whose composition never answered — the journal does not stand", async () => {
		const world = await freshCompositionWorld();

		const refused = refusedPublicationOf(await publishPortablePackage(publishInputFor(world.target)));

		expect(refused.reason).toBe("data_not_staged");
		expect(await readCopyJournal(world.target)).toMatchObject({ status: "missing" });
		expect(getActivePortableComposition()).toBeNull();
	});

	it("refuses a foreign operation's journal, with the holder's facts", async () => {
		const world = await freshCompositionWorld();
		await stageProgramThenData(world);
		// A second installation claimed the same package directory between
		// the movements and this publication.
		const foreign = await mkdtemp(join(tmpdir(), "vt-portable-publish-"));
		const foreignTarget = join(foreign, "VibeTavernPortable");
		await claimCopyOperation(foreignTarget, { operationId: OTHER_OPERATION });

		const refused = refusedPublicationOf(await publishPortablePackage(publishInputFor(foreignTarget)));

		expect(refused.reason).toBe("target_reserved");
		expect(refused.holderOperationId).toBe(OTHER_OPERATION);
		expect(journalOf(await readCopyJournal(foreignTarget)).operationId).toBe(OTHER_OPERATION);
	});

	it("refuses a re-run over any other phase — the resume is the recovery's", async () => {
		for (const phase of ["program-staged", "published"] as const) {
			const world = await freshCompositionWorld();
			await claimCopyOperation(world.target, { operationId: OPERATION });
			await recordCopyPhase(world.target, OPERATION, { phase });

			const refused = refusedPublicationOf(await publishPortablePackage(publishInputFor(world.target)));

			expect(refused.reason, phase).toBe("data_not_staged");
			expect(journalOf(await readCopyJournal(world.target)).phase, phase).toBe(phase);
		}
	});
});

describe("what is refused — the publication's coordination", () => {
	it("refuses while the restore hold is active, carrying the hold's state", async () => {
		const world = await freshCompositionWorld();
		await stageProgramThenData(world);
		beginRestorePreparation();

		const refused = refusedPublicationOf(await publishPortablePackage(publishInputFor(world.target)));

		expect(refused.reason).toBe("restore_hold_active");
		expect(refused.holdState).toBe("preparing");
		__resetRestoreHoldForTests();
	});

	it("refuses while a self-update is in flight", async () => {
		const world = await freshCompositionWorld();
		await stageProgramThenData(world);

		const refused = refusedPublicationOf(await publishPortablePackage(publishInputFor(world.target, { updateInFlight: () => true })));

		expect(refused.reason).toBe("update_in_progress");
	});

	it("refuses a second movement while the first runs — deterministically, from the same tick", async () => {
		const world = await freshCompositionWorld();
		await stageProgramThenData(world);
		const secondWorld = await freshCompositionWorld();
		await stageProgramThenData(secondWorld);

		const first = publishPortablePackage(publishInputFor(world.target));
		// The admission and the active-set are one synchronous block: the
		// first publication is already the process's composition before its
		// first await, with no sleep needed to observe it.
		expect(getActivePortableComposition()?.operationId).toBe(OPERATION);
		const nested = refusedPublicationOf(await publishPortablePackage(publishInputFor(secondWorld.target, { operationId: OTHER_OPERATION })));

		expect(nested.reason).toBe(COPY_IN_PROGRESS);
		// The refused publication touched nothing of its own.
		expect(await pathExists(secondWorld.target)).toBe(false);
		expect(journalOf(await readCopyJournal(secondWorld.target)).phase).toBe("data-staged");
		// The first publication's answer releases the per-movement guard.
		expect(publishedOf(await first).status).toBe("published");
		expect(getActivePortableComposition()).toBeNull();
	});
});

afterAll(async () => {
	for (const db of openDbs.splice(0)) db.$client.close();
	__resetRestoreHoldForTests();
	__resetPortableCompositionForTests();
});
