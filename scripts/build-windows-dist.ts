/**
 * Windows distribution archive build for Vibe Tavern.
 *
 * Mirrors scripts/build-linux-dist.ts for Windows. Produces a
 * self-contained archive a user can download, extract, and run:
 *   - out/windows-dist/                (the composed distribution)
 *   - out/vibe-tavern-windows-x64.zip
 *
 * The payload — the compiled executable and the runtime trees beside it —
 * is not spelled here: the ONE accounting is the verified Windows payload
 * inventory (`services/api/src/domain/data-directory/
 * windows-payload-inventory.ts`, DS-9 of the data-directory switch plan),
 * consumed through `scripts/_windows-payload.ts`. The trees are composed
 * from the repository's sources, the executable is compiled in, and the
 * built distribution is verified through the inventory before the archive
 * is written — a payload that cannot run is never packaged.
 *
 * What the archive holds beside the payload: the fresh-install seed under
 * `data/` — a package marker (DS-3 of the data-directory switch plan),
 * never user data: absent in the installer, skipped by every updater swap
 * (data/ is protected), and excluded from backups (DATA_DIR_EXCLUSIONS) —
 * and the shipped payload manifest at the root (DS-9 part 3): the
 * verified inventory, the ground truth the extracted program is checked
 * against.
 *
 * Usage:
 *   bun run build:windows-dist
 *
 * The archive contains ONLY runtime files — no Docker configs,
 * no source code, no node_modules, no dev tooling.
 */

import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { VERSION } from "./_version.js";
import { serverCompileBuildOptions, serverCompileTrimOptions } from "./_server-compile.js";
import { composeWindowsPayload, repoWindowsPayloadSources, verifyAndShipWindowsPayload } from "./_windows-payload.js";
import { WINDOWS_EXECUTABLE_NAME } from "../services/api/src/domain/data-directory/windows-payload-inventory.js";
import { writeFreshInstallSeed } from "../services/api/src/server/data-directory/fresh-install-seed.js";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "out");
const DIST = join(OUT, "windows-dist");
const ARCHIVE = join(OUT, "vibe-tavern-windows-x64.zip");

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

	// ── Step 3: Compose the payload trees (the inventory's list) ───────────

	await step("Composing the payload trees (the inventory's list)", async () => {
		const targets = await composeWindowsPayload(DIST, repoWindowsPayloadSources(ROOT));
		for (const target of targets) {
			console.log(`   → ${target}`);
		}
	});

	// ── Step 4: Write the ZIP-only fresh-install seed ───────────────────────

	// DS-3 of the data-directory switch plan: the package-only marker under
	// the updater-protected data/ root. A first boot reads it to tell a
	// fresh extraction from a legacy install (server/data-directory/
	// first-use.ts consumes it). The installer never carries one, and a
	// self-update never plants one — the swap skips the whole data/ tree.
	await step("Writing the fresh-install seed (ZIP-only)", async () => {
		const seedPath = await writeFreshInstallSeed(DIST);
		console.log(`   → ${seedPath}`);
	});

	// ── Step 5: Compile standalone binary ──────────────────────────────────

	await step("Compiling standalone binary", async () => {
		const entrypoint = join(ROOT, "services", "api", "src", "server", "standalone-server.ts");
		// The shipped name is the inventory's own (one spelling, where the
		// payload is defined); Bun appends `.exe` at compile time, so the
		// build's outfile is the name without it.
		const finalOutfile = join(DIST, WINDOWS_EXECUTABLE_NAME);
		const outfile = finalOutfile.replace(/\.exe$/, "");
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
				// Trim is a compile-level option in the Bun.build API — spread from
				// the shared const (see _server-compile.ts for the trim rationale).
				...serverCompileTrimOptions,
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

	// ── Step 6: Verify the built distribution and ship its manifest ─────────

	// DS-9: the archive ships only a payload the inventory proves runnable —
	// the executable and every loader's probe answered present on the tree
	// this build just produced. A refusal names the missing resource; the
	// step() above turns it into exit 1. The verified inventory then ships
	// BESIDE the payload as the manifest (DS-9 part 3) — the ground truth
	// the extracted program is checked against.
	await step("Verifying the built distribution and shipping its manifest", async () => {
		const inventory = await verifyAndShipWindowsPayload(DIST);
		const megabytes = (inventory.totalBytes / (1024 * 1024)).toFixed(1);
		console.log(`   → ${inventory.entries.length} payload files, ${megabytes} MB — verified, manifest shipped`);
	});

	// ── Step 7: Create zip archive (PowerShell Compress-Archive) ────────────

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
	console.log(`     Double-click ${WINDOWS_EXECUTABLE_NAME}`);
	console.log("\n   The server starts on http://127.0.0.1:8787");
}

main();
