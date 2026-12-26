/**
 * DS-9 part 2 — the two Windows build scripts' ONE payload derivation
 * (`scripts/_windows-payload.ts`): the ZIP distribution
 * (`scripts/build-windows-dist.ts`) and the standalone
 * (`scripts/build-standalone.ts`, the tree the installer packages) both
 * compose their payload through this module and verify the built tree
 * through the part-1 inventory
 * (`services/api/src/domain/data-directory/windows-payload-inventory.ts`)
 * — neither script holds a payload list of its own.
 *
 * Pins the ask's three:
 * - both distributions' contents — the composed payload plus, for the ZIP
 * only, the fresh-install seed under `data/` (DS-3); the standalone
 * holds no data root (the installed channels keep the per-user OS
 * default); and, since part 3, the shipped manifest beside the payload
 * in BOTH — the verified inventory, read back exactly as the
 * verification answered it, and never a refused tree's;
 * - each exclusion the plan's line names — the installer marker, the
 * uninstaller, every updater scratch name from the ONE list
 * (`domain/update/update-rollback-names.ts`), the host's settings file
 * (`ZIP_SETTINGS_FILENAME`) and a prior copy, planted beside the
 * payload the way an installed copy accumulates them, stay outside the
 * verified payload in either distribution;
 * - the composition contract — exactly the inventory's enumerated trees
 * are copied from the repository's sources (the prompts copier's
 * `tokenizers` exclusion included), never a recursive mirror of a
 * source root (the plan's "never recursively copy Program Files"), and
 * a missing source or a refused verification fails the build loudly.
 * Plus part 3's packaging pin: the installer's
 * `installer/vibe-tavern.iss` [Files] ships the executable, every
 * enumerated tree and the manifest — the installed channel's own copy
 * of the ONE list.
 *
 * mkdtemp `vt-windows-build-` roots; no manual rm (the test:file
 * wrapper's private TEMP root is swept on exit). No env mutations, no
 * doubles — plain filesystem reads and writes over synthetic trees.
 */
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	composeWindowsPayload,
	repoWindowsPayloadSources,
	verifyAndShipWindowsPayload,
	verifyBuiltWindowsPayload,
	type WindowsPayloadSources,
} from "./_windows-payload.js";
import {
	WINDOWS_EXECUTABLE_NAME,
	WINDOWS_PAYLOAD_TREES,
} from "../services/api/src/domain/data-directory/windows-payload-inventory.js";
import {
	readWindowsPayloadManifest,
	WINDOWS_PAYLOAD_MANIFEST_FILENAME,
} from "../services/api/src/domain/data-directory/windows-payload-manifest.js";
import { OLD_BACKUP_PREFIX, ROLLBACK_DIR_NAMES } from "../services/api/src/domain/update/update-rollback-names.js";
import { ZIP_SETTINGS_FILENAME } from "../services/api/src/server/data-directory/location-policy.js";
import { FRESH_INSTALL_SEED_FILENAME, writeFreshInstallSeed } from "../services/api/src/server/data-directory/fresh-install-seed.js";
import { pathExists } from "./_fs.js";

/** The compile step's output, planted the way each script's Bun.build
 *  writes it — the composition composes the trees; the exe arrives by
 *  compilation. */
const EXE_BYTES = "synthetic-compiled-server-v1";

// ASCII-only fixture contents, so a file's byte size is its string length
// and the inventory's totalBytes pins exactly.
const WEB_FILES: Readonly<Record<string, string>> = {
	"index.html": "<html>vibe tavern</html>",
	"assets/app-DLm4qz.js": "console.log('chunk');",
};
const TOKENIZER_FILES: Readonly<Record<string, string>> = {
	"claude.json": '{"name":"claude"}',
	"qwen2.json": '{"name":"qwen2"}',
};
const PROMPT_FILES: Readonly<Record<string, string>> = {
	"summary-ai-prompt.md": "Summarize the scene.",
	"coauthor/base.md": "Coauthor base prompt.",
	"experience-copilot/skills/scene.md": "Copilot scene skill.",
};
/** The drizzle journal's real shape: every entry's `tag` names the
 *  `<tag>.sql` the migrator applies — the inventory probes each. */
const JOURNAL_BYTES = `${JSON.stringify({
	version: "7",
	dialect: "sqlite",
	entries: [
		{ idx: 0, version: "6", when: 1782435577546, tag: "0000_baseline", breakpoints: true },
		{ idx: 1, version: "6", when: 1782536341006, tag: "0001_preset_default_flag", breakpoints: true },
	],
})}\n`;
const DRIZZLE_FILES: Readonly<Record<string, string>> = {
	"meta/_journal.json": JOURNAL_BYTES,
	"0000_baseline.sql": "CREATE TABLE baseline;",
	"0001_preset_default_flag.sql": "ALTER TABLE presets ADD default_flag;",
};

/** Every payload file the composed trees and the executable hold — the
 *  inventory's own sort order. */
const EXPECTED_PAYLOAD_PATHS: string[] = [
	"drizzle/0000_baseline.sql",
	"drizzle/0001_preset_default_flag.sql",
	"drizzle/meta/_journal.json",
	"prompts/coauthor/base.md",
	"prompts/experience-copilot/skills/scene.md",
	"prompts/summary-ai-prompt.md",
	"tokenizers/claude.json",
	"tokenizers/qwen2.json",
	WINDOWS_EXECUTABLE_NAME,
	"web/assets/app-DLm4qz.js",
	"web/index.html",
];
const EXPECTED_TOTAL_BYTES = [EXE_BYTES, ...Object.values(WEB_FILES), ...Object.values(TOKENIZER_FILES), ...Object.values(PROMPT_FILES), ...Object.values(DRIZZLE_FILES)].reduce(
	(sum, content) => sum + content.length,
	0,
);

async function writeTree(root: string, files: Readonly<Record<string, string>>): Promise<void> {
	for (const [relativePath, content] of Object.entries(files)) {
		const absolutePath = join(root, ...relativePath.split("/"));
		await mkdir(dirname(absolutePath), { recursive: true });
		await Bun.write(absolutePath, content);
	}
}

/** The synthetic repository — the four payload sources at their REAL
 *  repo-relative locations, so `repoWindowsPayloadSources` itself is the
 *  code under test: its map has to resolve against this layout. */
async function buildSyntheticRepo(): Promise<{ repo: string; sources: WindowsPayloadSources }> {
	const repo = await mkdtemp(join(tmpdir(), "vt-windows-build-"));
	await writeTree(join(repo, "out", "apps", "web"), WEB_FILES);
	await writeTree(join(repo, "services", "api", "assets", "tokenizers"), TOKENIZER_FILES);
	await writeTree(join(repo, "services", "api", "assets"), PROMPT_FILES);
	await writeTree(join(repo, "packages", "db", "drizzle"), DRIZZLE_FILES);
	return { repo, sources: repoWindowsPayloadSources(repo) };
}

/** One composed distribution: the four trees from the synthetic sources,
 *  with the executable planted the way the compile step writes it. */
async function buildComposedDist(sources: WindowsPayloadSources): Promise<string> {
	const dist = await mkdtemp(join(tmpdir(), "vt-windows-build-"));
	await composeWindowsPayload(dist, sources);
	await Bun.write(join(dist, WINDOWS_EXECUTABLE_NAME), EXE_BYTES);
	return dist;
}

async function topLevelNames(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	return entries.map((entry) => entry.name).sort();
}

// ─── The composition — the inventory's trees, from the repository's sources ───

describe("the composition — the inventory's trees, from the repository's sources", () => {
	it("composes exactly the four enumerated trees, and never mirrors its source root", async () => {
		const { repo, sources } = await buildSyntheticRepo();
		// What an installed copy holds beside the payload, planted around the
		// sources: a composition that ever mirrored a source ROOT would carry
		// it into the distribution (the plan's "never recursively copy Program
		// Files" — an installed tree beside a source contributes nothing).
		await writeTree(repo, {
			".vibe-tavern-install": "inno-setup",
			"unins000.exe": "uninstaller-stub",
			[ZIP_SETTINGS_FILENAME]: "{}",
			"installed-program/vibe-tavern.exe": "an installed copy's executable",
			"installed-program/unins000.exe": "its uninstaller",
		});
		const dist = await mkdtemp(join(tmpdir(), "vt-windows-build-"));

		const copied = await composeWindowsPayload(dist, sources);

		expect(copied.length).toBeGreaterThan(0);
		expect(await topLevelNames(dist)).toEqual(["drizzle", "prompts", "tokenizers", "web"]);
		// The trees mirror their own sources, not the root around them.
		expect(await Bun.file(join(dist, "web", "index.html")).text()).toBe(WEB_FILES["index.html"]);
		expect(await Bun.file(join(dist, "tokenizers", "claude.json")).text()).toBe(TOKENIZER_FILES["claude.json"]);
		expect(await Bun.file(join(dist, "drizzle", "meta", "_journal.json")).text()).toBe(JOURNAL_BYTES);
		expect(await Bun.file(join(dist, "prompts", "coauthor", "base.md")).text()).toBe(PROMPT_FILES["coauthor/base.md"]);
	});

	it("keeps the prompts copier's own tokenizers exclusion — the prompts source's tokenizers/ never rides the prompts tree", async () => {
		const { sources } = await buildSyntheticRepo();
		const dist = await mkdtemp(join(tmpdir(), "vt-windows-build-"));

		await composeWindowsPayload(dist, sources);

		// The prompts source IS the assets dir (tokenizers/ lives inside it);
		// only the copier's exclusion keeps the runtime out of the prompt
		// tree. A wholesale dir copy would ship prompts/tokenizers/claude.json
		// as a prompt file.
		expect(await pathExists(join(dist, "prompts", "tokenizers"))).toBe(false);
		expect(await topLevelNames(join(dist, "tokenizers"))).toEqual(["claude.json", "qwen2.json"]);
	});

	it("fails the build loudly when a source the build should have produced is missing", async () => {
		const { sources } = await buildSyntheticRepo();
		const broken: WindowsPayloadSources = { ...sources, web: join(sources.tokenizers, "no-such-build-output") };
		const dist = await mkdtemp(join(tmpdir(), "vt-windows-build-"));

		let thrown: unknown;
		try {
			await composeWindowsPayload(dist, broken);
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toContain("web");
		expect((thrown as Error).message).toContain("no-such-build-output");
	});
});

// ─── The verification — the build's own tree through the part-1 inventory ────

describe("the verification — the build's own tree through the part-1 inventory", () => {
	it("answers the built distribution's inventory: every payload file digested, the executable included", async () => {
		const { sources } = await buildSyntheticRepo();
		const dist = await buildComposedDist(sources);

		const inventory = await verifyBuiltWindowsPayload(dist);

		expect(inventory.entries.map((entry) => entry.path)).toEqual(EXPECTED_PAYLOAD_PATHS);
		expect(inventory.totalBytes).toBe(EXPECTED_TOTAL_BYTES);
	});

	it("refuses, with the inventory's own facts, a distribution whose executable was never compiled", async () => {
		const { sources } = await buildSyntheticRepo();
		const dist = await mkdtemp(join(tmpdir(), "vt-windows-build-"));
		await composeWindowsPayload(dist, sources);

		let thrown: unknown;
		try {
			await verifyBuiltWindowsPayload(dist);
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toContain("partial_payload");
		expect((thrown as Error).message).toContain(WINDOWS_EXECUTABLE_NAME);
	});

	it("refuses a distribution whose web bundle never got built", async () => {
		const { sources } = await buildSyntheticRepo();
		const dist = await buildComposedDist(sources);
		await rm(join(dist, "web", "index.html"));

		let thrown: unknown;
		try {
			await verifyBuiltWindowsPayload(dist);
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toContain("partial_payload");
		expect((thrown as Error).message).toContain("web/index.html");
	});
});

// ─── The ship step — the verified inventory shipped beside the payload ───────

describe("the ship step — the verified inventory shipped beside the payload", () => {
	it("writes the manifest exactly as the verification answered it, and never into the payload", async () => {
		const { sources } = await buildSyntheticRepo();
		const dist = await buildComposedDist(sources);

		const inventory = await verifyAndShipWindowsPayload(dist);

		expect(await pathExists(join(dist, WINDOWS_PAYLOAD_MANIFEST_FILENAME))).toBe(true);
		const read = await readWindowsPayloadManifest(dist);
		if (read.kind !== "ok") throw new Error(`expected the shipped manifest to read back; got ${JSON.stringify(read)}`);
		expect(read.inventory.entries).toEqual(inventory.entries);
		expect(read.inventory.totalBytes).toBe(inventory.totalBytes);
		// The manifest is BESIDE the payload: the inventory it describes never
		// counts it.
		expect(read.inventory.entries.some((entry) => entry.path === WINDOWS_PAYLOAD_MANIFEST_FILENAME)).toBe(false);
	});

	it("refuses to ship a distribution the inventory refused — no manifest for a partial tree", async () => {
		const { sources } = await buildSyntheticRepo();
		const dist = await mkdtemp(join(tmpdir(), "vt-windows-build-"));
		await composeWindowsPayload(dist, sources);

		let thrown: unknown;
		try {
			await verifyAndShipWindowsPayload(dist);
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toContain("partial_payload");
		expect(await pathExists(join(dist, WINDOWS_PAYLOAD_MANIFEST_FILENAME))).toBe(false);
	});
});

// ─── Both distributions' contents ─────────────────────────────────────────────

describe("both distributions' contents", () => {
	it("the ZIP distribution: the verified payload, the shipped manifest and the ZIP-only seed under data/, and nothing else", async () => {
		const { sources } = await buildSyntheticRepo();
		const dist = await mkdtemp(join(tmpdir(), "vt-windows-build-"));
		await composeWindowsPayload(dist, sources);
		// The ZIP build's own DS-3 step — the one emitter of the seed.
		await writeFreshInstallSeed(dist);
		await Bun.write(join(dist, WINDOWS_EXECUTABLE_NAME), EXE_BYTES);

		const inventory = await verifyAndShipWindowsPayload(dist);

		expect(await topLevelNames(dist)).toEqual([
			WINDOWS_PAYLOAD_MANIFEST_FILENAME,
			"data",
			"drizzle",
			"prompts",
			"tokenizers",
			WINDOWS_EXECUTABLE_NAME,
			"web",
		]);
		// The data root holds exactly the seed — a package marker, never user
		// data.
		expect(await topLevelNames(join(dist, "data"))).toEqual([FRESH_INSTALL_SEED_FILENAME]);
		// The seed and the manifest sit BESIDE the payload, never in it: the
		// inventory's enumeration is the executable and the four trees,
		// nothing else.
		const paths = inventory.entries.map((entry) => entry.path);
		expect(paths).toEqual(EXPECTED_PAYLOAD_PATHS);
		expect(paths.some((path) => path.startsWith("data/"))).toBe(false);
	});

	it("the standalone distribution: the verified payload and the manifest alone — no data root, no seed", async () => {
		const { sources } = await buildSyntheticRepo();
		const dist = await buildComposedDist(sources);

		const inventory = await verifyAndShipWindowsPayload(dist);

		// The installer packages this tree; the installed channels keep the
		// per-user OS default as their fresh root and carry no marker
		// (fresh-install-seed.ts's ZIP-only contract).
		expect(await topLevelNames(dist)).toEqual([
			WINDOWS_PAYLOAD_MANIFEST_FILENAME,
			"drizzle",
			"prompts",
			"tokenizers",
			WINDOWS_EXECUTABLE_NAME,
			"web",
		]);
		expect(await pathExists(join(dist, "data"))).toBe(false);
		expect(inventory.entries.map((entry) => entry.path)).toEqual(EXPECTED_PAYLOAD_PATHS);
	});
});

// ─── Each exclusion — planted beside the payload an installed copy holds ──────

/** The installer's marker, written by the .iss into the install dir
 *  (`installer/vibe-tavern.iss`'s SaveStringToFile of
 *  `.vibe-tavern-install`) — no module exports the name; part 1's
 *  inventory test spells it the same way. */
const INSTALL_MARKER_FILENAME = ".vibe-tavern-install";

/** Inno Setup's default uninstaller beside the app — the .iss's
 *  `{uninstallexe}`. */
const UNINSTALLER_FILENAME = "unins000.exe";

/** Plant everything an installed copy accumulates BESIDE the payload:
 *  the marker, the uninstaller, every updater scratch name from the ONE
 *  list plus one per-attempt `.old-<epoch>/`, the host's persistent
 *  selector, and a prior portable copy (DS-10 owns the real copy naming;
 *  the exclusion is structural — anything outside the enumerated trees
 *  is invisible to the inventory). Returns the planted top-level names. */
async function plantInstalledSurroundings(dist: string): Promise<string[]> {
	const planted: string[] = [];
	await Bun.write(join(dist, INSTALL_MARKER_FILENAME), "inno-setup");
	planted.push(INSTALL_MARKER_FILENAME);
	await Bun.write(join(dist, UNINSTALLER_FILENAME), "uninstaller-stub");
	planted.push(UNINSTALLER_FILENAME);
	for (const name of ROLLBACK_DIR_NAMES) {
		await mkdir(join(dist, name), { recursive: true });
		await Bun.write(join(dist, name, "vibe-tavern.exe"), "the updater's aside copy");
		planted.push(name);
	}
	const perAttemptBackup = `${OLD_BACKUP_PREFIX}1782`;
	await mkdir(join(dist, perAttemptBackup), { recursive: true });
	await Bun.write(join(dist, perAttemptBackup, "vibe-tavern.exe"), "an older swap attempt's backup");
	planted.push(perAttemptBackup);
	await Bun.write(join(dist, ZIP_SETTINGS_FILENAME), "{}");
	planted.push(ZIP_SETTINGS_FILENAME);
	await mkdir(join(dist, "vibe-tavern-copy", "web"), { recursive: true });
	await Bun.write(join(dist, "vibe-tavern-copy", "web", "index.html"), "a prior portable copy");
	planted.push("vibe-tavern-copy");
	return planted;
}

describe("each exclusion — none of it is payload, in either distribution", () => {
	// Through the ship step the builds actually take, so the manifest rides
	// the tree beside the planted surroundings — and stays just as outside
	// the payload as everything else that is not the enumerated trees.
	it("the ZIP distribution's verified payload holds none of the installed copy's surroundings", async () => {
		const { sources } = await buildSyntheticRepo();
		const dist = await mkdtemp(join(tmpdir(), "vt-windows-build-"));
		await composeWindowsPayload(dist, sources);
		await writeFreshInstallSeed(dist);
		await Bun.write(join(dist, WINDOWS_EXECUTABLE_NAME), EXE_BYTES);
		const planted = await plantInstalledSurroundings(dist);

		// The planted names are PRESENT beside the payload — the exclusion is
		// the inventory's blindness, not their absence.
		const top = await topLevelNames(dist);
		for (const name of planted) {
			expect(top).toContain(name);
		}
		expect(top).toContain("data");

		const inventory = await verifyAndShipWindowsPayload(dist);

		expect(inventory.entries.map((entry) => entry.path)).toEqual(EXPECTED_PAYLOAD_PATHS);
		for (const entry of inventory.entries) {
			for (const name of planted) {
				expect(entry.path.startsWith(name)).toBe(false);
			}
		}
	});

	it("the standalone distribution's verified payload holds none of them either", async () => {
		const { sources } = await buildSyntheticRepo();
		const dist = await buildComposedDist(sources);
		const planted = await plantInstalledSurroundings(dist);

		const top = await topLevelNames(dist);
		for (const name of planted) {
			expect(top).toContain(name);
		}

		const inventory = await verifyAndShipWindowsPayload(dist);

		expect(inventory.entries.map((entry) => entry.path)).toEqual(EXPECTED_PAYLOAD_PATHS);
		for (const entry of inventory.entries) {
			for (const name of planted) {
				expect(entry.path.startsWith(name)).toBe(false);
			}
		}
	});
});

// ─── The installer packages the inventory's own list ──────────────────────────

describe("the installer packages the inventory's own list — installer/vibe-tavern.iss [Files]", () => {
	it("ships the executable, every enumerated tree and the manifest beside them", async () => {
		// The installer's [Files] is the installed channel's packaging of the
		// same one list: a tree the inventory added but the .iss forgot would
		// ship a partial installation the build's own verification cannot
		// see, and a missing manifest entry would ship a program with no
		// ground truth to check against.
		const iss = await Bun.file(join(import.meta.dir, "..", "installer", "vibe-tavern.iss")).text();

		// The .iss spells the executable through its own AppExeName define —
		// pin the define's VALUE to the inventory's name, and the [Files]
		// entry that uses it.
		expect(iss).toContain(`#define AppExeName "${WINDOWS_EXECUTABLE_NAME}"`);
		expect(iss).toContain(`Source: "{#ProjectRoot}\\out\\standalone\\{#AppExeName}"`);
		expect(iss).toContain(`Source: "{#ProjectRoot}\\out\\standalone\\${WINDOWS_PAYLOAD_MANIFEST_FILENAME}"`);
		for (const tree of WINDOWS_PAYLOAD_TREES) {
			expect(iss).toContain(`Source: "{#ProjectRoot}\\out\\standalone\\${tree}\\*"`);
			expect(iss).toContain(`DestDir: "{app}\\${tree}"`);
		}
	});
});
