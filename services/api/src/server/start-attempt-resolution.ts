/**
 * The start attempt's re-resolution decision (DS-4b of the data-directory
 * switch plan) — extracted from server-runtime.ts by the same unit, when the
 * decision's contract pushed that file past its 800-line arch-gate cap
 * (extraction, never compression — the same remedy the one-time data passes'
 * startup-data-migrations.ts and the data location's startup-data-location.ts
 * extractions took before it).
 *
 * DS-8's retryable resolution, with DS-4b's correction: the managed entry
 * points (standalone-server.ts, npm-server.ts) resolve ONCE before
 * startServerRuntime and thread the answer into the config — the entry
 * point's ONE mapping of a fresh `resolveStandalonePaths` answer into the
 * config fields the resolution owns. That first resolution IS the first
 * attempt's resolution; the attempt must NOT resolve again. Re-resolving on
 * the first attempt resolved a fresh boot twice, and the second resolution
 * saw the selection record the first-use transaction had just completed,
 * answered an active location, and `probeLibraryAvailability`
 * (startup-data-location.ts) refused — "the library's database is not there
 * now" — before the store open created the database: the pass's
 * just-initialized exemption (`activeLocation === undefined`, the answer a
 * fresh initialization's own resolution carries) is unreachable for that
 * second resolution.
 *
 * So the answer is the threaded resolver only for:
 *   - a RETRY — the recovery app's retry genuinely re-resolves (reconnect
 *     the drive, press Retry): a typed location refusal the re-resolution
 *     throws goes into the attempt's catch and becomes the named recovery
 *     state; a successful re-resolution continues from its fresh answer —
 *     the resolution is idempotent (a completed record opens; a staged
 *     switch applies once), and the recovery actions follow the config the
 *     attempt actually used.
 *   - a REFUSED boot's FIRST attempt — the entry point's own resolution
 *     threw (DataRootUnresolvedError / DataLocationRefusedError), so the
 *     config carries no resolution to run on: its dataDir is the refused
 *     state's placeholder, and the re-resolution is what throws the same
 *     refusal before the attempt's first mkdir, keeping the attempt
 *     creating nothing and serving the named state. The refused boot is
 *     marked by `refusedBootChannelDefault` — the field belongs to the
 *     refused-boot config alone (server-runtime-config.ts's contract; both
 *     entries' refused arms thread it, no healthy boot does).
 *
 * A boot without a resolver (prod-server, the unmanaged modes) stands as
 * given at every attempt — the passed config fields are the boot.
 */

import type { RuntimeBootPaths, ServerRuntimeConfig } from "./server-runtime-config.js";

/**
 * The resolver THIS attempt re-resolves through, or undefined when the
 * attempt stands on the config as given: every RETRY re-resolves, and a
 * REFUSED boot's first attempt does too (its config carries no resolution —
 * the entry's own threw); the first attempt of a boot the entry resolved
 * does NOT — the entry's first resolution IS its resolution (DS-4b). The
 * caller flips the attempt flag BEFORE anything can throw: a failed first
 * attempt's retry must still re-resolve.
 */
export function reResolverForAttempt(
	config: Pick<ServerRuntimeConfig, "resolveBoot" | "refusedBootChannelDefault">,
	isFirstAttempt: boolean,
): (() => Promise<RuntimeBootPaths>) | undefined {
	if (config.resolveBoot === undefined) {
		return undefined;
	}
	// A healthy boot's first attempt stands on the entry's first resolution.
	if (isFirstAttempt && config.refusedBootChannelDefault === undefined) {
		return undefined;
	}
	return config.resolveBoot;
}
