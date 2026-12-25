/**
 * DS-4 pin — update validation never calls a recovery-only boot healthy.
 * `confirmUpdateHealthy` (server/standalone-server.ts) is what releases the
 * previous version's rollback backups after a self-update: it asks the REAL
 * application's `/api/runtime/version` and requires `response.ok`. The two
 * handlers a boot that is NOT the real application can serve — the
 * bind-first loading placeholder and the recovery app — must both answer
 * that route non-OK, so the probe keeps the only way back (the plan's DS-4
 * line: pin it, do not rebuild it).
 *
 * The probe itself is pinned by source in boot-resolution.test.ts (its URL
 * contains "//", which a comment-stripper would eat): this file pins the
 * ANSWERS the two not-yet-real handlers give the route it asks.
 */
import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createLoadingHandler } from "../src/server/loading-placeholder.js";
import { createRecoveryApp } from "../src/server/recovery-app.js";
import type { StartupFailure } from "../src/server/startup-failure.js";

const SOURCE_ROOT = join(import.meta.dir, "..", "src");

// The handler's contract takes a Bun server it never reads — the placeholder
// suite's own stand-in for it.
const NO_SERVER = {} as Bun.Server<undefined>;

// The recovery state a refused start carries (the same shape
// recovery-app.test.ts builds; a refusal before anything was opened).
const failure: StartupFailure = {
	stage: "restore-point",
	storageUpdate: "refused",
	storeOpened: false,
	storeReady: false,
	restoreAtThisStart: null,
	restorePointPath: null,
	reason: "the restore point could not be written or validated",
	errorName: "StartupRefusedError",
	cause: "unknown",
};

describe("a recovery-only boot is never called healthy", () => {
	it("the loading placeholder answers the version route with the structured 503", async () => {
		const handler = createLoadingHandler();
		const response = handler(new Request("http://127.0.0.1:8787/api/runtime/version"), NO_SERVER);
		const resolved = response instanceof Response ? response : await response;
		expect(resolved.ok).toBe(false);
		expect(resolved.status).toBe(503);
	});

	it("the recovery app answers the version route with the same not-ready 503", async () => {
		const app = await createRecoveryApp({
			failure,
			appVersion: "1.5.2-test",
			bootStartedAt: "2026-12-25T09:00:00.000Z",
		});
		const response = await app.request("/api/runtime/version");
		expect(response.ok).toBe(false);
		expect(response.status).toBe(503);
	});

	it("the entry point's probe requires response.ok on the real version route before releasing the backups", async () => {
		// RAW source (not comment-stripped): the probe URL contains "//",
		// which a comment-stripper would eat as a comment start.
		const raw = await readFile(join(SOURCE_ROOT, "server", "standalone-server.ts"), "utf8");
		expect(raw).toContain("api/runtime/version");
		const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
		// The probe's success branch is the ONLY path to finalizeUpdatePending.
		const probeSite = stripped.slice(stripped.indexOf("confirmUpdateHealthy(installDir"));
		expect(probeSite).toContain("if (response.ok)");
		expect(probeSite).toContain("await finalizeUpdatePending(installDir)");
	});
});
