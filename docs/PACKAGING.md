# Packaging Vibe Tavern — Standalone Windows Build

## Overview

Vibe Tavern can be packaged as a standalone Windows application: a single executable (`vibe-tavern.exe`) paired with a pre-built frontend (`web/`), runtime assets (tokenizers, migrations, prompt), and wrapped in an Inno Setup installer. The installer places program files in the user's chosen directory (e.g., `Program Files`), while all user data lives in `%LOCALAPPDATA%\VibeTavern` and survives reinstall/upgrade — a portable installation keeps its data next to the program instead (see *Portable installation* under the Inno Setup Installer section).

## Quick Start

```bash
# 1. Build the standalone distribution
bun run build:standalone

# 2. Test the executable
./out/standalone/vibe-tavern.exe

# 3. Build the installer (requires Inno Setup 6+)
bun run build:installer
```

## Build Commands

| Command | What it does | Output |
|---------|-------------|--------|
| `bun scripts/build.ts prod` | Builds all packages + frontend into `out/` | `out/services/api/`, `out/apps/web/` |
| `bun run build:standalone` | Builds frontend + compiles standalone exe + copies assets | `out/standalone/vibe-tavern.exe` + `out/standalone/web/` + assets |
| `bun run build:installer` | Runs standalone build + Inno Setup | `out/installer/vibe-tavern-setup.exe` |

## Output Structure

### Production bundle (`bun scripts/build.ts prod`)

```
out/
  services/api/
    prod-server.js           ← production entry point
    index.js                  ← API barrel
    script-ai-prompt.md       ← copied from services/api/assets/
    tokenizers/
      claude.json
      llama3.json
      mistral.json
      nemo.json
      qwen2.json
      deepseek.json
      mimo.json
      glm-4.6.json
      command-r.json
      command-a.json
    drizzle/                  ← DB migrations
      meta/_journal.json
      0000_*.sql ... 0012_*.sql
  apps/web/
    index.html                ← frontend entry
    assets/                   ← JS/CSS bundles
```

### Standalone build (`bun run build:standalone`)

```
out/standalone/
  vibe-tavern.exe             ← compiled standalone server
  web/
    index.html                ← frontend entry
    assets/                   ← JS/CSS bundles
  tokenizers/
    claude.json
    llama3.json
    mistral.json
    nemo.json
    qwen2.json
    deepseek.json
    mimo.json
    glm-4.6.json
    command-r.json
    command-a.json
  drizzle/                    ← DB migrations
  script-ai-prompt.md         ← Script AI system prompt
```

### Installer build (`bun run build:installer`)

```
installer/
  vibe-tavern.iss             ← Inno Setup script
  output/
    vibe-tavern-setup.exe     ← distributable installer
```

## Data Directory Conventions

Where an executable keeps its data follows its channel.
The Windows ZIP and the Linux standalone keep the library beside the executable — `<programDir>\data` — and the record of that choice, `.vibe-tavern-location.json`, beside it too; nothing is written to the per-user profile.
The installer's normal variant and the npm package keep the library at the operating system's per-user location (`%LOCALAPPDATA%\VibeTavern` on Windows), because a program folder under Program Files is not writable for the user; the record of that choice is a per-user file outside the movable tree (`%LOCALAPPDATA%\VibeTavernLocation\<channel>.json`).
The installer's *Portable installation* task makes an installed copy behave like the ZIP (see *Portable installation* under the Inno Setup Installer section).
The folder can be changed at run time from Settings → Data — a move, a connect or a portable copy; the rules are in [the backend architecture](architecture/backend.md#data-directory) and the routes in the [API reference](architecture/api-reference.md#data-directory).

| Data | Location |
|------|----------|
| SQLite database | `%LOCALAPPDATA%\VibeTavern\vibe-tavern.db` |
| Avatar/image assets | `%LOCALAPPDATA%\VibeTavern\assets\` |
| Prompt traces | `%LOCALAPPDATA%\VibeTavern\traces\` |
| Debug logs | `%LOCALAPPDATA%\VibeTavern\logs\send-debug.log` |

### OS-specific defaults

| OS | Data directory |
|----|---------------|
| Windows | `%LOCALAPPDATA%\VibeTavern` (or `C:\Users\<user>\AppData\Local\VibeTavern`) |
| macOS | `~/Library/Application Support/VibeTavern` |
| Linux | `~/.local/share/vibe-tavern` (respects `$XDG_DATA_HOME`) |

## Environment Variable Overrides

All paths can be overridden via environment variables:

| Variable | Default | Purpose |
|----------|---------|---------|
| `VIBE_TAVERN_DB_PATH` | `{dataDir}/vibe-tavern.db` | SQLite database file path |
| `VIBE_TAVERN_DATA_DIR` | OS convention (see above) | Root directory for all user data |
| `VIBE_TAVERN_ROOT_DIR` | `process.cwd()` | Root directory for resolving relative paths |
| `VIBE_TAVERN_WEB_DIR` | `web/` next to executable | Frontend static files directory |
| `VIBE_TAVERN_HOST` | `0.0.0.0` | Listen host |
| `VIBE_TAVERN_PORT` | `8787` | Listen port |
| `VIBE_TAVERN_OPEN_BROWSER` | `1` | Set to `0` to suppress auto-open |
| `VIBE_TAVERN_QUOTA_POLLING` | *(unset)* | Set to `0` to skip the provider quota poller (used by `bun run test-instance`, see `docs/guides/running-a-test-instance.md`) |
| `VIBE_TAVERN_ALLOWED_ORIGINS` | *(unset)* | Comma-separated exact origins allowed for intentional split frontend/API deployments (wildcards/paths/credentials are rejected — fail-closed). See "Cross-origin policy" below |
| `VIBE_TAVERN_EXTERNAL_HOST` | *(unset)* | One external hostname admitted by the API Host validation (scheme/port stripped). Needed only when the app is served behind a domain name that is not an IP literal |

## Mobile/LAN Access in Standalone Builds

By default the standalone app listens on `0.0.0.0` with the Mobile Access token as its guard: a phone on the LAN or over Tailscale/VPN can reach it, and a loopback connection needs no token.
To keep it reachable from the same machine only, set the host to loopback before starting:

```powershell
$env:VIBE_TAVERN_HOST = "127.0.0.1"
$env:VIBE_TAVERN_PORT = "8787"
.\vibe-tavern.exe
```

`VIBE_TAVERN_HOST` and `VIBE_TAVERN_PORT` (default `8787`) are read once, at start.

Then open **Mobile Access** in the web UI and scan/copy one of the generated `http(s)://IP:PORT/#token=...` URLs.

Security behavior:

- Local loopback access (`127.0.0.1`/`::1`) bypasses mobile auth.
- Remote `/api/*` access is fail-closed: if no token exists, remote requests return 401.
- Generated QR/copy URLs include the current token in the hash; the browser stores it locally and sends it via `Authorization: Bearer` on API requests.
- Regenerate/revoke takes effect immediately without restarting the executable.
- `GET`/`HEAD /api/assets/*` are public for image rendering; uploads and API mutations require auth.

Cross-origin policy:

- The API is **same-origin by default** — no wildcard CORS. Browser requests carrying a foreign `Origin` are rejected with 403 at the request boundary, and `Sec-Fetch-Site: cross-site` is rejected as defense in depth.
- The Host header is validated (DNS-rebinding protection): `localhost`, IP literals, and the configured `VIBE_TAVERN_EXTERNAL_HOST` pass; arbitrary hostnames fail.
- For an intentional split frontend/API deployment, list the frontend origins exactly in `VIBE_TAVERN_ALLOWED_ORIGINS` (e.g. `https://vt.example.com`). Preflights and CORS headers are granted only to those origins.
- Non-browser clients (no `Origin` header) pass the origin gate; the mobile token boundary still applies to remote requests.

Outbound provider proxies: provider-bound traffic (generation, probes, model lists, test chats) can route through named HTTP/HTTPS/SOCKS5 proxies managed in **Tweaks → Proxies**; each provider selects `Use global default` / `Direct connection` / a named proxy. SOCKS5 proxies are HTTPS-endpoints-only (see `docs/architecture/backend.md` → *Outbound Provider Proxy*). Update checks and local API calls are never proxied.

If the page loads but mobile requests fail, check that the OS firewall allows inbound TCP traffic on `VIBE_TAVERN_PORT` and that the phone can reach the selected LAN/Tailscale IP.

## Inno Setup Installer

### Prerequisites

- [Inno Setup 6+](https://jrsoftware.org/isinfo.php) installed
- ISCC.exe on PATH, or set `ISCC_PATH` environment variable

### Building

```bash
bun run build:installer
```

### What the installer does

1. Installs `vibe-tavern.exe`, `web/`, `tokenizers/`, `drizzle/`, and `script-ai-prompt.md` to user-chosen directory
2. Writes a hidden `.vibe-tavern-install` marker next to the executable so the app can tell it was installed by Inno Setup (not written when the portable task below is selected)
3. Creates desktop shortcut (optional, unchecked by default)
4. Creates Start Menu entry
5. Offers to launch the app after installation

### What the installer does NOT do

- Does NOT create or modify files in `%LOCALAPPDATA%` — data is created by the app on first run
- Does NOT delete user data on uninstall — `%LOCALAPPDATA%\VibeTavern` is preserved, and the uninstaller removes only the program files plus the installer's own marker
- Does NOT install system services, drivers, or registry keys beyond uninstaller registration

### Portable installation

The installer offers an *Installation type* group with a **Portable installation — keep my data next to the program** task (unchecked by default).
With the task checked, the installer writes no `.vibe-tavern-install` marker and removes one left by a previous normal installation, so the app classifies itself as standalone and behaves exactly like the ZIP: data and the `.vibe-tavern-location.json` record live next to `vibe-tavern.exe`.
The tasks page refuses a portable install under Program Files (a portable installation keeps its data next to the program, and Program Files does not allow that); a silent install (`/TASKS=portable`) fires no wizard events, so under Program Files it installs as a normal installed copy.
Changing the variant at a reinstall moves no data: after a switch to portable, the app's first-use screen offers to copy a ready library; after a switch to installed, the old beside-executable folder can be connected from Settings → Data.

### Customizing the installer

Edit `installer/vibe-tavern.iss` to change:
- `AppVersion` — update for each release
- `AppPublisher` — your organization name
- `SetupIconFile` — path to an `.ico` file for the installer and app icon
- `AppId` — unique GUID (change only if creating a distinct product)

## Architecture

### Standalone vs Dev vs Prod

| Mode | Entry point | Data paths | Frontend |
|------|------------|-----------|----------|
| Dev | `apps/web/dev-server.ts` (via `bun run dev`) — HMR frontend + API in-process | `data/` relative to project root | Bun dev server with HMR (:4173) |
| Prod | `out/services/api/prod-server.js` | `data/` + env vars | `out/apps/web/` |
| Standalone | `out/standalone/vibe-tavern.exe` | `%LOCALAPPDATA%\VibeTavern` (installed default) or beside the executable (portable install, ZIP) | baked into the exe; a `web/` folder next to it overrides it file by file |

All three modes share the same DI wiring, services, and app factory. The only difference is how directories are resolved at startup.

### Response compression

The web build emits optional `.br` and `.gz` siblings beside compressible JS, CSS, SVG, JSON and raw TTF/OTF files in `assets/` and `fonts/`.
Already-compressed formats (including WOFF/WOFF2) and source maps are excluded, and a variant is written only when it is smaller than the original.
Standalone, installer and Android packaging copy the whole frontend tree, including these siblings; the standalone executable also embeds that tree.
On-disk Bun asset routes negotiate Brotli/gzip by `Accept-Encoding`, retain the original MIME, and revalidate each representation separately with `Vary: Accept-Encoding`.
Missing or older siblings fall back to the original file without a restart, and range requests retain the original raw-file behavior.
The embedded/Hono fallback compresses responses on demand through Hono's default middleware, which also compresses API JSON but excludes SSE and JSONL streams.
`index.html` keeps its content-derived weak validator.

### The Chinese fonts

`apps/web/public/fonts/zh-cn/` is part of the web build's static tree: 121 woff2 slices of two open fonts — Noto Sans SC for the interface and LXGW WenKai for reading — with their two OFL texts and `VERSION`, which names the pinned sources.
The folder is about 8.6 MB; no slice exceeds 120 KB, and a browser fetches a slice only when the page shows a character inside its `unicode-range`, under `html:lang(zh)` alone.
The slices are already compressed, so the precompression step leaves them alone.
Every packaging mode carries them with the rest of the frontend tree; `scripts/zh-cn-fonts.test.ts` fails on a slice outside the stylesheet or over either size limit.
The guide is [The Simplified Chinese locale](guides/zh-cn-locale.md).

### Path resolution flow

```
standalone-server.ts / prod-server.ts
  → resolveStandalonePaths() / env vars   // resolves all dirs from env/OS
  → startServerRuntime(config)
    → Bun.serve() with loading-placeholder handler  // port binds IMMEDIATELY
    → createRuntimeStore(dataDir)                   // creates DB in data dir
    → SessionRuntime({ dataDir })                   // passes to file store + prompt service
    → configureLogDir(logsDir)                      // sets debug log path
    → AssetService(assetsDir)                       // sets avatar path
    → createApp({ staticDir })                      // serves frontend from webDir
    → swap fetch handler to app.fetch               // real Hono app takes over
```

### Startup checks

All server modes run `runStartupFileChecks()` during Phase 2 initialization — **after** the port is already bound and serving the loading placeholder. This verifies the existence and readability of:

- Data directory + asset subdirectory
- Database file (or confirms it will be created)
- Migrations directory + journal + SQL files
- Tokenizer files (`claude.json`, `llama3.json`, `mistral.json`, `nemo.json`, `qwen2.json`, `deepseek.json`, `mimo.json`, `glm-4.6.json`, `command-r.json`, `command-a.json`)
- Script AI prompt (`script-ai-prompt.md`)
- Web bundle + `index.html` (if applicable)

The checks are advisory — missing files produce warnings in the log. If a later initialization step (DB open, migration, tokenizer warmup) fails, the loading handler is swapped to a static 500 error page instead of the process crashing. The user sees "Vibe Tavern failed to start" in their browser.

### Restore and restart

A confirmed replace is staged while the server runs and applied at the next start.
A merge is not: it applies while the server runs, blocks the interface for its duration, and restarts nothing on any channel.
After a replace the process exits with code 75 — its restart request, `RESTART_REQUESTED_EXIT_CODE` in `services/api/src/domain/update/update-orchestrator.ts` — and never starts itself again (AD-011).
The standalone Windows build has no supervisor, so after a replace the executable is started again by hand.
Where a supervisor exists it reads that one code: the Android launcher starts the server again once, and a container with the shipped `restart: unless-stopped` policy comes back on any exit.
The open page waits for the server and reloads by itself; after a merge it reloads onto the recorded outcome with no wait.

## Troubleshooting

### `bun build --compile` fails

- Ensure all dependencies are installed: `bun install`
- Check for native `.node` modules — `bun:sqlite` is built-in and works, but third-party native modules may not
- Run `bun build services/api/src/server/standalone-server.ts --outfile test.exe --compile` directly to see detailed errors

### Exe starts but frontend not found

The exe carries the whole frontend: `bun run build:standalone` hands `out/apps/web` to the compile step as an asset directory, and the server serves those files through `Bun.embeddedFiles` (`services/api/src/server/embedded-web-assets.ts`). A missing `web/` folder is therefore not a problem — the startup log says `Static: (embedded in the executable — N file(s))`.

- A `web/` folder next to the exe (or `VIBE_TAVERN_WEB_DIR`) still wins per file, which is how a frontend can be hot-patched without recompiling. A stale folder there serves stale UI.
- If the log says `(not built — API-only mode)` instead, the binary was compiled without the asset directory; rebuild with `bun run build:standalone`.

### Database not created

- Check that the data directory is writable
- On Windows: ensure `%LOCALAPPDATA%` resolves correctly (run `echo %LOCALAPPDATA%` in cmd)
- Set `VIBE_TAVERN_DATA_DIR` to a known writable path for testing

### Port already in use

- Set `VIBE_TAVERN_PORT` to a different port
- Or kill the existing process: `netstat -ano | findstr :8787`

### Inno Setup not found

- Install from https://jrsoftware.org/isinfo.php
- Or set `ISCC_PATH` to the full path of `ISCC.exe`
- Default search paths: `C:\Program Files (x86)\Inno Setup 6\ISCC.exe`

### Migration errors on startup

- Check `[startup-check]` lines in the console output — they show the resolved migrations path and file count
- Ensure `drizzle/` directory with SQL files exists next to the executable (standalone) or in `out/services/api/drizzle/` (prod)
- The startup check logs the exact path it's looking for
