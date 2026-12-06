import { describe, expect, test, beforeAll } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";

import { createDb } from "../src/db-connection.js";
import { characters as charactersTable, chatSummaries } from "../src/db-schema.js";
import { ContentStore } from "../src/content-store.js";
import { createFileStore, STORAGE_FOLDERS } from "../src/file-store.js";
import { CharacterStore } from "../src/stores/character-store.js";
import { CharacterFolder } from "../src/stores/character-folder.js";
import { toVtfContent } from "../src/stores/character-projection.js";
import { serializeCharacterFolder } from "../src/vtf/index.js";
import { VersionStore } from "../src/stores/version-store.js";
import { ChatStore } from "../src/stores/chat-store.js";
import { ChatSummaryStore } from "../src/stores/chat-summary-store.js";
import { PersonaStore } from "../src/stores/persona-store.js";
import { LorebookStore } from "../src/stores/lorebook-store.js";
import {
	auditStorageDivergence,
	type EntityDivergence,
	type StorageDivergenceReport,
} from "../src/storage-divergence-audit.js";

const CHARS = STORAGE_FOLDERS.characters;

const FIXED_NOW = "2026-06-15T00:00:00.000Z";
let counter = 0;
const idGen = { next: (prefix: string) => `${prefix}_sdua_${++counter}` };
const fixedClock = { now: () => FIXED_NOW };

interface Fixture {
	dataRoot: string;
	dbPath: string;
	characters: Record<string, string>;
	versions: Record<string, string>;
	summaries: Record<string, string>;
	personas: Record<string, string>;
	lorebooks: Record<string, string>;
}

/**
 * Build a fixture data dir with one DB row + file pair per divergence class.
 * The DB is left AT REST before the audit: converted to the rollback-journal
 * mode a `snapshotData` copy actually carries (VACUUM INTO output is
 * delete-mode — probed 2026-12-04) and closed, so no -wal/-shm side files
 * exist. That makes the read-only proof strict: a readonly SQLite open of a
 * delete-mode DB touches nothing, so any audit-side write shows up in the
 * before/after hashes.
 */
async function buildFixture(): Promise<Fixture> {
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-sdua-"));
	const dbPath = join(dataRoot, "vibe-tavern.db");
	const db = await createDb(dbPath);
	const content = new ContentStore({ fileStore: createFileStore(dataRoot) });
	const folder = new CharacterFolder(content);
	const characters = new CharacterStore(db, { folder, clock: fixedClock, idGenerator: idGen });
	const versions = new VersionStore(db, { clock: fixedClock, idGenerator: idGen, folder });
	const chats = new ChatStore(db, { clock: fixedClock, idGenerator: idGen });
	const summaries = new ChatSummaryStore(db, { clock: fixedClock, idGenerator: idGen });
	const personas = new PersonaStore(db, { content, clock: fixedClock, idGenerator: idGen });
	const lorebooks = new LorebookStore(db, { clock: fixedClock, idGenerator: idGen, content });

	const charFolder = (id: string) => join(dataRoot, CHARS, id);

	// SU-4/C: the store no longer writes the character folder at create — seed
	// the on-disk shape each divergence class needs from the just-written row.
	// This fixture's store has no registry, so the folder lands at the opaque id.
	async function seedFolder(charId: string): Promise<void> {
		const char = (await characters.getById(charId))!;
		await folder.writeVtfFolder(charId, toVtfContent(char), charId);
	}

	// ── Characters: one per class ────────────────────────────────────────────
	// equal: row and folder written from the same content.
	const eqChar = await characters.create({ name: "Eq Char", description: "steady", firstMessage: "hello" });
	await seedFolder(eqChar.id);
	// differs: the DB row is edited behind the store's back; the folder keeps the old text.
	const diffChar = await characters.create({ name: "Diff Char", description: "folder text", firstMessage: "hi" });
	await seedFolder(diffChar.id);
	await db.update(charactersTable).set({ description: "row-edited" }).where(eq(charactersTable.id, diffChar.id));
	// file-missing: the whole folder is removed; the row stays.
	const missingChar = await characters.create({ name: "Missing Char", description: "gone", firstMessage: "hi" });
	await seedFolder(missingChar.id);
	await content.deleteEntityFolder(CHARS, missingChar.id);
	// malformed: profile.md exists on disk but the reader fails on it — a
	// DIRECTORY where the file should be (pathExists true, readText throws).
	const malformedChar = await characters.create({ name: "Malformed Char", description: "junk", firstMessage: "hi" });
	await seedFolder(malformedChar.id);
	await rm(join(charFolder(malformedChar.id), "profile.md"));
	await mkdir(join(charFolder(malformedChar.id), "profile.md"));
	// degenerate: profile.md reads but parses to an empty name AND empty first
	// message — the greetings folder must go too, or the parse keeps the
	// orphaned greeting text and the class would be differs, not degenerate.
	const degenerateChar = await characters.create({ name: "Degenerate Char", description: "overrides", firstMessage: "hi" });
	await seedFolder(degenerateChar.id);
	await Bun.write(join(charFolder(degenerateChar.id), "profile.md"), "this file is not a VTF profile\n");
	await rm(join(charFolder(degenerateChar.id), "greetings"), { recursive: true });

	// ── Inactive named versions: readable / malformed / degenerate / missing ──
	const vChar = await characters.create({ name: "Versioned", description: "v0", firstMessage: "hey" });
	await seedFolder(vChar.id); // the root the version snapshots below copy from
	const base = await versions.ensureBaseVersion(vChar.id);
	const second = await versions.createVersion(vChar.id, "Second");
	const third = await versions.createVersion(vChar.id, "Third");
	const fourth = await versions.createVersion(vChar.id, "Fourth");
	const fifth = await versions.createVersion(vChar.id, "Fifth");
	await versions.createVersion(vChar.id, "Sixth"); // active — never audited
	// Inactive now: base (readable), second, third, fourth, fifth.
	// SU-4v: createVersion no longer writes version folders (version text
	// lives in character_versions.content_json) — seed the on-disk snapshot
	// shape the audit reads directly, one folder per inactive version, all
	// from the same root content the folder-era snapshots carried.
	const vFolder = (v: { id: string }) => join(charFolder(vChar.id), "versions", v.id);
	const seedVersionFolder = async (v: { id: string }): Promise<void> => {
		const entries = serializeCharacterFolder(toVtfContent((await characters.getById(vChar.id))!), vChar.id);
		for (const entry of entries) {
			await content.writeEntityTextFile(CHARS, vChar.id, `versions/${v.id}/${entry.path}`, entry.content);
		}
	};
	for (const v of [base, second, third, fourth, fifth]) {
		await seedVersionFolder(v);
	}
	// malformed: the snapshot folder exists but every readable file is gone.
	await rm(join(vFolder(second), "profile.md"));
	await rm(join(vFolder(second), "instructions.json"));
	await rm(join(vFolder(second), "extensions.json"));
	await rm(join(vFolder(second), "greetings"), { recursive: true });
	// degenerate: the snapshot parses to an empty name AND empty first message
	// (profile.md garbage + greetings removed — see the character twin above).
	await Bun.write(join(vFolder(third), "profile.md"), "not a vtf profile\n");
	await rm(join(vFolder(third), "greetings"), { recursive: true });
	// file-missing: the whole snapshot folder is gone while the row stays inactive.
	await rm(vFolder(fifth), { recursive: true });

	// ── Summaries: equal / differs / file-missing / malformed ────────────────
	// The chat hangs off the already-created versioned character (real FK row).
	const chat = await chats.createChat({ characterId: vChar.id, title: "T", promptPresetId: null });
	const branchId = chat.activeBranchId;
	// SU-6/A: summaries.create no longer writes the .md — seed each class's file
	// directly, the exact on-disk/row shape the dual-write era's create produced.
	const sEqual = await summaries.create({ chatId: chat.id, branchId, content: "alpha body", summarizedFrom: 1, summarizedTo: 10 });
	await Bun.write(join(dataRoot, STORAGE_FOLDERS.summaries, `${sEqual.id}.md`), "alpha body\n");
	const sDiffers = await summaries.create({ chatId: chat.id, branchId, content: "original text", summarizedFrom: 11, summarizedTo: 20 });
	await Bun.write(join(dataRoot, STORAGE_FOLDERS.summaries, `${sDiffers.id}.md`), "tampered text");
	const sMissing = await summaries.create({ chatId: chat.id, branchId, content: "deleted after this", summarizedFrom: 21, summarizedTo: 30 });
	await rm(join(dataRoot, STORAGE_FOLDERS.summaries, `${sMissing.id}.md`), { force: true });
	const sMalformed = await summaries.create({ chatId: chat.id, branchId, content: "unreadable after this", summarizedFrom: 31, summarizedTo: 40 });
	await rm(join(dataRoot, STORAGE_FOLDERS.summaries, `${sMalformed.id}.md`), { force: true });
	await mkdir(join(dataRoot, STORAGE_FOLDERS.summaries, `${sMalformed.id}.md`));
	// The content-truth fixture: the row's content matches its file while no
	// hash stamp exists. The store stops stamping in SU-7/R, so this is the
	// steady shape of every store-created row until SU-8 moves the file —
	// the audit must read it from the CONTENT (equal here), which the retired
	// stamp comparison could not answer. Omitting the column from the typed
	// insert leaves it NULL; the statement names no stamp column.
	const sNoStampId = "chat_summary_sdua_nostamp";
	db.insert(chatSummaries).values({
		id: sNoStampId,
		chatId: chat.id,
		branchId,
		label: "",
		summarizedFrom: 41,
		summarizedTo: 50,
		includeInContext: 1,
		excludeSummarized: 1,
		source: "manual",
		sortOrder: 4,
		content: "unstamped body\n",
		createdAt: FIXED_NOW,
		updatedAt: FIXED_NOW,
	}).run();
	await Bun.write(join(dataRoot, STORAGE_FOLDERS.summaries, `${sNoStampId}.md`), "unstamped body\n");

	// ── Mirrored stores: two present mirrors, nothing compares them ──────────
	// SU-5/A: personas.create no longer writes the mirror — seed the leftover
	// file directly. Its bytes even match the row, pinning that the audit
	// flags ANY present mirror `differs` (nothing compares them anymore).
	const eqPersona = await personas.create({ name: "Mirror Keeper", description: "db desc" });
	const eqFileData = { name: "Mirror Keeper", description: "db desc", pronouns: null, pronounForms: null };
	await mkdir(join(dataRoot, STORAGE_FOLDERS.personas, eqPersona.id), { recursive: true });
	await Bun.write(
		join(dataRoot, STORAGE_FOLDERS.personas, eqPersona.id, "persona.json"),
		JSON.stringify(eqFileData),
	);
	const diffLorebook = await lorebooks.createLorebook({ name: "LB", scopeType: "global" });
	await Bun.write(
		join(dataRoot, STORAGE_FOLDERS.lorebooks, `${diffLorebook.id}.json`),
		JSON.stringify({ name: "Tampered" }),
	);

	db.$client.exec("PRAGMA journal_mode = DELETE");
	db.$client.close();

	return {
		dataRoot,
		dbPath,
		characters: {
			equal: eqChar.id,
			differs: diffChar.id,
			missing: missingChar.id,
			malformed: malformedChar.id,
			degenerate: degenerateChar.id,
			versioned: vChar.id,
		},
		versions: {
			readableA: base.id,
			malformed: second.id,
			degenerate: third.id,
			readableB: fourth.id,
			missing: fifth.id,
		},
		summaries: { equal: sEqual.id, differs: sDiffers.id, missing: sMissing.id, malformed: sMalformed.id, noStamp: sNoStampId },
		personas: { leftover: eqPersona.id },
		lorebooks: { differs: diffLorebook.id },
	};
}

/** Recursive sha256 over every file of the tree; keys are forward-slash relative paths. */
async function hashTree(root: string, prefix = ""): Promise<Map<string, string>> {
	const hashes = new Map<string, string>();
	for (const entry of await readdir(root, { withFileTypes: true })) {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		const abs = join(root, entry.name);
		if (entry.isDirectory()) {
			for (const [k, v] of await hashTree(abs, rel)) hashes.set(k, v);
		} else {
			const bytes = new Uint8Array(await Bun.file(abs).arrayBuffer());
			hashes.set(rel, new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
		}
	}
	return hashes;
}

function sumCounts(entity: EntityDivergence): number {
	return entity.counts.equal + entity.counts.differs + entity.counts["file-missing"] + entity.counts.malformed + entity.counts.degenerate;
}

function allSamplePaths(report: StorageDivergenceReport): string[] {
	return Object.values(report.entities).flatMap((entity) => Object.values(entity.samples).flat());
}

describe("storage divergence audit (SU-1)", () => {
	let fixture: Fixture;
	let report: StorageDivergenceReport;

	beforeAll(async () => {
		fixture = await buildFixture();
		report = await auditStorageDivergence({ dataDir: fixture.dataRoot, dbPath: fixture.dbPath });
	}, 60_000);

	test("classifies characters: equal / differs / file-missing / malformed / degenerate", () => {
		const characters = report.entities.characters;
		// Six rows: five class fixtures + the versioned character (whose row and
		// root folder agree — it counts as equal too).
		expect(characters.total).toBe(6);
		expect(characters.counts).toEqual({ equal: 2, differs: 1, "file-missing": 1, malformed: 1, degenerate: 1 });
		expect(characters.samples.equal).toEqual(
			[`characters/${fixture.characters.equal}`, `characters/${fixture.characters.versioned}`].sort(),
		);
		expect(characters.samples.differs).toEqual([`characters/${fixture.characters.differs}`]);
		expect(characters.samples["file-missing"]).toEqual([`characters/${fixture.characters.missing}`]);
		expect(characters.samples.malformed).toEqual([`characters/${fixture.characters.malformed}`]);
		expect(characters.samples.degenerate).toEqual([`characters/${fixture.characters.degenerate}`]);
	});

	test("classifies inactive named versions: readable (equal), malformed, degenerate, file-missing", () => {
		const versions = report.entities.versions;
		expect(versions.total).toBe(5);
		expect(versions.counts).toEqual({ equal: 2, differs: 0, "file-missing": 1, malformed: 1, degenerate: 1 });
		const charPrefix = `characters/${fixture.characters.versioned}/versions`;
		expect(versions.samples.equal).toEqual([`${charPrefix}/${fixture.versions.readableA}`, `${charPrefix}/${fixture.versions.readableB}`].sort());
		expect(versions.samples.malformed).toEqual([`${charPrefix}/${fixture.versions.malformed}`]);
		expect(versions.samples.degenerate).toEqual([`${charPrefix}/${fixture.versions.degenerate}`]);
		expect(versions.samples["file-missing"]).toEqual([`${charPrefix}/${fixture.versions.missing}`]);
		expect(versions.samples.differs).toEqual([]);
	});

	test("classifies summaries: equal / differs / file-missing / malformed", () => {
		const summaries = report.entities.summaries;
		expect(summaries.total).toBe(5);
		expect(summaries.counts).toEqual({ equal: 2, differs: 1, "file-missing": 1, malformed: 1, degenerate: 0 });
		expect(summaries.samples.equal).toEqual(
			[`summaries/${fixture.summaries.equal}.md`, `summaries/${fixture.summaries.noStamp}.md`].sort(),
		);
		expect(summaries.samples.differs).toEqual([`summaries/${fixture.summaries.differs}.md`]);
		expect(summaries.samples["file-missing"]).toEqual([`summaries/${fixture.summaries.missing}.md`]);
		expect(summaries.samples.malformed).toEqual([`summaries/${fixture.summaries.malformed}.md`]);
	});

	test("a file matching the row's content reads equal with no stamp present — the comparison is the content itself", () => {
		// SU-7/R: the store stopped stamping the hash, so every store-created
		// row until SU-8's file move has content but no stamp. The audit reads
		// the row's `content` against the file text directly — a stamp-based
		// comparison would flag this row `differs` (unverifiable), which would
		// be a lie: the two copies agree.
		const summaries = report.entities.summaries;
		expect(summaries.samples.equal).toContain(`summaries/${fixture.summaries.noStamp}.md`);
		expect(summaries.samples.differs).not.toContain(`summaries/${fixture.summaries.noStamp}.md`);
	});

	test("classifies the mirrored stores: any present mirror flags differs — nothing compares it anymore (information only)", () => {
		// SU-7/R: the comparable hash stamp is gone, so the audit cannot verify a
		// mirror's content — the DB row is authoritative and every mirror file
		// still on disk is a leftover SU-8 moves. Presence decides: a present
		// readable mirror reads `differs` even when its bytes match the row
		// (nothing compares them), a lost one reads `file-missing`.
		expect(report.entities.personas.total).toBe(1);
		expect(report.entities.personas.counts.differs).toBe(1);
		expect(report.entities.personas.counts.equal).toBe(0);
		expect(report.entities.personas.samples.differs).toEqual([`personas/${fixture.personas.leftover}/persona.json`]);

		expect(report.entities.lorebooks.total).toBe(1);
		expect(report.entities.lorebooks.counts.differs).toBe(1);
		expect(report.entities.lorebooks.samples.differs).toEqual([`lorebooks/${fixture.lorebooks.differs}.json`]);

		// No rows in the fixture → zeroed counts, no samples.
		expect(report.entities.scripts).toEqual({
			total: 0,
			counts: { equal: 0, differs: 0, "file-missing": 0, malformed: 0, degenerate: 0 },
			samples: { equal: [], differs: [], "file-missing": [], malformed: [], degenerate: [] },
		});
		expect(report.entities.presets.total).toBe(0);
	});

	test("counts add up to total and every sampled path is a data-dir-relative forward-slash path", () => {
		for (const [name, entity] of Object.entries(report.entities)) {
			expect(sumCounts(entity), `${name} total`).toBe(entity.total);
		}
		for (const path of allSamplePaths(report)) {
			expect(path.includes("\\")).toBe(false);
			expect(path.startsWith("/")).toBe(false);
			expect(path.includes("..")).toBe(false);
			expect(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(path)).toBe(true);
		}
	});

	test("samples are bounded at 20 per class", async () => {
		// A fixture with 21 agreeable characters: equal is counted 21 times but
		// sampled at most 20. SU-4/C: create writes no folder — seed each one.
		const root = await mkdtemp(join(tmpdir(), "vt-sdua-bound-"));
		const db = await createDb(join(root, "vibe-tavern.db"));
		const content = new ContentStore({ fileStore: createFileStore(root) });
		const folder = new CharacterFolder(content);
		const store = new CharacterStore(db, { folder, clock: fixedClock, idGenerator: idGen });
		for (let i = 0; i < 21; i++) {
			const char = await store.create({ name: `Bulk ${i}`, description: "same", firstMessage: "hi" });
			await folder.writeVtfFolder(char.id, toVtfContent((await store.getById(char.id))!), char.id);
		}
		db.$client.close();

		const bound = await auditStorageDivergence({ dataDir: root, dbPath: join(root, "vibe-tavern.db") });
		expect(bound.entities.characters.total).toBe(21);
		expect(bound.entities.characters.counts.equal).toBe(21);
		expect(bound.entities.characters.samples.equal).toHaveLength(20);
		expect(bound.entities.characters.samples.equal).toEqual([...bound.entities.characters.samples.equal].sort());
	}, 60_000);

	test("an empty string in the row and null from the folder reader are the same content; one empty side against text on the other is a divergence", async () => {
		// The app's own write paths leave '' in a row for an unused text field, while
		// the VTF reader answers null for an absent section or key. On the owner's
		// data (2026-12-04) 30 of 71 characters differed on that alone — the audit
		// must read it as `equal`, and keep reading a real one-sided text as `differs`.
		const root = await mkdtemp(join(tmpdir(), "vt-sdua-empty-"));
		const db = await createDb(join(root, "vibe-tavern.db"));
		const content = new ContentStore({ fileStore: createFileStore(root) });
		const folder = new CharacterFolder(content);
		const store = new CharacterStore(db, { folder, clock: fixedClock, idGenerator: idGen });
		const blankBoth = await store.create({ name: "Blank Both", description: "text", firstMessage: "hi" });
		await folder.writeVtfFolder(blankBoth.id, toVtfContent((await store.getById(blankBoth.id))!), blankBoth.id);
		const folderOnly = await store.create({
			name: "Folder Only",
			description: "text",
			firstMessage: "hi",
			personalitySummary: "the folder keeps this",
		});
		await folder.writeVtfFolder(folderOnly.id, toVtfContent((await store.getById(folderOnly.id))!), folderOnly.id);
		const rowOnly = await store.create({ name: "Row Only", description: "text", firstMessage: "hi" });
		await folder.writeVtfFolder(rowOnly.id, toVtfContent((await store.getById(rowOnly.id))!), rowOnly.id);
		const blank = {
			personalitySummary: "",
			defaultScenario: "",
			mesExample: "",
			postHistoryInstructions: "",
			creatorNotes: "",
			depthPrompt: "",
			systemPrompt: "",
		};
		await db.update(charactersTable).set(blank).where(eq(charactersTable.id, blankBoth.id));
		await db.update(charactersTable).set({ personalitySummary: "" }).where(eq(charactersTable.id, folderOnly.id));
		await db.update(charactersTable).set({ personalitySummary: "only the row holds this" }).where(eq(charactersTable.id, rowOnly.id));
		db.$client.close();

		const audited = await auditStorageDivergence({ dataDir: root, dbPath: join(root, "vibe-tavern.db") });
		expect(audited.entities.characters.total).toBe(3);
		expect(audited.entities.characters.counts).toEqual({ equal: 1, differs: 2, "file-missing": 0, malformed: 0, degenerate: 0 });
		expect(audited.entities.characters.samples.equal).toEqual([`characters/${blankBoth.id}`]);
		expect(audited.entities.characters.samples.differs).toEqual(
			[`characters/${folderOnly.id}`, `characters/${rowOnly.id}`].sort(),
		);
	}, 60_000);

	test("the audit is read-only: the DB file and every file of the data dir are byte-identical before and after", async () => {
		const before = await hashTree(fixture.dataRoot);
		await auditStorageDivergence({ dataDir: fixture.dataRoot, dbPath: fixture.dbPath });
		const after = await hashTree(fixture.dataRoot);
		expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
		for (const [path, hash] of before) {
			expect(after.get(path), `${path} changed`).toBe(hash);
		}
	}, 60_000);
});
