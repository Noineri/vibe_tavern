/**
 * The merge's file-only content inventory (DATA_BACKUP_RESTORE_PLAN RV-9,
 * wave 9 item 9) — the ONE walk that reads the file-backed content (user
 * themes, the file-backed skill libraries) off a data-dir-shaped tree, and
 * the probe that classifies the two sides of a merge against each other.
 *
 * Both sides of a merge carry the same layout: the STAGED extraction's scope
 * root (where a validated archive's themes and skills stand) and the CURRENT
 * install's data dir. The probe answers, per supported root, per backup
 * item: `missing-live` (only in the backup), `identical` (both sides, every
 * file's bytes equal) or `differs` (both sides, at least one differing file
 * — a file present on one side only IS a difference), plus the current
 * side's item ids (the collision set and the reference-resolvability side
 * the engine plans with).
 *
 * Walk rules, following the archive walker's and the skill scanner's own
 * conventions:
 * - themes are the `.css` files of `themes/` — the user theme library's own
 *   listing contract; any other entry there is not library content;
 * - a skill is one top-level DIRECTORY of a user skill root — the import
 *   contract's "skills must live in their own directory"; its files are
 *   every ordinary file below it, keyed path-relative to the skill folder;
 * - symbolic links are skipped and never followed (the scanner's sandbox
 *   convention), and dot-prefixed entries are skipped (mid-write temp files
 *   — the archive's exclusion list drops them, so they are not content).
 *
 * The engine never imports this module: the stager probes and hands the
 * facts over (merge-file-plan.ts holds the vocabulary and the decisions).
 */

import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
	MERGE_FILE_ROOTS,
	type MergeFileCurrentIds,
	type MergeFileItemFact,
	type MergeFileItemFacts,
	type MergeFileRoot,
} from "./merge-file-plan.js";

/** What the probe answers: the per-root facts (backup-carried items only)
 *  and the current side's item ids per root. */
export interface MergeFileContentScan {
	readonly facts: MergeFileItemFacts;
	readonly currentIds: MergeFileCurrentIds;
}

/** One scanned item: its id and its files (relative path → absolute path). */
type ScannedItem = Map<string, string>;

const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** True when a directory entry is ordinary walkable content: not a symlink
 *  (never followed) and not dot-prefixed (mid-write temp / hidden). */
async function isWalkableDirectory(path: string): Promise<boolean> {
	const stat = await lstat(path).catch(() => null);
	return stat !== null && stat.isDirectory() && !stat.isSymbolicLink();
}

/** Every ordinary file below `dir`, keyed path-relative to it (forward
 *  slashes, sorted walk order). Missing dir → empty. */
async function listFilesRelative(dir: string): Promise<ScannedItem> {
	const files: ScannedItem = new Map<string, string>();
	const walk = async (prefix: string): Promise<void> => {
		let entries: { name: string; directory: boolean; file: boolean }[];
		try {
			const dirents = await readdir(join(dir, ...prefix.split("/").filter(Boolean)), { withFileTypes: true });
			entries = [...dirents].sort(byName).map((entry) => ({ name: entry.name, directory: entry.isDirectory(), file: entry.isFile() }));
		} catch {
			return; // a missing root simply scans as empty
		}
		for (const entry of entries) {
			const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			const segments = relativePath.split("/");
			if (entry.name.startsWith(".")) continue;
			if (entry.directory && (await isWalkableDirectory(join(dir, ...segments)))) {
				await walk(relativePath);
				continue;
			}
			if (entry.file && !(await isSymlink(join(dir, ...segments)))) {
				files.set(relativePath, join(dir, ...segments));
			}
		}
	};
	await walk("");
	return files;
}

async function isSymlink(path: string): Promise<boolean> {
	const stat = await lstat(path).catch(() => null);
	return stat !== null && stat.isSymbolicLink();
}

/** The items of one root on one tree: theme root → its `.css` files; skill
 *  root → its top-level skill directories with every file below them. */
async function inventoryRoot(rootDir: string, root: MergeFileRoot): Promise<Map<string, ScannedItem>> {
	const items = new Map<string, ScannedItem>();
	if (root.kind === "theme") {
		const files = await listFilesRelative(rootDir);
		for (const [relativePath, absolutePath] of files) {
			if (!relativePath.endsWith(".css")) continue;
			const id = relativePath.slice(0, -".css".length);
			items.set(id, new Map([[relativePath, absolutePath]]));
		}
		return items;
	}
	let entries: { name: string; directory: boolean }[] = [];
	try {
		const dirents = await readdir(rootDir, { withFileTypes: true });
		entries = [...dirents].sort(byName).map((entry) => ({ name: entry.name, directory: entry.isDirectory() }));
	} catch {
		return items; // a missing root simply scans as empty
	}
	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue;
		if (!entry.directory || !(await isWalkableDirectory(join(rootDir, entry.name)))) continue;
		items.set(entry.name, await listFilesRelative(join(rootDir, entry.name)));
	}
	return items;
}

/** Byte equality of the two sides' file sets: same relative paths, every
 *  pair's bytes equal. */
async function filesEqual(backupFiles: ScannedItem, currentFiles: ScannedItem): Promise<boolean> {
	if (backupFiles.size !== currentFiles.size) return false;
	for (const [relativePath, backupPath] of backupFiles) {
		const currentPath = currentFiles.get(relativePath);
		if (currentPath === undefined) return false;
		const [backupBytes, currentBytes] = await Promise.all([readFile(backupPath), readFile(currentPath)]);
		if (!backupBytes.equals(currentBytes)) return false;
	}
	return true;
}

/**
 * Probe both trees of a merge: per supported root, how every backup-carried
 * item compares against the current install, and the current side's item
 * ids. Missing roots simply scan as empty — a db-only archive (or an install
 * without themes or skills) answers zeros, never an error.
 */
export async function scanMergeFileContent(backupDataDir: string, currentDataDir: string): Promise<MergeFileContentScan> {
	const facts: Record<string, Record<string, MergeFileItemFact>> = {};
	const currentIds: Record<string, string[]> = {};
	for (const root of MERGE_FILE_ROOTS) {
		const backupItems = await inventoryRoot(join(backupDataDir, ...root.path.split("/")), root);
		const currentItems = await inventoryRoot(join(currentDataDir, ...root.path.split("/")), root);
		facts[root.path] = {};
		currentIds[root.path] = [...currentItems.keys()].sort();
		for (const backupId of [...backupItems.keys()].sort()) {
			const backupFiles = backupItems.get(backupId)!;
			const currentFiles = currentItems.get(backupId);
			facts[root.path][backupId] =
				currentFiles === undefined ? "missing-live" : (await filesEqual(backupFiles, currentFiles)) ? "identical" : "differs";
		}
	}
	return { facts, currentIds };
}
