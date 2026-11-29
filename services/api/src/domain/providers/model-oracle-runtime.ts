/**
 * @module providers/model-oracle-runtime
 *
 * The model-oracle runtime seam — MODEL_CAPABILITY_ORACLE_REPORT unit
 * MCE-2e ("one enrichment service across discovery paths").
 *
 * The enrichment service reads catalog facts through THIS process-wide
 * binding, mirroring the established `setProviderFetchFactory` startup
 * pattern (provider-fetch-factory.ts): a module-level binding installed by
 * the runtime owner and restorable to the unbound default.
 *
 * - The UNBOUND default answers every catalog lookup with `undefined`, so
 *   enrichment degrades to pure static/vendor facts — never a data-root
 *   guess, never a constructed mirror, never network I/O. Before MCE-2f
 *   binds the real owned instance, every discovery path still compiles and
 *   behaves sanely on static-map + vendor-response facts alone.
 * - `bind` installs a runtime and REFUSES to shadow a different bound
 *   runtime: the seam must REPLACE the enrichment path, not add a parallel
 *   shadow catalog (the defect this unit exists to remove). Re-binding the
 *   same instance is idempotent.
 * - `replace` swaps the active binding (runtime takeover, tests).
 * - `reset` restores the unbound default (test isolation).
 *
 * A bound runtime exposes ONLY read-only catalog facts: enrichment never
 * authorizes a fetch — network I/O happens exclusively inside an explicitly
 * authorized mirror refresh (owner decisions 2026-10-06 / 2026-11-29:
 * manual loading only, auto-refresh off by default, no master switch).
 */

import type { ModelCatalogEntry } from "./model-catalog-parser.js";

/** The runtime-owned oracle surface the enrichment service consumes. */
export interface ModelOracleRuntime {
	/**
	 * Look up one model in the shared parsed catalog snapshot using the
	 * parser's matching rules (exact id first, documented owner/suffix
	 * variants). Must never fetch, mutate the snapshot or start a refresh.
	 */
	findCatalogEntry(modelId: string, owner?: string): ModelCatalogEntry | undefined;
}

/** The unbound default: no catalog facts — pure static/vendor enrichment. */
const unboundRuntime: ModelOracleRuntime = {
	findCatalogEntry: () => undefined,
};

let activeRuntime: ModelOracleRuntime = unboundRuntime;

/**
 * Install the model-oracle runtime. Throws when a DIFFERENT runtime is
 * already bound — binding must replace the enrichment path, never add a
 * second catalog source beside it.
 */
export function bindModelOracleRuntime(runtime: ModelOracleRuntime): void {
	if (activeRuntime !== unboundRuntime && activeRuntime !== runtime) {
		throw new Error("Model oracle runtime is already bound; use replaceModelOracleRuntime to take it over.");
	}
	activeRuntime = runtime;
}

/** Swap the active runtime (runtime takeover, test rebinding). */
export function replaceModelOracleRuntime(runtime: ModelOracleRuntime): void {
	activeRuntime = runtime;
}

/** Restore the unbound default (test isolation). */
export function resetModelOracleRuntime(): void {
	activeRuntime = unboundRuntime;
}

/** The active runtime — the unbound default before MCE-2f binds the owned instance. */
export function getModelOracleRuntime(): ModelOracleRuntime {
	return activeRuntime;
}
