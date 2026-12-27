/**
 * DS-12's composition tail — the VIBE_TAVERN_DATA_DIR override's provenance
 * detector (`server/data-directory/override-provenance.ts`) over injected
 * seams: the real registry and the real environment are never touched (the
 * probes are test doubles; the platform is an injected answer), and the
 * blank-override verdict rides location-policy's ONE
 * `overrideOrUndefined`.
 *
 * Pinned here: unset and blank answer null; the user hive wins when its
 * stored value equals the inherited one; the machine hive answers only
 * when the user hive does not hold the inherited value; a stale stored
 * value (or a probe that cannot tell) demotes to `launcher`; non-win32
 * never probes and answers `launcher`; the user hive is consulted before
 * the machine one; and the production entry memoizes once per process.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	__resetOverrideProvenanceForTests,
	detectOverrideSource,
	resolveOverrideSource,
	type OverrideProvenanceSeams,
	type OverrideRegistryScope,
} from "../src/server/data-directory/override-provenance.js";

interface ProbeLog {
	/** The scopes the probes were asked for, in ask order. */
	readonly calls: OverrideRegistryScope[];
}

/** A probe table: each scope's stored value (null = not stored), recording
 *  every ask. A scope asked twice proves a wasted probe. */
function probeTable(values: Partial<Record<OverrideRegistryScope, string | null>>): {
	seam: (scope: OverrideRegistryScope) => Promise<string | null>;
	log: ProbeLog;
} {
	const calls: OverrideRegistryScope[] = [];
	return {
		log: { calls },
		seam: async (scope) => {
			calls.push(scope);
			const value = values[scope];
			return value === undefined ? null : value;
		},
	};
}

function seams(overrides: Partial<OverrideProvenanceSeams>): OverrideProvenanceSeams {
	return {
		platform: "win32",
		rawOverride: OVERRIDE_VALUE,
		probeRegistryValue: async () => null,
		...overrides,
	};
}

/** The override's value the fixtures share — COMPUTED (the hygiene guard
 *  allows derived paths only), and never touched on disk: the seams are
 *  test doubles, the value is compared, not resolved. */
const OVERRIDE_VALUE = join(tmpdir(), "vt-override-root");
const STALE_VALUE = join(tmpdir(), "vt-override-stale");

describe("the override's provenance (DS-12, corrections item 8)", () => {
	beforeEach(() => __resetOverrideProvenanceForTests());
	afterAll(() => __resetOverrideProvenanceForTests());

	it("an unset variable carries no provenance — null, and no probe runs", async () => {
		const probe = probeTable({ user: OVERRIDE_VALUE });
		const answer = await resolveOverrideSource(seams({ rawOverride: undefined, probeRegistryValue: probe.seam }));
		expect(answer).toBeNull();
		expect(probe.log.calls).toEqual([]);
	});

	it("a blank or whitespace-only override is unset — the policy's ONE verdict, no probe runs", async () => {
		for (const blank of ["", "   ", "\t"]) {
			const probe = probeTable({ user: OVERRIDE_VALUE });
			const answer = await resolveOverrideSource(seams({ rawOverride: blank, probeRegistryValue: probe.seam }));
			expect(answer).toBeNull();
			expect(probe.log.calls).toEqual([]);
		}
	});

	it("the user hive holding the inherited value answers user-env", async () => {
		const probe = probeTable({ user: OVERRIDE_VALUE });
		const answer = await resolveOverrideSource(seams({ probeRegistryValue: probe.seam }));
		expect(answer).toBe("user-env");
		expect(probe.log.calls).toEqual(["user"]);
	});

	it("the machine hive answers only when the user hive does not hold the inherited value", async () => {
		const probe = probeTable({ machine: OVERRIDE_VALUE });
		const answer = await resolveOverrideSource(seams({ probeRegistryValue: probe.seam }));
		expect(answer).toBe("machine-env");
		expect(probe.log.calls).toEqual(["user", "machine"]);
	});

	it("a stale stored value is not the provenance — neither hive answers launcher", async () => {
		const probe = probeTable({ user: STALE_VALUE, machine: STALE_VALUE });
		const answer = await resolveOverrideSource(seams({ probeRegistryValue: probe.seam }));
		expect(answer).toBe("launcher");
	});

	it("a probe that cannot tell (null) moves to the next candidate — the honest end is launcher", async () => {
		const probe = probeTable({ machine: OVERRIDE_VALUE });
		const answer = await resolveOverrideSource(seams({ probeRegistryValue: probe.seam }));
		// The user probe answered null; the machine probe confirmed.
		expect(answer).toBe("machine-env");

		const silent = probeTable({});
		expect(await resolveOverrideSource(seams({ probeRegistryValue: silent.seam }))).toBe("launcher");
	});

	it("a whitespace difference between the stored and inherited value never demotes a provenance", async () => {
		const probe = probeTable({ user: ` ${OVERRIDE_VALUE} ` });
		expect(await resolveOverrideSource(seams({ rawOverride: `${OVERRIDE_VALUE} `, probeRegistryValue: probe.seam }))).toBe("user-env");
	});

	it("non-win32 with the variable set answers launcher — and never probes", async () => {
		const probe = probeTable({ user: OVERRIDE_VALUE });
		const answer = await resolveOverrideSource(seams({ platform: "linux", probeRegistryValue: probe.seam }));
		expect(answer).toBe("launcher");
		expect(probe.log.calls).toEqual([]);
	});

	it("the production entry memoizes once per process — the second call reads the memo, no second probe", async () => {
		const probe = probeTable({ user: OVERRIDE_VALUE });
		const first = await detectOverrideSource(seams({ probeRegistryValue: probe.seam }));
		expect(first).toBe("user-env");
		expect(probe.log.calls).toEqual(["user"]);
		const second = await detectOverrideSource(seams({ probeRegistryValue: probeTable({}).seam }));
		expect(second).toBe("user-env");
		expect(probe.log.calls).toEqual(["user"]);
	});
});
