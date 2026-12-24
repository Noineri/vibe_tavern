/**
 * The BR-12 merge matrix — the TAIL AND FORK cells (S4 the backup longer,
 * S5 the local longer, S6 two continuations, S9 an older edit, S11 an
 * incoming tail with a nested fork, S12 a local fork beyond the incoming
 * parent), each under all three conflict policies. The pins photograph the
 * engine as it runs: since BR-12a the S12 cell under "take from backup" is
 * the anchor refusal (the unit that made the change rewrote it); since
 * BR-12b an older backup branch adds nothing under "keep both" (S5, S12 —
 * BR-12b rewrote those cells) and the S11 nested fork arrives under "keep
 * current" re-anchored at the root's last common message (BR-12b rewrote
 * that cell too). Since BR-12c a chat that is not a conflict is never one:
 * S5 and S12 are no-ops (identical; under "take from backup" nothing is
 * written any more — BR-12c rewrote those cells, S12's refusal included),
 * while S4, S6, S9 and S11 keep their conflicts with the branch scope
 * named. The S6 take-backup cell still photographs the whole-root
 * replacement — a tail of a branch the backup ALSO has is replaced, not
 * kept; only branches only the current side have stay.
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
	runCell,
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

/** The incoming/local tail messages, as the fixture's extend builds them. */
const tail = (userContent: string, assistantContent: string) => [msg(userContent), msg(assistantContent)];

describe("branch merge matrix — tails and forks (S4, S5, S6, S9, S11, S12)", () => {
	let fixture: MatrixFixture;
	let scenarios: Partial<Record<ScenarioId, BuiltScenario>>;

	beforeAll(async () => {
		fixture = await createMatrixFixture();
		scenarios = {};
		for (const id of ["S4", "S5", "S6", "S9", "S11", "S12"] as ScenarioId[]) scenarios[id] = await fixture.buildScenario(id);
	}, SETUP_TIMEOUT_MS);

	/** Run one cell and pin it with ONE literal. */
	const cell = (id: ScenarioId, policy: MergePolicy) => runCell(fixture, scenarios[id]!, policy, `${id.toLowerCase()}-${policy}`);

	it("S4 under keep-current keeps the local tail and loses the backup's", async () => {
		expect(await cell("S4", "keep-current")).toEqual({
			// BR-12c: the backup's longer tail is a BRANCH conflict.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			apply: applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [chatOf("Matrix chat", "store", "Matrix chat", "root", [branch("root", "store", "Matrix chat", null, null, baseMessages())])],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S4 under take-backup extends the root with the backup's tail", async () => {
		expect(await cell("S4", "take-backup")).toEqual({
			// BR-12c: a branch conflict — replaced by the policy as before.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			// The local side carried nothing beyond the shared prefix here, so
			// the replacement loses nothing — the root ends as the backup's.
			apply: applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), ...tail("incoming u3", "incoming a3")]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S4 under keep-both imports the backup's continuation as another branch anchored at a2", async () => {
		expect(await cell("S4", "keep-both")).toEqual({
			// BR-12c: a branch conflict — the plan's copy arrives as before.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			// The branch-aware import: the diverged root's incoming history
			// joins the SAME chat as a merge-copy fork of the root, anchored at
			// the last shared message (a2), carrying the whole materialized
			// history.
			apply: applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 1 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("Matrix chat (imported)", "merge-copy", "Matrix chat", "root", "a2", [...baseMessages(), ...tail("incoming u3", "incoming a3")]),
						branch("root", "store", "Matrix chat", null, null, baseMessages()),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S5 under keep-current keeps the local tail", async () => {
		expect(await cell("S5", "keep-current")).toEqual({
			// BR-12c: a no-op — the rows differ but the backup brings nothing
			// the current side lacks, so it counts identical and asks nothing.
			analysis: analysisOf({ new: 0, identical: 1, conflict: 0 }, false),
			apply: applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), ...tail("local u3", "local a3")]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S5 under take-backup keeps the local-only tail — nothing is written", async () => {
		expect(await cell("S5", "take-backup")).toEqual({
			// BR-12c: a no-op — never replaced, its own row never touched. The
			// backup brings nothing the chat lacks (its history is a strict
			// prefix of the current one), so the silent truncation of the
			// longer local tail is gone: the merge writes nothing at all and
			// the chat stands exactly as it was. (The baseline photographed
			// the loss this cell now pins the end of.)
			analysis: analysisOf({ new: 0, identical: 1, conflict: 0 }, false),
			apply: applied("take-backup", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), ...tail("local u3", "local a3")]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S5 under keep-both adds nothing — the backup's shorter root is an equal history", async () => {
		expect(await cell("S5", "keep-both")).toEqual({
			// BR-12c: a no-op — identical, no policy asked.
			analysis: analysisOf({ new: 0, identical: 1, conflict: 0 }, false),
			// BR-12b: every backup message already stands on the current side,
			// so the shorter backup root reads as an EQUAL history — no copy of
			// a branch that carries nothing new is made, the local tail stays,
			// and the counters stay zero.
			apply: applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), ...tail("local u3", "local a3")]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S6 under keep-current keeps the local continuation and loses the backup's", async () => {
		expect(await cell("S6", "keep-current")).toEqual({
			// BR-12c: two continuations of one shared prefix — a BRANCH conflict.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			apply: applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), ...tail("local u3", "local a3")]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S6 under take-backup loses the local continuation", async () => {
		expect(await cell("S6", "take-backup")).toEqual({
			// BR-12c: a branch conflict — replaced by the policy as before.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			// THE LOSS: the replacement takes the whole root family; the local
			// u3/a3 are gone and the incoming continuation stands in their
			// place. Photographed as it ran.
			apply: applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), ...tail("incoming u3", "incoming a3")]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S6 under keep-both keeps both continuations in one chat", async () => {
		expect(await cell("S6", "keep-both")).toEqual({
			// BR-12c: a branch conflict — the plan's copy arrives as before.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			// The branch-aware import: two histories in one chat, the incoming
			// one as a merge-copy fork anchored at the shared a2.
			apply: applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 1 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("Matrix chat (imported)", "merge-copy", "Matrix chat", "root", "a2", [...baseMessages(), ...tail("incoming u3", "incoming a3")]),
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), ...tail("local u3", "local a3")]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S9 under keep-current keeps the unedited u1", async () => {
		expect(await cell("S9", "keep-current")).toEqual({
			// BR-12c: an earlier message edited on one side is a BRANCH conflict.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			apply: applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [chatOf("Matrix chat", "store", "Matrix chat", "root", [branch("root", "store", "Matrix chat", null, null, baseMessages())])],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S9 under take-backup takes the edited u1", async () => {
		expect(await cell("S9", "take-backup")).toEqual({
			// BR-12c: a branch conflict — replaced by the policy as before.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			// The replacement applies the incoming edit to the SAME chat; the
			// original u1 text is overwritten (nothing else differs here).
			apply: applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("root", "store", "Matrix chat", null, null, [
							msg("u1 edited on the incoming device"),
							...baseMessages().slice(1),
						]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S9 under keep-both keeps the original chat and imports the edited one as a second chat", async () => {
		expect(await cell("S9", "keep-both")).toEqual({
			// BR-12c: a branch conflict (an edit with no common anchor) — the
			// ordinary whole-chat copy decides it, as before.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			// TODAY's shape: an edit at index 0 leaves no shared prefix, the
			// branch import has no anchor and declines, so «keep both» falls to
			// the ordinary entity path — the edited chat arrives WHOLE as a
			// second chat under a fresh id. Photographed as it ran.
			apply: applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 1 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [branch("root", "store", "Matrix chat", null, null, baseMessages())]),
					chatOf("Matrix chat (imported)", "uuid", "Matrix chat", "root", [
						branch("root", "uuid", "Matrix chat", null, null, [msg("u1 edited on the incoming device"), ...baseMessages().slice(1)]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S11 under keep-current keeps the root and imports the nested fork re-anchored at a2", async () => {
		expect(await cell("S11", "keep-current")).toEqual({
			// BR-12c: the diverged root is a BRANCH conflict (the nested fork
			// still arrives re-anchored, as BR-12b pinned).
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			// BR-12b: the diverged root itself gets NO copy (the user kept their
			// branch), but the incoming-only child still arrives — as a separate
			// branch of the current root, anchored at the root's last common
			// message (a2), its materialized history whole: the backup's tail
			// and its own message inside it. The anchor is a pointer, never a
			// cut; the chat counts ADDED ("added: 1").
			apply: applied("keep-current", { inserted: 1, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("incoming child (imported)", "merge-copy", "incoming child", "root", "a2", [
							...baseMessages(),
							...tail("incoming u3", "incoming a3"),
							msg("incoming child message"),
						]),
						branch("root", "store", "Matrix chat", null, null, baseMessages()),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S11 under take-backup takes the tail and the nested fork", async () => {
		expect(await cell("S11", "take-backup")).toEqual({
			// BR-12c: a branch conflict — replaced by the policy as before.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			// The whole backup family replaces the local one — tail and nested
			// fork arrive with their own ids; the local side carried nothing
			// extra here, so nothing is lost.
			apply: applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("incoming child", "store", "incoming child", "root", "incoming a3", [
							...baseMessages(),
							...tail("incoming u3", "incoming a3"),
							msg("incoming child message"),
						]),
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), ...tail("incoming u3", "incoming a3")]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S11 under keep-both imports the tail and the nested fork beside the current root", async () => {
		expect(await cell("S11", "keep-both")).toEqual({
			// BR-12c: a branch conflict — the plan's copies arrive as before.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, branchConflicts: 1 }, true),
			// The branch-aware import: the diverged root arrives as a
			// merge-copy fork anchored at a2, and the incoming-only child
			// follows its parent's COPY (anchored inside the imported branch).
			apply: applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 1 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("Matrix chat (imported)", "merge-copy", "Matrix chat", "root", "a2", [...baseMessages(), ...tail("incoming u3", "incoming a3")]),
						branch("incoming child (imported)", "merge-copy", "incoming child", "Matrix chat (imported)", "incoming a3", [
							...baseMessages(),
							...tail("incoming u3", "incoming a3"),
							msg("incoming child message"),
						]),
						branch("root", "store", "Matrix chat", null, null, baseMessages()),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S12 under keep-current keeps the local fork", async () => {
		expect(await cell("S12", "keep-current")).toEqual({
			// BR-12c: a no-op — identical, no policy asked.
			analysis: analysisOf({ new: 0, identical: 1, conflict: 0 }, false),
			apply: applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("local child", "store", "local child", "root", "local a3", [
							...baseMessages(),
							...tail("local u3", "local a3"),
							msg("local child message"),
						]),
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), ...tail("local u3", "local a3")]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S12 under take-backup writes nothing — the local fork is not worth a replacement", async () => {
		expect(await cell("S12", "take-backup")).toEqual({
			// BR-12c: a no-op — never replaced, so BR-12a's anchor refusal has
			// nothing to fire on: the backup brings nothing the chat lacks and
			// the merge writes nothing at all. The local fork whose anchor lies
			// beyond the backup stands exactly as it was. (The baseline
			// photographed the refusal; the chat it refused is no longer a
			// conflict — the refusal itself is rewritten to a real conflict in
			// branch-merge-keep-branches.test.ts, where it must still fire.)
			analysis: analysisOf({ new: 0, identical: 1, conflict: 0 }, false),
			apply: applied("take-backup", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("local child", "store", "local child", "root", "local a3", [
							...baseMessages(),
							...tail("local u3", "local a3"),
							msg("local child message"),
						]),
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), ...tail("local u3", "local a3")]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S12 under keep-both adds nothing — the backup's shorter root is an equal history", async () => {
		expect(await cell("S12", "keep-both")).toEqual({
			// BR-12c: a no-op — identical, no policy asked.
			analysis: analysisOf({ new: 0, identical: 1, conflict: 0 }, false),
			// BR-12b: the backup's root is a strict prefix of the current one
			// (an equal history), so no copy of it is made; the local fork
			// (anchored beyond the backup's history) stays untouched and the
			// counters stay zero.
			apply: applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("local child", "store", "local child", "root", "local a3", [
							...baseMessages(),
							...tail("local u3", "local a3"),
							msg("local child message"),
						]),
						branch("root", "store", "Matrix chat", null, null, [...baseMessages(), ...tail("local u3", "local a3")]),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);
});
