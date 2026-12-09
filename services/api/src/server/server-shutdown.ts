/**
 * The signal-driven graceful shutdown (extracted from server-runtime.ts at
 * SU-11/B3 for the arch-gate's line cap — the server-port.ts / server-launch.ts
 * precedent: extraction, never compression; the retry wiring pushed the file
 * over the cap).
 *
 * Registered early so Ctrl+C works even during init, including in recovery
 * mode (the process stays alive there; Ctrl+C still exits cleanly). The guard
 * makes signal-driven shutdown idempotent: a second SIGINT/SIGTERM while the
 * first cleanup is still in flight cannot launch overlapping teardown or a
 * duplicate exit.
 */

import { closeAllSocksBridges } from "../domain/providers/socks-bridge.js";
import { awaitWithDeadline, StepDeadlineExceeded } from "../shared/step-deadline.js";
import { runRuntimeTeardowns } from "./runtime-shutdown.js";

/**
 * The bound for EACH awaited shutdown step (SU-12/A2, the supervisor's
 * hardening — around ten seconds, like the updater's): a hanging teardown
 * must not hold the exit — the screen says the application will close, and
 * it must. Injectable per call through {@link GracefulShutdownOptions}.
 */
export const SHUTDOWN_STEP_DEADLINE_MS = 10_000;

export interface GracefulShutdownOptions {
	/** Overrides {@link SHUTDOWN_STEP_DEADLINE_MS} — for the tests. */
	readonly deadlineMs?: number;
	/** Overrides `process.exit` — for the tests, which cannot exercise the
	 *  real exit in-process. */
	readonly exit?: (code: number) => void;
}

/**
 * Graceful shutdown: stop the HTTP server and close every SOCKS5 bridge before
 * exiting. Bridges bind loopback ports that should not linger across a rapid
 * restart; awaiting their close makes the teardown deterministic. Called on the
 * signal path; the updater path goes through the async runtime-shutdown hook.
 * The thrown/aggregate bridge error is credential-free, so logging it is safe.
 *
 * Each AWAITED step — the runtime teardowns, the SOCKS-bridge cleanup — is
 * bounded by {@link SHUTDOWN_STEP_DEADLINE_MS} (SU-12/A2): when a step
 * exceeds the bound, one log line names it and the exit continues. The order
 * of the steps does not change. Exported for the tests (they inject the exit;
 * the real `process.exit` cannot be exercised in-process).
 */
export async function gracefulShutdown(server: Bun.Server<undefined>, tag: string, options: GracefulShutdownOptions = {}): Promise<void> {
	const exit = options.exit ?? ((code: number) => process.exit(code));
	const deadlineMs = options.deadlineMs ?? SHUTDOWN_STEP_DEADLINE_MS;
	server.stop(true);
	try {
		await awaitWithDeadline("the runtime teardowns", deadlineMs, runRuntimeTeardowns);
	} catch (err) {
		if (err instanceof StepDeadlineExceeded) {
			console.warn(`${tag} ${err.message}`);
		} else {
			throw err;
		}
	}
	try {
		await awaitWithDeadline("the SOCKS-bridge cleanup", deadlineMs, closeAllSocksBridges);
	} catch (err) {
		if (err instanceof StepDeadlineExceeded) {
			console.warn(`${tag} ${err.message}`);
		} else {
			console.error(`${tag} Error closing SOCKS5 bridges during shutdown:`, err);
		}
	}
	exit(0);
}

/** Register the signal handlers (default: SIGINT, SIGTERM) on the bound server. */
export function registerShutdownSignalHandlers(
	server: Bun.Server<undefined>,
	tag: string,
	signals: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"],
): void {
	let isShuttingDown = false;
	const handleShutdownSignal = (signal: string): void => {
		console.log(`\n${tag} Received ${signal}, shutting down...`);
		if (isShuttingDown) return;
		isShuttingDown = true;
		void gracefulShutdown(server, tag);
	};
	for (const signal of signals) {
		process.on(signal, () => handleShutdownSignal(signal));
	}
}
