import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * The shared CLI fixture of the two compiled-channel entry points
 * (standalone-server.ts — the .exe/Android channel — and npm-server.ts — the
 * `bun install -g` channel). npm-server's own header pins the intent: "the
 * same refusal contract as standalone-server.ts", so their wiring tests read
 * ONE fixture source instead of two drifting copies: the entry source is
 * copied into a disposable root and every import beside it is stubbed at the
 * contract's seams. What each stub models:
 *
 *   - boot-resolution.ts — the two typed refusals a boot can end on:
 *     DataRootUnresolvedError (an unresolved first-use choice) and the DS-8
 *     DataLocationRefusedError, in its real shape — a stable code, facts
 *     carrying the refusal's own paths, and the message the console prints.
 *   - standalone-paths.ts — the path seam: STUB_REFUSE_DATA_ROOT refuses the
 *     root on every call; STUB_REFUSE_LOCATION refuses the LOCATION on the
 *     boot's FIRST resolution only, so the recovery retry's re-resolution
 *     succeeds (the cause was fixed — the drive is back) and the pin sees
 *     the retry go through the seam the entry point threaded.
 *   - server-runtime.ts — the runtime contract the boots hand their config
 *     to: it prints the boot facts it received, and a boot with no resolved
 *     location (the refused boot — a healthy one carries activeLocation)
 *     models the recovery retry by calling the threaded resolveBoot once.
 *     The REAL retry's wiring lives in server-runtime.ts itself and is
 *     pinned against it (recovery-wiring.test.ts, plus the re-resolve pin),
 *     never here.
 */

export interface CommandResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

export interface ServerCliFixture {
	readonly root: string;
	readonly script: string;
}

/** The entry points this fixture can copy. */
export type ServerCliEntry = "standalone-server" | "npm-server";

const repoRoot = resolve(import.meta.dir, "..", "..", "..");
const createdRoots: string[] = [];

export async function runServerCli(
	command: string[],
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

/** Remove every fixture root created so far — call from afterEach. */
export async function removeServerCliFixtureRoots(): Promise<void> {
	await Promise.all(createdRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
}

export async function createServerCliFixture(entry: ServerCliEntry): Promise<ServerCliFixture> {
	const root = await mkdtemp(join(tmpdir(), "vibe-tavern-server-cli-"));
	createdRoots.push(root);
	const serverDir = join(root, "server");
	const script = join(serverDir, `${entry}.ts`);
	await mkdir(serverDir, { recursive: true });
	await copyFile(join(repoRoot, "services", "api", "src", "server", `${entry}.ts`), script);
	// DS-4: the entry point's data-root refusal (an unresolved first-use
	// choice or a rejected location record) must exit before the runtime
	// starts — the CLI wiring is pinned through this fixture with the
	// resolver's error type stubbed beside the path seam, and the path stub
	// refusing on demand.
	await mkdir(join(serverDir, "data-directory"), { recursive: true });
	// DS-8: the entry point's imports grew seams the fixture stubs beside the
	// path seam — the listen port's one derivation (the refused boot binds
	// its port without a resolved root) and the typed location refusal class
	// (the refused boot serves its named state through the runtime).
	await Bun.write(join(serverDir, "data-directory", "boot-resolution.ts"), `
export class DataRootUnresolvedError extends Error {}
export class DataLocationRefusedError extends Error {
	constructor(code, facts, message) {
		super(message);
		this.code = code;
		this.facts = facts;
		this.name = "DataLocationRefusedError";
	}
}
`);
	await Bun.write(join(serverDir, "standalone-paths.ts"), `
export function rememberBootedStorePaths(paths) {
	console.log(\`stub:remember-booted \${paths.dataDir}/\${paths.dbPath}\`);
}
export function standaloneListenPort(): number { return 9999; }
export function refusedBootChannelDefault() { return "stub-channel-default"; }
let resolveCalls = 0;
export async function resolveStandalonePaths() {
	resolveCalls += 1;
	if (process.env.STUB_REFUSE_DATA_ROOT === "1") {
		const { DataRootUnresolvedError } = await import("./data-directory/boot-resolution.js");
		throw new DataRootUnresolvedError("stub:refused-root");
	}
	if (process.env.STUB_REFUSE_LOCATION === "1" && resolveCalls === 1) {
		const { DataLocationRefusedError } = await import("./data-directory/boot-resolution.js");
		throw new DataLocationRefusedError(
			"library_unwritable",
			{ dataDir: "refused-data", settingsFile: "refused-settings.json" },
			"stub:refused-location",
		);
	}
	console.log("stub:resolve-paths");
	return { dataDir: "data", dbPath: "data/vibe-tavern.db", assetsDir: "assets", webDir: "web", webEnabled: false, port: 9999, logsDir: "logs", traceDir: "traces", location: "stub-location" };
}
`);
	await Bun.write(join(serverDir, "server-runtime.ts"), `
export async function startServerRuntime(config: {
	readonly mode: string;
	readonly host: string;
	readonly port: number;
	readonly dataDir?: string;
	readonly staticEnabled?: boolean;
	readonly activeLocation?: string;
	readonly refusedBootChannelDefault?: string;
	readonly resolveBoot?: () => Promise<{ readonly dataDir: string }>;
}) {
	console.log(\`stub:runtime \${config.mode} \${config.host}:\${config.port}\`);
	console.log(\`stub:runtime-data \${config.dataDir} static=\${config.staticEnabled}\`);
	console.log(\`stub:runtime-default \${config.refusedBootChannelDefault}\`);
	if (config.activeLocation === undefined && typeof config.resolveBoot === "function") {
		// The refused boot carries no resolved location and threads its
		// resolver for the recovery retry — model that retry's call (the real
		// retry's wiring is pinned against server-runtime.ts itself).
		const boot = await config.resolveBoot();
		console.log(\`stub:retry-boot \${boot.dataDir}\`);
	}
}
`);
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
	if (entry === "standalone-server") {
		await Bun.write(
			join(serverDir, "embedded-web-assets.ts"),
			"export function loadEmbeddedWebFiles(): ReadonlyMap<string, Blob> { return new Map(); }\n",
		);
	} else {
		// The npm channel's own import: its bundle updates through the
		// package manager, so its update module is a stub beside the shared
		// ones (rollback answers from the entry point itself).
		await mkdir(join(root, "domain", "update"), { recursive: true });
		await Bun.write(join(root, "domain", "update", "npm-update.ts"), `
export async function runNpmCheckUpdate(): Promise<void> { console.log("stub:npm-check-update"); }
export async function runNpmUpdate(options: { readonly yes: boolean }): Promise<void> { console.log(\`stub:npm-update yes=\${options.yes}\`); }
`);
	}
	return { root, script };
}
