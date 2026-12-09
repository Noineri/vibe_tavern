/**
 * One bounded await for the exit paths (SU-12/A2, the supervisor's
 * hardening): a teardown that never resolves must not hold the process's
 * exit — the screen says the application will close, and it must. Both exit
 * paths use it (the updater's `shutdownAfterUpdate`, the signal-driven
 * `gracefulShutdown`); each module that owns a step names its own deadline
 * constant, injectable per call for the tests.
 *
 * The loser of the race stays pending forever — the exit continues past the
 * deadline, which is the point. The deadline fires as a rejection of the
 * named error class, so a step's OWN failure stays distinguishable from a
 * step that simply never resolved.
 */

/** The rejection a step's deadline fires with: names the step and the bound. */
export class StepDeadlineExceeded extends Error {
	constructor(
		readonly step: string,
		readonly deadlineMs: number,
	) {
		super(`${step} exceeded its ${deadlineMs} ms deadline — continuing the exit.`);
		this.name = "StepDeadlineExceeded";
	}
}

/**
 * Await `run()` bounded by `deadlineMs`. Resolves with the step's own value
 * when it settles in time; rejects with {@link StepDeadlineExceeded} when the
 * bound passes first (the step's own rejection propagates unchanged). The
 * timer is cleared on either outcome.
 */
export async function awaitWithDeadline<T>(step: string, deadlineMs: number, run: () => T | Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			Promise.resolve(run()),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new StepDeadlineExceeded(step, deadlineMs)), deadlineMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
