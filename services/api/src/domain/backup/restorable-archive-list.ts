/**
 * The recovery screen's archive list (SU-11/B) — moved VERBATIM from
 * recovery-staging.ts (RV-6: the freshness pass on the healthy staging
 * pushed that file over its 800-line arch-gate cap; the read-only list of
 * what lies in `backups/` is one cohesive part with no shared private
 * helpers). The public names keep their path: recovery-staging.ts
 * re-exports them, so the Data section's routes, the adapters and the tests
 * keep their import path.
 */

import { readdir, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { join, resolve } from "node:path";
import { isAutoBackupName, parseAutoBackupTimestamp, type AutoBackupLog } from "./auto-backup-service.js";
import { isRestorePointName, parseRestorePointTimestamp } from "./restore-point-retention.js";
import { parseManifest } from "./backup-manifest-parse.js";
import type { BackupManifestKind } from "./backup-manifest.js";
import { readArchiveManifestJson } from "../../server/archive-extract.js";

/** One restorable archive's kind on the recovery screen's list. */
export type RestorableArchiveKind = "auto-backup" | "pre-restore" | "other";

export interface RestorableArchive {
	readonly name: string;
	readonly size: number;
	/** The file's modification time, ISO UTC. */
	readonly modifiedAt: string;
	/** When the archive was TAKEN, ISO UTC (FIX-V1): the stamp encoded in the
	 *  archive name when the name carries one (`auto-<stamp>` / `pre-restore-
	 *  <stamp>`), else the file's modification time. The screens render THIS
	 *  field — a copied install's mtime is the copy time and used to show the
	 *  copy's hour instead of the archive's. Derived HERE, once, on the
	 *  server; the components never re-derive it. */
	readonly archivedAt: string;
	readonly kind: RestorableArchiveKind;
	/** What THIS archive's own manifest says it carries (OF-7) — the manifest
	 *  kind (`full` / `db-only` / `db-and-files`), read from the archive's
	 *  central directory WITHOUT extracting it and put through the ONE
	 *  manifest parse. null when the manifest cannot be read or cannot be
	 *  trusted (an absent one — a legacy or foreign archive —, a malformed
	 *  archive, a manifest the parse refuses): the row KEEPS its place, and
	 *  the screens fall back to the sentence that says the content is checked
	 *  when the copy is chosen. */
	readonly manifestKind: BackupManifestKind | null;
}

/**
 * Every `.vtbackup` FILE directly in `<dataDir>/backups/`, newest TAKEN
 * first — the list sorts on `archivedAt`, the field the screens render
 * (FIX-V2), then by name — NOT validated here (that streams the whole
 * archive); the chosen one is validated in full when it is staged
 * (`stageRecoveryRestore` in recovery-staging.ts). An absent backups folder
 * is an empty list. A directory named `x.vtbackup` is not a backup, a
 * `.tmp-` temp file is never a restore source, and nothing but a
 * `.vtbackup` name is listed.
 *
 * A file that vanishes between the `readdir` and its `stat` (a concurrent
 * sweep, a delete behind the list) is SKIPPED with one log line — the rest
 * of the list is answered (SU-12/A1); it never rejects the whole list. The
 * log tells the truth about WHY: `ENOENT` is a vanish; any other error (a
 * refused permission, a held file) is skipped and named with its code and
 * message, never called vanished. The `statEntry` seam exists so a test can
 * deterministic-force each window — its type is what the loop actually
 * calls (a string path), not node's whole `stat` overload set; the injected
 * `log` is the caller's wiring idiom.
 */
export async function listRestorableArchives(
	dataDir: string,
	options: { readonly log?: AutoBackupLog; readonly statEntry?: (path: string) => Promise<Stats> } = {},
): Promise<RestorableArchive[]> {
	const backupsDir = join(resolve(dataDir), "backups");
	const rootStat = await stat(backupsDir).catch(() => null);
	if (rootStat === null || !rootStat.isDirectory()) return [];
	const dirents = await readdir(backupsDir, { withFileTypes: true });
	const archives: RestorableArchive[] = [];
	for (const dirent of dirents) {
		if (!dirent.isFile()) continue;
		if (!dirent.name.endsWith(".vtbackup")) continue;
		if (dirent.name.startsWith(".tmp-")) continue;
		let entryStat: Stats | null = null;
		let statErrorCode: string | null = null;
		let statErrorMessage = "";
		try {
			entryStat = await (options.statEntry ?? stat)(join(backupsDir, dirent.name));
		} catch (error) {
			statErrorCode = (error as NodeJS.ErrnoException)?.code ?? null;
			statErrorMessage = error instanceof Error ? error.message : String(error);
		}
		if (entryStat === null) {
			if (statErrorCode === "ENOENT") {
				(options.log ?? (() => {}))(`[backup] the archive ${dirent.name} vanished while the list was being read — skipped`);
			} else {
				(options.log ?? (() => {}))(
					`[backup] the archive ${dirent.name} could not be read while the list was being read — skipped (${statErrorCode ?? "unknown error"}: ${statErrorMessage})`,
				);
			}
			continue;
		}
		archives.push({
			name: dirent.name,
			size: entryStat.size,
			modifiedAt: entryStat.mtime.toISOString(),
			// FIX-V1: the row's date is the moment the archive was TAKEN — the
			// stamp encoded in its name when the name carries one, else the
			// modification time. The stamp comes from the ONE parser of each
			// owning module's pattern (never a restated regex here); the
			// consumers render this field and never re-derive it.
			archivedAt: new Date(
				(parseAutoBackupTimestamp(dirent.name) ?? parseRestorePointTimestamp(dirent.name)) ?? entryStat.mtime.getTime(),
			).toISOString(),
			// The kind is read from the name — through the ONE pattern in each
			// owning module, never a restated regex. Anything else (the storage
			// update's own restore point included) is `other`: which archive is
			// THE restore point of this failure is the recovery status's
			// knowledge (an earlier unit carries the path), not a name rule.
			kind: isAutoBackupName(dirent.name) ? "auto-backup" : isRestorePointName(dirent.name) ? "pre-restore" : "other",
			// OF-7: the row's content fact is what THIS archive's own manifest
			// says it carries — read from the central directory without
			// extracting, never inferred from the name (an `auto-` name with a
			// `db-only` manifest IS a pre-OF-4 copy; a full backup under any
			// name still says what it carries).
			manifestKind: await rowManifestKind(join(backupsDir, dirent.name)),
		});
	}
	// Newest first BY THE TAKEN MOMENT (FIX-V2): the list orders on
	// `archivedAt` — the field the screens render — then by name. The old
	// mtime order and the rendered dates disagreed after a copy of the data
	// folder (the copy's mtime is the copy time): one list, two dates. The
	// order stays total and filesystem-independent.
	archives.sort((a, b) => {
		if (a.archivedAt !== b.archivedAt) return a.archivedAt < b.archivedAt ? 1 : -1;
		return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
	});
	return archives;
}

/**
 * The content fact OF-7 adds to every row: what THIS archive's own manifest
 * says it carries. The untrusted JSON goes through the ONE manifest parse
 * (`parseManifest` — the validator's own gate, so a manifest that lies about
 * its kind or carries entries outside its kind cannot dress the row in a
 * sentence it does not earn, and a manifest from a newer Vibe Tavern falls
 * back like any unreadable one). Any failure — a non-zip, a malformed
 * archive, an absent manifest (a legacy or foreign archive), a manifest the
 * parse refuses — is `null`, and the row KEEPS its place: the screens fall
 * back to the sentence that says the content is checked when the copy is
 * chosen. Silent by design: an absent manifest is a legitimate archive shape
 * (the validator's legacy zip), not an abnormality the list would log.
 */
async function rowManifestKind(archivePath: string): Promise<BackupManifestKind | null> {
	const json = await readArchiveManifestJson(archivePath);
	if (json === null) return null;
	try {
		return parseManifest(json).kind;
	} catch {
		// The manifest exists but is not one this build can trust — the
		// checked-when-chosen fallback is the row's answer.
		return null;
	}
}
