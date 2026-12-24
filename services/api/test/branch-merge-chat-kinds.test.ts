/**
 * BR-12c's own pins — the ONE per-chat answer the branch planner's own
 * comparison produces (its kind: identical / no-op / addition / conflict with
 * a branch and a chat-wide scope), read from the analysis AND from the engine
 * (the same planner call under the run's policy), and the engine's agreement
 * with it. The case the unit exists for: a chat the preview does not flag is
 * never replaced under "take from backup" when another conflict in the same
 * archive made the user choose that policy — the S5-plus-character cell is
 * the proof (the character is replaced, the chat's longer local tail stays).
 * The repeats pin that a second merge asks for nothing and writes nothing
 * for what the first already brought, under every policy. The rework pins:
 * the kind is the comparison's answer under EVERY policy (the engine's
 * keep-current reading equals the analysis's — the copy's deterministic
 * target decides, never the walk), and a chat-wide conflict still receives
 * what the backup adds under "keep current" (the title stays, the branch's
 * rows arrive).
 *
 * Fixture and shape vocabulary: ./fixtures/branch-merge-matrix-fixture.ts.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
	applied,
	baseMessages,
	branch,
	chatOf,
	cleanIntegrity,
	createMatrixFixture,
	msgv,
	readCell,
	sel,
	summarizeAnalysis,
	unsel,
	type BuiltScenario,
	type CellAnalysis,
	type MatrixFixture,
	type MergePolicy,
	type ScenarioId,
	type SidePaths,
} from "./fixtures/branch-merge-matrix-fixture.js";
import { backupStagingRoot, STAGED_ARCHIVE_NAME } from "../src/domain/backup/upload-staging.js";
import { validateStagedBackup } from "../src/domain/backup/backup-validator.js";
import {
	analyseStagedBackupForMerge,
	collectClassifiedRoots,
	readSchemaFacts,
	removeTempCopyPaths,
} from "../src/domain/backup/backup-merge-analysis.js";
import { planChatBranchImports } from "../src/domain/backup/merge-chat-branches.js";
import type { StoreContainer } from "@vibe-tavern/db";

/**
 * The full live pipeline per cell (validation with its analysis, the restore
 * point, the merge, the media ops) costs well past bun's 5s default while the
 * suite runs beside it — the matrix files' SU-12/A2 discipline: explicit
 * headroom, no assertion changes.
 */
const CELL_TIMEOUT_MS = 60_000;
const SETUP_TIMEOUT_MS = 120_000;

type ChatsCounts = CellAnalysis["chats"];

/** The chats counts the kinds produce, as the analysis answers them. */
const IDENTICAL: ChatsCounts = { new: 0, identical: 1, conflict: 0, added: 0, branchConflicts: 0, chatWideConflicts: 0 };
const ADDED_ONE: ChatsCounts = { new: 0, identical: 0, conflict: 0, added: 1, branchConflicts: 0, chatWideConflicts: 0 };
const BRANCH_CONFLICT: ChatsCounts = { new: 0, identical: 0, conflict: 1, added: 0, branchConflicts: 1, chatWideConflicts: 0 };
const CHAT_WIDE_CONFLICT: ChatsCounts = { new: 0, identical: 0, conflict: 1, added: 0, branchConflicts: 0, chatWideConflicts: 1 };

const addMessage = async (
	stores: StoreContainer,
	chatId: string,
	branchId: string,
	role: "user" | "assistant",
	authorType: "user" | "character",
	content: string,
): Promise<void> => {
	await stores.messages.addMessage({ chatId, branchId, role, authorType, content });
};

/** The S5 shape's local change: the local root grows a tail the backup lacks. */
const localTail = async (stores: StoreContainer, ids: { readonly chatId: string; readonly rootBranchId: string }): Promise<void> => {
	await addMessage(stores, ids.chatId, ids.rootBranchId, "user", "user", "local u3");
	await addMessage(stores, ids.chatId, ids.rootBranchId, "assistant", "character", "local a3");
};

/** The S12 shape's local change: a local tail plus a fork anchored beyond
 *  anything the backup has (the fixture's own extendThenFork shape). */
const localForkBeyondBackup = async (stores: StoreContainer, ids: { readonly chatId: string; readonly rootBranchId: string }): Promise<void> => {
	await addMessage(stores, ids.chatId, ids.rootBranchId, "user", "user", "local u3");
	const anchor = await stores.messages.addMessage({ chatId: ids.chatId, branchId: ids.rootBranchId, role: "assistant", authorType: "character", content: "local a3" });
	const branch = await stores.chats.forkBranch(ids.chatId, anchor.id, "local child");
	await addMessage(stores, ids.chatId, branch.id, "user", "user", "local child message");
};

/** The one change on the incoming side every agreement cell shares: the
 *  backup changed the character — the OTHER conflict that makes the user
 *  choose "take from backup" in the first place. */
const incomingCharacterEdit = async (stores: StoreContainer, ids: { readonly characterId: string }): Promise<void> => {
	await stores.characters.update(ids.characterId, { description: "backup card" });
};

/** The unchanged local side — the incoming-only scenarios' local change. */
const unchangedLocal: Parameters<MatrixFixture["buildCustomScenario"]>[0] = async () => {};

/** The replaced character's description, read raw off a settled side. */
const characterDescription = (dbPath: string): string => {
	const db = new Database(dbPath, { readonly: true });
	try {
		const row = db.query<{ description: string }, []>("SELECT description FROM characters").get();
		return row?.description ?? "";
	} finally {
		db.close();
	}
};

describe("BR-12c — the chat kind of every matrix scenario, read from the analysis", () => {
	let fixture: MatrixFixture;

	beforeAll(async () => {
		fixture = await createMatrixFixture();
	}, SETUP_TIMEOUT_MS);

	const expectKind = async (id: ScenarioId, expected: ChatsCounts, asksPolicy: boolean): Promise<void> => {
		const scenario: BuiltScenario = await fixture.buildScenario(id);
		const analysis: CellAnalysis = summarizeAnalysis(await fixture.analyse(scenario.local, scenario.archivePath));
		expect(analysis.chats).toEqual(expected);
		expect(analysis.asksPolicy).toBe(asksPolicy);
	};

	it("S1 is identical and asks for nothing", async () => {
		await expectKind("S1", IDENTICAL, false);
	}, CELL_TIMEOUT_MS);

	it("S2 (a branch only the backup has) is an addition, not a conflict", async () => {
		await expectKind("S2", ADDED_ONE, false);
	}, CELL_TIMEOUT_MS);

	it("S3 (a branch only the current side has) is a no-op — identical, no policy asked", async () => {
		await expectKind("S3", IDENTICAL, false);
	}, CELL_TIMEOUT_MS);

	it("S4 (the backup longer) is a branch conflict", async () => {
		await expectKind("S4", BRANCH_CONFLICT, true);
	}, CELL_TIMEOUT_MS);

	it("S5 (the local root longer) is a no-op — identical, no policy asked", async () => {
		await expectKind("S5", IDENTICAL, false);
	}, CELL_TIMEOUT_MS);

	it("S6 (two continuations) is a branch conflict", async () => {
		await expectKind("S6", BRANCH_CONFLICT, true);
	}, CELL_TIMEOUT_MS);

	it("S7 (unused rerolls only) is an addition, not a conflict", async () => {
		await expectKind("S7", ADDED_ONE, false);
	}, CELL_TIMEOUT_MS);

	it("S8 (another selected reply, then play) is a branch conflict", async () => {
		await expectKind("S8", BRANCH_CONFLICT, true);
	}, CELL_TIMEOUT_MS);

	it("S9 (an older message edited) is a branch conflict", async () => {
		await expectKind("S9", BRANCH_CONFLICT, true);
	}, CELL_TIMEOUT_MS);

	it("S10 (the chat renamed) is a chat-wide conflict", async () => {
		await expectKind("S10", CHAT_WIDE_CONFLICT, true);
	}, CELL_TIMEOUT_MS);

	it("S11 (an incoming tail with a nested fork) is a branch conflict", async () => {
		await expectKind("S11", BRANCH_CONFLICT, true);
	}, CELL_TIMEOUT_MS);

	it("S12 (a local fork beyond the backup) is a no-op — identical, no policy asked", async () => {
		await expectKind("S12", IDENTICAL, false);
	}, CELL_TIMEOUT_MS);

	it("a chat that is both — a longer tail in the backup AND a renamed chat — carries both scopes", async () => {
		const scenario = await fixture.buildCustomScenario(unchangedLocal, async (stores, ids) => {
			await stores.chats.updateTitle(ids.chatId, "Matrix chat renamed");
			await addMessage(stores, ids.chatId, ids.rootBranchId, "user", "user", "incoming u3");
			await addMessage(stores, ids.chatId, ids.rootBranchId, "assistant", "character", "incoming a3");
		});
		const analysis = summarizeAnalysis(await fixture.analyse(scenario.local, scenario.archivePath));
		expect(analysis.chats).toEqual({ new: 0, identical: 0, conflict: 1, added: 0, branchConflicts: 1, chatWideConflicts: 1 });
		expect(analysis.asksPolicy).toBe(true);
	}, CELL_TIMEOUT_MS);
});

describe("BR-12c — the engine agrees with the kind: take-from-backup never replaces what the preview does not flag", () => {
	let fixture: MatrixFixture;

	beforeAll(async () => {
		fixture = await createMatrixFixture();
	}, SETUP_TIMEOUT_MS);

	it("S5's chat beside a changed character: the character is replaced AND the chat keeps its local tail", async () => {
		const scenario = await fixture.buildCustomScenario(localTail, incomingCharacterEdit);
		const cell: SidePaths = await fixture.prepareCell(scenario.local, "s5-character-take-backup");
		const before = readCell(cell.dbPath);
		const apply = await fixture.applyCell(cell, scenario.archivePath, "take-backup");
		// The ONE replaced entity is the character (overwritten: 1); the chat —
		// a no-op — was never an arrival: the whole accounting stays empty
		// beside it (nothing skipped, nothing lost).
		expect(apply).toEqual(applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }));
		expect(readCell(cell.dbPath)).toEqual(before);
		expect(characterDescription(cell.dbPath)).toBe("backup card");
	}, CELL_TIMEOUT_MS);

	it("S2's chat beside a changed character: the fork arrives and nothing is replaced", async () => {
		const scenario = await fixture.buildCustomScenario(unchangedLocal, async (stores, ids) => {
			await incomingCharacterEdit(stores, ids);
			const branch = await stores.chats.forkBranch(ids.chatId, ids.u2, "incoming fork");
			await addMessage(stores, ids.chatId, branch.id, "user", "user", "incoming fork message");
		});
		const cell = await fixture.prepareCell(scenario.local, "s2-character-take-backup");
		const apply = await fixture.applyCell(cell, scenario.archivePath, "take-backup");
		// The chat arrives through its plan (added), the character through the
		// policy (overwritten) — and nothing of the current chat was deleted:
		// the root stands with its four messages, the fork beside them.
		expect(apply).toEqual(applied("take-backup", { inserted: 1, overwritten: 1, keptBoth: 0 }));
		const state = readCell(cell.dbPath);
		expect(state.chats).toHaveLength(1);
		expect(state.chats[0]?.branches.map((branch) => branch.label).sort()).toEqual(["Matrix chat", "incoming fork"]);
		expect(state.chats[0]?.branches.find((branch) => branch.label === "Matrix chat")?.messages.map((message) => message.content)).toEqual(["u1", "a1", "u2", "a2"]);
		expect(characterDescription(cell.dbPath)).toBe("backup card");
	}, CELL_TIMEOUT_MS);

	it("S12's chat beside a changed character: no refusal — the local fork stays", async () => {
		const scenario = await fixture.buildCustomScenario(localForkBeyondBackup, incomingCharacterEdit);
		const cell = await fixture.prepareCell(scenario.local, "s12-character-take-backup");
		const before = readCell(cell.dbPath);
		const apply = await fixture.applyCell(cell, scenario.archivePath, "take-backup");
		// The refusal of BR-12a was a replaced chat's refusal; this chat is a
		// no-op — never replaced — so the merge applies (the character) and the
		// fork whose anchor lies beyond the backup stands untouched.
		expect(apply).toEqual(applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }));
		expect(readCell(cell.dbPath)).toEqual(before);
		expect(characterDescription(cell.dbPath)).toBe("backup card");
	}, CELL_TIMEOUT_MS);
});

describe("BR-12c — the same archive a second time reads as nothing left to do", () => {
	let fixture: MatrixFixture;

	beforeAll(async () => {
		fixture = await createMatrixFixture();
	}, SETUP_TIMEOUT_MS);

	const repeat = async (id: "S2" | "S7", policy: MergePolicy, label: string) => {
		const scenario: BuiltScenario = await fixture.buildScenario(id);
		const cell: SidePaths = await fixture.prepareCell(scenario.local, label);
		const firstAnalysis = summarizeAnalysis(await fixture.analyse(scenario.local, scenario.archivePath));
		const firstApply = await fixture.applyCell(cell, scenario.archivePath, policy);
		const stateAfterFirst = readCell(cell.dbPath);
		const secondAnalysis = summarizeAnalysis(await fixture.analyse(cell, scenario.archivePath));
		const secondApply = await fixture.applyCell(cell, scenario.archivePath, policy);
		const stateAfterSecond = readCell(cell.dbPath);
		return { firstAnalysis, firstApply, stateAfterFirst, secondAnalysis, secondApply, stateAfterSecond };
	};

	for (const id of ["S2", "S7"] as const) {
		for (const policy of ["keep-current", "take-backup", "keep-both"] as const) {
			it(`${id} under ${policy}: the first apply brings the rows, the second analysis says identical and the second apply writes nothing`, async () => {
				const run = await repeat(id, policy, `kinds-repeat-${id.toLowerCase()}-${policy}`);
				// The first analysis: an addition — no policy asked.
				expect(run.firstAnalysis.chats).toEqual(ADDED_ONE);
				expect(run.firstAnalysis.asksPolicy).toBe(false);
				// The first apply: the rows arrive (added), nothing replaced,
				// nothing kept-both, nothing skipped.
				expect(run.firstApply).toEqual(applied(policy, { inserted: 1, overwritten: 0, keptBoth: 0 }));
				// The second analysis: what the first brought reads as identical —
				// no policy asked — and the second apply writes nothing, twice
				// over: the counters and the rows both.
				expect(run.secondAnalysis.chats).toEqual(IDENTICAL);
				expect(run.secondAnalysis.asksPolicy).toBe(false);
				expect(run.secondApply).toEqual(applied(policy, { inserted: 0, overwritten: 0, keptBoth: 0 }));
				expect(run.stateAfterSecond).toEqual(run.stateAfterFirst);
			}, CELL_TIMEOUT_MS);
		}
	}

	it("S4 under keep current twice: the second analysis still asks, the second apply writes nothing", async () => {
		const scenario: BuiltScenario = await fixture.buildScenario("S4");
		const cell = await fixture.prepareCell(scenario.local, "kinds-repeat-s4-keep-current");
		const firstAnalysis = summarizeAnalysis(await fixture.analyse(scenario.local, scenario.archivePath));
		const firstApply = await fixture.applyCell(cell, scenario.archivePath, "keep-current");
		const stateAfterFirst = readCell(cell.dbPath);
		const secondAnalysis = summarizeAnalysis(await fixture.analyse(cell, scenario.archivePath));
		const secondApply = await fixture.applyCell(cell, scenario.archivePath, "keep-current");
		// Keep current left the conflict unmerged, so the divergence — a branch
		// changed on both sides — still asks; and it still writes nothing.
		expect(firstAnalysis.chats).toEqual(BRANCH_CONFLICT);
		expect(firstAnalysis.asksPolicy).toBe(true);
		expect(firstApply).toEqual(applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }));
		expect(secondAnalysis.chats).toEqual(BRANCH_CONFLICT);
		expect(secondAnalysis.asksPolicy).toBe(true);
		expect(secondApply).toEqual(applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }));
		expect(readCell(cell.dbPath)).toEqual(stateAfterFirst);
	}, CELL_TIMEOUT_MS);

	it("the chats sums never lose a chat: S1 twice reads identical both times", async () => {
		// new + added + conflict + identical equals the chats on both sides,
		// in both readings — here 0 + 0 + 0 + 1 = 1, twice.
		const scenario: BuiltScenario = await fixture.buildScenario("S1");
		const first = summarizeAnalysis(await fixture.analyse(scenario.local, scenario.archivePath));
		const cell = await fixture.prepareCell(scenario.local, "kinds-empty-repeat");
		await fixture.applyCell(cell, scenario.archivePath, "keep-current");
		const second = summarizeAnalysis(await fixture.analyse(cell, scenario.archivePath));
		expect(first.chats).toEqual(IDENTICAL);
		expect(second.chats).toEqual(IDENTICAL);
	}, CELL_TIMEOUT_MS);
});

describe("BR-12c rework — the kind is the comparison's answer under every policy", () => {
	let fixture: MatrixFixture;

	beforeAll(async () => {
		fixture = await createMatrixFixture();
	}, SETUP_TIMEOUT_MS);

	it("S11 under keep current: the ENGINE's kind equals the analysis's — a branch conflict", async () => {
		const scenario: BuiltScenario = await fixture.buildScenario("S11");
		const cell: SidePaths = await fixture.prepareCell(scenario.local, "kinds-engine-s11-keep-current");
		// Stage, validate and analyse with the upgraded copy KEPT, so the
		// planner the ENGINE calls under the run's policy reads the same
		// attached shape the preview reads.
		const stagingRoot = backupStagingRoot(cell.dir);
		const uploadDir = join(stagingRoot, randomUUID());
		await mkdir(uploadDir, { recursive: true });
		const stagedArchive = join(uploadDir, STAGED_ARCHIVE_NAME);
		await Bun.write(stagedArchive, Bun.file(scenario.archivePath));
		const validated = await validateStagedBackup({
			archivePath: stagedArchive,
			stagingRoot,
			dataDir: cell.dir,
			readRunningMigrationJournal: async () => fixture.journal,
		});
		const gcRm = async (path: string): Promise<void> => {
			Bun.gc(true);
			await rm(path, { force: true });
		};
		const cappedDelay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 250)));
		const { analysis, copyPath } = await analyseStagedBackupForMerge({
			extractionDir: validated.extractionDir,
			dbFile: validated.dbFile,
			rootPrefix: validated.rootPrefix,
			currentDbPath: cell.dbPath,
			currentDataDir: cell.dir,
			secretsIncluded: validated.preview.secretsIncluded,
			keepCopy: true,
			rm: gcRm,
			delay: cappedDelay,
		});
		// The engine's own planner call, under the run's policy:
		const db = new Database(cell.dbPath, { readonly: true });
		let engineKind: unknown;
		try {
			db.exec(`ATTACH DATABASE '${copyPath!.replaceAll("'", "''")}' AS backup_side`);
			const byTable = new Map(readSchemaFacts(db).map((f) => [f.table, f]));
			const { classifiedRoots } = collectClassifiedRoots(db, byTable, validated.preview.secretsIncluded);
			const assessments = planChatBranchImports(db, byTable, classifiedRoots, {}, undefined, "keep-current");
			const chatsItem = classifiedRoots.find((work) => work.rule.root === "chats")?.classified.find((item) => item.classification !== "new");
			engineKind = chatsItem === undefined ? undefined : assessments.get(chatsItem.encodedKey)?.kind;
			db.exec("DETACH DATABASE backup_side");
		} finally {
			db.close();
			await removeTempCopyPaths([`${copyPath}-wal`, `${copyPath}-shm`, copyPath!], { rm: gcRm, delay: cappedDelay });
			Bun.gc(true);
		}
		// The divergence's copy is not in the current database — a branch
		// conflict, under EVERY policy, decided by the copy's own target.
		expect(engineKind).toEqual({ kind: "conflict", branchConflict: true, chatWideConflict: false });
		// The preview answers the same chat the same way.
		const summary = summarizeAnalysis(analysis);
		expect(summary.chats).toEqual(BRANCH_CONFLICT);
		expect(summary.asksPolicy).toBe(true);
	}, CELL_TIMEOUT_MS);
});

describe("BR-12c rework — a chat-wide conflict still receives what the backup adds under keep current", () => {
	let fixture: MatrixFixture;

	beforeAll(async () => {
		fixture = await createMatrixFixture();
	}, SETUP_TIMEOUT_MS);

	/** The S10 shape's incoming change plus a fork only the backup has. */
	const renamedWithFork = async (stores: StoreContainer, ids: { readonly chatId: string; readonly u2: string }): Promise<void> => {
		await stores.chats.updateTitle(ids.chatId, "Matrix chat renamed");
		const branch = await stores.chats.forkBranch(ids.chatId, ids.u2, "incoming fork");
		await addMessage(stores, ids.chatId, branch.id, "user", "user", "incoming fork message");
	};

	/** The S10 shape's incoming change plus two unused rerolls. */
	const renamedWithRerolls = async (stores: StoreContainer, ids: { readonly chatId: string; readonly a2: string }): Promise<void> => {
		await stores.chats.updateTitle(ids.chatId, "Matrix chat renamed");
		await stores.messages.addVariant(ids.a2, "reroll one");
		await stores.messages.addVariant(ids.a2, "reroll two");
		await stores.messages.selectVariant(ids.a2, 0);
	};

	it("renamed + fork under keep current: the title stays and the fork arrives (added)", async () => {
		const scenario = await fixture.buildCustomScenario(unchangedLocal, renamedWithFork);
		const cell = await fixture.prepareCell(scenario.local, "kinds-rename-fork-keep-current");
		const analysis = summarizeAnalysis(await fixture.analyse(scenario.local, scenario.archivePath));
		// The rename is a SEPARATE chat-level conflict; the fork is not
		// swallowed by it — the analysis says chat-wide, not added.
		expect(analysis.chats).toEqual({ new: 0, identical: 0, conflict: 1, added: 0, branchConflicts: 0, chatWideConflicts: 1 });
		expect(analysis.asksPolicy).toBe(true);
		const apply = await fixture.applyCell(cell, scenario.archivePath, "keep-current");
		expect(apply).toEqual(applied("keep-current", { inserted: 1, overwritten: 0, keptBoth: 0 }));
		const state = readCell(cell.dbPath);
		expect(state.chats).toHaveLength(1);
		// The user kept their title; the branch arrived beside the untouched
		// root, anchored at the shared u2 with its materialized prefix.
		expect(state.chats[0]?.title).toBe("Matrix chat");
		expect(state.chats[0]?.branches.map((branch) => branch.label).sort()).toEqual(["Matrix chat", "incoming fork"]);
		const fork = state.chats[0]?.branches.find((branch) => branch.label === "incoming fork");
		expect(fork?.idKind).toBe("merge-copy");
		expect(fork?.forkAnchor).toBe("u2");
		expect(fork?.messages.map((message) => message.content)).toEqual(["u1", "a1", "u2", "incoming fork message"]);
		expect(state.chats[0]?.branches.find((branch) => branch.label === "Matrix chat")?.messages.map((message) => message.content)).toEqual(["u1", "a1", "u2", "a2"]);
	}, CELL_TIMEOUT_MS);

	it("renamed + fork under keep both: the second chat carries the fork and the original does not", async () => {
		const scenario = await fixture.buildCustomScenario(unchangedLocal, renamedWithFork);
		const cell = await fixture.prepareCell(scenario.local, "kinds-rename-fork-keep-both");
		const apply = await fixture.applyCell(cell, scenario.archivePath, "keep-both");
		// No plan for a chat-wide conflict under this policy: the whole-chat
		// copy carries everything, exactly as today.
		expect(apply).toEqual(applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 1 }));
		expect(readCell(cell.dbPath)).toEqual({
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [branch("root", "store", "Matrix chat", null, null, baseMessages())]),
				chatOf("Matrix chat renamed (imported)", "uuid", "Matrix chat renamed", "root", [
					// The whole-chat copy re-ids the ROOT row (that is the
					// policy's point); a family row whose id collides with
					// nothing keeps the backup's own id.
					branch("incoming fork", "store", "incoming fork", "root", "u2", [
						...baseMessages().slice(0, 3),
						{ content: "incoming fork message", variants: [{ content: "incoming fork message", selected: true }] },
					]),
					branch("root", "uuid", "Matrix chat", null, null, baseMessages()),
				]),
			],
			integrity: cleanIntegrity(),
		});
	}, CELL_TIMEOUT_MS);

	it("renamed + fork under take-backup: the chat is replaced, as today", async () => {
		const scenario = await fixture.buildCustomScenario(unchangedLocal, renamedWithFork);
		const cell = await fixture.prepareCell(scenario.local, "kinds-rename-fork-take-backup");
		const apply = await fixture.applyCell(cell, scenario.archivePath, "take-backup");
		expect(apply).toEqual(applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }));
		expect(readCell(cell.dbPath)).toEqual({
			chats: [
				chatOf("Matrix chat renamed", "store", "Matrix chat renamed", "root", [
					branch("incoming fork", "store", "incoming fork", "root", "u2", [
						...baseMessages().slice(0, 3),
						{ content: "incoming fork message", variants: [{ content: "incoming fork message", selected: true }] },
					]),
					branch("root", "store", "Matrix chat", null, null, baseMessages()),
				]),
			],
			integrity: cleanIntegrity(),
		});
	}, CELL_TIMEOUT_MS);

	it("renamed + rerolls under keep current: the rerolls arrive on their message and the title stays", async () => {
		const scenario = await fixture.buildCustomScenario(unchangedLocal, renamedWithRerolls);
		const cell = await fixture.prepareCell(scenario.local, "kinds-rename-rerolls-keep-current");
		const analysis = summarizeAnalysis(await fixture.analyse(scenario.local, scenario.archivePath));
		expect(analysis.chats).toEqual({ new: 0, identical: 0, conflict: 1, added: 0, branchConflicts: 0, chatWideConflicts: 1 });
		const apply = await fixture.applyCell(cell, scenario.archivePath, "keep-current");
		expect(apply).toEqual(applied("keep-current", { inserted: 1, overwritten: 0, keptBoth: 0 }));
		const state = readCell(cell.dbPath);
		expect(state.chats).toHaveLength(1);
		expect(state.chats[0]?.title).toBe("Matrix chat");
		expect(state.chats[0]?.branches.map((branch) => branch.messages)).toEqual([
			[...baseMessages().slice(0, 3), msgv("a2", [sel("a2"), unsel("reroll one"), unsel("reroll two")])],
		]);
	}, CELL_TIMEOUT_MS);

	it("renamed + rerolls under keep both: the copy carries the rerolls and the original does not", async () => {
		const scenario = await fixture.buildCustomScenario(unchangedLocal, renamedWithRerolls);
		const cell = await fixture.prepareCell(scenario.local, "kinds-rename-rerolls-keep-both");
		const apply = await fixture.applyCell(cell, scenario.archivePath, "keep-both");
		expect(apply).toEqual(applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 1 }));
		expect(readCell(cell.dbPath)).toEqual({
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [branch("root", "store", "Matrix chat", null, null, baseMessages())]),
				chatOf("Matrix chat renamed (imported)", "uuid", "Matrix chat renamed", "root", [
					branch("root", "uuid", "Matrix chat", null, null, [
						...baseMessages().slice(0, 3),
						msgv("a2", [sel("a2"), unsel("reroll one"), unsel("reroll two")]),
					]),
				]),
			],
			integrity: cleanIntegrity(),
		});
	}, CELL_TIMEOUT_MS);

	it("renamed + rerolls under take-backup: the chat is replaced, as today", async () => {
		const scenario = await fixture.buildCustomScenario(unchangedLocal, renamedWithRerolls);
		const cell = await fixture.prepareCell(scenario.local, "kinds-rename-rerolls-take-backup");
		const apply = await fixture.applyCell(cell, scenario.archivePath, "take-backup");
		expect(apply).toEqual(applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }));
		expect(readCell(cell.dbPath)).toEqual({
			chats: [
				chatOf("Matrix chat renamed", "store", "Matrix chat renamed", "root", [
					branch("root", "store", "Matrix chat", null, null, [
						...baseMessages().slice(0, 3),
						msgv("a2", [sel("a2"), unsel("reroll one"), unsel("reroll two")]),
					]),
				]),
			],
			integrity: cleanIntegrity(),
		});
	}, CELL_TIMEOUT_MS);
});
