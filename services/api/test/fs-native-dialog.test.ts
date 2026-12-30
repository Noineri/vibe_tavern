/**
// hygiene:allow-abs-path-inputs — paths are mocked kdialog/powershell stdout strings, never loaded
 * Characterization tests for the native folder-dialog route
 * (ST_NATIVE_DIALOG_IMPORT_PLAN Wave 1, STN-1C; Linux support added later).
 *
 * Four layers:
 *
 *  1. `mapDialogResult` — the PURE mapping from a finished subprocess's
 *     {stdout, exitCode, signalCode} onto the `NativeDialogResult` response
 *     union. All branches pinned: success, cancel-via-empty,
 *     cancel-via-nonzero-exit, killed-by-deadline.
 *
 *  2. `runDialog` — the real spawn seam, exercised with stand-in "dialog"
 *     subprocesses (this runtime, `bun -e`) so the deadline, the cancel exit
 *     and the kill escalation are pinned without a human clicking a picker.
 *
 *  3. Linux helpers — `hasLinuxDisplay` (env-var check) and `linuxCmd` (argv
 *     construction for zenity/kdialog) are pure and tested directly.
 *
 *  4. `createFsRoutes` — the Hono route itself, invoked in-process via
 *     `app.request()`. The Linux no-display path and the unknown-platform path
 *     are exercised by forcing `process.platform` / env vars, so NO real OS
 *     dialog is ever spawned by this test suite. The actual Windows
 *     (PowerShell FolderBrowserDialog), macOS (osascript), and Linux
 *     (zenity/kdialog) dialog invocations are blocking UI calls that require a
 *     human to click — they are verified manually, not here.
 */
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { Hono } from "hono";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	mapDialogResult,
	runDialog,
	createFsRoutes,
	hasLinuxDisplay,
	linuxCmd,
	_resetLinuxDialogCacheForTests,
} from "../src/api/routes/fs.js";
import { SystemAdapter, openDirCommand, type SpawnFn } from "../src/api/adapters/system-adapter.js";
import { createRemoteAddressMiddleware } from "../src/server/remote-address.js";
import type { SystemRuntimeApi } from "../src/api/contract/system-api.js";

/** A subprocess that exited normally: no signal, zero exit, `stdout` as given. */
function ok(stdout: string): { stdout: string; exitCode: number; signalCode: null } {
	return { stdout, exitCode: 0, signalCode: null };
}

describe("mapDialogResult", () => {
	test("success: non-empty stdout + zero exit → { path }", () => {
		const result = mapDialogResult(ok("C:\\Users\\test\\cards\n"));
		expect(result).toEqual({ path: "C:\\Users\\test\\cards" });
	});

	test("success: macOS posix path is trimmed of trailing newline", () => {
		const result = mapDialogResult(ok("/Users/test/cards\n"));
		expect(result).toEqual({ path: "/Users/test/cards" });
	});

	test("success: linux path from zenity/kdialog is trimmed", () => {
		const result = mapDialogResult(ok("/home/test/SillyTavern/data\n"));
		expect(result).toEqual({ path: "/home/test/SillyTavern/data" });
	});

	test("cancel via empty stdout (Windows): user dismissed → { cancelled: true }", () => {
		// PowerShell prints nothing when ShowDialog != OK.
		const result = mapDialogResult(ok(""));
		expect(result).toEqual({ cancelled: true });
	});

	test("cancel via whitespace-only stdout → { cancelled: true }", () => {
		// Defensive: .trim() runs before the empty check.
		const result = mapDialogResult(ok("   \n\t  "));
		expect(result).toEqual({ cancelled: true });
	});

	test("cancel via non-zero exit (macOS osascript / linux zenity Cancel exits 1) → { cancelled: true }", () => {
		const result = mapDialogResult({ stdout: "", exitCode: 1, signalCode: null });
		expect(result).toEqual({ cancelled: true });
	});

	test("non-zero exit with non-empty stdout still cancels (half-written output is not a selection)", () => {
		const result = mapDialogResult({ stdout: "/Users/test", exitCode: 1, signalCode: null });
		expect(result).toEqual({ cancelled: true });
	});

	test("null exitCode + empty stdout → { cancelled: true } (defensive: unknown exit treated as no-selection)", () => {
		const result = mapDialogResult({ stdout: "", exitCode: null, signalCode: null });
		expect(result).toEqual({ cancelled: true });
	});

	test("null exitCode + non-empty stdout → { path } (stdout is the source of truth when exit is unknown)", () => {
		const result = mapDialogResult({ stdout: "C:\\picked\n", exitCode: null, signalCode: null });
		expect(result).toEqual({ path: "C:\\picked" });
	});

	test("a signalled picker never yields a path, whatever exit code came with the signal", () => {
		// A picker killed mid-write still hands back what it had already
		// printed (Bun delivers the partial pipe contents). POSIX reports the
		// kill as 137, which the non-zero rule below would also cancel — the
		// second shape is the one only the signal check catches, and it is why
		// the check does not lean on the 128+signal convention.
		expect(
			mapDialogResult({ stdout: "/home/test/half-writ", exitCode: 137, signalCode: "SIGKILL" }),
		).toEqual({ cancelled: true });
		expect(
			mapDialogResult({ stdout: "/home/test/half-writ", exitCode: 0, signalCode: "SIGKILL" }),
		).toEqual({ cancelled: true });
	});
});

// These are integration pins against the platform clock on purpose: the
// deadline lives inside Bun.spawn (the runtime kills the child), so there is
// no timer in our code to fake. Waits are hundreds of milliseconds and the
// awaited signal is the child's own exit, not a guessed duration.
describe("runDialog — real subprocess deadline", () => {
	test("a dialog that prints a path and exits 0 maps to { path }", async () => {
		const run = await runDialog(
			[process.execPath, "-e", 'process.stdout.write("/home/test/picked")'],
			10_000,
		);
		expect(run).toEqual({ stdout: "/home/test/picked", exitCode: 0, signalCode: null });
		expect(mapDialogResult(run)).toEqual({ path: "/home/test/picked" });
	});

	test("a cancelled dialog (non-zero exit, no signal) is NOT reported as a timeout", async () => {
		// osascript/zenity/kdialog exit non-zero on Cancel. That must stay
		// distinguishable from a killed picker: same {cancelled} answer, but
		// only the kill path is allowed to discard stdout.
		const run = await runDialog([process.execPath, "-e", "process.exit(1)"], 10_000);
		expect(run.exitCode).toBe(1);
		expect(run.signalCode).toBeNull();
		expect(mapDialogResult(run)).toEqual({ cancelled: true });
	});

	test("an idle dialog is killed at the deadline and cancels, keeping its partial stdout out of the result", async () => {
		const started = Bun.nanoseconds();
		const run = await runDialog(
			[
				process.execPath,
				"-e",
				'process.stdout.write("/home/test/partial"); setTimeout(() => {}, 30_000)',
			],
			300,
		);
		const elapsedMs = (Bun.nanoseconds() - started) / 1e6;
		expect(elapsedMs).toBeLessThan(5_000);
		expect(run.signalCode).not.toBeNull();
		// The partial write did arrive — this is exactly why mapDialogResult
		// checks the signal before trusting stdout.
		expect(run.stdout).toBe("/home/test/partial");
		expect(mapDialogResult(run)).toEqual({ cancelled: true });
	}, 15_000);

	test.skipIf(process.platform === "win32")(
		"a dialog that ignores SIGTERM is still killed at the deadline",
		async () => {
			// Bun sends killSignal once and never escalates, so a SIGTERM-only
			// deadline would hang here forever (measured: still alive 2.5s after
			// a 400ms timeout). runDialog asks for SIGKILL for this reason.
			const run = await runDialog(
				[
					process.execPath,
					"-e",
					'process.on("SIGTERM", () => {}); process.on("SIGINT", () => {}); setTimeout(() => {}, 30_000)',
				],
				400,
			);
			expect(run.signalCode).toBe("SIGKILL");
			expect(mapDialogResult(run)).toEqual({ cancelled: true });
		},
		15_000,
	);

	test("a missing dialog binary rejects (so the route answers {error}, not a silent cancel)", async () => {
		await expect(runDialog(["vt-definitely-not-a-real-dialog-binary"], 10_000)).rejects.toThrow();
	});
});

describe("hasLinuxDisplay", () => {
	const origDisplay = process.env.DISPLAY;
	const origWayland = process.env.WAYLAND_DISPLAY;

	afterEach(() => {
		if (origDisplay !== undefined) process.env.DISPLAY = origDisplay;
		else delete process.env.DISPLAY;
		if (origWayland !== undefined) process.env.WAYLAND_DISPLAY = origWayland;
		else delete process.env.WAYLAND_DISPLAY;
	});

	test("returns true when DISPLAY is set (X11)", () => {
		process.env.DISPLAY = ":0";
		delete process.env.WAYLAND_DISPLAY;
		expect(hasLinuxDisplay()).toBe(true);
	});

	test("returns true when WAYLAND_DISPLAY is set (Wayland)", () => {
		delete process.env.DISPLAY;
		process.env.WAYLAND_DISPLAY = "wayland-0";
		expect(hasLinuxDisplay()).toBe(true);
	});

	test("returns false when neither DISPLAY nor WAYLAND_DISPLAY is set (headless)", () => {
		delete process.env.DISPLAY;
		delete process.env.WAYLAND_DISPLAY;
		expect(hasLinuxDisplay()).toBe(false);
	});
});

describe("linuxCmd", () => {
	test("zenity: --file-selection --directory + --title=<prompt>", () => {
		expect(linuxCmd("zenity", "Select folder")).toEqual([
			"zenity", "--file-selection", "--directory", "--title=Select folder",
		]);
	});

	test("kdialog: --getexistingdirectory <HOME> <caption>", () => {
		const origHome = process.env.HOME;
		process.env.HOME = "/home/test";
		try {
			expect(linuxCmd("kdialog", "Select folder")).toEqual([
				"kdialog", "--getexistingdirectory", "/home/test", "Select folder",
			]);
		} finally {
			if (origHome !== undefined) process.env.HOME = origHome;
			else delete process.env.HOME;
		}
	});

	test("kdialog: falls back to / when HOME is unset", () => {
		const origHome = process.env.HOME;
		delete process.env.HOME;
		try {
			expect(linuxCmd("kdialog", "Pick dir")).toEqual([
				"kdialog", "--getexistingdirectory", "/", "Pick dir",
			]);
		} finally {
			if (origHome !== undefined) process.env.HOME = origHome;
			else delete process.env.HOME;
		}
	});
});

/**
 * The fs routes under the composition the app factory really mounts
 * (app-factory.ts: the remote-address middleware first, then the routes):
 * the peer address is injected through the middleware's resolver seam, so a
 * LAN peer and a local peer play without a real socket or a real device.
 */
function fsAppWithPeer(peerIp: string, system?: SystemRuntimeApi) {
	const app = new Hono<{ Variables: { remoteIp: string } }>();
	app.use("*", createRemoteAddressMiddleware(() => peerIp));
	app.route("/", createFsRoutes(system));
	return app;
}

describe("createFsRoutes — Linux + unknown-platform integration", () => {
	const originalPlatform = process.platform;
	const origDisplay = process.env.DISPLAY;
	const origWayland = process.env.WAYLAND_DISPLAY;

	afterEach(() => {
		Object.defineProperty(process, "platform", {
			value: originalPlatform,
			configurable: true,
		});
		if (origDisplay !== undefined) process.env.DISPLAY = origDisplay;
		else delete process.env.DISPLAY;
		if (origWayland !== undefined) process.env.WAYLAND_DISPLAY = origWayland;
		else delete process.env.WAYLAND_DISPLAY;
		_resetLinuxDialogCacheForTests();
	});

	test("Linux without a graphical session → { available: false } (no subprocess spawned)", async () => {
		Object.defineProperty(process, "platform", {
			value: "linux",
			configurable: true,
		});
		delete process.env.DISPLAY;
		delete process.env.WAYLAND_DISPLAY;
		_resetLinuxDialogCacheForTests();

		const app = fsAppWithPeer("127.0.0.1");
		const res = await app.request("/api/fs/native-dialog", { method: "POST" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ available: false });
	});

	test("unknown platform (freebsd) → { available: false }", async () => {
		Object.defineProperty(process, "platform", {
			value: "freebsd",
			configurable: true,
		});

		const app = fsAppWithPeer("127.0.0.1");
		const res = await app.request("/api/fs/native-dialog", { method: "POST" });
		const body = await res.json();
		// Must round-trip through JSON with no undefined fields leaking.
		expect(JSON.parse(JSON.stringify(body))).toEqual({ available: false });
	});
});

// ── SM-6: open-data-dir ─────────────────────────────────────────────────────
//
// The per-platform argv is pinned (the command built, never run); a hostile
// directory name stays ONE argv element, which is the structural no-shell-
// injection guarantee — Bun.spawn execs directly, no shell ever parses it.

describe("openDirCommand — per-platform argv, no shell re-parsing", () => {
	test("each desktop platform gets its file manager with the dir as one argv element", () => {
		expect(openDirCommand("win32", "C:\\VT Data")).toEqual(["explorer.exe", "C:\\VT Data"]);
		expect(openDirCommand("darwin", "/Users/aa/VT Data")).toEqual(["open", "/Users/aa/VT Data"]);
		expect(openDirCommand("linux", "/home/aa/vt data")).toEqual(["xdg-open", "/home/aa/vt data"]);
	});

	test("a hostile directory name is never split into commands", () => {
		const hostile = 'C:\\data & del /f; "quoted" `backtick` $(echo pwned)';
		for (const platform of ["win32", "darwin", "linux"] as const) {
			const argv = openDirCommand(platform, hostile);
			expect(argv.length).toBe(2);
			expect(argv[1]).toBe(hostile);
		}
	});
});

describe("SystemAdapter.openDataDir", () => {
	function adapter(platform: string, spawn: SpawnFn, dataDir = "/vt/data") {
		return new SystemAdapter({ dataDir, platform, spawn });
	}

	test("zero exit → { opened: true }", async () => {
		const seen: string[][] = [];
		const spawn: SpawnFn = async (cmd) => { seen.push(cmd); return { exitCode: 0, stderr: "" }; };
		expect(await adapter("linux", spawn).openDataDir()).toEqual({ opened: true });
		expect(seen).toEqual([["xdg-open", "/vt/data"]]);
	});

	test("non-zero exit is an error outside Windows; explorer's success-shaped 1 is accepted on Windows", async () => {
		const fail: SpawnFn = async () => ({ exitCode: 3, stderr: "no such directory" });
		expect(await adapter("linux", fail).openDataDir()).toEqual({ error: "no such directory" });
		const quiet: SpawnFn = async () => ({ exitCode: 3, stderr: "" });
		expect(await adapter("darwin", quiet).openDataDir()).toEqual({ error: "exit code 3" });
		const explorerish: SpawnFn = async () => ({ exitCode: 1, stderr: "" });
		expect(await adapter("win32", explorerish).openDataDir()).toEqual({ opened: true });
	});

	test("a missing file-manager binary surfaces as { error }, never a throw", async () => {
		const spawn: SpawnFn = async () => { throw new Error("spawn xdg-open ENOENT"); };
		expect(await adapter("linux", spawn).openDataDir()).toEqual({ error: "spawn xdg-open ENOENT" });
	});

	test("android and empty-dir harnesses answer { available: false } without spawning", async () => {
		let calls = 0;
		const spawn: SpawnFn = async () => { calls++; return { exitCode: 0, stderr: "" }; };
		expect(await adapter("android", spawn).openDataDir()).toEqual({ available: false });
		expect(await adapter("linux", spawn, "").openDataDir()).toEqual({ available: false });
		expect(calls).toBe(0);
	});
});

// ── DS-12.5: open-path adapter ──────────────────────────────────────────────
//
// The disk check answers BEFORE the OS is asked: only an existing absolute
// directory opens, through the SAME openDirCommand argv as openDataDir; a
// missing path or a file is the existing failure result and nothing spawns.

describe("SystemAdapter.openPath — an existing directory opens, anything else never spawns (DS-12.5)", () => {
	function adapter(platform: string, spawn: SpawnFn) {
		return new SystemAdapter({ dataDir: "/vt/data", platform, spawn });
	}

	test("an existing directory opens through the SAME per-platform argv as openDataDir", async () => {
		const dir = await mkdtemp(join(tmpdir(), "vt-open-path-"));
		try {
			const seen: string[][] = [];
			const spawn: SpawnFn = async (cmd) => { seen.push(cmd); return { exitCode: 0, stderr: "" }; };
			expect(await adapter("linux", spawn).openPath(dir)).toEqual({ opened: true });
			expect(seen).toEqual([["xdg-open", dir]]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("a missing path is the failure result — the disk check answers before any spawn", async () => {
		let calls = 0;
		const spawn: SpawnFn = async () => { calls++; return { exitCode: 0, stderr: "" }; };
		const missing = join(tmpdir(), "vt-open-path-missing", "nowhere");
		expect(await adapter("linux", spawn).openPath(missing)).toEqual({
			error: `not an existing directory: ${missing}`,
		});
		expect(calls).toBe(0);
	});

	test("a file is the failure result too — only a directory opens", async () => {
		let calls = 0;
		const spawn: SpawnFn = async () => { calls++; return { exitCode: 0, stderr: "" }; };
		const dir = await mkdtemp(join(tmpdir(), "vt-open-path-"));
		const file = join(dir, "plain.txt");
		await Bun.write(file, "not a directory");
		try {
			expect(await adapter("win32", spawn).openPath(file)).toEqual({
				error: `not an existing directory: ${file}`,
			});
			expect(calls).toBe(0);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("createFsRoutes — open-data-dir integration", () => {
	test("delegates to the system adapter; a missing adapter stays available:false", async () => {
		const spawn: SpawnFn = async () => ({ exitCode: 0, stderr: "" });
		const system = new SystemAdapter({ dataDir: "/vt/data", platform: "linux", spawn });
		const app = fsAppWithPeer("127.0.0.1", system);
		const res = await app.request("/api/fs/open-data-dir", { method: "POST" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ opened: true });

		const bare = fsAppWithPeer("127.0.0.1");
		const bareRes = await bare.request("/api/fs/open-data-dir", { method: "POST" });
		expect(await bareRes.json()).toEqual({ available: false });
	});
});

describe("createFsRoutes — open-path integration (DS-12.5)", () => {
	test("a local peer's parsed path reaches the adapter; the result rides in-band", async () => {
		const dir = await mkdtemp(join(tmpdir(), "vt-open-path-"));
		try {
			const seen: string[][] = [];
			const spawn: SpawnFn = async (cmd) => { seen.push(cmd); return { exitCode: 0, stderr: "" }; };
			const system = new SystemAdapter({ dataDir: "/vt/data", platform: "linux", spawn });
			const app = fsAppWithPeer("127.0.0.1", system);
			const res = await app.request("/api/fs/open-path", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ path: dir }),
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ opened: true });
			// The parsed path — the real temp directory on disk, opened through
			// the platform's own argv.
			expect(seen).toEqual([["xdg-open", dir]]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("a relative path refuses on the wire — the contract's own check, before the adapter", async () => {
		const seen: string[][] = [];
		const spawn: SpawnFn = async (cmd) => { seen.push(cmd); return { exitCode: 0, stderr: "" }; };
		const system = new SystemAdapter({ dataDir: "/vt/data", platform: "linux", spawn });
		const app = fsAppWithPeer("127.0.0.1", system);
		const res = await app.request("/api/fs/open-path", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ path: "relatives/only" }),
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: expect.any(String) });
		// The refusal happens before any host work — nothing was asked to open.
		expect(seen).toEqual([]);
	});

	test("a missing adapter answers { available: false } like its sisters", async () => {
		const app = fsAppWithPeer("127.0.0.1");
		const res = await app.request("/api/fs/open-path", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ path: join(tmpdir(), "vt-open-path-absent") }),
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ available: false });
	});
});

// ── DS-12: the direct-local gate on both host routes ─────────────────────────
//
// A host side effect — opening a native OS dialog, launching the file
// manager — answers only to a direct local session. The refusal sentence is
// the OWNER'S DECISION of 2026-12-27, pinned VERBATIM for both routes: the
// ST-import modal renders the route's `error` field directly, so the wording
// is not a free text. "Before any work" is pinned through open-data-dir's
// counting spawn stub; every test runs under linux + no display so a gate
// leak answers { available: false } instead of spawning a real OS picker.

const OWNER_REFUSAL_SENTENCE =
	"Filesystem actions on the host run only on the machine running Vibe Tavern.";

describe("createFsRoutes — the direct-local gate (DS-12)", () => {
	const originalPlatform = process.platform;
	const origDisplay = process.env.DISPLAY;
	const origWayland = process.env.WAYLAND_DISPLAY;

	beforeEach(() => {
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		delete process.env.DISPLAY;
		delete process.env.WAYLAND_DISPLAY;
		_resetLinuxDialogCacheForTests();
	});

	afterEach(() => {
		Object.defineProperty(process, "platform", {
			value: originalPlatform,
			configurable: true,
		});
		if (origDisplay !== undefined) process.env.DISPLAY = origDisplay;
		else delete process.env.DISPLAY;
		if (origWayland !== undefined) process.env.WAYLAND_DISPLAY = origWayland;
		else delete process.env.WAYLAND_DISPLAY;
		_resetLinuxDialogCacheForTests();
	});

	test("a direct local session passes: native-dialog answers in-band, no picker spawned", async () => {
		const app = fsAppWithPeer("127.0.0.1");
		const res = await app.request("/api/fs/native-dialog", { method: "POST" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ available: false });
	});

	test("a LAN token holder is refused by name on native-dialog: 403, the owner's sentence verbatim", async () => {
		const app = fsAppWithPeer("192.168.1.50");
		const res = await app.request("/api/fs/native-dialog", {
			method: "POST",
			headers: { Authorization: "Bearer valid-remote-token" },
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: OWNER_REFUSAL_SENTENCE });
		// The same URL answers differently for a local and a remote peer —
		// no shared cache may hand a 403 to the local session.
		expect(res.headers.get("Cache-Control")).toBe("no-store");
	});

	test("a LAN token holder is refused BEFORE any work on open-data-dir: the file manager never launches", async () => {
		const seen: string[][] = [];
		const spawn: SpawnFn = async (cmd) => {
			seen.push(cmd);
			return { exitCode: 0, stderr: "" };
		};
		const system = new SystemAdapter({ dataDir: "/vt/data", platform: "linux", spawn });
		const app = fsAppWithPeer("192.168.1.50", system);
		const res = await app.request("/api/fs/open-data-dir", {
			method: "POST",
			headers: { Authorization: "Bearer valid-remote-token" },
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: OWNER_REFUSAL_SENTENCE });
		expect(seen).toEqual([]);
	});

	test("a LAN token holder is refused BEFORE any work on open-path too: 403, the owner's sentence verbatim, no spawn (DS-12.5)", async () => {
		const seen: string[][] = [];
		const spawn: SpawnFn = async (cmd) => {
			seen.push(cmd);
			return { exitCode: 0, stderr: "" };
		};
		const system = new SystemAdapter({ dataDir: "/vt/data", platform: "linux", spawn });
		const app = fsAppWithPeer("192.168.1.50", system);
		const res = await app.request("/api/fs/open-path", {
			method: "POST",
			headers: { Authorization: "Bearer valid-remote-token", "Content-Type": "application/json" },
			body: JSON.stringify({ path: "C:\\Users\\test\\cards" }),
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: OWNER_REFUSAL_SENTENCE });
		expect(seen).toEqual([]);
	});

	test("a loopback socket carrying a forwarding header is refused too — a proxied local request is not direct-local", async () => {
		const seen: string[][] = [];
		const spawn: SpawnFn = async (cmd) => {
			seen.push(cmd);
			return { exitCode: 0, stderr: "" };
		};
		const system = new SystemAdapter({ dataDir: "/vt/data", platform: "linux", spawn });
		const app = fsAppWithPeer("127.0.0.1", system);
		const res = await app.request("/api/fs/open-data-dir", {
			method: "POST",
			headers: { "X-Forwarded-For": "203.0.113.7" },
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: OWNER_REFUSAL_SENTENCE });
		expect(seen).toEqual([]);
	});
});
