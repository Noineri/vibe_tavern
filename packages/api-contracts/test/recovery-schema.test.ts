import { describe, expect, test } from "bun:test";

import { RECOVERY_ARCHIVE_NAME_MAX_LENGTH, recoveryRestoreRequestSchema } from "../src/index.js";

// SU-11/B2: the recovery restore's request contract. The body names WHICH
// archive already in `backups/` to stage — a non-empty, bounded file NAME.
// The exact name shape (a .vtbackup file directly in backups/, no separators,
// no temp files) is the staging layer's named `invalid_archive_name` gate —
// the two-layer precedent of the backup restore's mode literal.

const VALID_NAME = "auto-2026-12-01T00-00-00-000Z.vtbackup";

describe("recovery restore request schema (SU-11/B2)", () => {
	test("parses a plain archive name", () => {
		expect(recoveryRestoreRequestSchema.parse({ name: VALID_NAME })).toEqual({ name: VALID_NAME });
	});

	test("refuses an empty name", () => {
		expect(recoveryRestoreRequestSchema.safeParse({ name: "" }).success).toBe(false);
	});

	test(`refuses a name longer than ${RECOVERY_ARCHIVE_NAME_MAX_LENGTH} characters`, () => {
		expect(recoveryRestoreRequestSchema.safeParse({ name: "a".repeat(RECOVERY_ARCHIVE_NAME_MAX_LENGTH + 1) }).success).toBe(false);
		expect(recoveryRestoreRequestSchema.safeParse({ name: "a".repeat(RECOVERY_ARCHIVE_NAME_MAX_LENGTH) }).success).toBe(true);
	});

	test("refuses a non-string name and a missing name", () => {
		expect(recoveryRestoreRequestSchema.safeParse({ name: 42 }).success).toBe(false);
		expect(recoveryRestoreRequestSchema.safeParse({}).success).toBe(false);
	});

	test("is strict: any key beyond name is a client bug", () => {
		expect(recoveryRestoreRequestSchema.safeParse({ name: VALID_NAME, mode: "replace" }).success).toBe(false);
	});

	test("admits a path-bearing name — the staging layer's invalid_archive_name gate owns the shape", () => {
		expect(recoveryRestoreRequestSchema.safeParse({ name: "../escape.vtbackup" }).success).toBe(true);
	});
});
