import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

// SU-11/B2 step 6: the recovery actions wiring, pinned BY SOURCE — no test
// boots the real runtime (the pending-restore-wiring idiom): startServerRuntime
// hands the recovery app the data dir, the file-only journal reader bound to
// the seam-resolved DB path, stopRuntimeServer as the stop seam and process
// exit; the web dev server hands the same actions with its own stop seam; and
// startRecoveryMode passes them through to the app untouched.

const SOURCE_ROOT = join(import.meta.dir, "..", "src");

function stripComments(source: string): string {
	// CRLF-safe: `$` does not match before a `\r`, so a `/gm` line-strip would
	// leave whole comment lines in place on a CRLF file.
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

describe("recovery actions wiring — the source IS the wiring (SU-11/B2)", () => {
	test("startServerRuntime's startRecoveryMode call passes the actions, built with stopRuntimeServer as the stop seam", async () => {
		const source = stripComments(await readFile(join(SOURCE_ROOT, "server", "server-runtime.ts"), "utf8"));
		const callSite = source.indexOf("startRecoveryMode(");
		expect(callSite).toBeGreaterThanOrEqual(0);
		expect(source.slice(callSite)).toContain("actions: runtimeRecoveryActions(config)");
		// The seams themselves live in the builder (recovery-mode.ts — the
		// extraction kept the recovery wiring next to the app it serves).
		const builder = stripComments(await readFile(join(SOURCE_ROOT, "server", "recovery-mode.ts"), "utf8"));
		expect(builder).toContain("stopServer: stopRuntimeServer");
		expect(builder).toContain("readJournalFromFile(resolveRuntimeStorePaths(config.dataDir).dbPath)");
	});

	test("startRecoveryMode passes the actions through to the recovery app untouched", async () => {
		const source = stripComments(await readFile(join(SOURCE_ROOT, "server", "recovery-mode.ts"), "utf8"));
		expect(source).toContain("actions: input.actions");
	});

	test("the web dev server passes the actions to the recovery app", async () => {
		const devServerPath = join(import.meta.dir, "..", "..", "..", "apps", "web", "dev-server.ts");
		const source = stripComments(await readFile(devServerPath, "utf8"));
		expect(source).toMatch(/createRecoveryApp\(\{\s*failure,\s*actions:\s*\{/);
	});
});
