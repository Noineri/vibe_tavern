import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

import { createRecoveryApp, RECOVERY_STATUS_PATH } from "../src/server/recovery-app.js";
import { createConfiguredOriginGuardMiddleware } from "../src/server/request-origin-guard.js";
import type { StartupFailure } from "../src/server/startup-failure.js";

// SU-11/A: the recovery app — what a refused or failed start serves instead
// of a dead end. The same bundle plus ONE read-only endpoint that says what
// happened; /health answers 503 so no poller is told the app is usable.
// Request-level through app.request, like the other app-shape suites.

const failure: StartupFailure = {
	stage: "restore-point",
	storageUpdate: "refused",
	storeOpened: false,
	restorePointPath: null,
	reason: "the restore point could not be written or validated",
	errorName: "StartupRefusedError",
};

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function scratchStaticDir(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "vt-recovery-app-"));
	temporaryDirectories.push(root);
	await Bun.write(join(root, "index.html"), "<!DOCTYPE html><html><body><main>recovery app</main></body></html>");
	return root;
}

function embeddedMap(files: Record<string, string>): ReadonlyMap<string, Blob> {
	const map = new Map<string, Blob>();
	for (const [urlPath, content] of Object.entries(files)) {
		const type = urlPath.endsWith(".js") ? "text/javascript;charset=utf-8" : "text/html;charset=utf-8";
		map.set(urlPath, new Blob([content], { type }));
	}
	return map;
}

describe("recovery app (SU-11/A)", () => {
	test("/health answers 503 with the recovery shape, no-store, and NO Retry-After", async () => {
		const app = await createRecoveryApp({ failure });
		const res = await app.request("/health");
		expect(res.status).toBe(503);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		// Nothing is still coming — a poller must not be told to wait.
		expect(res.headers.get("Retry-After")).toBeNull();
		expect(await res.json()).toEqual({
			ok: false,
			service: "vibe-tavern-api",
			error: "Server could not start — recovery mode",
			recovery: { stage: "restore-point", storageUpdate: "refused", storeOpened: false },
		});
	});

	test("/api/recovery/status answers 200 with the failure verbatim", async () => {
		const app = await createRecoveryApp({ failure });
		const res = await app.request(RECOVERY_STATUS_PATH);
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ ok: false, recovery: { failure } });
	});

	test("every other API request, any method, answers the not-ready 503", async () => {
		const app = await createRecoveryApp({ failure });
		const post = await app.request("/api/characters", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
		expect(post.status).toBe(503);
		expect(await post.json()).toEqual({ ok: false, service: "vibe-tavern-api", error: "Server is still starting up" });

		const get = await app.request("/api/settings");
		expect(get.status).toBe(503);
		expect(get.headers.get("Retry-After")).toBe("2");

		// Regression pin (SU-11/A audit): Hono's /api/* wildcard also matches
		// the BARE /api — a future route change must not reopen that hole.
		const bare = await app.request("/api");
		expect(bare.status).toBe(503);
		expect(await bare.json()).toEqual({ ok: false, service: "vibe-tavern-api", error: "Server is still starting up" });
	});

	test("/ and a deep link answer the app bundle from the scratch static directory", async () => {
		const staticDir = await scratchStaticDir();
		const app = await createRecoveryApp({ failure, staticDir });
		for (const path of ["/", "/chats/chat_1"]) {
			const res = await app.request(path);
			expect(res.status, path).toBe(200);
			expect(await res.text()).toContain("<main>recovery app</main>");
		}
	});

	test("a missing asset is a 404, never the SPA document", async () => {
		const staticDir = await scratchStaticDir();
		const app = await createRecoveryApp({ failure, staticDir });
		const res = await app.request("/assets/missing.js");
		expect(res.status).toBe(404);
		expect(await res.text()).toBe("Asset not found: /assets/missing.js");
	});

	test("the embedded-only variant serves /index.html from the map", async () => {
		const app = await createRecoveryApp({
			failure,
			embeddedWebFiles: embeddedMap({ "/index.html": "<main>embedded</main>" }),
		});
		const res = await app.request("/index.html");
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("<main>embedded</main>");
	});

	test("the API-only variant answers / with the JSON 404", async () => {
		const app = await createRecoveryApp({ failure });
		const res = await app.request("/");
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "Route not found: GET /" });
	});

	test("a foreign Origin on /api/recovery/status is refused exactly as the configured origin guard refuses it", async () => {
		// Pin the helper's own answer directly on a bare guarded app…
		const guarded = new Hono();
		guarded.use("*", createConfiguredOriginGuardMiddleware());
		guarded.get(RECOVERY_STATUS_PATH, (c) => c.json({ ok: true }));
		const reference = await guarded.request(RECOVERY_STATUS_PATH, { headers: { Origin: "http://foreign.example" } });
		expect(reference.status).toBe(403);
		const referenceBody = await reference.json();

		// …then require the recovery app to give the identical answer.
		const staticDir = await scratchStaticDir();
		const app = await createRecoveryApp({ failure, staticDir });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: { Origin: "http://foreign.example" } });
		expect(res.status).toBe(reference.status);
		expect(await res.json()).toEqual(referenceBody);
	});

	test("the catch-all answers unknown non-API paths with the route-not-found JSON", async () => {
		const app = await createRecoveryApp({ failure });
		const res = await app.request("/nowhere");
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "Route not found: GET /nowhere" });
	});
});
