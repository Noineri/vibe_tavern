/**
 * The restore preparation's progress seam tests (OF-13): the two fetchers
 * (`fetchRestoreProgress` for the healthy server's
 * `/api/backup/restore/progress`, `fetchRecoveryRestoreProgress` for the
 * recovery app's `/api/recovery/restore/progress`) against what the routes
 * actually serve. Harness: the recovery-api.test.ts mockFetch pattern (fetch
 * restored after each test and after the file — R3), no DB, no env mutation.
 *
 * Pinned here: the route paths and the no-store ask; the guard's
 * field-by-field verdict — a well-formed record passes, a body missing or
 * mistyping any field the displays read is null (a status display, never an
 * error surface), a step-list entry missing or mistyping its state or share
 * is null, a 403 (the recovery app's remote viewer) is null, a 500 is null,
 * a network error is null, and a non-JSON body is null.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import type { RestoreProgressWireResponse } from "@vibe-tavern/api";

const { useDomEnv } = await import("../../test/dom-env.js");
useDomEnv();

let progressApi: typeof import("./restore-progress-api.js");

beforeAll(async () => {
	progressApi = await import("./restore-progress-api.js");
});

const originalFetch = globalThis.fetch;

type FetchImplementation = (
	input: Parameters<typeof fetch>[0],
	init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

function mockFetch(implementation: FetchImplementation): typeof fetch {
	return Object.assign(mock<FetchImplementation>(implementation), {
		preconnect: originalFetch.preconnect,
	});
}

let calls: string[] = [];

const ACTIVE_RECORD: RestoreProgressWireResponse = {
	active: true,
	staged: false,
	operation: "upload",
	mode: "merge",
	phase: "staging",
	elapsedMs: 65_000,
	steps: [
		{ step: "extract", state: "done", repeated: false, share: null },
		{ step: "checks", state: "done", repeated: false, share: null },
		{ step: "database", state: "done", repeated: false, share: null },
		{ step: "merge-analysis", state: "done", repeated: false, share: null },
		{ step: "merge", state: "done", repeated: true, share: null },
		{ step: "restore-point", state: "running", repeated: false, share: { done: 3, total: 40 } },
		{ step: "retention", state: "waiting", repeated: false, share: null },
		{ step: "marker", state: "waiting", repeated: false, share: null },
	],
};

const INACTIVE_RECORD: RestoreProgressWireResponse = {
	active: false,
	staged: false,
	operation: null,
	mode: null,
	phase: null,
	elapsedMs: null,
	steps: [],
};

beforeEach(() => {
	calls = [];
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

afterAll(() => {
	globalThis.fetch = originalFetch;
});

describe("fetchRestoreProgress — the healthy server's progress route", () => {
	it("asks /api/backup/restore/progress with no-store and answers the record", async () => {
		globalThis.fetch = mockFetch(async (input, init) => {
			calls.push(`${String(init?.method ?? "GET")} ${String(input)}`);
			expect(init?.cache).toBe("no-store");
			return Response.json(ACTIVE_RECORD, { headers: { "Cache-Control": "no-store" } });
		});
		const record = await progressApi.fetchRestoreProgress();
		expect(record).toEqual(ACTIVE_RECORD);
		expect(calls).toEqual(["GET /api/backup/restore/progress"]);
	});

	it("answers the inactive record when nothing runs", async () => {
		globalThis.fetch = mockFetch(async () => Response.json(INACTIVE_RECORD));
		expect(await progressApi.fetchRestoreProgress()).toEqual(INACTIVE_RECORD);
	});

	it("a body missing a field the displays read is null — never half a record", async () => {
		for (const broken of [
			// active missing
			{ staged: false, operation: null, mode: null, phase: null, elapsedMs: null, steps: [] },
			// staged mistyped
			{ ...INACTIVE_RECORD, staged: "no" },
			// an unknown operation literal
			{ ...ACTIVE_RECORD, operation: "export" },
			// an unknown mode literal
			{ ...ACTIVE_RECORD, mode: "sync" },
			// an unknown phase literal
			{ ...ACTIVE_RECORD, phase: "finishing" },
			// a string elapsed time
			{ ...ACTIVE_RECORD, elapsedMs: "65" },
			// steps missing
			{ ...ACTIVE_RECORD, steps: undefined },
			// steps not an array
			{ ...ACTIVE_RECORD, steps: "extract" },
			// a step-list entry that is not an object
			{ ...ACTIVE_RECORD, steps: ["extract"] },
			// an entry without a step code
			{ ...ACTIVE_RECORD, steps: [{ state: "running", repeated: false, share: null }] },
			// an entry with an unknown state
			{ ...ACTIVE_RECORD, steps: [{ ...ACTIVE_RECORD.steps[0], state: "skipped" }] },
			// an entry without the repeated boolean
			{ ...ACTIVE_RECORD, steps: [{ step: "extract", state: "running", share: null }] },
			// an entry with a mistyped share
			{ ...ACTIVE_RECORD, steps: [{ step: "extract", state: "running", repeated: false, share: { done: "1", total: 3 } }] },
			// an entry with a share missing its total
			{ ...ACTIVE_RECORD, steps: [{ step: "extract", state: "running", repeated: false, share: { done: 1 } }] },
		]) {
			globalThis.fetch = mockFetch(async () => Response.json(broken));
			expect(await progressApi.fetchRestoreProgress(), JSON.stringify(broken)).toBeNull();
			expect(await progressApi.fetchRecoveryRestoreProgress(), JSON.stringify(broken)).toBeNull();
		}
	});

	it("a non-ok answer, a non-JSON body and a dead connection are null — the status display's null", async () => {
		globalThis.fetch = mockFetch(async (input) => {
			const url = String(input);
			if (url.endsWith("/api/backup/restore/progress")) return new Response("down", { status: 500 });
			return Response.json({ error: { kind: "Forbidden", message: "not local" } }, { status: 403 });
		});
		expect(await progressApi.fetchRestoreProgress()).toBeNull();
		expect(await progressApi.fetchRecoveryRestoreProgress()).toBeNull();

		globalThis.fetch = mockFetch(async () => new Response("<html>the SPA document</html>", { status: 200 }));
		expect(await progressApi.fetchRestoreProgress()).toBeNull();

		globalThis.fetch = mockFetch(async () => {
			throw new TypeError("the process is down");
		});
		expect(await progressApi.fetchRestoreProgress()).toBeNull();
		expect(await progressApi.fetchRecoveryRestoreProgress()).toBeNull();
	});
});

describe("fetchRecoveryRestoreProgress — the recovery app's twin route", () => {
	it("asks /api/recovery/restore/progress", async () => {
		globalThis.fetch = mockFetch(async (input) => {
			calls.push(String(input));
			return Response.json({ ...INACTIVE_RECORD, staged: true });
		});
		const record = await progressApi.fetchRecoveryRestoreProgress();
		expect(record).toEqual({ ...INACTIVE_RECORD, staged: true });
		expect(calls).toEqual(["/api/recovery/restore/progress"]);
	});

	it("an array is null — the guard reads an object", async () => {
		globalThis.fetch = mockFetch(async () => Response.json([INACTIVE_RECORD]));
		expect(await progressApi.fetchRecoveryRestoreProgress()).toBeNull();
	});
});
