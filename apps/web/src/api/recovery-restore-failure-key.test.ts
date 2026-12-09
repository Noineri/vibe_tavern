/**
 * recoveryRestoreFailureKey tests (SU-11/P part B): the table-driven mapping
 * from a refused staging result to the ONE plain-sentence i18n key the
 * dialog's failed state renders. One case per row of the packet's mapping
 * table — every named code, the staging_failed causes, the 403, the
 * fallbacks (an unknown code, a bare 400/500, no answer at all). Pure
 * module: no DOM, no doubles.
 */

import { describe, expect, test } from "bun:test";

import { recoveryRestoreFailureKey } from "./recovery-restore-failure-key.js";

function refused(status: number | null, code: string | null, cause: string | null = null) {
	return { status, code, cause };
}

describe("recoveryRestoreFailureKey (SU-11/P part B)", () => {
	test("the damaged-archive family maps to recovery_restore_fail_damaged", () => {
		for (const code of [
			"corrupt_archive",
			"invalid_manifest",
			"not_a_backup",
			"unlisted_entry",
			"missing_entry",
			"checksum_mismatch",
			"db_missing",
			"corrupt_db",
		]) {
			expect(recoveryRestoreFailureKey(refused(422, code))).toBe("recovery_restore_fail_damaged");
		}
	});

	test("a newer-schema archive maps to recovery_restore_fail_newer", () => {
		expect(recoveryRestoreFailureKey(refused(422, "newer_format_version"))).toBe("recovery_restore_fail_newer");
		expect(recoveryRestoreFailureKey(refused(422, "schema_newer"))).toBe("recovery_restore_fail_newer");
	});

	test("an unreadable running journal maps to recovery_restore_fail_current_db", () => {
		expect(recoveryRestoreFailureKey(refused(422, "running_journal_unreadable"))).toBe(
			"recovery_restore_fail_current_db",
		);
	});

	test("a vanished archive maps to recovery_restore_fail_gone", () => {
		expect(recoveryRestoreFailureKey(refused(404, "archive_not_found"))).toBe("recovery_restore_fail_gone");
	});

	test("a concurrent staging maps to recovery_restore_fail_busy", () => {
		expect(recoveryRestoreFailureKey(refused(409, "staging_in_progress"))).toBe("recovery_restore_fail_busy");
	});

	test("staging_failed with a classified cause names that cause's sentence", () => {
		expect(recoveryRestoreFailureKey(refused(422, "staging_failed", "disk_full"))).toBe("recovery_restore_fail_disk_full");
		expect(recoveryRestoreFailureKey(refused(422, "staging_failed", "access_denied"))).toBe(
			"recovery_restore_fail_access_denied",
		);
		expect(recoveryRestoreFailureKey(refused(422, "staging_failed", "file_locked"))).toBe(
			"recovery_restore_fail_file_locked",
		);
	});

	test("the remote gate's 403 maps to recovery_remote_body, whatever the code says", () => {
		expect(recoveryRestoreFailureKey(refused(403, null))).toBe("recovery_remote_body");
		expect(recoveryRestoreFailureKey(refused(403, "corrupt_archive"))).toBe("recovery_remote_body");
	});

	// SU-12/B item 2: the two rows added before the remote gate's 403 row.
	test("no answer at all (status null) maps to recovery_restore_fail_no_answer", () => {
		// A thrown fetch, or the request schema refusing the name before any
		// fetch (a listed archive's name is a non-empty file name, so the
		// dialog cannot reach that) — one row for "the application did not
		// answer", whatever the rest of the refusal carries.
		expect(recoveryRestoreFailureKey(refused(null, null, null))).toBe("recovery_restore_fail_no_answer");
		expect(recoveryRestoreFailureKey(refused(null, "staging_in_progress", "disk_full"))).toBe(
			"recovery_restore_fail_no_answer",
		);
	});

	test("a local 403 token_mismatch maps to recovery_restore_fail_stale_page (this machine, an outdated page)", () => {
		expect(recoveryRestoreFailureKey(refused(403, "token_mismatch"))).toBe("recovery_restore_fail_stale_page");
	});

	test("any other named code falls back to recovery_failed_body", () => {
		for (const code of ["invalid_archive_name", "unsupported_restore_mode", "unknown_upload", "invalid_staging_path"]) {
			expect(recoveryRestoreFailureKey(refused(422, code))).toBe("recovery_failed_body");
		}
		// A code this build does not know.
		expect(recoveryRestoreFailureKey(refused(422, "some_future_code"))).toBe("recovery_failed_body");
	});

	test("staging_failed with any other cause falls back to recovery_failed_body", () => {
		expect(recoveryRestoreFailureKey(refused(422, "staging_failed", "unknown"))).toBe("recovery_failed_body");
		expect(recoveryRestoreFailureKey(refused(422, "staging_failed", "database_damaged"))).toBe("recovery_failed_body");
		expect(recoveryRestoreFailureKey(refused(422, "staging_failed", null))).toBe("recovery_failed_body");
	});

	test("a bare refusal without a code falls back to recovery_failed_body", () => {
		expect(recoveryRestoreFailureKey(refused(400, null))).toBe("recovery_failed_body");
		expect(recoveryRestoreFailureKey(refused(500, null))).toBe("recovery_failed_body");
		// (A status of null no longer lands here — SU-12/B item 2 moved that
		// input to the no-answer row above; the answered-but-unknown refusals
		// still take the fallback.)
	});
});
