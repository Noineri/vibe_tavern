import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveMigrationsFolder } from "@vibe-tavern/db";

import { readApplicationMigrationJournal } from "../src/server/migration-journal-file.js";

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
		// The retry-bearing actions const (SU-11/B3) is what the call hands over;
		// the base seams still come from the builder spread.
		expect(source.slice(callSite)).toContain("actions: recoveryActions");
		expect(source).toContain("...runtimeRecoveryActions(config)");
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

// SU-11/B3: the start can run again. No test boots the real runtime — the
// wiring is pinned BY SOURCE (the same idiom as the describe above): the
// attempt function is the unit's core, and the ORDER inside it is the point —
// the loading page (the dev server: the not-ready handler) goes back BEFORE
// anything else, then the collected events empty, then createRuntimeApp runs
// again, and only a failure re-enters recovery mode, with the same actions so
// a second retry stays possible.

describe("retry wiring — the start can run again (SU-11/B3)", () => {
	test("startServerRuntime's attempt swaps the loading handler back, clears the events, re-runs createRuntimeApp, and re-enters recovery mode with the same retry-bearing actions", async () => {
		const source = stripComments(await readFile(join(SOURCE_ROOT, "server", "server-runtime.ts"), "utf8"));
		const attemptStart = source.indexOf("async function runStartAttempt");
		expect(attemptStart).toBeGreaterThanOrEqual(0);
		const attemptEnd = source.indexOf("await runStartAttempt();", attemptStart);
		expect(attemptEnd).toBeGreaterThan(attemptStart);
		const attempt = source.slice(attemptStart, attemptEnd);
		// The order IS the unit's core: the browser's reload after the 202 must
		// never land on the recovery app with the old failure.
		const loadingSwap = attempt.indexOf("fetchHandler = loadingHandler;");
		const eventsClear = attempt.indexOf("startupEvents.length = 0;");
		const appCall = attempt.indexOf("await createRuntimeApp(");
		expect(loadingSwap).toBeGreaterThanOrEqual(0);
		expect(eventsClear).toBeGreaterThan(loadingSwap);
		expect(appCall).toBeGreaterThan(eventsClear);
		// A failure re-enters recovery mode — the same actions (a second retry
		// is possible), the version and the boot time for the copy button.
		const handoff = attempt.indexOf("fetchHandler = await startRecoveryMode(");
		expect(handoff).toBeGreaterThan(appCall);
		const callSite = attempt.slice(handoff, attempt.indexOf(");", handoff));
		expect(callSite).toContain("actions: recoveryActions");
		expect(callSite).toContain("appVersion: getCurrentVersion()");
		expect(callSite).toContain("bootStartedAt");
		// The actions exist BEFORE the first attempt runs — the recovery app
		// the first failure builds already carries the retry that calls this
		// very function.
		expect(source).toContain("retry: runStartAttempt");
	});

	test("the recovery app's error mapping is the named function that never answers 401", async () => {
		const source = stripComments(await readFile(join(SOURCE_ROOT, "server", "recovery-app.ts"), "utf8"));
		expect(source).toContain("app.onError(recoveryErrorResponse)");
	});

	test("the web dev server's retry puts the not-ready handler back, clears the events, re-runs createRuntimeApp, and rebuilds the recovery app with the new failure", async () => {
		const devServerPath = join(import.meta.dir, "..", "..", "..", "apps", "web", "dev-server.ts");
		const source = stripComments(await readFile(devServerPath, "utf8"));
		const attemptStart = source.indexOf("async function runStartAttempt");
		expect(attemptStart).toBeGreaterThanOrEqual(0);
		const attempt = source.slice(attemptStart);
		const notReadySwap = attempt.indexOf("apiHandler = () => apiNotReadyResponse();");
		const eventsClear = attempt.indexOf("startupEvents.length = 0;");
		const appCall = attempt.indexOf("await createRuntimeApp(");
		expect(notReadySwap).toBeGreaterThanOrEqual(0);
		expect(eventsClear).toBeGreaterThan(notReadySwap);
		expect(appCall).toBeGreaterThan(eventsClear);
		// On failure the recovery app is built again — the NEW failure, the
		// same retry-bearing actions, the copy button's facts.
		const recoveryBuild = attempt.indexOf("createRecoveryApp({");
		expect(recoveryBuild).toBeGreaterThan(appCall);
		const buildSite = attempt.slice(recoveryBuild, attempt.indexOf("});", recoveryBuild));
		expect(buildSite).toContain("actions:");
		expect(buildSite).toContain("appVersion: getCurrentVersion()");
		expect(buildSite).toContain("bootStartedAt");
		// The retry inside the actions calls this very function.
		expect(source).toContain("retry: () => runStartAttempt()");
		expect(source).toContain("const bootStartedAt = new Date().toISOString();");
	});
});

// SU-12/A1 (the owner's decision of 2026-12-08): the schema comparison's
// fallback is wired beside the file reader — the recovery wiring and the dev
// server both supply it.
describe("recovery actions wiring — the journal fallback (SU-12/A1)", () => {
	test("the recovery wiring supplies the application-journal reader beside the file reader", async () => {
		const builder = stripComments(await readFile(join(SOURCE_ROOT, "server", "recovery-mode.ts"), "utf8"));
		expect(builder).toContain("readApplicationMigrationJournal: readApplicationMigrationJournal()");
		const devServerPath = join(import.meta.dir, "..", "..", "..", "apps", "web", "dev-server.ts");
		const devSource = stripComments(await readFile(devServerPath, "utf8"));
		expect(devSource).toContain("readApplicationMigrationJournal: readApplicationMigrationJournal()");
	});
});

// SU-12/A1: when the running database file cannot give its journal, the
// recovery staging compares the copy with the application's OWN migrations —
// this reader is the seam's server side.
describe("the application migration journal reader (SU-12/A1)", () => {
	test("answers the real migrations folder's journal: the newest entry's when and the entry count", async () => {
		// The expected facts come FROM the journal file itself — the pin
		// checks the derivation, never the data (migrations are added over
		// time).
		const folder = await resolveMigrationsFolder();
		const journalFile = JSON.parse(await readFile(join(folder, "meta", "_journal.json"), "utf8")) as {
			entries: readonly { when: number }[];
		};
		const expectedLast = Math.max(...journalFile.entries.map((entry) => entry.when));
		expect(await readApplicationMigrationJournal()()).toEqual({
			lastCreatedAt: expectedLast,
			appliedMigrationCount: journalFile.entries.length,
		});
	});
});
