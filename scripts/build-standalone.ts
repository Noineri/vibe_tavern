/**
 * Standalone build pipeline for Vibe Tavern.
 *
 * Produces a self-contained out/standalone/ directory — the tree the
 * installer packages (`installer/vibe-tavern.iss`) and the Windows
 * distribution's program folder. The payload — the compiled executable
 * and the runtime trees beside it — is not spelled here: the ONE
 * accounting is the verified Windows payload inventory
 * (`services/api/src/domain/data-directory/
 * windows-payload-inventory.ts`, DS-9 of the data-directory switch
 * plan), consumed through `scripts/_windows-payload.ts`. The trees are
 * composed from the repository's sources, the executable is compiled in
 * (with the built frontend embedded as well — see the compile step), and
 * a Windows-built tree is verified through the inventory before the
 * build reports done.
 *
 * Usage:
 *   bun scripts/build-standalone.ts
 *
 * Prerequisites:
 *   - Bun runtime
 *   - Frontend must be buildable via "bun run build:web"
 *
 * Output:
 *   out/standalone/
 *     vibe-tavern.exe (compiled standalone server)
 *     the payload trees beside it (the inventory's list, composed by
 *     scripts/_windows-payload.ts)
 *     the shipped payload manifest — the verified inventory beside the
 *     payload, packaged by the installer and checked against afterwards
 */

import { join, resolve } from "node:path";
import { mkdir, rm } from "node:fs/promises";
import { pathExists } from "./_fs.js";
import { VERSION } from "./_version.js";
import { serverCompileBuildOptions, serverCompileTrimOptions } from "./_server-compile.js";
import { composeWindowsPayload, repoWindowsPayloadSources, verifyAndShipWindowsPayload } from "./_windows-payload.js";
import { WINDOWS_EXECUTABLE_NAME } from "../services/api/src/domain/data-directory/windows-payload-inventory.js";

const ROOT = resolve(import.meta.dir, "..");
const STANDALONE_OUT = join(ROOT, "out", "standalone");
const WEB_SOURCE = join(ROOT, "out", "apps", "web");
// The shipped binary's name — the inventory's own Windows spelling; a
// non-Windows run of this script ships the stem for the Linux channel.
const BIN_NAME = process.platform === "win32" ? WINDOWS_EXECUTABLE_NAME : WINDOWS_EXECUTABLE_NAME.replace(/\.exe$/, "");

async function step(label: string, fn: () => Promise<void>) {
	console.log(`\n🔨 ${label}`);
	try {
		await fn();
	} catch (e) {
		console.error(`❌ ${label} failed:`, e);
		process.exit(1);
	}
}

async function main() {
	console.log("📦 Vibe Tavern — Standalone Build\n");
	console.log(`   Root: ${ROOT}`);
	console.log(`   Output: ${STANDALONE_OUT}`);
	console.log(`   Version: ${VERSION}`);

	// ── Step 1: Clean out/standalone/ ────────────────────────────────────

	await step("Cleaning out/standalone/", async () => {
		if (await pathExists(STANDALONE_OUT)) {
			await rm(STANDALONE_OUT, { recursive: true, force: true });
		}
		await mkdir(STANDALONE_OUT, { recursive: true });
	});

	// ── Step 2: Build frontend ───────────────────────────────────────────

	await step("Building frontend (Bun build)", async () => {
		const proc = Bun.spawn(["bun", "run", "--filter", "@vibe-tavern/web", "build"], {
			cwd: ROOT,
			stdout: "inherit",
			stderr: "inherit",
			stdin: "inherit",
		});
		const exitCode = await proc.exited;
		if (exitCode !== 0) {
			throw new Error(`Frontend build exited with code ${exitCode}`);
		}
	});

	// ── Step 3: Compose the payload trees (the inventory's list) ──────────

	await step("Composing the payload trees (the inventory's list)", async () => {
		const targets = await composeWindowsPayload(STANDALONE_OUT, repoWindowsPayloadSources(ROOT));
		for (const target of targets) {
			console.log(`   → ${target}`);
		}
	});

	// ── Step 4: Compile standalone server ────────────────────────────────

	await step("Compiling standalone binary (Bun.build API)", async () => {
		const entrypoint = join(ROOT, "services", "api", "src", "server", "standalone-server.ts");
		// The build's outfile is always the stem — Bun appends `.exe` at
		// compile time on Windows; the shipped name (BIN_NAME) is what the
		// existence check below expects.
		const outfile = join(STANDALONE_OUT, BIN_NAME.replace(/\.exe$/, ""));

		if (!(await Bun.file(entrypoint).exists())) {
			throw new Error(`Entrypoint not found: ${entrypoint}`);
		}

		const iconPath = join(ROOT, "apps", "web", "public", "logo.ico");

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
				autoloadDotenv: false,
				// Bakes the built frontend into the binary: Bun copies the tree
				// in and exposes each file through `Bun.embeddedFiles` under
				// "web/<path inside the directory>" (the asset directory's
				// basename, NOT the path passed here). The server maps those
				// names back to URL pathnames in embedded-web-assets.ts.
				//
				// Why the frontend is embedded at all: a user who extracted only
				// the .exe — or whose antivirus quarantined one JS chunk — got a
				// silently frozen splash screen, because the browser refused to
				// execute an SPA bundle it could not fetch. With the bundle
				// inside the binary that failure mode cannot happen.
				assets: [WEB_SOURCE],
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

		const finalOutfile = join(STANDALONE_OUT, BIN_NAME);
		if (!(await Bun.file(finalOutfile).exists())) {
			throw new Error(`Expected output not found: ${finalOutfile}`);
		}

		console.log(`   → ${finalOutfile}`);
	});

	// ── Step 5: Verify the built distribution and ship its manifest ───────

	// The inventory is the WINDOWS payload (DS-9): it verifies the tree a
	// Windows run of this script just produced — the executable's name and
	// the trees the installer packages next — and the verified inventory
	// then ships BESIDE the payload as the manifest (DS-9 part 3): the
	// installer packages it (vibe-tavern.iss) and the installed program is
	// checked against it. A Linux run builds the same composed trees for
	// the Linux channel, which the plan keeps outside this inventory;
	// nothing platform-conditional enters the payload.
	if (process.platform === "win32") {
		await step("Verifying the built distribution and shipping its manifest", async () => {
			const inventory = await verifyAndShipWindowsPayload(STANDALONE_OUT);
			const megabytes = (inventory.totalBytes / (1024 * 1024)).toFixed(1);
			console.log(`   → ${inventory.entries.length} payload files, ${megabytes} MB — verified, manifest shipped`);
		});
	}

	// ── Done ─────────────────────────────────────────────────────────────

	console.log("\n✅ Standalone build complete!");
	console.log(`   Run: ${join(STANDALONE_OUT, BIN_NAME)}`);
}

main();
