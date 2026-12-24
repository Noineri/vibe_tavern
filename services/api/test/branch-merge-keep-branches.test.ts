/**
 * BR-12a's own pins — under "take from backup" a conflicting chat keeps
 * every branch that exists only on the current side (the plan's rule:
 * "A local-only branch stays; absence from an archive is not a deletion
 * request"), with everything the schema's cascade chains hang on it. The
 * one case a keep cannot survive — a kept branch whose fork anchor lies in
 * a parent the backup replaces, whose backup version does not carry the
 * anchor's message — refuses the merge BEFORE anything is written, naming
 * the branch (`merge_branch_anchor_lost`). The matrix cells S3/S12
 * photograph the same change at the whole-cell level; this file pins the
 * keep's contract itself: the hangers (summary, trace, attachment), the
 * subtree below a kept branch, and the refusal's untouched before-state.
 * Since BR-12c a chat the backup merely lacks rows from is a NO-OP — never
 * replaced — so every scenario here carries a real chat-wide conflict on
 * the local side (a renamed chat: the chats row itself differs) to keep the
 * replacement — and with it the keep's boundary — alive.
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
	type BuiltScenario,
	type MatrixFixture,
	type SidePaths,
} from "./fixtures/branch-merge-matrix-fixture.js";
import type { StoreContainer } from "@vibe-tavern/db";

/**
 * The full live pipeline per cell costs well past bun's 5s default while the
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
	attachmentsJson?: string,
): Promise<string> => {
	const message = await stores.messages.addMessage({ chatId, branchId, role, authorType, content, attachmentsJson });
	return message.id;
};

/** The chat-wide conflict every scenario here needs since BR-12c: the local
 *  side renamed the chat, so the chats row itself differs and the policy
 *  decides the chat whole. */
const renameChat = async (stores: StoreContainer, ids: { readonly chatId: string }): Promise<void> => {
	await stores.chats.updateTitle(ids.chatId, "Matrix chat renamed here");
};

/** The kept fork of the S3 shape, plus everything that hangs on it: a
 *  message carrying an attachment, a summary scoped to the fork, and a trace
 *  on the fork's own (current-only) message — beside the local rename that
 *  keeps the chat a conflict. */
const forkWithHangers = (attachmentJson: string): Parameters<MatrixFixture["buildCustomScenario"]>[0] =>
	async (stores, ids) => {
		await renameChat(stores, ids);
		const fork = await stores.chats.forkBranch(ids.chatId, ids.u2, "kept fork");
		const forkMessage = await addMessage(stores, ids.chatId, fork.id, "user", "user", "kept fork message", attachmentJson);
		await stores.chatSummaries.create({ chatId: ids.chatId, branchId: fork.id, summarizedFrom: 0, summarizedTo: 2, content: "kept fork summary" });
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
	};

/** A local-only branch with a child of its own: the child's parent is kept,
 *  so the whole subtree must survive untouched — beside the local rename
 *  that keeps the chat a conflict. */
const forkWithChild = async (stores: StoreContainer, ids: { readonly chatId: string; readonly u2: string }): Promise<void> => {
	await renameChat(stores, ids);
	const outer = await stores.chats.forkBranch(ids.chatId, ids.u2, "outer fork");
	const outerMessage = await addMessage(stores, ids.chatId, outer.id, "user", "user", "outer fork message");
	const inner = await stores.chats.forkBranch(ids.chatId, outerMessage, "inner fork");
	await addMessage(stores, ids.chatId, inner.id, "user", "user", "inner fork message");
};

/** The S12 shape's local change with the chat-wide conflict on top: the
 *  renamed chat grows a tail and a fork anchored in it — the fork's anchor
 *  lies beyond anything the backup has. */
const renamedForkBeyondBackup = async (stores: StoreContainer, ids: { readonly chatId: string; readonly rootBranchId: string }): Promise<void> => {
	await renameChat(stores, ids);
	await addMessage(stores, ids.chatId, ids.rootBranchId, "user", "user", "local u3");
	const anchor = await addMessage(stores, ids.chatId, ids.rootBranchId, "assistant", "character", "local a3");
	const child = await stores.chats.forkBranch(ids.chatId, anchor, "local child");
	await addMessage(stores, ids.chatId, child.id, "user", "user", "local child message");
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

describe("branch merge — take-backup keeps the branches only the current side has (BR-12a)", () => {
	let fixture: MatrixFixture;

	beforeAll(async () => {
		fixture = await createMatrixFixture();
	}, SETUP_TIMEOUT_MS);

	it("S3's fork keeps its message, its summary, its trace and its attachment; nothing is skipped or doubled", async () => {
		const attachmentJson = JSON.stringify([{ id: "att-1", name: "pic.png", type: "image", assetId: "018d5a2e-9c1b-4d0e-9f6a-1b2c3d4e5f60" }]);
		const scenario = await fixture.buildCustomScenario(forkWithHangers(attachmentJson), null);
		const cell = await fixture.prepareCell(scenario.local, "keep-hangers-take-backup");
		const apply = await fixture.applyCell(cell, scenario.archivePath, "take-backup");
		expect(apply).toEqual(applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }));
		const state = readCell(cell.dbPath);
		expect(state).toEqual({
			chats: [
				{
					// The replacement took the backup's chats row, so the local
					// rename is gone with it; the kept fork and its hangers are
					// not (the narrowed delete of BR-12a).
					...chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("kept fork", "store", "kept fork", "root", "u2", [
							...baseMessages().slice(0, 3),
							msg("kept fork message"),
						]),
						branch("root", "store", "Matrix chat", null, null, baseMessages()),
					]),
					// The kept fork's summary rides the cell shape: scoped to the
					// branch, kept with it (the store stores the content with its
					// trailing newline).
					summaries: [{ branch: "kept fork", content: "kept fork summary\n" }],
				},
			],
			integrity: cleanIntegrity(),
		});
		// The trace and the attachment are read directly:
		expect(readRows(cell.dbPath, "SELECT pt.id FROM prompt_traces pt JOIN messages m ON m.id = pt.message_id WHERE m.content = 'kept fork message'")).toHaveLength(1);
		expect(readRows(cell.dbPath, `SELECT m.attachments_json FROM messages m WHERE m.content = 'kept fork message'`)).toEqual([{ attachments_json: attachmentJson }]);
		// Nothing doubled: the fork carries exactly its four messages and
		// their four selected variants.
		expect(readRows(cell.dbPath, "SELECT COUNT(*) AS n FROM messages m JOIN chat_branches b ON b.id = m.branch_id WHERE b.label = 'kept fork'")).toEqual([{ n: 4 }]);
		expect(readRows(cell.dbPath, "SELECT COUNT(*) AS n FROM message_variants v JOIN messages m ON m.id = v.message_id JOIN chat_branches b ON b.id = m.branch_id WHERE b.label = 'kept fork'")).toEqual([{ n: 4 }]);
	}, CELL_TIMEOUT_MS);

	it("a local-only branch with children of its own keeps the whole subtree", async () => {
		const scenario = await fixture.buildCustomScenario(forkWithChild, null);
		const cell = await fixture.prepareCell(scenario.local, "keep-subtree-take-backup");
		const apply = await fixture.applyCell(cell, scenario.archivePath, "take-backup");
		expect(apply).toEqual(applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }));
		expect(readCell(cell.dbPath)).toEqual({
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("inner fork", "store", "inner fork", "outer fork", "outer fork message", [
						...baseMessages().slice(0, 3),
						msg("outer fork message"),
						msg("inner fork message"),
					]),
					branch("outer fork", "store", "outer fork", "root", "u2", [
						...baseMessages().slice(0, 3),
						msg("outer fork message"),
					]),
					branch("root", "store", "Matrix chat", null, null, baseMessages()),
				]),
			],
			integrity: cleanIntegrity(),
		});
	}, CELL_TIMEOUT_MS);

	it("S12's shape (a renamed chat with a kept fork anchored beyond the backup) refuses with merge_branch_anchor_lost and leaves the chat exactly as it was", async () => {
		const scenario: BuiltScenario = await fixture.buildCustomScenario(renamedForkBeyondBackup, null);
		const cell: SidePaths = await fixture.prepareCell(scenario.local, "anchor-refusal-take-backup");
		const before = readCell(cell.dbPath);
		const analysis = await fixture.analyse(cell, scenario.archivePath);
		// The chat is a genuine conflict now (chat-wide: the local rename), so
		// the replacement — and with it the refusal — is alive.
		expect(analysis.chats).toEqual({ new: 0, identical: 0, conflict: 1, added: 0, branchConflicts: 0, chatWideConflicts: 1 });
		const apply = await fixture.applyCell(cell, scenario.archivePath, "take-backup");
		expect(apply).toEqual({
			status: "refused",
			kind: "Unprocessable",
			message: "The merge was not started: a branch that exists only here forks from a message the backup's version of its branch does not have.",
			details: { reason: "merge_branch_anchor_lost", branch: "local child" },
		});
		expect(readCell(cell.dbPath)).toEqual(before);
	}, CELL_TIMEOUT_MS);

	it("an unused-refusal sanity pin: the same shape without the rename is a no-op and writes nothing", async () => {
		// The S12 cell of the matrix without the local rename: the backup
		// brings nothing, so the chat is a no-op — never replaced, the refusal
		// has nothing to fire on, nothing is written (BR-12c).
		const scenario: BuiltScenario = await fixture.buildScenario("S12");
		const cell: SidePaths = await fixture.prepareCell(scenario.local, "anchor-refusal-noop-take-backup");
		const before = readCell(cell.dbPath);
		const analysis = await fixture.analyse(cell, scenario.archivePath);
		expect(analysis.chats).toEqual({ new: 0, identical: 1, conflict: 0, added: 0, branchConflicts: 0, chatWideConflicts: 0 });
		const apply = await fixture.applyCell(cell, scenario.archivePath, "take-backup");
		expect(apply).toEqual(applied("take-backup", { inserted: 0, overwritten: 0, keptBoth: 0 }));
		expect(readCell(cell.dbPath)).toEqual(before);
	}, CELL_TIMEOUT_MS);
});
