import { describe, expect, test } from "bun:test";

import {
	RECOVERY_ARCHIVE_NAME_MAX_LENGTH,
	RECOVERY_TOKEN_HEADER,
	recoveryRestoreRequestSchema,
	recoveryStartupFailureSchema,
	type RecoveryStartupFailure,
} from "../src/index.js";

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

// SU-11/B3: the recovery action token's header is spelled ONCE, in this
// package — the one both the recovery app's gate (services/api) and the
// recovery screen's fetch (the web side, a later unit) import at runtime.
describe("recovery token header (SU-11/B3)", () => {
	test("the header keeps its exact wire name", () => {
		expect(RECOVERY_TOKEN_HEADER).toBe("X-VT-Recovery-Token");
	});
});

// SU-12/A1: the status failure's wire shape as a schema — the store's TRUE
// state (`storeOpened` from the real open, `storeReady` from the open
// completing) and the start's own restore outcome (`restoreAtThisStart`)
// are contract, not convention.
describe("recovery status failure schema (SU-12/A1)", () => {
	const validFailure: RecoveryStartupFailure = {
		stage: "boot",
		storageUpdate: "approved",
		storeOpened: true,
		storeReady: false,
		restorePointPath: "backups/pre-restore-2026-12-08T00-00-00-000Z.vtbackup",
		restoreAtThisStart: { status: "applied", reason: null },
		reason: "seed failed",
		errorName: "Error",
		cause: "unknown",
	};

	test("accepts the full failure shape with both new fields", () => {
		expect(recoveryStartupFailureSchema.parse(validFailure)).toEqual(validFailure);
	});

	test("accepts a refusal shape: null restore point, null restore outcome", () => {
		const refusal: RecoveryStartupFailure = {
			...validFailure,
			stage: "restore-point",
			storageUpdate: "refused",
			storeOpened: false,
			storeReady: false,
			restorePointPath: null,
			restoreAtThisStart: null,
		};
		expect(recoveryStartupFailureSchema.parse(refusal)).toEqual(refusal);
	});

	test("accepts every restore-outcome status with its reason or null", () => {
		for (const status of ["applied", "rolled-back", "failed"] as const) {
			const outcome = recoveryStartupFailureSchema.parse({ ...validFailure, restoreAtThisStart: { status, reason: "swap_failed" } });
			expect(outcome.restoreAtThisStart).toEqual({ status, reason: "swap_failed" });
		}
	});

	test("refuses a missing storeReady or a non-boolean one", () => {
		const { storeReady: _omitted, ...withoutStoreReady } = validFailure;
		expect(recoveryStartupFailureSchema.safeParse(withoutStoreReady).success).toBe(false);
		expect(recoveryStartupFailureSchema.safeParse({ ...validFailure, storeReady: "yes" }).success).toBe(false);
	});

	test("refuses a wrong restoreAtThisStart shape", () => {
		expect(recoveryStartupFailureSchema.safeParse({ ...validFailure, restoreAtThisStart: { status: "applied" } }).success).toBe(false);
		expect(recoveryStartupFailureSchema.safeParse({ ...validFailure, restoreAtThisStart: { status: "maybe", reason: null } }).success).toBe(false);
		expect(recoveryStartupFailureSchema.safeParse({ ...validFailure, restoreAtThisStart: { status: "applied", reason: 42 } }).success).toBe(false);
		expect(recoveryStartupFailureSchema.safeParse({ ...validFailure, restoreAtThisStart: "applied" }).success).toBe(false);
	});

	test("refuses a wrong stage, storageUpdate or cause", () => {
		expect(recoveryStartupFailureSchema.safeParse({ ...validFailure, stage: "halted" }).success).toBe(false);
		expect(recoveryStartupFailureSchema.safeParse({ ...validFailure, storageUpdate: "skipped" }).success).toBe(false);
		expect(recoveryStartupFailureSchema.safeParse({ ...validFailure, cause: "cosmic" }).success).toBe(false);
	});

	test("is strict: any key beyond the failure shape is a wire bug", () => {
		expect(recoveryStartupFailureSchema.safeParse({ ...validFailure, extra: 1 }).success).toBe(false);
		expect(recoveryStartupFailureSchema.safeParse({ ...validFailure, restoreAtThisStart: { status: "applied", reason: null, extra: 1 } }).success).toBe(false);
	});
});
