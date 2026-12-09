import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
	INSTANCE_PREFIX,
	OWNER_DEV_PORT,
	UsageError,
	instanceEnv,
	instancePaths,
	isDeletableInstanceDir,
	isSnapshotExcluded,
	isWebSourceFile,
	parseCli,
	parseNetstatListeners,
	readLogReadiness,
	snapshotData,
} from "./test-instance.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "vt-test-instance-"));
	temporaryDirectories.push(dir);
	return dir;
}

test("parseCli: defaults to port 8787, snapshot of repo data, auto build, quota polling off", () => {
	const opts = parseCli(["start"]);
	expect(opts.command).toBe("start");
	expect(opts.port).toBe(8787);
	expect(opts.fresh).toBe(false);
	expect(opts.build).toBe("auto");
	expect(opts.quotaPolling).toBe(false);
	expect(opts.source).toBe(join(import.meta.dir, "..", "data"));
});

test("parseCli: refuses the owner's dev port", () => {
	expect(() => parseCli(["start", "--port", String(OWNER_DEV_PORT)])).toThrow(UsageError);
	expect(() => parseCli(["stop", "--port", String(OWNER_DEV_PORT)])).toThrow(UsageError);
});

test("parseCli: rejects unknown verbs, bad ports and contradictory flags", () => {
	expect(() => parseCli([])).toThrow(UsageError);
	expect(() => parseCli(["restart"])).toThrow(UsageError);
	expect(() => parseCli(["start", "--port", "abc"])).toThrow(UsageError);
	expect(() => parseCli(["start", "--port", "70000"])).toThrow(UsageError);
	expect(() => parseCli(["start", "--build", "--no-build"])).toThrow(UsageError);
	expect(() => parseCli(["start", "--fresh", "--source", "x"])).toThrow(UsageError);
	expect(parseCli(["start", "--no-build"]).build).toBe("never");
	expect(parseCli(["start", "--build", "--quota-polling"]).quotaPolling).toBe(true);
});

test("parseNetstatListeners: picks LISTENING rows on exactly the port, v4 and v6", () => {
	const output = [
		"Active Connections",
		"",
		"  Proto  Local Address          Foreign Address        State           PID",
		"  TCP    0.0.0.0:8787           0.0.0.0:0              LISTENING       4120",
		"  TCP    0.0.0.0:18787          0.0.0.0:0              LISTENING       999",
		"  TCP    127.0.0.1:8787         127.0.0.1:51234        ESTABLISHED     4120",
		"  TCP    127.0.0.1:51234        127.0.0.1:8787         ESTABLISHED     777",
		"  TCP    [::]:8787              [::]:0                 LISTENING       4120",
		"  TCP    [::1]:8788             [::]:0                 LISTENING       555",
		"  UDP    0.0.0.0:8787           *:*                                    888",
	].join("\r\n");
	expect(parseNetstatListeners(output, 8787)).toEqual([4120]);
	expect(parseNetstatListeners(output, 8788)).toEqual([555]);
	expect(parseNetstatListeners(output, 9999)).toEqual([]);
});

test("isDeletableInstanceDir: only direct prefixed children of the temp base", () => {
	const base = join(tmpdir(), "vt-base");
	expect(isDeletableInstanceDir(instancePaths(base, 8787).baseDir, base)).toBe(true);
	expect(isDeletableInstanceDir(base, base)).toBe(false);
	expect(isDeletableInstanceDir(join(base, "other-dir"), base)).toBe(false);
	expect(isDeletableInstanceDir(join(base, `${INSTANCE_PREFIX}8787`, "data"), base)).toBe(false);
	expect(isDeletableInstanceDir(join(base, "..", `${INSTANCE_PREFIX}8787`), base)).toBe(false);
});

test("instanceEnv: drops every inherited VIBE_TAVERN_* and pins the instance settings", () => {
	const env = instanceEnv(
		{ PATH: "p", VIBE_TAVERN_DB_PATH: "live.db", VIBE_TAVERN_ROOT_DIR: "elsewhere", VIBE_TAVERN_PORT: "8788", UNSET: undefined },
		{ dataDir: "d", port: 8787, quotaPolling: false },
	);
	expect(env.PATH).toBe("p");
	expect("VIBE_TAVERN_DB_PATH" in env).toBe(false);
	expect("UNSET" in env).toBe(false);
	expect(env.VIBE_TAVERN_ROOT_DIR).toBe(join(import.meta.dir, ".."));
	expect(env.VIBE_TAVERN_DATA_DIR).toBe("d");
	expect(env.VIBE_TAVERN_PORT).toBe("8787");
	expect(env.VIBE_TAVERN_HOST).toBe("127.0.0.1");
	expect(env.VIBE_TAVERN_OPEN_BROWSER).toBe("0");
	expect(env.VIBE_TAVERN_QUOTA_POLLING).toBe("0");
	expect("VIBE_TAVERN_QUOTA_POLLING" in instanceEnv({}, { dataDir: "d", port: 8787, quotaPolling: true })).toBe(false);
});

test("isSnapshotExcluded / isWebSourceFile: DB triplet + model caches; test files", () => {
	for (const name of ["vibe-tavern.db", "vibe-tavern.db-wal", "vibe-tavern.db-shm", "kokoro-model-cache", "whisper-model-cache"]) {
		expect(isSnapshotExcluded(name)).toBe(true);
	}
	for (const name of ["characters", "assets", "mobile-access.json", "vibe-tavern.db.bak"]) {
		expect(isSnapshotExcluded(name)).toBe(false);
	}
	expect(isWebSourceFile("chat-view.tsx")).toBe(true);
	expect(isWebSourceFile("chat-view.test.tsx")).toBe(false);
	expect(isWebSourceFile("store.test.ts")).toBe(false);
});

test("snapshotData: captures WAL and content without caches or the local OAuth vault", async () => {
	const source = await tempDir();
	const target = join(await tempDir(), "data");
	const writer = new Database(join(source, "vibe-tavern.db"));
	try {
		writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
		writer.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('committed-in-wal');");
		await mkdir(join(source, "characters", "adam"), { recursive: true });
		await Bun.write(join(source, "characters", "adam", "profile.md"), "# Adam\n");
		await mkdir(join(source, "kokoro-model-cache"));
		await Bun.write(join(source, "kokoro-model-cache", "model.bin"), "x");
		await mkdir(join(source, "local-provider-auth"));
		await Bun.write(join(source, "local-provider-auth", "host-id"), "not-an-install-id");
		await Bun.write(join(source, "local-provider-auth", "registration-fixture.json"), "not-a-credential");

		// The writer stays open: the row lives only in the WAL, as with a running server.
		await snapshotData(source, target);
	} finally {
		writer.close();
	}

	const copy = new Database(join(target, "vibe-tavern.db"), { readonly: true });
	try {
		expect(copy.query("SELECT v FROM t").all()).toEqual([{ v: "committed-in-wal" }]);
	} finally {
		copy.close();
	}
	expect(await Bun.file(join(target, "characters", "adam", "profile.md")).text()).toBe("# Adam\n");
	expect((await readdir(target)).sort()).toEqual(["characters", "vibe-tavern.db"]);
	expect(await Bun.file(join(source, "local-provider-auth", "registration-fixture.json")).text()).toBe("not-a-credential");
});

test("snapshotData: a source without a DB is an error, not an empty instance", async () => {
	const source = await tempDir();
	await expect(snapshotData(source, join(await tempDir(), "data"))).rejects.toThrow("--fresh");
});

// SU-11/A: a rehearsal whose start is refused must fail AT ONCE on the
// recovery-mode log marker — not with a "never became ready" timeout. The
// marker literal lives in ONE place: startup-failure.ts (the import-free
// home of the recovery vocabulary, so the script need not pull the server
// module graph); recovery-mode.ts re-exports it for its own log line, and
// test-instance.ts imports it from there. This pin reads all three sources
// so none of that wiring can drift.
test("the readiness loop fails on the recovery-mode marker test-instance.ts imports from startup-failure.ts", async () => {
	const instanceSource = await Bun.file(join(import.meta.dir, "test-instance.ts")).text();
	expect(instanceSource).toContain("RECOVERY_MODE_MARKER");
	expect(instanceSource).toContain('from "../services/api/src/server/startup-failure.js"');

	// The literal's home — its exact value is what the loop must find.
	const failureSource = await Bun.file(join(import.meta.dir, "..", "services", "api", "src", "server", "startup-failure.ts")).text();
	const exportLine = failureSource.match(/export const RECOVERY_MODE_MARKER = "([^"]+)"/);
	expect(exportLine).not.toBeNull();
	expect(exportLine![1]).toBe("Recovery mode:");

	// recovery-mode.ts keeps re-exporting the one literal (its import binds
	// it from the same startup-failure.js module) for its log line.
	const modeSource = await Bun.file(join(import.meta.dir, "..", "services", "api", "src", "server", "recovery-mode.ts")).text();
	expect(modeSource).toContain("export { RECOVERY_MODE_MARKER };");
	expect(modeSource).toContain("RECOVERY_MODE_MARKER,");
	expect(modeSource).toContain('from "./startup-failure.js"');
});

// ─── SU-12/A2 (Item 7): the readiness loop's DECISION, executed ────────────
//
// The loop's log reading is extracted into readLogReadiness so the decision
// can fail: whichever marker appears FIRST in the log wins — a refused start
// never becomes ready, so a recovery line that preceded the ready marker
// refuses the wait. The source pin above keeps the wiring; these keep the
// decision.

describe("readLogReadiness — the readiness loop's decision (SU-12/A2)", () => {
	test("a log with the ready marker is ready", () => {
		expect(readLogReadiness("[prod] Application ready.\n")).toEqual({ state: "ready", recoveryLine: null });
	});

	test("a log with a recovery line refuses and carries that line", () => {
		const line = "[prod] Recovery mode: stage=restore-point storageUpdate=refused storeOpened=false reason=no restore point";
		const verdict = readLogReadiness(`[prod] Vibe Tavern starting...\n${line}\n`);
		expect(verdict.state).toBe("refused");
		expect(verdict.recoveryLine).toBe(line);
	});

	test("a log with neither marker is waiting", () => {
		expect(readLogReadiness("[prod] Waiting for the database...\n")).toEqual({ state: "waiting", recoveryLine: null });
	});

	test("a log with BOTH markers, the recovery line first, refuses — a refused start never becomes ready", () => {
		const line = "[prod] Recovery mode: stage=boot storageUpdate=approved storeOpened=true reason=seed failed";
		const verdict = readLogReadiness(`${line}\n[prod] Application ready.\n`);
		expect(verdict.state).toBe("refused");
		expect(verdict.recoveryLine).toBe(line);
	});

	test("a log with both markers, the ready marker first, is ready", () => {
		expect(readLogReadiness("[prod] Application ready.\n[prod] Recovery mode: reason=late crash\n")).toEqual({
			state: "ready",
			recoveryLine: null,
		});
	});
});
