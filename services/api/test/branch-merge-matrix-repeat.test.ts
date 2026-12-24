/**
 * The BR-12 merge matrix — the REPEAT-IMPORT cells (S13): the same unchanged
 * archive applied TWICE IN A ROW on ONE copy of the current side, for the
 * S2, S4, S6, S7 and S11 fixtures, each under all three conflict policies.
 * Each cell records, per apply, its own preceding analysis, the apply's
 * answer and the merged state. Since BR-12c the analysis and the engine
 * share ONE answer for every chat: an addition (S2, S7) reads identical and
 * asks for nothing once its rows stand, under every policy; a branch
 * conflict whose plan brought its copy (S4, S6, S11 under "keep both")
 * reads identical too — the planner recognizes its own import — while the
 * "keep current" cells whose conflict was left unmerged ask again (the
 * divergence is still there, the branch scope named).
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
	runRepeatCell,
	sel,
	unsel,
	type BuiltScenario,
	type MatrixCell,
	type MatrixFixture,
	type MergePolicy,
	type RepeatMatrixCell,
	type ScenarioId,
} from "./fixtures/branch-merge-matrix-fixture.js";

/**
 * The full live pipeline TWICE per cell (two validations with their
 * analyses, two restore points, two merges) costs well past bun's 5s default
 * while the suite runs beside it — SU-12/A2 discipline: explicit headroom, no
 * assertion changes. Measured ~2.7s per repeat cell solo; the headroom
 * covers a loaded runner.
 */
const CELL_TIMEOUT_MS = 60_000;
const SETUP_TIMEOUT_MS = 120_000;

describe("branch merge matrix — repeat import (S13)", () => {
	let fixture: MatrixFixture;
	let scenarios: Partial<Record<Exclude<ScenarioId, "S1" | "S3" | "S5" | "S8" | "S9" | "S10" | "S12">, BuiltScenario>>;

	beforeAll(async () => {
		fixture = await createMatrixFixture();
		scenarios = {};
		for (const id of ["S2", "S4", "S6", "S7", "S11"] as const) scenarios[id] = await fixture.buildScenario(id);
	}, SETUP_TIMEOUT_MS);

	/** One repeat cell = ONE literal over both applies. */
	const cell = (id: Exclude<ScenarioId, "S1" | "S3" | "S5" | "S8" | "S9" | "S10" | "S12">, policy: MergePolicy): Promise<RepeatMatrixCell> =>
		runRepeatCell(fixture, scenarios[id]!, policy, `s13-${id.toLowerCase()}-${policy}`);

	/** One apply's half of a repeat cell, as the literal composes it. */
	const half = (analysis: MatrixCell["analysis"], apply: MatrixCell["apply"], state: MatrixCell["state"]) => ({ analysis, apply, state });

	// ─── S13 over S2 (the incoming-only branch) ─────────────────────────────

	it("S13 S2 under keep-current imports the fork once, then reads identical and asks for nothing", async () => {
		const repeat = await cell("S2", "keep-current");
		const state = {
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("incoming fork (imported)", "merge-copy", "incoming fork", "root", "u2", [
						...baseMessages().slice(0, 3),
						{ content: "incoming fork message", variants: [{ content: "incoming fork message", selected: true }] },
					]),
					branch("root", "store", "Matrix chat", null, null, baseMessages()),
				]),
			],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			// BR-12b: the first apply imports the incoming-only fork (ADDED), the
			// second recognizes its own import — nothing arrives twice.
			// BR-12c: the addition's analysis asks for nothing from the start,
			// and the second analysis reads identical — the planner's
			// recognition makes it a no-op.
			first: half(analysisOf({ new: 0, identical: 0, conflict: 0, added: 1 }, false), applied("keep-current", { inserted: 1, overwritten: 0, keptBoth: 0 }), state),
			second: half(analysisOf({ new: 0, identical: 1, conflict: 0 }, false), applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	it("S13 S2 under take-backup imports once, then reads identical and asks for nothing", async () => {
		const repeat = await cell("S2", "take-backup");
		const state = {
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("incoming fork (imported)", "merge-copy", "incoming fork", "root", "u2", [
						...baseMessages().slice(0, 3),
						{ content: "incoming fork message", variants: [{ content: "incoming fork message", selected: true }] },
					]),
					branch("root", "store", "Matrix chat", null, null, baseMessages()),
				]),
			],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			// BR-12c: an addition under «take from backup» is NOT replaced — the
			// fork arrives through the plan (added), the chat's own rows stand
			// untouched — and the second analysis reads identical, the second
			// apply writes nothing.
			first: half(analysisOf({ new: 0, identical: 0, conflict: 0, added: 1 }, false), applied("take-backup", { inserted: 1, overwritten: 0, keptBoth: 0 }), state),
			second: half(analysisOf({ new: 0, identical: 1, conflict: 0 }, false), applied("take-backup", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	it("S13 S2 under keep-both imports once, then reads identical and asks for nothing", async () => {
		const repeat = await cell("S2", "keep-both");
		const state = {
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("incoming fork (imported)", "merge-copy", "incoming fork", "root", "u2", [
						...baseMessages().slice(0, 3),
						{ content: "incoming fork message", variants: [{ content: "incoming fork message", selected: true }] },
					]),
					branch("root", "store", "Matrix chat", null, null, baseMessages()),
				]),
			],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			// BR-12c: an addition — labelled new (counted as added) under every
			// policy, never "kept both" — and the second analysis reads
			// identical, the second apply writes nothing.
			first: half(analysisOf({ new: 0, identical: 0, conflict: 0, added: 1 }, false), applied("keep-both", { inserted: 1, overwritten: 0, keptBoth: 0 }), state),
			second: half(analysisOf({ new: 0, identical: 1, conflict: 0 }, false), applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	// ─── S13 over S4 (the backup longer) ────────────────────────────────────

	it("S13 S4 under keep-current applies nothing twice, the branch conflict asks again", async () => {
		const repeat = await cell("S4", "keep-current");
		const state = {
			chats: [chatOf("Matrix chat", "store", "Matrix chat", "root", [branch("root", "store", "Matrix chat", null, null, baseMessages())])],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			// BR-12c: keep current left the conflict unmerged, so the planner's
			// divergence — a branch changed on both sides — still asks, with
			// the branch scope named.
			first: half(analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true), applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
			second: half(analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true), applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	it("S13 S4 under take-backup extends once, then analyses identical and applies nothing", async () => {
		const repeat = await cell("S4", "take-backup");
		const state = {
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("root", "store", "Matrix chat", null, null, [...baseMessages(), msg("incoming u3"), msg("incoming a3")]),
				]),
			],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			first: half(analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true), applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }), state),
			second: half(analysisOf({ new: 0, identical: 1, conflict: 0 }, false), applied("take-backup", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	it("S13 S4 under keep-both imports once, then reads identical and asks for nothing", async () => {
		const repeat = await cell("S4", "keep-both");
		const state = {
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("Matrix chat (imported)", "merge-copy", "Matrix chat", "root", "a2", [...baseMessages(), msg("incoming u3"), msg("incoming a3")]),
					branch("root", "store", "Matrix chat", null, null, baseMessages()),
				]),
			],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			first: half(analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true), applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 1 }), state),
			// BR-12c: the plan brought everything (the divergence copy stands),
			// so the planner recognizes its own import — the second analysis
			// reads identical and asks for nothing, the second apply writes
			// nothing.
			second: half(analysisOf({ new: 0, identical: 1, conflict: 0 }, false), applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	// ─── S13 over S6 (two continuations) ────────────────────────────────────

	it("S13 S6 under keep-current applies nothing twice, the branch conflict asks again", async () => {
		const repeat = await cell("S6", "keep-current");
		const state = {
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("root", "store", "Matrix chat", null, null, [...baseMessages(), msg("local u3"), msg("local a3")]),
				]),
			],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			// BR-12c: keep current left the conflict unmerged — it asks again,
			// with the branch scope named.
			first: half(analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true), applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
			second: half(analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true), applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	it("S13 S6 under take-backup replaces once, then analyses identical and applies nothing", async () => {
		const repeat = await cell("S6", "take-backup");
		const state = {
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("root", "store", "Matrix chat", null, null, [...baseMessages(), msg("incoming u3"), msg("incoming a3")]),
				]),
			],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			// The first replace took the local continuation with it (the S6
			// take-backup cell's loss); the second apply changes nothing.
			first: half(analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true), applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }), state),
			second: half(analysisOf({ new: 0, identical: 1, conflict: 0 }, false), applied("take-backup", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	it("S13 S6 under keep-both imports once, then reads identical and asks for nothing", async () => {
		const repeat = await cell("S6", "keep-both");
		const state = {
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("Matrix chat (imported)", "merge-copy", "Matrix chat", "root", "a2", [...baseMessages(), msg("incoming u3"), msg("incoming a3")]),
					branch("root", "store", "Matrix chat", null, null, [...baseMessages(), msg("local u3"), msg("local a3")]),
				]),
			],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			first: half(analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true), applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 1 }), state),
			// BR-12c: the plan brought its copy, the planner recognizes its own
			// import — identical, nothing asked, nothing written.
			second: half(analysisOf({ new: 0, identical: 1, conflict: 0 }, false), applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	// ─── S13 over S7 (rerolls only) ─────────────────────────────────────────

	it("S13 S7 under keep-current imports the rerolls once, then reads identical and asks for nothing", async () => {
		const repeat = await cell("S7", "keep-current");
		const state = {
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("root", "store", "Matrix chat", null, null, [
						...baseMessages().slice(0, 3),
						msgv("a2", [sel("a2"), unsel("reroll one"), unsel("reroll two")]),
					]),
				]),
			],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			// BR-12b: the retained-swipes import runs under keep-current — the
			// rerolls arrive re-id'd to content-hashed merge-swipe-* ids on the
			// first apply (ADDED). BR-12c: an addition — the first analysis
			// asks for nothing, and the second reads identical (the planner's
			// recognition makes it a no-op) — nothing arrives twice.
			first: half(analysisOf({ new: 0, identical: 0, conflict: 0, added: 1 }, false), applied("keep-current", { inserted: 1, overwritten: 0, keptBoth: 0 }), state),
			second: half(analysisOf({ new: 0, identical: 1, conflict: 0 }, false), applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	it("S13 S7 under take-backup imports once, then reads identical and asks for nothing", async () => {
		const repeat = await cell("S7", "take-backup");
		const state = {
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("root", "store", "Matrix chat", null, null, [
						...baseMessages().slice(0, 3),
						msgv("a2", [sel("a2"), unsel("reroll one"), unsel("reroll two")]),
					]),
				]),
			],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			// BR-12c: an addition — not replaced; the rerolls arrive through the
			// plan (added), the second analysis reads identical, the second
			// apply writes nothing.
			first: half(analysisOf({ new: 0, identical: 0, conflict: 0, added: 1 }, false), applied("take-backup", { inserted: 1, overwritten: 0, keptBoth: 0 }), state),
			second: half(analysisOf({ new: 0, identical: 1, conflict: 0 }, false), applied("take-backup", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	it("S13 S7 under keep-both imports the swipes once, then reads identical and asks for nothing", async () => {
		const repeat = await cell("S7", "keep-both");
		const state = {
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("root", "store", "Matrix chat", null, null, [
						...baseMessages().slice(0, 3),
						msgv("a2", [sel("a2"), unsel("reroll one"), unsel("reroll two")]),
					]),
				]),
			],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			// BR-12c: an addition — labelled new (counted as added) under every
			// policy, never "kept both" — and the second analysis reads
			// identical, the second apply writes nothing.
			first: half(analysisOf({ new: 0, identical: 0, conflict: 0, added: 1 }, false), applied("keep-both", { inserted: 1, overwritten: 0, keptBoth: 0 }), state),
			second: half(analysisOf({ new: 0, identical: 1, conflict: 0 }, false), applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	// ─── S13 over S11 (the incoming tail with a nested fork) ────────────────

	it("S13 S11 under keep-current imports the re-anchored fork once, then asks again", async () => {
		const repeat = await cell("S11", "keep-current");
		const state = {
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
		};
		expect(repeat).toEqual({
			// BR-12b: the first apply imports the nested fork re-anchored at the
			// root's last common message (ADDED); BR-12c: the chat itself is a
			// branch conflict (the diverged root was left unmerged), so it
			// still asks — the second apply writes nothing, twice over.
			first: half(analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true), applied("keep-current", { inserted: 1, overwritten: 0, keptBoth: 0 }), state),
			second: half(analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true), applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	it("S13 S11 under take-backup replaces once, then analyses identical and applies nothing", async () => {
		const repeat = await cell("S11", "take-backup");
		const state = {
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("incoming child", "store", "incoming child", "root", "incoming a3", [
						...baseMessages(),
						msg("incoming u3"),
						msg("incoming a3"),
						msg("incoming child message"),
					]),
					branch("root", "store", "Matrix chat", null, null, [...baseMessages(), msg("incoming u3"), msg("incoming a3")]),
				]),
			],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			first: half(analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true), applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }), state),
			second: half(analysisOf({ new: 0, identical: 1, conflict: 0 }, false), applied("take-backup", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);

	it("S13 S11 under keep-both imports once, then reads identical and asks for nothing", async () => {
		const repeat = await cell("S11", "keep-both");
		const state = {
			chats: [
				chatOf("Matrix chat", "store", "Matrix chat", "root", [
					branch("Matrix chat (imported)", "merge-copy", "Matrix chat", "root", "a2", [...baseMessages(), msg("incoming u3"), msg("incoming a3")]),
					branch("incoming child (imported)", "merge-copy", "incoming child", "Matrix chat (imported)", "incoming a3", [
						...baseMessages(),
						msg("incoming u3"),
						msg("incoming a3"),
						msg("incoming child message"),
					]),
					branch("root", "store", "Matrix chat", null, null, baseMessages()),
				]),
			],
			integrity: cleanIntegrity(),
		};
		expect(repeat).toEqual({
			first: half(analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true), applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 1 }), state),
			// BR-12c: the plan brought everything (the copy and the child stand),
			// the planner recognizes its own import — identical, nothing asked,
			// nothing written.
			second: half(analysisOf({ new: 0, identical: 1, conflict: 0 }, false), applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 0 }), state),
		});
	}, CELL_TIMEOUT_MS);
});
