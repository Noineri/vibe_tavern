/**
 * BR-12b's own pins — the branches only the backup has, and new unused
 * rerolls, arrive under every policy. The matrix cells photograph the cells;
 * this file pins the unit's own contract beside them:
 * - under "keep current" an incoming-only fork arrives WITH its summary and,
 *   with traces included, its trace; a child of that fork follows its
 *   imported parent; a second apply of the same archive adds nothing;
 * - a fork anchored in the shared history still arrives when the backup's
 *   root runs a longer tail (the tail itself does not arrive on the root),
 *   and the nested fork anchored in that tail arrives re-anchored at the
 *   root's last common message — its history whole, its anchor resolving to
 *   a message of the root, and a child of it following the imported parent;
 * - the dependent plan under "keep current": the rows and the counters both
 *   — nothing doubled, nothing skipped;
 * - under "keep both" a backup branch that is merely older adds nothing
 *   (twice), while the same branch WITH a summary the current side lacks
 *   still arrives as a copy, as today.
 *
 * Fixture and shape vocabulary: ./fixtures/branch-merge-matrix-fixture.ts.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import {
	applied,
	baseMessages,
	branch,
	cleanIntegrity,
	chatOf,
	createMatrixFixture,
	msg,
	readCell,
	type MatrixFixture,
	type SidePaths,
} from "./fixtures/branch-merge-matrix-fixture.js";
import type { StoreContainer } from "@vibe-tavern/db";

/**
 * The full live pipeline per cell (validation with its analysis, the restore
 * point, the merge, the media ops) costs well past bun's 5s default while the
 * suite runs beside it — the matrix files' SU-12/A2 discipline: explicit
 * headroom, no assertion changes.
 */
const CELL_TIMEOUT_MS = 60_000;
const SETUP_TIMEOUT_MS = 120_000;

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

/** Read raw rows off a settled side's database (the fixture reader's own
 *  open-readonly-close discipline). */
const readRows = (dbPath: string, sql: string): Record<string, unknown>[] => {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db.query<Record<string, unknown>, []>(sql).all();
	} finally {
		db.close();
	}
};

/** The unchanged local side — these keep-current scenarios change only the
 *  incoming side. */
const unchangedLocal: Parameters<MatrixFixture["buildCustomScenario"]>[0] = async () => {};

/** The S11 tail shape, extended once more: the incoming root grows a tail,
 *  a fork anchored inside that tail, and a child of that fork — the deepest
 *  re-anchoring chain the unit imports. */
const tailWithNestedForks = async (stores: StoreContainer, ids: { readonly chatId: string; readonly rootBranchId: string }): Promise<void> => {
	await addMessage(stores, ids.chatId, ids.rootBranchId, "user", "user", "incoming u3");
	const a3 = await addMessage(stores, ids.chatId, ids.rootBranchId, "assistant", "character", "incoming a3");
	const child = await stores.chats.forkBranch(ids.chatId, a3, "incoming child");
	const childMessage = await addMessage(stores, ids.chatId, child.id, "user", "user", "incoming child message");
	const grand = await stores.chats.forkBranch(ids.chatId, childMessage, "grand child");
	await addMessage(stores, ids.chatId, grand.id, "user", "user", "grand child message");
};

/** An incoming-only fork from the shared history, carrying everything that
 *  hangs on a branch: a summary scoped to the fork, a trace on the fork's
 *  own message, and a child fork of its own. */
const forkWithHangers = async (stores: StoreContainer, ids: { readonly chatId: string; readonly u2: string }): Promise<void> => {
	const fork = await stores.chats.forkBranch(ids.chatId, ids.u2, "incoming fork");
	const forkMessage = await addMessage(stores, ids.chatId, fork.id, "user", "user", "incoming fork message");
	await stores.chatSummaries.create({ chatId: ids.chatId, branchId: fork.id, summarizedFrom: 0, summarizedTo: 2, content: "incoming fork summary" });
	await stores.traces.saveTrace({
		chatId: ids.chatId,
		branchId: fork.id,
		messageId: forkMessage,
		model: "test-model",
		presetName: "test",
		assembledLayers: [],
		tokenAccounting: { prompt: 1 },
		activatedLoreEntries: [],
		activatedLoreDetail: [],
		retrievedMemories: [],
		scriptInjections: [],
		latencyMs: 1,
	});
	const child = await stores.chats.forkBranch(ids.chatId, forkMessage, "fork child");
	await addMessage(stores, ids.chatId, child.id, "user", "user", "fork child message");
};

/** The S5 shape's incoming side plus a summary scoped to the BACKUP's root
 *  branch — data the current side lacks, so the older branch keeps today's
 *  copy. */
const olderRootWithSummary = async (stores: StoreContainer, ids: { readonly chatId: string; readonly rootBranchId: string }): Promise<void> => {
	await stores.chatSummaries.create({ chatId: ids.chatId, branchId: ids.rootBranchId, summarizedFrom: 0, summarizedTo: 2, content: "backup root summary" });
};

describe("branch merge — the branches only the backup has under every policy (BR-12b)", () => {
	let fixture: MatrixFixture;

	beforeAll(async () => {
		fixture = await createMatrixFixture();
	}, SETUP_TIMEOUT_MS);

	it("keep-current: the incoming fork arrives with its summary and its trace, its child after it; a second apply adds nothing", async () => {
		const scenario = await fixture.buildCustomScenario(unchangedLocal, forkWithHangers, { tracesIncluded: true });
		const repeatLabel = "incoming-fork-hangers-keep-current";
		const cell = await fixture.prepareCell(scenario.local, repeatLabel);
		const firstApply = await fixture.applyCell(cell, scenario.archivePath, "keep-current");
		const state = readCell(cell.dbPath);
		// ADDED = the chat (the branch import) + the TWO traces: the fork's own
		// trace and the copy forkBranch made onto the child's copied message —
		// each trace is a NEW entity (its own root) under keep-current.
		expect(firstApply).toEqual(applied("keep-current", { inserted: 3, overwritten: 0, keptBoth: 0 }));
		expect(state).toEqual({
			chats: [
				{
					...chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("fork child (imported)", "merge-copy", "fork child", "incoming fork (imported)", "incoming fork message", [
							...baseMessages().slice(0, 3),
							msg("incoming fork message"),
							msg("fork child message"),
						]),
						branch("incoming fork (imported)", "merge-copy", "incoming fork", "root", "u2", [
							...baseMessages().slice(0, 3),
							msg("incoming fork message"),
						]),
						branch("root", "store", "Matrix chat", null, null, baseMessages()),
					]),
					summaries: [{ branch: "incoming fork (imported)", content: "incoming fork summary\n" }],
				},
			],
			integrity: cleanIntegrity(),
		});
		// Both traces followed their branches: the fork's own trace sits on the
		// imported fork's copy of the fork message, the child's copied trace on
		// the imported child's copy of it.
		expect(readRows(cell.dbPath, "SELECT COUNT(*) AS n FROM prompt_traces")).toEqual([{ n: 2 }]);
		expect(readRows(cell.dbPath, "SELECT b.label AS label, COUNT(*) AS n FROM prompt_traces pt JOIN chat_branches b ON b.id = pt.branch_id GROUP BY b.label ORDER BY b.label")).toEqual([
			{ label: "fork child", n: 1 },
			{ label: "incoming fork", n: 1 },
		]);
		// The second apply of the SAME archive adds nothing: the state stands,
		// the counters are zero, nothing doubled.
		const secondApply = await fixture.applyCell(cell, scenario.archivePath, "keep-current");
		expect(secondApply).toEqual(applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }));
		expect(readCell(cell.dbPath)).toEqual(state);
	}, CELL_TIMEOUT_MS);

	it("keep-current: a fork anchored in the shared history arrives even when the backup's root runs a longer tail — and the nested fork of that tail arrives re-anchored at a2 (the S11 shape)", async () => {
		// The scenario is the matrix's S11; the probes here pin what the cell
		// shape cannot: the tail did NOT arrive on the root, the re-anchored
		// branch's anchor resolves to a message OF THE ROOT, and its imported
		// history is the backup's whole one, row for row.
		const scenario = await fixture.buildScenario("S11");
		const cell: SidePaths = await fixture.prepareCell(scenario.local, "incoming-tail-nested-keep-current");
		const apply = await fixture.applyCell(cell, scenario.archivePath, "keep-current");
		expect(apply).toEqual(applied("keep-current", { inserted: 1, overwritten: 0, keptBoth: 0 }));
		expect(readCell(cell.dbPath)).toEqual({
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("incoming child (imported)", "merge-copy", "incoming child", "root", "a2", [
						...baseMessages(),
						msg("incoming u3"),
						msg("incoming a3"),
						msg("incoming child message"),
					]),
					branch("root", "store", "Matrix chat", null, null, baseMessages()),
				]),
			],
			integrity: cleanIntegrity(),
		});
		// The tail itself does not arrive on the root: the root carries exactly
		// its own four messages.
		expect(readRows(cell.dbPath, "SELECT COUNT(*) AS n FROM messages m JOIN chat_branches b ON b.id = m.branch_id WHERE b.parent_branch_id IS NULL")).toEqual([{ n: 4 }]);
		// The re-anchored branch's anchor resolves to a message of its parent
		// (the root): the anchor content is "a2" and it stands on the root.
		expect(readRows(cell.dbPath, "SELECT m.content AS content, b.label AS branch FROM chat_branches c JOIN messages m ON m.id = c.forked_from_message_id JOIN chat_branches b ON b.id = m.branch_id WHERE c.label = 'incoming child' AND c.id LIKE 'brnch-merge-%'")).toEqual([{ content: "a2", branch: "Matrix chat" }]);
		// The imported history is the backup's whole one, row for row: seven
		// messages, the tail and the fork's own message inside it.
		expect(readRows(cell.dbPath, "SELECT COUNT(*) AS n FROM messages m JOIN chat_branches b ON b.id = m.branch_id WHERE b.label = 'incoming child'")).toEqual([{ n: 7 }]);
	}, CELL_TIMEOUT_MS);

	it("keep-current: a child of the re-anchored branch follows its imported parent", async () => {
		const scenario = await fixture.buildCustomScenario(unchangedLocal, tailWithNestedForks);
		const cell = await fixture.prepareCell(scenario.local, "incoming-grandchild-keep-current");
		const apply = await fixture.applyCell(cell, scenario.archivePath, "keep-current");
		expect(apply).toEqual(applied("keep-current", { inserted: 1, overwritten: 0, keptBoth: 0 }));
		// The grandchild's parent is the imported child, its anchor the child's
		// own imported message; the integrity probe (clean below) proves both
		// pointers resolve in the merged chat.
		expect(readCell(cell.dbPath)).toEqual({
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("grand child (imported)", "merge-copy", "grand child", "incoming child (imported)", "incoming child message", [
						...baseMessages(),
						msg("incoming u3"),
						msg("incoming a3"),
						msg("incoming child message"),
						msg("grand child message"),
					]),
					branch("incoming child (imported)", "merge-copy", "incoming child", "root", "a2", [
						...baseMessages(),
						msg("incoming u3"),
						msg("incoming a3"),
						msg("incoming child message"),
					]),
					branch("root", "store", "Matrix chat", null, null, baseMessages()),
				]),
			],
			integrity: cleanIntegrity(),
		});
	}, CELL_TIMEOUT_MS);

	it("keep-current: the dependent plan brings exactly the planned rows — nothing doubled, nothing skipped", async () => {
		// The hangers fixture IS the dependent-rows fixture: a summary hangs on
		// the imported branch, and traces hang on its messages — each trace is
		// a NEW entity (its own root) resolved through the skip pass once the
		// chat is in the list. The counters must tell exactly what arrived.
		const scenario = await fixture.buildCustomScenario(unchangedLocal, forkWithHangers, { tracesIncluded: true });
		const cell = await fixture.prepareCell(scenario.local, "incoming-fork-counters-keep-current");
		const apply = await fixture.applyCell(cell, scenario.archivePath, "keep-current");
		// ADDED = the chat (the branch import) + the two traces (the fork's own
		// and the child's copied one) — and not one counter more: the applied()
		// literal pins the whole accounting, so nothing skipped, nothing
		// promoted, nothing lost, nothing written back can hide beside it.
		expect(apply).toEqual(applied("keep-current", { inserted: 3, overwritten: 0, keptBoth: 0 }));
		const accounting = apply.status === "applied" ? apply.answer.mergeAccounting : undefined;
		expect(accounting?.applied).toEqual({ inserted: 3, overwritten: 0, keptBoth: 0 });
		expect(accounting?.skippedEntities).toEqual({});
		expect(accounting?.skippedRows).toEqual({});
		expect(accounting?.promotedDependents).toEqual({});
		expect(accounting?.lostDependentRows).toEqual({});
		expect(accounting?.restoredTraceRows).toEqual({});
		// The rows, counted: one chat (the import stayed in the SAME chat — no
		// whole-chat copy beside it), three branches, the fork's four and the
		// child's five messages with their variants, one summary, two traces.
		expect(readRows(cell.dbPath, "SELECT COUNT(*) AS n FROM chats")).toEqual([{ n: 1 }]);
		expect(readRows(cell.dbPath, "SELECT COUNT(*) AS n FROM chat_branches")).toEqual([{ n: 3 }]);
		expect(readRows(cell.dbPath, "SELECT COUNT(*) AS n FROM messages m JOIN chat_branches b ON b.id = m.branch_id WHERE b.label = 'incoming fork'")).toEqual([{ n: 4 }]);
		expect(readRows(cell.dbPath, "SELECT COUNT(*) AS n FROM messages m JOIN chat_branches b ON b.id = m.branch_id WHERE b.label = 'fork child'")).toEqual([{ n: 5 }]);
		expect(readRows(cell.dbPath, "SELECT COUNT(*) AS n FROM message_variants v JOIN messages m ON m.id = v.message_id JOIN chat_branches b ON b.id = m.branch_id WHERE b.label IN ('incoming fork', 'fork child')")).toEqual([{ n: 9 }]);
		expect(readRows(cell.dbPath, "SELECT COUNT(*) AS n FROM chat_summaries")).toEqual([{ n: 1 }]);
		expect(readRows(cell.dbPath, "SELECT COUNT(*) AS n FROM prompt_traces")).toEqual([{ n: 2 }]);
	}, CELL_TIMEOUT_MS);

	it("keep-both: a backup branch that is merely older adds nothing, twice", async () => {
		const scenario = await fixture.buildScenario("S5");
		const cell = await fixture.prepareCell(scenario.local, "older-root-keep-both");
		const firstApply = await fixture.applyCell(cell, scenario.archivePath, "keep-both");
		const state = readCell(cell.dbPath);
		expect(firstApply).toEqual(applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 0 }));
		expect(state).toEqual({
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("root", "store", "Matrix chat", null, null, [...baseMessages(), msg("local u3"), msg("local a3")]),
				]),
			],
			integrity: cleanIntegrity(),
		});
		const secondApply = await fixture.applyCell(cell, scenario.archivePath, "keep-both");
		expect(secondApply).toEqual(applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 0 }));
		expect(readCell(cell.dbPath)).toEqual(state);
	}, CELL_TIMEOUT_MS);

	it("keep-both: the same older branch WITH a summary the current side lacks still arrives as a copy, as today", async () => {
		const scenario = await fixture.buildCustomScenario(async (stores, ids) => {
			await addMessage(stores, ids.chatId, ids.rootBranchId, "user", "user", "local u3");
			await addMessage(stores, ids.chatId, ids.rootBranchId, "assistant", "character", "local a3");
		}, olderRootWithSummary);
		const cell = await fixture.prepareCell(scenario.local, "older-root-summary-keep-both");
		const apply = await fixture.applyCell(cell, scenario.archivePath, "keep-both");
		expect(apply).toEqual(applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 1 }));
		// The backup-only summary is data the current side lacks, so the older
		// branch keeps today's divergence copy — anchored at the last common
		// message, carrying the summary with it; the local tail stays.
		expect(readCell(cell.dbPath)).toEqual({
			chats: [
				{
					...chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("Matrix chat (imported)", "merge-copy", "Matrix chat", "root", "a2", baseMessages()),
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), msg("local u3"), msg("local a3")]),
					]),
					summaries: [{ branch: "Matrix chat (imported)", content: "backup root summary\n" }],
				},
			],
			integrity: cleanIntegrity(),
		});
	}, CELL_TIMEOUT_MS);
});
