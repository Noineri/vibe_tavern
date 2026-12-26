import { afterEach, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface CommandResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

const repoRoot = resolve(import.meta.dir, "..", "..", "..");
const source = join(repoRoot, "services", "api", "src", "server", "standalone-server.ts");
const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function run(
	command: readonly string[],
	cwd: string,
	env: Record<string, string> = {},
): Promise<CommandResult> {
	const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

async function createFixture(): Promise<{ readonly root: string; readonly script: string }> {
	const root = await mkdtemp(join(tmpdir(), "vibe-tavern-standalone-cli-"));
	temporaryDirectories.push(root);
	const serverDir = join(root, "server");
	const script = join(serverDir, "standalone-server.ts");
	await mkdir(serverDir, { recursive: true });
	await copyFile(source, script);
	// DS-4: the entry point's data-root refusal (an unresolved first-use
	// choice or a rejected location record) must exit before the runtime
	// starts — the CLI wiring is pinned through this fixture with the
	// resolver's error type stubbed beside the path seam, and the path stub
	// refusing on demand.
	await mkdir(join(serverDir, "data-directory"), { recursive: true });
	// DS-8: the entry point's imports grew two seams the fixture stubs beside
	// the path seam — the listen port's one derivation (the refused boot binds
	// its port without a resolved root) and the typed location refusal class
	// (the refused boot serves its named state through the runtime).
	await Bun.write(join(serverDir, "data-directory", "boot-resolution.ts"), `
export class DataRootUnresolvedError extends Error {}
export class DataLocationRefusedError extends Error {}
`);
	await Bun.write(join(serverDir, "standalone-paths.ts"), `
export function rememberBootedStorePaths(paths) {
	console.log(\`stub:remember-booted \${paths.dataDir}/\${paths.dbPath}\`);
}
export function standaloneListenPort(): number { return 9999; }
export async function resolveStandalonePaths() {
	if (process.env.STUB_REFUSE_DATA_ROOT === "1") {
		const { DataRootUnresolvedError } = await import("./data-directory/boot-resolution.js");
		throw new DataRootUnresolvedError("stub:refused-root");
	}
	console.log("stub:resolve-paths");
	return { dataDir: "data", dbPath: "data/vibe-tavern.db", assetsDir: "assets", webDir: "web", webEnabled: false, port: 9999, logsDir: "logs", traceDir: "traces" };
}
`);
	await Bun.write(join(serverDir, "server-runtime.ts"), `
export async function startServerRuntime(config: { readonly mode: string; readonly host: string; readonly port: number }) {
	console.log(\`stub:runtime \${config.mode} \${config.host}:\${config.port}\`);
}
`);
	await Bun.write(join(serverDir, "embedded-web-assets.ts"), "export function loadEmbeddedWebFiles(): ReadonlyMap<string, Blob> { return new Map(); }\n");
	await Bun.write(join(serverDir, "updater.ts"), `
export function getCurrentVersion(): string { return "fixture-version"; }
export function printVersion(): void { console.log("stub:version"); }
export async function runCheckUpdate(): Promise<void> { console.log("stub:check-update"); }
export async function runUpdate(options: { readonly yes: boolean }): Promise<void> { console.log(\`stub:update yes=\${options.yes}\`); }
export async function runRollback(): Promise<void> { console.log("stub:rollback"); }
export async function cleanupOldInstall(installDir: string): Promise<void> { console.log("stub:cleanup-old-install"); }
export async function isUpdatePending(installDir: string): Promise<boolean> { return false; }
export async function finalizeUpdatePending(installDir: string): Promise<void> { console.log("stub:finalize-update"); }
`);
	return { root, script };
}

test("version flags exit before path resolution or runtime creation", async () => {
	// Given
	const fixture = await createFixture();

	// When
	const [longResult, aliasResult, separatedResult] = await Promise.all([
		run(["bun", fixture.script, "--version"], fixture.root),
		run(["bun", fixture.script, "-v"], fixture.root),
		run(["bun", fixture.script, "--", "--version"], fixture.root),
	]);

	// Then
	for (const result of [longResult, aliasResult, separatedResult]) {
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("stub:version");
		expect(result.stdout).not.toContain("stub:resolve-paths");
		expect(result.stdout).not.toContain("stub:runtime");
		expect(result.stderr).toBe("");
	}
});

test("version takes precedence over a subcommand", async () => {
	// Given
	const fixture = await createFixture();

	// When
	const result = await run(["bun", fixture.script, "check-update", "--version"], fixture.root);

	// Then
	expect(result.exitCode).toBe(0);
	expect(result.stdout).toContain("stub:version");
	expect(result.stdout).not.toContain("stub:check-update");
	expect(result.stdout).not.toContain("stub:runtime");
});

test("check-update and update consume only their documented subcommand arguments", async () => {
	// Given
	const fixture = await createFixture();

	// When
	const [checkResult, longYesResult, aliasYesResult, unknownResult] = await Promise.all([
		run(["bun", fixture.script, "check-update", "--ignored"], fixture.root),
		run(["bun", fixture.script, "update", "--yes"], fixture.root),
		run(["bun", fixture.script, "update", "-y"], fixture.root),
		run(["bun", fixture.script, "update", "--ignored"], fixture.root),
	]);

	// Then
	expect(checkResult.stdout).toContain("stub:check-update");
	expect(checkResult.stdout).not.toContain("stub:runtime");
	expect(longYesResult.stdout).toContain("stub:update yes=true");
	expect(aliasYesResult.stdout).toContain("stub:update yes=true");
	expect(unknownResult.stdout).toContain("stub:update yes=false");
});

test("rollback dispatches without resolving paths or starting the runtime", async () => {
	// Given
	const fixture = await createFixture();

	// When
	const result = await run(["bun", fixture.script, "rollback"], fixture.root);

	// Then
	expect(result.exitCode).toBe(0);
	expect(result.stdout).toContain("stub:rollback");
	expect(result.stdout).not.toContain("stub:runtime");
	expect(result.stdout).not.toContain("stub:resolve-paths");
});

test("default, help, and unknown arguments all start the standalone runtime", async () => {
	// Given
	const fixture = await createFixture();

	// When
	const [defaultResult, helpResult, unknownResult] = await Promise.all([
		run(["bun", fixture.script], fixture.root),
		run(["bun", fixture.script, "--help"], fixture.root),
		run(["bun", fixture.script, "not-a-subcommand"], fixture.root),
	]);

	// Then: observed behavior differs from conventional CLIs; these are not early exits.
	for (const result of [defaultResult, helpResult, unknownResult]) {
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("stub:resolve-paths");
		expect(result.stdout).toContain("stub:runtime standalone 0.0.0.0:9999");
		// Update backups from a previous self-update are swept on every boot.
		expect(result.stdout).toContain("stub:cleanup-old-install");
		// DS-7: the boot records its resolved root ONCE — the process keeps
		// it until exit, and the update orchestrator's snapshot reads the
		// memo, never a re-derivation from disk.
		expect(result.stdout).toContain("stub:remember-booted data/data/vibe-tavern.db");
	}
});

test("a refused data root exits with the refusal line before the runtime starts", async () => {
	// DS-4: an unresolved first-use choice or a rejected location record
	// never starts the runtime — no directory is created, no store opens on a
	// guessed root; the console carries the fact line and the process exits.
	// Given
	const fixture = await createFixture();

	// When
	const result = await run(["bun", fixture.script], fixture.root, { STUB_REFUSE_DATA_ROOT: "1" });

	// Then
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("Start refused:");
	expect(result.stderr).toContain("stub:refused-root");
	expect(result.stdout).not.toContain("stub:resolve-paths");
	expect(result.stdout).not.toContain("stub:runtime");
	// A refused boot records NO root — the memo is the boot's one write,
	// and a boot that never happened never wrote one.
	expect(result.stdout).not.toContain("stub:remember-booted");
});
