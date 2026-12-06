/**
 * The recovery app (SU-11/A — owner decision of 2026-12-07): what a refused
 * or failed start serves instead of a dead end. The SAME app bundle as the
 * real app (through `mountStaticFrontend`) plus ONE read-only endpoint,
 * `/api/recovery/status`, that says what happened — the recovery screen (a
 * later unit) is drawn from it. Built by recovery-mode.ts for the prod/
 * standalone handler swap and by the web dev server for its in-process API.
 */

import { Hono } from "hono";
import { compress } from "hono/compress";

import { apiNotReadyResponse } from "./loading-placeholder.js";
import { createConfiguredOriginGuardMiddleware } from "./request-origin-guard.js";
import { mountStaticFrontend } from "./static-frontend.js";
import type { StartupFailure } from "./startup-failure.js";

export interface RecoveryAppDeps {
	readonly failure: StartupFailure;
	readonly staticDir?: string;
	readonly embeddedWebFiles?: ReadonlyMap<string, Blob>;
}

export const RECOVERY_STATUS_PATH = "/api/recovery/status";

export async function createRecoveryApp(deps: RecoveryAppDeps): Promise<Hono> {
	const app = new Hono();

	// The same two middlewares createApp starts with: the recovery app is
	// reachable from browsers exactly like the real one, and the guard keeps
	// foreign sites from reading the recovery state.
	app.use("*", compress());
	app.use("*", createConfiguredOriginGuardMiddleware());

	// 503, NOT 200: docker's healthcheck, the smoke scripts and
	// scripts/test-instance.ts treat a 200 as "the app is usable" — in
	// recovery mode it is not. And NO Retry-After: nothing is still coming,
	// so a poller must not be told to wait (the loading page's poll reloads
	// on this shape instead of spinning forever).
	app.get("/health", (c) => {
		return c.json(
			{
				ok: false,
				service: "vibe-tavern-api",
				error: "Server could not start — recovery mode",
				recovery: {
					stage: deps.failure.stage,
					storageUpdate: deps.failure.storageUpdate,
					storeOpened: deps.failure.storeOpened,
				},
			},
			503,
			{ "Cache-Control": "no-store" },
		);
	});

	app.get(RECOVERY_STATUS_PATH, (c) => {
		return c.json(
			{ ok: false, recovery: { failure: deps.failure } },
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	// Every other API request, any method: the same structured 503 the loading
	// placeholder answers while the runtime initializes. Registered before the
	// static mount so API traffic never falls into the SPA fallback.
	app.all("/api/*", () => apiNotReadyResponse());

	// The app bundle loads like on any other page (the recovery screen is a
	// later unit). With neither source given — the dev server — the app is
	// API-only and `/` falls through to the catch-all.
	if (deps.staticDir !== undefined || deps.embeddedWebFiles !== undefined) {
		await mountStaticFrontend(app, {
			staticDir: deps.staticDir,
			embeddedWebFiles: deps.embeddedWebFiles,
		});
	}

	app.all("*", (c) => {
		const url = new URL(c.req.url);
		return c.json({ error: `Route not found: ${c.req.method} ${url.pathname}` }, 404);
	});

	return app;
}
