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
 * SU-11/C2 added the restore dialog's two calls:
 *   - GET /api/recovery/backups — a valid contract body parses to `list`
 *     with the items; a 403 (the local gate), a 500, a network error, an
 *     HTML SPA document and a 200 that is not the contract's shape (or an
 *     item missing a field, or a bad `kind`) are all `refused`. The list
 *     route reads no token, so the call sends none.
 *   - POST /api/recovery/restore — the token rides RECOVERY_TOKEN_HEADER and
 *     the name rides the contract's request schema (a name the schema
 *     refuses never reaches fetch); 200 is `staged`; every refusal carries
 *     the server's `error.message` (null when the body has none).
 * Harness: the copilot-skill-api.test.ts mockFetch pattern (fetch restored
 * after each test and after the file).
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, jest, mock } from "bun:test";

import type { RecoveryBackupsResponse, RecoveryStatusResponse } from "@vibe-tavern/api";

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

/** Wire-shaped backups list exactly as recovery-app.ts serves it — typed against the REAL contract. */
const VALID_BACKUPS: RecoveryBackupsResponse = {
	backups: [
		{ name: "pre-unification-restore-point.vtbackup", size: 314572800, modifiedAt: "2026-12-07T09:00:00.000Z", kind: "other" },
		{ name: "auto-backup-20261206-090000.vtbackup", size: 1572864, modifiedAt: "2026-12-06T09:00:00.000Z", kind: "auto-backup" },
	],
};

describe("fetchRecoveryBackups", () => {
	it("parses a valid 200 into kind list, carrying the archives in the server's order", async () => {
		let capturedUrl = "";
		let capturedInit: RequestInit | undefined;
		globalThis.fetch = mockFetch(async (input, init) => {
			capturedUrl = String(input);
			capturedInit = init;
			return jsonResponse(VALID_BACKUPS, 200);
		});

		const result = await recoveryApi.fetchRecoveryBackups();

		expect(result.kind).toBe("list");
		if (result.kind === "list") {
			expect(result.backups).toEqual(VALID_BACKUPS.backups);
			expect(result.backups[0]?.name).toBe("pre-unification-restore-point.vtbackup");
			expect(result.backups[1]?.kind).toBe("auto-backup");
		}
		expect(capturedUrl.endsWith("/api/recovery/backups")).toBe(true);
		expect(capturedInit?.method).toBeUndefined();
		// The list route demands the LOCAL PEER only — it reads no token.
		expect(new Headers(capturedInit?.headers).get("X-VT-Recovery-Token")).toBeNull();
	});

	it("maps the local gate's 403 to refused", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ error: { kind: "Forbidden", message: "local peers only" } }, 403),
		);

		expect(await recoveryApi.fetchRecoveryBackups()).toEqual({ kind: "refused" });
	});

	it("maps a 500 to refused", async () => {
		globalThis.fetch = mockFetch(async () => jsonResponse({ error: "not ready" }, 500));

		expect(await recoveryApi.fetchRecoveryBackups()).toEqual({ kind: "refused" });
	});

	it("maps a thrown network error to refused", async () => {
		globalThis.fetch = mockFetch(async () => {
			throw new TypeError("network down");
		});

		expect(await recoveryApi.fetchRecoveryBackups()).toEqual({ kind: "refused" });
	});

	it("maps a 200 carrying an HTML document (the ready app's SPA fallback) to refused", async () => {
		globalThis.fetch = mockFetch(
			async () =>
				new Response("<!doctype html><html><body>app</body></html>", {
					status: 200,
					headers: { "Content-Type": "text/html" },
				}),
		);

		expect(await recoveryApi.fetchRecoveryBackups()).toEqual({ kind: "refused" });
	});

	it("maps a 200 that is not the contract's shape to refused", async () => {
		// The contract is `{ backups: RestorableArchive[] }` — anything without
		// a proper backups array (here: the SPA-style garbage body) is refused.
		globalThis.fetch = mockFetch(async () => jsonResponse({ ok: true, something: "else" }, 200));

		expect(await recoveryApi.fetchRecoveryBackups()).toEqual({ kind: "refused" });
	});

	it("refuses an item missing a field", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ backups: [{ name: "a.vtbackup", size: 1, kind: "auto-backup" }] }, 200),
		);

		expect(await recoveryApi.fetchRecoveryBackups()).toEqual({ kind: "refused" });
	});

	it("refuses an item with an unknown kind", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{ backups: [{ name: "a.vtbackup", size: 1, modifiedAt: "2026-12-06T09:00:00.000Z", kind: "mystery" }] },
				200,
			),
		);

		expect(await recoveryApi.fetchRecoveryBackups()).toEqual({ kind: "refused" });
	});

	it("accepts an empty list", async () => {
		globalThis.fetch = mockFetch(async () => jsonResponse({ backups: [] }, 200));

		const result = await recoveryApi.fetchRecoveryBackups();

		expect(result.kind).toBe("list");
		if (result.kind === "list") expect(result.backups).toHaveLength(0);
	});
});

describe("stageRecoveryRestore", () => {
	it("sends POST /api/recovery/restore with the token in RECOVERY_TOKEN_HEADER and the schema-validated name, and reads 200 as staged", async () => {
		let capturedUrl = "";
		let capturedInit: RequestInit | undefined;
		globalThis.fetch = mockFetch(async (input, init) => {
			capturedUrl = String(input);
			capturedInit = init;
			return jsonResponse({ restartRequired: true, name: "a.vtbackup", kind: "full", createdAt: null }, 200);
		});

		const result = await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup");

		expect(result).toEqual({ kind: "staged" });
		expect(capturedUrl.endsWith("/api/recovery/restore")).toBe(true);
		expect(capturedInit?.method).toBe("POST");
		expect(new Headers(capturedInit?.headers).get("X-VT-Recovery-Token")).toBe("token-abc");
		expect(JSON.parse(String(capturedInit?.body))).toEqual({ name: "a.vtbackup" });
	});

	it("answers a refused result with the server's error.message on a 403", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ error: { kind: "Forbidden", message: "local peers only" } }, 403),
		);

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: "local peers only",
		});
	});

	it("answers a refused result with the server's error.message on a 409", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ error: { kind: "Conflict", message: "staging is already in progress" } }, 409),
		);

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: "staging is already in progress",
		});
	});

	it("answers a refused result with the server's error.message on a 500", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ error: { kind: "Internal", message: "the archive is damaged" } }, 500),
		);

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: "the archive is damaged",
		});
	});

	it("carries a null message when the refusal body has no message", async () => {
		globalThis.fetch = mockFetch(async () => jsonResponse({ error: { kind: "Internal" } }, 500));

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: null,
		});
	});

	it("carries a null message on a thrown network error", async () => {
		globalThis.fetch = mockFetch(async () => {
			throw new TypeError("network down");
		});

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: null,
		});
	});

	it("never reaches fetch with a name the contract's schema refuses", async () => {
		let fetchCalls = 0;
		globalThis.fetch = mockFetch(async () => {
			fetchCalls += 1;
			return jsonResponse({ restartRequired: true, name: "", kind: "full", createdAt: null }, 200);
		});

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "")).toEqual({ kind: "refused", message: null });
		expect(fetchCalls).toBe(0);
	});
});
