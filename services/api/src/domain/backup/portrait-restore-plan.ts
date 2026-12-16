import { Database } from "bun:sqlite";
import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { CHARACTER_IDENTITY_FILE, IMAGE_EXTENSIONS } from "@vibe-tavern/db";
import { invalidManifest, isSafeRelativeEntrySegment } from "./backup-manifest-parse.js";
import { isPortraitEntry, localEntry, PORTRAIT_BACKUP_KIND, PORTRAIT_NAMES, readPortraitOwners, scanCharacterFolders } from "./backup-portraits.js";
import { isLiveDbDataDirPath, liveDbDataDirRelative } from "./backup-service.js";
import { collisionResolve } from "./merge-file-plan.js";
import type { PendingMergeMediaOp, PendingRestoreMarker } from "./restore-service.js";
import type { ValidatedBackup } from "./backup-validator.js";

type PortraitArrival = { folder: "characters" | "personas"; backupId: string; appliedId: string };

/** Use the archive ID for lookup and the current registry identity for placement. */
export async function planPortraitMedia(
	scopeRoot: string, dataDir: string, dbPath: string | undefined, arrivals: readonly PortraitArrival[],
): Promise<{ mediaOps: PendingMergeMediaOp[]; portraitExtras: string[] }> {
	const mediaOps: PendingMergeMediaOp[] = [];
	const portraitExtras: string[] = [];
	const { byId, names, ambiguous } = await scanCharacterFolders(dataDir);
	const dbRel = liveDbDataDirRelative(dataDir, dbPath);
	for (const { folder, backupId, appliedId } of arrivals) {
		if (!isSafeRelativeEntrySegment(backupId) || !isSafeRelativeEntrySegment(appliedId)) continue;
		const source = join(scopeRoot, folder, backupId);
		const hasSource = (await localEntry(source))?.isDirectory() === true;
		if (folder === "characters" && ambiguous.has(appliedId)) throw new Error(`Ambiguous live character folder for ${appliedId}`);
		const existing = folder === "characters" ? byId.get(appliedId) : appliedId;
		if (!hasSource && existing === undefined) continue;
		const target = existing ?? collisionResolve(appliedId, names);
		if (folder === "characters") names.add(target.toLowerCase());
		const liveRoot = join(dataDir, folder);
		const liveRootStat = await localEntry(liveRoot);
		if (liveRootStat !== null && !liveRootStat.isDirectory()) throw new Error(`Unsafe live ${folder} directory`);
		const liveFolderStat = await localEntry(join(liveRoot, target));
		if (liveFolderStat !== null && !liveFolderStat.isDirectory()) throw new Error(`Unsafe live ${folder}/${target} directory`);
		for (const name of PORTRAIT_NAMES) {
			const to = `${target}/${name}`;
			if (isLiveDbDataDirPath(`${folder}/${to}`, dbRel)) continue;
			if (hasSource && (await localEntry(join(source, name)))?.isFile()) {
				mediaOps.push({ kind: "portrait-file", folder, ownerId: appliedId, fromName: `${backupId}/${name}`, toName: to });
			} else if (existing !== undefined && (await localEntry(join(liveRoot, to)))?.isFile()) {
				portraitExtras.push(`${folder}/${to}`);
			}
		}
		if (hasSource && folder === "characters" && !(await localEntry(join(liveRoot, target, CHARACTER_IDENTITY_FILE)))?.isFile()) {
			const fromName = `${backupId}/${CHARACTER_IDENTITY_FILE}`;
			const toName = `${target}/${CHARACTER_IDENTITY_FILE}`;
			if (isLiveDbDataDirPath(`${folder}/${toName}`, dbRel)) throw new Error("Portrait identity conflicts with the live database path");
			await writeFile(join(scopeRoot, folder, fromName), `${appliedId}\n`);
			mediaOps.push({ kind: "portrait-file", folder, ownerId: appliedId, fromName, toName });
		}
	}
	return { mediaOps, portraitExtras };
}

export function verifyPortraitOwners(db: Database, paths: readonly string[]): void {
	const characters = readPortraitOwners(db, "characters");
	const personas = readPortraitOwners(db, "personas");
	const assets = new Set([...characters, ...personas].flatMap((owner) => [owner.avatar_asset_id, owner.avatar_full_asset_id]));
	const owners = { characters: new Set(characters.map((owner) => owner.id)), personas: new Set(personas.map((owner) => owner.id)) };
	for (const path of paths) {
		if (!isPortraitEntry(path)) continue;
		const [folder, name] = path.split("/");
		if (folder === "assets" ? !assets.has(name.slice(0, name.lastIndexOf("."))) :
			(folder === "characters" || folder === "personas") && !owners[folder].has(name)) {
			throw invalidManifest(`Portrait entry ${path} has no owner in the snapshot`);
		}
	}
}

export async function planPortraitReplace(validated: ValidatedBackup, dataDir: string, dbPath?: string): Promise<Partial<PendingRestoreMarker>> {
	const manifest = validated.manifest;
	if (manifest?.kind !== PORTRAIT_BACKUP_KIND) return {};
	const db = new Database(validated.dbFile, { readonly: true });
	let arrivals: PortraitArrival[];
	try {
		arrivals = (["characters", "personas"] as const).flatMap((folder) =>
			readPortraitOwners(db, folder).map(({ id }) => ({ folder, backupId: id, appliedId: id })));
	} finally {
		db.close();
	}
	const scopeRoot = join(validated.extractionDir, validated.rootPrefix);
	const plan = await planPortraitMedia(scopeRoot, dataDir, dbPath, arrivals);
	const dbRel = liveDbDataDirRelative(dataDir, dbPath);
	const dropped = new Set(validated.droppedEntries.map((entry) => entry.path));
	const paths = manifest.entries.map((entry) => entry.path).filter((path) => !dropped.has(path));
	const incoming = new Set(paths);
	const assetIds = new Set<string>();
	for (const path of paths) {
		if (!path.startsWith("assets/") || isLiveDbDataDirPath(path, dbRel)) continue;
		const name = basename(path);
		assetIds.add(name.slice(0, name.lastIndexOf(".")));
		plan.mediaOps.push({ kind: "asset-file", folder: "assets", fromName: name, toName: name });
	}
	if ((await localEntry(join(dataDir, "assets")))?.isDirectory()) {
		for (const id of assetIds) for (const ext of IMAGE_EXTENSIONS) {
			const path = `assets/${id}.${ext}`;
			if (!incoming.has(path) && !isLiveDbDataDirPath(path, dbRel) && (await localEntry(join(dataDir, path)))?.isFile()) plan.portraitExtras.push(path);
		}
	}
	return { ...plan, staged: paths.filter((path) => !isPortraitEntry(path)).sort() };
}

/** Refuse rather than following an unexpected link or treating a directory as a portrait file. */
export async function assertPortraitPath(root: string, relative: string): Promise<void> {
	const parts = relative.split("/");
	for (let index = 0; index < parts.length; index += 1) {
		const absolute = join(root, ...parts.slice(0, index + 1));
		const info = await localEntry(absolute);
		if (info === null) return;
		if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) throw new Error(`Unsafe portrait path: ${relative}`);
	}
}
