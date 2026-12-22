/**
 * BR-13d — the library-changed signal (`domain/library-changed.ts`) and the
 * holders that drop what they hold when it fires.
 *
 * Pinned here:
 * - the signal: subscribers run in subscription order and are awaited; an
 *   unsubscribe stops the calls; a throwing or rejecting listener does not
 *   stop the others and its holder's name comes back to the caller;
 * - the wiring (`server/library-changed-wiring.ts`): every holder on
 *   `LIBRARY_CHANGED_HOLDERS` subscribes exactly through it, and the
 *   returned cleanup unsubscribes everything (a repeated boot in one
 *   process accumulates nothing);
 * - each holder, after the signal, re-reads what the merge wrote behind it:
 *   the chat order re-seeds (a chat that exists only after the merge is in
 *   `items`; a chat the merge removed is not), the character directories
 *   re-scan (an out-of-band folder move is found by its storage id), and
 *   the content read caches clear (a stale entry under a reused key would
 *   otherwise serve replaced content forever — the caches have no
 *   self-heal, unlike the other two holders' lazy rescans).
 *
 * Fixtures: a fresh store container per test on its own `vt-` root (the
 * template-backed open); the merge's writes are simulated by writing the
 * rows/files DIRECTLY, exactly as the engine and the media appliers do —
 * outside the read paths the holders cache.
 */
import { describe, it, expect, afterAll } from "bun:test";
import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CharacterFolder, ContentStore, createFileStore, createStoreContainer, toVtfContent, type StoreContainer } from "@vibe-tavern/db";
import { __resetLibraryChangedForTests, LIBRARY_CHANGED_HOLDERS, notifyLibraryChanged, onLibraryChanged } from "../src/domain/library-changed.js";
import { registerLibraryChangedSubscriptions } from "../src/server/library-changed-wiring.js";
import { ChatOrderService } from "../src/runtime/session/session-runtime-chat-order.js";

const NOW = "2026-12-22T00:00:00.000Z";

afterAll(() => {
	// The subscription list is process-global: whatever a test left behind
	// must not fire into a later file of the shared api-suite process.
	__resetLibraryChangedForTests();
});

async function makeStores(prefix: string): Promise<{ root: string; stores: StoreContainer }> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const dataDir = join(root, "data");
	await mkdir(dataDir, { recursive: true });
	const stores = await createStoreContainer(join(dataDir, "vibe-tavern.db"), dataDir);
	return { root, stores };
}

// ─── The signal ──────────────────────────────────────────────────────────────

describe("the library-changed signal", () => {
	it("subscribers run in subscription order and are awaited", async () => {
		const order: string[] = [];
		let firstSettled = false;
		const offs = [
			onLibraryChanged("chatOrder", async () => {
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				order.push("chatOrder");
				firstSettled = true;
			}),
			onLibraryChanged("characterDirectories", () => {
				// The second subscriber starts only after the first AWAITED —
				// the order is the await order, not the call order.
				expect(firstSettled).toBe(true);
				order.push("characterDirectories");
			}),
			onLibraryChanged("contentReadCaches", () => {
				order.push("contentReadCaches");
			}),
		];
		const failed = await notifyLibraryChanged("merge");
		for (const off of offs) off();
		expect(order).toEqual(["chatOrder", "characterDirectories", "contentReadCaches"]);
		expect(failed).toEqual([]);
	});

	it("the listener is called with the change's source", async () => {
		const sources: string[] = [];
		const off = onLibraryChanged("chatOrder", (source) => {
			sources.push(source);
		});
		await notifyLibraryChanged("merge");
		off();
		expect(sources).toEqual(["merge"]);
	});

	it("an unsubscribe stops the calls", async () => {
		let calls = 0;
		const off = onLibraryChanged("chatOrder", () => {
			calls += 1;
		});
		await notifyLibraryChanged("merge");
		off();
		await notifyLibraryChanged("merge");
		expect(calls).toBe(1);
	});

	it("a throwing or rejecting listener does not stop the others, and its holder's name comes back", async () => {
		const ran: string[] = [];
		const offs = [
			onLibraryChanged("chatOrder", () => {
				throw new Error("holder failed");
			}),
			onLibraryChanged("characterDirectories", () => {
				ran.push("characterDirectories");
			}),
			onLibraryChanged("contentReadCaches", async () => {
				await Promise.reject(new Error("holder rejected"));
			}),
		];
		const failed = await notifyLibraryChanged("merge");
		for (const off of offs) off();
		expect(ran).toEqual(["characterDirectories"]);
		expect(failed).toEqual(["chatOrder", "contentReadCaches"]);
	});
});

// ─── The wiring ──────────────────────────────────────────────────────────────

describe("the library-changed wiring", () => {
	it("every holder on LIBRARY_CHANGED_HOLDERS subscribes through it, and the cleanup unsubscribes everything", async () => {
		const drops: string[] = [];
		const cleanup = registerLibraryChangedSubscriptions({
			sessionRuntime: { rebuildChatOrder: async () => void drops.push("chatOrder") },
			stores: {
				characterDirectory: { scan: async () => void drops.push("characterDirectories") },
				content: { clearReadCaches: () => void drops.push("contentReadCaches") },
			},
		});
		const failed = await notifyLibraryChanged("merge");
		expect(drops).toEqual(["chatOrder", "characterDirectories", "contentReadCaches"]);
		expect(failed).toEqual([]);
		cleanup();
		await notifyLibraryChanged("merge");
		expect(drops).toEqual(["chatOrder", "characterDirectories", "contentReadCaches"]);
	});

	it("declares exactly the holders the wiring subscribes (the list and the wiring cannot drift apart)", () => {
		expect(Object.keys(LIBRARY_CHANGED_HOLDERS).sort()).toEqual(["characterDirectories", "chatOrder", "contentReadCaches"]);
	});
});

// ─── The holders ─────────────────────────────────────────────────────────────

describe("the chat-order holder (BR-13d)", () => {
	it("after the signal a chat that exists only after the merge is in items, and a chat the merge removed is not", async () => {
		const { stores } = await makeStores("vt-lib-order-");
		const kept = await stores.characters.create({ name: "Kept", description: "kept", firstMessage: "hi" });
		// The rows are written DIRECTLY (raw SQL — the engine's own-connection
		// shape), never through an app path the order would hear about.
		const insertChat = stores.db.$client.prepare(
			"INSERT INTO chats (id, character_id, persona_id, active_branch_id, prompt_preset_id, title, created_at, updated_at) VALUES (?, ?, NULL, ?, NULL, ?, ?, ?)",
		);
		insertChat.run("chat-order-a", kept.id, "branch-a", "before the merge", NOW, NOW);
		const order = new ChatOrderService(stores.chats);
		await order.seed();
		expect(order.items.map(String)).toEqual(["chat-order-a"]);

		// The merge writes: a chat only the merge brings, and the pre-merge
		// chat removed (the replace's scoped deletes).
		insertChat.run("chat-order-merged", kept.id, "branch-merged", "merged in", NOW, NOW);
		stores.db.$client.prepare("DELETE FROM chats WHERE id = ?").run("chat-order-a");
		expect(order.items.map(String)).toEqual(["chat-order-a"]); // stale until the signal

		const cleanup = registerLibraryChangedSubscriptions({
			sessionRuntime: { rebuildChatOrder: () => order.refresh() },
			stores,
		});
		const failed = await notifyLibraryChanged("merge");
		cleanup();
		expect(failed).toEqual([]);
		expect(order.items.map(String)).toEqual(["chat-order-merged"]);
	});
});

describe("the character-directories holder (BR-13d)", () => {
	it("after the signal the registry maps a merged character's moved folder by its storage id", async () => {
		const { root, stores } = await makeStores("vt-lib-dirs-");
		const dataDir = join(root, "data");
		const created = await stores.characters.create({ name: "Merged One", description: "arrives by merge", firstMessage: "hi" });
		// Materialize the folder the way the stores do (profile.md carrying
		// the storage id), so the registry has a real directory to map.
		const folderWriter = new CharacterFolder(new ContentStore({ fileStore: createFileStore(dataDir) }));
		await folderWriter.writeVtfFolder(created.id, toVtfContent(created), created.id);
		const oldDir = (await stores.characterDirectory.resolve(created.id)) ?? "";
		expect(oldDir).toBeTruthy();

		// The merge's media op shape: the folder moves aside and the arriving
		// folder is placed under a NEW, collision-resolved name — here the
		// out-of-band rename stands in for both (the identity file rides
		// inside the folder).
		const dataRoot = stores.content.fileStore.dataRoot;
		const newDir = `${oldDir}-merged`;
		await rename(join(dataRoot, "characters", oldDir), join(dataRoot, "characters", newDir));
		expect(await stores.characterDirectory.resolve(created.id)).toBe(newDir); // resolve's own lazy rescan heals reads

		// The signal's scan is the IMMEDIATE re-read: the wiring's subscription
		// fires the registry's own scan (spied to prove the subscription, not
		// the lazy rescan, did the re-read).
		let scans = 0;
		const cleanup = registerLibraryChangedSubscriptions({
			sessionRuntime: { rebuildChatOrder: async () => undefined },
			stores: {
				characterDirectory: {
					scan: async () => {
						scans += 1;
						await stores.characterDirectory.scan();
					},
				},
				content: { clearReadCaches: () => undefined },
			},
		});
		const failed = await notifyLibraryChanged("merge");
		cleanup();
		expect(failed).toEqual([]);
		expect(scans).toBe(1);
		expect(await stores.characterDirectory.resolve(created.id)).toBe(newDir);
	});
});

describe("the content read caches holder (BR-13d)", () => {
	it("after the signal a read of out-of-band replaced content returns the new content, not the stale cache", async () => {
		const { stores } = await makeStores("vt-lib-cache-");
		const dirName = "cache-char";
		await stores.content.writeEntityFile("characters", dirName, "card", { version: 1 });
		expect(await stores.content.readEntityFile("characters", dirName, "card")).toEqual({ version: 1 });

		// The merge's file op shape: the content under the SAME key replaced
		// outside the store's writes (a persona id folder, a suffix-reused
		// character directory).
		const replacedPath = stores.content.fileStore.resolvePath("characters", `${dirName}/card.json`);
		await writeFile(replacedPath, JSON.stringify({ version: 2 }), "utf8");
		// No self-heal: until the signal, the cache serves the replaced content's predecessor.
		expect(await stores.content.readEntityFile("characters", dirName, "card")).toEqual({ version: 1 });

		const cleanup = registerLibraryChangedSubscriptions({
			sessionRuntime: { rebuildChatOrder: async () => undefined },
			stores,
		});
		const failed = await notifyLibraryChanged("merge");
		cleanup();
		expect(failed).toEqual([]);
		expect(await stores.content.readEntityFile("characters", dirName, "card")).toEqual({ version: 2 });
	});
});
