/**
 * BR-13a: the merge engine's LIVE destination — with `writeIntoLiveDatabase`
 * the engine writes into the WORKING database itself (its own connection, no
 * VACUUM INTO copy) instead of merging into a copy. No caller passes it yet;
 * it exists for the merge-without-a-restart path (DATA_BACKUP_RESTORE_PLAN,
 * "Follow-up: Merge without a restart").
 *
 * The fixtures mirror the rollback test's discipline
 * (backup-merge-apply.test.ts, "removes the exact destination copy…"): two
 * template-backed installs on their own `vt-` roots, both clients CLOSED
 * before the engine runs (the engine opens the working file itself), and the
 * working file settled with `PRAGMA wal_checkpoint(TRUNCATE)` before the
 * first byte read (the testing skill's R16 — a byte comparison of a store
 * file reads a SETTLED file).
 *
 * Pinned here:
 * - a live run lands the arriving rows in the working database (a backup-only
 *   character arrives with its whole family; a character on both sides keeps
 *   the policy's result) and `MergeApplyResult.destinationPath` IS the live
 *   path;
 * - a poisoned backup (the dangling `chat-live-nowhere` reference, the
 *   rollback test's poison shape) refuses with `merge_apply_failed` and
 *   leaves the working file byte-identical to its settled state and its rows
 *   unchanged — the existing ROLLBACK contract, now on the live file; the
 *   live file is never removed;
 * - the working file's journal mode is `wal` before the run, after a live
 *   run and after a failed one (the packed-copy rituals stay off the live
 *   file).
 */
import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	characters,
	chats,
	chatBranches,
	messages,
	createStoreContainer,
	type StoreContainer,
} from "@vibe-tavern/db";
import { applyMergePolicies } from "../src/domain/backup/backup-merge-apply.js";
import { DomainError } from "../src/shared/errors.js";

const NOW = "2026-12-11T00:00:00.000Z";

/** One install on its own `vt-` root (the fixture discipline of the merge
 *  tests; the test preload's sweep owns the roots after the DBs close). */
interface LiveInstall {
	root: string;
	dbPath: string;
	stores: StoreContainer;
}

async function makeLiveInstall(prefix: string): Promise<LiveInstall> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const dbPath = join(root, "data", "vibe-tavern.db");
	await mkdir(join(root, "data"), { recursive: true });
	const stores = await createStoreContainer(dbPath, join(root, "data"));
	return { root, dbPath, stores };
}

/** Settle a WAL store file so a byte comparison reads a settled file (R16):
 *  a drizzle client's close() is deferred by its cached statements — the
 *  checkpoint into the main file must not be left to the collector. */
async function settleDb(dbPath: string): Promise<void> {
	const settle = new Database(dbPath);
	settle.run("PRAGMA wal_checkpoint(TRUNCATE)");
	settle.close();
}

/** The file's journal mode, read through a raw connection. */
const journalMode = (dbPath: string): string => {
	const raw = new Database(dbPath);
	const row = raw.query("PRAGMA journal_mode").get() as { journal_mode: string };
	raw.close();
	return row.journal_mode;
};

// The bind-parameter rest is a UNION OF TUPLES (not a plain array): the
// statement's `get` rest type resolves to `[SQLQueryBindings] |
// SQLQueryBindings[]`, which a plain-array spread does not satisfy.
const scalar = (db: Database, sql: string, ...params: [] | [string] | [string, string]): unknown => {
	const row = db.query(sql).get(...params) as Record<string, unknown> | null;
	if (row === null) return undefined;
	return row[Object.keys(row)[0] ?? ""];
};

describe("merge engine — live destination (BR-13a)", () => {
	it("lands the arriving rows in the working database under the policy", async () => {
		const current = await makeLiveInstall("vt-merge-live-a-");
		const backup = await makeLiveInstall("vt-merge-live-b-");
		// A character on BOTH sides with diverged content: a «take from
		// backup» conflict whose policy result is the backup's description.
		const descriptions = [
			[current, "live current description"],
			[backup, "live backup description"],
		] as const;
		for (const [install, description] of descriptions) {
			install.stores.db
				.insert(characters)
				.values({ id: "char-live", name: "Live Host", description, createdAt: NOW, updatedAt: NOW })
				.run();
		}
		// A character only in the backup, with its whole family (chat →
		// branch → message).
		backup.stores.db
			.insert(characters)
			.values({ id: "char-live-b-only", name: "Live Backup Only", description: "only in the backup", createdAt: NOW, updatedAt: NOW })
			.run();
		backup.stores.db
			.insert(chats)
			.values({ id: "chat-live-b-only", characterId: "char-live-b-only", activeBranchId: "branch-live-b-only", title: "live backup-only chat", createdAt: NOW, updatedAt: NOW })
			.run();
		backup.stores.db
			.insert(chatBranches)
			.values({ id: "branch-live-b-only", chatId: "chat-live-b-only", parentBranchId: null, label: "branch-live-b-only", createdAt: NOW })
			.run();
		backup.stores.db
			.insert(messages)
			.values({ id: "msg-live-b-only", chatId: "chat-live-b-only", branchId: "branch-live-b-only", role: "user", authorType: "user", position: 0, content: "live backup-only body", state: "active", createdAt: NOW, updatedAt: NOW })
			.run();
		// The engine opens the working file itself — the fixture clients close
		// first (the merge tests' WAL discipline).
		current.stores.db.$client.close();
		backup.stores.db.$client.close();
		// The working file is WAL before the run.
		expect(journalMode(current.dbPath)).toBe("wal");
		const result = await applyMergePolicies({
			currentDbPath: current.dbPath,
			backupDbCopyPath: backup.dbPath,
			conflictPolicy: "take-backup",
			secretsIncluded: true,
			tracesIncluded: true,
			assetFileFacts: {},
			fileItemFacts: {},
			fileItemCurrentIds: {},
			writeIntoLiveDatabase: true,
		});
		// The result stands in the WORKING database — the live path.
		expect(result.destinationPath).toBe(current.dbPath);
		// The policy's accounting ran on the live file: the shared character
		// overwritten; two NEW root entities arrived (the backup-only
		// character and its backup-only chat — the count is per root entity,
		// the RV-7 pins read the same way).
		expect(result.applied.overwritten).toBe(1);
		expect(result.applied.inserted).toBe(2);
		// The arriving rows ARE in the working database: the backup-only
		// character with its whole family...
		const raw = new Database(current.dbPath, { readonly: true });
		expect(scalar(raw, "SELECT COUNT(*) AS n FROM characters WHERE id = ?", "char-live-b-only")).toBe(1);
		expect(scalar(raw, "SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?", "chat-live-b-only")).toBe(1);
		// ...and the shared character keeps the policy's result — the backup's
		// content, the row updated in place (never deleted).
		expect(scalar(raw, "SELECT description FROM characters WHERE id = ?", "char-live")).toBe("live backup description");
		expect(scalar(raw, "SELECT COUNT(*) AS n FROM chats WHERE character_id = ?", "char-live")).toBe(0);
		// The merge was FK-clean on the live file.
		expect(raw.query("PRAGMA foreign_key_check").all()).toEqual([]);
		raw.close();
		// The working file's journal mode is STILL wal after the run — the
		// packed-copy ritual never touched it.
		expect(journalMode(current.dbPath)).toBe("wal");
	});

	it("rolls back a poisoned merge and leaves the working file exactly as it was", async () => {
		const current = await makeLiveInstall("vt-merge-live-rba-");
		const backup = await makeLiveInstall("vt-merge-live-rbb-");
		// The rollback test's shape: the current install holds chat X; the
		// backup holds the same chat with different content (a «take from
		// backup» conflict — B1 replaces it before the skip pass) — so the
		// dangling FK below cannot be skipped away and rides to COMMIT.
		for (const install of [current, backup]) {
			install.stores.db
				.insert(characters)
				.values({ id: "char-live-rb", name: "Live Rollback Host", description: "current", createdAt: NOW, updatedAt: NOW })
				.run();
			install.stores.db
				.insert(chats)
				.values({ id: "chat-live-rb", characterId: "char-live-rb", activeBranchId: "branch-live-rb", title: install === current ? "current X" : "backup X", createdAt: NOW, updatedAt: NOW })
				.run();
			install.stores.db
				.insert(chatBranches)
				.values({ id: "branch-live-rb", chatId: "chat-live-rb", parentBranchId: null, label: "branch-live-rb", createdAt: NOW })
				.run();
		}
		current.stores.db.$client.close();
		backup.stores.db.$client.close();
		// The poison: X's config row names a chat that exists in NEITHER
		// install. A validated backup is FK-consistent, so no container can
		// insert this row — it is exactly the genuinely-broken backup whose
		// missed reference surfaces as a COMMIT failure. A raw connection
		// writes it with FK enforcement off.
		const rawBackup = new Database(backup.dbPath);
		rawBackup.exec("PRAGMA foreign_keys = OFF");
		rawBackup
			.query("INSERT INTO experience_chat_configs (id, chat_id, context_source_chat_id, created_at, updated_at) VALUES ('cfg-live-rb', ?, 'chat-live-nowhere', ?, ?)")
			.run("chat-live-rb", NOW, NOW);
		rawBackup.close();
		// The working file is WAL before the run; settle it, then read its
		// bytes (R16 — the byte comparison reads a settled file).
		expect(journalMode(current.dbPath)).toBe("wal");
		await settleDb(current.dbPath);
		const beforeBytes = new Uint8Array(await Bun.file(current.dbPath).arrayBuffer());
		let failure: unknown = null;
		try {
			await applyMergePolicies({
				currentDbPath: current.dbPath,
				backupDbCopyPath: backup.dbPath,
				conflictPolicy: "take-backup",
				secretsIncluded: true,
				tracesIncluded: true,
				assetFileFacts: {},
				fileItemFacts: {},
				fileItemCurrentIds: {},
				writeIntoLiveDatabase: true,
			});
		} catch (error) {
			failure = error;
		}
		// The merge was refused for the commit-time FK violation — the same
		// error and reason as on the copy destination.
		expect(failure).toBeInstanceOf(DomainError);
		expect((failure as DomainError).kind).toBe("Unprocessable");
		expect((failure as DomainError).details?.reason).toBe("merge_apply_failed");
		// The working file still EXISTS — the failure removal is the copy's
		// ritual, never the live file's.
		expect(await Bun.file(current.dbPath).exists()).toBe(true);
		// Its bytes are identical to the settled state (settle again — the
		// engine's own connection closed inside the run, at a moment the test
		// does not choose).
		await settleDb(current.dbPath);
		const afterBytes = new Uint8Array(await Bun.file(current.dbPath).arrayBuffer());
		expect(Buffer.from(afterBytes).equals(Buffer.from(beforeBytes))).toBe(true);
		// Its rows are unchanged: chat X keeps the current title, and the
		// poisoned config row (or anything of the merge) never landed.
		const raw = new Database(current.dbPath, { readonly: true });
		expect(scalar(raw, "SELECT title FROM chats WHERE id = ?", "chat-live-rb")).toBe("current X");
		expect(scalar(raw, "SELECT COUNT(*) AS n FROM experience_chat_configs")).toBe(0);
		raw.close();
		// The journal mode is still wal after the failed run — the packed-copy
		// ritual never touched the live file.
		expect(journalMode(current.dbPath)).toBe("wal");
	});
});
