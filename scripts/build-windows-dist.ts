/**
 * Windows distribution archive build for Vibe Tavern.
 *
 * Mirrors scripts/build-linux-dist.ts for Windows. Produces a
 * self-contained archive a user can download, extract, and run:
 *   - out/windows-dist/vibe-tavern.exe   (compiled standalone server)
 *   - out/windows-dist/web/              (pre-built frontend SPA)
 *   - out/windows-dist/tokenizers/       (runtime tokenizer JSON files)
 *   - out/windows-dist/drizzle/          (SQLite DB migrations)
 *   - out/windows-dist/prompts/          (AI assistant prompt files)
 *   - out/windows-dist/data/             (the ZIP-only fresh-install seed)
 *   - out/vibe-tavern-windows-x64.zip
 *
 * Usage:
 *   bun run build:windows-dist
 *
 * The archive contains ONLY runtime files — no Docker configs,
 * no source code, no node_modules, no dev tooling. The one thing beyond
 * runtime files is the fresh-install seed under data/ — a package marker
 * (DS-3 of the data-directory switch plan), never user data: absent in the
 * installer, skipped by every updater swap (data/ is protected), and
 * excluded from backups (DATA_DIR_EXCLUSIONS).
 */

import { cp, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathExists } from "./_fs.js";
import { copyPromptAssets } from "./_prompt-assets.js";
import { VERSION } from "./_version.js";
import { serverCompileBuildOptions } from "./_server-compile.js";
import { writeFreshInstallSeed } from "../services/api/src/server/data-directory/fresh-install-seed.js";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "out");
const DIST = join(OUT, "windows-dist");
const ARCHIVE = join(OUT, "vibe-tavern-windows-x64.zip");
const WEB_SOURCE = join(ROOT, "out", "apps", "web");
const WEB_TARGET = join(DIST, "web");

async function step(label: string, fn: () => Promise<void>) {
	console.log(`\n🔨 ${label}`);
	try {
		await fn();
	} catch (e) {
		console.error(`❌ ${label} failed:`, e);
		process.exit(1);
	}
}

async function run(command: string[], cwd = ROOT) {
	const proc = Bun.spawn(command, {
		cwd,
		stdout: "inherit",
		stderr: "inherit",
		stdin: "inherit",
	});
	const exitCode = await proc.exited;
	if (exitCode !== 0) {
		throw new Error(`${command.join(" ")} exited with code ${exitCode}`);
	}
}

async function copyRequiredDir(source: string, target: string, label: string) {
	if (!(await pathExists(source))) {
		throw new Error(`${label} source not found: ${source}`);
	}
	await cp(source, target, { recursive: true });
	console.log(`   → ${target}`);
}

async function main() {
	console.log("📦 Vibe Tavern — Windows Distribution Build\n");
	console.log(`   Version: ${VERSION}`);
	console.log(`   Output:  ${DIST}`);
	console.log(`   Archive: ${ARCHIVE}`);

	// ── Step 1: Clean previous output ─────────────────────────────────────

	await step("Cleaning previous build", async () => {
		await rm(DIST, { recursive: true, force: true });
		await rm(ARCHIVE, { force: true });
		await mkdir(DIST, { recursive: true });
	});

	// ── Step 2: Build frontend ─────────────────────────────────────────────

	await step("Building frontend (Bun build)", async () => {
		await run(["bun", "run", "--filter", "@vibe-tavern/web", "build"]);
	});

	// ── Step 3: Copy frontend ──────────────────────────────────────────────

	await step("Copying frontend to distribution", async () => {
		if (!(await Bun.file(join(WEB_SOURCE, "index.html")).exists())) {
			throw new Error(`Frontend not found at ${WEB_SOURCE}. Build may have failed.`);
		}
		await cp(WEB_SOURCE, WEB_TARGET, { recursive: true });
		console.log(`   → ${WEB_TARGET}`);
	});

	// ── Step 4: Copy tokenizer files ───────────────────────────────────────

	await step("Copying tokenizer files", async () => {
		await copyRequiredDir(
			join(ROOT, "services", "api", "assets", "tokenizers"),
			join(DIST, "tokenizers"),
			"Tokenizer",
		);
	});

	// ── Step 5: Copy AI assistant prompt files ─────────────────────────────

	await step("Copying AI assistant prompt files", async () => {
		const promptDir = join(ROOT, "services", "api", "assets");
		// Flat *.md + every nested prompt tree (coauthor/, experience-copilot/)
		// via the shared copier — see _prompt-assets.ts history.
		const targets = await copyPromptAssets(promptDir, join(DIST, "prompts"));
		for (const target of targets) {
			console.log(`   → ${target}`);
		}
	});

	// ── Step 6: Copy DB migrations ─────────────────────────────────────────

	await step("Copying DB migrations", async () => {
		await copyRequiredDir(
			join(ROOT, "packages", "db", "drizzle"),
			join(DIST, "drizzle"),
			"DB migrations",
		);
	});

	// ── Step 7: Write the ZIP-only fresh-install seed ───────────────────────

	// DS-3 of the data-directory switch plan: the package-only marker under
	// the updater-protected data/ root. A first boot reads it to tell a
	// fresh extraction from a legacy install (server/data-directory/
	// first-use.ts consumes it). The installer never carries one, and a
	// self-update never plants one — the swap skips the whole data/ tree.
	await step("Writing the fresh-install seed (ZIP-only)", async () => {
		const seedPath = await writeFreshInstallSeed(DIST);
		console.log(`   → ${seedPath}`);
	});

	// ── Step 8: Compile standalone binary ──────────────────────────────────

	await step("Compiling standalone binary", async () => {
		const entrypoint = join(ROOT, "services", "api", "src", "server", "standalone-server.ts");
		const outfile = join(DIST, "vibe-tavern"); // Bun appends .exe on Windows
		const finalOutfile = join(DIST, "vibe-tavern.exe");
		const iconPath = join(ROOT, "apps", "web", "public", "logo.ico");

		if (!(await Bun.file(entrypoint).exists())) {
			throw new Error(`Entrypoint not found: ${entrypoint}`);
		}

		const result = await Bun.build({
			entrypoints: [entrypoint],
			...serverCompileBuildOptions,
			define: {
				VIBE_TAVERN_VERSION: `"${VERSION}"`,
			},
			compile: {
				outfile,
				windows: {
					icon: iconPath,
					title: "Vibe Tavern",
					description: "A lightweight, self-hosted AI roleplay platform",
				},
			},
		});

		if (!result.success) {
			console.error("Build failed:");
			for (const msg of result.logs) {
				console.error(msg);
			}
			throw new Error("Bun.build API failed");
		}

		if (!(await Bun.file(finalOutfile).exists())) {
			throw new Error(`Expected output not found: ${finalOutfile}`);
		}

		console.log(`   → ${finalOutfile}`);
	});

	// ── Step 9: Create zip archive (PowerShell Compress-Archive) ────────────

	await step("Packaging archive", async () => {
		await run([
			"powershell",
			"-NoProfile",
			"-Command",
			`Compress-Archive -Path '${join(DIST, "*")}' -DestinationPath '${ARCHIVE}' -Force`,
		]);
		console.log(`   → ${ARCHIVE}`);
	});

	// ── Done ───────────────────────────────────────────────────────────────

	console.log("\n✅ Windows distribution build complete!");
	console.log(`   Archive: ${ARCHIVE}`);
	console.log("\n   To run:");
	console.log("     Extract vibe-tavern-windows-x64.zip");
	console.log("     Double-click vibe-tavern.exe");
	console.log("\n   The server starts on http://127.0.0.1:8787");
}

main();
