/**
 * Recovery API client tests (SU-11/C1): pins the recovery seam's
 * discriminated results against what the recovery app actually serves
 * (services/api/src/server/recovery-app.ts):
 *   - GET /api/recovery/status — 200 contract JSON → `recovery`; the local
 *     gate's 403 → `remote`; everything else (404, 5xx, network error, an
 *     HTML SPA document with a 200, a 200 that is not the contract's shape)
 *     → `none`. The READY app answers an unknown /api path with the SPA
 *     document and a 200 — exactly what this route returns once a retry has
 *     succeeded — so the status code alone is never read.
 *   - POST /api/recovery/retry — the token rides RECOVERY_TOKEN_HEADER;
 *     202 and the 409 `retry_in_progress` are `accepted`; the 409
 *     `retry_not_safe`, a 403 and a thrown network error are `refused`.
 * Harness: the copilot-skill-api.test.ts mockFetch pattern (fetch restored
 * after each test and after the file).
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, jest, mock } from "bun:test";

import type { RecoveryStatusResponse } from "@vibe-tavern/api";

const { useDomEnv } = await import("../../test/dom-env.js");
useDomEnv();

let recoveryApi: typeof import("./recovery-api.js");

beforeAll(async () => {
	recoveryApi = await import("./recovery-api.js");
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

afterEach(() => {
	globalThis.fetch = originalFetch;
	jest.restoreAllMocks();
});

afterAll(() => {
	globalThis.fetch = originalFetch;
});

/** Wire-shaped status body exactly as recovery-app.ts serves it — typed against the REAL contract. */
const VALID_STATUS: RecoveryStatusResponse = {
	ok: false,
	recovery: {
		failure: {
			stage: "restore-point",
			storageUpdate: "refused",
			storeOpened: false,
			restorePointPath: null,
			reason: "the restore point could not be written: ENOSPC",
			errorName: "StartupRefusedError",
			cause: "disk_full",
		},
		appVersion: "1.2.3",
		bootStartedAt: "2026-12-07T10:00:00.000Z",
		actionToken: "token-abc",
		lastRestore: null,
	},
};

function jsonResponse(body: unknown, status: number): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

describe("fetchRecoveryStatus", () => {
	it("parses a valid 200 into kind recovery, carrying the status", async () => {
		globalThis.fetch = mockFetch(async () => jsonResponse(VALID_STATUS, 200));

		const result = await recoveryApi.fetchRecoveryStatus();

		expect(result.kind).toBe("recovery");
		if (result.kind === "recovery") {
			expect(result.status).toEqual(VALID_STATUS);
			expect(result.status.recovery.failure.cause).toBe("disk_full");
			expect(result.status.recovery.actionToken).toBe("token-abc");
		}
	});

	it("maps the local gate's 403 to kind remote", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ error: { kind: "Forbidden", message: "local peers only" } }, 403),
		);

		const result = await recoveryApi.fetchRecoveryStatus();

		expect(result.kind).toBe("remote");
	});

	it("maps a 404 to kind none", async () => {
		globalThis.fetch = mockFetch(async () => jsonResponse({ error: "Route not found" }, 404));

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});

	it("maps a 500 (the server is still starting) to kind none", async () => {
		globalThis.fetch = mockFetch(async () => jsonResponse({ error: "not ready" }, 500));

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});

	it("maps a thrown network error to kind none", async () => {
		globalThis.fetch = mockFetch(async () => {
			throw new TypeError("network down");
		});

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});

	it("maps a 200 whose body is not the contract's shape to kind none", async () => {
		globalThis.fetch = mockFetch(async () => jsonResponse({ ok: true, something: "else" }, 200));

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});

	it("maps a 200 carrying an HTML document (the ready app's SPA fallback) to kind none", async () => {
		globalThis.fetch = mockFetch(
			async () =>
				new Response("<!doctype html><html><body>app</body></html>", {
					status: 200,
					headers: { "Content-Type": "text/html" },
				}),
		);

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});
});

describe("retryRecovery", () => {
	it("sends POST /api/recovery/retry with the token in RECOVERY_TOKEN_HEADER and reads 202 as accepted", async () => {
		let capturedUrl = "";
		let capturedInit: RequestInit | undefined;
		globalThis.fetch = mockFetch(async (input, init) => {
			capturedUrl = String(input);
			capturedInit = init;
			return jsonResponse({ accepted: true }, 202);
		});

		const result = await recoveryApi.retryRecovery("token-abc");

		expect(result).toBe("accepted");
		expect(capturedUrl.endsWith("/api/recovery/retry")).toBe(true);
		expect(capturedInit?.method).toBe("POST");
		expect(new Headers(capturedInit?.headers).get("X-VT-Recovery-Token")).toBe("token-abc");
	});

	it("reads the 409 retry_in_progress conflict as accepted (the reload is the right move)", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{ error: { kind: "Conflict", message: "A retry is already running.", details: { reason: "retry_in_progress" } } },
				409,
			),
		);

		expect(await recoveryApi.retryRecovery("token-abc")).toBe("accepted");
	});

	it("reads the 409 retry_not_safe conflict as refused", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{
					error: {
						kind: "Conflict",
						message: "This failure has already opened the store.",
						details: { reason: "retry_not_safe" },
					},
				},
				409,
			),
		);

		expect(await recoveryApi.retryRecovery("token-abc")).toBe("refused");
	});

	it("reads a 403 as refused", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ error: { kind: "Forbidden", message: "local peers only" } }, 403),
		);

		expect(await recoveryApi.retryRecovery("token-abc")).toBe("refused");
	});

	it("reads a thrown network error as refused", async () => {
		globalThis.fetch = mockFetch(async () => {
			throw new TypeError("network down");
		});

		expect(await recoveryApi.retryRecovery("token-abc")).toBe("refused");
	});
});
