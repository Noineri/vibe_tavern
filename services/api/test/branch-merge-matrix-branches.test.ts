/**
 * The BR-12 merge matrix — the BRANCH cells (S1 identical, S2 incoming-only
 * branch, S3 local-only branch, S10 chat-wide rename), each under all three
 * conflict policies. The pins photograph the engine as it runs: since BR-12a
 * "take from backup" keeps every branch only the current side has (S3 — the
 * unit that made the change rewrote the cell); since BR-12b "keep current"
 * imports the branches only the backup have into the same chat (S2 — BR-12b
 * rewrote the cell); and since BR-12c a chat that is not a conflict is never
 * one in the analysis — S2 reads as an addition (no policy asked, arriving
 * under every policy labelled new), S3 as a no-op counting identical (the
 * backup brings nothing, so nothing is replaced under any policy — S2 and S3
 * under "take from backup" were rewritten by BR-12c).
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

describe("branch merge matrix — branches (S1, S2, S3, S10)", () => {
	let fixture: MatrixFixture;
	let scenarios: Partial<Record<ScenarioId, BuiltScenario>>;

	beforeAll(async () => {
		fixture = await createMatrixFixture();
		scenarios = {};
		for (const id of ["S1", "S2", "S3", "S10"] as ScenarioId[]) scenarios[id] = await fixture.buildScenario(id);
	}, SETUP_TIMEOUT_MS);

	/** Run one cell and pin it with ONE literal. */
	const cell = (id: ScenarioId, policy: MergePolicy) => runCell(fixture, scenarios[id]!, policy, `${id.toLowerCase()}-${policy}`);

	it("S1 under keep-current changes nothing", async () => {
		expect(await cell("S1", "keep-current")).toEqual({
			analysis: analysisOf({ new: 0, identical: 1, conflict: 0 }, false),
			apply: applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [chatOf("Matrix chat", "store", "Matrix chat", "root", [branch("root", "store", "Matrix chat", null, null, baseMessages())])],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S1 under take-backup changes nothing", async () => {
		expect(await cell("S1", "take-backup")).toEqual({
			analysis: analysisOf({ new: 0, identical: 1, conflict: 0 }, false),
			apply: applied("take-backup", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [chatOf("Matrix chat", "store", "Matrix chat", "root", [branch("root", "store", "Matrix chat", null, null, baseMessages())])],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S1 under keep-both changes nothing", async () => {
		expect(await cell("S1", "keep-both")).toEqual({
			analysis: analysisOf({ new: 0, identical: 1, conflict: 0 }, false),
			apply: applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [chatOf("Matrix chat", "store", "Matrix chat", "root", [branch("root", "store", "Matrix chat", null, null, baseMessages())])],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S2 under keep-current imports the incoming-only branch into the same chat", async () => {
		expect(await cell("S2", "keep-current")).toEqual({
			// BR-12c: an addition — the backup adds a branch and changes
			// nothing the chat has, so the analysis asks for no policy.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 0, added: 1 }, false),
			// BR-12b: the incoming-only fork joins the SAME chat as a merge-copy
			// branch anchored at the shared u2, with its materialized private
			// prefix (u1/a1/u2 copies). The chat counts ADDED ("added: 1") —
			// never "kept both", the other policy's word for its re-id'd copy.
			apply: applied("keep-current", { inserted: 1, overwritten: 0, keptBoth: 0 }),
			state: {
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
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S2 under take-backup imports the incoming-only branch without replacing anything", async () => {
		expect(await cell("S2", "take-backup")).toEqual({
			// BR-12c: an addition — the preview never flagged this chat, so no
			// policy replaces it: the fork arrives through the plan (added)
			// while the chat's own row and its shared branch stand untouched.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 0, added: 1 }, false),
			apply: applied("take-backup", { inserted: 1, overwritten: 0, keptBoth: 0 }),
			state: {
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
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S2 under keep-both imports the incoming-only branch beside the current root", async () => {
		expect(await cell("S2", "keep-both")).toEqual({
			// BR-12c: an addition — labelled new under every policy, never
			// "kept both" (nothing was duplicated; the preview never asked).
			analysis: analysisOf({ new: 0, identical: 0, conflict: 0, added: 1 }, false),
			// The branch-aware import: the incoming-only fork joins the SAME
			// chat as a merge-copy branch anchored at the shared u2, with its
			// materialized private prefix (u1/a1/u2 copies).
			apply: applied("keep-both", { inserted: 1, overwritten: 0, keptBoth: 0 }),
			state: {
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
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S3 under keep-current keeps the local-only branch", async () => {
		expect(await cell("S3", "keep-current")).toEqual({
			// BR-12c: a no-op — the rows differ but the backup brings nothing
			// the current side lacks, so it counts identical and asks nothing.
			analysis: analysisOf({ new: 0, identical: 1, conflict: 0 }, false),
			apply: applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("local fork", "store", "local fork", "root", "u2", [
							...baseMessages().slice(0, 3),
							{ content: "local fork message", variants: [{ content: "local fork message", selected: true }] },
						]),
						branch("root", "store", "Matrix chat", null, null, baseMessages()),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S3 under take-backup changes nothing — the local-only branch is not worth a replacement", async () => {
		expect(await cell("S3", "take-backup")).toEqual({
			// BR-12c: a no-op — never replaced, its own row never touched: the
			// backup's root is byte-identical here and brings nothing, so the
			// narrowed delete of BR-12a never runs at all. The local-only fork
			// and its message stand exactly as they were.
			analysis: analysisOf({ new: 0, identical: 1, conflict: 0 }, false),
			apply: applied("take-backup", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("local fork", "store", "local fork", "root", "u2", [
							...baseMessages().slice(0, 3),
							{ content: "local fork message", variants: [{ content: "local fork message", selected: true }] },
						]),
						branch("root", "store", "Matrix chat", null, null, baseMessages()),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S3 under keep-both keeps the local-only branch and brings nothing", async () => {
		expect(await cell("S3", "keep-both")).toEqual({
			// BR-12c: a no-op — the identical backup root is recognized as
			// already imported, so nothing arrives and the local-only fork
			// simply stays.
			analysis: analysisOf({ new: 0, identical: 1, conflict: 0 }, false),
			apply: applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [
						branch("local fork", "store", "local fork", "root", "u2", [
							...baseMessages().slice(0, 3),
							{ content: "local fork message", variants: [{ content: "local fork message", selected: true }] },
						]),
						branch("root", "store", "Matrix chat", null, null, baseMessages()),
					]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S10 under keep-current keeps the title", async () => {
		expect(await cell("S10", "keep-current")).toEqual({
			// BR-12c: the renamed chat is a CHAT-WIDE conflict (the chat's own
			// row differs), split out of the plain conflict count.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, chatWideConflicts: 1 }, true),
			apply: applied("keep-current", { inserted: 0, overwritten: 0, keptBoth: 0 }),
			state: {
				chats: [chatOf("Matrix chat", "store", "Matrix chat", "root", [branch("root", "store", "Matrix chat", null, null, baseMessages())])],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S10 under take-backup takes the renamed title", async () => {
		expect(await cell("S10", "take-backup")).toEqual({
			// BR-12c: a chat-wide conflict (the chat's own row differs).
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, chatWideConflicts: 1 }, true),
			// The chats ROW takes the backup's title; the root branch row is
			// replaced by the backup's, whose label stays the original
			// "Matrix chat" (the branch label is not the chat title).
			apply: applied("take-backup", { inserted: 0, overwritten: 1, keptBoth: 0 }),
			state: {
				chats: [chatOf("Matrix chat renamed", "store", "Matrix chat renamed", "root", [branch("root", "store", "Matrix chat", null, null, baseMessages())])],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);

	it("S10 under keep-both keeps the original chat and imports the renamed one as a second chat", async () => {
		expect(await cell("S10", "keep-both")).toEqual({
			// BR-12c: a chat-wide conflict (the chat's own row differs) — the
			// planner emits no plan for it, so «keep both» falls to the
			// ordinary entity path: the incoming chat arrives whole under a
			// fresh id — the ORIGINAL chat is not renamed. Photographed as it
			// ran.
			analysis: analysisOf({ new: 0, identical: 0, conflict: 1, chatWideConflicts: 1 }, true),
			apply: applied("keep-both", { inserted: 0, overwritten: 0, keptBoth: 1 }),
			state: {
				chats: [
					chatOf("Matrix chat", "store", "Matrix chat", "root", [branch("root", "store", "Matrix chat", null, null, baseMessages())]),
					chatOf("Matrix chat renamed (imported)", "uuid", "Matrix chat renamed", "root", [branch("root", "uuid", "Matrix chat", null, null, baseMessages())]),
				],
				integrity: cleanIntegrity(),
			},
		});
	}, CELL_TIMEOUT_MS);
});
