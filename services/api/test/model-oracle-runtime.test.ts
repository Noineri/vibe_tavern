/**
 * MCE-2e pins — the model-oracle runtime seam
 * (MODEL_CAPABILITY_ORACLE_REPORT, unit 8: "one enrichment service across
 * discovery paths").
 *
 * Boundary under test: the process-wide binding the enrichment service reads
 * catalog facts from. The UNBOUND default answers every lookup with
 * `undefined` — pure static/vendor enrichment, never a data-root guess and
 * never network I/O (the real mirror-backed runtime is bound by MCE-2f's
 * runtime-owned service; until then every discovery path compiles and
 * behaves sanely on static/vendor facts alone).
 *
 * `bind` installs a runtime and refuses to shadow a different bound runtime
 * (the seam must REPLACE the enrichment path, not add a parallel catalog
 * cache); `replace` swaps the active binding; `reset` restores the unbound
 * default. The module binding is restored after every test so later files
 * in the shared api test process see the unbound default.
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";

import {
	bindModelOracleRuntime,
	getModelOracleRuntime,
	replaceModelOracleRuntime,
	resetModelOracleRuntime,
	type ModelOracleRuntime,
} from "../src/domain/providers/model-oracle-runtime.js";
import type { ModelCatalogEntry } from "../src/domain/providers/model-catalog-parser.js";

afterEach(() => {
	resetModelOracleRuntime();
});

afterAll(() => {
	resetModelOracleRuntime();
});

/** A runtime double answering lookups from a fixed set of known ids. */
function entryRuntime(ids: readonly string[]): { runtime: ModelOracleRuntime; lookups: () => number } {
	let count = 0;
	const known = new Set(ids);
	const runtime: ModelOracleRuntime = {
		findCatalogEntry: (modelId) => {
			count += 1;
			const entry: ModelCatalogEntry | undefined = known.has(modelId) ? { id: modelId } : undefined;
			return entry;
		},
	};
	return { runtime, lookups: () => count };
}

describe("model-oracle runtime seam", () => {
	test("the unbound default answers every catalog lookup with undefined", () => {
		const runtime = getModelOracleRuntime();
		expect(runtime.findCatalogEntry("owner/model")).toBeUndefined();
		expect(runtime.findCatalogEntry("model", "owner")).toBeUndefined();
	});

	test("bind installs the runtime the enrichment lookups delegate to", () => {
		const { runtime, lookups } = entryRuntime(["owner/model"]);
		bindModelOracleRuntime(runtime);
		expect(getModelOracleRuntime()).toBe(runtime);
		expect(getModelOracleRuntime().findCatalogEntry("owner/model")).toEqual({ id: "owner/model" });
		expect(getModelOracleRuntime().findCatalogEntry("owner/other")).toBeUndefined();
		expect(lookups()).toBe(2);
	});

	test("binding a different runtime while one is bound throws instead of shadowing", () => {
		const first = entryRuntime(["owner/a"]).runtime;
		const second = entryRuntime(["owner/b"]).runtime;
		bindModelOracleRuntime(first);
		expect(() => bindModelOracleRuntime(second)).toThrow(/already bound/);
		expect(getModelOracleRuntime()).toBe(first);
	});

	test("binding the already-bound runtime is idempotent", () => {
		const { runtime } = entryRuntime(["owner/a"]);
		bindModelOracleRuntime(runtime);
		expect(() => bindModelOracleRuntime(runtime)).not.toThrow();
		expect(getModelOracleRuntime()).toBe(runtime);
	});

	test("replace swaps the active runtime even while one is bound", () => {
		const first = entryRuntime(["owner/a"]).runtime;
		const second = entryRuntime(["owner/b"]).runtime;
		bindModelOracleRuntime(first);
		replaceModelOracleRuntime(second);
		expect(getModelOracleRuntime()).toBe(second);
		expect(getModelOracleRuntime().findCatalogEntry("owner/b")).toEqual({ id: "owner/b" });
	});

	test("reset restores the unbound default and allows a fresh bind", () => {
		const { runtime } = entryRuntime(["owner/a"]);
		bindModelOracleRuntime(runtime);
		resetModelOracleRuntime();
		expect(getModelOracleRuntime().findCatalogEntry("owner/a")).toBeUndefined();
		const next = entryRuntime(["owner/c"]).runtime;
		expect(() => bindModelOracleRuntime(next)).not.toThrow();
		expect(getModelOracleRuntime().findCatalogEntry("owner/c")).toEqual({ id: "owner/c" });
	});
});
