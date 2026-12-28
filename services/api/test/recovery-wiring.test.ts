import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { createDb, resolveMigrationsFolder } from "@vibe-tavern/db";

import { createRecoveryApp, RECOVERY_STATUS_PATH, type RecoveryActions } from "../src/server/recovery-app.js";
import { readApplicationMigrationJournal } from "../src/server/migration-journal-file.js";
import { runtimeRecoveryActions, startRecoveryMode } from "../src/server/recovery-mode.js";
import type { StartupFailure } from "../src/server/startup-failure.js";
import { stopRuntimeServer } from "../src/server/runtime-shutdown.js";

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

// DS-4b: the entry's first resolution IS the start attempt's first — the
// re-resolve is the RETRY's (and a refused boot's first attempt's), never a
// healthy boot's first attempt: re-resolving there resolved a fresh boot
// twice, and the second resolution refused the first-use initialization it
// had just completed. The contract is the one server-runtime-config.ts
// states for `resolveBoot`; the decision itself is EXECUTED in
// start-attempt-resolution.test.ts, and this pin guards the wiring's shape
// (the recovery-wiring idiom: no test boots the real runtime).
describe("the retryable resolution (DS-4b)", () => {
	test("the re-resolve sits inside the attempt, guarded by the extracted decision — the first attempt boots on the config as passed", async () => {
		const source = stripComments(await readFile(join(SOURCE_ROOT, "server", "server-runtime.ts"), "utf8"));
		const attemptStart = source.indexOf("async function runStartAttempt");
		expect(attemptStart).toBeGreaterThanOrEqual(0);
		const attemptEnd = source.indexOf("await runStartAttempt();", attemptStart);
		expect(attemptEnd).toBeGreaterThan(attemptStart);
		const attempt = source.slice(attemptStart, attemptEnd);
		// The decision comes from the ONE extracted contract
		// (start-attempt-resolution.ts): a RETRY re-resolves, a refused
		// boot's first attempt re-resolves, a healthy boot's first attempt
		// does NOT — the entry's first resolution IS the config as passed.
		const eventsClear = attempt.indexOf("startupEvents.length = 0;");
		const decision = attempt.indexOf("const reResolve = reResolverForAttempt(config, firstAttempt);");
		const flip = attempt.indexOf("firstAttempt = false;");
		const guard = attempt.indexOf("if (reResolve !== undefined) {");
		const appCall = attempt.indexOf("await createRuntimeApp(");
		expect(eventsClear).toBeGreaterThanOrEqual(0);
		expect(decision).toBeGreaterThan(eventsClear);
		// The flag flips BEFORE anything can throw — a failed first attempt's
		// retry must still re-resolve.
		expect(flip).toBeGreaterThan(decision);
		expect(guard).toBeGreaterThan(flip);
		expect(appCall).toBeGreaterThan(guard);
		// Without a resolver (prod-server, the unmanaged modes) the passed
		// config stands as given — today's behaviour.
		expect(attempt).toContain("let attemptConfig: ServerRuntimeConfig = config;");
		// The fresh answer spreads OVER the passed config: the entry point's
		// ONE mapping decides what the attempt runs on — the boot adds
		// nothing beside it. (The re-resolver IS the threaded resolveBoot —
		// reResolverForAttempt answers it or nothing.)
		expect(attempt).toContain("attemptConfig = { ...config, ...(await reResolve()) };");
		// The recovery actions are rebuilt per attempt from the config THAT
		// attempt used (attemptConfig, never the stale first-attempt
		// `config`): a failed re-resolved attempt serves its recovery app —
		// restore button, journal readers, db path — over the location it
		// actually tried; the catch below hands `recoveryActions` to
		// startRecoveryMode (pinned by the SU-11/B3 test above).
		expect(attempt).toContain("recoveryActions = { ...runtimeRecoveryActions(attemptConfig), retry: runStartAttempt };");
		// And the app itself is created from the answer's fields — through
		// the ONE mapping (runtimeAppConfigOf, server-runtime-config.ts),
		// which carries every resolution-owned field (the identity pass
		// reads the re-resolved location, not the passed one; the field
		// pins live in data-directory-composition-wiring.test.ts — DS-15.1's
		// dropped facts carrier refused every managed compiled boot).
		expect(attempt).toContain("createRuntimeApp(runtimeAppConfigOf(attemptConfig,");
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

// ─── SU-12/A2 (Item 8): the wiring and the peer address, EXECUTED ──────────
//
// The source pins above guard other things and stay; these run the real
// functions. Dropping the `server` argument from `app.fetch(req, server)` in
// recovery-mode.ts (or the dev server) must fail one of these pins — in
// production it would make every local recovery request answer 403.

const WIRING_FAILURE: StartupFailure = {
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

/** A stub Bun server for the handler's second argument: the ONLY thing the
 *  real peer-address reader uses on it is `requestIP` — spelled with Bun's
 *  OWN signature, so the single structural cast at this test's edge stays
 *  comparable (a zero-parameter stub is not, and the double-cast erasure is
 *  banned). The double never leaks untyped into a route. */
function stubBunServer(requestIpAddress: string | null): Bun.Server<undefined> {
	return {
		requestIP: (_request: Request) =>
			requestIpAddress === null ? null : { address: requestIpAddress, port: 0, family: "IPv4" },
	} as Bun.Server<undefined>;
}

// fork of recovery-app.test.ts's fakeActions fixture (test factories are
// inline per file — testing.md): the same seams, WITHOUT a peerAddress
// override — the pin's point is that the REAL `bunServerPeerAddress` runs.
function wiringActions(dataDir: string, overrides: Partial<RecoveryActions> = {}): RecoveryActions {
	return {
		dataDir,
		// OF-6: the live database file path the damaged marker's choice reads.
		dbPath: join(dataDir, "vibe-tavern.db"),
		readRunningMigrationJournal: async () => ({ lastCreatedAt: 1_000, appliedMigrationCount: 42 }),
		readApplicationMigrationJournal: async () => ({ lastCreatedAt: 900, appliedMigrationCount: 40 }),
		stopServer: () => true,
		exit: () => {},
		log: () => {},
		retry: async () => {},
		...overrides,
	};
}

/** The console.error capture around startRecoveryMode's own log line — the
 *  pin's output stays clean and the line's shape is not a pin here. */
async function withCapturedConsoleError<T>(run: () => Promise<T>): Promise<T> {
	const original = console.error;
	console.error = () => {};
	try {
		return await run();
	} finally {
		console.error = original;
	}
}

describe("the recovery wiring, executed (SU-12/A2)", () => {
	test("startRecoveryMode's handler drives the REAL peer-address path: loopback is local, remote and unknown are 403 fail-closed", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-wiring-"));
		const actions = wiringActions(dataDir); // NO peerAddress override — the real bunServerPeerAddress runs.
		const handler = await withCapturedConsoleError(() =>
			startRecoveryMode({
				error: new Error("wiring probe"),
				events: [],
				mode: "wiring-test",
				appVersion: null,
				bootStartedAt: "2026-12-08T00:00:00.000Z",
				actions,
			}),
		);

		// A loopback requestIP: local — the status answers 200 with a token.
		const local = await handler(new Request(`http://127.0.0.1:8787${RECOVERY_STATUS_PATH}`), stubBunServer("127.0.0.1"));
		expect(local.status).toBe(200);
		const localBody = await local.json() as { recovery: { actionToken: string } };
		expect(typeof localBody.recovery.actionToken).toBe("string");

		// A non-loopback requestIP: the plain 403 with no token.
		const remote = await handler(new Request(`http://127.0.0.1:8787${RECOVERY_STATUS_PATH}`), stubBunServer("203.0.113.9"));
		expect(remote.status).toBe(403);
		const remoteText = JSON.stringify(await remote.json());
		expect(remoteText).not.toContain(localBody.recovery.actionToken);

		// No requestIP at all: fail-closed, as the predicate documents.
		const unknown = await handler(new Request(`http://127.0.0.1:8787${RECOVERY_STATUS_PATH}`), stubBunServer(null));
		expect(unknown.status).toBe(403);
	});

	test("createRecoveryApp with the REAL middleware: forwarded headers cannot fake locality, an untrusted Host is refused", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-wiring-"));
		const app = await createRecoveryApp({ failure: WIRING_FAILURE, appVersion: null, bootStartedAt: "2026-12-08T00:00:00.000Z", actions: wiringActions(dataDir) });

		// A remote socket claiming loopback through a forwarding header: still 403.
		const forwarded = await app.fetch(
			new Request(`http://127.0.0.1:8787${RECOVERY_STATUS_PATH}`, { headers: { "X-Forwarded-For": "127.0.0.1" } }),
			stubBunServer("203.0.113.9"),
		);
		expect(forwarded.status).toBe(403);
		const forwardedBody = await forwarded.json() as { error: { kind: string } };
		expect(forwardedBody.error.kind).toBe("Forbidden");

		const forwardedHeader = await app.fetch(
			new Request(`http://127.0.0.1:8787${RECOVERY_STATUS_PATH}`, { headers: { Forwarded: "for=127.0.0.1" } }),
			stubBunServer("203.0.113.9"),
		);
		expect(forwardedHeader.status).toBe(403);

		// A Host that is not trusted: the origin guard answers "Host not allowed".
		const hostDenied = await app.fetch(
			new Request(`http://evil.example${RECOVERY_STATUS_PATH}`),
			stubBunServer("127.0.0.1"),
		);
		expect(hostDenied.status).toBe(403);
		const hostBody = await hostDenied.json() as { error: { message: string } };
		expect(hostBody.error.message).toBe("Host not allowed");
	});

	test("runtimeRecoveryActions' journal readers answer what they are bound to; stopServer IS stopRuntimeServer; exit IS process.exit", async () => {
		// Two installs, one template-backed DB each; the second gets ONE extra
		// migration row — the +1 count and the exact stamp prove the reader
		// reads THAT database file, not any other.
		const rootA = await mkdtemp(join(tmpdir(), "vt-wiring-"));
		const rootB = await mkdtemp(join(tmpdir(), "vt-wiring-"));
		const dataDirA = join(rootA, "data");
		const dataDirB = join(rootB, "data");
		await mkdir(dataDirA, { recursive: true });
		await mkdir(dataDirB, { recursive: true });
		const dbA = await createDb(join(dataDirA, "vibe-tavern.db"));
		dbA.$client.close();
		const dbB = await createDb(join(dataDirB, "vibe-tavern.db"));
		dbB.$client.close();
		const raw = new Database(join(dataDirB, "vibe-tavern.db"));
		raw.prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('wiring-probe-hash', 4999999999999)").run();
		raw.close();

		const actionsA = runtimeRecoveryActions({ dataDir: dataDirA });
		const actionsB = runtimeRecoveryActions({ dataDir: dataDirB });
		const journalA = await actionsA.readRunningMigrationJournal();
		const journalB = await actionsB.readRunningMigrationJournal();
		expect(journalB.appliedMigrationCount).toBe(journalA.appliedMigrationCount + 1);
		expect(journalB.lastCreatedAt).toBe(4_999_999_999_999);

		// The application-journal reader answers the real migrations folder.
		const folder = await resolveMigrationsFolder();
		const journalFile = JSON.parse(await readFile(join(folder, "meta", "_journal.json"), "utf8")) as {
			entries: readonly { when: number }[];
		};
		const expectedLast = Math.max(...journalFile.entries.map((entry) => entry.when));
		expect(await actionsA.readApplicationMigrationJournal()).toEqual({
			lastCreatedAt: expectedLast,
			appliedMigrationCount: journalFile.entries.length,
		});

		// Identity pins: the stop seam is the runtime's OWN function; the exit
		// is the real process.exit — which the test never calls.
		expect(actionsA.stopServer).toBe(stopRuntimeServer);
		expect(actionsA.exit).toBe(process.exit);
		expect(dirname(actionsA.dataDir)).toBe(rootA);
		// OF-6: the builder resolves the live database file path from the SAME
		// derivation the journal reader binds to — the choice's gate reads the
		// install's own file, never a recomputed path.
		expect(dirname(actionsA.dbPath)).toBe(dataDirA);
	});

	test("the dev server's handler forwards the server argument at BOTH call sites (source pin — the dev server cannot be imported without starting it)", async () => {
		const devServerPath = join(import.meta.dir, "..", "..", "..", "apps", "web", "dev-server.ts");
		const source = (await readFile(devServerPath, "utf8")).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
		const forwarding = [...source.matchAll(/\(req, server\) => (recoveryApp|app)\.fetch\(req, server\)/g)].map((match) => match[1]);
		expect(forwarding).toEqual(["app", "recoveryApp"]);
	});
});
