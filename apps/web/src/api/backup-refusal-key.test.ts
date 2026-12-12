/**
 * The Data section's refusal-key mapping (BR-10) — one case per table row
 * of `backup-refusal-key.ts` (the recovery-restore-failure-key.test.ts
 * pattern): the upload family, the damaged-archive family, the newer family,
 * the vanished archive, the busy staging, and the fallback for everything
 * this build does not know — a 403 among them since RV-0: the direct-local
 * gate is gone (every backup operation answers every authorized device), so
 * no status is a special sentence any more.
 */

import { describe, expect, test } from "bun:test";
import { backupRefusalKey } from "./backup-refusal-key.js";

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

	test("a vanished archive and a busy staging reuse the recovery sentences", () => {
		expect(backupRefusalKey({ status: 404, code: "archive_not_found" })).toBe("recovery_restore_fail_gone");
		expect(backupRefusalKey({ status: 409, code: "staging_in_progress" })).toBe("recovery_restore_fail_busy");
	});

	test("no answer, no code, unknown codes — and a 403, whose local gate is gone (RV-0) — fall back", () => {
		expect(backupRefusalKey({ status: null, code: null })).toBe("settings_data_restore_fail_generic");
		expect(backupRefusalKey({ status: 500, code: null })).toBe("settings_data_restore_fail_generic");
		expect(backupRefusalKey({ status: 422, code: "invalid_staging_path" })).toBe("settings_data_restore_fail_generic");
		expect(backupRefusalKey({ status: 422, code: "merge_apply_failed" })).toBe("settings_data_restore_fail_generic");
		expect(backupRefusalKey({ status: 403, code: null })).toBe("settings_data_restore_fail_generic");
	});
});
