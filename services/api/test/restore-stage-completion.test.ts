/**
 * BR-13 (the staging gate's completion): `runStagingExclusive` knows a run
 * that finishes WITHOUT staging. The replace's default completion leaves
 * the hold `staged` with the lift timer armed (pinned through the fake
 * timers: the hold lifts when the window passes); the `applied` completion
 * — the live merge's — leaves the hold as the run left it (`preparing`
 * right after the run resolves, no lift timer armed: the whole lift window
 * passes and nothing lifts), and the merge's own release
 * (`endRestoreApply`) is what returns the hold to `idle`. A failed run
 * releases the hold to `idle` either way.
 *
 * The hold is process-global on purpose (one install, one stager per
 * process), so every test resets it before and after — the same discipline
 * as a registry reset (restore-hold.test.ts).
 */
import { describe, expect, it, beforeEach, afterEach, afterAll, jest } from "bun:test";
import {
	RESTORE_EXIT_GRACE_MS,
	RESTORE_HOLD_LIFT_MARGIN_MS,
	__resetRestoreHoldForTests,
	endRestoreApply,
	getRestoreHold,
} from "../src/domain/backup/restore-hold.js";
import { runStagingExclusive } from "../src/domain/backup/restore-service.js";

beforeEach(() => {
	__resetRestoreHoldForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
});

describe("runStagingExclusive's completion — the gate knows a run that finishes without staging (BR-13)", () => {
	it("the applied completion leaves the hold preparing right after the run resolves — no staged set, no lift timer — and the caller's release returns it to idle", async () => {
		jest.useRealTimers();
		jest.useFakeTimers();
		try {
			const answer = await runStagingExclusive(async () => "x", "applied");
			expect(answer).toBe("x");
			// Right after the run resolves the hold is still `preparing` — the
			// gate completed it as `applied`: no `staged` set.
			expect(getRestoreHold()).toBe("preparing");
			// No lift timer was armed: the whole staged-hold lift window passes
			// and nothing lifts — the hold waits for the caller's own release.
			jest.advanceTimersByTime(RESTORE_EXIT_GRACE_MS + RESTORE_HOLD_LIFT_MARGIN_MS);
			expect(getRestoreHold()).toBe("preparing");
			// The live merge's own release (the finally's endRestoreApply) is
			// what returns the hold to `idle`.
			endRestoreApply();
			expect(getRestoreHold()).toBe("idle");
		} finally {
			jest.useRealTimers();
		}
	});

	it("the default completion still leaves the hold staged with the lift timer armed — the replace's path is unchanged", async () => {
		jest.useRealTimers();
		jest.useFakeTimers();
		try {
			const answer = await runStagingExclusive(async () => "staged-result");
			expect(answer).toBe("staged-result");
			expect(getRestoreHold()).toBe("staged");
			// The lift timer is armed: the hold lifts by itself at the window's
			// end (restore-hold.test.ts pins the window's exact bounds).
			jest.advanceTimersByTime(RESTORE_EXIT_GRACE_MS + RESTORE_HOLD_LIFT_MARGIN_MS);
			expect(getRestoreHold()).toBe("idle");
		} finally {
			jest.useRealTimers();
		}
	});

	it("a failed run releases the hold to idle under the applied completion too — the error path is unchanged", async () => {
		let caught: unknown = null;
		try {
			await runStagingExclusive(
				async () => {
					throw new Error("the run failed");
				},
				"applied",
			);
		} catch (error) {
			caught = error;
		}
		expect((caught as Error).message).toBe("the run failed");
		expect(getRestoreHold()).toBe("idle");
	});
});
