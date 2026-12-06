import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql, eq } from "drizzle-orm";

import { createDb } from "../src/db-connection.js";
import { characters as charactersTable, characterVersions as characterVersionsTable } from "../src/db-schema.js";
import { ContentStore } from "../src/content-store.js";
import { createFileStore, STORAGE_FOLDERS, type FileStore } from "../src/file-store.js";
import { CharacterStore, type Character, type CreateCharacterData } from "../src/stores/character-store.js";
import { CharacterFolder } from "../src/stores/character-folder.js";
import { VersionStore } from "../src/stores/version-store.js";
import { CHARACTER_IDENTITY_FILE, CharacterDirectoryRegistry } from "../src/stores/character-directory-registry.js";
import { toVtfContent } from "../src/stores/character-projection.js";
import { reconcileStorageIntoDb, type StorageReconcileStats } from "../src/storage-reconcile.js";
import { parseProfileMd } from "../src/vtf/profile-md.js";
import { profileFromCharacter, serializeProfileMd } from "../src/vtf/index.js";
import type { StoreClock, StoreIdGenerator } from "../src/persistence.js";

const CHARS = STORAGE_FOLDERS.characters;

const fixedClock: StoreClock = { now: () => "2026-06-15T00:00:00.000Z" };
let counter = 0;
const idGen: StoreIdGenerator = { next: (prefix) => `${prefix}_test_${++counter}` };

async function setup() {
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-charstore-test-"));
	const db = await createDb(join(dataRoot, "test.db"));
	const content = new ContentStore({ fileStore: createFileStore(dataRoot) });
	const store = new CharacterStore(db, { folder: new CharacterFolder(content), clock: fixedClock, idGenerator: idGen });
	return { dataRoot, db, content, store };
}

async function listCharFiles(dataRoot: string, id: string): Promise<string[]> {
	try {
		return await readdir(join(dataRoot, CHARS));
	} catch {
		return [];
	}
}

async function readProfileMd(dataRoot: string, id: string): Promise<string> {
	return Bun.file(join(dataRoot, CHARS, id, "profile.md")).text();
}

async function listCharFolder(dataRoot: string, id: string): Promise<string[]> {
	try {
		return await readdir(join(dataRoot, CHARS, id));
	} catch {
		return [];
	}
}

describe("CharacterStore folder storage (B1)", () => {
	test("create writes no character text to the folder (SU-4/C) and no flat file", async () => {
		const { dataRoot, store } = await setup();
		const char = await store.create({ name: "Aria", description: "storm mage", firstMessage: "Hi!", alternateGreetings: ["Alt!"] });

		// No folder was created — the row is the only text copy.
		await expect(stat(join(dataRoot, CHARS, char.id))).rejects.toThrow();

		// NO flat file {id}.json or {id}.*.json is created in the characters root.
		const rootFiles = await listCharFiles(dataRoot, char.id);
		expect(rootFiles).toEqual([]);
	});

	test("getById returns the character and writes nothing (SU-4/C)", async () => {
		const { content, store } = await setup();
		const created = await store.create({ name: "Aria", description: "storm mage" });
		const writeTextSpy = spyOn(content, "writeEntityTextFile");
		const writeFileSpy = spyOn(content, "writeEntityFile");
		try {
			const fetched = await store.getById(created.id);
			expect(fetched?.id).toBe(created.id);
			expect(fetched?.name).toBe("Aria");
			// A second fetch returns the same content and still writes nothing.
			const fetched2 = await store.getById(created.id);
			expect(fetched2).toEqual(fetched);
			expect(writeTextSpy).not.toHaveBeenCalled();
			expect(writeFileSpy).not.toHaveBeenCalled();
		} finally {
			writeTextSpy.mockRestore();
			writeFileSpy.mockRestore();
		}
	});

	test("update lands the new content in the row (SU-4/C: no folder write)", async () => {
		const { dataRoot, store } = await setup();
		const char = await store.create({ name: "Aria" });
		await store.update(char.id, { name: "Aria Storm", description: "updated" });

		const fetched = await store.getById(char.id);
		expect(fetched?.name).toBe("Aria Storm");
		expect(fetched?.description).toBe("updated");
		await expect(stat(join(dataRoot, CHARS, char.id))).rejects.toThrow();
	});

	test("delete removes the DB row and the whole {id}/ folder", async () => {
		const { dataRoot, store } = await setup();
		const char = await store.create({ name: "Aria" });
		const folderPath = join(dataRoot, CHARS, char.id);

		expect(await store.getById(char.id)).not.toBeNull();
		await store.delete(char.id);

		expect(await store.getById(char.id)).toBeNull();
		// folder gone
		await expect(readdir(folderPath)).rejects.toThrow();
	});

	test("duplicate copies the row without writing a folder (SU-4/C)", async () => {
		const { dataRoot, store } = await setup();
		const original = await store.create({ name: "Aria", description: "unique" });
		const copy = await store.duplicate(original.id);

		expect(copy.id).not.toBe(original.id);
		expect(copy.name).toContain("copy");

		// The copy's content is the row's — no folder was written for it.
		expect(copy.description).toBe("unique");
		await expect(stat(join(dataRoot, CHARS, copy.id))).rejects.toThrow();
	});

	test("getById on a legacy flat-file row keeps the file as an untouched orphan (SU-4/C)", async () => {
		const { dataRoot, db, content, store } = await setup();

		// Simulate a pre-folder-layout character: a DB row and a legacy flat
		// {id}.{slug}.json on disk (no folder).
		const id = "char_legacy_1";
		await db.run(sql`INSERT INTO characters (id, name, description, personality_summary, alternate_greetings_json, extensions_json, tags_json, mes_example_mode, mes_example_depth, status, created_at, updated_at)
			 VALUES (${id}, ${"Legacy Hero"}, '', NULL, '[]', '{}', '[]', 'always', 4, 'active', ${fixedClock.now()}, ${fixedClock.now()})`);
		const rowBefore = db.select().from(charactersTable).where(eq(charactersTable.id, id)).get();
		// write the legacy flat file via the legacy method (slugified name)
		await content.writeEntity(CHARS, id, { spec: "chara_card_v3", data: { name: "Legacy Hero" } }, { displayName: "Legacy Hero" });
		const legacyFiles = await listCharFiles(dataRoot, id);
		const legacyFile = legacyFiles.find((f) => f.startsWith(`${id}.`) && f.endsWith(".json"));
		expect(legacyFile).toBeDefined();
		const legacyPath = join(dataRoot, CHARS, legacyFile!);

		// The read is row-only: no folder, no card.json, no row write. The flat
		// file stays an untouched orphan (copy-forward ended; nothing is deleted).
		const fetched = await store.getById(id);
		expect(fetched?.name).toBe("Legacy Hero");
		await expect(stat(join(dataRoot, CHARS, id))).rejects.toThrow();
		expect(await Bun.file(legacyPath).text()).toContain("Legacy Hero");
		// The read wrote nothing: the row is byte-stable across it.
		expect(db.select().from(charactersTable).where(eq(charactersTable.id, id)).get()).toEqual(rowBefore);
	});

	test("getById on a legacy row with no files writes nothing (SU-4/C)", async () => {
		const { dataRoot, db, store } = await setup();
		const id = "char_orphan_1";
		await db.run(sql`INSERT INTO characters (id, name, description, personality_summary, alternate_greetings_json, extensions_json, tags_json, mes_example_mode, mes_example_depth, status, created_at, updated_at)
			 VALUES (${id}, ${"Orphan Hero"}, '', NULL, '[]', '{}', '[]', 'always', 4, 'active', ${fixedClock.now()}, ${fixedClock.now()})`);
		const fetched = await store.getById(id);
		expect(fetched?.name).toBe("Orphan Hero");
		// Nothing was created anywhere — not even the characters root.
		await expect(stat(join(dataRoot, CHARS, id))).rejects.toThrow();
		await expect(stat(join(dataRoot, CHARS))).rejects.toThrow();
	});

	// ── B3: avatarExt plumbing ────────────────────────────────────────────

	test("create persists avatarExt and mapRow surfaces it", async () => {
		const { store } = await setup();
		const created = await store.create({ name: "Aria", avatarExt: "png" });
		expect(created.avatarExt).toBe("png");
		// round-trip through getById
		expect((await store.getById(created.id))?.avatarExt).toBe("png");
	});

	test("update writes avatarExt (including clearing to null)", async () => {
		const { store } = await setup();
		const created = await store.create({ name: "Aria", avatarExt: "png" });
		await store.update(created.id, { avatarExt: "webp" });
		expect((await store.getById(created.id))?.avatarExt).toBe("webp");
		await store.update(created.id, { avatarExt: null });
		expect((await store.getById(created.id))?.avatarExt).toBeNull();
	});

	test("duplicate copies avatarExt column AND the folder avatar file", async () => {
		const { dataRoot, content, store } = await setup();
		const original = await store.create({ name: "Aria", avatarExt: "png" });
		// seed a folder avatar for the original
		await content.writeBinary(CHARS, original.id, "avatar.png", new Uint8Array([1, 2, 3]));

		const copy = await store.duplicate(original.id);
		expect(copy.avatarExt).toBe("png");
		// copy has its OWN avatar file (separate bytes, not a shared reference)
		const copyAvatar = Buffer.from(await Bun.file(join(dataRoot, CHARS, copy.id, "avatar.png")).arrayBuffer());
		expect(copyAvatar).toEqual(Buffer.from([1, 2, 3]));
		// mutate the copy's avatar; original is untouched (separate file)
		await content.writeBinary(CHARS, copy.id, "avatar.png", new Uint8Array([9, 9]));
		const originalAvatar = Buffer.from(await Bun.file(join(dataRoot, CHARS, original.id, "avatar.png")).arrayBuffer());
		expect(originalAvatar).toEqual(Buffer.from([1, 2, 3]));
	});

	test("duplicate copies avatarFullExt column AND the folder avatar-full file (uncropped avatar)", async () => {
		const { dataRoot, content, store } = await setup();
		const original = await store.create({ name: "Aria", avatarExt: "png", avatarFullExt: "webp" });
		// seed folder-resident avatars for the original (migrated steady state:
		// both ext columns set, assetId refs already nulled by prior migration)
		await content.writeBinary(CHARS, original.id, "avatar.png", new Uint8Array([1, 2, 3]));
		await content.writeBinary(CHARS, original.id, "avatar-full.webp", new Uint8Array([4, 5, 6]));

		const copy = await store.duplicate(original.id);
		// thumbnail survives (already covered above, re-asserted for the paired case)
		expect(copy.avatarExt).toBe("png");
		// full uncropped avatar: column must survive duplicate
		expect(copy.avatarFullExt).toBe("webp");
		// copy has its OWN avatar-full file (separate bytes, not a shared reference)
		const copyFull = Buffer.from(await Bun.file(join(dataRoot, CHARS, copy.id, "avatar-full.webp")).arrayBuffer());
		expect(copyFull).toEqual(Buffer.from([4, 5, 6]));
		// mutate the copy's full avatar; original is untouched (separate file)
		await content.writeBinary(CHARS, copy.id, "avatar-full.webp", new Uint8Array([9, 9]));
		const originalFull = Buffer.from(await Bun.file(join(dataRoot, CHARS, original.id, "avatar-full.webp")).arrayBuffer());
		expect(originalFull).toEqual(Buffer.from([4, 5, 6]));
	});

	// ── B4: lazy avatar migration in getById ───────────────────────────────

	test("getById lazy-migrates a legacy flat avatar into {id}/avatar.{ext} and clears avatarAssetId", async () => {
		const { dataRoot, db, store } = await setup();
		const id = "char_ava_1";
		const assetId = "asset_test_ava1";
		// seed a legacy flat asset under data/assets/ (pre-folder-layout avatar)
		await mkdir(join(dataRoot, "assets"), { recursive: true });
		const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
		await Bun.write(join(dataRoot, "assets", `${assetId}.png`), bytes);
		// DB row: legacy avatar via avatarAssetId, avatarExt null, card on disk
		await db.run(sql`INSERT INTO characters (id, name, description, personality_summary, alternate_greetings_json, extensions_json, tags_json, mes_example_mode, mes_example_depth, status, avatar_asset_id, avatar_ext, created_at, updated_at)
			 VALUES (${id}, ${"Ava Hero"}, '', NULL, '[]', '{}', '[]', 'always', 4, 'active', ${assetId}, NULL, ${fixedClock.now()}, ${fixedClock.now()})`);

		const fetched = await store.getById(id);
		expect(fetched?.avatarExt).toBe("png");
		expect(fetched?.avatarAssetId).toBeNull();

		// avatar copied into the entity folder
		const copied = Buffer.from(await Bun.file(join(dataRoot, CHARS, id, "avatar.png")).arrayBuffer());
		expect(new Uint8Array(copied)).toEqual(bytes);

		// legacy flat asset still on disk (copy-forward)
		const legacy = Buffer.from(await Bun.file(join(dataRoot, "assets", `${assetId}.png`)).arrayBuffer());
		expect(new Uint8Array(legacy)).toEqual(bytes);

		// DB stamped
		const row = db.select({ ext: charactersTable.avatarExt, aid: charactersTable.avatarAssetId }).from(charactersTable).where(eq(charactersTable.id, id)).get();
		expect(row?.ext).toBe("png");
		expect(row?.aid).toBeNull();

		// idempotent: a second getById is a no-op (avatarExt now set → block skipped)
		await store.getById(id);
		const row2 = db.select({ ext: charactersTable.avatarExt }).from(charactersTable).where(eq(charactersTable.id, id)).get();
		expect(row2?.ext).toBe("png");
	});

	test("getById leaves avatarAssetId as-is when the flat asset is missing (no throw)", async () => {
		const { db, store } = await setup();
		const id = "char_ava_2";
		await db.run(sql`INSERT INTO characters (id, name, description, personality_summary, alternate_greetings_json, extensions_json, tags_json, mes_example_mode, mes_example_depth, status, avatar_asset_id, avatar_ext, created_at, updated_at)
			 VALUES (${id}, ${"NoAva Hero"}, '', NULL, '[]', '{}', '[]', 'always', 4, 'active', ${"asset_gone"}, NULL, ${fixedClock.now()}, ${fixedClock.now()})`);

		const fetched = await store.getById(id);
		expect(fetched?.avatarExt).toBeNull();
		expect(fetched?.avatarAssetId).toBe("asset_gone");
	});

	// ── VTF-5: VTF folder storage + read-back ──────────────────────────────

	test("VTF round-trip: create → getById round-trips every content field (the row is the storage, SU-4/C)", async () => {
		const { store } = await setup();
		const created = await store.create({
			name: "Silvius",
			description: "[Base: calm]\nSilver-haired.",
			personalitySummary: null,
			defaultScenario: "A tavern.",
			firstMessage: "The door creaks.",
			mesExample: "<START>\n{{char}}: Hi.",
			mesExampleMode: "depth",
			mesExampleDepth: 4,
			alternateGreetings: ["Alt opener."],
			postHistoryInstructions: "Keep it brief.",
			creatorNotes: "Author notes.",
			depthPrompt: "Remember the scar.",
			depthPromptDepth: 4,
			depthPromptRole: "system",
			systemPrompt: "Be vivid.",
			tags: ["modern", "werewolf"],
			extensions: { creator: "anonymous", character_version: "1.0", talkativeness: "0.5" },
		});

		const fetched = await store.getById(created.id);
		expect(fetched).not.toBeNull();
		// Every content field round-trips through the VTF folder.
		expect(fetched?.name).toBe("Silvius");
		expect(fetched?.description).toBe("[Base: calm]\nSilver-haired.");
		expect(fetched?.defaultScenario).toBe("A tavern.");
		expect(fetched?.firstMessage).toBe("The door creaks.");
		expect(fetched?.mesExample).toBe("<START>\n{{char}}: Hi.");
		expect(fetched?.mesExampleMode).toBe("depth");
		expect(fetched?.mesExampleDepth).toBe(4);
		expect(fetched?.alternateGreetings).toEqual(["Alt opener."]);
		expect(fetched?.postHistoryInstructions).toBe("Keep it brief.");
		expect(fetched?.creatorNotes).toBe("Author notes.");
		expect(fetched?.depthPrompt).toBe("Remember the scar.");
		expect(fetched?.depthPromptDepth).toBe(4);
		expect(fetched?.depthPromptRole).toBe("system");
		expect(fetched?.systemPrompt).toBe("Be vivid.");
		expect(fetched?.tags).toEqual(["modern", "werewolf"]);
		// creator / character_version re-merge from frontmatter; talkativeness passes through.
		expect(fetched?.extensions.creator).toBe("anonymous");
		expect(fetched?.extensions.character_version).toBe("1.0");
		expect(fetched?.extensions.talkativeness).toBe("0.5");
	});

	test("VTF: update then getById reflects edited content through the row (SU-4/C)", async () => {
		const { store } = await setup();
		const char = await store.create({ name: "Aria", description: "original" });
		await store.update(char.id, { description: "edited", alternateGreetings: ["one", "two"] });
		const fetched = await store.getById(char.id);
		expect(fetched?.description).toBe("edited");
		expect(fetched?.alternateGreetings).toEqual(["one", "two"]);
	});

	test("VTF: update replaces the greeting set in the row (SU-4/C: no greetings folder)", async () => {
		const { dataRoot, store } = await setup();
		const char = await store.create({ name: "Aria", firstMessage: "keep", alternateGreetings: ["drop1", "drop2"] });
		// remove both alternates → only the primary remains, in the ROW
		await store.update(char.id, { alternateGreetings: [] });
		const fetched = await store.getById(char.id);
		expect(fetched?.alternateGreetings).toEqual([]);
		expect(fetched?.firstMessage).toBe("keep");
		await expect(stat(join(dataRoot, CHARS, char.id))).rejects.toThrow();
	});

	// ── personalitySummary clear regression ─────────────────────────────────
	// Reproduces the user bug "описание личности нельзя удалить": once a non-empty
	// personalitySummary is stashed into extensions.json, clearing the field used
	// to resurrect the old value on the next getById, because (a) getById returns
	// the stash key inside `extensions`, (b) CharacterRuntime.update reuses that
	// extensions blob (`input.extensions ?? current.extensions`) when the frontend
	// does not send extensions, and (c) the codec left a stale stash untouched on
	// empty. The faithful repro mimics the runtime's extensions round-trip.
	test("clearing personalitySummary does not resurrect its previous value", async () => {
		const { store } = await setup();
		const created = await store.create({
			name: "Aria",
			description: "storm mage",
			personalitySummary: "Legacy personality summary.",
			extensions: {},
		});

		// Establish the stash on disk + the in-memory extensions leak (getById).
		const before = await store.getById(created.id);
		expect(before?.personalitySummary).toBe("Legacy personality summary.");

		// Mimic CharacterRuntime.update: the frontend clears personalitySummary
		// and sends no `extensions`, so the runtime falls back to the current
		// character's extensions (the leaky getById blob).
		await store.update(created.id, {
			personalitySummary: "",
			extensions: before?.extensions ?? {},
		});

		const after = await store.getById(created.id);
		// SU-4/A: the row is the truth — the cleared field reads back as the empty
		// string the update wrote (the old read path normalized "" to null through
		// the folder parse; that normalization was a file side-effect and is gone
		// with the overlay). Either representation renders as an empty field —
		// what matters here is that the PREVIOUS value does not resurrect.
		expect(after?.personalitySummary).toBe("");
		// The stash key must not linger in the extensions blob returned to callers.
		expect(after?.extensions["vt_personality_summary"]).toBeUndefined();
	});

	// ── VTF-8: migration ────────────────────────────────────────────────────

	test("migrateToVtf stays idempotent-null and the read serves the full row (SU-4/C)", async () => {
		const { store } = await setup();
		const created = await store.create({
			name: "Silvius",
			description: "[Base: calm]\nSilver-haired.",
			firstMessage: "The door creaks.",
			alternateGreetings: ["Alt opener."],
			postHistoryInstructions: "Keep it brief.",
			depthPrompt: "Remember the scar.",
			depthPromptDepth: 4,
			depthPromptRole: "system",
			systemPrompt: "Be vivid.",
			extensions: { creator: "anonymous", character_version: "1.0", talkativeness: "0.5" },
		});
		const before = await store.getById(created.id);
		expect(before?.systemPrompt).toBe("Be vivid.");

		// Retired (SU-4/C): the call writes nothing and always skips.
		const hash = await store.migrateToVtf(created.id);
		expect(hash).toBeNull();

		// The read is untouched — the row serves the full content set.
		const after = await store.getById(created.id);
		expect(after).toEqual(before);
		expect(after?.systemPrompt).toBe("Be vivid.");
		expect(after?.depthPrompt).toBe("Remember the scar.");

		// Idempotent: a second run skips identically.
		const again = await store.migrateToVtf(created.id);
		expect(again).toBeNull();
	});
});

describe("CharacterStore — characterization (refactor safety net + coverage)", () => {
	// ── Group (a): refactor-adjacent — the safety net for the CharacterFolder extraction ──
	// These pin behavior of the surfaces steps 3–4 will move. If any breaks when FS
	// logic moves into CharacterFolder, a behavior drifted.

	test("getById returns the row when the folder's text disagrees (SU-4/A: the VTF overlay is gone, the row is what the application shows)", async () => {
		const { db, store } = await setup();
		const created = await store.create({ name: "Aria", description: "vtf desc" });
		// Mutate the DB row directly, bypassing the store so the VTF folder is untouched.
		await db.run(sql`UPDATE characters SET description = ${"db desc"} WHERE id = ${created.id}`);
		const fetched = await store.getById(created.id);
		// SU-4/A: the row is what the application shows. A diverging folder no
		// longer overrides it — SU-3's reconcile pass landed the folder's text in
		// the row at the install's first start, and folder-side drift after that
		// pass is invisible to the read.
		expect(fetched?.description).toBe("db desc");
	});

	test("applyVtfContentOverride: when profile.md is absent, the DB row wins (fallback)", async () => {
		const { db, content, store } = await setup();
		const created = await store.create({ name: "Aria", description: "vtf desc" });
		// Remove the whole folder via ContentStore (evicts the text cache too) —
		// profile.md is gone and the read must fall back to the row alone.
		await content.deleteEntityFolder(CHARS, created.id);
		await db.run(sql`UPDATE characters SET description = ${"db desc"} WHERE id = ${created.id}`);
		const fetched = await store.getById(created.id);
		// profile.md absent → no override → DB-row content returned.
		expect(fetched?.description).toBe("db desc");
	});

	test("getById lazy-migrates a legacy flat FULL avatar into {id}/avatar-full.{ext} and clears avatarFullAssetId", async () => {
		const { dataRoot, db, store } = await setup();
		const id = "char_fullava_1";
		const assetId = "asset_test_fullava1";
		await mkdir(join(dataRoot, "assets"), { recursive: true });
		const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
		await Bun.write(join(dataRoot, "assets", `${assetId}.png`), bytes);
		// DB row: legacy FULL avatar via avatarFullAssetId, avatarFullExt null, card on disk.
		await db.run(sql`INSERT INTO characters (id, name, description, personality_summary, alternate_greetings_json, extensions_json, tags_json, mes_example_mode, mes_example_depth, status, avatar_full_asset_id, avatar_full_ext, created_at, updated_at)
			 VALUES (${id}, ${"FullAva Hero"}, '', NULL, '[]', '{}', '[]', 'always', 4, 'active', ${assetId}, NULL, ${fixedClock.now()}, ${fixedClock.now()})`);

		const fetched = await store.getById(id);
		expect(fetched?.avatarFullExt).toBe("png");
		expect(fetched?.avatarFullAssetId).toBeNull();

		const copied = Buffer.from(await Bun.file(join(dataRoot, CHARS, id, "avatar-full.png")).arrayBuffer());
		expect(new Uint8Array(copied)).toEqual(bytes);

		const row = db.select({ ext: charactersTable.avatarFullExt, aid: charactersTable.avatarFullAssetId }).from(charactersTable).where(eq(charactersTable.id, id)).get();
		expect(row?.ext).toBe("png");
		expect(row?.aid).toBeNull();

		// idempotent: a second getById is a no-op (avatarFullExt now set → block skipped)
		await store.getById(id);
		const row2 = db.select({ ext: charactersTable.avatarFullExt }).from(charactersTable).where(eq(charactersTable.id, id)).get();
		expect(row2?.ext).toBe("png");
	});

	test("migrateToVtf with force also skips (retired, SU-4/C)", async () => {
		const { store } = await setup();
		const created = await store.create({ name: "Silvius", description: "original" });
		expect(await store.migrateToVtf(created.id)).toBeNull();
		// force overrides nothing anymore — the migration is retired.
		const hash = await store.migrateToVtf(created.id, { force: true });
		expect(hash).toBeNull();
		// Content is unchanged.
		const fetched = await store.getById(created.id);
		expect(fetched?.name).toBe("Silvius");
		expect(fetched?.description).toBe("original");
	});

	test("duplicate in DB-only mode (content: null) copies the DB row without touching the filesystem", async () => {
		const dataRoot = await mkdtemp(join(tmpdir(), "vt-charstore-test-"));
		const db = await createDb(join(dataRoot, "test.db"));
		// No ContentStore → store runs in DB-only mode (folder null post-refactor).
		const store = new CharacterStore(db, { clock: fixedClock, idGenerator: idGen });
		const created = await store.create({ name: "Aria", description: "db only", avatarExt: "png" });
		const copy = await store.duplicate(created.id);
		expect(copy.name).toBe("Aria (copy)");
		expect(copy.description).toBe("db only");
		expect(copy.avatarExt).toBe("png");
		// getById still works in DB-only mode (no folder override, no migration).
		const fetched = await store.getById(copy.id);
		expect(fetched?.name).toBe("Aria (copy)");
		// dataRoot holds only SQLite files — no characters/ directory or flat character files created.
		const dataEntries = (await readdir(dataRoot)).filter((name) => !name.startsWith("test.db"));
		expect(dataEntries).toEqual([]);
		await expect(stat(join(dataRoot, CHARS))).rejects.toThrow();
	});

	// ── Group (b): orthogonal coverage debt — pure-DB methods the refactor does not touch ──

	test("archive / unarchive flip status and return the character", async () => {
		const { store } = await setup();
		const created = await store.create({ name: "Aria" });
		expect(created.status).toBe("active");

		const archived = await store.archive(created.id);
		expect(archived.status).toBe("archived");
		expect((await store.getById(created.id))?.status).toBe("archived");

		const restored = await store.unarchive(created.id);
		expect(restored.status).toBe("active");
		expect((await store.getById(created.id))?.status).toBe("active");
	});

	test("listAll returns only active characters", async () => {
		const { store } = await setup();
		const a = await store.create({ name: "Aria One" });
		const b = await store.create({ name: "Bria Two" });
		const c = await store.create({ name: "Cria Three" });
		await store.archive(c.id);

		const all = await store.listAll();
		const ids = all.map((x) => x.id);
		expect(ids).toContain(a.id);
		expect(ids).toContain(b.id);
		expect(ids).not.toContain(c.id);
	});

	test("search is case-insensitive name LIKE", async () => {
		const { store } = await setup();
		await store.create({ name: "Aria" });
		await store.create({ name: "briaRia" });
		await store.create({ name: "Claude" });

		const ria = await store.search("ria");
		expect(ria.map((x) => x.name).sort()).toEqual(["Aria", "briaRia"]);

		const upper = await store.search("RIA");
		expect(upper.map((x) => x.name).sort()).toEqual(["Aria", "briaRia"]);
	});

	test("setFolderAvatar / setFolderAvatarFull stamp ext and clear the legacy asset id", async () => {
		const { store } = await setup();
		// create with legacy asset ids set; no getById before the point-updates, so the
		// lazy-migration blocks never fire.
		const created = await store.create({ name: "Aria", avatarAssetId: "asset_a", avatarFullAssetId: "asset_full" });

		await store.setFolderAvatar(created.id, "png");
		let fetched = await store.getById(created.id);
		expect(fetched?.avatarExt).toBe("png");
		expect(fetched?.avatarAssetId).toBeNull();

		await store.setFolderAvatarFull(created.id, "webp");
		fetched = await store.getById(created.id);
		expect(fetched?.avatarFullExt).toBe("webp");
		expect(fetched?.avatarFullAssetId).toBeNull();
	});

	test("setAvatarCropJson stores and clears crop geometry", async () => {
		const { store } = await setup();
		const created = await store.create({ name: "Aria" });
		await store.setAvatarCropJson(created.id, '{"x":0.1,"y":0.2}');
		expect((await store.getById(created.id))?.avatarCropJson).toBe('{"x":0.1,"y":0.2}');
		await store.setAvatarCropJson(created.id, null);
		expect((await store.getById(created.id))?.avatarCropJson).toBeNull();
	});

	test("setAvatarSourceAssetId stores and clears the source gallery id", async () => {
		const { store } = await setup();
		const created = await store.create({ name: "Aria" });
		await store.setAvatarSourceAssetId(created.id, "asset_src_1");
		expect((await store.getById(created.id))?.avatarSourceAssetId).toBe("asset_src_1");
		await store.setAvatarSourceAssetId(created.id, null);
		expect((await store.getById(created.id))?.avatarSourceAssetId).toBeNull();
	});

	test("setMediaFields updates avatar description and include toggles", async () => {
		const { store } = await setup();
		const created = await store.create({ name: "Aria" });
		await store.setMediaFields(created.id, {
			avatarDescription: "a storm mage",
			includeGalleryInPrompt: true,
			includeAvatarInPrompt: true,
		});
		const fetched = await store.getById(created.id);
		expect(fetched?.avatarDescription).toBe("a storm mage");
		expect(fetched?.includeGalleryInPrompt).toBe(true);
		expect(fetched?.includeAvatarInPrompt).toBe(true);
	});
});

// DB-only setup (no CharacterFolder): isolates the DB-column contract from VTF
// folder serialization, so the assertions below test ONLY whether each method
// preserves every content column — the exact surface where the avatarFullExt
// data-loss bug (finding #4) and the includeGallery/Avatar drift (see duplicate
// test below) live.
async function setupDbOnly() {
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-charstore-test-"));
	const db = await createDb(join(dataRoot, "test.db"));
	const store = new CharacterStore(db, { clock: fixedClock, idGenerator: idGen });
	return { dataRoot, db, store };
}

// ERA-2 drift guard. Two layers:
//  (1) Compile-time: FULL_CONTENT is typed Required<CreateCharacterData>, so any
//      field added to CreateCharacterData forces this fixture (and thus every
//      assertion below) to cover it, or TypeScript errors here.
//  (2) Behavioural: expectContentFields() checks every fixture field survives
//      each method, so a method that forgets to carry a field fails the test.
// Avatar ext/asset fields are also populated with non-null sentinels because
// setupDbOnly runs with folder: null (no folder-file I/O is triggered).
describe("CharacterStore — field-preservation drift guard (ERA-2)", () => {
	// Distinct sentinel per field so a no-op carry (field silently left at the
	// DB default) is caught rather than masked by an equal default value.
	const FULL_CONTENT: Required<CreateCharacterData> = {
		name: "Aria",
		description: "storm mage",
		personalitySummary: "electric",
		defaultScenario: "tavern, stormy night",
		firstMessage: "Lightning crackles.",
		mesExample: "<START>\n{{user}}: hi\n{{char}}: hm",
		mesExampleMode: "always",
		mesExampleDepth: 4,
		alternateGreetings: ["Alt greeting one"],
		postHistoryInstructions: "keep going",
		creatorNotes: "creator notes",
		characterBook: { entries: [{ keys: ["storm"] }] },
		depthPrompt: "at depth",
		depthPromptDepth: 3,
		depthPromptRole: "system",
		extensions: { source: "test" },
		systemPrompt: "be vivid",
		tags: ["wizard", "storm"],
		avatarAssetId: "asset_thumb_1",
		avatarFullAssetId: "asset_full_1",
		avatarCropJson: '{"x":0.1,"y":0.2,"width":0.8,"height":0.8}',
		avatarExt: "png",
		avatarFullExt: "webp",
		avatarSourceAssetId: "asset_src_1",
		includeGalleryInPrompt: true,
		includeAvatarInPrompt: true,
		avatarDescription: "an electric portrait",
	};

	// Every field flipped to a distinct second sentinel so the update path can
	// detect a missing `if (data.X !== undefined)` guard — the field would stay
	// at the pre-update value and the assertion would fail. Note:
	// CharacterStore.update() deliberately does not map avatarSourceAssetId
	// (the sole writer is setAvatarSourceAssetId — D8/Bug #3 salvage invariant),
	// so only the 5 update-mapped avatar fields flip.
	const UPDATED_CONTENT: Required<CreateCharacterData> = {
		name: "Aria Renamed",
		description: "fire mage",
		personalitySummary: "burning",
		defaultScenario: "desert, noon",
		firstMessage: "Embers rise.",
		mesExample: "<START>\n{{user}}: yo\n{{char}}: hey",
		mesExampleMode: "on-first",
		mesExampleDepth: 2,
		alternateGreetings: ["Different alt"],
		postHistoryInstructions: "stop here",
		creatorNotes: "new notes",
		characterBook: { entries: [{ keys: ["fire"] }] },
		depthPrompt: "new depth",
		depthPromptDepth: 5,
		depthPromptRole: "user",
		extensions: { source: "test2" },
		systemPrompt: "be terse",
		tags: ["pyromancer", "ash"],
		avatarAssetId: "asset_thumb_2",
		avatarFullAssetId: "asset_full_2",
		avatarCropJson: '{"x":0.3,"y":0.4,"width":0.5,"height":0.5}',
		avatarExt: "jpg",
		avatarFullExt: "png",
		avatarSourceAssetId: "asset_src_2",
		includeGalleryInPrompt: false,
		includeAvatarInPrompt: false,
		avatarDescription: "a scorched portrait",
	};

	// Assert every content field of `actual` equals the sentinel in `expected`.
	// Iterates the fixture keys, so adding a field to the fixture auto-extends
	// every call site. `skip` is for managed transforms (duplicate suffixes name).
	function expectContentFields(
		actual: Character,
		expected: Required<CreateCharacterData>,
		skip: ReadonlySet<keyof CreateCharacterData> = new Set(),
	) {
		for (const key of Object.keys(expected) as (keyof CreateCharacterData)[]) {
			if (skip.has(key)) continue;
			expect(actual[key], `field "${key}" not preserved`).toEqual(expected[key]);
		}
	}

	test("create + getById round-trip preserves every content field (create insert + mapRow)", async () => {
		const { store } = await setupDbOnly();
		const created = await store.create(FULL_CONTENT);
		expectContentFields(created, FULL_CONTENT);
		const fetched = await store.getById(created.id);
		expect(fetched).not.toBeNull();
		expectContentFields(fetched!, FULL_CONTENT);
	});

	test("duplicate preserves every content field except name (which gets the (copy) suffix)", async () => {
		const { store } = await setupDbOnly();
		const original = await store.create(FULL_CONTENT);
		const copy = await store.duplicate(original.id);
		expect(copy.id).not.toBe(original.id);
		expect(copy.name).toBe(`${FULL_CONTENT.name} (copy)`);
		// Regression catch: this assertion is what surfaced that duplicate() used
		// to drop includeGalleryInPrompt / includeAvatarInPrompt / avatarDescription
		// (same drift disease as the avatarFullExt data-loss bug, finding #4).
		expectContentFields(copy, FULL_CONTENT, new Set(["name"]));
	});

	test("update with a full second payload changes every content field", async () => {
		const { store } = await setupDbOnly();
		const created = await store.create(FULL_CONTENT);
		const updated = await store.update(created.id, UPDATED_CONTENT);
		// Deliberate contract (owner-confirmed 2026-11-16, D8/Bug #3 invariant):
		// CharacterStore.update() intentionally does not map avatarSourceAssetId;
		// the sole writer is setAvatarSourceAssetId.
		const updateSkip = new Set<keyof CreateCharacterData>(["avatarSourceAssetId"]);
		expectContentFields(updated, UPDATED_CONTENT, updateSkip);
		expect(updated.avatarSourceAssetId).toBe(FULL_CONTENT.avatarSourceAssetId);
		const fetched = await store.getById(created.id);
		expectContentFields(fetched!, UPDATED_CONTENT, updateSkip);
		expect(fetched!.avatarSourceAssetId).toBe(FULL_CONTENT.avatarSourceAssetId);
	});
});

describe("CharacterStore ↔ CharacterDirectoryRegistry (HUMAN_READABLE_FOLDERS HRF-3d)", () => {
	// Builds the full store set on an EXISTING data root + open DB — the
	// "restart" shape: a second ContentStore + registry + stores over the same
	// install (parameterized so the restart pins below need no copied setup).
	async function buildStores(dataRoot: string, db: Awaited<ReturnType<typeof createDb>>) {
		const content = new ContentStore({ fileStore: createFileStore(dataRoot) });
		const folder = new CharacterFolder(content);
		const registry = new CharacterDirectoryRegistry(content);
		await registry.init();
		const store = new CharacterStore(db, { folder, registry, clock: fixedClock, idGenerator: idGen });
		return { content, folder, registry, store };
	}

	async function setupWithRegistry() {
		const dataRoot = await mkdtemp(join(tmpdir(), "vt-charstore-reg-"));
		const db = await createDb(join(dataRoot, "test.db"));
		return { dataRoot, db, ...(await buildStores(dataRoot, db)) };
	}

	test("resolveFolderName delegates to the registry and follows a directory rename", async () => {
		const { store, registry } = await setupWithRegistry();
		const char = await store.create({ name: "Andrea", description: "x" });

		// HRF-4: create chooses a human-readable directory name derived from the
		// display name (not the opaque id).
		expect(await store.resolveFolderName(char.id)).toBe("andrea");

		// A rename through the registry is still followed by the store resolver.
		await registry.renameDirectory(char.id, "andrea-v2");
		expect(await store.resolveFolderName(char.id)).toBe("andrea-v2");
	});

	test("a name-change update re-targets the directory naming; content stays in the row (SU-4/C)", async () => {
		const { store, content } = await setupWithRegistry();
		const char = await store.create({ name: "Oliver", description: "v1" });
		expect(await store.resolveFolderName(char.id)).toBe("oliver");

		// A real name change re-targets the reserved directory name (the row is
		// updated; no folder is written or renamed — SU-4/C).
		await store.update(char.id, { name: "Oliver Smith", description: "v2" });

		expect(await store.resolveFolderName(char.id)).toBe("oliver-smith");
		await expect(content.readEntityTextFile(CHARS, "oliver-smith", "profile.md")).resolves.toBeNull();
		const fetched = await store.getById(char.id);
		expect(fetched?.description).toBe("v2");
	});

	test("without a registry wired, resolution falls back to the opaque id (unit-test mode)", async () => {
		const { store } = await setup(); // no registry
		const char = await store.create({ name: "Andrea", description: "x" });
		expect(await store.resolveFolderName(char.id)).toBe(char.id);
	});

	// SU-10/B: the supervisor's rehearsal defect — after profile.md left the
	// folders, a media-materialized folder resolved for nothing and every save
	// or named-version switch answered HTTP 500. The identity file keeps the
	// folder owned across a restart; a folder-less character keeps a name via
	// the read path's re-reservation.
	test("a folder materialized by a media write resolves after a restart (identity file)", async () => {
		const { dataRoot, db, content, store } = await setupWithRegistry();
		const char = await store.create({ name: "Andrea", description: "x" });
		// The first media write materializes the folder — and the registry's
		// folder-write listener stamps its identity file (SU-10/B).
		await content.writeBinary(CHARS, "andrea", "avatar.png", new Uint8Array([1, 2, 3]));

		// Restart: fresh stores over the SAME data root and DB.
		const fresh = await buildStores(dataRoot, db);
		expect(await fresh.store.resolveFolderName(char.id)).toBe("andrea");

		// Saving the restarted character renames the folder — resolved through
		// the identity file, no profile.md involved.
		await fresh.store.update(char.id, { name: "Andrea Storm" });
		expect(await fresh.store.resolveFolderName(char.id)).toBe("andrea-storm");
		expect(await fresh.content.readBinary(CHARS, "andrea-storm", "avatar.png")).not.toBeNull();
		expect(await fresh.content.entityFolderExists(CHARS, "andrea")).toBe(false);
	});

	test("a character without any folder saves after a restart (re-reserved name)", async () => {
		const { dataRoot, db, store } = await setupWithRegistry();
		const char = await store.create({ name: "Bea", description: "x" });
		expect(await store.resolveFolderName(char.id)).toBe("bea");

		// Restart: the reservation was in-memory only and is forgotten.
		const fresh = await buildStores(dataRoot, db);

		// Before SU-10/B this threw ("has no directory") — the update now
		// resolves against a freshly reserved name and lands the row write.
		await fresh.store.update(char.id, { name: "New Name", description: "y" });
		expect(await fresh.store.resolveFolderName(char.id)).toBe("new-name");
	});

	test("getById re-reserves a restart-forgotten name so the first media write lands at the display-derived folder", async () => {
		const { dataRoot, db, content, store } = await setupWithRegistry();
		const char = await store.create({ name: "Bea", description: "x" });

		// Restart: the reservation was in-memory only.
		const fresh = await buildStores(dataRoot, db);

		// The read re-establishes the reservation (getById → ensureReservation).
		await fresh.store.getById(char.id);
		expect(await fresh.store.resolveFolderName(char.id)).toBe("bea");
		// ... so the first media write after the restart materializes the folder
		// at the display-derived name, owned by its identity file — not at the
		// opaque-id fallback.
		await fresh.content.writeBinary(CHARS, "bea", "avatar.png", new Uint8Array([1, 2, 3]));
		expect(await fresh.content.entityFolderExists(CHARS, "bea")).toBe(true);
		expect(await fresh.registry.resolve(char.id)).toBe("bea");
		expect(await Bun.file(join(dataRoot, CHARS, "bea", CHARACTER_IDENTITY_FILE)).text()).toBe(`${char.id}\n`);
	});
});

describe("CharacterStore directory lifecycle (HUMAN_READABLE_FOLDERS HRF-4)", () => {
	async function setupWithRegistry() {
		const dataRoot = await mkdtemp(join(tmpdir(), "vt-hrf4-"));
		const db = await createDb(join(dataRoot, "test.db"));
		const content = new ContentStore({ fileStore: createFileStore(dataRoot) });
		const folder = new CharacterFolder(content);
		const registry = new CharacterDirectoryRegistry(content);
		await registry.init();
		const store = new CharacterStore(db, { folder, registry, clock: fixedClock, idGenerator: idGen });
		return { dataRoot, db, content, folder, registry, store };
	}

	test("create derives a human-readable directory name from the display name", async () => {
		const { store } = await setupWithRegistry();
		const char = await store.create({ name: "Andrea Storm", description: "x" });
		expect(await store.resolveFolderName(char.id)).toBe("andrea-storm");
	});

	test("two characters with the same display name get deterministically suffixed directories", async () => {
		const { store } = await setupWithRegistry();
		const a = await store.create({ name: "Oliver", description: "x" });
		const b = await store.create({ name: "Oliver", description: "y" });
		expect(await store.resolveFolderName(a.id)).toBe("oliver");
		expect(await store.resolveFolderName(b.id)).toBe("oliver-2");
		// Both characters remain independently readable.
		const charA = await store.getById(a.id);
		const charB = await store.getById(b.id);
		expect(charA?.description).toBe("x");
		expect(charB?.description).toBe("y");
	});

	test("duplicate gets a suffixed directory (\"<name> (copy)\" → <name>-copy)", async () => {
		const { store } = await setupWithRegistry();
		const original = await store.create({ name: "Zack", description: "x" });
		expect(await store.resolveFolderName(original.id)).toBe("zack");
		const copy = await store.duplicate(original.id);
		// "Zack (copy)" slugs to "zack-copy".
		expect(await store.resolveFolderName(copy.id)).toBe("zack-copy");
	});

	test("a degenerate display name (no alphanumerics) falls back to the opaque id", async () => {
		const { store } = await setupWithRegistry();
		const char = await store.create({ name: "!!!", description: "x" });
		expect(await store.resolveFolderName(char.id)).toBe(char.id);
	});

	test("a no-op same-name update does not rename the directory", async () => {
		const { store } = await setupWithRegistry();
		const char = await store.create({ name: "Andrea", description: "x" });
		expect(await store.resolveFolderName(char.id)).toBe("andrea");
		// Re-asserting the same name — derived slug matches current dir → no-op.
		await store.update(char.id, { name: "Andrea" });
		expect(await store.resolveFolderName(char.id)).toBe("andrea");
	});

	test("an update that changes only non-name fields does not touch the directory", async () => {
		const { store } = await setupWithRegistry();
		const char = await store.create({ name: "Andrea", description: "x" });
		await store.update(char.id, { description: "y" });
		expect(await store.resolveFolderName(char.id)).toBe("andrea");
	});

	test("after delete, a materialized directory is removed (media cleanup)", async () => {
		const { store, content } = await setupWithRegistry();
		const char = await store.create({ name: "Andrea", description: "x" });
		// Materialize the directory with media — the shape of an existing
		// install (create reserves the name; SU-4/C writes no text folder).
		const dir = await store.resolveFolderName(char.id);
		await content.writeBinary(CHARS, dir, "avatar.png", new Uint8Array([1, 2, 3]));
		expect(await content.entityFolderExists(CHARS, "andrea")).toBe(true);
		await store.delete(char.id);
		expect(await content.entityFolderExists(CHARS, "andrea")).toBe(false);
	});
});

describe("CharacterStore data integrity across rename (HUMAN_READABLE_FOLDERS HRF-4)", () => {
	async function setupWithRegistry() {
		const dataRoot = await mkdtemp(join(tmpdir(), "vt-hrf4-integrity-"));
		const db = await createDb(join(dataRoot, "test.db"));
		const content = new ContentStore({ fileStore: createFileStore(dataRoot) });
		const folder = new CharacterFolder(content);
		const registry = new CharacterDirectoryRegistry(content);
		await registry.init();
		const store = new CharacterStore(db, { folder, registry, clock: fixedClock, idGenerator: idGen });
		return { dataRoot, db, content, folder, registry, store };
	}

	test("rename preserves vt.storage_id (immutable identity never follows the display name)", async () => {
		const { store, content, folder } = await setupWithRegistry();
		const char = await store.create({ name: "Oliver", description: "x" });
		// Seed the materialized directory (a reconciled/legacy install shape):
		// create reserves the name but no longer writes profile.md (SU-4/C).
		const seedDir = await store.resolveFolderName(char.id);
		await folder.writeVtfFolder(seedDir, toVtfContent((await store.getById(char.id))!), char.id);
		await store.update(char.id, { name: "Oliver Smith" });

		// profile.md in the renamed directory still carries the ORIGINAL id.
		const profileText = await content.readEntityTextFile(CHARS, "oliver-smith", "profile.md");
		expect(profileText).not.toBeNull();
		expect(parseProfileMd(profileText!).storageId).toBe(char.id);
	});

	test("getById returns the renamed character with the new name and same id", async () => {
		const { store } = await setupWithRegistry();
		const char = await store.create({ name: "Oliver", description: "x" });
		await store.update(char.id, { name: "Oliver Smith" });
		const reread = await store.getById(char.id);
		expect(reread).not.toBeNull();
		expect(reread!.id).toBe(char.id);
		expect(reread!.name).toBe("Oliver Smith");
	});

	test("a folder-resident avatar survives a rename (moves with the directory)", async () => {
		const { store, content } = await setupWithRegistry();
		const char = await store.create({ name: "Andrea", description: "x" });
		const dir = await store.resolveFolderName(char.id);
		// Simulate an avatar upload (what AssetService does): write bytes + flip ext.
		const AVATAR = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xaa]);
		await content.writeBinary(CHARS, dir, "avatar.png", AVATAR);
		await store.setFolderAvatar(char.id, "png");

		// Rename the character.
		await store.update(char.id, { name: "Andrea Storm" });
		const newDir = await store.resolveFolderName(char.id);
		expect(newDir).toBe("andrea-storm");

		// The avatar moved with the directory and is readable from the new name.
		const bytes = await content.readBinary(CHARS, newDir, "avatar.png");
		expect(bytes).not.toBeNull();
		expect(bytes!).toEqual(AVATAR);
		// The old directory (and its avatar) is gone.
		expect(await content.readBinary(CHARS, "andrea", "avatar.png")).toBeNull();
	});

	test("a chain of renames (A → B → C) follows each name change", async () => {
		const { store } = await setupWithRegistry();
		const char = await store.create({ name: "Alpha", description: "x" });
		expect(await store.resolveFolderName(char.id)).toBe("alpha");
		await store.update(char.id, { name: "Beta" });
		expect(await store.resolveFolderName(char.id)).toBe("beta");
		await store.update(char.id, { name: "Gamma Delta" });
		expect(await store.resolveFolderName(char.id)).toBe("gamma-delta");
		// The character is still fully readable at the end of the chain.
		const reread = await store.getById(char.id);
		expect(reread?.name).toBe("Gamma Delta");
	});

	test("a rename to a name that slugifies identically is a no-op (Oliver! → Oliver)", async () => {
		const { store } = await setupWithRegistry();
		const char = await store.create({ name: "Oliver!", description: "x" });
		expect(await store.resolveFolderName(char.id)).toBe("oliver");
		// Both "Oliver!" and "Oliver" slug to "oliver" — no rename needed.
		await store.update(char.id, { name: "Oliver" });
		expect(await store.resolveFolderName(char.id)).toBe("oliver");
	});

	test("two characters whose names slug-collide get distinct suffixes", async () => {
		const { store } = await setupWithRegistry();
		const a = await store.create({ name: "Oliver", description: "x" });
		const b = await store.create({ name: "Oliver!", description: "y" }); // also "oliver"
		expect(await store.resolveFolderName(a.id)).toBe("oliver");
		expect(await store.resolveFolderName(b.id)).toBe("oliver-2");
	});

	test("concurrent renames of different characters to the same name never overwrite a peer", async () => {
		const { dataRoot, store, folder } = await setupWithRegistry();
		const a = await store.create({ name: "Alpha", description: "a" });
		const b = await store.create({ name: "Beta", description: "b" });
		// Seed materialized directories (a reconciled/legacy install shape) so the
		// renames below are real filesystem renames.
		await folder.writeVtfFolder(await store.resolveFolderName(a.id), toVtfContent((await store.getById(a.id))!), a.id);
		await folder.writeVtfFolder(await store.resolveFolderName(b.id), toVtfContent((await store.getById(b.id))!), b.id);
		await Promise.all([
			store.update(a.id, { name: "Oliver" }),
			store.update(b.id, { name: "Oliver" }),
		]);
		const dirA = await store.resolveFolderName(a.id);
		const dirB = await store.resolveFolderName(b.id);
		expect([dirA, dirB].sort()).toEqual(["oliver", "oliver-2"]);
		expect(dirA).not.toBe(dirB);
		const reloadedA = await store.getById(a.id);
		const reloadedB = await store.getById(b.id);
		expect(reloadedA).toMatchObject({ id: a.id, name: "Oliver", description: "a" });
		expect(reloadedB).toMatchObject({ id: b.id, name: "Oliver", description: "b" });
		expect(parseProfileMd(await Bun.file(join(dataRoot, CHARS, dirA!, "profile.md")).text()).storageId).toBe(a.id);
		expect(parseProfileMd(await Bun.file(join(dataRoot, CHARS, dirB!, "profile.md")).text()).storageId).toBe(b.id);
	});

	test("a case-only display-name update does not churn a lowercase directory", async () => {
		const { store, content, folder } = await setupWithRegistry();
		const char = await store.create({ name: "Andrea", description: "x" });
		// Seed the materialized directory (a reconciled/legacy install shape).
		await folder.writeVtfFolder(await store.resolveFolderName(char.id), toVtfContent((await store.getById(char.id))!), char.id);
		await store.update(char.id, { name: "ANDREA" });
		expect(await store.resolveFolderName(char.id)).toBe("andrea");
		expect(await content.entityFolderExists(CHARS, "andrea")).toBe(true);
		expect((await store.getById(char.id))?.name).toBe("ANDREA");
	});

	test("deleting one of a same-named pair does NOT auto-reclaim its base name for the survivor", async () => {
		const { store } = await setupWithRegistry();
		const a = await store.create({ name: "Oliver", description: "x" });
		const b = await store.create({ name: "Oliver", description: "y" });
		expect(await store.resolveFolderName(b.id)).toBe("oliver-2");
		await store.delete(a.id); // removes "oliver"
		// The survivor stays at "oliver-2" — no surprising auto-rename.
		expect(await store.resolveFolderName(b.id)).toBe("oliver-2");
		expect(await store.getById(b.id)).not.toBeNull();
	});

	test("duplicating twice yields distinct suffixes for the copies", async () => {
		const { store } = await setupWithRegistry();
		const original = await store.create({ name: "Zack", description: "x" });
		const copy1 = await store.duplicate(original.id);
		const copy2 = await store.duplicate(original.id);
		// Both copies are "Zack (copy)" → slug "zack-copy"; the second is suffixed.
		expect(await store.resolveFolderName(copy1.id)).toBe("zack-copy");
		expect(await store.resolveFolderName(copy2.id)).toBe("zack-copy-2");
		// All three are independently readable.
		expect((await store.getById(original.id))?.name).toBe("Zack");
		expect((await store.getById(copy1.id))?.name).toBe("Zack (copy)");
		expect((await store.getById(copy2.id))?.name).toBe("Zack (copy)");
	});

	test("a renamed character is rediscovered after a simulated restart (fresh registry scans disk)", async () => {
		const { store, content, folder, db } = await setupWithRegistry();
		const char = await store.create({ name: "Oliver", description: "v1" });
		// Seed the materialized directory (a reconciled/legacy install shape):
		// the fresh registry below identifies the character via its storage_id.
		await folder.writeVtfFolder(await store.resolveFolderName(char.id), toVtfContent((await store.getById(char.id))!), char.id);
		await store.update(char.id, { name: "Oliver Smith", description: "v2" });
		expect(await store.resolveFolderName(char.id)).toBe("oliver-smith");

		// Simulate a server restart: a brand-new registry + store scan from disk.
		const freshRegistry = new CharacterDirectoryRegistry(content);
		await freshRegistry.init();
		const freshStore = new CharacterStore(db, { folder, registry: freshRegistry, clock: fixedClock, idGenerator: idGen });

		// Identity lives in profile.md, not the basename — the fresh registry
		// finds the character at its renamed folder.
		expect(await freshRegistry.resolve(char.id)).toBe("oliver-smith");
		const reread = await freshStore.getById(char.id);
		expect(reread?.name).toBe("Oliver Smith");
		expect(reread?.description).toBe("v2");
	});

	test("reconcile after restart does not rename a consistent tree (no thrash)", async () => {
		const { store, content } = await setupWithRegistry();
		const char = await store.create({ name: "Andrea", description: "x" });
		const dir = await store.resolveFolderName(char.id);
		const AVATAR = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
		await content.writeBinary(CHARS, dir, "avatar.png", AVATAR);

		// Fresh registry (restart) + reconcile.
		const freshRegistry = new CharacterDirectoryRegistry(content);
		await freshRegistry.init();
		const repairs = await freshRegistry.reconcile();
		expect(repairs).toEqual([]); // andrea ↔ profile name Andrea → consistent
		// Avatar intact — reconcile never touched the consistent directory.
		expect(await content.readBinary(CHARS, "andrea", "avatar.png")).toEqual(AVATAR);
	});

	test("reconcile is retired (SU-4/C): a renamed directory keeps resolving via storage_id and is not undone", async () => {
		const { store, content, registry, folder } = await setupWithRegistry();
		const char = await store.create({ name: "Oliver", description: "x" });
		// Seed the materialized directory (a reconciled/legacy install shape) so
		// the rename below moves a real directory.
		await folder.writeVtfFolder(await store.resolveFolderName(char.id), toVtfContent((await store.getById(char.id))!), char.id);
		// The rename moves the directory; SU-4/C leaves its profile stale (the
		// profile is no longer the basename authority).
		await store.update(char.id, { name: "Oliver Smith" });
		const profileText = await content.readEntityTextFile(CHARS, "oliver-smith", "profile.md");
		expect(parseProfileMd(profileText!).profile.name).toBe("Oliver");

		// Simulate a restart: a fresh registry still resolves the character via
		// storage_id at its renamed directory, and reconcile does NOT undo the
		// rename (a profile-derived basename repair would fight every rename).
		const freshRegistry = new CharacterDirectoryRegistry(content);
		await freshRegistry.init();
		expect(await freshRegistry.resolve(char.id)).toBe("oliver-smith");
		expect(await freshRegistry.reconcile()).toEqual([]);
		expect(await freshRegistry.resolve(char.id)).toBe("oliver-smith");
		// storage_id survived; the row carries the new name.
		const profileAfter = await content.readEntityTextFile(CHARS, "oliver-smith", "profile.md");
		expect(parseProfileMd(profileAfter!).storageId).toBe(char.id);
		expect((await store.getById(char.id))?.name).toBe("Oliver Smith");
	});

	test("an injected rename failure leaves the row updated and the old directory in place (SU-4/C: best-effort cosmetics)", async () => {
		const dataRoot = await mkdtemp(join(tmpdir(), "vt-hrf4-rename-failure-"));
		const db = await createDb(join(dataRoot, "test.db"));
		const realFileStore = createFileStore(dataRoot);
		const failingFileStore: FileStore = {
			...realFileStore,
			rename: async () => {
				throw new Error("injected directory rename failure");
			},
		};
		const failingContent = new ContentStore({ fileStore: failingFileStore });
		const failingFolder = new CharacterFolder(failingContent);
		const registry = new CharacterDirectoryRegistry(failingContent);
		await registry.init();
		const store = new CharacterStore(db, { folder: failingFolder, registry, clock: fixedClock, idGenerator: idGen });
		const char = await store.create({ name: "Oliver", description: "before" });
		// Seed the materialized directory (a reconciled/legacy install shape) so
		// the update below attempts a real, failing filesystem rename.
		const seedDir = await store.resolveFolderName(char.id);
		await failingFolder.writeVtfFolder(seedDir, toVtfContent((await store.getById(char.id))!), char.id);

		// The DB row write succeeds first; only the cosmetic filesystem rename is
		// injected to fail.
		await expect(store.update(char.id, { name: "Oliver Smith", description: "after" }))
			.rejects.toThrow("injected directory rename failure");

		// SU-4/C: there is no write-before-rename anymore, so a failed cosmetic
		// rename cannot self-heal from a rewritten profile — the old directory
		// stays under its old name (still mapped by its seeded storage_id) and
		// the ROW carries the new name. Reads stay correct; the next name-change
		// update retries the rename.
		expect(await registry.resolve(char.id)).toBe("oliver");
		expect(await failingContent.entityFolderExists(CHARS, "oliver")).toBe(true);
		expect(await failingContent.entityFolderExists(CHARS, "oliver-smith")).toBe(false);
		const stalePathProfile = await failingContent.readEntityTextFile(CHARS, "oliver", "profile.md");
		expect(stalePathProfile).not.toBeNull();
		const parsed = parseProfileMd(stalePathProfile!);
		expect(parsed.storageId).toBe(char.id);
		expect(parsed.profile.name).toBe("Oliver"); // the seeded profile — the row moved ahead of it

		// Reads remain available in the same process despite update() reporting the
		// cosmetic rename error.
		const stillReadable = await store.getById(char.id);
		expect(stillReadable?.id).toBe(char.id);
		expect(stillReadable?.name).toBe("Oliver Smith");
		expect(stillReadable?.description).toBe("after");

		// Simulate restart with a healthy filesystem: the directory is still found
		// via its storage_id, reconcile derives the target from the profile's
		// (old) name and correctly leaves the consistent tree alone.
		const healthyContent = new ContentStore({ fileStore: realFileStore });
		const healthyRegistry = new CharacterDirectoryRegistry(healthyContent);
		await healthyRegistry.init();
		expect(await healthyRegistry.resolve(char.id)).toBe("oliver");
		expect(await healthyRegistry.reconcile()).toEqual([]);

		const healthyStore = new CharacterStore(db, {
			folder: new CharacterFolder(healthyContent),
			registry: healthyRegistry,
			clock: fixedClock,
			idGenerator: idGen,
		});
		const recovered = await healthyStore.getById(char.id);
		expect(recovered?.id).toBe(char.id);
		expect(recovered?.name).toBe("Oliver Smith");
		expect(recovered?.description).toBe("after");

		// C1's recovery contract carries over: the NEXT name-change update lands
		// the rename itself — it writes the row and renames the current directory.
		await healthyStore.update(char.id, { name: "Oliver Smith II" });
		expect(await healthyStore.resolveFolderName(char.id)).toBe("oliver-smith-ii");
		expect((await healthyStore.getById(char.id))?.name).toBe("Oliver Smith II");
		expect(await healthyContent.entityFolderExists(CHARS, "oliver")).toBe(false);
		expect(await healthyContent.entityFolderExists(CHARS, "oliver-smith-ii")).toBe(true);
	});

	test("reconcile after an interrupted rename renames nothing — reads recover by storage_id, the next name-change update lands the rename (C1)", async () => {
		const { store, content, folder } = await setupWithRegistry();
		const char = await store.create({ name: "Oliver", description: "x" });
		// Seed the materialized directory (a reconciled/legacy install shape):
		// SU-4/C writes no folder at create, so the interrupted rename below must
		// have a real directory to interrupt.
		await folder.writeVtfFolder(await store.resolveFolderName(char.id), toVtfContent((await store.getById(char.id))!), char.id);
		await store.update(char.id, { name: "Oliver Smith" });
		// Simulate an interrupted rename: manually move the renamed dir to a
		// stale name out-of-band.
		await content.renameEntityFolder(CHARS, "oliver-smith", "stale-mid-rename");

		// Fresh registry (restart) discovers the character at the stale name.
		const freshRegistry = new CharacterDirectoryRegistry(content);
		await freshRegistry.init();
		expect(await freshRegistry.resolve(char.id)).toBe("stale-mid-rename");
		// SU-4/C retired the profile-derived repair — the folder stays put.
		expect(await freshRegistry.reconcile()).toEqual([]);
		expect(await freshRegistry.resolve(char.id)).toBe("stale-mid-rename");
		expect(await content.entityFolderExists(CHARS, "stale-mid-rename")).toBe(true);
		expect(await content.entityFolderExists(CHARS, "oliver-smith")).toBe(false);

		// Reads are intact at the stale name: the registry resolves by
		// vt.storage_id, which never needs the basename.
		const reread = await store.getById(char.id);
		expect(reread?.id).toBe(char.id);
		expect(reread?.name).toBe("Oliver Smith");

		// The next name-change update performs the rename itself
		// (registry write-through, HRF-4) — no start-up repair is needed.
		await store.update(char.id, { name: "Oliver Smith II" });
		expect(await store.resolveFolderName(char.id)).toBe("oliver-smith-ii");
		expect((await store.getById(char.id))?.name).toBe("Oliver Smith II");
	});

	test("a non-ASCII-only display name falls back to the opaque id (no empty/invalid dir)", async () => {
		const { store } = await setupWithRegistry();
		// "Андреа" has no [a-z0-9] → sanitize → "" → opaque-id fallback.
		const char = await store.create({ name: "Андреа", description: "x" });
		expect(await store.resolveFolderName(char.id)).toBe(char.id);
		// The character is still fully readable.
		expect((await store.getById(char.id))?.name).toBe("Андреа");
	});
});

// Storage Unification SU-4/A pins: the character ROW is what the application
// shows — getById no longer overlays the VTF folder. Every fixture here has
// gone through the SU-3 reconcile pass first (the state an install is in once
// the storage code runs its first start: the pass copied each parsing folder's
// content into the row). On such a fixture the switch is invisible: the values
// getById showed while the folder won are the values the reconciled row holds.
// Folder files that must exist WITHOUT the store knowing (malformed / partial
// folders, post-pass drift) are written straight to disk or through
// CharacterFolder behind the store's back, so the ContentStore text cache
// stays cold and the reads hit the real files.
describe("CharacterStore — storage-unification pins (SU-4/A: the character row is what the application shows)", () => {
	/** Seed a fully-populated character row directly in the DB (steady state). */
	async function insertFullContentRow(db: Awaited<ReturnType<typeof setup>>["db"], id: string): Promise<void> {
		await db.run(sql`INSERT INTO characters (id, name, description, personality_summary, default_scenario, first_message, mes_example, mes_example_mode, mes_example_depth, alternate_greetings_json, post_history_instructions, creator_notes, depth_prompt, depth_prompt_depth, depth_prompt_role, system_prompt, tags_json, extensions_json, created_at, updated_at)
			VALUES (${id}, ${"Row Name"}, ${"row description"}, ${"row personality"}, ${"row scenario"}, ${"row first message"}, ${"row examples"}, ${"once"}, 9, ${JSON.stringify(["row alt"])}, ${"row post-history"}, ${"row notes"}, ${"row depth prompt"}, 8, ${"system"}, ${"row system prompt"}, ${JSON.stringify(["row-tag"])}, ${JSON.stringify({ rowOnly: "keep" })}, ${fixedClock.now()}, ${fixedClock.now()})`);
	}

	/** Assert the character shows exactly the seeded row's content (the row is what is shown). */
	function expectRowContent(fetched: Character | null, id: string): void {
		expect(fetched?.id).toBe(id);
		expect(fetched?.name).toBe("Row Name");
		expect(fetched?.description).toBe("row description");
		expect(fetched?.personalitySummary).toBe("row personality");
		expect(fetched?.defaultScenario).toBe("row scenario");
		expect(fetched?.firstMessage).toBe("row first message");
		expect(fetched?.mesExample).toBe("row examples");
		expect(fetched?.mesExampleMode).toBe("once");
		expect(fetched?.mesExampleDepth).toBe(9);
		expect(fetched?.alternateGreetings).toEqual(["row alt"]);
		expect(fetched?.postHistoryInstructions).toBe("row post-history");
		expect(fetched?.creatorNotes).toBe("row notes");
		expect(fetched?.depthPrompt).toBe("row depth prompt");
		expect(fetched?.depthPromptDepth).toBe(8);
		expect(fetched?.depthPromptRole).toBe("system");
		expect(fetched?.systemPrompt).toBe("row system prompt");
		expect(fetched?.tags).toEqual(["row-tag"]);
		expect(fetched?.extensions).toEqual({ rowOnly: "keep" });
	}

	/** Run the SU-3 reconcile pass on the fixture. Each test owns a fresh fixture DB, so the pass must run exactly once — a null stats means the completion marker was already present, which is a fixture bug. */
	async function runReconcile(dataRoot: string, db: Awaited<ReturnType<typeof setup>>["db"]): Promise<StorageReconcileStats> {
		const stats = await reconcileStorageIntoDb({ sqlite: db.$client, dataDir: dataRoot });
		if (!stats) throw new Error("fixture error: the reconcile pass did not run (completion marker already present)");
		return stats;
	}

	test("after the reconcile pass, a character whose folder disagreed with the row shows the former folder's text on getById", async () => {
		const { dataRoot, db, content, store } = await setup();
		const created = await store.create({
			name: "Folder Name",
			description: "folder description",
			personalitySummary: "folder personality",
			defaultScenario: "folder scenario",
			firstMessage: "folder first message",
			mesExample: "folder examples",
			mesExampleMode: "depth",
			mesExampleDepth: 6,
			alternateGreetings: ["folder alt"],
			postHistoryInstructions: "folder post-history",
			creatorNotes: "folder notes",
			depthPrompt: "folder depth prompt",
			depthPromptDepth: 2,
			depthPromptRole: "user",
			systemPrompt: "folder system prompt",
			tags: ["folder-tag"],
			extensions: { creator: "folder creator", character_version: "9.9", folderOnly: "keep" },
		});
		// SU-4/C: create no longer writes the folder — seed it (the reconciled
		// install shape) so the pass has a parsing folder to import from.
		await new CharacterFolder(content).writeVtfFolder(created.id, toVtfContent(created), created.id);
		// Behind the store's back: point every content column at a different value.
		await db.run(sql`UPDATE characters SET
			name = ${"Row Name"},
			description = ${"row description"},
			personality_summary = ${"row personality"},
			default_scenario = ${"row scenario"},
			first_message = ${"row first message"},
			mes_example = ${"row examples"},
			mes_example_mode = ${"once"},
			mes_example_depth = 9,
			alternate_greetings_json = ${JSON.stringify(["row alt"])},
			post_history_instructions = ${"row post-history"},
			creator_notes = ${"row notes"},
			depth_prompt = ${"row depth prompt"},
			depth_prompt_depth = 8,
			depth_prompt_role = ${"system"},
			system_prompt = ${"row system prompt"},
			tags_json = ${JSON.stringify(["row-tag"])},
			extensions_json = ${JSON.stringify({ rowOnly: "keep", creator: "row creator", character_version: "0.1" })}
			WHERE id = ${created.id}`);

		// SU-3: the parsing folder wins — its content is written over the row's
		// seventeen content fields, so the row now HOLDS the former folder's text.
		const stats = await runReconcile(dataRoot, db);
		expect(stats.characters.written).toBe(1);

		// SU-4/A: getById returns the row — the same values the folder's overlay
		// showed before the switch. Nothing the application shows moves.
		const fetched = await store.getById(created.id);
		expect(fetched?.name).toBe("Folder Name");
		expect(fetched?.description).toBe("folder description");
		expect(fetched?.personalitySummary).toBe("folder personality");
		expect(fetched?.defaultScenario).toBe("folder scenario");
		expect(fetched?.firstMessage).toBe("folder first message");
		expect(fetched?.mesExample).toBe("folder examples");
		expect(fetched?.mesExampleMode).toBe("depth");
		expect(fetched?.mesExampleDepth).toBe(6);
		expect(fetched?.alternateGreetings).toEqual(["folder alt"]);
		expect(fetched?.postHistoryInstructions).toBe("folder post-history");
		expect(fetched?.creatorNotes).toBe("folder notes");
		expect(fetched?.depthPrompt).toBe("folder depth prompt");
		expect(fetched?.depthPromptDepth).toBe(2);
		expect(fetched?.depthPromptRole).toBe("user");
		expect(fetched?.systemPrompt).toBe("folder system prompt");
		expect(fetched?.tags).toEqual(["folder-tag"]);
		expect(fetched?.extensions).toEqual({ creator: "folder creator", character_version: "9.9", folderOnly: "keep" });
	});

	test("after the reconcile pass, a row with no folder on disk shows the row's content in every field on getById", async () => {
		const { dataRoot, db, store } = await setup();
		const id = "char_nofolder_pin";
		await insertFullContentRow(db, id);

		// No folder exists → the pass counts the row `noFolder` and leaves it as-is.
		const stats = await runReconcile(dataRoot, db);
		expect(stats.characters.noFolder).toBe(1);

		expectRowContent(await store.getById(id), id);
	});

	test("after the reconcile pass, a folder without a readable profile.md never overrides — getById shows the row and the folder's other files are not read", async () => {
		const { dataRoot, db, store } = await setup();
		const id = "char_noprofile_pin";
		await insertFullContentRow(db, id);
		// The folder exists — instructions.json (readable!), extensions.json,
		// greetings/ — but profile.md is missing.
		const dir = join(dataRoot, CHARS, id);
		await mkdir(dir, { recursive: true });
		await Bun.write(join(dir, "instructions.json"), JSON.stringify({ system_prompt: "folder system prompt" }));
		await Bun.write(join(dir, "extensions.json"), "{}\n");
		await mkdir(join(dir, "greetings"), { recursive: true });
		await Bun.write(join(dir, "greetings", "_index.yaml"), "");

		// The pass counts it `noFolder` (no `profile.md` → no importable copy).
		const stats = await runReconcile(dataRoot, db);
		expect(stats.characters.noFolder).toBe(1);

		// SU-4/A reads no folder file at all: the row wins, and the folder's
		// readable instructions.json does NOT leak in either.
		const fetched = await store.getById(id);
		expectRowContent(fetched, id);
		expect(fetched?.systemPrompt).toBe("row system prompt");
	});

	test("a malformed profile.md (a degenerate parse) no longer overrides the row on getById — the plan: a file that exists but does not parse never overwrites the database", async () => {
		const { dataRoot, db, store } = await setup();
		const id = "char_badprofile_pin";
		await insertFullContentRow(db, id);
		// A present-but-unparseable profile.md: no frontmatter, no known sections.
		const dir = join(dataRoot, CHARS, id);
		await mkdir(dir, { recursive: true });
		await Bun.write(join(dir, "profile.md"), "this file is not a VTF profile\n");

		// SU-3 reconciled the install with this folder counted `degenerate`: the
		// row stands and the path is reported (the SU-8 file move will leave it
		// alone too). This pin CHANGES the behavior SU-1 pinned — the plan's
		// constraint decides, not the old lenient override.
		const stats = await runReconcile(dataRoot, db);
		expect(stats.characters.written).toBe(0);
		expect(stats.unresolved).toEqual([{ path: `characters/${id}`, reason: "degenerate" }]);

		// SU-4/A: the degenerate parse overrides nothing — the row is what the
		// application shows, in every field.
		const fetched = await store.getById(id);
		expectRowContent(fetched, id);
		expect(fetched?.status).toBe("active");
	});

	test("getById returns the row even when the folder drifts after the reconcile pass (the store reads no folder text)", async () => {
		const { dataRoot, db, content, store } = await setup();
		const created = await store.create({ name: "Row Name", description: "row description", firstMessage: "row first message" });
		await runReconcile(dataRoot, db); // row == folder at this point

		// Post-pass drift, behind the store's back: rewrite the folder with
		// different text (the SU-8 file move has not run; the folder is still there).
		const folder = new CharacterFolder(content);
		const before = await store.getById(created.id);
		await folder.writeVtfFolder(
			created.id,
			{ ...toVtfContent(before!), name: "Folder Name", description: "folder description" },
			created.id,
		);

		// SU-4/A: the row is what the application shows — the drifted folder is
		// invisible to the read.
		const fetched = await store.getById(created.id);
		expect(fetched?.name).toBe("Row Name");
		expect(fetched?.description).toBe("row description");
	});

	test("after the reconcile pass, listAll returns the row's content with no folder read", async () => {
		const { dataRoot, db, store } = await setup();
		const a = await store.create({ name: "Aria", description: "folder desc a" });
		await store.create({ name: "Bria", description: "folder desc b" });
		await runReconcile(dataRoot, db);
		// Post-pass drift on the row only — listAll never read the folder and
		// SU-4/A changes nothing about it.
		await db.run(sql`UPDATE characters SET name = ${"Row Aria"}, description = ${"row desc a"} WHERE id = ${a.id}`);

		const all = await store.listAll();
		expect(all.map((c) => c.name).sort()).toEqual(["Bria", "Row Aria"]);
		const rowA = all.find((c) => c.id === a.id)!;
		expect(rowA.name).toBe("Row Aria");
		expect(rowA.description).toBe("row desc a");
	});

	test("after the reconcile pass, search returns the row's content with no folder read", async () => {
		const { dataRoot, db, store } = await setup();
		const a = await store.create({ name: "Aria", description: "folder desc a" });
		await store.create({ name: "Bria", description: "folder desc b" });
		await runReconcile(dataRoot, db);
		await db.run(sql`UPDATE characters SET name = ${"Row Aria"}, description = ${"row desc a"} WHERE id = ${a.id}`);

		// search matches and shows the ROW's values (LIKE over the name column,
		// mapRow projection — no folder read on this path).
		const found = await store.search("Row A");
		expect(found.map((c) => c.id)).toEqual([a.id]);
		expect(found[0]?.name).toBe("Row Aria");
		expect(found[0]?.description).toBe("row desc a");
	});

	test("the co-author document built from a reconciled fixture equals the one built from the folder's text (getProfileMdText is unchanged by the overlay removal)", async () => {
		const { dataRoot, db, content, store } = await setup();
		const created = await store.create({
			name: "Doc Name",
			description: "doc description",
			firstMessage: "doc first message",
			alternateGreetings: ["doc alt"],
			systemPrompt: "doc system prompt",
			extensions: { creator: "doc creator" },
		});
		// SU-4/C: create no longer writes the folder — seed it (the reconciled
		// install shape) so the pass has a parsing folder to import from.
		await new CharacterFolder(content).writeVtfFolder(created.id, toVtfContent(created), created.id);
		// Diverge, then reconcile: the row ends up holding the folder's text.
		await db.run(sql`UPDATE characters SET description = ${"row description"} WHERE id = ${created.id}`);
		const stats = await runReconcile(dataRoot, db);
		expect(stats.characters.written).toBe(1);

		// The document the folder's text produces — what the Co-Author saw and
		// edited before SU-4/A (getById showed the folder-won fields then).
		const folder = new CharacterFolder(content);
		const override = await folder.readVtfOverride(created.id);
		expect(override).not.toBeNull();
		const folderDoc = serializeProfileMd({ profile: profileFromCharacter(override!) });

		// getProfileMdText serializes the Character object; before SU-4/A that
		// object was the overlaid view, after it is the reconciled row — both
		// carry the folder's values here, so the document is byte-identical.
		expect(await store.getProfileMdText(created.id)).toBe(folderDoc);
	});
});

// Storage Unification SU-4/C: no character text is written to the folder.
// create/update/duplicate write the row alone — plus the active version's
// content_json in the SAME synchronous transaction, the invariant SU-4v
// materializes from; a failed write leaves both unchanged. The retired folder
// bookkeeping is stamped by nothing (its columns drop in SU-7), the lazy card
// migration is gone, and migrateToVtf is retired. Media keeps its folder
// naming through the registry's first-write reservation: a brand-new
// character's directory does not exist on disk until its first media write
// materializes it at the reserved, display-derived name.
describe("CharacterStore — SU-4/C pins (no character text is written to the folder)", () => {
	async function setupWithRegistry() {
		const dataRoot = await mkdtemp(join(tmpdir(), "vt-su4c-reg-"));
		const db = await createDb(join(dataRoot, "test.db"));
		const content = new ContentStore({ fileStore: createFileStore(dataRoot) });
		const registry = new CharacterDirectoryRegistry(content);
		await registry.init();
		const store = new CharacterStore(db, { folder: new CharacterFolder(content), registry, clock: fixedClock, idGenerator: idGen });
		return { dataRoot, db, content, registry, store };
	}

	/** Raw full-row dump — the witness that an operation changed nothing. */
	function rowSnapshot(db: Awaited<ReturnType<typeof setup>>["db"], id: string) {
		return db.select().from(charactersTable).where(eq(charactersTable.id, id)).get();
	}

	test("create writes no character text to the folder and no bookkeeping row write", async () => {
		const { dataRoot, db, store } = await setup();
		const created = await store.create({ name: "Aria", description: "storm mage", firstMessage: "Hi!" });

		// No directory exists for the character — no profile.md, no greetings, no card.
		await expect(stat(join(dataRoot, CHARS, created.id))).rejects.toThrow();
		// The row is the content, as written — a follow-up read writes nothing.
		expect(created.description).toBe("storm mage");
		expect((await store.getById(created.id))?.description).toBe("storm mage");
		const snapshot = rowSnapshot(db, created.id);
		expect((await store.getById(created.id))?.description).toBe("storm mage");
		expect(rowSnapshot(db, created.id)).toEqual(snapshot);
	});

	test("update and duplicate write no character text either", async () => {
		const { dataRoot, store } = await setup();
		const created = await store.create({ name: "Aria", description: "v1" });
		await store.update(created.id, { description: "v2", name: "Aria Storm" });
		const copy = await store.duplicate(created.id);

		await expect(stat(join(dataRoot, CHARS, created.id))).rejects.toThrow();
		await expect(stat(join(dataRoot, CHARS, copy.id))).rejects.toThrow();
		// The row edits still land — the store is the only writer.
		expect((await store.getById(created.id))?.description).toBe("v2");
		expect((await store.getById(created.id))?.name).toBe("Aria Storm");
		// The copy duplicates the CURRENT row (post-update content).
		expect(copy.description).toBe("v2");
	});

	test("update writes the active version's content_json in the same transaction as the row", async () => {
		const { db, content, store } = await setup();
		const versions = new VersionStore(db, { clock: fixedClock, idGenerator: idGen, folder: new CharacterFolder(content) });
		const created = await store.create({ name: "Aria", description: "v1", firstMessage: "hi", alternateGreetings: ["alt one"] });
		const base = await versions.ensureBaseVersion(created.id);

		await store.update(created.id, { description: "v2 body" });

		const row = db
			.select({ doc: characterVersionsTable.contentJson })
			.from(characterVersionsTable)
			.where(eq(characterVersionsTable.id, base.id))
			.get();
		expect(row?.doc).not.toBeNull();
		// The document is exactly the versioned content set (the SU-3 format:
		// compact JSON of the VtfCharacterContent document).
		const doc = JSON.parse(row!.doc!) as { name: string; description: string; firstMessage: string; alternateGreetings: string[] };
		expect(doc.name).toBe("Aria");
		expect(doc.description).toBe("v2 body");
		expect(doc.firstMessage).toBe("hi");
		expect(doc.alternateGreetings).toEqual(["alt one"]);
	});

	test("a failed version sync rolls the row write back — one transaction, both sides", async () => {
		const { db, content, store } = await setup();
		const versions = new VersionStore(db, { clock: fixedClock, idGenerator: idGen, folder: new CharacterFolder(content) });
		const created = await store.create({ name: "Aria", description: "v1" });
		await versions.ensureBaseVersion(created.id);

		// Fail exactly the invariant's write: a content_json transition from
		// NULL to a value (flag flips and bootstrap inserts never fire this).
		await db.run(sql`CREATE TRIGGER fail_version_content BEFORE UPDATE ON character_versions
			WHEN NEW.content_json IS NOT NULL AND OLD.content_json IS NULL
			BEGIN SELECT RAISE(ABORT, 'injected version sync failure'); END`);

		await expect(store.update(created.id, { description: "v2 body" })).rejects.toThrow("injected version sync failure");
		// The row rolled back with it: the old description stands.
		expect((await store.getById(created.id))?.description).toBe("v1");
	});

	test("migrateToVtf is retired: writes nothing anywhere", async () => {
		const { dataRoot, db, store } = await setup();
		const created = await store.create({ name: "Silvius", description: "body" });
		const snapshot = rowSnapshot(db, created.id);

		const hash = await store.migrateToVtf(created.id, { force: true });
		expect(hash).toBeNull();
		await expect(stat(join(dataRoot, CHARS, created.id))).rejects.toThrow();
		// The retired migration wrote nothing: the row is byte-stable across it.
		expect(rowSnapshot(db, created.id)).toEqual(snapshot);
	});

	test("getById writes nothing for a pre-folder-layout row (the lazy card migration is gone)", async () => {
		const { dataRoot, db, content, store } = await setup();
		const id = "char_su4c_nocard";
		// A pre-folder-layout row with a legacy flat file on disk.
		await db.run(sql`INSERT INTO characters (id, name, description, personality_summary, alternate_greetings_json, extensions_json, tags_json, mes_example_mode, mes_example_depth, status, created_at, updated_at)
			VALUES (${id}, ${"Legacy Hero"}, '', NULL, '[]', '{}', '[]', 'always', 4, 'active', ${fixedClock.now()}, ${fixedClock.now()})`);
		await content.writeEntity(CHARS, id, { spec: "chara_card_v3", data: { name: "Legacy Hero" } }, { displayName: "Legacy Hero" });
		const flat = (await listCharFiles(dataRoot, id)).find((f) => f.startsWith(`${id}.`) && f.endsWith(".json"));
		expect(flat).toBeDefined();
		const snapshot = rowSnapshot(db, id);

		const fetched = await store.getById(id);
		expect(fetched?.name).toBe("Legacy Hero");
		// The legacy flat file stays an untouched orphan (copy-forward ended;
		// nothing is deleted), no folder/card.json materialized, and the read
		// wrote nothing: the row is byte-stable across it.
		expect(await Bun.file(join(dataRoot, CHARS, flat!)).text()).toContain("Legacy Hero");
		await expect(stat(join(dataRoot, CHARS, id))).rejects.toThrow();
		expect(rowSnapshot(db, id)).toEqual(snapshot);
	});

	test("a brand-new character's directory naming survives without profile.md (first-write reservation)", async () => {
		const { content, registry, store } = await setupWithRegistry();
		const created = await store.create({ name: "Andrea Storm", description: "x" });

		// The reserved, display-derived name resolves BEFORE any folder exists:
		// media materializes the directory at that name on its first write.
		const resolved = await store.resolveFolderName(created.id);
		expect(resolved).toBe("andrea-storm");
		expect(await content.entityFolderExists(CHARS, resolved)).toBe(false);
		await content.writeBinary(CHARS, resolved, "avatar.png", new Uint8Array([1, 2, 3]));
		expect(await content.entityFolderExists(CHARS, "andrea-storm")).toBe(true);
		expect(await store.resolveFolderName(created.id)).toBe("andrea-storm");

		// A display-name change re-targets the reservation — there is nothing
		// on disk to rename yet.
		await store.update(created.id, { name: "Andrea Vane" });
		expect(await store.resolveFolderName(created.id)).toBe("andrea-vane");
		expect(await content.entityFolderExists(CHARS, "andrea-storm")).toBe(false);
		// The registry (not the store's id-fallback) answers the resolution.
		expect(await registry.resolve(created.id)).toBe("andrea-vane");
	});

	test("delete forgets a directory-less character and still removes a real directory", async () => {
		const { dataRoot, content, registry, store } = await setupWithRegistry();
		// A character whose directory was never materialized: deletion must not
		// leave a ghost reservation behind.
		const ghost = await store.create({ name: "Ghost", description: "x" });
		expect(await registry.resolve(ghost.id)).toBe("ghost");
		await store.delete(ghost.id);
		expect(await registry.resolve(ghost.id)).toBeNull();

		// A character with a materialized directory (media): the folder goes too.
		const embodied = await store.create({ name: "Embodied", description: "x" });
		const dir = await store.resolveFolderName(embodied.id);
		await content.writeBinary(CHARS, dir, "avatar.png", new Uint8Array([1, 2, 3]));
		await store.delete(embodied.id);
		expect(await content.entityFolderExists(CHARS, dir)).toBe(false);
		expect(await registry.resolve(embodied.id)).toBeNull();
	});

	test("delete forgets the registry mapping — a new character reclaims the freed name (C1 contract 3)", async () => {
		const { registry, store } = await setupWithRegistry();
		const a = await store.create({ name: "Oliver", description: "x" });
		expect(await store.resolveFolderName(a.id)).toBe("oliver");

		await store.delete(a.id);

		// A fresh character with the same display name reclaims the free name
		// instead of being suffixed away from it by the deleted character's
		// ghost entry. Deliberately NO resolve of the deleted id before this
		// create: the reclaim must come from the delete's own forget(), not
		// from a rescan that a read of the deleted id would trigger.
		const b = await store.create({ name: "Oliver", description: "y" });
		expect(await store.resolveFolderName(b.id)).toBe("oliver");
		expect(await registry.resolve(b.id)).toBe("oliver");
		expect((await store.getById(b.id))?.description).toBe("y");
		// The deleted id itself answers null — its mapping was dropped.
		expect(await registry.resolve(a.id)).toBeNull();
	});
});

// ─── ST original card channel (SU-6/B, STORAGE_UNIFICATION_PLAN) ─────────────

describe("CharacterStore ST original card (SU-6/B)", () => {
	test("save + get round-trip the parsed original card; a re-save supersedes", async () => {
		const { store } = await setup();
		const char = await store.create({ name: "Aria", description: "storm mage" });

		const original = { spec: "chara_card_v3", source_url: "https://example.com/orig", data: { name: "Aria", custom_mood: "brooding" } };
		await store.saveStOriginal(char.id, original);
		expect(await store.getStOriginal(char.id)).toEqual(original);

		// A re-import supersedes the stored original (the file-era write did too).
		const revised = { spec: "chara_card_v3", source_url: "https://example.com/v2", data: { name: "Aria", custom_mood: "sunny" } };
		await store.saveStOriginal(char.id, revised);
		expect(await store.getStOriginal(char.id)).toEqual(revised);
	});

	test("saveStOriginal does not touch the row's updatedAt", async () => {
		const { store } = await setup();
		const char = await store.create({ name: "Aria" });
		const before = (await store.getById(char.id))!.updatedAt;
		await store.saveStOriginal(char.id, { data: {} });
		expect((await store.getById(char.id))!.updatedAt).toBe(before);
	});

	test("getStOriginal returns null when nothing was saved, when the payload does not parse, and for a missing character", async () => {
		const { db, store } = await setup();
		const char = await store.create({ name: "Aria" });
		expect(await store.getStOriginal(char.id)).toBeNull();

		// Lenient like the file-era reader: a malformed payload answers null
		// (the export then carries known fields only) — never throws.
		db.run(sql`UPDATE characters SET st_original_json = '{not json' WHERE id = '${sql.raw(char.id)}'`);
		expect(await store.getStOriginal(char.id)).toBeNull();

		expect(await store.getStOriginal("char_never_created")).toBeNull();
	});

	test("saveStOriginal throws when the character does not exist", async () => {
		const { store } = await setup();
		await expect(store.saveStOriginal("char_never_created", { data: {} })).rejects.toThrow("not found");
	});
});
