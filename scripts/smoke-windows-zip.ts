/**
 * End-to-end smoke test of the Windows ZIP distribution — against the BUILT
 * archive itself, never a synthetic tree.
 *
 * Usage:
 *   bun scripts/smoke-windows-zip.ts <path-to-zip-or-directory>
 *
 * DS-15 part 1 of the data-directory switch plan: the packaging smoke tests
 * and failure fixtures grow the supported launch matrix, a previous ZIP's
 * upgrade and manual extraction, run against built artifacts. The npm
 * channel's real-install smoke (`smoke-npm-install.ts`) is this script's
 * pattern; the ZIP channel had none. The unit-level decision rows behind
 * every leg stay pinned in `services/api/test/first-use.test.ts`; what only
 * a built artifact can prove is the archive's own seed, the compiled
 * classifier's answer and the extracted program's boot behavior.
 *
 * The four legs — every one boots the ARCHIVE'S OWN executable on a free
 * port, from its own copy of the pristine extraction, with the per-user OS
 * default pointed INSIDE the scratch root:
 *
 *   1. Fresh ZIP (the standalone channel's launch-matrix row): the data
 *      root initializes beside the executable, the completed selection
 *      record names it, the stamp carries this build's version, the SPA is
 *      served, installKind answers "standalone", and the per-user location
 *      the leg invented stays untouched — the ZIP channel never borrows the
 *      per-user locations.
 *   2. A previous ZIP's upgrade — the new archive extracted OVER a finished
 *      previous install (leg 1's result, its stamp aged to a previous
 *      version): the SAME library token opens, the stamp's version
 *      refreshes to this build's, the record's bytes are untouched, and
 *      the real app serves — the upgrade never silently switches a ZIP
 *      user away from their library.
 *   3. Manual extraction over a legacy build (the failure fixture): a
 *      per-user library with no selection record — the boot refuses into
 *      the recovery app's `first_use` state naming both candidate roots,
 *      and NOTHING is created at either candidate: the machine never
 *      silently switches or initializes.
 *   4. A damaged record after an upgrade (the failure fixture): garbage at
 *      the ZIP settings file — the recovery app's `settings_damaged` state
 *      naming the file; never a silent replacement, nothing created.
 *
 * Why per-leg LOCALAPPDATA: the ZIP channel's OS-default input is
 * `%LOCALAPPDATA%\VibeTavern` (standalone-paths.ts `defaultDataDir`) — each
 * leg points it at its own empty scratch directory, so no leg can touch the
 * machine's real per-user locations. The scratch root comes from
 * VIBE_TAVERN_ZIP_SMOKE_SCRATCH (the harness's own seam), defaulting to a
 * private temp directory. Every child also loses the data-path override
 * variables, so a variable in the caller's environment cannot silently turn
 * a channel-default leg into an override leg.
 *
 * On a FAILED leg the run's tree is kept under the scratch root for
 * diagnosis (the path is printed); a passing run cleans up after itself.
 *
 * The DS-15 part 2 matrix legs — portable creation onto simulated
 * removable media, the drive-letter change, update and rollback, two
 * isolated profiles with an independent write — live in
 * `smoke-windows-zip-matrix.ts` and import THIS file's harness (one boot
 * discipline, no fork). The `import.meta.main` guard at the bottom keeps a
 * direct run of these four legs unchanged.
 *
 * Windows only: the artifact under test is the Windows ZIP.
 */

import { cp, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { VERSION } from "./_version.js";
import { WINDOWS_EXECUTABLE_NAME } from "../services/api/src/domain/data-directory/windows-payload-inventory.js";
import { FRESH_INSTALL_SEED_FILENAME } from "../services/api/src/server/data-directory/fresh-install-seed.js";
import { ZIP_SETTINGS_FILENAME } from "../services/api/src/server/data-directory/location-policy.js";
import { readLibraryStamp, writeLibraryStamp } from "../services/api/src/server/data-directory/library-stamp.js";
import { readLocationSelection } from "../services/api/src/server/data-directory/selection-store.js";
import type { DataDirectoryRecoveryStatus } from "../packages/api-contracts/src/schemas/data-directory-recovery-schema.js";

const STARTUP_TIMEOUT_MS = 120_000;
export const POLL_INTERVAL_MS = 500;
/** The previous build's version, planted into leg 2's aged stamp. */
const PREVIOUS_VERSION = "0.0.1";
/** The legacy library's stamp version, planted into leg 3's per-user root. */
const LEGACY_VERSION = "1.4.0";
/** The database's file name at every data root — location-policy.ts derives
 *  `<dataDir>/vibe-tavern.db`, first-use.ts probes the same name at the
 *  per-user default. */
export const DB_FILENAME = "vibe-tavern.db";

export function fail(message: string): never {
	console.error(`\n❌ ${message}`);
	process.exit(1);
}

export function ok(message: string): void {
	console.log(`✅ ${message}`);
}

export function step(message: string): void {
	console.log(`\n🔨 ${message}`);
}

async function run(command: string[], label: string): Promise<void> {
	console.log(`$ ${command.join(" ")}`);
	const proc = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const output = `${stdout}${stderr}`.trim();
	if (output.length > 0) console.log(output);
	if (exitCode !== 0) fail(`${label} exited with code ${exitCode}`);
}

/** Accept the archive itself or the directory it was downloaded into —
 *  the same resolution `smoke-npm-install.ts` applies to its tarball. */
export async function resolveZip(input: string): Promise<string> {
	const path = isAbsolute(input) ? input : resolve(process.cwd(), input);
	const entries = await readdir(path).catch(() => null);
	if (entries === null) {
		if (!(await pathExists(path))) fail(`Archive not found: ${path}`);
		return path;
	}
	const archives = entries.filter((name) => name.endsWith(".zip"));
	if (archives.length === 0) fail(`No .zip found in ${path}`);
	if (archives.length > 1) fail(`Expected exactly one .zip in ${path}, found: ${archives.join(", ")}`);
	return join(path, archives[0] ?? "");
}

/** An ephemeral free port — the `smoke-npm-selfupdate.ts` pattern. */
function pickFreePort(): number {
	const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
	const port = probe.port;
	probe.stop(true);
	if (port === undefined) {
		throw new Error("pickFreePort: Bun.serve({ port: 0 }) returned no assigned port");
	}
	return port;
}

export async function extractZip(zipPath: string, destination: string): Promise<void> {
	await mkdir(destination, { recursive: true });
	await run(
		["powershell", "-NoProfile", "-Command", `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${destination}' -Force`],
		`extract ${zipPath}`,
	);
}

interface StoppableServer {
	kill(): void;
	exited: Promise<number>;
}

/** Boot the extracted archive's own executable. The per-user OS default is
 *  pointed at `perUserRoot` (an empty scratch directory), the data-path
 *  overrides leave with the caller's environment, and the server binds the
 *  leg's own free port on loopback. */
async function bootServer(installDir: string, perUserRoot: string, port: number): Promise<StoppableServer> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	for (const name of [
		"VIBE_TAVERN_DATA_DIR",
		"VIBE_TAVERN_DB_PATH",
		"VIBE_TAVERN_ROOT_DIR",
		"VIBE_TAVERN_WEB_DIR",
		"VIBE_TAVERN_PORT",
		"VIBE_TAVERN_HOST",
		"VIBE_TAVERN_OPEN_BROWSER",
	]) {
		delete env[name];
	}
	env.LOCALAPPDATA = perUserRoot;
	env.VIBE_TAVERN_HOST = "127.0.0.1";
	env.VIBE_TAVERN_PORT = String(port);
	env.VIBE_TAVERN_OPEN_BROWSER = "0";
	return Bun.spawn([join(installDir, WINDOWS_EXECUTABLE_NAME)], {
		cwd: installDir,
		env,
		stdout: "inherit",
		stderr: "inherit",
		stdin: "ignore",
	});
}

export async function stopServer(server: StoppableServer): Promise<void> {
	server.kill();
	await server.exited;
}

/** Poll any JSON endpoint until it answers — `/health` on the real app,
 *  the recovery status on a refused boot. */
export async function waitForJson(label: string, url: string): Promise<unknown> {
	const deadline = Date.now() + STARTUP_TIMEOUT_MS;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
			if (response.ok) return (await response.json()) as unknown;
		} catch {
			// Not listening yet — the port binds early but the app answers a
			// moment later; the loop covers the gap.
		}
		await Bun.sleep(POLL_INTERVAL_MS);
	}
	fail(`${label} never answered ${url} within ${STARTUP_TIMEOUT_MS / 1000}s`);
}

async function getText(url: string, label: string): Promise<string> {
	const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
	if (!response.ok) fail(`${label} responded ${response.status}`);
	return response.text();
}

export async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

export async function fileBytes(path: string): Promise<Uint8Array> {
	return new Uint8Array(await Bun.file(path).bytes());
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/** A real, valid, empty SQLite file — the legacy library's database. The
 *  boot under test must never OPEN it (it refuses before any store opens),
 *  so the exact schema is irrelevant; the valid header is what a real
 *  legacy build leaves behind. */
async function plantLegacyDatabase(dataDir: string): Promise<Uint8Array> {
	const dbPath = join(dataDir, DB_FILENAME);
	const db = new Database(dbPath);
	db.exec("CREATE TABLE legacy_marker (id INTEGER PRIMARY KEY)");
	db.close();
	return fileBytes(dbPath);
}

interface BootedLeg {
	readonly baseUrl: string;
	readonly server: StoppableServer;
}

/** Boot one leg's install and wait until `waitPath` answers — `/health` on
 *  the real app, the recovery status on a refused boot. */
export async function bootLeg(installDir: string, perUserRoot: string, waitPath: string, label: string): Promise<BootedLeg> {
	const port = pickFreePort();
	const server = await bootServer(installDir, perUserRoot, port);
	const baseUrl = `http://127.0.0.1:${port}`;
	await waitForJson(label, `${baseUrl}${waitPath}`);
	return { baseUrl, server };
}

async function leg1_freshZip(installDir: string, runRoot: string): Promise<void> {
	step("Leg 1 — a fresh ZIP: the library initializes beside the executable");
	const perUserRoot = join(runRoot, "per-user-leg1");
	await mkdir(perUserRoot, { recursive: true });
	const dataDir = join(installDir, "data");
	const recordFile = join(installDir, ZIP_SETTINGS_FILENAME);
	const seedFile = join(dataDir, FRESH_INSTALL_SEED_FILENAME);

	const leg = await bootLeg(installDir, perUserRoot, "/health", "the fresh ZIP's server");
	try {
		const info = (await waitForJson("runtime info", `${leg.baseUrl}/api/runtime/info`)) as { installKind?: unknown };
		if (info.installKind !== "standalone") {
			fail(`installKind is ${JSON.stringify(info.installKind)}, expected "standalone" — the compiled classifier answered wrong for the ZIP channel.`);
		}
		ok('installKind is "standalone"');

		const html = await getText(`${leg.baseUrl}/`, "GET /");
		if (!html.toLowerCase().includes("<!doctype html")) fail("GET / did not return an HTML document — the SPA is not served from the extracted web/ tree.");
		ok("SPA index served from the extracted tree");

		if (!(await pathExists(join(dataDir, DB_FILENAME)))) fail("the fresh ZIP did not initialize its database beside the executable");
		if (!(await pathExists(seedFile))) fail("the fresh-install seed vanished from data/ — the record, not the seed, is the state");
		ok("database initialized beside the executable; the seed stays");

		const read = await readLocationSelection(recordFile);
		if (read.status !== "ok") fail(`the ZIP settings file did not record the choice (status ${read.status})`);
		if (!read.record.completedInitialization) fail("the record is not completed — the first-use transaction did not finish");
		if (resolve(read.record.activeLocation) !== resolve(dataDir)) {
			fail(`the record names ${read.record.activeLocation}, expected the beside-executable root ${dataDir}`);
		}
		ok(`the completed record names the beside-executable root: ${read.record.activeLocation}`);

		const stamp = await readLibraryStamp(dataDir);
		if (stamp === null) fail("no library stamp in the fresh data/ root");
		if (stamp.appVersion !== VERSION) fail(`the fresh stamp's version is ${JSON.stringify(stamp.appVersion)}, expected this build's ${VERSION}`);
		ok(`the stamp carries this build's version (${VERSION}) and token ${stamp.libraryToken}`);

		if (await pathExists(join(perUserRoot, "VibeTavern"))) {
			fail("the per-user location appeared — the ZIP channel borrowed the per-user OS default");
		}
		ok("the per-user location the leg invented stays untouched");
	} finally {
		await stopServer(leg.server);
	}
}

async function leg2_previousZipUpgrade(zipPath: string, previousInstall: string, runRoot: string): Promise<string> {
	step("Leg 2 — a previous ZIP's upgrade: the new archive extracted over a finished install");
	// The real upgrade is IN PLACE: the user extracts the new archive over
	// their existing install DIRECTORY — the path never changes, so the
	// finished install's record keeps naming this directory's own data/ and
	// the boot opens that library. (A copy at a new path models a MOVED
	// install, not an upgrade: the record's absolute activeLocation still
	// governs — by design — so the boot follows the library to the previous
	// install's data/ and refreshes THAT library's stamp; the first run
	// aged and asserted on the copy's stamp and failed. Leg 1's tree is done
	// asserting by the time leg 2 runs, and legs 3-4 still work from their
	// own pristine copies.)
	const installDir = previousInstall;
	const dataDir = join(installDir, "data");
	const recordFile = join(installDir, ZIP_SETTINGS_FILENAME);

	const aged = await readLibraryStamp(dataDir);
	if (aged === null) fail("leg 2 could not read the previous install's stamp");
	await writeLibraryStamp(dataDir, aged.libraryToken, PREVIOUS_VERSION);
	ok(`the previous install's stamp aged to ${PREVIOUS_VERSION} (token ${aged.libraryToken})`);

	const recordBefore = await fileBytes(recordFile);
	await extractZip(zipPath, installDir);
	if (!bytesEqual(await fileBytes(recordFile), recordBefore)) fail("the extraction over the install rewrote the selection record");

	const leg = await bootLeg(installDir, join(runRoot, "per-user-leg2"), "/health", "the upgraded install's server");
	try {
		const info = (await waitForJson("runtime info", `${leg.baseUrl}/api/runtime/info`)) as { installKind?: unknown };
		if (info.installKind !== "standalone") fail("the upgraded boot is not the real app (installKind wrong) — the recovery app answered instead");
		ok("the upgraded install serves the real app, not a first-use choice");

		const stamp = await readLibraryStamp(dataDir);
		if (stamp === null) fail("the upgraded install lost its library stamp");
		if (stamp.libraryToken !== aged.libraryToken) {
			fail(`the upgrade changed the library token (${aged.libraryToken} → ${stamp.libraryToken}) — the user was silently switched`);
		}
		if (stamp.appVersion !== VERSION) {
			fail(`the upgraded stamp's version is ${JSON.stringify(stamp.appVersion)}, expected the refresh to ${VERSION}`);
		}
		ok("the SAME library token opens; the stamp's version refreshed to this build's");

		if (!bytesEqual(await fileBytes(recordFile), recordBefore)) fail("the upgrade rewrote the selection record");
		if (!(await pathExists(join(dataDir, FRESH_INSTALL_SEED_FILENAME)))) {
			fail("the re-extracted seed vanished — the seed stays present even when the record governs");
		}
		ok("the record's bytes are untouched; the re-extracted seed stays ignored");
		return stamp.libraryToken;
	} finally {
		await stopServer(leg.server);
	}
}

async function leg3_manualExtractionOverLegacy(pristineExtract: string, runRoot: string): Promise<void> {
	step("Leg 3 — manual extraction over a legacy build: the explicit first-use choice, never a silent switch");
	const installDir = join(runRoot, "leg3-legacy-extract");
	await cp(pristineExtract, installDir, { recursive: true });
	const perUserRoot = join(runRoot, "per-user-leg3");
	const legacyDir = join(perUserRoot, "VibeTavern");
	await mkdir(legacyDir, { recursive: true });
	const legacyBytes = await plantLegacyDatabase(legacyDir);
	await writeLibraryStamp(legacyDir, crypto.randomUUID(), LEGACY_VERSION);

	const dataDir = join(installDir, "data");
	const recordFile = join(installDir, ZIP_SETTINGS_FILENAME);
	const statusPath = "/api/data-directory/recovery/status";
	const leg = await bootLeg(installDir, perUserRoot, statusPath, "the refused boot's recovery app");
	try {
		const status = (await waitForJson("recovery status", `${leg.baseUrl}${statusPath}`)) as DataDirectoryRecoveryStatus;
		if (status.state !== "first_use") fail(`the boot answered ${JSON.stringify(status.state)}, expected the first_use choice`);
		if (resolve(status.legacyDataDir) !== resolve(legacyDir)) {
			fail(`the choice's legacy root is ${status.legacyDataDir}, expected the planted per-user library ${legacyDir}`);
		}
		if (resolve(status.portableDataDir) !== resolve(dataDir)) {
			fail(`the choice's portable root is ${status.portableDataDir}, expected the beside-executable root ${dataDir}`);
		}
		if (resolve(status.settingsFile) !== resolve(recordFile)) fail(`the choice names settings at ${status.settingsFile}, expected ${recordFile}`);
		if (!(await pathExists(join(dataDir, FRESH_INSTALL_SEED_FILENAME)))) fail("the extracted seed vanished from the refused boot's data/");
		ok(`the first-use choice is served: legacy ${status.legacyDataDir} vs portable ${status.portableDataDir}`);

		if (await pathExists(join(dataDir, DB_FILENAME))) fail("the refused boot created a database at the portable candidate — a silent initialization");
		if (!bytesEqual(await fileBytes(join(legacyDir, DB_FILENAME)), legacyBytes)) fail("the legacy library's database was touched — a silent write into the detected library");
		ok("nothing was created at either candidate — the machine never decides");
	} finally {
		await stopServer(leg.server);
	}
}

async function leg4_damagedRecord(pristineExtract: string, runRoot: string): Promise<void> {
	step("Leg 4 — a damaged record after an upgrade: settings_damaged, never a silent replacement");
	const installDir = join(runRoot, "leg4-damaged-record");
	await cp(pristineExtract, installDir, { recursive: true });
	const recordFile = join(installDir, ZIP_SETTINGS_FILENAME);
	await Bun.write(recordFile, "this is not a location record\n");
	const recordBefore = await fileBytes(recordFile);

	const dataDir = join(installDir, "data");
	const statusPath = "/api/data-directory/recovery/status";
	const leg = await bootLeg(installDir, join(runRoot, "per-user-leg4"), statusPath, "the refused boot's recovery app");
	try {
		const status = (await waitForJson("recovery status", `${leg.baseUrl}${statusPath}`)) as DataDirectoryRecoveryStatus;
		if (status.state !== "settings_damaged") fail(`the boot answered ${JSON.stringify(status.state)}, expected settings_damaged`);
		if (resolve(status.settingsFile) !== resolve(recordFile)) fail(`the damaged state names ${status.settingsFile}, expected ${recordFile}`);
		ok(`settings_damaged served, naming ${status.settingsFile}`);

		if (await pathExists(join(dataDir, DB_FILENAME))) fail("the refused boot created a database despite the damaged record — a silent replacement");
		if (!bytesEqual(await fileBytes(recordFile), recordBefore)) fail("the refused boot rewrote the damaged record");
		ok("nothing created, the damaged record untouched");
	} finally {
		await stopServer(leg.server);
	}
}

async function main() {
	if (process.platform !== "win32") fail("the Windows ZIP smoke runs on Windows only — the artifact under test is the Windows ZIP");
	const input = process.argv[2];
	if (input === undefined) fail("Usage: bun scripts/smoke-windows-zip.ts <zip-or-directory>");

	const zipPath = await resolveZip(input);
	console.log(`📦 Smoke-testing the Windows ZIP: ${zipPath}`);
	console.log(`   this build's version: ${VERSION}`);

	const scratchRoot = process.env.VIBE_TAVERN_ZIP_SMOKE_SCRATCH ?? (await mkdtemp(join(tmpdir(), "vt-zip-smoke-")));
	await mkdir(scratchRoot, { recursive: true });
	const runRoot = join(scratchRoot, `run-${Date.now()}`);
	await mkdir(runRoot, { recursive: true });
	let failed = false;

	try {
		// One pristine extraction; every leg copies its own tree from it, so
		// a leg's boot can never leak its record or library into a later leg.
		const pristineExtract = join(runRoot, "pristine");
		await extractZip(zipPath, pristineExtract);

		const leg1Dir = join(runRoot, "leg1-fresh");
		await cp(pristineExtract, leg1Dir, { recursive: true });
		await leg1_freshZip(leg1Dir, runRoot);
		const upgradeToken = await leg2_previousZipUpgrade(zipPath, leg1Dir, runRoot);
		await leg3_manualExtractionOverLegacy(pristineExtract, runRoot);
		await leg4_damagedRecord(pristineExtract, runRoot);
		ok(`leg 2 opened token ${upgradeToken} — the upgrade kept the library's identity`);
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		if (failed) {
			console.error(`\n⚠️ A leg failed — the run's tree is kept for diagnosis under ${runRoot}`);
		} else {
			await rm(runRoot, { recursive: true, force: true }).catch(() => undefined);
		}
	}

	console.log("\n✅ Windows ZIP distribution smoke test passed.");
}

if (import.meta.main) await main();
