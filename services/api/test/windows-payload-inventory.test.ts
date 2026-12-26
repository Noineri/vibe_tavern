/**
 * DS-9 — the verified Windows payload inventory
 * (`domain/data-directory/windows-payload-inventory.ts`): the ONE
 * accounting of what a runnable Windows distribution holds — the
 * executable and the matching `web/`, `tokenizers/`, `drizzle/` and
 * `prompts/` trees — shared by the two build scripts and the
 * portable-copy service.
 *
 * Pins the ask's three: the enumerated package contents (every payload
 * file digested and sorted, and nothing a distribution's surroundings hold
 * — the installer marker, the uninstaller, the updater's aside, the data
 * seed, logs); the partial refusal naming each required resource the
 * loaders' probes stand on; and the wrong-version refusal — a target whose
 * bytes differ from the reference distribution, the executable included.
 * Plus the journal's own refusal, the fixed refusal order (partial before
 * mixed-version) and the extras-never-refuse rule (a prompt edited beside
 * the executable is the loader's live-edit feature, not a version
 * disagreement).
 *
 * mkdtemp `vt-windows-payload-` roots; no manual rm (the test:file
 * wrapper's private TEMP root is swept on exit). No env mutations, no
 * doubles — the module is plain filesystem reads over synthetic trees.
 */
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	collectWindowsPayloadInventory,
	verifyWindowsPayloadInventory,
	WINDOWS_EXECUTABLE_NAME,
	type WindowsPayloadAnswer,
	type WindowsPayloadInventory,
	type WindowsPayloadRefusal,
	type WindowsPayloadVerification,
} from "../src/domain/data-directory/windows-payload-inventory.js";

/** The drizzle journal's real shape (packages/db/drizzle/meta/_journal.json):
 *  every entry's `tag` names the `<tag>.sql` the migrator will apply. */
const JOURNAL_BYTES = `${JSON.stringify(
	{
		version: "7",
		dialect: "sqlite",
		entries: [
			{ idx: 0, version: "6", when: 1782435577546, tag: "0000_baseline", breakpoints: true },
			{ idx: 1, version: "6", when: 1782536341006, tag: "0001_preset_default_flag", breakpoints: true },
		],
	},
)}\n`;

/** One synthetic runnable distribution — ASCII-only so a file's byte size is
 *  its string length and the totals pin exactly. */
const PAYLOAD_FILES: Readonly<Record<string, string>> = {
	[WINDOWS_EXECUTABLE_NAME]: "synthetic-compiled-server-v1",
	"web/index.html": "<html>vibe tavern v1</html>",
	"web/assets/app-DLm4qz.js": "console.log('chunk v1');",
	"web/fonts/inter.woff2": "font-bytes-v1",
	"tokenizers/claude.json": "{\"name\":\"claude\"}",
	"tokenizers/qwen2.json": "{\"name\":\"qwen2\"}",
	"drizzle/meta/_journal.json": JOURNAL_BYTES,
	"drizzle/0000_baseline.sql": "CREATE TABLE baseline;",
	"drizzle/0001_preset_default_flag.sql": "ALTER TABLE presets ADD default_flag;",
	"prompts/summary-ai-prompt.md": "Summarize the scene. (v1)",
	"prompts/coauthor/base.md": "Coauthor base prompt (v1).",
	"prompts/experience-copilot/skills/scene.md": "Copilot scene skill (v1).",
};

/** What a real distribution's folder holds BESIDE the payload — every name
 *  the enumeration must never see: the installer marker, the uninstaller,
 *  the updater's aside copy, the ZIP-only data seed, logs. */
const SURROUNDING_FILES: Readonly<Record<string, string>> = {
	".vibe-tavern-install": "installed-by-inno-setup",
	unins000: "uninstaller-stub",
	"vibe-tavern.exe.old": "the updater's aside copy",
	"data/.vibe-tavern-fresh-install.json": "{\"kind\":\"vibe-tavern-fresh-install-seed\",\"formatVersion\":1}",
	"logs/app.log": "a settled log line",
};

async function writeFiles(dir: string, files: Readonly<Record<string, string>>): Promise<void> {
	for (const [relativePath, content] of Object.entries(files)) {
		const absolutePath = join(dir, ...relativePath.split("/"));
		await mkdir(dirname(absolutePath), { recursive: true });
		await Bun.write(absolutePath, content);
	}
}

/** Build one disposable distribution and return its absolute path. */
async function buildDistribution(files: Readonly<Record<string, string>>): Promise<string> {
	const distDir = await mkdtemp(join(tmpdir(), "vt-windows-payload-"));
	await writeFiles(distDir, files);
	return distDir;
}

function sha256Of(content: string): string {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(content);
	return hasher.digest("hex");
}

function okOf(answer: WindowsPayloadAnswer): WindowsPayloadInventory {
	if (answer.kind !== "ok") throw new Error(`expected an ok inventory; got ${JSON.stringify(answer)}`);
	return answer;
}

function verifiedOf(verification: WindowsPayloadVerification): Extract<WindowsPayloadVerification, { kind: "ok" }> {
	if (verification.kind !== "ok") throw new Error(`expected an ok verification; got ${JSON.stringify(verification)}`);
	return verification;
}

// Narrowing helpers — each hands its call site the refusal member's own
// facts (offenders, the journal's detail), never the whole union (the
// copy-inventory test's idiom).
function refusalOf(answer: WindowsPayloadAnswer | WindowsPayloadVerification, reason: "partial_payload"): Extract<WindowsPayloadRefusal, { reason: "partial_payload" }>;
function refusalOf(answer: WindowsPayloadAnswer | WindowsPayloadVerification, reason: "unreadable_drizzle_journal"): Extract<WindowsPayloadRefusal, { reason: "unreadable_drizzle_journal" }>;
function refusalOf(answer: WindowsPayloadAnswer | WindowsPayloadVerification, reason: "mixed_version_payload"): Extract<WindowsPayloadRefusal, { reason: "mixed_version_payload" }>;
function refusalOf(answer: WindowsPayloadAnswer | WindowsPayloadVerification, reason: string): WindowsPayloadRefusal {
	if (answer.kind !== "refused" || answer.reason !== reason) {
		throw new Error(`expected a ${reason} refusal; got ${JSON.stringify(answer)}`);
	}
	return answer;
}

const PAYLOAD_TOTAL_BYTES = Object.values(PAYLOAD_FILES).reduce((sum, content) => sum + content.length, 0);

// ─── The package contents ────────────────────────────────────────────────────

describe("the inventory — the payload enumerated, the surroundings invisible", () => {
	it("enumerates every payload file, digested and sorted, and nothing a distribution's surroundings hold", async () => {
		const distDir = await buildDistribution({ ...PAYLOAD_FILES, ...SURROUNDING_FILES });

		const answer = okOf(await collectWindowsPayloadInventory(distDir));

		expect(answer.entries.map((entry) => entry.path)).toEqual([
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
			"web/fonts/inter.woff2",
			"web/index.html",
		]);
		expect(answer.totalBytes).toBe(PAYLOAD_TOTAL_BYTES);
		// The digest is the file's own SHA-256, not an opaque string.
		const indexHtml = answer.entries.find((entry) => entry.path === "web/index.html");
		expect(indexHtml?.sha256).toBe(sha256Of(PAYLOAD_FILES["web/index.html"] ?? ""));
	});

	it("refuses a relative directory loudly — a CWD-anchored walk is the ambiguity the plan forbids", async () => {
		let thrown: unknown;
		try {
			await collectWindowsPayloadInventory("relative/dist");
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
	});
});

// ─── The partial refusal — every loader's probe names its own resource ─────

describe("a partial distribution refuses with the missing resource named", () => {
	it("the executable", async () => {
		const files = { ...PAYLOAD_FILES };
		delete files[WINDOWS_EXECUTABLE_NAME];
		const answer = await collectWindowsPayloadInventory(await buildDistribution(files));

		expect(answer).toEqual({
			kind: "refused",
			reason: "partial_payload",
			offenders: [{ path: WINDOWS_EXECUTABLE_NAME, detail: "the Windows executable is missing" }],
		});
	});

	it("the web bundle's entry point", async () => {
		const files = { ...PAYLOAD_FILES };
		delete files["web/index.html"];
		const answer = await collectWindowsPayloadInventory(await buildDistribution(files));

		expect(answer).toEqual({
			kind: "refused",
			reason: "partial_payload",
			offenders: [{ path: "web/index.html", detail: "the web bundle's entry point is missing" }],
		});
	});

	it("the tokenizer runtime's probe file", async () => {
		const files = { ...PAYLOAD_FILES };
		delete files["tokenizers/claude.json"];
		const answer = await collectWindowsPayloadInventory(await buildDistribution(files));

		expect(answer).toEqual({
			kind: "refused",
			reason: "partial_payload",
			offenders: [{ path: "tokenizers/claude.json", detail: "the tokenizer runtime's probe file is missing" }],
		});
	});

	it("a migration the journal lists", async () => {
		const files = { ...PAYLOAD_FILES };
		delete files["drizzle/0001_preset_default_flag.sql"];
		const answer = await collectWindowsPayloadInventory(await buildDistribution(files));

		expect(answer).toEqual({
			kind: "refused",
			reason: "partial_payload",
			offenders: [
				{ path: "drizzle/0001_preset_default_flag.sql", detail: "the journal lists this migration and its file is missing" },
			],
		});
	});

	it("a prompt tree without one flat prompt file", async () => {
		const files = { ...PAYLOAD_FILES };
		delete files["prompts/summary-ai-prompt.md"];
		const answer = await collectWindowsPayloadInventory(await buildDistribution(files));

		expect(answer).toEqual({
			kind: "refused",
			reason: "partial_payload",
			offenders: [{ path: "prompts/", detail: "the prompt tree holds no flat prompt file" }],
		});
	});

	it("a folder that never got built names every missing probe at once", async () => {
		const answer = await collectWindowsPayloadInventory(await mkdtemp(join(tmpdir(), "vt-windows-payload-")));

		const paths = refusalOf(answer, "partial_payload").offenders.map((offender) => offender.path);
		expect(paths).toContain(WINDOWS_EXECUTABLE_NAME);
		expect(paths).toContain("web/index.html");
		expect(paths).toContain("tokenizers/claude.json");
		expect(paths).toContain("drizzle/meta/_journal.json");
		expect(paths).toContain("prompts/");
	});
});

// ─── The journal's own refusal ──────────────────────────────────────────────

describe("a journal the migrator cannot run on refuses with its own fact", () => {
	it("not JSON", async () => {
		const files: Record<string, string> = { ...PAYLOAD_FILES, "drizzle/meta/_journal.json": "not json{{" };
		const answer = await collectWindowsPayloadInventory(await buildDistribution(files));

		expect(refusalOf(answer, "unreadable_drizzle_journal").detail).toContain("not valid JSON");
	});

	it("no entries array", async () => {
		const files: Record<string, string> = { ...PAYLOAD_FILES, "drizzle/meta/_journal.json": "{\"version\":\"7\"}" };
		const answer = await collectWindowsPayloadInventory(await buildDistribution(files));

		expect(refusalOf(answer, "unreadable_drizzle_journal").detail).toBe("the journal holds no entries array");
	});
});

// ─── The wrong-version refusal ──────────────────────────────────────────────

async function collectReference(): Promise<WindowsPayloadInventory> {
	return okOf(await collectWindowsPayloadInventory(await buildDistribution(PAYLOAD_FILES)));
}

describe("the verification against the reference distribution", () => {
	it("accepts a byte-equal copy of the reference", async () => {
		const reference = await collectReference();
		const verification = verifiedOf(await verifyWindowsPayloadInventory(await buildDistribution(PAYLOAD_FILES), reference));

		// A byte-equal copy inventories identically — same entries, same order.
		expect(verification.inventory.entries).toEqual(reference.entries);
	});

	it("refuses a mixed-version installation — the target's web bundle came from another build", async () => {
		const reference = await collectReference();
		const otherBuild: Record<string, string> = {
			...PAYLOAD_FILES,
			"web/assets/app-DLm4qz.js": "console.log('chunk v2 — a web bundle from another build');",
		};
		const verification = await verifyWindowsPayloadInventory(await buildDistribution(otherBuild), reference);

		expect(refusalOf(verification, "mixed_version_payload").offenders).toEqual([
			{
				path: "web/assets/app-DLm4qz.js",
				detail: "the target's bytes differ from the reference distribution",
				// The expected digest is derived from the reference's own known
				// input bytes, not read back from the collected answer.
				expectedSha256: sha256Of(PAYLOAD_FILES["web/assets/app-DLm4qz.js"] ?? ""),
				actualSha256: sha256Of(otherBuild["web/assets/app-DLm4qz.js"] ?? ""),
			},
		]);
	});

	it("refuses a target whose executable came from another build", async () => {
		const reference = await collectReference();
		const otherExe: Record<string, string> = { ...PAYLOAD_FILES, [WINDOWS_EXECUTABLE_NAME]: "synthetic-compiled-server-v2" };
		const verification = await verifyWindowsPayloadInventory(await buildDistribution(otherExe), reference);

		expect(refusalOf(verification, "mixed_version_payload").offenders.map((offender) => offender.path)).toEqual([
			WINDOWS_EXECUTABLE_NAME,
		]);
	});

	it("refuses a partial target — a reference entry the copy never wrote", async () => {
		const reference = await collectReference();
		const partial = { ...PAYLOAD_FILES };
		delete partial["prompts/coauthor/base.md"];
		const verification = await verifyWindowsPayloadInventory(await buildDistribution(partial), reference);

		expect(refusalOf(verification, "partial_payload").offenders.map((offender) => offender.path)).toEqual([
			"prompts/coauthor/base.md",
		]);
	});

	it("partial wins the fixed order when a target is both partial and mixed-version", async () => {
		const reference = await collectReference();
		const both: Record<string, string> = {
			...PAYLOAD_FILES,
			"tokenizers/claude.json": "{\"name\":\"claude-v2\"}",
		};
		delete both["web/index.html"];
		const verification = await verifyWindowsPayloadInventory(await buildDistribution(both), reference);

		expect(refusalOf(verification, "partial_payload").offenders.map((offender) => offender.path)).toEqual([
			"web/index.html",
		]);
	});

	it("never refuses a target's extra files — user additions ride the destination", async () => {
		const reference = await collectReference();
		const withExtras: Record<string, string> = {
			...PAYLOAD_FILES,
			"prompts/user-override.md": "the owner edited a prompt beside her executable",
			"web/extra-drop.txt": "a file the reference does not hold",
		};
		const verification = verifiedOf(await verifyWindowsPayloadInventory(await buildDistribution(withExtras), reference));

		// The target's own inventory accounts the extras — they occupy the
		// destination like any other byte the copy plan counted.
		const paths = verification.inventory.entries.map((entry) => entry.path);
		expect(paths).toContain("prompts/user-override.md");
		expect(paths).toContain("web/extra-drop.txt");
	});

	it("refuses a target that is not a runnable distribution with the target's own fact", async () => {
		const reference = await collectReference();
		const empty = await mkdtemp(join(tmpdir(), "vt-windows-payload-"));
		const verification = await verifyWindowsPayloadInventory(empty, reference);

		expect(refusalOf(verification, "partial_payload").offenders.length).toBeGreaterThanOrEqual(5);
	});
});
