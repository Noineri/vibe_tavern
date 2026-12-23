/**
 * RV-6 — the restore hold (restore-hold.ts): the ONE idle/preparing/staged
 * state behind `runUnderRestoreHold`. Pinned here at the domain seam:
 * `preparing` answers a second concurrent staging with the kept
 * `staging_in_progress` Conflict; a COMPLETED staging leaves the hold
 * `staged`, and a staging attempted then is refused with a reason of its
 * own (`restore_already_staged`) — the pending marker on disk is the first
 * restore's intent, never silently superseded inside the exit grace; a
 * FAILED staging releases the hold to `idle` at once (the server keeps
 * serving so the user can pick another archive — the BR-6 contract); and
 * the staged hold lifts BY ITSELF after the exit grace plus the lift
 * margin — the fake-timer pin, never a bare sleep: an exit that did not
 * happen must not leave the owner with a Vibe Tavern that refuses
 * everything, and the marker on disk is then what the next staging
 * supersedes exactly as before.
 *
 * The hold is process-global on purpose (one install, one stager per
 * process), so every test resets it before and after — the same discipline
 * as a registry reset; without it a later file in the shared api-suite
 * process would find the hold still `staged` from a staging that completed
 * milliseconds before.
 */
import { describe, expect, it, beforeEach, afterEach, afterAll, jest } from "bun:test";
import { DomainError } from "../src/shared/errors.js";
import {
	RESTORE_EXIT_GRACE_MS,
	RESTORE_HOLD_LIFT_MARGIN_MS,
	__resetRestoreHoldForTests,
	beginRestoreApply,
	beginRestorePreparation,
	endRestoreApply,
	getRestoreHold,
} from "../src/domain/backup/restore-hold.js";
import { runUnderRestoreHold } from "../src/domain/backup/restore-service.js";

beforeEach(() => {
	__resetRestoreHoldForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
});

function refusalOf(error: unknown): DomainError {
	expect(error).toBeInstanceOf(DomainError);
	return error as DomainError;
}

describe("runUnderRestoreHold — the ONE hold behind every stager (RV-6)", () => {
	it("runs a staging on an idle hold and leaves it staged when the staging completes", async () => {
		expect(getRestoreHold()).toBe("idle");
		const answer = await runUnderRestoreHold(async () => "staged-result");
		expect(answer).toBe("staged-result");
		expect(getRestoreHold()).toBe("staged");
	});

	it("answers a second concurrent staging with the kept staging_in_progress conflict", async () => {
		let release: () => void = () => {};
		const parked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const inFlight = runUnderRestoreHold(async (): Promise<string> => {
			await parked;
			return "first";
		});
		// The check-and-set runs before the first await, so a second call in
		// the same tick deterministically sees `preparing`.
		expect(getRestoreHold()).toBe("preparing");
		let refusal: unknown = null;
		try {
			await runUnderRestoreHold(async () => "second");
		} catch (error) {
			refusal = error;
		}
		const named = refusalOf(refusal);
		expect(named.kind).toBe("Conflict");
		expect(named.details?.reason).toBe("staging_in_progress");

		release();
		expect(await inFlight).toBe("first");
		expect(getRestoreHold()).toBe("staged");
	});

	it("answers a staging after a COMPLETED one with a reason of its own — restore_already_staged", async () => {
		await runUnderRestoreHold(async () => "first");
		expect(getRestoreHold()).toBe("staged");
		let refusal: unknown = null;
		try {
			await runUnderRestoreHold(async () => "second");
		} catch (error) {
			refusal = error;
		}
		const named = refusalOf(refusal);
		expect(named.kind).toBe("Conflict");
		expect(named.details?.reason).toBe("restore_already_staged");
		// And the refused attempt changed nothing: the first restore's intent
		// still holds.
		expect(getRestoreHold()).toBe("staged");
	});

	it("releases the hold to idle when a staging fails — the retry is accepted", async () => {
		let refusal: unknown = null;
		try {
			await runUnderRestoreHold(async () => {
				throw new Error("the staging failed");
			});
		} catch (error) {
			refusal = error;
		}
		expect((refusal as Error).message).toBe("the staging failed");
		expect(getRestoreHold()).toBe("idle");
		// The BR-6 contract: a failed staging keeps the server serving so the
		// user can pick another archive — the next staging is accepted.
		expect(await runUnderRestoreHold(async () => "retry")).toBe("retry");
	});

	it("lifts a staged hold by itself after the exit grace plus the margin — never earlier (fake timers)", async () => {
		jest.useRealTimers();
		jest.useFakeTimers();
		try {
			await runUnderRestoreHold(async () => "completed");
			expect(getRestoreHold()).toBe("staged");

			// One millisecond before the lift window ends, the hold still
			// protects the staged restore...
			jest.advanceTimersByTime(RESTORE_EXIT_GRACE_MS + RESTORE_HOLD_LIFT_MARGIN_MS - 1);
			expect(getRestoreHold()).toBe("staged");

			// ...and at the window's end it lifts by itself: an exit that did not
			// happen must not leave the owner with a Vibe Tavern that
			// refuses everything.
			jest.advanceTimersByTime(1);
			expect(getRestoreHold()).toBe("idle");

			// The next staging is accepted and supersedes the marker on disk —
			// the ordinary "last intent wins" path.
			expect(await runUnderRestoreHold(async () => "after-lift")).toBe("after-lift");
		} finally {
			jest.useRealTimers();
		}
	});
});

describe("the applying hold (BR-13) — a live merge owns the state between its begin and its finally", () => {
	it("moves preparing → applying → idle through the merge's two transitions", () => {
		beginRestorePreparation();
		expect(getRestoreHold()).toBe("preparing");
		// The merge's apply step enters `applying` when the merge is about to
		// write into the live database...
		beginRestoreApply();
		expect(getRestoreHold()).toBe("applying");
		// ...and its finally leaves it, either way the merge ended — nothing
		// may sit in `applying` after the finally.
		endRestoreApply();
		expect(getRestoreHold()).toBe("idle");
	});

	it("answers a staging asked for during an apply with the kept staging_in_progress conflict", async () => {
		beginRestorePreparation();
		beginRestoreApply();
		let refusal: unknown = null;
		try {
			await runUnderRestoreHold(async () => "during-apply");
		} catch (error) {
			refusal = error;
		}
		const named = refusalOf(refusal);
		expect(named.kind).toBe("Conflict");
		expect(named.details?.reason).toBe("staging_in_progress");
		// And the refused attempt changed nothing: the apply still owns the hold.
		expect(getRestoreHold()).toBe("applying");
	});

	it("releases the hold either way — after the finally a staging is accepted again", async () => {
		beginRestorePreparation();
		beginRestoreApply();
		endRestoreApply();
		expect(getRestoreHold()).toBe("idle");
		expect(await runUnderRestoreHold(async () => "after-apply")).toBe("after-apply");
		expect(getRestoreHold()).toBe("staged");
	});
});
