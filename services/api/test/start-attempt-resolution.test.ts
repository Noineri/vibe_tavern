/**
 * DS-4b — the start attempt's re-resolution decision (server/
 * start-attempt-resolution.ts), EXECUTED. The fresh boot must resolve its
 * location once: the entry's first resolution IS the start attempt's first,
 * so the decision answers undefined for a healthy boot's first attempt — a
 * re-resolve there saw the selection record the first-use transaction had
 * just written, answered an active location, and the availability probe
 * refused the boot's own initialization before the store open created the
 * database. The retry still re-resolves (reconnect the drive, press Retry),
 * a refused boot re-resolves on its first attempt too (its config carries no
 * resolution — the entry's own threw), and a boot without a resolver stands
 * as given. The wiring's shape around this decision is pinned in
 * recovery-wiring.test.ts.
 */
import { describe, expect, it } from "bun:test";
import { reResolverForAttempt } from "../src/server/start-attempt-resolution.js";
import type { RuntimeBootPaths } from "../src/server/server-runtime-config.js";

/** The threaded resolver the decision hands back — never CALLED by the
 *  decision (it only decides); a call fails loudly instead of passing. */
const resolveBoot = (): Promise<RuntimeBootPaths> =>
	Promise.reject(new Error("the re-resolution decision must never call the resolver"));

describe("reResolverForAttempt — the start attempt's re-resolution decision (DS-4b)", () => {
	it("the FIRST attempt of a healthy boot does not re-resolve — the entry's first resolution IS the config as passed", () => {
		expect(reResolverForAttempt({ resolveBoot }, true)).toBeUndefined();
	});

	it("a RETRY re-resolves through the threaded resolveBoot — reconnect the drive, press Retry", () => {
		expect(reResolverForAttempt({ resolveBoot }, false)).toBe(resolveBoot);
	});

	it("a REFUSED boot re-resolves on its first attempt too — its config carries no resolution (the entry's own threw); the re-thrown refusal keeps the attempt creating nothing", () => {
		const refused = { resolveBoot, refusedBootChannelDefault: "stub-channel-default" };
		expect(reResolverForAttempt(refused, true)).toBe(resolveBoot);
		expect(reResolverForAttempt(refused, false)).toBe(resolveBoot);
	});

	it("no resolver — the passed config stands as given at every attempt (prod-server, the unmanaged modes)", () => {
		expect(reResolverForAttempt({}, true)).toBeUndefined();
		expect(reResolverForAttempt({}, false)).toBeUndefined();
	});
});
