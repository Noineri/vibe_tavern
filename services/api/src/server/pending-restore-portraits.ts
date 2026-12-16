import { SNAPSHOT_ARCHIVE_NAME, isLiveDbDataDirPath, liveDbDataDirRelative } from "../domain/backup/backup-service.js";
import { join } from "node:path";
import { localEntry, readCharacterFolderId } from "../domain/backup/backup-portraits.js";
import { assertPortraitPath } from "../domain/backup/portrait-restore-plan.js";
import type { MarkerFacts } from "./pending-restore-marker-gate.js";

export async function assertPortraitSwapPaths(dataDir: string, dbPath: string, facts: MarkerFacts): Promise<void> {
	const liveDbRelative = liveDbDataDirRelative(dataDir, dbPath);
	const targets = [...facts.mediaOps.map((op) => `${op.folder}/${op.toName}`), ...(facts.marker.portraitExtras ?? [])];
	if ([...targets, ...facts.stagedItems.filter((path) => path !== SNAPSHOT_ARCHIVE_NAME)].some((path) => isLiveDbDataDirPath(path, liveDbRelative))) {
		throw new Error("An archive file would replace the live database or a sidecar");
	}
	for (const path of targets) await assertPortraitPath(dataDir, path);
	const checkedCharacterFolders = new Set<string>();
	for (const op of facts.mediaOps) {
		await assertPortraitPath(facts.scopeRoot, `${op.folder}/${op.fromName}`);
		if (op.kind !== "portrait-file" || op.folder !== "characters") continue;
		const [name] = op.toName.split("/");
		if (checkedCharacterFolders.has(name)) continue;
		checkedCharacterFolders.add(name);
		const folder = join(dataDir, "characters", name);
		if ((await localEntry(folder)) === null) continue;
		const actualId = await readCharacterFolderId(folder);
		if ((actualId ?? name) !== op.ownerId && !(facts.swapStarted && actualId === null)) {
			throw new Error(`Character folder identity changed before portrait restore: ${name}`);
		}
	}
}
