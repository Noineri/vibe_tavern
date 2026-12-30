/**
 * DS-10 part 2 — the portable package composition's data movement
 * (`domain/data-directory/portable-package-data.ts`): the library half
 * staged into the SAME tree the program movement holds — the copied data
 * with the portable exclusions, the package's own selection record, and
 * the journal's `data-staged` boundary.
 *
 * Pins the three: WHAT LANDS (the walked content, caches and stamp
 * byte-equal beside the self-contained DISCONNECTED snapshot — the VT API
 * keys ride, the OAuth pairings never do; the package's own selection
 * record completed and naming the copy's own `data/`, the carried-library
 * case a boot opens immediately even beside an unrelated AppData
 * library), WHAT NEVER LANDS (the vault, the mobile token, the seed — the
 * portable walk's own exclusions; the live database never as an ordinary
 * file), and WHAT IS REFUSED (a target whose journal is not this
 * operation's `program-staged` boundary — missing, foreign, the claim
 * phase, the movement's own answered phase; the coordination's
 * boundaries; an unhealthy snapshot; a file that changed mid-stream or
 * after it; a torn staged file; a newer build's unreadable stamp; the
 * loud input validations) — and the source's own record never moves (the
 * plan's line 116: the source stays on its current library, also when it
 * already uses an external path).
 *
 * The program fixture is the part-1 test's own shape, verbatim (the
 * family's discipline: the one verified distribution shape the inventory
 * tests already proved), and the source library is the copy operation
 * test's plantSource shape, verbatim. mkdtemp `vt-portable-` roots; the
 * process-global guards reset in `afterAll`; no env mutations, no
 * sleeps — the admission's same-tick observability is the family's own
 * deterministic pattern.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { createDb, type AppDb } from "@vibe-tavern/db";
import {
	getActivePortableComposition,
	stagePortableProgram,
	__resetPortableCompositionForTests,
} from "../src/domain/data-directory/portable-package.js";
import {
	stagePortableData,
	type PortableDataInput,
	type PortableDataRefused,
	type PortableDataResult,
	type PortableDataStaged,
} from "../src/domain/data-directory/portable-package-data.js";
import { COPY_IN_PROGRESS } from "../src/domain/data-directory/copy-operation.js";
import {
	claimCopyOperation,
	COPY_OPERATION_DIR_PREFIX,
	readCopyJournal,
	type CopyJournalRead,
} from "../src/domain/data-directory/copy-journal.js";
import {
	collectWindowsPayloadInventory,
	WINDOWS_EXECUTABLE_NAME,
} from "../src/domain/data-directory/windows-payload-inventory.js";
import {
	writeWindowsPayloadManifest,
} from "../src/domain/data-directory/windows-payload-manifest.js";
import { beginRestorePreparation, __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import {
	confirmInitialSelection,
	identityForLibraryToken,
	readLocationSelection,
} from "../src/server/data-directory/selection-store.js";
import {
	LIBRARY_STAMP_FILENAME,
	readLibraryStamp,
	writeLibraryStamp,
} from "../src/server/data-directory/library-stamp.js";
import { decideFirstUse } from "../src/server/data-directory/first-use.js";
import { ZIP_SETTINGS_FILENAME } from "../src/server/data-directory/location-policy.js";
import { getCurrentVersion } from "../src/server/updater.js";

const SOURCE_TOKEN = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OPERATION = "33333333-3333-4333-8333-333333333333";
const OTHER_OPERATION = "44444444-4444-4444-8444-444444444444";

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

/** The first travels file in the walk's per-directory sorted order — the
 *  stream-seam tests' named entry. */
const FIRST_TRAVELS_FILE = LIBRARY_STAMP_FILENAME;

const openDbs: AppDb[] = [];
afterAll(async () => {
	for (const db of openDbs.splice(0)) db.$client.close();
	__resetRestoreHoldForTests();
	__resetPortableCompositionForTests();
});

async function writeFiles(dir: string, files: Readonly<Record<string, string>>): Promise<void> {
	for (const [relativePath, content] of Object.entries(files)) {
		const absolutePath = join(dir, ...relativePath.split("/"));
		await mkdir(dirname(absolutePath), { recursive: true });
		await Bun.write(absolutePath, content);
	}
}

/** One disposable local Windows installation — the part-1 fixture: the
 *  payload plus the manifest written from the inventory that verified it. */
async function buildProgramDir(files: Readonly<Record<string, string>>): Promise<string> {
	const programDir = await mkdtemp(join(tmpdir(), "vt-portable-program-"));
	await writeFiles(programDir, files);
	const collected = await collectWindowsPayloadInventory(programDir);
	if (collected.kind !== "ok") throw new Error(`fixture: the synthetic program must verify (${JSON.stringify(collected)})`);
	await writeWindowsPayloadManifest(programDir, collected);
	return programDir;
}

/** The synthetic source library — the copy operation test's plantSource
 *  shape, verbatim, plus the mobile token: a real VT database with one
 *  character, a stamped identity, one helper pairing with its profile
 *  binding, content in the walk's three riding categories, the vault and
 *  the token the portable mode excludes, a package seed that never
 *  travels, and a junction that is recorded. */
async function plantSource(root: string): Promise<{ sourceDataDir: string; liveDbPath: string; db: AppDb }> {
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
	return { sourceDataDir, liveDbPath: join(sourceDataDir, "vibe-tavern.db"), db };
}

interface World {
	readonly root: string;
	readonly sourceDataDir: string;
	readonly liveDbPath: string;
	readonly programDir: string;
	readonly target: string;
}

async function freshWorld(): Promise<World> {
	const root = await mkdtemp(join(tmpdir(), "vt-portable-data-"));
	const programDir = await buildProgramDir(PAYLOAD_FILES);
	const source = await plantSource(root);
	return { root, programDir, target: join(root, "VibeTavernPortable"), ...source };
}

function dataInputFor(world: World, overrides: Partial<PortableDataInput> = {}): PortableDataInput {
	return {
		sourceDataDir: world.sourceDataDir,
		liveDbPath: world.liveDbPath,
		target: world.target,
		operationId: OPERATION,
		...overrides,
	};
}

/** The composition's ordinary prefix — part 1 answered, its claim held. */
async function stageProgram(world: World): Promise<void> {
	const staged = await stagePortableProgram({ programDir: world.programDir, target: world.target, operationId: OPERATION });
	if (staged.status !== "staged") throw new Error(`fixture: the program movement must answer staged; got ${JSON.stringify(staged)}`);
}

async function stageProgramThenData(world: World, overrides: Partial<PortableDataInput> = {}): Promise<PortableDataResult> {
	await stageProgram(world);
	return stagePortableData(dataInputFor(world, overrides));
}

async function pathExists(absolutePath: string): Promise<boolean> {
	return stat(absolutePath).then(
		() => true,
		() => false,
	);
}

function dataStagedOf(result: PortableDataResult): PortableDataStaged {
	if (result.status !== "staged") throw new Error(`expected a staged answer; got ${JSON.stringify(result)}`);
	return result;
}

function refusedOf(result: PortableDataResult): PortableDataRefused {
	if (result.status !== "refused") throw new Error(`expected a refusal; got ${JSON.stringify(result)}`);
	return result;
}

function journalOf(read: CopyJournalRead): Extract<CopyJournalRead, { status: "ok" }>["journal"] {
	if (read.status !== "ok") throw new Error(`expected an ok journal read; got ${JSON.stringify(read)}`);
	return read.journal;
}

function sha256Of(content: string): string {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(content);
	return hasher.digest("hex");
}

describe("the library half staged — the package's own data and selection", () => {
	it("stages the walked content and caches byte-equal beside the self-contained disconnected snapshot; the staged stamp is the movement's write — the source's token, this build's version", async () => {
		const world = await freshWorld();
		const staged = dataStagedOf(await stageProgramThenData(world));

		expect(staged.dataDir).toBe(join(dirname(world.target), `${COPY_OPERATION_DIR_PREFIX}VibeTavernPortable`, "staging", "data"));
		// The data files ride the walk, and every walked file is the source's
		// own bytes. The stamp rides too (library content — the walk's
		// accounting counts its source bytes), but the STAGED stamp bytes are
		// the movement's own write (DS-3b): the source's token and THIS
		// build's version — while the source's own stamp stays as it was.
		const stampText = await Bun.file(join(world.sourceDataDir, LIBRARY_STAMP_FILENAME)).text();
		for (const [sourceRelative, expected] of [
			["assets/portrait.png", "portrait-bytes"],
			["logs/app.log", "log-line\n"],
			["models/cache/model.bin", "cache-bytes"],
		] as const) {
			expect(await Bun.file(join(staged.dataDir, ...sourceRelative.split("/"))).text(), sourceRelative).toBe(expected);
		}
		const stagedStamp = await readLibraryStamp(staged.dataDir);
		expect(stagedStamp?.libraryToken).toBe(SOURCE_TOKEN);
		expect(stagedStamp?.appVersion).toBe(getCurrentVersion());
		expect(await Bun.file(join(world.sourceDataDir, LIBRARY_STAMP_FILENAME)).text()).toBe(stampText);
		expect(staged.filesCopied).toBe(4);
		expect(staged.bytesCopied).toBe("portrait-bytes".length + "log-line\n".length + "cache-bytes".length + stampText.length);
		// The junction is recorded, never followed.
		expect(staged.skipped.some((entry) => entry.path === "themes-link")).toBe(true);
		// The snapshot is self-contained and DISCONNECTED: the character and
		// the VT API key ride, the pairings and the profile's bindings never.
		expect(staged.disconnectedPairings).toEqual({ clearedRegistrations: 1, clearedLinks: 1, nulledProfileBindings: 1 });
		const snapshot = new Database(join(staged.dataDir, "vibe-tavern.db"));
		try {
			expect((snapshot.query("SELECT COUNT(*) AS count FROM characters").get() as { count: number }).count).toBe(1);
			const profile = snapshot.query("SELECT api_key, oauth_account_id, oauth_link_id FROM provider_profiles").get() as Record<string, string | null>;
			expect(profile["api_key"]).toBe("sk-fixture-key");
			expect(profile["oauth_account_id"]).toBeNull();
			expect(profile["oauth_link_id"]).toBeNull();
			expect((snapshot.query("SELECT COUNT(*) AS count FROM provider_oauth_registrations").get() as { count: number }).count).toBe(0);
			expect((snapshot.query("SELECT COUNT(*) AS count FROM provider_oauth_links").get() as { count: number }).count).toBe(0);
		} finally {
			snapshot.close();
		}
		expect(await pathExists(join(staged.dataDir, "vibe-tavern.db-wal"))).toBe(false);
		expect(await pathExists(join(staged.dataDir, "vibe-tavern.db-shm"))).toBe(false);
		// The journal records the movement's boundary with its accounting.
		const journal = journalOf(await readCopyJournal(world.target));
		expect(journal.phase).toBe("data-staged");
		expect(journal.filesWalked).toBe(4);
		expect(journal.walkedBytes).toBe(staged.bytesCopied);
		expect(journal.snapshotSha256).toMatch(/^[0-9a-f]{64}$/);
	});

	it("stages the package's own selection — completed, naming the copy's data, the carried library's identity", async () => {
		const world = await freshWorld();
		const staged = dataStagedOf(await stageProgramThenData(world));

		expect(staged.selectionPath).toBe(join(dirname(world.target), `${COPY_OPERATION_DIR_PREFIX}VibeTavernPortable`, "staging", ZIP_SETTINGS_FILENAME));
		const read = await readLocationSelection(staged.selectionPath);
		if (read.status !== "ok") throw new Error(`expected the package's selection to read ok; got ${JSON.stringify(read)}`);
		expect(read.record.completedInitialization).toBe(true);
		expect(read.record.activeLocation).toBe(join(world.target, "data"));
		expect(read.record.activeIdentity.libraryToken).toBe(SOURCE_TOKEN);
		expect(read.record.pendingChoice).toBeNull();
		expect(read.record.previousWorkingLocation).toBeNull();
		// The carried-library case (first-use rule 1): a boot decides
		// open-saved-selection even when the other PC's AppData holds a
		// library of its own — never borrowed, never a first-use question.
		const decision = decideFirstUse({
			read,
			seedPresent: false,
			legacyLibraryPresent: true,
			channelDefaultDataDir: join(world.target, "data"),
			osDefaultDataDir: join(world.root, "appdata-library"),
		});
		expect(decision.kind).toBe("open-saved-selection");
		if (decision.kind === "open-saved-selection") {
			expect(decision.dataDir).toBe(join(world.target, "data"));
		}
	});

	it("an unstamped source mints the copy's own identity — the source never gains a stamp", async () => {
		const world = await freshWorld();
		await rm(join(world.sourceDataDir, LIBRARY_STAMP_FILENAME), { force: true });

		const staged = dataStagedOf(await stageProgramThenData(world));

		expect(staged.identity.libraryToken).not.toBe(SOURCE_TOKEN);
		expect(readLibraryStamp(world.sourceDataDir)).resolves.toBeNull();
		const stagedStamp = await readLibraryStamp(staged.dataDir);
		if (stagedStamp === null) throw new Error("expected the minted stamp inside the staged tree");
		expect(stagedStamp.libraryToken).toBe(staged.identity.libraryToken);
		// The mint carries the running version (DS-3b).
		expect(stagedStamp.appVersion).toBe(getCurrentVersion());
		const read = await readLocationSelection(staged.selectionPath);
		if (read.status !== "ok") throw new Error(`expected the package's selection to read ok; got ${JSON.stringify(read)}`);
		expect(read.record.activeIdentity.libraryToken).toBe(staged.identity.libraryToken);
	});

	it("the portable exclusions hold: the vault, the mobile token and the seed never land", async () => {
		const world = await freshWorld();
		const staged = dataStagedOf(await stageProgramThenData(world));

		for (const excluded of ["local-provider-auth/vault.json", "mobile-access.json", ".vibe-tavern-fresh-install.json"]) {
			expect(await pathExists(join(staged.dataDir, ...excluded.split("/"))), excluded).toBe(false);
		}
		// The source keeps every one of them — the movement only reads it.
		for (const kept of ["local-provider-auth/vault.json", "mobile-access.json", ".vibe-tavern-fresh-install.json"]) {
			expect(await pathExists(join(world.sourceDataDir, ...kept.split("/"))), kept).toBe(true);
		}
	});

	it("the re-run over an interrupted movement clears the data subtree and re-runs clean", async () => {
		const world = await freshWorld();
		await stageProgram(world);
		const stagingData = join(dirname(world.target), `${COPY_OPERATION_DIR_PREFIX}VibeTavernPortable`, "staging", "data");
		await mkdir(join(stagingData, "assets"), { recursive: true });
		await Bun.write(join(stagingData, "assets", "portrait.png"), "half-streamed litter");

		const staged = dataStagedOf(await stagePortableData(dataInputFor(world)));

		expect(await Bun.file(join(staged.dataDir, "assets", "portrait.png")).text()).toBe("portrait-bytes");
		expect(journalOf(await readCopyJournal(world.target)).phase).toBe("data-staged");
	});
});

describe("what is refused — the composition's own boundary", () => {
	it("refuses a target whose journal never stood — the program movement has not answered", async () => {
		const world = await freshWorld();

		const refused = refusedOf(await stagePortableData(dataInputFor(world)));

		expect(refused.reason).toBe("program_not_staged");
		expect(await readCopyJournal(world.target)).toMatchObject({ status: "missing" });
		expect(getActivePortableComposition()).toBeNull();
	});

	it("refuses a target whose journal stands at the claim phase — the program movement never answered", async () => {
		const world = await freshWorld();
		await claimCopyOperation(world.target, { operationId: OPERATION });

		const refused = refusedOf(await stagePortableData(dataInputFor(world)));

		expect(refused.reason).toBe("program_not_staged");
	});

	it("refuses a foreign operation's journal, with the holder's facts", async () => {
		const world = await freshWorld();
		await claimCopyOperation(world.target, { operationId: OTHER_OPERATION });

		const refused = refusedOf(await stagePortableData(dataInputFor(world)));

		expect(refused.reason).toBe("target_reserved");
		expect(refused.holderOperationId).toBe(OTHER_OPERATION);
		expect(journalOf(await readCopyJournal(world.target)).operationId).toBe(OTHER_OPERATION);
	});

	it("refuses a re-run over its own answered boundary — the resume is the recovery's", async () => {
		const world = await freshWorld();
		await stageProgramThenData(world);

		const refused = refusedOf(await stagePortableData(dataInputFor(world)));

		expect(refused.reason).toBe("program_not_staged");
		expect(journalOf(await readCopyJournal(world.target)).phase).toBe("data-staged");
	});
});

describe("what is refused — the coordination", () => {
	it("refuses while the restore hold is active, carrying the hold's state", async () => {
		const world = await freshWorld();
		await stageProgram(world);
		beginRestorePreparation();

		const refused = refusedOf(await stagePortableData(dataInputFor(world)));

		expect(refused.reason).toBe("restore_hold_active");
		expect(refused.holdState).toBe("preparing");
		__resetRestoreHoldForTests();
	});

	it("refuses while a self-update is in flight", async () => {
		const world = await freshWorld();
		await stageProgram(world);

		const refused = refusedOf(await stagePortableData(dataInputFor(world, { updateInFlight: () => true })));

		expect(refused.reason).toBe("update_in_progress");
	});

	it("refuses a second movement while the first runs — deterministically, from the same tick", async () => {
		const world = await freshWorld();
		await stageProgram(world);
		const secondWorld = await freshWorld();
		let nestedAnswer: PortableDataResult | null = null;

		const first = stagePortableData(dataInputFor(world, {
			onDataFileStaged: async (relativePath) => {
				if (relativePath !== FIRST_TRAVELS_FILE) return;
				expect(getActivePortableComposition()?.operationId).toBe(OPERATION);
				nestedAnswer = await stagePortableData(dataInputFor(secondWorld, { operationId: OTHER_OPERATION }));
			},
		}));
		// The admission and the active-set are one synchronous block: the
		// first movement is already the process's composition before its
		// first await, with no sleep needed to observe it.
		expect(getActivePortableComposition()?.operationId).toBe(OPERATION);

		const firstResult = await first;
		expect(dataStagedOf(firstResult).status).toBe("staged");
		if (nestedAnswer === null) throw new Error("the nested movement never answered");
		const nested = refusedOf(nestedAnswer);
		expect(nested.reason).toBe(COPY_IN_PROGRESS);
		// The refused movement touched nothing of its own, and the first
		// movement's completion clears the per-movement guard.
		expect(await readCopyJournal(secondWorld.target)).toMatchObject({ status: "missing" });
		expect(getActivePortableComposition()).toBeNull();
	});
});

describe("what is refused — the snapshot and the stream", () => {
	it("refuses an unhealthy snapshot — never a non-VT database in the package", async () => {
		const world = await freshWorld();
		await stageProgram(world);
		// A plain SQLite file with no migration journal as the "live
		// database" — the copy operation test's own mechanism.
		const brokenDb = join(world.root, "broken.db");
		const plain = new Database(brokenDb);
		plain.run("CREATE TABLE stray (id INTEGER)");
		plain.close();

		const refused = refusedOf(await stagePortableData(dataInputFor(world, { liveDbPath: brokenDb })));

		expect(refused.reason).toBe("db_check_failed");
		expect(refused.detail).toContain("migration journal");
	});

	it("refuses a streamed file that disagrees with its walked size, the file named", async () => {
		const world = await freshWorld();
		await stageProgram(world);

		const refused = refusedOf(await stagePortableData(dataInputFor(world, {
			streamFile: async () => ({ size: "swapped bytes".length, sha256: sha256Of("swapped bytes") }),
		})));

		expect(refused.reason).toBe("source_changed_during_copy");
		expect(refused.path).toBe(FIRST_TRAVELS_FILE);
	});

	it("refuses a file that changed in the source after it streamed — the package would be stale", async () => {
		const world = await freshWorld();
		await stageProgram(world);

		const refused = refusedOf(await stagePortableData(dataInputFor(world, {
			onDataFileStaged: async (relativePath) => {
				if (relativePath !== "assets/portrait.png") return;
				await writeFile(join(world.sourceDataDir, "assets", "portrait.png"), "a late write");
			},
		})));

		expect(refused.reason).toBe("source_changed_during_copy");
		expect(refused.path).toBe("assets/portrait.png");
	});

	it("refuses a torn staged file, the file named", async () => {
		const world = await freshWorld();
		await stageProgram(world);

		const refused = refusedOf(await stagePortableData(dataInputFor(world, {
			onDataFileStaged: async (relativePath, stagedPath) => {
				if (relativePath !== "assets/portrait.png") return;
				await Bun.write(stagedPath, "torn staged bytes");
			},
		})));

		expect(refused.reason).toBe("staged_content_mismatch");
		expect(refused.path).toBe("assets/portrait.png");
	});

	it("refuses a newer build's unreadable stamp — never re-stamped, never copied blind", async () => {
		const world = await freshWorld();
		await Bun.write(
			join(world.sourceDataDir, LIBRARY_STAMP_FILENAME),
			`${JSON.stringify({ formatVersion: 999, libraryToken: "not-a-uuid" })}\n`,
		);
		await stageProgram(world);

		const refused = refusedOf(await stagePortableData(dataInputFor(world)));

		expect(refused.reason).toBe("newer_stamp_unreadable");
	});
});

describe("the source stays on its library — the plan's line", () => {
	it("the source's own selection record is byte-unchanged, also when it names an external path", async () => {
		const world = await freshWorld();
		// A ZIP installation already using an EXTERNAL path: its record
		// lives at its own settings location and names a library outside
		// the program folder.
		const sourceSettings = join(world.root, "source-settings", "location.json");
		const externalLibrary = join(world.root, "external-library");
		await confirmInitialSelection(sourceSettings, {
			activeLocation: externalLibrary,
			activeIdentity: identityForLibraryToken(SOURCE_TOKEN),
		});
		const before = await Bun.file(sourceSettings).text();

		const staged = dataStagedOf(await stageProgramThenData(world));

		expect(await Bun.file(sourceSettings).text()).toBe(before);
		const read = await readLocationSelection(sourceSettings);
		if (read.status !== "ok") throw new Error(`expected the source's record to read ok; got ${JSON.stringify(read)}`);
		expect(read.record.activeLocation).toBe(externalLibrary);
		expect(read.record.pendingChoice).toBeNull();
		// The package's selection is its OWN file inside the staging — a
		// different file from the source's record, never a write to it.
		expect(staged.selectionPath).not.toBe(sourceSettings);
	});
});

describe("the loud input validations", () => {
	it("refuses relative inputs loudly — a CWD-anchored movement is the ambiguity the plan forbids", async () => {
		const world = await freshWorld();

		let thrown: unknown;
		try {
			await stagePortableData(dataInputFor(world, { sourceDataDir: "relative/source" }));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);

		thrown = undefined;
		try {
			await stagePortableData(dataInputFor(world, { liveDbPath: "relative/db.sqlite" }));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);

		thrown = undefined;
		try {
			await stagePortableData(dataInputFor(world, { target: "relative/target" }));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
	});
});
