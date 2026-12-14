import type { Database } from "bun:sqlite";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { CHARACTER_IDENTITY_FILE, IMAGE_EXTENSIONS } from "@vibe-tavern/db";
import { isSafeRelativeEntrySegment } from "./backup-manifest-parse.js";
import type { BackupManifestKind } from "./backup-manifest.js";
import { localEntry, PORTRAIT_BACKUP_KIND, PORTRAIT_NAMES, scanCharacterFolders } from "./backup-portraits.js";
import { BACKUP_SCHEMA } from "./backup-merge-analysis.js";

export interface MergePortraitFacts {
	readonly equalCharacterMedia: ReadonlySet<string>;
	readonly conflicts: ReadonlyMap<string, ReadonlySet<string>>;
}

async function signature(file: string): Promise<string> {
	const hasher = new Bun.CryptoHasher("sha256");
	for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
	return hasher.digest("hex");
}

async function tree(root: string, prefix = ""): Promise<Record<string, string> | null> {
	const info = await localEntry(join(root, prefix));
	if (info === null) return {};
	if (!info.isDirectory()) return null;
	const result: Record<string, string> = {};
	for (const item of await readdir(join(root, prefix), { withFileTypes: true })) {
		if (prefix === "" && item.name === CHARACTER_IDENTITY_FILE) continue;
		const path = prefix === "" ? item.name : `${prefix}/${item.name}`;
		if (item.isDirectory()) {
			const nested = await tree(root, path);
			if (nested === null) return null;
			Object.assign(result, nested);
		} else if (item.isFile()) result[path] = await signature(join(root, path));
		else return null;
	}
	return result;
}

function equal(left: Record<string, string>, right: Record<string, string>): boolean {
	return Object.keys(left).length === Object.keys(right).length && Object.keys(left).every((key) => left[key] === right[key]);
}

/** Probe real bytes; an omitted or unsafe file is not proof of equality. */
export async function scanMergePortraitFacts(db: Database, scopeRoot: string, dataDir: string, kind: BackupManifestKind | undefined): Promise<MergePortraitFacts> {
	const conflicts = new Map<string, Set<string>>([["characters", new Set()], ["personas", new Set()]]);
	const equalCharacterMedia = new Set<string>();
	const portraits = kind === PORTRAIT_BACKUP_KIND;
	const full = kind === undefined || kind === "full";
	const liveCharacters = await scanCharacterFolders(dataDir);
	const backupCharacters = full ? await scanCharacterFolders(scopeRoot) : null;
	const assetsSafe = (await localEntry(join(dataDir, "assets")))?.isDirectory() === true;
	const stagedAssetsSafe = (await localEntry(join(scopeRoot, "assets")))?.isDirectory() === true;
	for (const table of ["characters", "personas"] as const) {
		const personasSafe = (await localEntry(join(dataDir, "personas")))?.isDirectory() === true;
		const backupPersonasSafe = (await localEntry(join(scopeRoot, "personas")))?.isDirectory() === true;
		type Row = { id: string; live_thumb: string | null; live_full: string | null; backup_thumb: string | null; backup_full: string | null };
		const rows = db.query<Row, []>(`SELECT b.id, c.avatar_asset_id live_thumb, c.avatar_full_asset_id live_full, b.avatar_asset_id backup_thumb, b.avatar_full_asset_id backup_full FROM main.${table} c JOIN ${BACKUP_SCHEMA}.${table} b ON b.id = c.id`).all();
		for (const row of rows) {
			const { id } = row;
			if (!isSafeRelativeEntrySegment(id) || liveCharacters.ambiguous.has(id) || backupCharacters?.ambiguous.has(id)) continue;
			const currentName = table === "characters" ? liveCharacters.byId.get(id) : personasSafe ? id : undefined;
			const backupName = !(full || portraits) ? undefined : table === "characters" && !portraits ? backupCharacters?.byId.get(id) : table === "characters" || backupPersonasSafe ? id : undefined;
			const current = currentName === undefined ? {} : await tree(join(dataDir, table, currentName));
			const backup = backupName === undefined ? {} : await tree(join(scopeRoot, table, backupName));
			if (current === null || backup === null) continue;
			let flatVerified = true;
			let flatConflict = false;
			for (const [liveId, backupId] of [[row.live_thumb, row.backup_thumb], [row.live_full, row.backup_full]]) {
				if (liveId === null && backupId === null) continue;
				if (liveId !== backupId || backupId === null || !isSafeRelativeEntrySegment(backupId)) { flatVerified = false; continue; }
				for (const ext of IMAGE_EXTENSIONS) {
					const liveFile = join(dataDir, "assets", `${backupId}.${ext}`);
					const backupFile = join(scopeRoot, "assets", `${backupId}.${ext}`);
					const left = assetsSafe ? await localEntry(liveFile) : null;
					const right = stagedAssetsSafe ? await localEntry(backupFile) : null;
					if (left === null && right === null) continue;
					const same = left?.isFile() && right?.isFile() && await signature(liveFile) === await signature(backupFile);
					if (!same) { flatVerified = false; if (right?.isFile()) flatConflict = true; }
				}
			}
			const compare = portraits ? Object.fromEntries(Object.entries(current).filter(([name]) => PORTRAIT_NAMES.includes(name))) : current;
			if ((full || portraits) && (!equal(compare, backup) || flatConflict)) conflicts.get(table)?.add(id);
			if (table === "characters" && flatVerified && equal(current, backup)) equalCharacterMedia.add(id);
		}
	}
	return { conflicts, equalCharacterMedia };
}
