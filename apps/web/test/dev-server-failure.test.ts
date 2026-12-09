import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { failedStartFallbackResponse, logFailedApiStart } from "../dev-server-failure.js";

// SU-12/A2 (Item 6): the dev server's failure path. The helpers are extracted
// out of dev-server.ts so these pins can execute WITHOUT importing it — the
// dev server binds its port and spawns the browser at module load, so a test
// import is never an option. The helper module imports NOTHING from the API
// barrel (the recovery line arrives pre-formatted from the call site): a
// barrel import here would drag the whole services/api source graph into
// apps/web's DOM-lib typecheck program, where the stream globals resolve
// differently and unrelated mirror files stop compiling. The wiring itself
// (the catch composes formatRecoveryModeLine and calls these) is pinned by
// source at the bottom.

describe("the dev server's failed-start log (SU-12/A2 a)", () => {
	test("the original error object reaches the console with its stack BEFORE the recovery line", () => {
		const calls: Array<unknown[]> = [];
		const original = console.error;
		console.error = (...args: unknown[]) => {
			calls.push(args);
		};
		try {
			const error = new Error("dev-start-marker-error");
			logFailedApiStart(error, "[dev] Recovery mode: stage=restore-point storageUpdate=refused storeOpened=false reason=probe");
		} finally {
			console.error = original;
		}
		expect(calls.length).toBe(2);
		// The FIRST line carries the error object itself — the same shape the
		// packaged server's catch logs.
		expect(calls[0]?.[0]).toBe("[dev] API initialization failed:");
		expect(calls[0]?.[1]).toBeInstanceOf(Error);
		expect((calls[0]?.[1] as Error).stack).toBeTruthy();
		// The recovery line follows it.
		expect(String(calls[1]?.[0])).toContain("Recovery mode:");
	});
});

describe("the dev server's fallback answer (SU-12/A2 b)", () => {
	test("a generic plain-text 500 with no-store that carries NO error text", async () => {
		const markerError = "dev-fallback-marker-error";
		const res = failedStartFallbackResponse();
		expect(res.status).toBe(500);
		expect(res.headers.get("Content-Type")).toContain("text/plain");
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = await res.text();
		expect(body).not.toContain(markerError);
		expect(body).toContain("API initialization failed");
	});
});

describe("the failure helpers are actually wired into dev-server.ts", () => {
	test("the catch formats the recovery line itself and falls back through failedStartFallbackResponse", async () => {
		const source = await readFile(join(import.meta.dir, "..", "dev-server.ts"), "utf8");
		expect(source).toContain('logFailedApiStart(err, formatRecoveryModeLine("dev", failure));');
		expect(source).toContain("apiHandler = () => failedStartFallbackResponse();");
		// The helper stays free of the API barrel — that import is what dragged
		// the services/api graph into apps/web's typecheck program.
		const helper = await readFile(join(import.meta.dir, "..", "dev-server-failure.ts"), "utf8");
		expect(helper).not.toContain("@vibe-tavern/api");
	});
});
