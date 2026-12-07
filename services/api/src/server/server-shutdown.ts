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
import { runRuntimeTeardowns } from "./runtime-shutdown.js";

/**
 * Graceful shutdown: stop the HTTP server and close every SOCKS5 bridge before
 * exiting. Bridges bind loopback ports that should not linger across a rapid
 * restart; awaiting their close makes the teardown deterministic. Called on the
 * signal path; the updater path goes through the async runtime-shutdown hook.
 * The thrown/aggregate bridge error is credential-free, so logging it is safe.
 */
async function gracefulShutdown(server: Bun.Server<undefined>, tag: string): Promise<void> {
	server.stop(true);
	await runRuntimeTeardowns();
	try {
		await closeAllSocksBridges();
	} catch (err) {
		console.error(`${tag} Error closing SOCKS5 bridges during shutdown:`, err);
	}
	process.exit(0);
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
