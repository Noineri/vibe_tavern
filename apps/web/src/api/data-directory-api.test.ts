/**
 * The Data folder block's seam tests (DS-13 part 1): the capability fetcher
 * and the override-variable removal against what the routes actually serve.
 * Harness: the restore-progress-api.test.ts mockFetch pattern (fetch restored
 * after each test and after the file — R3), no DB, no env mutation.
 *
 * Pinned here: the route paths (the capability's GET + no-store; the
 * removal's POST carrying the empty strict body); the ONE-declaration
 * verdict — a schema-valid capability arm passes through as-is, and every
 * failure (a network error, a non-ok answer, a non-JSON body, a body that
 * fails the schema) is null for the status read and `failed` for the
 * removal, never a thrown error; the removal's accepted/refused arms carry
 * the recorded location and the shared-vocabulary refusal. Wire paths are
 * built from a drive constant — synthetic string data, nothing on disk.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";

const { useDomEnv } = await import("../../test/dom-env.js");
useDomEnv();

let dataDirectoryApi: typeof import("./data-directory-api.js");

beforeAll(async () => {
	dataDirectoryApi = await import("./data-directory-api.js");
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

let calls: Array<{ input: string; init?: RequestInit }> = [];

const DRIVE = "D:";
const ACTIVE_ROOT = `${DRIVE}/vibe-current`;

/** A schema-valid managed arm — every fact present. */
const MANAGED_CAPABILITY = {
	status: "managed",
	installKind: "standalone",
	portableCopyAvailable: true,
	activeLocation: { path: ACTIVE_ROOT, kind: "default" },
	pendingSwitch: null,
	previousLocation: null,
	override: { source: "user-env" },
	settingsFallback: null,
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
	calls = [];
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

afterAll(() => {
	globalThis.fetch = originalFetch;
});

describe("fetchDataDirectoryCapability", () => {
	it("GETs the capability route with no-store and parses the managed arm through the schema", async () => {
		globalThis.fetch = mockFetch(async (input, init) => {
			calls.push({ input: String(input), init });
			return jsonResponse(MANAGED_CAPABILITY);
		});
		const capability = await dataDirectoryApi.fetchDataDirectoryCapability();
		expect(capability).not.toBeNull();
		expect(capability?.status).toBe("managed");
		if (capability?.status === "managed") {
			expect(capability.activeLocation).toEqual({ path: ACTIVE_ROOT, kind: "default" });
			expect(capability.portableCopyAvailable).toBe(true);
			expect(capability.override).toEqual({ source: "user-env" });
		}
		expect(calls).toHaveLength(1);
		expect(calls[0]?.input).toBe("/api/data-directory/capability");
		expect(calls[0]?.init?.cache).toBe("no-store");
	});

	it("parses the unavailable arm through the schema", async () => {
		globalThis.fetch = mockFetch(async () => jsonResponse({ status: "unavailable", reason: "remote" }));
		const capability = await dataDirectoryApi.fetchDataDirectoryCapability();
		expect(capability).toEqual({ status: "unavailable", reason: "remote" });
	});

	it("answers null on a network error, a non-ok answer, a non-JSON body and a schema-failing body", async () => {
		globalThis.fetch = mockFetch(async () => {
			throw new Error("connection lost");
		});
		expect(await dataDirectoryApi.fetchDataDirectoryCapability()).toBeNull();

		globalThis.fetch = mockFetch(async () => jsonResponse({ error: "boom" }, 500));
		expect(await dataDirectoryApi.fetchDataDirectoryCapability()).toBeNull();

		globalThis.fetch = mockFetch(async () => new Response("not json at all", { status: 200 }));
		expect(await dataDirectoryApi.fetchDataDirectoryCapability()).toBeNull();

		globalThis.fetch = mockFetch(async () => jsonResponse({ status: "borrowed" }));
		expect(await dataDirectoryApi.fetchDataDirectoryCapability()).toBeNull();
	});
});

describe("removeDataOverrideVariable", () => {
	it("POSTs the empty strict body to the removal route and returns the accepted location", async () => {
		globalThis.fetch = mockFetch(async (input, init) => {
			calls.push({ input: String(input), init });
			return jsonResponse({ status: "accepted", recordedLocation: ACTIVE_ROOT });
		});
		const outcome = await dataDirectoryApi.removeDataOverrideVariable();
		expect(outcome).toEqual({ kind: "accepted", recordedLocation: ACTIVE_ROOT });
		expect(calls).toHaveLength(1);
		expect(calls[0]?.input).toBe("/api/data-directory/override/remove");
		expect(calls[0]?.init?.method).toBe("POST");
		expect(calls[0]?.init?.body).toBe("{}");
	});

	it("returns the refusal by its shared-vocabulary code", async () => {
		globalThis.fetch = mockFetch(async () => jsonResponse({ status: "refused", refusal: { code: "override_machine_env" } }));
		const outcome = await dataDirectoryApi.removeDataOverrideVariable();
		expect(outcome).toEqual({ kind: "refused", refusal: { code: "override_machine_env" } });
	});

	it("answers failed on a network error, a non-ok answer and a schema-failing body", async () => {
		globalThis.fetch = mockFetch(async () => {
			throw new Error("connection lost");
		});
		expect(await dataDirectoryApi.removeDataOverrideVariable()).toEqual({ kind: "failed" });

		// The route is absent until the DS-12.4 backend part mounts it — a
		// 404 is the failed arm, never a thrown error.
		globalThis.fetch = mockFetch(async () => jsonResponse({ error: "not found" }, 404));
		expect(await dataDirectoryApi.removeDataOverrideVariable()).toEqual({ kind: "failed" });

		globalThis.fetch = mockFetch(async () => jsonResponse({ status: "done" }));
		expect(await dataDirectoryApi.removeDataOverrideVariable()).toEqual({ kind: "failed" });
	});
});
