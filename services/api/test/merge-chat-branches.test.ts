import { beforeAll, describe, expect, it } from "bun:test";
import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { createStoreContainer } from "@vibe-tavern/db";
import { runAutomaticBackup, writeArchiveToFile } from "../src/domain/backup/auto-backup-service.js";
import { createVtBackup } from "../src/domain/backup/backup-service.js";
import { stageMergeRestore } from "../src/domain/backup/merge-restore-staging.js";
import { stagedUploadArchivePath } from "../src/domain/backup/upload-staging.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { applyPendingRestore } from "../src/server/pending-restore.js";

const now = "2026-12-14T12:00:00.000Z";

	async function fixture() {
		const root = await mkdtemp(join(tmpdir(), "vt-merge-branches-"));
		let journal = { lastCreatedAt: 0, appliedMigrationCount: 0 };
		const make = async (side: string, common: string) => {
			const dir = join(root, side);
			await mkdir(dir);
			const path = join(dir, "data.db");
			const stores = await createStoreContainer(path, dir);
			const db = stores.db.$client;
			db.exec("PRAGMA journal_mode = DELETE");
			db.run("INSERT INTO characters (id, name, created_at, updated_at) VALUES ('char', 'Character', ?, ?)", [now, now]);
			db.run("INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES ('chat', 'char', 'main-branch', 'Chat', ?, ?)", [now, now]);
			db.run("INSERT INTO chat_branches (id, chat_id, label, created_at) VALUES ('main-branch', 'chat', 'Main', ?)", [now]);
			const insert = db.query("INSERT INTO messages (id, chat_id, branch_id, role, author_type, position, content, state, created_at, updated_at) VALUES (?, 'chat', 'main-branch', 'user', 'user', ?, ?, 'complete', ?, ?)");
			insert.run("one", 0, common, now, now);
			insert.run("two", 1, `${side} continuation`, now, now);
			if (side === "current" || side === "backup") {
				db.run("UPDATE messages SET attachments_json = ? WHERE id = 'two'", [JSON.stringify([{ assetId: "tail-audio", mimeType: "audio/ogg" }])]);
				db.run("INSERT INTO chat_summaries (id, chat_id, branch_id, content, created_at, updated_at) VALUES ('memory', 'chat', 'main-branch', ?, ?, ?)", [`${side} memory`, now, now]);
				await mkdir(join(dir, "assets"), { recursive: true });
				await Bun.write(join(dir, "assets", "tail-audio.ogg"), `${side} audio bytes`);
			}
			if (side === "current") await stores.chats.forkBranch("chat", "one", "Existing fork");
			journal = db.query<typeof journal, []>("SELECT MAX(created_at) lastCreatedAt, COUNT(*) appliedMigrationCount FROM __drizzle_migrations").get() ?? journal;
			db.clearQueryCache();
			db.close();
			return path;
		};
		const archive = async (dbPath: string) => {
			const result = await runAutomaticBackup({ dataDir: dirname(dbPath), dbPath, enabled: true, keepCount: 3, vtVersion: "test", log: () => {} });
			if (result.status !== "written") throw new Error("No archive written");
			return result.archivePath;
		};
		const fullArchive = async (dbPath: string) => {
			const path = join(dirname(dbPath), "backups", "test-chat.vtbackup");
			await mkdir(dirname(path), { recursive: true });
			const created = await createVtBackup({ dataDir: dirname(dbPath), dbPath, vtVersion: "test", secretsIncluded: true, tracesIncluded: false });
			await writeArchiveToFile(created.archive, path);
			return path;
		};
		let attempt = 0;
		const merge = async (dbPath: string, archivePath: string) => {
			const dataDir = dirname(dbPath);
			const uploadId = crypto.randomUUID();
			const incoming = stagedUploadArchivePath(dataDir, uploadId);
			const clock = () => new Date(Date.parse(now) + 1000 * attempt);
			attempt += 1;
			await mkdir(dirname(incoming), { recursive: true });
			await Bun.write(incoming, Bun.file(archivePath));
			try {
				await stageMergeRestore({ uploadId, dataDir, dbPath, vtVersion: "test", conflictPolicy: "keep-both", log: () => {}, now: clock,
					readRunningMigrationJournal: async () => journal, resolveCharacterDirectory: async () => null, listCharacterDirectories: async () => [] });
				Bun.gc(true);
				expect((await applyPendingRestore({ dataDir, dbPath, log: () => {}, now: clock })).status).toBe("applied");
			} finally {
				__resetRestoreHoldForTests();
			}
		};
		const makeSharedFork = async (onMain: boolean) => {
			const current = join(root, `shared-${onMain}`, "data.db");
			const backup = join(root, `incoming-${onMain}`, "data.db");
			for (const path of [current, backup]) await mkdir(dirname(path));
			const stores = await createStoreContainer(current, dirname(current));
			const db = stores.db.$client;
			db.exec("PRAGMA journal_mode = DELETE");
			const character = await stores.characters.create({ name: "Shared character" });
			await stores.versions.ensureBaseVersion(character.id);
			const chat = await stores.chats.createChat({ characterId: character.id, title: "Shared chat", promptPresetId: null });
			const add = (store: typeof stores, branchId: string, content: string) => store.messages.addMessage({ chatId: chat.id, branchId, role: "user", authorType: "user", content });
			const first = await add(stores, chat.activeBranchId, "root message");
			const child = await stores.chats.forkBranch(chat.id, first.id, "Shared fork");
			await stores.chats.activateBranch(chat.id, child.id);
			const second = await add(stores, child.id, "shared child message");
			db.run("INSERT INTO chat_summaries (id, chat_id, branch_id, content, created_at, updated_at) VALUES ('shared-memory', ?, ?, 'shared child memory', ?, ?)", [chat.id, child.id, now, now]);
			db.clearQueryCache();
			db.close();
			Bun.gc(true);
			await copyFile(current, backup);
			const diverged = onMain ? chat.activeBranchId : child.id;
			let descendant: string | undefined;
			for (const [path, side] of [[current, "current"], [backup, "incoming"]]) {
				const store = await createStoreContainer(path, dirname(path));
				await store.characters.update(character.id, { description: `${side} card` });
				const tail = await add(store, diverged, `${side} tail`);
				store.db.$client.run("UPDATE chat_branches SET lore_activation_state_json = ? WHERE id = ?", [JSON.stringify({ side }), diverged]);
				store.db.$client.run("INSERT INTO chat_summaries (id, chat_id, branch_id, content, created_at, updated_at) VALUES ('fork-memory', ?, ?, ?, ?, ?)", [chat.id, diverged, `${side} memory`, now, now]);
				if (side === "incoming" && !onMain) descendant = (await store.chats.forkBranch(chat.id, tail.id, "Incoming descendant")).id;
				store.db.$client.clearQueryCache();
				store.db.$client.close();
			}
			return { current, backup, chat, child, character, diverged, descendant, anchor: onMain ? first.id : second.id, add };
		};
		return { make, merge, archive, fullArchive, makeSharedFork };
	}

describe("merge chat continuations", () => {
	let current: string;
	let backupArchive: string;
	let setup: Awaited<ReturnType<typeof fixture>>;
	beforeAll(async () => {
		setup = await fixture();
		current = await setup.make("current", "shared");
		backupArchive = await setup.fullArchive(await setup.make("backup", "shared"));
	});
	it("keeps independent native histories, an existing branch, colliding message IDs and the active branch", async () => {
		const { merge } = setup;
		await merge(current, backupArchive);
		await merge(current, backupArchive);
		const stores = await createStoreContainer(current, dirname(current));
		try {
			expect(await stores.chats.listAll()).toHaveLength(1);
			const db = stores.db.$client;
			const rows = db.query<{ id: string; label: string; parent_branch_id: string; forked_from_message_id: string }, []>("SELECT * FROM chat_branches WHERE chat_id = 'chat'").all();
			expect(rows).toHaveLength(3);
			const imported = rows.find((row) => row.id.startsWith("brnch-merge-"));
			if (!imported) throw new Error("Missing imported branch");
			expect(imported.parent_branch_id).toBe("main-branch");
			expect(imported.forked_from_message_id).toBe("one");
			expect(rows.find((row) => row.label === "Existing fork")?.forked_from_message_id).toBe("one");
			expect((await stores.chats.listAll())[0].activeBranchId).toBe("main-branch");
			expect((await stores.messages.getMessages(imported.id)).map((message) => message.content)).toEqual(["shared", "backup continuation"]);
			const tail = db.query<{ attachments_json: string }, [string]>("SELECT attachments_json FROM messages WHERE branch_id = ? AND position = 1").get(imported.id);
			const ids = JSON.parse(tail?.attachments_json ?? "[]") as { assetId: string }[];
			expect(ids[0]?.assetId).not.toBe("tail-audio");
			expect(await Bun.file(join(dirname(current), "assets", `${ids[0]?.assetId}.ogg`)).text()).toBe("backup audio bytes");
			expect(await Bun.file(join(dirname(current), "assets", "tail-audio.ogg")).text()).toBe("current audio bytes");
			expect(db.query("SELECT content FROM chat_summaries WHERE branch_id = ?").get(imported.id)).toEqual({ content: "backup memory" });
			await stores.chats.activateBranch("chat", imported.id);
			await stores.messages.addMessage({ chatId: "chat", branchId: imported.id, role: "user", authorType: "user", content: "new turn" });
			expect((await stores.messages.getMessages(imported.id)).map((message) => message.content)).toEqual(["shared", "backup continuation", "new turn"]);
			await stores.chats.activateBranch("chat", "main-branch");
			expect((await stores.messages.getMessages("main-branch")).map((message) => message.content)).toEqual(["shared", "current continuation"]);
		} finally {
			stores.db.$client.close();
		}
	});

	it("keeps separate chats when matching IDs have no verified common message", async () => {
		const { make, merge, archive } = setup;
		const target = await make("target", "shared");
		const unrelated = await make("unrelated", "different first message");
		await merge(target, await archive(unrelated));
		const fallback = new Database(target, { readonly: true });
		try {
			expect(fallback.query("SELECT id FROM chats").all()).toHaveLength(2);
		} finally {
			fallback.close();
		}
	});

	for (const onMain of [false, true]) {
		it(`preserves the shared tree when ${onMain ? "main with an unchanged fork" : "an existing child branch"} diverges`, async () => {
			const seeded = await setup.makeSharedFork(onMain);
			const archive = await setup.fullArchive(seeded.backup);
			await setup.merge(seeded.current, archive);
			await setup.merge(seeded.current, archive);
			const stores = await createStoreContainer(seeded.current, dirname(seeded.current));
			try {
				const db = stores.db.$client;
				const chats = await stores.chats.listAll();
				expect(chats.map((chat) => [chat.id, chat.activeBranchId])).toEqual([[seeded.chat.id, seeded.child.id]]);
				expect(await stores.versions.listVersions(seeded.character.id)).toHaveLength(2);
				const rows = db.query<{ id: string; parent_branch_id: string; forked_from_message_id: string }, []>("SELECT * FROM chat_branches").all();
				expect(rows).toHaveLength(onMain ? 3 : 4);
				const imported = rows.find((row) => row.id.startsWith("brnch-merge-"));
				if (!imported) throw new Error("Missing imported branch");
				expect(imported.parent_branch_id).toBe(seeded.diverged);
				expect(imported.forked_from_message_id).toBe(seeded.anchor);
				expect(rows.find((row) => row.id === seeded.child.id)?.parent_branch_id).toBe(seeded.chat.activeBranchId);
				if (seeded.descendant) {
					const descendant = rows.find((row) => row.id === seeded.descendant);
					expect(descendant?.parent_branch_id).toBe(imported.id);
					expect(descendant?.forked_from_message_id).toBe((await stores.messages.getMessages(imported.id)).at(-1)?.id);
				}
				const prefix = onMain ? ["root message"] : ["root message", "shared child message"];
				expect((await stores.messages.getMessages(seeded.diverged)).map((message) => message.content)).toEqual([...prefix, "current tail"]);
				expect((await stores.messages.getMessages(imported.id)).map((message) => message.content)).toEqual([...prefix, "incoming tail"]);
				for (const [branch, side] of [[seeded.diverged, "current"], [imported.id, "incoming"]]) {
					expect(db.query("SELECT content FROM chat_summaries WHERE branch_id = ? AND id != 'shared-memory' AND content != 'shared child memory'").all(branch)).toEqual([{ content: `${side} memory` }]);
					expect(db.query("SELECT lore_activation_state_json FROM chat_branches WHERE id = ?").get(branch)).toEqual({ lore_activation_state_json: JSON.stringify({ side }) });
					await stores.chats.activateBranch(seeded.chat.id, branch);
					await seeded.add(stores, branch, `${side} continued`);
				}
				expect((await stores.messages.getMessages(seeded.diverged)).at(-1)?.content).toBe("current continued");
				expect((await stores.messages.getMessages(imported.id)).at(-1)?.content).toBe("incoming continued");
				expect(db.query("SELECT branch_id FROM chat_summaries WHERE id = 'shared-memory'").get()).toEqual({ branch_id: seeded.child.id });
				expect(db.query("SELECT branch_id FROM chat_summaries WHERE content = 'shared child memory'").all()).toHaveLength(onMain ? 1 : 2);
			} finally {
				stores.db.$client.close();
			}
		});
	}
});
