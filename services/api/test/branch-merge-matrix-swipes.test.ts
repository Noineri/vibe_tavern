/**
 * The BR-12 merge matrix — the SWIPE cells (S7 rerolls only with the
 * selection kept, S8 another selected reply then play), each under all three
 * conflict policies. S8 under "take from backup" takes the local play AND the
 * local selection with the replacement — pinned as it ran and named as a
 * loss; the fix is another unit's. Since BR-12b the retained-swipes path also
 * runs under "keep current" (S7 — BR-12b rewrote that cell). Since BR-12c
 * S7 is an addition (no policy asked; labelled new under every policy —
 * BR-12c rewrote its three cells) and S8 is a branch conflict.
 *
 * Fixture and shape vocabulary: ./fixtures/branch-merge-matrix-fixture.ts.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import {
	analysisOf,
	applied,
	baseMessages,
	branch,
	cleanIntegrity,
	chatOf,
	createMatrixFixture,
	msg,
	msgv,
	runCell,
	sel,
	unsel,
	type BuiltScenario,
	type MatrixFixture,
	type MergePolicy,
	type ScenarioId,
} from "./fixtures/branch-merge-matrix-fixture.js";

/**
 * The full live pipeline per cell (validation with its analysis, the restore
 * point, the merge, the media ops) costs well past bun's 5s default while the
 * suite runs beside it — SU-12/A2 discipline: explicit headroom, no assertion
 * changes. Measured ~1.5s per cell solo; the headroom covers a loaded runner.
 */
const CELL_TIMEOUT_MS = 60_000;
const SETUP_TIMEOUT_MS = 120_000;

describe("branch merge matrix — swipes (S7, S8)", () => {
	let fixture: MatrixFixture;
	let scenarios: Partial<Record<ScenarioId, BuiltScenario>>;

	beforeAll(async () => {
		fixture = await createMatrixFixture();
		scenarios = {};
		for (const id of ["S7", "S8"] as ScenarioId[]) scenarios[id] = await fixture.buildScenario(id);
	}, SETUP_TIMEOUT_MS);

	/** Run one cell and pin it with ONE literal. */
	const cell = (id: ScenarioId, policy: MergePolicy) => runCell(fixture, scenarios[id]!, policy, `${id.toLowerCase()}-${policy}`);

	it("S7 under keep-current imports the incoming rerolls with the selection kept", async () => {
		expect(await cell("S7", "keep-current")).toEqual({
			// BR-12c: an addition — the backup adds unused rerolls and changes
			// nothing the chat has, so the analysis asks for no policy.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 0, added: 1 }, false),
			// BR-12b: the retained-swipes path runs under keep-current too — the
			// incoming rerolls join the CURRENT a2 as unselected swipes and the
			// selection stays on the original. The chat counts ADDED
			// ("added: 1"), never "kept both".
			apply: applied("keep-current", { inserted: 1, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("root", "store", "Matrix chat", null, null, [
							...baseMessages().slice(0, 3),
							msgv("a2", [sel("a2"), unsel("reroll one"), unsel("reroll two")]),
						]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S7 under take-backup imports the rerolls without replacing anything", async () => {
		expect(await cell("S7", "take-backup")).toEqual({
			// BR-12c: an addition — the preview never flagged this chat, so no
			// policy replaces it: the rerolls arrive through the plan and the
			// selection stays on the original (the retained swipes join the
			// CURRENT a2 as unselected variants).
			analysis: analysisOf({ new: 0, identical: 0, conflict: 0, added: 1 }, false),
			apply: applied("take-backup", { inserted: 1, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("root", "store", "Matrix chat", null, null, [
							...baseMessages().slice(0, 3),
							msgv("a2", [sel("a2"), unsel("reroll one"), unsel("reroll two")]),
						]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S7 under keep-both imports the rerolls beside the selection", async () => {
		expect(await cell("S7", "keep-both")).toEqual({
			// BR-12c: an addition — labelled new under every policy, never
			// "kept both" (nothing was duplicated; the preview never asked).
			analysis: analysisOf({ new: 0, identical: 0, conflict: 0, added: 1 }, false),
			// The retained-swipes path: the same terminal reply differs only in
			// its variants, so the incoming rerolls join the CURRENT a2 as
			// unselected swipes and the selection stays on the original — no
			// second branch, the same message ids.
			apply: applied("keep-both", { inserted: 1, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("root", "store", "Matrix chat", null, null, [
							...baseMessages().slice(0, 3),
							msgv("a2", [sel("a2"), unsel("reroll one"), unsel("reroll two")]),
						]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S8 under keep-current keeps the local play and loses the incoming switch", async () => {
		expect(await cell("S8", "keep-current")).toEqual({
			// BR-12c: the switched reply followed by play is a BRANCH conflict.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			apply: applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), msg("following the local answer")]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S8 under take-backup loses the local play and the local selection", async () => {
		expect(await cell("S8", "take-backup")).toEqual({
			// BR-12c: a branch conflict — decided by the policy as before.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			// THE LOSS: the replacement takes the whole root family — the
			// local turn after a2 ("following the local answer") and the
			// original selection with it; a2 stands switched to the incoming
			// answer with the incoming selection. Photographed as it ran.
			apply: applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("root", "store", "Matrix chat", null, null, [
							...baseMessages().slice(0, 3),
							msgv("incoming answer", [unsel("a2"), sel("incoming answer")]),
							msg("following the incoming answer"),
						]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S8 under keep-both keeps the local history and imports the switched one as a fork from u2", async () => {
		expect(await cell("S8", "keep-both")).toEqual({
			// BR-12c: a branch conflict — the plan's copy arrives as before.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			// The branch-aware import: the first switched selection is at a2,
			// so the fork anchors at the last unswitched shared message (u2)
			// and carries the WHOLE incoming history after it — the later turn
			// may depend on the response visible at the switch.
			apply: applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 1 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("Matrix chat (imported)", "merge-copy", "Matrix chat", "root", "u2", [
							...baseMessages().slice(0, 3),
							msgv("incoming answer", [unsel("a2"), sel("incoming answer")]),
							msg("following the incoming answer"),
						]),
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), msg("following the local answer")]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);
});
