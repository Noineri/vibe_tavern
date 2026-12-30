import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server/app-factory.js";
import { createRecoveryApp } from "../src/server/recovery-app.js";
import type { StartupFailure } from "../src/server/startup-failure.js";
import type { RuntimeApi } from "../src/api/routes/index.js";

// DS-18: an unknown /api/ path must answer the API's 404 JSON, never the
// SPA's index.html. The static frontend's fallback (mountStaticFrontend's
// `app.get("*")`) claims every GET no route answered — including `/api`-
// prefixed ones — so on the built app `GET /api/definitely-not-a-route`
// answered 200 text/html and a client asking for a route the running app
// does not mount failed with a JSON parse error instead of a named 404.
// This file pins the boundary on BOTH apps that mount the same static
// frontend: the main app (app-factory.ts) and the recovery app
// (recovery-app.ts), where the not-ready 503 handler mounted before the
// static answer keeps unknown /api paths out of the fallback already.
// Request-level through app.request, like the other app-shape suites.

const runtime = {} as RuntimeApi;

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

const bootDeps = { appVersion: "1.5.2-test" as string | null, bootStartedAt: "2026-12-07T09:00:00.000Z" };

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function scratchStaticDir(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "vt-static-api-prefix-"));
	temporaryDirectories.push(root);
	await Bun.write(join(root, "index.html"), "<!DOCTYPE html><html><body><main>on disk</main></body></html>");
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

describe("main app: the static fallback never answers an /api path", () => {
	test("GET /api/no-such-route answers the API's 404 JSON, never the SPA document", async () => {
		// Given — the embedded lookup lives behind the same guard: no embedded
		// copy may answer an /api path either.
		const app = await createApp({
			runtime,
			embeddedWebFiles: embeddedMap({ "/index.html": "<main>embedded</main>" }),
		});

		// When
		const res = await app.request("/api/no-such-route");

		// Then
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "Route not found: GET /api/no-such-route" });
	});

	test("a POST to an unknown /api path answers the 404 JSON", async () => {
		// Given
		const app = await createApp({
			runtime,
			embeddedWebFiles: embeddedMap({ "/index.html": "<main>embedded</main>" }),
		});

		// When
		const res = await app.request("/api/no-such-route", { method: "POST" });

		// Then
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "Route not found: POST /api/no-such-route" });
	});

	test("a deep link outside /api still serves the shell", async () => {
		// Given
		const app = await createApp({
			runtime,
			embeddedWebFiles: embeddedMap({ "/index.html": "<main>embedded</main>" }),
		});

		// When
		const res = await app.request("/settings");

		// Then
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/html");
		expect(await res.text()).toContain("<main>embedded</main>");
	});

	test("a missing asset keeps its clear 404, never the SPA document", async () => {
		// Given
		const app = await createApp({
			runtime,
			embeddedWebFiles: embeddedMap({ "/index.html": "<main>embedded</main>" }),
		});

		// When
		const res = await app.request("/assets/gone.js");

		// Then
		expect(res.status).toBe(404);
		expect(await res.text()).toBe("Asset not found: /assets/gone.js");
	});

	test("the on-disk frontend variant answers an unknown /api GET the same way", async () => {
		// Given
		const staticDir = await scratchStaticDir();
		const app = await createApp({ runtime, staticDir });

		// When
		const res = await app.request("/api/no-such-route");

		// Then
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "Route not found: GET /api/no-such-route" });
	});
});

describe("recovery app: unknown /api paths stay with the not-ready answer, never the SPA", () => {
	test("GET /api/no-such-route answers the not-ready JSON, never the SPA document", async () => {
		// Given — the static frontend IS mounted (the recovery screen is part
		// of the same bundle), and the not-ready handler sits before it.
		const staticDir = await scratchStaticDir();
		const app = await createRecoveryApp({ ...bootDeps, failure, staticDir });

		// When
		const res = await app.request("/api/no-such-route");

		// Then
		expect(res.status).toBe(503);
		expect(res.headers.get("content-type")).toContain("application/json");
		expect(await res.json()).toEqual({ ok: false, service: "vibe-tavern-api", error: "Server is still starting up" });
	});

	test("a deep link still serves the recovery shell", async () => {
		// Given
		const staticDir = await scratchStaticDir();
		const app = await createRecoveryApp({ ...bootDeps, failure, staticDir });

		// When
		const res = await app.request("/settings");

		// Then
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/html");
		expect(await res.text()).toContain("<main>on disk</main>");
	});

	test("a missing asset keeps its clear 404", async () => {
		// Given
		const staticDir = await scratchStaticDir();
		const app = await createRecoveryApp({ ...bootDeps, failure, staticDir });

		// When
		const res = await app.request("/assets/gone.js");

		// Then
		expect(res.status).toBe(404);
		expect(await res.text()).toBe("Asset not found: /assets/gone.js");
	});
});
