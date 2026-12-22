/**
 * RV-6 — the restore hold's grace-window middleware
 * (restore-hold-middleware.ts, mounted in createApp after the auth
 * middleware). While the hold is `staged` — a restore is staged and the
 * process is inside its exit grace — every request that would change data
 * answers the named 503 `restore_staged_awaiting_restart`: a write accepted
 * in that window would land in NO library at all (the swap replaces or
 * re-copies the live database at the next start), so it is refused with a
 * word instead of being silently lost. Reads (GET/HEAD/OPTIONS — the health
 * check and `GET /api/backup/restore/status` among them) pass; the backup
 * STAGING routes pass to the domain, whose hold gate answers its own named
 * refusals; the backup UPLOAD routes pass (they write only into the
 * excluded staging tree — the path by which the user stages a repair, and
 * the owner's rule of 2026-12-12 blocks nothing there). During
 * `preparing` the middleware does nothing.
 *
 * Two layers: the matrix on a minimal app pins the middleware's own rule
 * exactly, and one integration case runs the REAL `createApp` wiring
 * (compress → remote address → origin guard → auth → hold) to pin that the
 * middleware stands where production mounts it and the named 503 rides the
 * shared error mapping. The hold is driven through the hold module's own
 * state machine (`beginRestorePreparation` + `completeRestoreStaging`) —
 * never a completed real staging, which in `createApp` would schedule the
 * production exit — and reset around every test (the hold is
 * process-global).
 */
import { describe, expect, it, beforeEach, afterEach, afterAll } from "bun:test";
import { Hono } from "hono";
import { createRestoreHoldMiddleware, RESTORE_MERGE_IN_PROGRESS, RESTORE_STAGED_AWAITING_RESTART } from "../src/server/restore-hold-middleware.js";
import { createApp } from "../src/server/app-factory.js";
import { makeRuntimeApi } from "./routes-test-builders.js";
import { __resetRestoreHoldForTests, beginRestoreApply, beginRestorePreparation, completeRestoreStaging, endRestoreApply } from "../src/domain/backup/restore-hold.js";
import { domainErrorToJson, httpStatusForDomainError, isDomainError } from "../src/shared/errors.js";

interface ErrorEnvelope {
	error: { kind: string; message: string; resource?: string; details?: Record<string, unknown> };
}

/** The middleware under test with the shared DomainError mapping, exactly
 *  as production maps it, and probe routes for each exemption class. */
function makeProbeApp(): Hono {
	return new Hono()
		.onError((error, c) => {
			if (isDomainError(error)) {
				return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
			}
			return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
		})
		.use("*", createRestoreHoldMiddleware())
		.get("/health", (c) => c.json({ ok: true }))
		.get("/api/backup/restore/status", (c) => c.json(null))
		.get("/api/backup/restore/progress", (c) => c.json({ active: false, staged: false, steps: [], elapsedMs: null }))
		.get("/probe", (c) => c.json({ reached: "get" }))
		.post("/probe", (c) => c.json({ reached: "post" }))
		.put("/probe", (c) => c.json({ reached: "put" }))
		.patch("/probe", (c) => c.json({ reached: "patch" }))
		.delete("/probe", (c) => c.json({ reached: "delete" }))
		.post("/api/backup/restore", (c) => c.json({ reached: "restore-staging" }))
		.post("/api/backup/archives/restore", (c) => c.json({ reached: "archive-staging" }))
		.post("/api/backup/upload", (c) => c.json({ reached: "upload-start" }))
		.post("/api/backup/upload/u1/chunk", (c) => c.json({ reached: "upload-chunk" }))
		.delete("/api/backup/archives/auto-2026-12-01T00-00-00-000Z.vtbackup", (c) => c.json({ reached: "archive-delete" }));
}

beforeEach(() => {
	__resetRestoreHoldForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
});

describe("the grace-window middleware — the staged hold refuses writes, passes reads", () => {
	it("does nothing while the hold is idle and while it is preparing", async () => {
		const app = makeProbeApp();
		expect((await app.request("/probe", { method: "POST" })).status).toBe(200);
		beginRestorePreparation();
		// A staging in flight blocks nothing: the write it will retake its
		// copy for is exactly what the middleware must not refuse.
		expect((await app.request("/probe", { method: "POST" })).status).toBe(200);
	});

	it("passes reads, the health check, the restore-status read and the progress read while staged", async () => {
		const app = makeProbeApp();
		beginRestorePreparation();
		completeRestoreStaging();
		// The progress route is a read like the status beside it: a page
		// waiting out the exit grace learns the preparation is complete
		// through it, so the hold must never refuse it.
		for (const path of ["/health", "/api/backup/restore/status", "/api/backup/restore/progress", "/probe"]) {
			const res = await app.request(path);
			expect(res.status, path).toBe(200);
		}
	});

	it("answers every write method on an ordinary route with the named 503", async () => {
		const app = makeProbeApp();
		beginRestorePreparation();
		completeRestoreStaging();
		for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
			const res = await app.request("/probe", { method });
			expect(res.status, method).toBe(503);
			const envelope = (await res.json()) as ErrorEnvelope;
			expect(envelope.error.kind).toBe("Unavailable");
			expect(envelope.error.details?.reason).toBe(RESTORE_STAGED_AWAITING_RESTART);
		}
	});

	it("passes the backup staging and upload routes to the domain while staged", async () => {
		const app = makeProbeApp();
		beginRestorePreparation();
		completeRestoreStaging();
		for (const [path, expected] of [
			["/api/backup/restore", "restore-staging"],
			["/api/backup/archives/restore", "archive-staging"],
			["/api/backup/upload", "upload-start"],
			["/api/backup/upload/u1/chunk", "upload-chunk"],
		] as const) {
			const res = await app.request(path, { method: "POST" });
			expect(res.status, path).toBe(200);
			expect(await res.json(), path).toEqual({ reached: expected });
		}
	});

	it("does not exempt the archive delete — it changes backups/ and answers the named 503", async () => {
		const app = makeProbeApp();
		beginRestorePreparation();
		completeRestoreStaging();
		const res = await app.request("/api/backup/archives/auto-2026-12-01T00-00-00-000Z.vtbackup", { method: "DELETE" });
		expect(res.status).toBe(503);
		const envelope = (await res.json()) as ErrorEnvelope;
		expect(envelope.error.details?.reason).toBe(RESTORE_STAGED_AWAITING_RESTART);
	});
});

describe("the merge window (BR-13) — the applying hold refuses writes with its own named 503", () => {
	it("answers every write method on an ordinary route with restore_merge_in_progress and its own sentence", async () => {
		const app = makeProbeApp();
		beginRestorePreparation();
		beginRestoreApply();
		for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
			const res = await app.request("/probe", { method });
			expect(res.status, method).toBe(503);
			const envelope = (await res.json()) as ErrorEnvelope;
			expect(envelope.error.kind).toBe("Unavailable");
			expect(envelope.error.details?.reason).toBe(RESTORE_MERGE_IN_PROGRESS);
			// The merge window's own sentence — a merge in progress is what is
			// happening, never a pending restart (the staged window's answer).
			expect(envelope.error.message).toBe("Vibe Tavern is merging a backup and does not accept changes right now.");
		}
	});

	it("passes reads while a merge applies", async () => {
		const app = makeProbeApp();
		beginRestorePreparation();
		beginRestoreApply();
		for (const path of ["/health", "/api/backup/restore/status", "/api/backup/restore/progress", "/probe"]) {
			const res = await app.request(path);
			expect(res.status, path).toBe(200);
		}
	});

	it("passes the backup staging and upload routes to the domain while a merge applies", async () => {
		const app = makeProbeApp();
		beginRestorePreparation();
		beginRestoreApply();
		for (const [path, expected] of [
			["/api/backup/restore", "restore-staging"],
			["/api/backup/archives/restore", "archive-staging"],
			["/api/backup/upload", "upload-start"],
			["/api/backup/upload/u1/chunk", "upload-chunk"],
		] as const) {
			const res = await app.request(path, { method: "POST" });
			expect(res.status, path).toBe(200);
			expect(await res.json(), path).toEqual({ reached: expected });
		}
	});

	it("after the merge's release every method answers as before", async () => {
		const app = makeProbeApp();
		beginRestorePreparation();
		beginRestoreApply();
		endRestoreApply();
		const res = await app.request("/probe", { method: "POST" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ reached: "post" });
	});

	it("stands in the production middleware chain while a merge applies: a write is the named 503, /health answers", async () => {
		const app = await createApp({ runtime: makeRuntimeApi({}) });
		beginRestorePreparation();
		beginRestoreApply();

		const health = await app.request("/health");
		expect(health.status).toBe(200);

		const refused = await app.request("/api/chats", { method: "POST" });
		expect(refused.status).toBe(503);
		const envelope = (await refused.json()) as ErrorEnvelope;
		expect(envelope.error.kind).toBe("Unavailable");
		expect(envelope.error.details?.reason).toBe(RESTORE_MERGE_IN_PROGRESS);
	});
});

describe("the grace-window middleware — the real createApp wiring (RV-6)", () => {
	it("stands in the production middleware chain: a data-changing request is the named 503, /health answers", async () => {
		const app = await createApp({ runtime: makeRuntimeApi({}) });
		beginRestorePreparation();
		completeRestoreStaging();

		const health = await app.request("/health");
		expect(health.status).toBe(200);
		expect(((await health.json()) as { ok: boolean }).ok).toBe(true);

		// A write into a library that is about to be replaced: refused with
		// the stable reason through the shared error mapping — the exact
		// envelope the client's refusal mapping reads (the sentence is
		// RV-12's). The route never runs: the uncalled runtime seams behind it
		// prove nothing reached them.
		const refused = await app.request("/api/chats", { method: "POST" });
		expect(refused.status).toBe(503);
		const envelope = (await refused.json()) as ErrorEnvelope;
		expect(envelope.error.kind).toBe("Unavailable");
		expect(envelope.error.details?.reason).toBe(RESTORE_STAGED_AWAITING_RESTART);
	});
});
