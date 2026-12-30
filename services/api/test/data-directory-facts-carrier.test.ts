import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataDirectoryFactsOf, type ResolvedBootDataRoot } from "../src/server/data-directory/boot-resolution.js";
import { resolveStandalonePaths } from "../src/server/standalone-paths.js";

const SOURCE_ROOT = join(import.meta.dir, "..", "src");

/** The source-pin idiom (boot-resolution.test.ts's): comments stripped, so a
 *  pin names the CODE, never a comment's phrasing. */
async function readSource(...segments: string[]): Promise<string> {
	const source = await readFile(join(...segments), "utf8");
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

/** A resolved boot with every fact distinct, so a swapped field cannot pass. */
function resolvedResolution(): ResolvedBootDataRoot {
	return {
		kind: "resolved",
		installKind: "inno-setup",
		decision: "selected-location",
		dataDir: join(tmpdir(), "vt-facts-active"),
		dbPath: join(tmpdir(), "vt-facts-active", "vibe-tavern.db"),
		settingsFile: join(tmpdir(), "vt-facts-settings", "inno-setup.json"),
		channelDefaultDataDir: join(tmpdir(), "vt-facts-default"),
		webBundleAnchor: join(tmpdir(), "vt-facts-program"),
		firstUse: { status: "open" },
		switchApplied: null,
		activeLocation: undefined,
		settingsFallback: null,
	};
}

describe("dataDirectoryFactsOf — the capability facts carrier (DS-12)", () => {
	it("the resolution's answers ride verbatim; programDir is the web bundle's anchor", () => {
		const resolution = resolvedResolution();
		expect(dataDirectoryFactsOf(resolution)).toEqual({
			decision: "selected-location",
			settingsFile: resolution.settingsFile,
			channelDefaultDataDir: resolution.channelDefaultDataDir,
			installKind: "inno-setup",
			settingsFallback: null,
			programDir: resolution.webBundleAnchor,
		});
	});

	it("the fallback's effective facts ride as the resolution answered them", () => {
		const base = resolvedResolution();
		const resolution = {
			...base,
			installKind: "standalone" as const,
			decision: "channel-default" as const,
			settingsFallback: {
				file: join(tmpdir(), "vt-facts-fallback", "standalone-abc.json"),
				reason: "program_dir_unwritable" as const,
				// The boot sets the fallback's programDir to the resolution's own
				// anchor — the fixture mirrors that construction (boot-resolution.ts).
				programDir: base.webBundleAnchor,
			},
		};
		const facts = dataDirectoryFactsOf(resolution);
		expect(facts.settingsFallback).toEqual({
			file: resolution.settingsFallback.file,
			reason: "program_dir_unwritable",
			programDir: base.webBundleAnchor,
		});
		expect(facts.installKind).toBe("standalone");
		expect(facts.decision).toBe("channel-default");
	});

	it("the seam maps the resolved boot once, and an unmanaged launch carries no carrier", async () => {
		const source = await readSource(join(SOURCE_ROOT, "server", "standalone-paths.ts"));
		expect(source).toContain("dataDirectory = dataDirectoryFactsOf(resolution)");
		expect(source).toContain("dataDirectory,");

		// This bun-test process classifies dev (boot-resolution.test.ts's own
		// pin): the unmanaged arm resolves no managed facts.
		const dataDir = await mkdtemp(join(tmpdir(), "vt-facts-unmanaged-"));
		const captured = process.env.VIBE_TAVERN_DATA_DIR;
		process.env.VIBE_TAVERN_DATA_DIR = dataDir;
		try {
			const paths = await resolveStandalonePaths({ baseDir: dataDir });
			expect(paths.dataDirectory).toBeUndefined();
		} finally {
			if (captured === undefined) delete process.env.VIBE_TAVERN_DATA_DIR;
			else process.env.VIBE_TAVERN_DATA_DIR = captured;
		}
	});

	it("the carrier threads to the runtime config through both entry points' resolveBoot", async () => {
		const config = await readSource(join(SOURCE_ROOT, "server", "server-runtime-config.ts"));
		expect(config).toContain("readonly dataDirectory?: DataDirectoryFacts;");
		expect(config).toContain("readonly dataDirectory: DataDirectoryFacts | undefined;");
		for (const entryPoint of ["standalone-server.ts", "npm-server.ts"]) {
			const source = await readSource(join(SOURCE_ROOT, "server", entryPoint));
			expect(source).toContain("dataDirectory: paths.dataDirectory");
			expect(source).toContain("dataDirectory: boot.dataDirectory");
		}
	});
});
