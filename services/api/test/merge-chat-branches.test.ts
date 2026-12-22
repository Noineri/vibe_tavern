import { beforeAll, describe, expect, it } from "bun:test";
import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { canonicalJsonString, createStoreContainer } from "@vibe-tavern/db";
import { ROOT_ENTITIES } from "../src/domain/backup/backup-inventory.js";
import { runAutomaticBackup, writeArchiveToFile } from "../src/domain/backup/auto-backup-service.js";
import { createVtBackup } from "../src/domain/backup/backup-service.js";
import { applyLiveMergeRestore } from "../src/domain/backup/live-merge-restore.js";
import { stagedUploadArchivePath } from "../src/domain/backup/upload-staging.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";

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
		const fullArchive = async (dbPath: string, tracesIncluded = false) => {
			const path = join(dirname(dbPath), "backups", "test-chat.vtbackup");
			await mkdir(dirname(path), { recursive: true });
			const created = await createVtBackup({ dataDir: dirname(dbPath), dbPath, vtVersion: "test", secretsIncluded: true, tracesIncluded });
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
				// BR-13c: the merge applies LIVE — the rows land in the working
				// database in one call, no staged marker, no restart; the
				// assertions below read the merged database as before.
				await applyLiveMergeRestore({ uploadId, dataDir, dbPath, vtVersion: "test", conflictPolicy: "keep-both", log: () => {}, now: clock,
					readRunningMigrationJournal: async () => journal, resolveCharacterDirectory: async () => null, listCharacterDirectories: async () => [] });
				Bun.gc(true);
			} finally {
				__resetRestoreHoldForTests();
			}
		};
		const makeSharedFork = async (onMain: boolean, extraForks = 0) => {
			const current = join(await mkdtemp(join(root, "shared-")), "data.db");
			const backup = join(await mkdtemp(join(root, "incoming-")), "data.db");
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
			const divergences = [{ id: onMain ? chat.activeBranchId : child.id, anchor: onMain ? first.id : second.id }];
			for (let index = 0; index <= extraForks && extraForks > 0; index++) {
				const sibling = await stores.chats.forkBranch(chat.id, first.id, `Sibling ${index}`);
				const shared = await add(stores, sibling.id, `shared sibling ${index}`);
				if (index < extraForks) divergences.push({ id: sibling.id, anchor: shared.id });
			}
			if (extraForks > 0) divergences.push({ id: child.id, anchor: second.id });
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
				for (const branch of divergences) if (branch.id !== diverged) await add(store, branch.id, `${side} sibling tail`);
				const tail = await add(store, diverged, `${side} tail`);
				store.db.$client.run("UPDATE chat_branches SET lore_activation_state_json = ? WHERE id = ?", [JSON.stringify({ side }), diverged]);
				store.db.$client.run("INSERT INTO chat_summaries (id, chat_id, branch_id, content, created_at, updated_at) VALUES ('fork-memory', ?, ?, ?, ?, ?)", [chat.id, diverged, `${side} memory`, now, now]);
				if (side === "incoming" && (!onMain || extraForks > 0)) descendant = (await store.chats.forkBranch(chat.id, tail.id, "Incoming descendant")).id;
				store.db.$client.clearQueryCache();
				store.db.$client.close();
			}
			return { current, backup, chat, child, character, diverged, descendant, divergences, anchor: onMain ? first.id : second.id, add };
		};
		const makeSwipeChat = async (swipes: boolean, combined = false) => {
			const current = join(await mkdtemp(join(root, "swipe-current-")), "data.db");
			const backup = join(await mkdtemp(join(root, "swipe-archive-")), "data.db");
			const base = await createStoreContainer(current, dirname(current));
			base.db.$client.exec("PRAGMA journal_mode = DELETE");
			const character = await base.characters.create({ name: "Swipe character" });
			const preset = await base.presets.create({ name: "Base preset" });
			const basePersona = await base.personas.create({ name: "Base persona" });
			const chat = await base.chats.createChat({ characterId: character.id, title: "Swipes", promptPresetId: preset.id });
			const message = await base.messages.addMessage({ chatId: chat.id, branchId: chat.activeBranchId, role: "assistant", authorType: "character", content: "Shared answer", presetName: "Base preset" });
			const child = combined ? await base.chats.forkBranch(chat.id, message.id, "Swipe-only sibling") : null;
			const childMessage = child ? (await base.messages.getMessages(child.id))[0] : null;
			if (child) await base.messages.addMessage({ chatId: chat.id, branchId: child.id, role: "user", authorType: "user", content: "Common next turn" });
			base.db.$client.clearQueryCache(); base.db.$client.close();
			Bun.gc(true);
			await copyFile(current, backup);
			for (const [path, side] of [[current, "local"], [backup, "incoming"]]) {
				const store = await createStoreContainer(path, dirname(path));
				if (swipes) await store.personas.update(basePersona.id, { name: `${side} persona` });
				const persona = swipes ? basePersona : await store.personas.create({ name: `${side} persona` });
				await store.chats.setPersona(chat.id, persona.id);
				const selected = swipes ? await store.presets.update(preset.id, { name: `${side} preset` }) : await store.presets.create({ name: `${side} preset` });
				await store.chats.setPromptPreset(chat.id, selected.id);
				await store.chats.updateMemorySettings(chat.id, { autoSummaryConfig: { ...chat.autoSummaryConfig, enabled: side === "local", everyN: 12 } });
				if (swipes) {
					const variant = await store.messages.addVariant(message.id, `${side} answer`, "stop", `${side} reasoning`, 7, `${side} model`, selected.name);
					store.db.$client.run("UPDATE message_variants SET id = 'colliding-swipe' WHERE id = ?", [variant.id]);
					const trace = await store.traces.saveTrace({ chatId: chat.id, branchId: chat.activeBranchId, messageId: message.id, variantId: "colliding-swipe",
						model: `${side} model`, presetName: selected.name, assembledLayers: [], tokenAccounting: {}, activatedLoreEntries: [], activatedLoreDetail: [], retrievedMemories: [], scriptInjections: [], latencyMs: 1 });
					store.db.$client.run("UPDATE prompt_traces SET id = 'colliding-trace' WHERE id = ?", [trace.id]);
					store.db.$client.run("UPDATE prompt_trace_chunk_refs SET trace_id = 'colliding-trace' WHERE trace_id = ?", [trace.id]);
				}
				if (child && childMessage) {
					await store.messages.addMessage({ chatId: chat.id, branchId: chat.activeBranchId, role: "user", authorType: "user", content: `Follow ${side} answer` });
					await store.messages.addVariant(childMessage.id, `${side} unused answer`, "stop", undefined, undefined, `${side} model`, selected.name);
					await store.messages.selectVariant(childMessage.id, 0);
				}
				store.db.$client.run("INSERT INTO openrouter_requests (request_id, provider_profile_id, key_revision, chat_id, branch_id, purpose, sent_at, free_attempt) VALUES (?, 'test', 'test', ?, ?, 'chat', ?, 0)", [side, chat.id, chat.activeBranchId, now]);
				store.db.$client.clearQueryCache(); store.db.$client.close();
			}
			return { current, backup, chat, message, child, childMessage };
		};
		return { make, merge, archive, fullArchive, makeSharedFork, makeSwipeChat };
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
				const imported = rows.find((row) => row.id.startsWith("brnch-merge-") && row.parent_branch_id === seeded.diverged);
				if (!imported) throw new Error("Missing imported branch");
				expect(imported.parent_branch_id).toBe(seeded.diverged);
				expect(imported.forked_from_message_id).toBe(seeded.anchor);
				expect(rows.find((row) => row.id === seeded.child.id)?.parent_branch_id).toBe(seeded.chat.activeBranchId);
				if (seeded.descendant) {
					const descendant = rows.find((row) => row.parent_branch_id === imported.id);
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

	it("merges a nested pair and twelve sibling divergences without copying their chat or unchanged sibling", async () => {
		const seeded = await setup.makeSharedFork(true, 12);
		const archive = await setup.fullArchive(seeded.backup);
		await setup.merge(seeded.current, archive);
		await setup.merge(seeded.current, archive);
		const stores = await createStoreContainer(seeded.current, dirname(seeded.current));
		try {
			const db = stores.db.$client;
			expect((await stores.chats.listAll()).map((chat) => [chat.id, chat.activeBranchId])).toEqual([[seeded.chat.id, seeded.child.id]]);
			const rows = db.query<{ id: string; label: string; parent_branch_id: string; forked_from_message_id: string }, []>("SELECT * FROM chat_branches").all();
			expect(rows.filter((row) => row.label === "Sibling 12")).toHaveLength(1);
			expect(rows).toHaveLength(30);
			for (const { id, anchor } of seeded.divergences) {
				const copies = rows.filter((row) => row.parent_branch_id === id && row.forked_from_message_id === anchor && row.id.startsWith("brnch-merge-"));
				expect(copies).toHaveLength(1);
				const [copy] = copies;
				await stores.chats.activateBranch(seeded.chat.id, copy.id);
				await seeded.add(stores, copy.id, `continued ${id}`);
				expect((await stores.messages.getMessages(copy.id)).at(-1)?.content).toBe(`continued ${id}`);
				expect((await stores.messages.getMessages(id)).at(-1)?.content).toStartWith("current");
			}
			const descendant = rows.find((row) => row.label === "Incoming descendant");
			const copiedRoot = rows.find((row) => row.parent_branch_id === seeded.diverged && row.id.startsWith("brnch-merge-"));
			expect(descendant?.parent_branch_id).toBe(copiedRoot?.id);
			expect(descendant?.forked_from_message_id).toBe((await stores.messages.getMessages(copiedRoot?.id ?? "")).at(-2)?.id);
		} finally {
			stores.db.$client.close();
		}
	});

	it("adds only the changed continuation from a later archive", async () => {
		const seeded = await setup.makeSharedFork(true, 2);
		await setup.merge(seeded.current, await setup.fullArchive(seeded.backup));
		const changed = seeded.divergences[1].id;
		const source = await createStoreContainer(seeded.backup, dirname(seeded.backup));
		await seeded.add(source, changed, "later archive tail");
		source.db.$client.clearQueryCache();
		source.db.$client.close();
		await setup.merge(seeded.current, await setup.fullArchive(seeded.backup));
		const restored = await createStoreContainer(seeded.current, dirname(seeded.current));
		try {
			const db = restored.db.$client;
			expect(await restored.chats.listAll()).toHaveLength(1);
			for (const { id, anchor } of seeded.divergences) {
				const copies = db.query<{ id: string }, [string, string]>("SELECT id FROM chat_branches WHERE parent_branch_id = ? AND forked_from_message_id = ? AND id LIKE 'brnch-merge-v2-%'").all(id, anchor);
				expect(copies).toHaveLength(id === changed ? 2 : 1);
				if (id === changed) expect((await Promise.all(copies.map(async (copy) => (await restored.messages.getMessages(copy.id)).at(-1)?.content))).sort()).toEqual(["incoming sibling tail", "later archive tail"]);
			}
			expect(db.query("SELECT id FROM chat_branches WHERE label = 'Incoming descendant'").all()).toHaveLength(1);
		} finally {
			restored.db.$client.close();
		}
	});

	for (const swipes of [false, true]) {
		it(`keeps one chat after ${swipes ? "independent swipes" : "settings-only changes"}`, async () => {
			const seeded = await setup.makeSwipeChat(swipes);
			const archive = await setup.fullArchive(seeded.backup, swipes);
			if (swipes) await setup.merge(seeded.current, archive);
			await setup.merge(seeded.current, archive);
			const store = await createStoreContainer(seeded.current, dirname(seeded.current));
			try {
				const chats = await store.chats.listAll();
				expect(chats.map((chat) => [chat.id, chat.activeBranchId, chat.autoSummaryConfig.enabled])).toEqual([[seeded.chat.id, seeded.chat.activeBranchId, true]]);
				expect(store.db.$client.query("SELECT id FROM chat_branches").all()).toEqual([{ id: seeded.chat.activeBranchId }]);
				const presets = await store.presets.listAll();
				expect(presets.find((preset) => preset.id === chats[0].promptPresetId)?.name).toBe("local preset");
				expect(presets.some((preset) => preset.name === "incoming preset" && preset.id !== chats[0].promptPresetId)).toBe(true);
				expect(store.db.$client.query("SELECT name FROM personas WHERE id = ?").get(chats[0].personaId)).toEqual({ name: "local persona" });
				expect(store.db.$client.query("SELECT id FROM personas WHERE name = 'incoming persona'").get()).not.toBeNull();
				expect(store.db.$client.query("SELECT request_id, chat_id, branch_id FROM openrouter_requests").all()).toEqual([{ request_id: "local", chat_id: seeded.chat.id, branch_id: seeded.chat.activeBranchId }]);
				const variants = await store.messages.getVariants(seeded.message.id);
				expect(variants.map((variant) => [variant.variantIndex, variant.presetName])).toEqual(swipes ? [[0, "Base preset"], [1, "local preset"], [2, "incoming preset"]] : [[0, "Base preset"]]);
				if (swipes) {
					expect(variants[2]).toMatchObject({ modelId: "incoming model", reasoning: "incoming reasoning", isSelected: false });
					expect((await store.messages.getMessageById(seeded.message.id))?.content).toBe("local answer");
					expect(store.db.$client.query("SELECT chat_id, branch_id, message_id, variant_id FROM prompt_traces WHERE preset_name = 'incoming preset'").all()).toEqual([
						{ chat_id: seeded.chat.id, branch_id: seeded.chat.activeBranchId, message_id: seeded.message.id, variant_id: variants[2].id },
					]);
					await store.messages.selectVariant(seeded.message.id, 2);
					expect((await store.messages.getMessageById(seeded.message.id))?.content).toBe("incoming answer");
					await store.messages.selectVariant(seeded.message.id, 1);
					expect((await store.messages.getMessageById(seeded.message.id))?.content).toBe("local answer");
				}
			} finally { store.db.$client.close(); }
		});
	}

	it("keeps dependent selected responses on their own forks and imports unused swipes on a shared sibling", async () => {
		const seeded = await setup.makeSwipeChat(true, true);
		if (!seeded.child || !seeded.childMessage) throw new Error("Missing shared child");
		const archive = await setup.fullArchive(seeded.backup, true);
		await setup.merge(seeded.current, archive);
		await setup.merge(seeded.current, archive);
		const store = await createStoreContainer(seeded.current, dirname(seeded.current));
		try {
			const db = store.db.$client;
			expect(await store.chats.listAll()).toHaveLength(1);
			const fork = db.query<{ id: string }, [string]>("SELECT id FROM chat_branches WHERE parent_branch_id = ? AND id LIKE 'brnch-merge-v2-%'").get(seeded.chat.activeBranchId);
			if (!fork) throw new Error("Missing imported response history");
			expect(db.query("SELECT id FROM chat_branches").all()).toHaveLength(3);
			expect((await store.messages.getMessages(seeded.chat.activeBranchId)).map((row) => row.content)).toEqual(["local answer", "Follow local answer"]);
			const imported = await store.messages.getMessages(fork.id);
			expect(imported.map((row) => row.content)).toEqual(["incoming answer", "Follow incoming answer"]);
			expect((await store.messages.getVariants(imported[0].id)).find((variant) => variant.isSelected)?.presetName).toBe("incoming preset");
			expect((await store.messages.getVariants(seeded.childMessage.id)).map((variant) => [variant.content, variant.isSelected])).toEqual([
				["Shared answer", true], ["local unused answer", false], ["incoming unused answer", false],
			]);
		} finally { store.db.$client.close(); }
	});

	it("recognizes a prior whole-chat fingerprint after a second branch diverges", async () => {
		const seeded = await setup.makeSharedFork(true, 0);
		const incoming = await createStoreContainer(seeded.backup, dirname(seeded.backup));
		const db = incoming.db.$client;
		const hash = createHash("sha256").update(canonicalJsonString(db.query("SELECT * FROM chats").get()));
		const owns = ROOT_ENTITIES.find((rule) => rule.root === "chats")?.owns ?? [];
		for (const table of owns) {
			const rows = db.query(`SELECT * FROM ${table}`).all();
			if (!["chat_agent_settings", "experience_chat_configs", "fly_tribunal_memory"].includes(table)) {
				hash.update(canonicalJsonString([table, canonicalJsonString(rows.map((row) => canonicalJsonString(row)).sort())]));
			}
		}
		const legacyId = `brnch-merge-${hash.digest("hex")}`;
		db.clearQueryCache(); db.close();
		const archive = await setup.fullArchive(seeded.backup);
		await setup.merge(seeded.current, archive);
		const current = await createStoreContainer(seeded.current, dirname(seeded.current));
		const live = current.db.$client;
		const v2 = live.query<{ id: string }, []>("SELECT id FROM chat_branches WHERE id LIKE 'brnch-merge-v2-%'").get();
		if (!v2) throw new Error("Missing initial fork");
		// Recreate the prior release's branch ID shape while retaining the
		// remapped message and summary IDs that the matcher must prove.
		live.transaction(() => {
			live.exec("PRAGMA defer_foreign_keys = ON");
			for (const table of ["messages", "chat_summaries"]) live.run(`UPDATE ${table} SET branch_id = ? WHERE branch_id = ?`, [legacyId, v2.id]);
			live.run("UPDATE chat_branches SET id = ? WHERE id = ?", [legacyId, v2.id]);
		})();
		await seeded.add(current, seeded.child.id, "current new divergence");
		live.clearQueryCache(); live.close();
		const backup = await createStoreContainer(seeded.backup, dirname(seeded.backup));
		await seeded.add(backup, seeded.child.id, "archive new divergence");
		backup.db.$client.clearQueryCache(); backup.db.$client.close();
		await setup.merge(seeded.current, await setup.fullArchive(seeded.backup));
		const restored = new Database(seeded.current, { readonly: true });
		try {
			expect(restored.query("SELECT id FROM chats").all()).toHaveLength(1);
			expect(restored.query("SELECT id FROM chat_branches WHERE parent_branch_id = ? AND id LIKE 'brnch-merge-%'").all(seeded.diverged)).toEqual([{ id: legacyId }]);
			expect(restored.query("SELECT id FROM chat_branches WHERE parent_branch_id = ? AND id LIKE 'brnch-merge-v2-%'").all(seeded.child.id)).toHaveLength(1);
		} finally {
			restored.close();
		}
	});
});
