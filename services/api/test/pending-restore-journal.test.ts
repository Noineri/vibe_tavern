/**
 * RV-2_swap_journal tests — the swap's durable journal (DATA_BACKUP_RESTORE_
 * PLAN wave 9, item 2): intent before moves, reconciliation on resume,
 * rollback undo journaling, the completion verification, and the clean
 * tail's account guard.
 *
 * The starting point is the area-C closing-review probe (saved by the
 * supervisor at agent-work/br-refresh/probes/zz-review-c.test.ts, proven 3/3
 * passing on `b5d3f2b03` — every test pinned a defect). Its three states
 * that only exist between two real starts are taken over here with the
 * expectations INVERTED to the desired outcome, and the contract's own
 * cases are added alongside:
 *
 *   1. a kept recovery_incomplete marker whose staged extraction is GONE
 *      (removed directly — RV-3 spared marker-referenced staging from the
 *      readiness sweep, and a boot that finds this marker refuses before
 *      readiness ever runs it) — the next start rolls back to the whole old
 *      install instead of recording `applied` over a mixed one;
 *   2. a kill during the rollback — the next start resumes FORWARD, the
 *      re-journaled undo making the half-rolled-back item re-swappable, and
 *      records `applied` over one whole NEW install;
 *   3. an aside move whose journal write a kill consumed — the intent entry
 *      the new code writes BEFORE the move lets the rollback restore the
 *      database to the live path instead of deleting both copies;
 *   plus: the intent precedes the first rename (event order), the rollback
 *   journals its undo as it goes, `applied` only after every staged item is
 *   verified at its target, the account guard refusing to remove an
 *   unaccounted aside copy, old-release journals (appended and reduced)
 *   still resuming honestly, the byte-evidence tie-breaker against the
 *   restore point, a merge media op resuming from its intent, and the DB
 *   sidecars travelling aside and back.
 *
 * Fixture discipline is pending-restore.test.ts's (and the probe's): two
 * installs per case (a source whose backup becomes the staged set, a target
 * that swaps), FILE-backed template DBs forced into DELETE mode, the REAL
 * staging pipeline upstream (createVtBackup → staged upload layout →
 * stageReplaceRestore), the store clients closed with a synchronous garbage
 * collection before every hook call, injected `rename`/`writeMarker` seams
 * for the named failures, injected log (the console untouched), mkdtemp
 * `vt-review-c-` roots. Injections only ever REPRODUCE the crash states;
 * every swap/rollback/reconcile decision is the production code's.
 */
import { describe, expect, it, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { createStoreContainer, characters, chats, chatBranches, messages, providerProfiles, type StoreContainer } from "@vibe-tavern/db";
import { SNAPSHOT_ARCHIVE_NAME, createVtBackup } from "../src/domain/backup/backup-service.js";
import { writeArchiveToFile } from "../src/domain/backup/auto-backup-service.js";
import { stagedUploadArchivePath } from "../src/domain/backup/upload-staging.js";
import { walkFiles } from "../src/domain/backup/backup-validator.js";
import {
	pendingRestoreMarkerPath,
	stageReplaceRestore,
	writeMarker,
	type PendingRestoreJournalEntry,
	type PendingRestoreMarker,
} from "../src/domain/backup/restore-service.js";
import { applyPendingRestore, pendingRestoreResultPath, type PendingRestoreOutcome, type PendingRestoreResult } from "../src/server/pending-restore.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import type { RunningMigrationJournal } from "../src/domain/backup/backup-validator.js";

const VT_VERSION = "1.5.2-review-c";
const SLOW_TEST_TIMEOUT_MS = 30_000;
const FIXED_NOW = new Date("2026-12-12T12:00:00.000Z");
const FIXED_STAMP = FIXED_NOW.toISOString().replace(/[:.]/g, "-");
const API_KEYS = { A: "sk-vt-review-c-KEY-A", B: "sk-vt-review-c-KEY-B" };

/** The sorted staged set a full archive of the standard fixture carries. */
const INCOMING_ITEMS = ["assets/avatar.png", "characters/deep/note.json", "characters/mira.json", SNAPSHOT_ARCHIVE_NAME];

function utf8(value: string): Uint8Array {
	return new TextEncoder().encode(value);
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);
const isFile = (path: string): Promise<boolean> =>
	stat(path).then((entry) => entry.isFile(), () => false);

/** The standard included file set every fixture install carries. */
function fixtureFiles(tag: "A" | "B"): ReadonlyMap<string, Uint8Array> {
	return new Map([
		["characters/mira.json", utf8(JSON.stringify({ name: `Mira-${tag}` }))],
		["characters/deep/note.json", utf8(JSON.stringify({ note: `deep-${tag}` }))],
		["assets/avatar.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, tag.charCodeAt(0)])],
	]);
}

interface InstallFixture {
	readonly dataRoot: string;
	readonly dataDir: string;
	readonly dbPath: string;
	readonly backupsDir: string;
	readonly stagingRoot: string;
	readonly stores: StoreContainer;
	readonly readRunningMigrationJournal: () => Promise<RunningMigrationJournal>;
	readonly files: ReadonlyMap<string, Uint8Array>;
}

async function makeInstall(tag: "A" | "B"): Promise<InstallFixture> {
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-review-c-"));
	const dataDir = join(dataRoot, "data");
	const dbPath = join(dataDir, "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	await mkdir(join(dataDir, "backups"), { recursive: true });
	const stores = await createStoreContainer(dbPath, dataDir);
	// Rollback-journal mode: the swap is journal-agnostic and this removes the
	// WAL-sidecar race from the renames under test (the neighbour's lesson).
	stores.db.$client.exec("PRAGMA journal_mode = DELETE");

	await stores.providers.create({
		name: `Provider-${tag}`,
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: API_KEYS[tag],
	});
	const now = new Date().toISOString();
	stores.db.insert(characters).values({
		id: `char-${tag}`.toLowerCase(),
		name: `Character-${tag}`,
		description: "",
		alternateGreetingsJson: "[]",
		extensionsJson: "{}",
		tagsJson: "[]",
		status: "active",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chats).values({
		id: `chat-${tag}`.toLowerCase(),
		characterId: `char-${tag}`.toLowerCase(),
		personaId: null,
		activeBranchId: `branch-${tag}`.toLowerCase(),
		promptPresetId: null,
		title: `chat of ${tag}`,
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chatBranches).values({
		id: `branch-${tag}`.toLowerCase(),
		chatId: `chat-${tag}`.toLowerCase(),
		parentBranchId: null,
		label: `branch-${tag}`.toLowerCase(),
		createdAt: now,
	}).run();
	stores.db.insert(messages).values({
		id: `msg-${tag}`.toLowerCase(),
		chatId: `chat-${tag}`.toLowerCase(),
		branchId: `branch-${tag}`.toLowerCase(),
		role: "assistant",
		authorType: "character",
		position: 0,
		content: `greeting from ${tag}`,
		state: "active",
		createdAt: now,
		updatedAt: now,
	}).run();

	for (const [relativePath, bytes] of fixtureFiles(tag)) {
		const absolutePath = join(dataDir, ...relativePath.split("/"));
		await mkdir(join(absolutePath, ".."), { recursive: true });
		await writeFile(absolutePath, bytes);
	}

	const journalRows = stores.db.$client
		.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid")
		.all() as { created_at: number }[];
	const journalLast = journalRows.at(-1);
	const journalFacts: RunningMigrationJournal = {
		lastCreatedAt: journalLast === undefined ? null : Number(journalLast.created_at),
		appliedMigrationCount: journalRows.length,
	};
	stores.db.$client.close();

	const readRunningMigrationJournal = async (): Promise<RunningMigrationJournal> => journalFacts;

	return {
		dataRoot,
		dataDir,
		dbPath,
		backupsDir: join(dataDir, "backups"),
		stagingRoot: join(dataDir, "backups", "staging"),
		stores,
		readRunningMigrationJournal,
		files: fixtureFiles(tag),
	};
}

/** Row truth through a fresh handle (the neighbour's readRows idiom). */
function readRows(dbFilePath: string): { apiKey: string | null } {
	const db = new Database(dbFilePath);
	try {
		const key = db.query("SELECT api_key FROM provider_profiles LIMIT 1").get() as { api_key: string } | undefined;
		return { apiKey: key?.api_key ?? null };
	} finally {
		db.close();
	}
}

/** Stage one install's state into another through the REAL upstream pipeline. */
async function stageInstallInto(source: InstallFixture, target: InstallFixture): Promise<PendingRestoreMarker & { readonly restorePoint: string }> {
	const uploadId = randomUUID();
	await mkdir(join(target.stagingRoot, uploadId), { recursive: true });
	const created = await createVtBackup({
		dataDir: source.dataDir,
		dbPath: source.dbPath,
		vtVersion: VT_VERSION,
		secretsIncluded: true,
		tracesIncluded: true,
	});
	await writeArchiveToFile(created.archive, stagedUploadArchivePath(target.dataDir, uploadId));
	await stageReplaceRestore({
		uploadId,
		dataDir: target.dataDir,
		dbPath: target.dbPath,
		mode: "replace",
		vtVersion: VT_VERSION,
		readRunningMigrationJournal: target.readRunningMigrationJournal,
		log: () => {},
	});
	return JSON.parse(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf-8")) as PendingRestoreMarker & {
		readonly restorePoint: string;
	};
}

interface HookEvent {
	readonly kind: "rename" | "save";
	readonly from?: string;
	readonly to?: string;
	/** A DEEP COPY of the saved journal — the hook mutates its journal array
	 *  in place, so the captured reference would read as the final state. */
	readonly journal?: PendingRestoreJournalEntry[];
}

function runHook(
	install: InstallFixture,
	overrides: {
		now?: () => Date;
		rename?: (from: string, to: string) => Promise<void>;
		writeMarker?: typeof writeMarker;
	} = {},
): Promise<PendingRestoreOutcome> {
	return applyPendingRestore({ dataDir: install.dataDir, dbPath: install.dbPath, log: () => {}, ...overrides });
}

/** Assert-and-narrow an outcome (the neighbour's expectStatus idiom). */
function expectStatus<T extends PendingRestoreResult["status"]>(
	outcome: PendingRestoreOutcome,
	status: T,
): PendingRestoreResult & { status: T } {
	if (outcome.status === "no-marker") throw new Error(`expected outcome "${status}", got "no-marker"`);
	expect(outcome.status).toBe(status);
	if (outcome.status !== status) throw new Error(`expected outcome "${status}", got "${outcome.status}"`);
	return outcome as PendingRestoreResult & { status: T };
}

/** Closed-Database handles release at GC, not at close (the neighbour's
 *  measured Windows lesson) — a synchronous full GC before every hook run. */
function releaseClosedDbHandles(): void {
	Bun.gc(true);
}

async function waitForSidecarsGone(dbPath: string): Promise<void> {
	const sidecars = [`${dbPath}-wal`, `${dbPath}-shm`];
	for (let turn = 0; turn < 400; turn++) {
		const present = await Promise.all(sidecars.map((path) => stat(path).then(() => true, () => false)));
		if (!present.some(Boolean)) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`WAL sidecars never released after the fixture stores closed: ${sidecars.join(", ")}`);
}

async function readResult(install: InstallFixture): Promise<PendingRestoreResult> {
	return JSON.parse(await readFile(pendingRestoreResultPath(install.dataDir), "utf-8")) as PendingRestoreResult;
}

async function readMarkerFile(install: InstallFixture): Promise<PendingRestoreMarker> {
	return JSON.parse(await readFile(pendingRestoreMarkerPath(install.dataDir), "utf-8")) as PendingRestoreMarker;
}

async function assertFileBytes(dataDir: string, relativePath: string, bytes: Uint8Array): Promise<void> {
	const actual = new Uint8Array(await readFile(join(dataDir, ...relativePath.split("/"))));
	expect(Buffer.from(actual).equals(Buffer.from(bytes))).toBe(true);
}

/** The old install whole again: every fixture file at its own bytes and the
 *  database rows the target's own. */
async function assertOldInstall(target: InstallFixture): Promise<void> {
	expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.B);
	for (const [relativePath, bytes] of fixtureFiles("B")) {
		await assertFileBytes(target.dataDir, relativePath, bytes);
	}
}


// The restore hold (RV-6) is process-global: a completed staging leaves it
// `staged` for the exit grace plus the lift margin, so every test starts
// from idle and the file ends clean — without it a later file in the shared
// api-suite process would find the hold still staged.
beforeEach(() => {
	__resetRestoreHoldForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
});

describe("RV-2 — the swap's durable journal", () => {
	// The area-C probe's first state, inverted: a boot that keeps a
	// recovery_incomplete marker is REFUSED by the wrapper (RV-3) before
	// readiness — the staged extraction survives the boot and the sweep —
	// so the state exercised here (the extraction gone under a kept marker)
	// is produced directly, and the next start must NOT read the old bytes
	// standing at the target as "already in place" — the kept journal names
	// each item's state, the missing staged items prove unresolvable, and
	// the run rolls back to the whole old install instead of recording
	// `applied` over a mixed one.
	it("a kept recovery_incomplete marker resumes with its staged extraction gone: rolled back over the whole old install, never applied", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const noteTargetAbs = join(target.dataDir, "characters", "deep", "note.json");
		const noteStagedAbs = join(extractionDir, "characters", "deep", "note.json");
		const dbStagedAbs = join(extractionDir, SNAPSHOT_ARCHIVE_NAME);

		// Run 1 — a failure whose recovery cannot complete: note's rename-back
		// and restore-point fallback both fail, so note stays swapped in place
		// and the marker is KEPT; every other item rolled back to the old
		// bytes. The database's forward move fails last.
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const first = expectStatus(
			await runHook(target, {
				now: () => FIXED_NOW,
				rename: async (from, to) => {
					if (from === noteTargetAbs && to === noteStagedAbs) throw new Error("injected rename-back failure");
					if (from.includes(".tmp-restore-item-") && to === noteTargetAbs) throw new Error("injected recovery failure");
					if (from === dbStagedAbs && to === target.dbPath) throw new Error("injected forward failure on the database");
					await rename(from, to);
				},
			}),
			"failed",
		);
		expect(first.reason).toBe("recovery_incomplete");
		// The kept marker carries the journal's PER-ITEM truth (RV-2): only
		// note is still swapped — carrying its staged content's fingerprint —
		// every undone item is named `rolled-back`. The old reduction to
		// only-swapped entries is what let the next start lie once the
		// extraction was gone.
		const noteBytes = fixtureFiles("A").get("characters/deep/note.json") as Uint8Array;
		const keptMarker = await readMarkerFile(target);
		expect(keptMarker.journal).toEqual([
			{ path: "assets/avatar.png", kind: "rolled-back" },
			{ path: "characters/deep/note.json", kind: "swapped", size: noteBytes.byteLength, sha256: new Bun.CryptoHasher("sha256").update(noteBytes).digest("hex") },
			{ path: "characters/mira.json", kind: "rolled-back" },
			{ path: SNAPSHOT_ARCHIVE_NAME, kind: "rolled-back" },
		]);
		expect(await isFile(join(target.backupsDir, marker.restorePoint))).toBe(true);

		// The staged copies must be GONE for the next start — a state that only
		// arises OUTSIDE the sweep now (RV-3: the sweep spares what the kept
		// marker names, and the boot that found this marker refused before
		// readiness ever ran the sweep): the extraction is removed directly,
		// the same filesystem state the pre-RV-3 sweep produced.
		await rm(extractionDir, { recursive: true, force: true });
		expect(await exists(extractionDir)).toBe(false);

		// Run 2 — the next start: the rolled-back items' staged copies are
		// gone and their journal states prove the target holds the old bytes,
		// so the swap is unresolvable — the run rolls back to the old install
		// (note's undo via the restore point fallback) instead of recording
		// `applied` over a mixed install.
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const second = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "rolled-back");
		expect(second.reason).toBe("swap_failed");
		expect(second.appliedCount).toBe(0);

		// The old install is whole: B's rows and B's bytes everywhere.
		await assertOldInstall(target);
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(result.reason).toBe("swap_failed");
		// A clean rollback removes the attempt: marker, the (already swept)
		// extraction, the emptied replaced folder. The restore point stays.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect(await exists(join(target.backupsDir, `replaced-${FIXED_STAMP}`))).toBe(false);
		expect(await isFile(join(target.backupsDir, marker.restorePoint))).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	// The area-C probe's second state, inverted: a kill DURING the rollback
	// leaves the forward journal over a half-rolled-back install — but the
	// rollback now journals its undo as it goes, and the reconcile reads the
	// files against the journal: the undone item (old bytes back in place,
	// its staged copy back in the extraction, its aside copy consumed) is
	// re-swapped forward, the still-swapped items hold, and the run records
	// `applied` over ONE WHOLE new install — never over a mix.
	it("a kill during the rollback resumes forward: applied over one whole new install", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const asideDir = join(target.backupsDir, `replaced-${FIXED_STAMP}`);

		// Hand-build the kill-during-rollback state: the first three items had
		// swapped forward (their old bytes aside), then the rollback ran and a
		// kill interrupted it right after avatar's undo — avatar's new bytes
		// are back in the extraction and its old bytes back in place; note and
		// mira are still new-in-place with their old bytes aside. The journal
		// still lists ALL THREE as swapped — exactly what a kill between the
		// undo's last rename and its undo-journal write leaves behind.
		const stagedItems = await walkFiles(extractionDir);
		const movedPaths = ["assets/avatar.png", "characters/deep/note.json", "characters/mira.json"];
		for (const relativePath of movedPaths) {
			const targetAbs = join(target.dataDir, ...relativePath.split("/"));
			const asideAbs = join(asideDir, ...relativePath.split("/"));
			const stagedAbs = join(extractionDir, ...relativePath.split("/"));
			await mkdir(join(asideAbs, ".."), { recursive: true });
			await rename(targetAbs, asideAbs);
			await rename(stagedAbs, targetAbs);
		}
		// The rollback's undo of avatar, interrupted right here by the kill:
		await rename(join(target.dataDir, "assets", "avatar.png"), join(extractionDir, "assets", "avatar.png"));
		await rename(join(asideDir, "assets", "avatar.png"), join(target.dataDir, "assets", "avatar.png"));
		const journal: PendingRestoreJournalEntry[] = movedPaths.map((path) => ({ path, kind: "swapped" }));
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			staged: stagedItems,
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal,
		});

		// The next start: avatar's copies prove the undo completed unjournaled
		// (staged present, aside gone, target present) → re-swapped forward;
		// note and mira hold; the database swaps forward. `applied` — and
		// every byte the backup carried.
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const applied = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "applied");
		expect(applied.appliedCount).toBe(INCOMING_ITEMS.length);

		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		for (const [relativePath, bytes] of fixtureFiles("A")) {
			await assertFileBytes(target.dataDir, relativePath, bytes);
		}
		const result = await readResult(target);
		expect(result.status).toBe("applied");
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	// The area-C probe's third state, inverted — built the way the NEW code
	// leaves it: the item's INTENT is on the marker before the aside move, so
	// the kill window "aside move landed, journal write consumed" still names
	// the database. The resumed run's staged-into-place rename fails, and the
	// file-derived undo restores the old database to the live path — the old
	// defect deleted both copies and recorded `rolled-back` over nothing.
	it("an aside move whose journal write a kill consumed rolls back to a database at the live path", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const asideDir = join(target.backupsDir, `replaced-${FIXED_STAMP}`);
		const dbStagedAbs = join(extractionDir, SNAPSHOT_ARCHIVE_NAME);
		const stagedItems = await walkFiles(extractionDir);

		// The intent is written BEFORE the aside move (the durable-intent
		// rule), then the old database moves aside, then the process dies
		// before the aside's journal write — the disk has the aside copy, the
		// journal names the intent.
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			staged: stagedItems,
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: [{ path: SNAPSHOT_ARCHIVE_NAME, kind: "pending" }],
		});
		await mkdir(asideDir, { recursive: true });
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		await rename(target.dbPath, join(asideDir, SNAPSHOT_ARCHIVE_NAME));

		// The next start resumes; the staged-into-place rename of the database
		// fails (the failure the contract's rollback exists for).
		expectStatus(
			await runHook(target, {
				now: () => FIXED_NOW,
				rename: async (from, to) => {
					if (from === dbStagedAbs && to === target.dbPath) throw new Error("injected staged-database rename failure");
					await rename(from, to);
				},
			}),
			"rolled-back",
		);

		// The undo read the copies: the old database is BACK at the live path
		// (the intent entry told the rollback an aside copy could exist), the
		// aside copy consumed, the attempt removed.
		expect(await isFile(target.dbPath)).toBe(true);
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.B);
		expect(await exists(join(asideDir, SNAPSHOT_ARCHIVE_NAME))).toBe(false);
		expect(await exists(extractionDir)).toBe(false);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(result.reason).toBe("swap_failed");
		// The restore point still holds the old install.
		expect(await isFile(join(target.backupsDir, marker.restorePoint))).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	it("each item's INTENT is on the marker before its first rename, and each completed move after it lands", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const asideDir = join(target.backupsDir, `replaced-${FIXED_STAMP}`);
		const avatarTargetAbs = join(target.dataDir, "assets", "avatar.png");
		const avatarAsideAbs = join(asideDir, "assets", "avatar.png");
		const avatarStagedAbs = join(extractionDir, "assets", "avatar.png");

		const events: HookEvent[] = [];
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		expectStatus(
			await runHook(target, {
				now: () => FIXED_NOW,
				rename: async (from, to) => {
					events.push({ kind: "rename", from, to });
					await rename(from, to);
				},
				writeMarker: async (dataDir, backupsDir, savedMarker) => {
					events.push({ kind: "save", journal: (savedMarker.journal ?? []).map((entry) => ({ ...entry })) });
					await writeMarker(dataDir, backupsDir, savedMarker);
				},
			}),
			"applied",
		);

		const indexOf = (predicate: (event: HookEvent) => boolean): number => {
			const index = events.findIndex(predicate);
			expect(index).toBeGreaterThanOrEqual(0);
			return index;
		};
		const saveWith = (path: string, kind: string): ((event: HookEvent) => boolean) =>
			(event) => event.kind === "save" && (event.journal ?? []).some((entry) => entry.path === path && entry.kind === kind);
		const renameOf = (from: string, to: string): ((event: HookEvent) => boolean) =>
			(event) => event.kind === "rename" && event.from === from && event.to === to;

		// The first item's order — intent, aside move, moved-aside journal,
		// into-place move, swapped journal:
		const intentSaved = indexOf(saveWith("assets/avatar.png", "pending"));
		const asideMoved = indexOf(renameOf(avatarTargetAbs, avatarAsideAbs));
		const asideJournaled = indexOf(saveWith("assets/avatar.png", "moved-aside"));
		const placed = indexOf(renameOf(avatarStagedAbs, avatarTargetAbs));
		const swapJournaled = indexOf(saveWith("assets/avatar.png", "swapped"));
		expect(intentSaved).toBeLessThan(asideMoved);
		expect(asideMoved).toBeLessThan(asideJournaled);
		expect(asideJournaled).toBeLessThan(placed);
		expect(placed).toBeLessThan(swapJournaled);
		// The intent save was the FIRST save that named the item — and no
		// rename of the item preceded it.
		expect(events.slice(0, intentSaved).some((event) => event.kind === "rename" && (event.from === avatarTargetAbs || event.to === avatarTargetAbs))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("the rollback journals its undo as it goes: the final saved marker carries every item rolled-back, then the rollback record", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await stageInstallInto(source, target);
		// A local file the archive does not carry: the extras walk moves it
		// aside after the items, and the failure below fires exactly there —
		// so the rollback's undo walk covers a swapped item, the database AND
		// a moved-aside extra's intent.
		const extraBytes = utf8('{"only":"B"}');
		const extraTargetAbs = join(target.dataDir, "characters", "b-only.json");
		await writeFile(extraTargetAbs, extraBytes);
		const extraAsideAbs = join(target.backupsDir, `replaced-${FIXED_STAMP}`, "characters", "b-only.json");
		const savedJournals: PendingRestoreJournalEntry[][] = [];

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(
			await runHook(target, {
				now: () => FIXED_NOW,
				rename: async (from, to) => {
					// Fail the EXTRA's aside move — after every staged item
					// completed: a clean rollback of the whole journal then runs.
					if (to === extraAsideAbs) throw new Error("injected mid-swap failure");
					await rename(from, to);
				},
				writeMarker: async (dataDir, backupsDir, savedMarker) => {
					savedJournals.push((savedMarker.journal ?? []).map((entry) => ({ ...entry })));
					await writeMarker(dataDir, backupsDir, savedMarker);
				},
			}),
			"rolled-back",
		);
		expect(outcome.reason).toBe("swap_failed");

		// The saves INSIDE the rollback: undo saves whose journals carry
		// `rolled-back` per item as the undo completes — the pin that a kill
		// mid-rollback leaves per-item truth, not the full forward journal.
		const undoSaves = savedJournals.filter((journal) => journal.some((entry) => entry.kind === "rolled-back"));
		expect(undoSaves.length).toBeGreaterThan(0);
		expect(undoSaves[0]?.some((entry) => entry.kind === "rolled-back")).toBe(true);
		// The LAST save before the record is the rollback record itself: every
		// journal entry rolled-back (the swap's items AND the extra's intent).
		const last = savedJournals.at(-1);
		expect(last?.length).toBeGreaterThan(0);
		expect(last?.every((entry) => entry.kind === "rolled-back")).toBe(true);
		expect(last?.some((entry) => entry.path === "characters/b-only.json" && entry.kind === "rolled-back")).toBe(true);
		// The live install is the old one, whole — the extra NEVER left its
		// live path (its intent alone must not turn into a move, and its undo
		// must never rename it into the extraction the clean tail deletes).
		const liveExtra = new Uint8Array(await readFile(extraTargetAbs));
		expect(Buffer.from(liveExtra).equals(Buffer.from(extraBytes))).toBe(true);
		await assertOldInstall(target);
	}, SLOW_TEST_TIMEOUT_MS);

	it("`applied` is recorded only after every staged item is verified at its target: a vanished target rolls the swap back", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const asideDir = join(target.backupsDir, `replaced-${FIXED_STAMP}`);

		// Hand-build a state the forward journal claims COMPLETE — every item
		// swapped, old bytes aside — except mira's target file is GONE (lost
		// after the swap's own renames, the state a broken completion would
		// happily record as `applied`).
		for (const relativePath of ["assets/avatar.png", "characters/deep/note.json", "characters/mira.json"]) {
			const targetAbs = join(target.dataDir, ...relativePath.split("/"));
			const asideAbs = join(asideDir, ...relativePath.split("/"));
			const stagedAbs = join(extractionDir, ...relativePath.split("/"));
			await mkdir(join(asideAbs, ".."), { recursive: true });
			await rename(targetAbs, asideAbs);
			await rename(stagedAbs, targetAbs);
		}
		await mkdir(asideDir, { recursive: true });
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		await rename(target.dbPath, join(asideDir, SNAPSHOT_ARCHIVE_NAME));
		await rename(join(extractionDir, SNAPSHOT_ARCHIVE_NAME), target.dbPath);
		await rm(join(target.dataDir, "characters", "mira.json"));
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			staged: [...INCOMING_ITEMS],
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: INCOMING_ITEMS.map((path) => ({ path, kind: "swapped" as const })),
		});

		// The verification gate (RV-2) catches mira before the completion
		// record: the swap rolls back, and the file-derived undo restores the
		// whole old install — mira from its aside copy.
		const outcome = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "rolled-back");
		expect(outcome.reason).toBe("swap_failed");
		expect(outcome.detail).toContain("characters/mira.json");

		await assertOldInstall(target);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect(await exists(extractionDir)).toBe(false);
		expect(await exists(asideDir)).toBe(false);
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(result.reason).toBe("swap_failed");
	}, SLOW_TEST_TIMEOUT_MS);

	it("the clean tail refuses to remove an aside copy the journal cannot account for: failed, marker and folder kept", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const asideDir = join(target.backupsDir, `replaced-${FIXED_STAMP}`);
		const dbStagedAbs = join(extractionDir, SNAPSHOT_ARCHIVE_NAME);
		const stagedItems = await walkFiles(extractionDir);

		// A copy sits in the replaced folder that NO journal entry will name
		// — and its live path is empty, so this aside copy may be the file's
		// only remaining bytes. The clean tail must never delete it.
		const ghostRel = "characters/ghost.json";
		const ghostAsideAbs = join(asideDir, ...ghostRel.split("/"));
		await mkdir(join(ghostAsideAbs, ".."), { recursive: true });
		await writeFile(ghostAsideAbs, utf8('{"ghost":"unaccounted"}'), "utf-8");
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			staged: stagedItems,
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: [],
		});

		// The swap fails on the database's into-place move (its usual clean
		// rollback runs — every journaled item undone) — but the account
		// guard stops the tail before the replaced folder.
		const outcome = expectStatus(
			await runHook(target, {
				now: () => FIXED_NOW,
				rename: async (from, to) => {
					if (from === dbStagedAbs && to === target.dbPath) throw new Error("injected staged-database rename failure");
					await rename(from, to);
				},
			}),
			"failed",
		);
		expect(outcome.reason).toBe("recovery_incomplete");
		expect(outcome.detail).toContain(ghostRel);

		// The ghost copy SURVIVES; the marker stays (the swap is unresolved);
		// the staged extraction stays (a resume may still need it). The old
		// install is whole (the rollback itself succeeded).
		const ghostBytes = new Uint8Array(await readFile(ghostAsideAbs));
		expect(Buffer.from(ghostBytes).equals(Buffer.from(utf8('{"ghost":"unaccounted"}')))).toBe(true);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(true);
		expect(await exists(extractionDir)).toBe(true);
		await assertOldInstall(target);
		const result = await readResult(target);
		expect(result.status).toBe("failed");
		expect(result.reason).toBe("recovery_incomplete");
	}, SLOW_TEST_TIMEOUT_MS);

	it("an old release's appended journal (moved-aside and swapped for one path) still resumes and swaps", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const asideDir = join(target.backupsDir, `replaced-${FIXED_STAMP}`);

		// The first release APPENDED journal entries per move: a crash after
		// the item's completion left `moved-aside` AND `swapped` for one path.
		const avatarAsideAbs = join(asideDir, "assets", "avatar.png");
		await mkdir(join(avatarAsideAbs, ".."), { recursive: true });
		await rename(join(target.dataDir, "assets", "avatar.png"), avatarAsideAbs);
		await rename(join(extractionDir, "assets", "avatar.png"), join(target.dataDir, "assets", "avatar.png"));
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			staged: [...INCOMING_ITEMS],
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: [
				{ path: "assets/avatar.png", kind: "moved-aside" },
				{ path: "assets/avatar.png", kind: "swapped" },
			],
		});

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		expectStatus(await runHook(target, { now: () => FIXED_NOW }), "applied");
		// The old-shape journal resolved to the completed forward state: A's
		// bytes everywhere, B's old install aside.
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		for (const [relativePath, bytes] of fixtureFiles("A")) {
			await assertFileBytes(target.dataDir, relativePath, bytes);
		}
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("an old release's reduced journal over a swept extraction cannot record applied: the restore point's bytes prove the items rolled back", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const noteTargetAbs = join(target.dataDir, "characters", "deep", "note.json");
		const noteStagedAbs = join(extractionDir, "characters", "deep", "note.json");
		const dbStagedAbs = join(extractionDir, SNAPSHOT_ARCHIVE_NAME);

		// Run 1 — the same unrecoverable failure as the swept-extraction case
		// above — but the kept marker is hand-REDUCED to the first release's
		// shape: only the still-swapped item named, the undone items unnamed.
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		expectStatus(
			await runHook(target, {
				now: () => FIXED_NOW,
				rename: async (from, to) => {
					if (from === noteTargetAbs && to === noteStagedAbs) throw new Error("injected rename-back failure");
					if (from.includes(".tmp-restore-item-") && to === noteTargetAbs) throw new Error("injected recovery failure");
					if (from === dbStagedAbs && to === target.dbPath) throw new Error("injected forward failure on the database");
					await rename(from, to);
				},
			}),
			"failed",
		);
		const reduced: PendingRestoreMarker = { ...(await readMarkerFile(target)), journal: [{ path: "characters/deep/note.json", kind: "swapped" }] };
		await writeMarker(target.dataDir, target.backupsDir, reduced);

		// The extraction must be GONE (removed directly — RV-3 spared it from
		// the sweep, see the first case); the next start finds avatar, mira
		// and the database unjournaled, staged-gone, target-present — and
		// reads their target bytes against the restore point: they ARE the
		// pre-restore bytes, so they were rolled back and can never be
		// "already in place".
		await rm(extractionDir, { recursive: true, force: true });
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const second = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "rolled-back");
		expect(second.reason).toBe("swap_failed");

		// The old install is whole — the lie ("applied over a mixed install")
		// never happens, even on a marker the previous code wrote.
		await assertOldInstall(target);
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(result.reason).toBe("swap_failed");
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a merge media op interrupted between its into-place move and its journal write resumes to applied", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));

		// A merge marker over the real extraction: the DB is the staged item;
		// one media op brings a folder under a NEW name (a re-id'd entity).
		const stagedFolderRel = "characters/mira-staged";
		const liveFolderRel = "characters/mira-live";
		const stagedFolderAbs = join(extractionDir, ...stagedFolderRel.split("/"));
		const liveFolderAbs = join(target.dataDir, ...liveFolderRel.split("/"));
		const identityBytes = utf8(JSON.stringify({ id: "char-new-identity" }));
		await mkdir(stagedFolderAbs, { recursive: true });
		await writeFile(join(stagedFolderAbs, "identity.json"), identityBytes);
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			mode: "merge",
			conflictPolicy: "keep-current",
			staged: [SNAPSHOT_ARCHIVE_NAME],
			mediaOps: [{ kind: "entity-folder", folder: "characters", fromName: "mira-staged", toName: "mira-live" }],
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: [
				// The kill window: the op's INTENT (with its extraction-relative
				// source) is on the marker, the into-place move landed, the
				// journal write did not.
				{ path: liveFolderRel, kind: "pending", from: stagedFolderRel },
			],
		});
		await mkdir(join(liveFolderAbs, ".."), { recursive: true });
		await rename(stagedFolderAbs, liveFolderAbs);

		// The next start: the merged database swaps, the media op's consumed
		// staged copy with the target present reconciles to `media-swapped`,
		// the merge's own items are complete — `applied`, the extras walk
		// never runs (a merge touches only its own items).
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const applied = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "applied");
		expect(applied.appliedCount).toBe(2);

		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		const landedIdentity = new Uint8Array(await readFile(join(liveFolderAbs, "identity.json")));
		expect(Buffer.from(landedIdentity).equals(Buffer.from(identityBytes))).toBe(true);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		const result = await readResult(target);
		expect(result.status).toBe("applied");
	}, SLOW_TEST_TIMEOUT_MS);

	it("the completion verifies content against the staged copy: a decoy moved into an item's target never records applied", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const miraTargetAbs = join(target.dataDir, "characters", "mira.json");
		const miraStagedAbs = join(extractionDir, "characters", "mira.json");
		const decoyBytes = utf8('{"mira":"DECOY-never-the-staged-copy"}');
		const decoyAbs = join(target.dataRoot, "decoy.json");
		await writeFile(decoyAbs, decoyBytes);

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(
			await runHook(target, {
				now: () => FIXED_NOW,
				rename: async (from, to) => {
					// The subverted move: mira's staged copy never travels — a
					// decoy takes its destination instead (the mid-swap
					// interference class).
					if (from === miraStagedAbs && to === miraTargetAbs) {
						await rename(decoyAbs, to);
						return;
					}
					await rename(from, to);
				},
			}),
			"rolled-back",
		);
		// The completion verification compared mira's target against the
		// staged copy's fingerprint (byte size + SHA-256, captured before the
		// move) and refused the completion — the record never says applied;
		// the swap rolled back instead.
		expect(outcome.reason).toBe("swap_failed");
		expect(outcome.detail).toContain("characters/mira.json");
		expect(outcome.detail).toContain("content does not match the staged copy");
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(result.reason).toBe("swap_failed");

		// The rollback converged on the whole OLD install: the undo's
		// contradictory-copies check threw (the staged copy never moved, so
		// the target and the aside copy both held content), and the
		// restore-point fallback replaced the decoy with mira's true old
		// bytes — B's bytes everywhere, B's rows, marker gone.
		const targetBytes = new Uint8Array(await readFile(miraTargetAbs));
		expect(Buffer.from(targetBytes).equals(Buffer.from(fixtureFiles("B").get("characters/mira.json") as Uint8Array))).toBe(true);
		await assertOldInstall(target);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect(await exists(extractionDir)).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a resumed item whose journaled fingerprint does not match its target's content rolls back", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const asideDir = join(target.backupsDir, `replaced-${FIXED_STAMP}`);

		// Hand-build the all-swapped state with journal entries that carry the
		// ORIGINAL run's fingerprints — real for avatar, note and the
		// database, but mira's names the WRONG bytes (the old install's), as
		// if the target's content had been substituted after the swap.
		const shaOf = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
		// The hand-moves rename the live database, so the closed store's
		// lingering handle is released first (the fixture discipline).
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const movedPaths = ["assets/avatar.png", "characters/deep/note.json", "characters/mira.json"];
		for (const relativePath of movedPaths) {
			const targetAbs = join(target.dataDir, ...relativePath.split("/"));
			const asideAbs = join(asideDir, ...relativePath.split("/"));
			const stagedAbs = join(extractionDir, ...relativePath.split("/"));
			await mkdir(join(asideAbs, ".."), { recursive: true });
			await rename(targetAbs, asideAbs);
			await rename(stagedAbs, targetAbs);
		}
		await mkdir(asideDir, { recursive: true });
		const dbStagedAbs = join(extractionDir, SNAPSHOT_ARCHIVE_NAME);
		const dbStagedBytes = new Uint8Array(await readFile(dbStagedAbs));
		await rename(target.dbPath, join(asideDir, SNAPSHOT_ARCHIVE_NAME));
		await rename(dbStagedAbs, target.dbPath);
		const journal: PendingRestoreJournalEntry[] = [
			{ path: "assets/avatar.png", kind: "swapped", size: (fixtureFiles("A").get("assets/avatar.png") as Uint8Array).byteLength, sha256: shaOf(fixtureFiles("A").get("assets/avatar.png") as Uint8Array) },
			{ path: "characters/deep/note.json", kind: "swapped", size: (fixtureFiles("A").get("characters/deep/note.json") as Uint8Array).byteLength, sha256: shaOf(fixtureFiles("A").get("characters/deep/note.json") as Uint8Array) },
			{ path: "characters/mira.json", kind: "swapped", size: (fixtureFiles("B").get("characters/mira.json") as Uint8Array).byteLength, sha256: shaOf(fixtureFiles("B").get("characters/mira.json") as Uint8Array) },
			{ path: SNAPSHOT_ARCHIVE_NAME, kind: "swapped", size: dbStagedBytes.byteLength, sha256: shaOf(dbStagedBytes) },
		];
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			staged: [...INCOMING_ITEMS],
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal,
		});

		// The resume: mira's target holds A's bytes, the journal names B's —
		// the content does not match, so the completion is refused and the
		// swap rolls back to the whole old install.
		const outcome = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "rolled-back");
		expect(outcome.reason).toBe("swap_failed");
		expect(outcome.detail).toContain("characters/mira.json");
		expect(outcome.detail).toContain("content does not match the staged copy");

		await assertOldInstall(target);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(result.reason).toBe("swap_failed");
	}, SLOW_TEST_TIMEOUT_MS);

	it("the old database's sidecars travel aside, are journaled, and return on a rollback", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const dbStagedAbs = join(extractionDir, SNAPSHOT_ARCHIVE_NAME);
		const walBytes = utf8("stale-wal-bytes");
		const shmBytes = utf8("stale-shm-bytes");

		// Stale sidecars sit beside the live database — the swap must move
		// them aside BEFORE the staged snapshot lands (a stale WAL next to the
		// new database would corrupt it) and the rollback must bring them back.
		// The sidecar-gone guard runs FIRST (it would otherwise poll against
		// these very sentinels), then the sentinels are written.
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		await writeFile(`${target.dbPath}-wal`, walBytes);
		await writeFile(`${target.dbPath}-shm`, shmBytes);

		const savedJournals: PendingRestoreJournalEntry[][] = [];
		const outcome = expectStatus(
			await runHook(target, {
				now: () => FIXED_NOW,
				rename: async (from, to) => {
					if (from === dbStagedAbs && to === target.dbPath) throw new Error("injected staged-database rename failure");
					await rename(from, to);
				},
				writeMarker: async (dataDir, backupsDir, savedMarker) => {
					savedJournals.push((savedMarker.journal ?? []).map((entry) => ({ ...entry })));
					await writeMarker(dataDir, backupsDir, savedMarker);
				},
			}),
			"rolled-back",
		);
		expect(outcome.reason).toBe("swap_failed");

		// The sidecars moved aside (journaled as their own moved-aside paths)
		// and the undo returned them beside the restored database.
		const anySave = savedJournals.flat();
		expect(anySave.some((entry) => entry.path === `${SNAPSHOT_ARCHIVE_NAME}-wal` && entry.kind === "moved-aside")).toBe(true);
		expect(anySave.some((entry) => entry.path === `${SNAPSHOT_ARCHIVE_NAME}-shm` && entry.kind === "moved-aside")).toBe(true);
		const walBack = new Uint8Array(await readFile(`${target.dbPath}-wal`));
		const shmBack = new Uint8Array(await readFile(`${target.dbPath}-shm`));
		expect(Buffer.from(walBack).equals(Buffer.from(walBytes))).toBe(true);
		expect(Buffer.from(shmBack).equals(Buffer.from(shmBytes))).toBe(true);
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.B);
		// A clean rollback removes the attempt; the journal accounted for the
		// sidecar copies, so the replaced folder went with it.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect(await exists(join(target.backupsDir, `replaced-${FIXED_STAMP}`))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);
});
