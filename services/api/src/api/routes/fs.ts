import { Hono, type MiddlewareHandler } from "hono";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unlink } from "node:fs/promises";
import { fsOpenPathRequestSchema } from "@vibe-tavern/api-contracts";
import type { SystemRuntimeApi } from "../contract/system-api.js";
import { isDirectLocalRequest } from "../../domain/mobile-access/direct-local.js";

/**
 * Native OS filesystem dialog routes.
 *
 * Three endpoints, all behind the direct-local gate below (DS-12 — host side
 * effects answer only to the machine the server runs on):
 * `POST /api/fs/native-dialog` opens the OS's
 * native folder picker and returns the selected path. Used by the SillyTavern
 * folder import flow (`StFolderImport`) to obtain a filesystem path without a
 * browser-side `webkitdirectory` picker — the backend then reads the folder
 * directly via `scanSillyTavernDirectory` / `importSillyTavernDirectory`;
 * `POST /api/fs/open-data-dir` (SM-6) opens the data directory in the OS file
 * manager — documented at its route;
 * `POST /api/fs/open-path` (DS-12.5) opens ONE client-named existing
 * directory in the OS file manager — documented at its route.
 *
 * Platform coverage:
 *   - win32   → PowerShell `System.Windows.Forms.FolderBrowserDialog` (real).
 *   - darwin  → `osascript` `choose folder` (real).
 *   - linux   → `zenity --file-selection --directory` (GTK desktops: GNOME, XFCE,
 *               Hyprland-with-GTK) or `kdialog --getexistingdirectory` (KDE).
 *               Detected at first call and cached for the process lifetime.
 *               Falls back to `{ available: false }` if neither binary is on PATH
 *               or no graphical session is available (headless server / SSH
 *               without X or Wayland forwarding) — the frontend then shows a
 *               manual path-entry fallback.
 *   - other   → `{ available: false }` (no native dialog available).
 *
 * No request body — the dialog IS the input. POST not GET because it triggers
 * the side effect of opening a modal OS dialog (and GET would be cached).
 *
 * ── Windows compiled-binary fix ──────────────────────────────────────────
 * Spawning `powershell.exe` directly from a Bun-compiled standalone binary
 * (the production deployment shape) FAILS to show the dialog: the compiled
 * binary runs without a GUI desktop station, the child PowerShell inherits
 * that non-interactive station, and `FolderBrowserDialog.ShowDialog()` hangs
 * indefinitely without ever painting. (Plain `bun` in dev works because the
 * dev process is attached to an interactive console.)
 *
 * The fix is to launch via `cmd /c start /WAIT` — `start` reparents the
 * PowerShell process to the explorer/interactive desktop station, so the
 * dialog becomes visible. Side effect: `start` detaches the child from the
 * parent's stdio, so we cannot read the selected path from the Bun spawn's
 * stdout pipe. Instead the PowerShell script writes the result to a temp
 * file, and we read it back after the child exits. Cancel is signalled by an
 * empty file (the script's `if`-branch only writes on OK).
 */

/** 5 minutes. The user may walk away from the picker; we don't want to hang. */
const NATIVE_DIALOG_TIMEOUT_MS = 5 * 60 * 1000;

type NativeDialogResult =
	| { path: string }
	| { cancelled: true }
	| { available: false }
	| { error: string };

interface DialogRunResult {
	/** The dialog's textual output: the selected path on success, or empty on cancel. */
	stdout: string;
	exitCode: number | null;
	/**
	 * Set when the process died from a signal - for this module that means the
	 * deadline below fired, since nothing else signals the picker. A timeout
	 * kill surfaces as `signalCode: "SIGKILL"` with `exitCode: 137`, so the
	 * exit code alone cannot separate "killed" from "cancelled".
	 */
	signalCode: Bun.Subprocess["signalCode"];
}

/**
 * Spawn a dialog subprocess under a hard deadline.
 *
 * We use async `Bun.spawn` (not `spawnSync`) deliberately: the dialog blocks on
 * user interaction, which would block the entire event loop under `spawnSync` —
 * unacceptable for a server that must keep serving other requests while the
 * picker is open.
 *
 * `timeout` + `killSignal` replace a hand-rolled setTimeout/kill/`settled`
 * race. `killSignal: "SIGKILL"` is load-bearing, not decoration: measured on
 * Bun 1.4.2, the default SIGTERM is sent once and never escalated, so a child
 * that ignores it keeps running and `proc.exited` never settles — the request
 * would hang where the old code resolved at the deadline (probe: a
 * SIGTERM-ignoring child was still alive 2.5s after a 400ms timeout; with
 * SIGKILL it exited in 402ms).
 *
 * `Bun.spawn` throws synchronously when the command is missing, which rejects
 * this promise — the callers surface a real `{error}` rather than a silent
 * `{cancelled}`.
 *
 * Exported so the deadline and the cancel path can be pinned against real
 * subprocesses; the OS pickers themselves need a human to click.
 */
export async function runDialog(cmd: string[], ms: number): Promise<DialogRunResult> {
	const proc = Bun.spawn(cmd, {
		stdout: "pipe",
		stderr: "pipe",
		timeout: ms,
		killSignal: "SIGKILL",
	});
	const [stdout, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		proc.exited,
	]);
	return { stdout, exitCode, signalCode: proc.signalCode };
}

// ── Platform commands ──────────────────────────────────────────────────────
// macOS: `osascript` exits non-zero on Cancel; the selected path (POSIX form,
// trailing newline trimmed) arrives on stdout.
const MACOS_CMD = (prompt: string) => [
	"osascript",
	"-e",
	`POSIX path of (choose folder with prompt "${prompt.replace(/"/g, "\\\"")}")`,
];

/**
 * Build the Windows command for a single native folder-picker invocation.
 *
 * See the file-level doc comment for why this routes through
 * `cmd /c start /WAIT` and a temp file instead of spawning PowerShell
 * directly: a Bun-compiled standalone binary has no interactive desktop
 * station, so a direct PowerShell child cannot paint FolderBrowserDialog.
 * `start` reparents PowerShell to the interactive desktop station; the
 * selected path is written to `outFile` (empty file = user cancelled).
 *
 * Returns the full argv to pass to `Bun.spawn`. The caller owns `outFile`'s
 * lifecycle (create empty before spawn, read+unlink after).
 */
function windowsCmd(outFile: string): string[] {
	const outFilePosix = outFile.replace(/\\/g, "/");
	const psScript =
		"Add-Type -AssemblyName System.Windows.Forms;"
		+ "[System.Windows.Forms.Application]::EnableVisualStyles();"
		+ "$d = New-Object System.Windows.Forms.FolderBrowserDialog;"
		+ "$d.Description = 'Select folder';"
		+ "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK)"
		+ `{ Set-Content -Path '${outFilePosix}' -Value $d.SelectedPath -NoNewline }`;
	return [
		"cmd", "/c", "start", "/WAIT", "",
		"powershell.exe", "-NoProfile", "-NoLogo", "-WindowStyle", "Hidden",
		"-Command", psScript,
	];
}

// ── Linux (zenity / kdialog) ───────────────────────────────────────────────
//
// Unlike the XDG Desktop Portal (org.freedesktop.portal.FileChooser), which
// requires async D-Bus signal handling impractical from a Bun shell-out,
// zenity and kdialog are synchronous CLI tools that print the selected path
// to stdout and exit 0 on OK / 1 on Cancel — fitting the existing
// mapDialogResult contract exactly.
//
//   - zenity  ships with GNOME/XFCE and most GTK-based desktops. Works under
//             X11 and Wayland (GTK auto-detects the backend).
//   - kdialog ships with KDE. Works under X11 and Wayland (Qt auto-detects).
//
// Together they cover GNOME, KDE, XFCE, Cinnamon, MATE, Hyprland, Sway, and
// other XDG-compliant desktops. A headless server (no DISPLAY / WAYLAND_DISPLAY)
// gets { available: false } so the frontend falls back to manual path entry.

/** Cache of the detected dialog tool, or null if none was found. Undefined = not yet checked. */
let cachedLinuxTool: "zenity" | "kdialog" | null | undefined;

/**
 * Detect the best available native folder-dialog CLI on Linux. Returns the
 * first of `zenity`, `kdialog` found on PATH, or null if neither is installed.
 * Cached after first detection — a missing tool won't appear mid-session, and
 * re-running `command -v` on every request would add a sync spawn to a hot path.
 */
export function detectLinuxDialogTool(): "zenity" | "kdialog" | null {
	if (cachedLinuxTool !== undefined) return cachedLinuxTool;
	try {
		// `command -v` prints the path of the first found binary; we only care
		// which name matched. Sync spawn is fine — instant and cached after.
		const proc = Bun.spawnSync(["sh", "-c", "command -v zenity kdialog 2>/dev/null"]);
		const found = proc.stdout.toString().trim();
		if (found.includes("zenity")) cachedLinuxTool = "zenity";
		else if (found.includes("kdialog")) cachedLinuxTool = "kdialog";
		else cachedLinuxTool = null;
	} catch {
		cachedLinuxTool = null;
	}
	return cachedLinuxTool;
}

/**
 * Check whether a graphical session is available. On a headless Linux server
 * (no DISPLAY and no WAYLAND_DISPLAY), native dialogs cannot run — the caller
 * returns { available: false } so the frontend falls back to manual path entry.
 */
export function hasLinuxDisplay(): boolean {
	return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

/**
 * Build the Linux command for a native folder-picker invocation.
 *
 * Both zenity and kdialog print the selected path to stdout (trailing newline
 * trimmed by mapDialogResult) and exit 0 on OK / non-zero on Cancel, so the
 * existing mapDialogResult(run) path handles them with no special-casing.
 */
export function linuxCmd(tool: "zenity" | "kdialog", prompt: string): string[] {
	if (tool === "zenity") {
		return ["zenity", "--file-selection", "--directory", `--title=${prompt}`];
	}
	// kdialog: <startDir> <caption>. HOME (or /) is a reasonable start point.
	const startDir = process.env.HOME ?? "/";
	return ["kdialog", "--getexistingdirectory", startDir, prompt];
}

/** Reset the cached tool detection. Tests only — production never needs this. */
export function _resetLinuxDialogCacheForTests(): void {
	cachedLinuxTool = undefined;
}

/**
 * The ONE native folder selection (DS-12's reuse: the recovery surface's
 * `find_folder` runs THIS picker through its composition's seam — never a
 * second dialog implementation). Exported for the data-directory recovery
 * composition; the route below stays its only in-process caller.
 */
export async function openNativeFolderDialog(platform: string = process.platform): Promise<NativeDialogResult> {
	if (platform === "win32") {
		// Run via `cmd /c start /WAIT` + temp file (see windowsCmd doc comment).
		// The temp file carries the selected path because `start` detaches the
		// child from our stdout pipe — reading it back after exit is the only
		// way to recover the result. The empty-file sentinel = cancel.
		const outFile = join(tmpdir(), `vt-native-dialog-${crypto.randomUUID()}.txt`);
		try {
			await Bun.write(outFile, "");
		} catch (e) {
			return { error: e instanceof Error ? e.message : String(e) };
		}
		const cmd = windowsCmd(outFile);
		try {
			const run = await runDialog(cmd, NATIVE_DIALOG_TIMEOUT_MS);
			let fileContent = "";
			try {
				fileContent = await Bun.file(outFile).text();
			} catch {
				// reading the result file failed — treat as cancel; mapDialogResult
				// will surface {cancelled} which is the safest fallback.
			}
			return mapDialogResult(run, fileContent);
		} catch (e) {
			return { error: e instanceof Error ? e.message : String(e) };
		} finally {
			try { await unlink(outFile); } catch {
				// best-effort cleanup — temp file may already be gone.
			}
		}
	}

	if (platform === "darwin") {
		// macOS: direct osascript; stdout carries the POSIX path.
		try {
			const run = await runDialog(MACOS_CMD("Select folder"), NATIVE_DIALOG_TIMEOUT_MS);
			return mapDialogResult(run);
		} catch (e) {
			return { error: e instanceof Error ? e.message : String(e) };
		}
	}

	if (platform === "linux") {
		// Headless server (no DISPLAY / WAYLAND_DISPLAY) → no native dialog possible.
		if (!hasLinuxDisplay()) return { available: false };
		const tool = detectLinuxDialogTool();
		// No zenity/kdialog installed → frontend falls back to manual path entry.
		if (!tool) return { available: false };
		try {
			const run = await runDialog(linuxCmd(tool, "Select folder"), NATIVE_DIALOG_TIMEOUT_MS);
			return mapDialogResult(run);
		} catch (e) {
			return { error: e instanceof Error ? e.message : String(e) };
		}
	}

	// Unknown platform (freebsd, etc.) — no native dialog available.
	return { available: false };
}

/**
 * Map a finished (or killed) dialog subprocess into the response union.
 * Pure — extracted so the cancel/success/timeout logic is testable without
 * spawning a real OS dialog.
 *
 * On Windows the result arrives via `fileContent` (the temp file written by
 * the PowerShell script — `start` detaches the child so stdout is empty); on
 * macOS and Linux it arrives via `run.stdout` (osascript / zenity / kdialog
 * all print the selected path to stdout).
 *
 * @param fileContent Windows only: contents of the temp result file. Empty
 *   means the user cancelled (the script writes only on OK).
 */
export function mapDialogResult(run: DialogRunResult, fileContent?: string): NativeDialogResult {
	// Killed by the deadline in runDialog: treat an idle picker the same as the
	// user walking away. Checked BEFORE stdout because a killed picker still
	// hands back whatever it had already printed (measured), and half-written
	// output is not a selection.
	if (run.signalCode !== null) return { cancelled: true };

	// Prefer the Windows temp-file result when provided (it's authoritative —
	// `start` detaches stdout). Fall back to stdout for macOS / direct spawns.
	const raw = fileContent !== undefined ? fileContent : run.stdout;
	const path = raw.trim();
	// Empty path: Windows script didn't write (Cancel), or macOS osascript
	// returned nothing. Non-zero exit: macOS Cancel signals it this way.
	if (!path || (run.exitCode !== null && run.exitCode !== 0)) {
		return { cancelled: true };
	}
	return { path };
}

/**
 * The direct-local refusal of both host routes below — the owner's sentence,
 * her decision of 2026-12-27, used verbatim. It reaches the user verbatim
 * (the ST-import modal renders this route's `error` field), so it follows the
 * two precedents of its class rather than being a free text:
 * provider-oauth.ts's LOCAL_ADMIN_MESSAGE and recovery-app.ts's
 * RECOVERY_LOCAL_MESSAGE. Exported: the later parts of DS-12 and the
 * interface units read it from here and never re-spell it (the corrections
 * for this batch).
 */
export const HOST_ACTIONS_LOCAL_MESSAGE =
  "Filesystem actions on the host run only on the machine running Vibe Tavern.";

/**
 * The ONE direct-local derivation (direct-local.ts) as a route gate —
 * forks: 1 — data-directory.ts (the same gate over that module's own
 * paths). The
 * same authorization the recovery app and provider-oauth put before their
 * host actions. DS-12: these two routes carried no gate, so a remote token
 * holder over the LAN could open a host dialog or the data folder; a valid
 * mobile token does not make a session local — the loopback socket, the
 * loopback URL host and the absence of forwarding headers do (the app
 * factory's remote-address middleware supplies `remoteIp`; an in-process
 * `app.request` reads "unknown", never local).
 *
 * The refusal is 403 in this module's established in-band `{ error }`
 * vocabulary — NOT the shared `{ error: { kind, message } }` envelope the
 * recovery app uses: the frontend consumers of these routes read `error` as
 * a string (ImportModals.tsx renders it; system-api.ts throws on the non-OK
 * status), and the native-dialog route already answers `{ error: string }`
 * in-band for a failed dialog subprocess. `no-store` because the same URL
 * answers differently for a local and a remote peer.
 */
const requireDirectLocal: MiddlewareHandler = async (c, next) => {
  const directLocal = isDirectLocalRequest({
    remoteIp: c.get("remoteIp"),
    url: new URL(c.req.url),
    headers: c.req.raw.headers,
  });
  if (!directLocal) {
    return c.json({ error: HOST_ACTIONS_LOCAL_MESSAGE }, 403, { "Cache-Control": "no-store" });
  }
  await next();
};

export function createFsRoutes(system?: SystemRuntimeApi) {
  return new Hono()
    // All three routes below trigger host-side side effects (a native OS
    // dialog, the file manager): the gate answers a remote peer by name
    // BEFORE any of that work runs — no dialog is spawned, no file manager
    // is launched.
    // The path is scoped to this module's own prefix, never `*`: routes/index
    // mounts this sub-app at "/", so an unscoped middleware would gate EVERY
    // route of the composed API (the gate round of 2026-12-27 — backup, SSE,
    // assets and every other route answered the fs refusal). provider-oauth
    // scopes its `use` the same way (`${OAUTH_ROOT}/*`).
    .use("/api/fs/*", requireDirectLocal)
    .post("/api/fs/native-dialog", async (c) => {
      const result = await openNativeFolderDialog();
      return c.json(result);
    })
    // SM-6: «Открыть папку данных» — opens the server's data directory in the
    // OS file manager (explorer / open / xdg-open). POST for the same reason
    // as native-dialog: it triggers a host-side side effect.
    .post("/api/fs/open-data-dir", async (c) => {
      if (!system) return c.json({ available: false } as const);
      return c.json(await system.openDataDir());
    })
    // DS-12.5: opens ONE client-named existing directory in the OS file
    // manager — the portable done screen's `settings_data_portable_open_copy`
    // button (DS-13 part 4) asks for the folder its operation published. The
    // body parses through the ONE contract schema (`fsOpenPathRequestSchema`):
    // a relative or otherwise malformed path refuses on the wire (400), never
    // reaching the adapter — whose own disk check keeps a non-directory from
    // any spawn. POST for the same reason as its sisters: a host-side side
    // effect, and GET would be cached.
    .post("/api/fs/open-path", async (c) => {
      const parsed = fsOpenPathRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json(
          { error: "the request body must be one absolute directory path" },
          400,
          { "Cache-Control": "no-store" },
        );
      }
      if (!system) return c.json({ available: false } as const);
      return c.json(await system.openPath(parsed.data.path));
    });
}
