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
 *     the server's `error.message` (null when the body has none) PLUS the
 *     facts the dialog's plain-sentence mapping reads (SU-11/P): the HTTP
 *     status (null when no answer came), the stable code
 *     (`error.details.reason`, null when the body carries no non-empty
 *     string there) and the named cause (`error.details.cause` — the
 *     staging_failed classifier's answer), each null when absent.
 *     SU-12/B item 1: the 409 `exit_scheduled` (the exit after a staged
 *     restore is pending — the answer was lost mid-restart) is the SAME
 *     outcome as the 200: `kind: "staged"`. Every other 409 stays a refusal.
 * SU-12/B item 1 added the guard's own pins: the failure's shape is now
 * validated by the ONE wire schema (`recoveryStartupFailureSchema`,
 * @vibe-tavern/api-contracts — strict, so an unknown key refuses), never a
 * second hand-written list — a status whose `failure` lacks `storeReady` or
 * `restorePointPath`, carries `restoreAtThisStart` in a wrong shape or an
 * unknown key inside `failure` falls back to `none` (the generic error),
 * and a complete status parses.
 * Harness: the copilot-skill-api.test.ts mockFetch pattern (fetch restored
 * after each test and after the file).
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, jest, mock } from "bun:test";

// hygiene:allow-abs-path-inputs — the fixtures QUOTE absolute paths as input
// data: the recovery server's staging_failed detail carries the real WHY,
// and an ENOSPC message's text is the operating system's own — a Windows
// path included. Nothing here opens these paths.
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
			storeReady: false,
			restoreAtThisStart: null,
			restorePointPath: null,
			reason: "the restore point could not be written: ENOSPC",
			errorName: "StartupRefusedError",
			cause: "disk_full",
		},
		appVersion: "1.2.3",
		bootStartedAt: "2026-12-07T10:00:00.000Z",
		actionToken: "token-abc",
		lastRestore: null,
		// OF-9: the damaged-note refusal fact — a demanded field of the status's
		// shape like every other one the guard inspects.
		refusedOverDamagedMarker: false,
		// OF-6: the damaged marker's choice — a demanded field of the status's
		// shape like every other one the guard inspects.
		startAnyway: { available: false, evidence: null },
	},
};

function jsonResponse(body: unknown, status: number): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

/** The valid status body with one replacement `failure` — the raw wire JSON
 *  the guard inspects (rest-destructuring omits a key the way a drifted
 *  server would). */
function statusBodyWithFailure(failure: unknown): unknown {
	return { ok: false, recovery: { ...VALID_STATUS.recovery, failure } };
}

// ── SU-12/B item 1: the failure's shape is validated by the ONE wire schema ──

describe("isRecoveryStatusResponse — the failure's shape by the ONE wire schema (SU-12/B)", () => {
	it("refuses a status whose failure lacks storeReady (the store's true state is contract)", async () => {
		const { storeReady: _omitStoreReady, ...failureWithoutStoreReady } = VALID_STATUS.recovery.failure;
		globalThis.fetch = mockFetch(async () => jsonResponse(statusBodyWithFailure(failureWithoutStoreReady), 200));

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});

	it("refuses a status whose failure lacks restorePointPath (the dialog splits it on mount)", async () => {
		const { restorePointPath: _omitPath, ...failureWithoutPath } = VALID_STATUS.recovery.failure;
		globalThis.fetch = mockFetch(async () => jsonResponse(statusBodyWithFailure(failureWithoutPath), 200));

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});

	it("refuses a status whose restoreAtThisStart is in a wrong shape (status outside the enum)", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				statusBodyWithFailure({ ...VALID_STATUS.recovery.failure, restoreAtThisStart: { status: "skipped", reason: null } }),
				200,
			),
		);

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});

	it("refuses a status carrying an unknown key inside failure (the schema is strict)", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				statusBodyWithFailure({ ...VALID_STATUS.recovery.failure, lastRestoreOfThisStart: { status: "applied" } }),
				200,
			),
		);

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});

	it("accepts a status whose failure carries every schema field", async () => {
		globalThis.fetch = mockFetch(async () => jsonResponse(VALID_STATUS, 200));

		const result = await recoveryApi.fetchRecoveryStatus();
		expect(result.kind).toBe("recovery");
		if (result.kind === "recovery") {
			expect(result.status.recovery.failure.storeReady).toBe(false);
			expect(result.status.recovery.failure.restoreAtThisStart).toBeNull();
			expect(result.status.recovery.failure.restorePointPath).toBeNull();
		}
	});
});

// ── OF-6: the damaged marker's choice is part of the status's shape ─────────

describe("isRecoveryStatusResponse — the startAnyway choice (OF-6)", () => {
	it("refuses a status whose startAnyway is missing (the choice is contract, never optional)", async () => {
		const { startAnyway: _omitChoice, ...recoveryWithoutChoice } = VALID_STATUS.recovery;
		globalThis.fetch = mockFetch(async () => jsonResponse({ ok: false, recovery: recoveryWithoutChoice }, 200));

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});

	it("refuses a status whose startAnyway.available is not a boolean", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ ok: false, recovery: { ...VALID_STATUS.recovery, startAnyway: { available: "yes", evidence: null } } }, 200),
		);

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});

	it("refuses a status whose startAnyway.evidence is neither null nor a string", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ ok: false, recovery: { ...VALID_STATUS.recovery, startAnyway: { available: true, evidence: 42 } } }, 200),
		);

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});

	it("accepts a status whose startAnyway offers the choice with its evidence", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{ ok: false, recovery: { ...VALID_STATUS.recovery, startAnyway: { available: true, evidence: "a replaced folder stands in backups/" } } },
				200,
			),
		);

		const result = await recoveryApi.fetchRecoveryStatus();
		expect(result.kind).toBe("recovery");
		if (result.kind === "recovery") {
			expect(result.status.recovery.startAnyway).toEqual({ available: true, evidence: "a replaced folder stands in backups/" });
		}
	});
});

describe("isRecoveryStatusResponse — the damaged-note refusal fact (OF-9)", () => {
	it("refuses a status whose refusedOverDamagedMarker is missing (the fact is contract, never optional)", async () => {
		const { refusedOverDamagedMarker: _omitFact, ...recoveryWithoutFact } = VALID_STATUS.recovery;
		globalThis.fetch = mockFetch(async () => jsonResponse({ ok: false, recovery: recoveryWithoutFact }, 200));

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});

	it("refuses a status whose refusedOverDamagedMarker is not a boolean", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ ok: false, recovery: { ...VALID_STATUS.recovery, refusedOverDamagedMarker: "yes" } }, 200),
		);

		expect((await recoveryApi.fetchRecoveryStatus()).kind).toBe("none");
	});

	it("accepts a status carrying the fact as true", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ ok: false, recovery: { ...VALID_STATUS.recovery, refusedOverDamagedMarker: true } }, 200),
		);

		const result = await recoveryApi.fetchRecoveryStatus();
		expect(result.kind).toBe("recovery");
		if (result.kind === "recovery") {
			expect(result.status.recovery.refusedOverDamagedMarker).toBe(true);
		}
	});
});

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
		{
			name: "pre-unification-restore-point.vtbackup",
			size: 314572800,
			modifiedAt: "2026-12-07T09:00:00.000Z",
			archivedAt: "2026-12-07T09:00:00.000Z",
			kind: "other",
			manifestKind: "full",
		},
		{
			name: "auto-backup-20261206-090000.vtbackup",
			size: 1572864,
			modifiedAt: "2026-12-06T09:00:00.000Z",
			archivedAt: "2026-12-06T09:00:00.000Z",
			kind: "auto-backup",
			manifestKind: "db-and-files",
		},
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

	// FIX-V1 (finding 4): the dialog renders `archivedAt` — the name's own
	// stamp the server derives — so a list without it is one this build cannot
	// trust: the failed-list line, never rows dated by a copy's mtime.
	it("refuses an item missing archivedAt", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{ backups: [{ name: "a.vtbackup", size: 1, modifiedAt: "2026-12-06T09:00:00.000Z", kind: "auto-backup" }] },
				200,
			),
		);

		expect(await recoveryApi.fetchRecoveryBackups()).toEqual({ kind: "refused" });
	});

	it("refuses an item with an unknown kind", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{
					backups: [
						{
							name: "a.vtbackup",
							size: 1,
							modifiedAt: "2026-12-06T09:00:00.000Z",
							archivedAt: "2026-12-06T09:00:00.000Z",
							kind: "mystery",
							manifestKind: null,
						},
					],
				},
				200,
			),
		);

		expect(await recoveryApi.fetchRecoveryBackups()).toEqual({ kind: "refused" });
	});

	// OF-7: the rows' content sentences read the per-row manifest fact — a
	// list without it would say the database alone for every copy again, the
	// defect OF-7 fixed.
	it("refuses an item without a trustworthy manifestKind, and accepts every kind the server writes", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{
					backups: [
						{
							name: "a.vtbackup",
							size: 1,
							modifiedAt: "2026-12-06T09:00:00.000Z",
							archivedAt: "2026-12-06T09:00:00.000Z",
							kind: "auto-backup",
						},
					],
				},
				200,
			),
		);
		expect(await recoveryApi.fetchRecoveryBackups()).toEqual({ kind: "refused" });

		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{
					backups: [
						{
							name: "a.vtbackup",
							size: 1,
							modifiedAt: "2026-12-06T09:00:00.000Z",
							archivedAt: "2026-12-06T09:00:00.000Z",
							kind: "auto-backup",
							manifestKind: "mystery",
						},
					],
				},
				200,
			),
		);
		expect(await recoveryApi.fetchRecoveryBackups()).toEqual({ kind: "refused" });

		for (const manifestKind of ["full", "db-only", "db-and-files", null] as const) {
			globalThis.fetch = mockFetch(async () =>
				jsonResponse(
					{
						backups: [
							{
								name: "a.vtbackup",
								size: 1,
								modifiedAt: "2026-12-06T09:00:00.000Z",
								archivedAt: "2026-12-06T09:00:00.000Z",
								kind: "auto-backup",
								manifestKind,
							},
						],
					},
					200,
				),
			);
			const result = await recoveryApi.fetchRecoveryBackups();
			expect(result.kind).toBe("list");
			if (result.kind === "list") expect(result.backups[0]?.manifestKind).toBe(manifestKind);
		}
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

	it("answers a refused result with the server's error.message and its status on a 403 — no code, no cause", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ error: { kind: "Forbidden", message: "local peers only" } }, 403),
		);

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: "local peers only",
			detail: null,
			status: 403,
			code: null,
			cause: null,
		});
	});

	it("answers a refused result with the server's error.message and its status on a 409", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{ error: { kind: "Conflict", message: "staging is already in progress", details: { reason: "staging_in_progress" } } },
				409,
			),
		);

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: "staging is already in progress",
			detail: null,
			status: 409,
			code: "staging_in_progress",
			cause: null,
		});
	});

	it("carries the stable code, the named cause and the technical detail when the refusal body carries them (staging_failed)", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{
					error: {
						kind: "Unprocessable",
						message: "The restore could not be prepared.",
						details: { reason: "staging_failed", cause: "disk_full", detail: "ENOSPC: no space left on device, write 'C:\\vt\\data'" },
					},
				},
				422,
			),
		);

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: "The restore could not be prepared.",
			detail: "ENOSPC: no space left on device, write 'C:\\vt\\data'",
			status: 422,
			code: "staging_failed",
			cause: "disk_full",
		});
	});

	it("carries a named code without a cause when the body carries only the reason", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{ error: { kind: "Unprocessable", message: "damaged", details: { reason: "corrupt_archive" } } },
				422,
			),
		);

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: "damaged",
			detail: null,
			status: 422,
			code: "corrupt_archive",
			cause: null,
		});
	});

	it("carries no detail when details.detail is not a non-empty string", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{ error: { kind: "Unprocessable", message: "damaged", details: { reason: "corrupt_archive", detail: "" } } },
				422,
			),
		);

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: "damaged",
			detail: null,
			status: 422,
			code: "corrupt_archive",
			cause: null,
		});
	});

	it("carries no code when details.reason is not a non-empty string", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ error: { kind: "Internal", message: "boom", details: { reason: "" } } }, 500),
		);

		const result = await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup");
		expect(result).toEqual({
			kind: "refused",
			message: "boom",
			detail: null,
			status: 500,
			code: null,
			cause: null,
		});
	});

	it("answers a refused result with the server's error.message and its status on a 500", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse({ error: { kind: "Internal", message: "the archive is damaged" } }, 500),
		);

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: "the archive is damaged",
			detail: null,
			status: 500,
			code: null,
			cause: null,
		});
	});

	it("carries a null message with the status when the refusal body is not JSON", async () => {
		globalThis.fetch = mockFetch(
			async () =>
				new Response("<!doctype html><html><body>app</body></html>", {
					status: 500,
					headers: { "Content-Type": "text/html" },
				}),
		);

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: null,
			detail: null,
			status: 500,
			code: null,
			cause: null,
		});
	});

	it("carries a null message and a null status when the refusal body has no message", async () => {
		globalThis.fetch = mockFetch(async () => jsonResponse({ error: { kind: "Internal" } }, 500));

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: null,
			detail: null,
			status: 500,
			code: null,
			cause: null,
		});
	});

	it("carries a null message and a null status on a thrown network error", async () => {
		globalThis.fetch = mockFetch(async () => {
			throw new TypeError("network down");
		});

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({
			kind: "refused",
			message: null,
			detail: null,
			status: null,
			code: null,
			cause: null,
		});
	});

	// SU-12/B item 1: the staging SUCCEEDED on the server, its exit is pending
	// and only the answer was lost — the page must treat it exactly like the
	// 200 (the app is about to close), never as a technical refusal.
	it("reads the 409 exit_scheduled conflict as staged (the exit after a staged restore is pending)", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{ error: { kind: "Conflict", message: "a restore is already staged — the application is closing", details: { reason: "exit_scheduled" } } },
				409,
			),
		);

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "a.vtbackup")).toEqual({ kind: "staged" });
	});

	it("never reaches fetch with a name the contract's schema refuses", async () => {
		let fetchCalls = 0;
		globalThis.fetch = mockFetch(async () => {
			fetchCalls += 1;
			return jsonResponse({ restartRequired: true, name: "", kind: "full", createdAt: null }, 200);
		});

		expect(await recoveryApi.stageRecoveryRestore("token-abc", "")).toEqual({
			kind: "refused",
			message: null,
			detail: null,
			status: null,
			code: null,
			cause: null,
		});
		expect(fetchCalls).toBe(0);
	});
});

// ── OF-6: the damaged marker's Start anyway call ─────────────────────────────

describe("startRecoveryAnyway", () => {
	it("sends POST /api/recovery/start-anyway with the token in RECOVERY_TOKEN_HEADER and reads 202 as accepted", async () => {
		let capturedUrl = "";
		let capturedInit: RequestInit | undefined;
		globalThis.fetch = mockFetch(async (input, init) => {
			capturedUrl = String(input);
			capturedInit = init;
			return jsonResponse({ accepted: true }, 202);
		});

		expect(await recoveryApi.startRecoveryAnyway("token-abc")).toEqual({ kind: "accepted" });
		expect(capturedUrl.endsWith("/api/recovery/start-anyway")).toBe(true);
		expect(capturedInit?.method).toBe("POST");
		expect(new Headers(capturedInit?.headers).get("X-VT-Recovery-Token")).toBe("token-abc");
	});

	it("carries the stable code of a named 409 refusal (the dialog's mapping keys on it)", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonResponse(
				{ error: { kind: "Unprocessable", message: "the damaged marker could not be set aside", details: { reason: "set_aside_failed" } } },
				422,
			),
		);

		expect(await recoveryApi.startRecoveryAnyway("token-abc")).toEqual({ kind: "refused", status: 422, code: "set_aside_failed" });
	});

	it("carries no code when the refusal body carries none", async () => {
		globalThis.fetch = mockFetch(async () => jsonResponse({ error: { kind: "Forbidden", message: "local peers only" } }, 403));

		expect(await recoveryApi.startRecoveryAnyway("token-abc")).toEqual({ kind: "refused", status: 403, code: null });
	});

	it("carries no code and a null status when the refusal body is not JSON", async () => {
		globalThis.fetch = mockFetch(async () => new Response("<html>not json</html>", { status: 500 }));

		expect(await recoveryApi.startRecoveryAnyway("token-abc")).toEqual({ kind: "refused", status: 500, code: null });
	});

	it("carries a null status and a null code on a thrown network error", async () => {
		globalThis.fetch = mockFetch(async () => {
			throw new TypeError("the server went down mid-answer");
		});

		expect(await recoveryApi.startRecoveryAnyway("token-abc")).toEqual({ kind: "refused", status: null, code: null });
	});
});
