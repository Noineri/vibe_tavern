/**
 * The dev server's start-failure helpers (SU-12/A2) — extracted from
 * dev-server.ts so the two decisions are executable by tests WITHOUT
 * importing it (the dev server binds its port and spawns the browser at
 * module load). An extraction, never a restructure of the start:
 * `runStartAttempt` keeps its shape and calls these where its catch logged
 * and answered inline before.
 *
 * The module imports NOTHING from the API barrel on purpose: the recovery
 * line arrives pre-formatted from the call site (dev-server.ts already owns
 * `formatRecoveryModeLine`), because a barrel import here would drag the
 * whole services/api source graph into apps/web's typecheck program (whose
 * DOM lib resolves the stream globals differently) — measured as two phantom
 * mirror errors in the test-type gate.
 *
 * (a) The ORIGINAL error reaches the console with its stack BEFORE the
 *     recovery line — the same shape the packaged server's catch logs
 *     (`${tag} Initialization failed:` with the error) — so a failed dev
 *     start can be diagnosed without opening the recovery state.
 * (b) When even the recovery app cannot be built, the fallback answers a
 *     GENERIC plain-text 500 that carries NO error text and `Cache-Control:
 *     no-store`. The dev listener is bound to all interfaces, so the raw
 *     error message must never be echoed to the wire; the error stays in the
 *     console, where the developer is already looking.
 */

/** (a) Log the failed start: the original error object (stack included)
 *  first, then the ONE recovery-mode line. The prefix mirrors the packaged
 *  server's catch, named for this server's mode tag. */
export function logFailedApiStart(error: unknown, recoveryLine: string): void {
	console.error("[dev] API initialization failed:", error);
	console.error(recoveryLine);
}

const FAILED_START_FALLBACK_MESSAGE = "API initialization failed — check the dev server console for error details.";

/** (b) The fallback answer when the recovery app itself failed to build: a
 *  generic plain-text 500, no error text, never cached. */
export function failedStartFallbackResponse(): Response {
	return new Response(FAILED_START_FALLBACK_MESSAGE, {
		status: 500,
		headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
	});
}
