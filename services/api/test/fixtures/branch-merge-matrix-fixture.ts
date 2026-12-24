/**
 * Shared fixture for the BR-12 branch-aware merge matrix (the
 * characterization units that pin how today's merge treats a chat's branches
 * under each conflict policy) and for BR-12a's own keep-the-branch pins,
 * which build their scenarios through {@link buildCustomScenario}. NOT a test
 * file — the hygiene guard scans `*.test.ts` files only; every matrix test
 * file imports its cells from here.
 *
 * The harness mirrors `services/api/test/merge-chat-branches.test.ts`'s
 * `fixture()`: one base install on its own `vt-` root under `tmpdir()`
 * (never the owner's data directory), a data-dir copy per side, archives made
 * by the landed producer (`createVtBackup`), and applies through the REAL
 * live path (`applyLiveMergeRestore` — the merge applies into the working
 * database, so every apply runs on a FRESH copy of the current side's data
 * directory; the repeat-import scenario is the one deliberate exception,
 * two applies in a row on one copy).
 *
 * Why the pinned literals carry no raw row ids: ids a fixture generates come
 * from `IncrementingStoreIdGenerator`, whose per-session random seed makes
 * every id unstable across runs, and ids a merge generates are content
 * hashes that include timestamps (`brnch-merge-*`, `merge-row-*`) or plain
 * `randomUUID()`s. A literal carrying them would fail on every run. The
 * cell shape therefore pins each branch under a stable key ("root" for the
 * parentless branch, its label for a store-generated fork, `<label>
 * (imported)` for a merge-created copy), parents and fork anchors as the
 * parent-branch key and the anchor message's content, and each id only as
 * its kind (`store` | `merge-copy` | `uuid`). Contents are unique per side
 * in every scenario, so the contents identify rows unambiguously.
 */

import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { validateStagedBackup, type RunningMigrationJournal } from "../../src/domain/backup/backup-validator.js";
import { analyseStagedBackupForMerge, type MergeAnalysis, type MergeEntityCounts } from "../../src/domain/backup/backup-merge-analysis.js";
import { applyLiveMergeRestore } from "../../src/domain/backup/live-merge-restore.js";
import { createVtBackup } from "../../src/domain/backup/backup-service.js";
import { writeArchiveToFile } from "../../src/domain/backup/auto-backup-service.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot, stagedUploadArchivePath } from "../../src/domain/backup/upload-staging.js";
import { __resetRestoreHoldForTests } from "../../src/domain/backup/restore-hold.js";
import { ROOT_ENTITIES } from "../../src/domain/backup/backup-inventory.js";
import { MERGE_FILE_ROOTS } from "../../src/domain/backup/merge-file-plan.js";
import { isDomainError } from "../../src/shared/errors.js";
import type { MergeAccounting } from "../../src/domain/backup/merge-accounting.js";

// ─── Vocabulary ──────────────────────────────────────────────────────────────

export type MergePolicy = "keep-current" | "take-backup" | "keep-both";

export const MERGE_POLICIES: readonly MergePolicy[] = ["keep-current", "take-backup", "keep-both"];

/** The plan's scenarios S1–S12; S13 is the repeat protocol over
 *  `REPEAT_SCENARIOS`, not a fixture of its own. */
export type ScenarioId = "S1" | "S2" | "S3" | "S4" | "S5" | "S6" | "S7" | "S8" | "S9" | "S10" | "S11" | "S12";

/** S13: the scenarios whose archive is applied twice in a row on one copy. */
export const REPEAT_SCENARIOS: readonly Exclude<ScenarioId, "S1" | "S3" | "S5" | "S8" | "S9" | "S10" | "S12">[] = ["S2", "S4", "S6", "S7", "S11"];

/** The base fixture's stable anchors, captured once at base build (the same
 *  raw ids exist in every copied side). */
export interface FixtureIds {
	readonly characterId: string;
	readonly chatId: string;
	readonly rootBranchId: string;
	readonly u1: string;
	readonly a1: string;
	readonly u2: string;
	readonly a2: string;
}

/** One install's data directory and its database file. */
export interface SidePaths {
	readonly dir: string;
	readonly dbPath: string;
}

export interface BuiltScenario {
	/** A plan scenario's id (S1–S12), or `custom-N` for a BR-12a unit scenario
	 *  built through {@link buildCustomScenario}. */
	readonly id: string;
	/** The changed current side — settled, closed, never merged into directly. */
	readonly local: SidePaths;
	/** The archive made from the changed incoming side. */
	readonly archivePath: string;
	readonly journal: RunningMigrationJournal;
}

// ─── The cell shape (what every cell pins) ───────────────────────────────────

export interface CellAnalysis {
	/** The chats root's counts — the cell's subject. */
	readonly chats: MergeEntityCounts;
	/** Every OTHER root whose counts are not all-zero and not identical-only. */
	readonly notableRoots: Readonly<Record<string, MergeEntityCounts>>;
	/** True when ANY root (database or file) carries a conflict — the preview
	 *  would ask for a policy at all. */
	readonly asksPolicy: boolean;
}

export interface CellApplyAnswer {
	readonly restartRequired: false;
	readonly mode: "merge";
	readonly conflictPolicy: MergePolicy;
	readonly mediaOpCount: number;
	readonly fileOpCount: number;
	readonly mergeAccounting: MergeAccounting;
}

export type CellApply =
	| { readonly status: "applied"; readonly answer: CellApplyAnswer }
	/** The refusal pins the server's own sentence too (BR-12a's anchor
	 *  refusal is the first refused cell of the matrix). */
	| { readonly status: "refused"; readonly kind: string; readonly message: string; readonly details: Record<string, unknown> };

export interface CellVariantShape {
	readonly content: string;
	readonly selected: boolean;
}

export interface CellMessageShape {
	readonly content: string;
	readonly variants: readonly CellVariantShape[];
}

export interface CellBranchShape {
	readonly key: string;
	readonly idKind: "store" | "merge-copy" | "uuid";
	readonly label: string;
	readonly parent: string | null;
	/** The anchor message's CONTENT in the parent branch, or "<missing>". */
	readonly forkAnchor: string | null;
	readonly messages: readonly CellMessageShape[];
}

export interface CellChatShape {
	readonly key: string;
	readonly idKind: "store" | "uuid";
	readonly title: string;
	readonly activeBranch: string;
	readonly branches: readonly CellBranchShape[];
	/** (branch key, content) pairs — the fixtures carry no summaries, so the
	 *  summary ids pin nothing; sorted for determinism. */
	readonly summaries: readonly { readonly branch: string; readonly content: string }[];
}

export interface CellIntegrity {
	readonly foreignKeyViolations: readonly unknown[];
	readonly missingParents: readonly string[];
	readonly danglingAnchors: readonly string[];
	readonly missingActiveBranches: readonly string[];
}

export interface CellState {
	readonly chats: readonly CellChatShape[];
	readonly integrity: CellIntegrity;
}

export interface MatrixCell {
	readonly analysis: CellAnalysis;
	readonly apply: CellApply;
	readonly state: CellState;
}

/** One repeat-import cell: the SAME archive applied twice in a row on ONE
 *  fresh copy; each side of the pair records its own analysis / apply / state. */
export interface RepeatMatrixCell {
	readonly first: MatrixCell;
	readonly second: MatrixCell;
}

// ─── The scenario changes (the packet's fixture table) ───────────────────────

type SideChange = (stores: StoreContainer, ids: FixtureIds) => Promise<void>;

const addMessage = async (
	stores: StoreContainer,
	chatId: string,
	branchId: string,
	role: "user" | "assistant",
	authorType: "user" | "character",
	content: string,
): Promise<string> => {
	const message = await stores.messages.addMessage({ chatId, branchId, role, authorType, content });
	return message.id;
};

/** Fork the root branch from `u2` and add one message on the fork. */
const forkFromU2 = (label: string, content: string): SideChange => async (stores, ids) => {
	const branch = await stores.chats.forkBranch(ids.chatId, ids.u2, label);
	await addMessage(stores, ids.chatId, branch.id, "user", "user", content);
};

/** Add one user + one assistant message to the root branch's tail. */
const extendRoot = (userContent: string, assistantContent: string): SideChange => async (stores, ids) => {
	await addMessage(stores, ids.chatId, ids.rootBranchId, "user", "user", userContent);
	await addMessage(stores, ids.chatId, ids.rootBranchId, "assistant", "character", assistantContent);
};

/** Extend the root, then fork the root from the new assistant reply and add
 *  one message on the fork (the fork's history materializes through the
 *  store's own fork, the private prefix included). */
const extendThenFork = (userContent: string, assistantContent: string, forkLabel: string, childContent: string): SideChange =>
	async (stores, ids) => {
		await addMessage(stores, ids.chatId, ids.rootBranchId, "user", "user", userContent);
		const anchor = await addMessage(stores, ids.chatId, ids.rootBranchId, "assistant", "character", assistantContent);
		const branch = await stores.chats.forkBranch(ids.chatId, anchor, forkLabel);
		await addMessage(stores, ids.chatId, branch.id, "user", "user", childContent);
	};

const SCENARIO_CHANGES: Readonly<Record<ScenarioId, { readonly local: SideChange | null; readonly incoming: SideChange | null }>> = {
	// S1 identical: nothing on either side.
	S1: { local: null, incoming: null },
	// S2 incoming-only branch.
	S2: { local: null, incoming: forkFromU2("incoming fork", "incoming fork message") },
	// S3 local-only branch.
	S3: { local: forkFromU2("local fork", "local fork message"), incoming: null },
	// S4 the backup's root is longer.
	S4: { local: null, incoming: extendRoot("incoming u3", "incoming a3") },
	// S5 the local root is longer.
	S5: { local: extendRoot("local u3", "local a3"), incoming: null },
	// S6 two continuations of the same shared prefix.
	S6: { local: extendRoot("local u3", "local a3"), incoming: extendRoot("incoming u3", "incoming a3") },
	// S7 rerolls only: two new variants on a2, the selection back on the original.
	S7: {
		local: null,
		incoming: async (stores, ids) => {
			await stores.messages.addVariant(ids.a2, "reroll one");
			await stores.messages.addVariant(ids.a2, "reroll two");
			await stores.messages.selectVariant(ids.a2, 0);
		},
	},
	// S8 another selected reply, then play on.
	S8: {
		local: async (stores, ids) => {
			await addMessage(stores, ids.chatId, ids.rootBranchId, "user", "user", "following the local answer");
		},
		incoming: async (stores, ids) => {
			await stores.messages.addVariant(ids.a2, "incoming answer"); // addVariant selects the new variant
			await addMessage(stores, ids.chatId, ids.rootBranchId, "user", "user", "following the incoming answer");
		},
	},
	// S9 an older edit (u1, index 0).
	S9: {
		local: null,
		incoming: async (stores, ids) => {
			await stores.messages.editMessage(ids.u1, "u1 edited on the incoming device");
		},
	},
	// S10 chat-wide only: the chat renamed.
	S10: {
		local: null,
		incoming: async (stores, ids) => {
			await stores.chats.updateTitle(ids.chatId, "Matrix chat renamed");
		},
	},
	// S11 an incoming tail with a nested fork anchored on the tail.
	S11: { local: null, incoming: extendThenFork("incoming u3", "incoming a3", "incoming child", "incoming child message") },
	// S12 a local fork whose anchor lies beyond anything the backup has.
	S12: { local: extendThenFork("local u3", "local a3", "local child", "local child message"), incoming: null },
};

/** Options of a {@link buildCustomScenario} build — the archive producer's
 *  flags a BR-12a scenario needs beyond the matrix's defaults. */
export interface CustomScenarioOptions {
	/** Whether the archive claims to carry the trace family (the matrix's
	 *  own archives are made with false; a promotion case needs true). */
	readonly tracesIncluded?: boolean;
}

// ─── The fixture ─────────────────────────────────────────────────────────────

export interface MatrixFixture {
	readonly journal: RunningMigrationJournal;
	readonly ids: FixtureIds;
	buildScenario(id: ScenarioId): Promise<BuiltScenario>;
	/** A BR-12a unit scenario: the named side changes on fresh copies of the
	 *  base, archived like every matrix scenario (the trace flag via the
	 *  options; the matrix's own default is false). */
	buildCustomScenario(local: SideChange, incoming: SideChange | null, options?: CustomScenarioOptions): Promise<BuiltScenario>;
	/** A FRESH copy of a side's data directory — the only thing an apply may
	 *  run on (the live merge writes the working database). */
	prepareCell(side: SidePaths, label: string): Promise<SidePaths>;
	analyse(side: SidePaths, archivePath: string): Promise<MergeAnalysis>;
	applyCell(cell: SidePaths, archivePath: string, policy: MergePolicy): Promise<CellApply>;
}

const FIX_NOW = "2026-12-24T12:00:00.000Z";
const DB_FILE = "vibe-tavern.db";

const readJournal = (db: Database): RunningMigrationJournal => {
	const row = db.query<{ lastCreatedAt: number | null; appliedMigrationCount: number }, []>(
		"SELECT MAX(created_at) AS lastCreatedAt, COUNT(*) AS appliedMigrationCount FROM __drizzle_migrations",
	).get();
	return { lastCreatedAt: row?.lastCreatedAt ?? null, appliedMigrationCount: row?.appliedMigrationCount ?? 0 };
};

/** Close a container so its file is settled and self-contained: the cached
 *  statements cleared, the journal mode off WAL, then the close — the
 *  harness's own copy discipline (a deferred close would leave the WAL
 *  unpersisted for the copy). */
const closeSettled = (stores: StoreContainer): void => {
	const db = stores.db.$client;
	db.clearQueryCache();
	db.close();
	Bun.gc(true);
};

async function copyTree(from: string, to: string): Promise<void> {
	await mkdir(to, { recursive: true });
	for (const entry of await readdir(from, { withFileTypes: true })) {
		const source = join(from, entry.name);
		const target = join(to, entry.name);
		if (entry.isDirectory()) await copyTree(source, target);
		else if (entry.isFile()) await copyFile(source, target);
	}
}

export async function createMatrixFixture(): Promise<MatrixFixture> {
	const root = await mkdtemp(join(tmpdir(), "vt-br-matrix-"));

	// The base install: one character, one chat on its root branch, four
	// messages u1/a1/u2/a2 — no media, no summaries, default settings.
	const baseDir = join(root, "base");
	await mkdir(baseDir);
	const baseDbPath = join(baseDir, DB_FILE);
	const base = await createStoreContainer(baseDbPath, baseDir);
	const baseClient = base.db.$client;
	baseClient.exec("PRAGMA journal_mode = DELETE");
	const character = await base.characters.create({ name: "Matrix character" });
	const chat = await base.chats.createChat({ characterId: character.id, title: "Matrix chat", promptPresetId: null });
	const rootBranchId = chat.activeBranchId;
	const u1 = await addMessage(base, chat.id, rootBranchId, "user", "user", "u1");
	const a1 = await addMessage(base, chat.id, rootBranchId, "assistant", "character", "a1");
	const u2 = await addMessage(base, chat.id, rootBranchId, "user", "user", "u2");
	const a2 = await addMessage(base, chat.id, rootBranchId, "assistant", "character", "a2");
	const ids: FixtureIds = { characterId: character.id, chatId: chat.id, rootBranchId, u1, a1, u2, a2 };
	const journal = readJournal(baseClient);
	closeSettled(base);

	const openSide = async (dir: string, change: SideChange | null): Promise<SidePaths> => {
		if (change === null) return { dir, dbPath: join(dir, DB_FILE) };
		const stores = await createStoreContainer(join(dir, DB_FILE), dir);
		stores.db.$client.exec("PRAGMA journal_mode = DELETE");
		await change(stores, ids);
		closeSettled(stores);
		return { dir, dbPath: join(dir, DB_FILE) };
	};

	// The archive is made from a THROWAWAY copy of the incoming side so the
	// producer's temp snapshot in its own backups/ never lands in a cell.
	let archiveAttempts = 0;
	const makeArchive = async (side: SidePaths, tracesIncluded: boolean): Promise<string> => {
		const source = join(root, `archive-src-${archiveAttempts++}`);
		await copyTree(side.dir, source);
		const archivePath = join(root, `archive-${archiveAttempts}.vtbackup`);
		const created = await createVtBackup({
			dataDir: source,
			dbPath: join(source, DB_FILE),
			vtVersion: "test",
			secretsIncluded: true,
			tracesIncluded,
		});
		await writeArchiveToFile(created.archive, archivePath);
		await rm(source, { recursive: true, force: true });
		return archivePath;
	};

	let applyAttempts = 0;
	let customAttempts = 0;
	/** The one scenario builder under both entries: named sides, an archive
	 *  from the incoming side (the trace flag per the matrix's default or the
	 *  custom options), the running journal. */
	const buildFromChanges = async (name: string, changes: { readonly local: SideChange | null; readonly incoming: SideChange | null }, tracesIncluded: boolean): Promise<BuiltScenario> => {
		const localDir = join(root, `${name}-local`);
		await copyTree(baseDir, localDir);
		const local = await openSide(localDir, changes.local);
		const incomingDir = join(root, `${name}-incoming`);
		await copyTree(baseDir, incomingDir);
		await openSide(incomingDir, changes.incoming);
		const archivePath = await makeArchive({ dir: incomingDir, dbPath: join(incomingDir, DB_FILE) }, tracesIncluded);
		return { id: name, local, archivePath, journal };
	};
	const fixture: MatrixFixture = {
		journal,
		ids,
		buildScenario: async (id: ScenarioId): Promise<BuiltScenario> => buildFromChanges(id, SCENARIO_CHANGES[id], false),
		buildCustomScenario: async (local: SideChange, incoming: SideChange | null, options?: CustomScenarioOptions): Promise<BuiltScenario> =>
			buildFromChanges(`custom-${++customAttempts}`, { local, incoming }, options?.tracesIncluded ?? false),
		prepareCell: async (side: SidePaths, label: string): Promise<SidePaths> => {
			const dir = join(root, label);
			await copyTree(side.dir, dir);
			return { dir, dbPath: join(dir, DB_FILE) };
		},
		analyse: async (side: SidePaths, archivePath: string): Promise<MergeAnalysis> => {
			// The preview's path: stage, validate, analyse — mirroring the
			// `analyseArchive` helper of backup-merge-analysis.test.ts.
			const stagingRoot = backupStagingRoot(side.dir);
			const uploadDir = join(stagingRoot, randomUUID());
			await mkdir(uploadDir, { recursive: true });
			const stagedArchive = join(uploadDir, STAGED_ARCHIVE_NAME);
			await Bun.write(stagedArchive, Bun.file(archivePath));
			const validated = await validateStagedBackup({
				archivePath: stagedArchive,
				stagingRoot,
				dataDir: side.dir,
				readRunningMigrationJournal: async () => journal,
			});
			const { analysis } = await analyseStagedBackupForMerge({
				extractionDir: validated.extractionDir,
				dbFile: validated.dbFile,
				rootPrefix: validated.rootPrefix,
				currentDbPath: side.dbPath,
				currentDataDir: side.dir,
				secretsIncluded: validated.preview.secretsIncluded,
				// The analysis cases' removal seams (forced GC + capped delay):
				// bun:sqlite releases a closed file at GC time, never at close.
				rm: async (path) => {
					Bun.gc(true);
					await rm(path, { force: true });
				},
				delay: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 250))),
			});
			Bun.gc(true);
			return analysis;
		},
		applyCell: async (cell: SidePaths, archivePath: string, policy: MergePolicy): Promise<CellApply> => {
			const uploadId = randomUUID();
			const incoming = stagedUploadArchivePath(cell.dir, uploadId);
			await mkdir(dirname(incoming), { recursive: true });
			await Bun.write(incoming, Bun.file(archivePath));
			const clock = (() => {
				let attempt = applyAttempts;
				return () => new Date(Date.parse(FIX_NOW) + 1000 * attempt++);
			})();
			applyAttempts += 1000;
			try {
				const result = await applyLiveMergeRestore({
					uploadId,
					dataDir: cell.dir,
					dbPath: cell.dbPath,
					vtVersion: "test",
					conflictPolicy: policy,
					log: () => {},
					now: clock,
					readRunningMigrationJournal: async () => journal,
					resolveCharacterDirectory: async () => null,
					listCharacterDirectories: async () => [],
				});
				return {
					status: "applied",
					answer: {
						restartRequired: result.restartRequired,
						mode: result.mode,
						conflictPolicy: result.conflictPolicy,
						mediaOpCount: result.mediaOpCount,
						fileOpCount: result.fileOpCount,
						mergeAccounting: result.mergeAccounting,
					},
				};
			} catch (error) {
				if (!isDomainError(error)) throw error;
				return { status: "refused", kind: error.kind, message: error.message, details: error.details ?? {} };
			} finally {
				__resetRestoreHoldForTests();
				Bun.gc(true);
			}
		},
	};
	return fixture;
}

// ─── The analysis summary ────────────────────────────────────────────────────

/** The cell's analysis view: the chats counts, every other root that is not
 *  all-zero / identical-only, and whether the preview would ask for a policy
 *  at all (any conflict anywhere — database roots and file roots). */
export function summarizeAnalysis(analysis: MergeAnalysis): CellAnalysis {
	const chats = analysis["chats"] ?? { new: 0, identical: 0, conflict: 0 };
	const notableRoots: Record<string, MergeEntityCounts> = {};
	let asksPolicy = chats.conflict > 0;
	for (const root of [...ROOT_ENTITIES.map((rule) => rule.root), ...MERGE_FILE_ROOTS.map((fileRoot) => fileRoot.path)]) {
		if (root === "chats") continue;
		const counts = analysis[root];
		if (counts === undefined) continue;
		if (counts.new > 0 || counts.conflict > 0) notableRoots[root] = { ...counts };
		if (counts.conflict > 0) asksPolicy = true;
	}
	return { chats, notableRoots, asksPolicy };
}

// ─── The merged-state reader ─────────────────────────────────────────────────

const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const branchIdKind = (id: string): CellBranchShape["idKind"] => {
	if (id.startsWith("brnch-merge")) return "merge-copy";
	if (id.includes("_")) return "store"; // IncrementingStoreIdGenerator: brnch_<seed>_<counter>
	if (UUID_ID.test(id)) return "uuid";
	return "store";
};

const chatIdKind = (id: string): CellChatShape["idKind"] => (id.includes("_") ? "store" : "uuid");

/** Run one matrix cell: the analysis (the preview's view of the untouched
 *  current side), the apply on a FRESH copy, and the merged state read back. */
export async function runCell(fixture: MatrixFixture, scenario: BuiltScenario, policy: MergePolicy, label: string): Promise<MatrixCell> {
	const cell = await fixture.prepareCell(scenario.local, label);
	const analysis = summarizeAnalysis(await fixture.analyse(scenario.local, scenario.archivePath));
	const apply = await fixture.applyCell(cell, scenario.archivePath, policy);
	const state = readCell(cell.dbPath);
	return { analysis, apply, state };
}

/** The repeat-import cell: ONE fresh copy, the same archive applied twice in
 *  a row, each apply recorded with its own preceding analysis and state. */
export async function runRepeatCell(
	fixture: MatrixFixture,
	scenario: BuiltScenario,
	policy: MergePolicy,
	label: string,
): Promise<RepeatMatrixCell> {
	const cell = await fixture.prepareCell(scenario.local, label);
	const firstAnalysis = summarizeAnalysis(await fixture.analyse(scenario.local, scenario.archivePath));
	const firstApply = await fixture.applyCell(cell, scenario.archivePath, policy);
	const firstState = readCell(cell.dbPath);
	const secondAnalysis = summarizeAnalysis(await fixture.analyse(cell, scenario.archivePath));
	const secondApply = await fixture.applyCell(cell, scenario.archivePath, policy);
	const secondState = readCell(cell.dbPath);
	const toCell = (analysis: CellAnalysis, apply: CellApply, state: CellState): MatrixCell => ({ analysis, apply, state });
	return {
		first: toCell(firstAnalysis, firstApply, firstState),
		second: toCell(secondAnalysis, secondApply, secondState),
	};
}

/**
 * Read the merged database and produce the cell's pinned shape. Every row id
 * a run generates is unstable (see the module header), so branches appear
 * under stable keys and ids only as kinds:
 * - the parentless branch of a chat is "root";
 * - a store-generated fork keeps its label;
 * - a merge-created copy (id `brnch-merge-*`) is `<label> (imported)`;
 * - a label collision (never in this matrix) dedupes as `<label> #N` in id
 *   order.
 */
export function readCell(dbPath: string): CellState {
	const db = new Database(dbPath, { readonly: true });
	try {
		// Built mutable, returned as the shape's readonly integrity record.
		const integrity = {
			foreignKeyViolations: [] as Record<string, unknown>[],
			missingParents: [] as string[],
			danglingAnchors: [] as string[],
			missingActiveBranches: [] as string[],
		};
		integrity.foreignKeyViolations = db.query<Record<string, unknown>, []>("PRAGMA foreign_key_check").all();
		const chatRows = db
			.query<{ id: string; title: string; active_branch_id: string }, []>("SELECT id, title, active_branch_id FROM chats ORDER BY id")
			.all();
		const branchRows = db
			.query<{ id: string; chat_id: string; parent_branch_id: string | null; forked_from_message_id: string | null; label: string }, []>(
				"SELECT id, chat_id, parent_branch_id, forked_from_message_id, label FROM chat_branches ORDER BY id",
			)
			.all();
		const messageRows = db
			.query<{ id: string; branch_id: string; position: number; content: string }, []>(
				"SELECT id, branch_id, position, content FROM messages ORDER BY branch_id, position, id",
			)
			.all();
		const variantRows = db
			.query<{ message_id: string; variant_index: number; content: string; is_selected: number }, []>(
				"SELECT message_id, variant_index, content, is_selected FROM message_variants ORDER BY message_id, variant_index",
			)
			.all();
		const summaryRows = db
			.query<{ id: string; chat_id: string; branch_id: string; content: string }, []>(
				"SELECT id, chat_id, branch_id, content FROM chat_summaries ORDER BY id",
			)
			.all();

		const messageById = new Map(messageRows.map((message) => [message.id, message]));
		const branchesByChat = Map.groupBy(branchRows, (branch) => branch.chat_id);
		const messagesByBranch = Map.groupBy(messageRows, (message) => message.branch_id);
		const variantsByMessage = Map.groupBy(variantRows, (variant) => variant.message_id);
		const summariesByChat = Map.groupBy(summaryRows, (summary) => summary.chat_id);

		// The original install's chats carry store ids ("chat_…"); a whole-chat
		// import under «keep both» re-ids the root to a bare UUID — original
		// first, imported last, then by title, then by id.
		const chats = chatRows
			.slice()
			.sort((left, right) =>
				(chatIdKind(left.id) === "store" ? 0 : 1) - (chatIdKind(right.id) === "store" ? 0 : 1) ||
				left.title.localeCompare(right.title) ||
				left.id.localeCompare(right.id),
			)
			.map((chatRow): CellChatShape => {
				const importedChat = chatIdKind(chatRow.id) !== "store";
				const branchRowsOfChat = branchesByChat.get(chatRow.id) ?? [];
				const branchById = new Map(branchRowsOfChat.map((branch) => [branch.id, branch]));
				const takenKeys = new Map<string, number>();
				const branches = branchRowsOfChat
					.map((branch): CellBranchShape => {
					// The integrity facts, gathered while the shape is built.
					const chatTag = `${importedChat ? `${chatRow.title} (imported)` : chatRow.title}/${branch.label}`;
					if (branch.parent_branch_id !== null && !branchById.has(branch.parent_branch_id)) integrity.missingParents.push(chatTag);
					if (branch.forked_from_message_id !== null) {
						const anchor = messageById.get(branch.forked_from_message_id);
						if (anchor === undefined || anchor.branch_id !== branch.parent_branch_id) integrity.danglingAnchors.push(chatTag);
					}
					let key: string;
					if (branch.parent_branch_id === null) key = "root";
					else if (branchIdKind(branch.id) === "merge-copy") key = `${branch.label} (imported)`;
					else {
						const taken = takenKeys.get(branch.label) ?? 0;
						takenKeys.set(branch.label, taken + 1);
						key = taken === 0 ? branch.label : `${branch.label} #${taken + 1}`;
					}
					const parentKey = branch.parent_branch_id === null
						? null
						: branchKeyOf(branchById.get(branch.parent_branch_id));
					const anchorRow = branch.forked_from_message_id === null ? undefined : messageById.get(branch.forked_from_message_id);
					const messages = (messagesByBranch.get(branch.id) ?? []).map((message): CellMessageShape => ({
						content: message.content,
						variants: (variantsByMessage.get(message.id) ?? []).map((variant): CellVariantShape => ({
							content: variant.content,
							selected: variant.is_selected === 1,
						})),
					}));
					return {
						key,
						idKind: branchIdKind(branch.id),
						label: branch.label,
						parent: parentKey,
						forkAnchor: branch.forked_from_message_id === null ? null : (anchorRow?.content ?? "<missing>"),
						messages,
					};
					})
					// Sorted by the STABLE key, never by the raw id: ids a store
					// session generates carry a random per-session seed, so two
					// store-generated branches would order differently on every run.
					.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
				if (!branchRowsOfChat.some((branch) => branch.id === chatRow.active_branch_id)) {
					integrity.missingActiveBranches.push(importedChat ? `${chatRow.title} (imported)` : chatRow.title);
				}
				const summaries = (summariesByChat.get(chatRow.id) ?? [])
					.map((summary) => ({
						branch: branchKeyOf(branchById.get(summary.branch_id)),
						content: summary.content,
					}))
					.sort((left, right) => left.branch.localeCompare(right.branch) || left.content.localeCompare(right.content));
				return {
					key: importedChat ? `${chatRow.title} (imported)` : chatRow.title,
					idKind: chatIdKind(chatRow.id),
					title: chatRow.title,
					activeBranch: branchKeyOf(branchById.get(chatRow.active_branch_id)),
					branches,
					summaries,
				};
			});
		return { chats, integrity };

		/** The stable key of a branch row (or "<missing>" when the row is gone). */
		function branchKeyOf(branch: { id: string; parent_branch_id: string | null; label: string } | undefined): string {
			if (branch === undefined) return "<missing>";
			if (branch.parent_branch_id === null) return "root";
			if (branchIdKind(branch.id) === "merge-copy") return `${branch.label} (imported)`;
			return branch.label;
		}
	} finally {
		db.close();
	}
}

// ─── The pin's shape builders ────────────────────────────────────────────────
// The shared vocabulary of the cell literals: every cell test pins ONE
// toEqual over these shapes. The BASE four-message history is genuinely
// common to every scenario (it is the fixture's snapshot), so it is derived
// here — once; a cell's own divergence is always inline in the cell's literal.

/** A message with the default single selected variant `addMessage` creates. */
export const msg = (content: string): CellMessageShape => ({ content, variants: [{ content, selected: true }] });

/** A message with explicit variants (the swipe scenarios). */
export const msgv = (content: string, variants: readonly CellVariantShape[]): CellMessageShape => ({ content, variants });

export const sel = (content: string): CellVariantShape => ({ content, selected: true });

export const unsel = (content: string): CellVariantShape => ({ content, selected: false });

/** The snapshot's four base messages u1/a1/u2/a2, as every pristine side carries them. */
export const baseMessages = (): CellMessageShape[] => [msg("u1"), msg("a1"), msg("u2"), msg("a2")];

export const branch = (
	key: string,
	idKind: CellBranchShape["idKind"],
	label: string,
	parent: string | null,
	forkAnchor: string | null,
	messages: readonly CellMessageShape[],
): CellBranchShape => ({ key, idKind, label, parent, forkAnchor, messages });

export const chatOf = (
	key: string,
	idKind: CellChatShape["idKind"],
	title: string,
	activeBranch: string,
	branches: readonly CellBranchShape[],
): CellChatShape => ({ key, idKind: idKind, title, activeBranch, branches, summaries: [] });

export const cleanIntegrity = (): CellIntegrity => ({
	foreignKeyViolations: [],
	missingParents: [],
	danglingAnchors: [],
	missingActiveBranches: [],
});

/** The analysis cell's chats literal: the chats counts as the analysis
 *  answers them — the three buckets plus, always, the BR-12c fields (the
 *  chats entry carries `added`/`branchConflicts`/`chatWideConflicts` even at
 *  zero; every other root keeps the three buckets only). A cell with
 *  something to say passes the extras; the zeros are derived here. */
export const analysisOf = (chats: MergeEntityCounts, asksPolicy: boolean): CellAnalysis => ({
	chats: {
		...chats,
		added: chats.added ?? 0,
		branchConflicts: chats.branchConflicts ?? 0,
		chatWideConflicts: chats.chatWideConflicts ?? 0,
	},
	notableRoots: {},
	asksPolicy,
});

/** The applied answer every cell carries: the live apply's counters with the
 *  empty skip records the matrix's fixtures produce. */
export const applied = (policy: MergePolicy, counts: { readonly inserted: number; readonly overwritten: number; readonly keptBoth: number }): CellApply => ({
	status: "applied",
	answer: {
		restartRequired: false,
		mode: "merge",
		conflictPolicy: policy,
		mediaOpCount: 0,
		fileOpCount: 0,
		mergeAccounting: {
			conflictPolicy: policy,
			applied: { inserted: counts.inserted, overwritten: counts.overwritten, keptBoth: counts.keptBoth },
			skippedEntities: {},
			skippedRows: {},
			skippedJsonDocuments: {},
			promotedDependents: {},
			restoredTraceRows: {},
			lostDependentRows: {},
			missingFileItems: [],
			fileItems: { inserted: 0, overwritten: 0, keptBoth: 0, total: 0 },
		},
	},
});
