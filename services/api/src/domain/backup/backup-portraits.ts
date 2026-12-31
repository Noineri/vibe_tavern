import { Database } from "bun:sqlite";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { CHARACTER_IDENTITY_FILE, IMAGE_EXTENSIONS, parseProfileMd } from "@vibe-tavern/db";
import { isSafeRelativeEntrySegment } from "./backup-manifest-parse.js";
import { isExcludedDataDirPath, isLiveDbDataDirPath, liveDbDataDirRelative, type PackedEntry } from "./backup-service.js";

export const PORTRAIT_BACKUP_KIND = "db-files-and-avatars";
export const PORTRAIT_NAMES = ["avatar", "avatar-full"].flatMap((stem) => IMAGE_EXTENSIONS.map((ext) => `${stem}.${ext}`));

export function isPortraitEntry(path: string): boolean {
	const parts = path.split("/");
	if (parts[0] === "assets") {
		const name = parts[1] ?? "";
		const dot = name.lastIndexOf(".");
		return parts.length === 2 && dot > 0 && isSafeRelativeEntrySegment(name.slice(0, dot)) && IMAGE_EXTENSIONS.some((ext) => ext === name.slice(dot + 1));
	}
	return parts.length === 3 && (parts[0] === "characters" || parts[0] === "personas") && isSafeRelativeEntrySegment(parts[1]) && PORTRAIT_NAMES.includes(parts[2]);
}

export async function localEntry(path: string) {
	return lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
}

export async function readCharacterFolderId(folder: string): Promise<string | null> {
	const profile = join(folder, "profile.md");
	if ((await localEntry(profile))?.isFile()) {
		const id = parseProfileMd(await readFile(profile, "utf8")).storageId;
		if (id) return id;
	}
	const identity = join(folder, CHARACTER_IDENTITY_FILE);
	const identityStat = await localEntry(identity);
	if (identityStat !== null) {
		if (!identityStat.isFile()) return null;
		const id = (await readFile(identity, "utf8")).trim();
		if (id !== "") return id;
	}
	return null;
}

export async function scanCharacterFolders(dataDir: string) {
	const root = join(dataDir, "characters");
	const byId = new Map<string, string>();
	const names = new Set<string>();
	const ambiguous = new Set<string>();
	const opaque = new Set<string>();
	const rootStat = await localEntry(root);
	if (rootStat !== null && !rootStat.isDirectory()) throw new Error("Unsafe characters directory");
	for (const entry of rootStat === null ? [] : await readdir(root, { withFileTypes: true })) {
		names.add(entry.name.toLowerCase());
		if (!entry.isDirectory() || !isSafeRelativeEntrySegment(entry.name)) continue;
		const id = await readCharacterFolderId(join(root, entry.name));
		if (id === null) {
			opaque.add(entry.name);
			continue;
		}
		if (byId.has(id)) ambiguous.add(id);
		else byId.set(id, entry.name);
	}
	for (const name of opaque) if (!byId.has(name)) byId.set(name, name);
	return { byId, names, ambiguous };
}

type Owner = { id: string; avatar_asset_id: string | null; avatar_full_asset_id: string | null };

export function readPortraitOwners(db: Database, table: "characters" | "personas"): Owner[] {
	if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) return [];
	return db.query<Owner, []>(`SELECT id, avatar_asset_id, avatar_full_asset_id FROM ${table} ORDER BY id`).all();
}

export async function packPortraits(dataDir: string, snapshotPath: string, liveDbPath: string): Promise<PackedEntry[]> {
	const db = new Database(snapshotPath, { readonly: true });
	const owners = (() => {
		try {
			return { characters: readPortraitOwners(db, "characters"), personas: readPortraitOwners(db, "personas") };
		} finally {
			db.close();
		}
	})();
	const folders = await scanCharacterFolders(dataDir);
	const dbRelative = liveDbDataDirRelative(dataDir, liveDbPath);
	const packed: PackedEntry[] = [];
	const add = async (source: string, path: string) => {
		if (isExcludedDataDirPath(source) || isExcludedDataDirPath(path) || isLiveDbDataDirPath(source, dbRelative)) return;
		const absolutePath = join(dataDir, ...source.split("/"));
		// Compression is Bun.Archive's per-entry decision now (the auto-store
		// rule) — the retired `stored: true` image flag has nowhere to ride.
		if ((await localEntry(absolutePath))?.isFile()) packed.push({ path, absolutePath });
	};
	const assets = new Set<string>();
	const personasSafe = (await localEntry(join(dataDir, "personas")))?.isDirectory() === true;
	for (const table of ["characters", "personas"] as const) {
		for (const owner of owners[table]) {
			for (const id of [owner.avatar_asset_id, owner.avatar_full_asset_id]) {
				if (id !== null && isSafeRelativeEntrySegment(id)) assets.add(id);
			}
			if (!isSafeRelativeEntrySegment(owner.id)) continue;
			if (table === "characters" && folders.ambiguous.has(owner.id)) throw new Error(`Ambiguous character folder for ${owner.id}`);
			const folder = table === "characters" ? folders.byId.get(owner.id) : personasSafe ? owner.id : undefined;
			if (folder === undefined || !(await localEntry(join(dataDir, table, folder)))?.isDirectory()) continue;
			// Use stable IDs in the archive, independent of a display-folder rename.
			for (const name of PORTRAIT_NAMES) await add(`${table}/${folder}/${name}`, `${table}/${owner.id}/${name}`);
		}
	}
	if ((await localEntry(join(dataDir, "assets")))?.isDirectory()) {
		for (const id of assets) for (const ext of IMAGE_EXTENSIONS) await add(`assets/${id}.${ext}`, `assets/${id}.${ext}`);
	}
	return packed;
}
