/**
 * The Data section's refusal-key mapping (BR-10) — one case per table row
 * of `backup-refusal-key.ts` (the recovery-restore-failure-key.test.ts
 * pattern): the upload family, the damaged-archive family, the newer family,
 * the vanished archive, the busy staging, and the fallback for everything
 * this build does not know — a 403 among them since RV-0: the direct-local
 * gate is gone (every backup operation answers every authorized device), so
 * no status is a special sentence any more. Since RV-12 the wave's own
 * reasons carry sentences too: the already-staged and awaiting-restart holds
 * (RV-6), the protected archive (RV-4), the storage pair (RV-5b, whose space
 * sentence reuses the recovery screen's own) and the failed merge (BR-8).
 * RV-16 adds the prior-install removal's pair and pins that the invalid-name
 * code — unreachable from a listed row — still falls back. OF-5 (owner
 * 2026-12-13) moves the vanished-archive and busy-staging rows to the
 * section's own sentences: the recovery screen's ones instruct pressing
 * "Back", a button the Data section does not have. BR-13 adds the live
 * merge's pair — the busy-server refusal of a merge and the applying hold's
 * write refusals.
 */

import { describe, expect, test } from "bun:test";
import { backupRefusalKey, backupRefusalParams } from "./backup-refusal-key.js";

describe("backupRefusalKey", () => {
	test("the upload staging family maps to the upload sentence", () => {
		for (const code of ["chunk_too_large", "invalid_checksum", "size_mismatch", "offset_mismatch", "unknown_upload"]) {
			expect(backupRefusalKey({ status: 400, code }), code).toBe("settings_data_restore_fail_upload");
		}
	});

	test("the damaged-archive family maps to the recovery screen's damaged sentence", () => {
		for (const code of ["corrupt_archive", "invalid_manifest", "not_a_backup", "corrupt_db", "db_upgrade_failed"]) {
			expect(backupRefusalKey({ status: 422, code }), code).toBe("recovery_restore_fail_damaged");
		}
	});

	test("a newer schema or format maps to the recovery screen's newer sentence", () => {
		expect(backupRefusalKey({ status: 422, code: "schema_newer" })).toBe("recovery_restore_fail_newer");
		expect(backupRefusalKey({ status: 422, code: "newer_format_version" })).toBe("recovery_restore_fail_newer");
	});

	// OF-5 (owner 2026-12-13): the Data section words these two itself — the
	// recovery screen's sentences tell the user to press "Back", which does
	// not exist on this surface.
	test("a vanished archive draws the section's own gone sentence, not the recovery way-back one (OF-5)", () => {
		expect(backupRefusalKey({ status: 404, code: "archive_not_found" })).toBe("settings_data_restore_fail_gone");
	});

	test("a busy staging draws the section's own busy sentence, not the recovery way-back one (OF-5)", () => {
		expect(backupRefusalKey({ status: 409, code: "staging_in_progress" })).toBe("settings_data_restore_fail_busy");
	});

	// RV-12: every refusal of the wave carries its own sentence — the ones the
	// recovery screen already words right reuse their keys, the wave's own
	// reasons carry the section's.
	test("a completed staging holding the exit grace draws the already-staged sentence (RV-6)", () => {
		expect(backupRefusalKey({ status: 409, code: "restore_already_staged" })).toBe("settings_data_restore_fail_already_staged");
	});

	test("a write refused inside the exit grace draws the awaiting-restart sentence (RV-6)", () => {
		expect(backupRefusalKey({ status: 503, code: "restore_staged_awaiting_restart" })).toBe("settings_data_restore_fail_awaiting_restart");
	});

	test("an archive a pending restore still needs draws the protected-archive sentence (RV-4)", () => {
		expect(backupRefusalKey({ status: 409, code: "protected_by_pending_restore" })).toBe("settings_data_restore_fail_protected_archive");
	});

	test("a volume without room reuses the recovery screen's disk-full sentence (RV-5b)", () => {
		expect(backupRefusalKey({ status: 507, code: "insufficient_space" })).toBe("recovery_restore_fail_disk_full");
	});

	test("a raw volume failure draws the storage sentence (RV-5b)", () => {
		expect(backupRefusalKey({ status: 507, code: "storage_failure" })).toBe("settings_data_restore_fail_storage");
	});

	test("a failed merge engine draws the merge sentence — nothing was changed (BR-8)", () => {
		expect(backupRefusalKey({ status: 422, code: "merge_apply_failed" })).toBe("settings_data_restore_fail_merge");
	});

	// BR-13: the live merge's pair — a busy server refuses a merge before any
	// long work, and the applying hold refuses every write with the named 503.
	test("a merge refused on a busy server draws the busy-server sentence (BR-13)", () => {
		expect(backupRefusalKey({ status: 409, code: "merge_while_busy" })).toBe("settings_data_restore_fail_merge_while_busy");
	});

	test("a write refused while a live merge applies draws the in-progress sentence (BR-13)", () => {
		expect(backupRefusalKey({ status: 503, code: "restore_merge_in_progress" })).toBe("settings_data_restore_fail_merge_in_progress");
	});

	// BR-12a: the merge refused over a kept branch's lost anchor — the
	// sentence carries the branch's label beside the key, the section's
	// first sentence with a named fact.
	test("a merge refused over a kept branch's lost anchor draws the anchor sentence (BR-12a)", () => {
		expect(backupRefusalKey({ status: 422, code: "merge_branch_anchor_lost" })).toBe("settings_data_restore_fail_merge_branch_anchor_lost");
	});

	test("the anchor sentence's params carry the branch's label from the refusal's details (BR-12a)", () => {
		expect(backupRefusalParams({ status: 422, code: "merge_branch_anchor_lost", branch: "local child" })).toEqual({ branch: "local child" });
		// The server always names the branch; a body without it renders the
		// sentence with an empty name — never a crash, never undefined
		// interpolation.
		expect(backupRefusalParams({ status: 422, code: "merge_branch_anchor_lost" })).toEqual({ branch: "" });
	});

	test("every other refusal's sentence has no named fact — no params (BR-12a)", () => {
		expect(backupRefusalParams({ status: 422, code: "merge_apply_failed" })).toBeUndefined();
		expect(backupRefusalParams({ status: 409, code: "merge_while_busy" })).toBeUndefined();
		expect(backupRefusalParams({ status: null, code: null })).toBeUndefined();
	});

	// RV-13: the two client-synthesized codes the upload flow answers with
	// when no server answer carried the failure — the bounded retries'
	// exhausted connection, and the picked file that could not be read.
	test("a connection lost inside the bounded retries draws the connection sentence (RV-13)", () => {
		expect(backupRefusalKey({ status: null, code: "upload_connection_lost" })).toBe("settings_data_restore_fail_connection");
	});

	test("an unreadable picked file draws the file-read sentence (RV-13)", () => {
		expect(backupRefusalKey({ status: null, code: "upload_file_read_failed" })).toBe("settings_data_restore_fail_read");
	});

	// RV-16: the prior-install removal's named refusals (RV-15's stable codes).
	// `protected_by_pending_restore` reuses the archive protection's sentence —
	// one situation, one code, one sentence (RV-15's principle, pinned above).
	test("a prior install already removed draws the gone sentence (RV-16)", () => {
		expect(backupRefusalKey({ status: 404, code: "prior_install_not_found" })).toBe("settings_data_prior_installs_fail_gone");
	});

	test("a replaced-named entry that is not a real folder draws the unsafe sentence (RV-16)", () => {
		expect(backupRefusalKey({ status: 422, code: "unsafe_prior_install_path" })).toBe("settings_data_prior_installs_reason_unsafe");
	});

	test("an invalid prior-install name — unreachable from a listed row — falls back (RV-16)", () => {
		// The server only ever lists names its own gate accepts, so the client
		// cannot provoke this code; the generic sentence never lies.
		expect(backupRefusalKey({ status: 400, code: "invalid_prior_install_name" })).toBe("settings_data_restore_fail_generic");
	});

	test("no answer, no code, unknown codes — and a 403, whose local gate is gone (RV-0) — fall back", () => {
		expect(backupRefusalKey({ status: null, code: null })).toBe("settings_data_restore_fail_generic");
		expect(backupRefusalKey({ status: 500, code: null })).toBe("settings_data_restore_fail_generic");
		expect(backupRefusalKey({ status: 422, code: "invalid_staging_path" })).toBe("settings_data_restore_fail_generic");
		expect(backupRefusalKey({ status: 422, code: "unsupported_restore_mode" })).toBe("settings_data_restore_fail_generic");
		expect(backupRefusalKey({ status: 403, code: null })).toBe("settings_data_restore_fail_generic");
	});
});
