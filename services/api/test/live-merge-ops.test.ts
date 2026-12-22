/**
 * BR-13c commit 1 — the merge operations' LIVE applier
 * (`server/live-merge-ops.ts`): the hook's own move-aside-then-in appliers,
 * reached without a marker, for a caller that runs while the server lives.
 *
 * Pinned here (pure filesystem fixtures — no database, no hold):
 * - media and file operations land through the ONE primitive: an insert
 *   folder arrives, an overwritten folder's live content moves aside WHOLE
 *   (recoverable in the aside folder, never deleted) and the staged copy
 *   takes its place, a theme file and a nested skill folder land;
 * - every landed operation is counted, and a FAILED operation is reported
 *   by its data-dir-relative target path and the failure's message — while
 *   the remaining operations still run (the report is the live apply's
 *   `failedFiles` source; a failure is never silent and never stops the
 *   rest);
 * - a portrait archive's stale portrait extras move aside beside the ops.
 */
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renameWithRetry } from "@vibe-tavern/db";
import { applyMergeOpsLive } from "../src/server/live-merge-ops.js";

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

const AVATAR_A = "target avatar bytes";
const AVATAR_B = "staged avatar bytes";

interface Fixture {
	readonly dataDir: string;
	readonly scopeRoot: string;
	readonly replacedDir: string;
}

/** One live apply's three trees: the data dir (live content), the staged
 *  tree (the extraction's scope root), and the aside folder. */
async function makeFixture(prefix: string): Promise<Fixture> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const dataDir = join(root, "data");
	const scopeRoot = join(root, "staged");
	const replacedDir = join(dataDir, "backups", "replaced-fixture");
	await mkdir(dataDir, { recursive: true });
	await mkdir(scopeRoot, { recursive: true });
	return { dataDir, scopeRoot, replacedDir };
}

const writeText = async (path: string, body: string): Promise<void> => {
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, body);
};

const readText = async (path: string): Promise<string> => await readFile(path, "utf8");

describe("applyMergeOpsLive — the merge ops' live applier (BR-13c)", () => {
	it("lands media and file operations through the hook's primitive and counts them", async () => {
		const f = await makeFixture("vt-live-merge-ops-land-");
		// Live tree: a shared character folder (an overwrite target) and a
		// local theme the merge does not bring.
		await writeText(join(f.dataDir, "characters", "shared-char", "avatar.png"), AVATAR_A);
		await writeText(join(f.dataDir, "characters", "shared-char", "gallery", "local.png"), "local gallery");
		await writeText(join(f.dataDir, "themes", "local-theme.css"), "/* local */\n");
		// Staged tree: the arriving copies — an insert folder and the
		// overwrite folder's staged bytes, plus a theme file and a nested
		// skill folder.
		await writeText(join(f.scopeRoot, "characters", "shared-char", "avatar.png"), AVATAR_B);
		await writeText(join(f.scopeRoot, "characters", "fresh-char", "avatar.png"), AVATAR_B);
		await writeText(join(f.scopeRoot, "themes", "fresh-theme.css"), "/* fresh */\n");
		await writeText(join(f.scopeRoot, "coauthor", "skills", "fresh-skill", "SKILL.md"), "staged skill\n");
		await writeText(join(f.scopeRoot, "coauthor", "skills", "fresh-skill", "lib", "deep.js"), "deep\n");

		const report = await applyMergeOpsLive({
			dataDirAbs: f.dataDir,
			scopeRoot: f.scopeRoot,
			replacedDirAbs: f.replacedDir,
			mediaOps: [
				{ kind: "entity-folder", folder: "characters", fromName: "shared-char", toName: "shared-char" },
				{ kind: "entity-folder", folder: "characters", fromName: "fresh-char", toName: "fresh-char" },
			],
			fileOps: [
				{ kind: "theme", root: "themes", fromName: "fresh-theme.css", toName: "fresh-theme.css" },
				{ kind: "skill", root: "coauthor/skills", fromName: "fresh-skill", toName: "fresh-skill" },
			],
		});

		// Every operation landed, each counted.
		expect(report.applied).toBe(4);
		expect(report.failed).toEqual([]);
		// The overwrite: the staged bytes live, the prior bytes aside WHOLE —
		// the local gallery file rode along (a folder moves whole).
		expect(await readText(join(f.dataDir, "characters", "shared-char", "avatar.png"))).toBe(AVATAR_B);
		expect(await readText(join(f.replacedDir, "characters", "shared-char", "avatar.png"))).toBe(AVATAR_A);
		expect(await readText(join(f.replacedDir, "characters", "shared-char", "gallery", "local.png"))).toBe("local gallery");
		// The insert landed under its own name.
		expect(await readText(join(f.dataDir, "characters", "fresh-char", "avatar.png"))).toBe(AVATAR_B);
		// The file-only content landed with its nested structure; the local
		// theme the merge never brought stays.
		expect(await readText(join(f.dataDir, "themes", "fresh-theme.css"))).toBe("/* fresh */\n");
		expect(await readText(join(f.dataDir, "coauthor", "skills", "fresh-skill", "lib", "deep.js"))).toBe("deep\n");
		expect(await readText(join(f.dataDir, "themes", "local-theme.css"))).toBe("/* local */\n");
	});

	it("a failed operation is reported by name and the remaining operations still run", async () => {
		const f = await makeFixture("vt-live-merge-ops-fail-");
		await writeText(join(f.dataDir, "characters", "shared-char", "avatar.png"), AVATAR_A);
		await writeText(join(f.scopeRoot, "characters", "shared-char", "avatar.png"), AVATAR_B);
		await writeText(join(f.scopeRoot, "characters", "fresh-char", "avatar.png"), AVATAR_B);

		// The rename seam fails exactly the FIRST op's into-place move (its
		// source is the staged tree) — the aside has already moved, so the
		// failure names the op and the rest still land.
		const failingMove = async (from: string, to: string): Promise<void> => {
			if (to.includes(join("characters", "shared-char")) && from.includes("staged")) {
				throw new Error("fixture rename failure at the into-place move");
			}
			await renameWithRetry(from, to);
		};
		const report = await applyMergeOpsLive({
			dataDirAbs: f.dataDir,
			scopeRoot: f.scopeRoot,
			replacedDirAbs: f.replacedDir,
			mediaOps: [
				{ kind: "entity-folder", folder: "characters", fromName: "shared-char", toName: "shared-char" },
				{ kind: "entity-folder", folder: "characters", fromName: "fresh-char", toName: "fresh-char" },
			],
			fileOps: [],
			move: failingMove,
		});

		expect(report.applied).toBe(1);
		expect(report.failed).toEqual([
			{ name: "characters/shared-char", reason: "fixture rename failure at the into-place move" },
		]);
		// The failed op's live content is recoverable in the aside folder —
		// never deleted.
		expect(await readText(join(f.replacedDir, "characters", "shared-char", "avatar.png"))).toBe(AVATAR_A);
		// The remaining op landed.
		expect(await readText(join(f.dataDir, "characters", "fresh-char", "avatar.png"))).toBe(AVATAR_B);
	});

	it("a portrait archive's stale portrait extras move aside beside the ops", async () => {
		const f = await makeFixture("vt-live-merge-ops-extras-");
		await writeText(join(f.dataDir, "characters", "portrait-char", "avatar-full.webp"), "stale live portrait");
		await writeText(join(f.scopeRoot, "characters", "portrait-char", "avatar.png"), "staged portrait");

		const report = await applyMergeOpsLive({
			dataDirAbs: f.dataDir,
			scopeRoot: f.scopeRoot,
			replacedDirAbs: f.replacedDir,
			mediaOps: [{ kind: "portrait-file", folder: "characters", ownerId: "portrait-char", fromName: "portrait-char/avatar.png", toName: "portrait-char/avatar.png" }],
			fileOps: [],
			portraitExtras: ["characters/portrait-char/avatar-full.webp"],
		});

		expect(report.applied).toBe(2);
		expect(report.failed).toEqual([]);
		// The staged portrait landed; the stale live portrait moved aside
		// whole — recoverable, never deleted.
		expect(await readText(join(f.dataDir, "characters", "portrait-char", "avatar.png"))).toBe("staged portrait");
		expect(await readText(join(f.replacedDir, "characters", "portrait-char", "avatar-full.webp"))).toBe("stale live portrait");
	});

	it("a failed portrait extra is reported by name; a missing extra moves nothing", async () => {
		const f = await makeFixture("vt-live-merge-ops-extra-fail-");
		await writeText(join(f.dataDir, "characters", "kept-char", "avatar-full.webp"), "stale live portrait");
		const failingMove = async (from: string, to: string): Promise<void> => {
			if (to.includes("replaced-fixture")) throw new Error("fixture aside failure");
			await renameWithRetry(from, to);
		};
		const report = await applyMergeOpsLive({
			dataDirAbs: f.dataDir,
			scopeRoot: f.scopeRoot,
			replacedDirAbs: f.replacedDir,
			mediaOps: [],
			fileOps: [],
			portraitExtras: ["characters/gone-char/avatar-full.webp", "characters/kept-char/avatar-full.webp"],
			move: failingMove,
		});
		// The missing extra moved nothing (and is not a failure); the present
		// one failed at its aside move and is named.
		expect(report.applied).toBe(0);
		expect(report.failed).toEqual([
			{ name: "characters/kept-char/avatar-full.webp", reason: "fixture aside failure" },
		]);
		expect(await exists(join(f.dataDir, "characters", "gone-char"))).toBe(false);
		// The failed extra's live file stayed exactly where it was.
		expect(await readText(join(f.dataDir, "characters", "kept-char", "avatar-full.webp"))).toBe("stale live portrait");
	});
});
