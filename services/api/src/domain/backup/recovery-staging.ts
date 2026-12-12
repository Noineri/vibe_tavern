/**
 * The RECOVERY staging and the recovery screen's list (SU-11/B) — moved
 * VERBATIM from restore-service.ts (SU-12/A1: the failed-marker-write
 * cleanup, the journal fallback and the list's vanished-file skip pushed that
 * file over its 800-line arch-gate cap; the recovery concern is one cohesive
 * part). The single-flight staging flag stays SHARED: both stagers run
 * through `runStagingExclusive`, imported from restore-service.ts where the
 * one module-level flag lives — one staging at a time, whichever stager runs.
 * The public names keep their path: restore-service.ts re-exports them, so
 * the recovery route and the tests are untouched.
 */

import { copyFile, link, mkdir, readdir, rm, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { join, resolve } from "node:path";

import {
	validateStagedBackup,
	type ReadRunningMigrationJournal,
	type RunningMigrationJournal,
	type ValidatedBackup,
} from "./backup-validator.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot } from "./upload-staging.js";
import { backupTimestamp, isAutoBackupName, parseAutoBackupTimestamp, type AutoBackupLog } from "./auto-backup-service.js";
import type { BackupManifestKind } from "./backup-manifest.js";
import { DomainError, unprocessable, validation } from "../../shared/errors.js";
import {
	dataDirRelativePath,
	removeFailedMarkerLeftovers,
	pendingRestoreMarkerPath,
	runStagingExclusive,
	writeMarker,
	type PendingRestoreMarker,
} from "./restore-service.js";
import { isRestorePointName, parseRestorePointTimestamp } from "./restore-point-retention.js";

// ─── The recovery staging (SU-11/B) ──────────────────────────────────────────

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
}

export interface StageRecoveryRestoreInput {
	/** The archive's file NAME, directly in `<dataDir>/backups/` — it comes
	 *  from the wire. */
	readonly archiveName: string;
	/** The install's data directory. */
	readonly dataDir: string;
	/** The running install's journal reader (the validator's seam, as in
	 *  BR-5) — before the store exists it reads the database FILE. */
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/** The application's OWN migration journal (SU-12/A1, the owner's
	 *  decision of 2026-12-08): when the current database cannot give its
	 *  journal — a damaged file is exactly what recovery mode is for — the
	 *  copy is compared with this instead of refusing. Supplied by the
	 *  recovery wiring beside `readRunningMigrationJournal`. */
	readonly readApplicationMigrationJournal: ReadRunningMigrationJournal;
	/** Clock, injectable for tests; defaults to the wall clock. */
	readonly now?: () => Date;
	/** Injected logger — the caller's wiring owns the console. */
	readonly log: AutoBackupLog;
	/** The hard-link seam — the staging puts the archive into the validator's
	 *  layout with a hard link (same volume: no time, no disk space) and
	 *  copies when that fails. Injectable for tests; defaults to node's
	 *  `link`. */
	readonly link?: (existingPath: string, newPath: string) => Promise<void>;
	/** The removal seam for the failed-marker-write cleanup — injectable so a
	 *  test can force a removal failure deterministically (no race, no real
	 *  holder); defaults to node's `rm`. */
	readonly rm?: typeof rm;
}

export interface StagedRecoveryRestore {
	readonly archiveName: string;
	/** `full` or `db-only` — the staged archive's kind; a legacy zip without
	 *  a manifest is `full`. */
	readonly kind: BackupManifestKind;
	/** The archive's own `createdAt` from its manifest; null for a legacy
	 *  zip. */
	readonly createdAt: string | null;
	/** The marker's nonce (ties the answer to one staging attempt). */
	readonly nonce: string;
}

/**
 * Stage ONE recovery restore from an archive already in `backups/` while the
 * app cannot start: no restore point is written (it cannot be — see the
 * module header), the archive is hard-linked into the validator's layout,
 * validated IN FULL, and the marker is written LAST. The swap itself happens
 * at the next start, out of this module. Each step refuses before the next
 * one writes; a refusal below removes the staging directory this call
 * created and leaves no marker.
 */
export async function stageRecoveryRestore(input: StageRecoveryRestoreInput): Promise<StagedRecoveryRestore> {
	// Step 1 refuses before step 2: a bad name never even looks at the
	// single-flight flag.
	assertRestorableArchiveName(input.archiveName);
	return runStagingExclusive(() => stageRecoveryChecked(input));
}

/**
 * The archive-name gate (step 1): a plain file name directly in
 * `<dataDir>/backups/` — non-empty, no separators, no NUL, never `.`/`..`,
 * never a `.tmp-` temp file (a temp file is never a restore source), always
 * ending in `.vtbackup`. Anything else is the named validation refusal.
 */
function assertRestorableArchiveName(archiveName: string): void {
	if (
		archiveName.length === 0 ||
		archiveName.includes("/") ||
		archiveName.includes("\\") ||
		archiveName.includes("\0") ||
		archiveName === "." ||
		archiveName === ".." ||
		archiveName.startsWith(".tmp-") ||
		!archiveName.endsWith(".vtbackup")
	) {
		throw validation("The archive must be a .vtbackup file directly in the backups folder.", {
			reason: "invalid_archive_name",
		});
	}
}

/**
 * The path of an archive named on the wire, directly in
 * `<dataDir>/backups/` — the ONE derivation both consumers of a wire archive
 * name share (the staging's step 3 and the delete).
 */
function restorableArchivePath(dataDir: string, archiveName: string): string {
	return join(resolve(dataDir), "backups", archiveName);
}

/** The named NotFound both wire-name consumers answer for a name that is not
 *  a regular archive file directly in `backups/` (an unknown name, or a
 *  directory named `x.vtbackup`). */
function restorableArchiveNotFound(): DomainError {
	return new DomainError({
		kind: "NotFound",
		resource: "Backup archive",
		message: "No archive with this name exists in the backups folder.",
		details: { reason: "archive_not_found" },
	});
}

async function stageRecoveryChecked(input: StageRecoveryRestoreInput): Promise<StagedRecoveryRestore> {
	const now = input.now ?? (() => new Date());
	const createdAt = now();
	const dataDir = resolve(input.dataDir);
	const backupsDir = join(dataDir, "backups");
	const stagingRoot = backupStagingRoot(dataDir);

	// 3. The file — must exist and be a regular file. This refusal happens
	// before the staging directory is created. ONE path derivation and ONE
	// existence gate, shared with the Data section's delete below.
	const sourcePath = restorableArchivePath(input.dataDir, input.archiveName);
	const sourceStat = await stat(sourcePath).catch(() => null);
	if (sourceStat === null || !sourceStat.isFile()) {
		throw restorableArchiveNotFound();
	}

	// 4. Reachable for the validator — the validator accepts an archive only
	// at `<stagingRoot>/<uploadId>/archive.vtbackup` (its layout guard), so
	// this call creates that directory (a fresh UUID upload id) and puts the
	// archive there as a HARD LINK to the original (same volume: no time, no
	// disk space — disk space is often the very reason the start was
	// refused). A filesystem without hard links gets a copy. The ORIGINAL
	// archive is never moved, renamed or written.
	const uploadId = crypto.randomUUID();
	const stagingDir = join(stagingRoot, uploadId);
	await mkdir(stagingDir, { recursive: true });
	let validated: ValidatedBackup;
	try {
		const stagedArchivePath = join(stagingDir, STAGED_ARCHIVE_NAME);
		try {
			await (input.link ?? link)(sourcePath, stagedArchivePath);
		} catch {
			// No hard links here: the copy costs the disk space the link would
			// have saved — the original is still never moved or written.
			await copyFile(sourcePath, stagedArchivePath);
		}

		// 5. Validated IN FULL, before anything is written: checksums,
		// integrity check, the schema comparison — the validator's refusals
		// propagate as their named DomainErrors. The CURRENT database is
		// exactly the thing that may be damaged in recovery mode, so its two
		// failure modes fall back to the application's own migrations (the
		// wrapper below, SU-12/A1); a copy newer than the application still
		// refuses with `schema_newer`.
		validated = await validateStagedBackup({
			archivePath: stagedArchivePath,
			stagingRoot,
			dataDir,
			readRunningMigrationJournal: recoveryJournalReader(
				input.readRunningMigrationJournal,
				input.readApplicationMigrationJournal,
				input.log,
			),
		});
	} catch (error) {
		// 6. Nothing lingers on a refusal: the staging directory this call
		// created (the link or copy, the extraction) is removed, and no
		// marker exists. Best-effort — BR-4's start-up sweep is the net.
		await rm(stagingDir, { recursive: true, force: true }).catch(() => {
			// The start-up sweep removes whatever survived.
		});
		throw error;
	}

	// 7. The marker, written LAST — the recovery variant: the manifest's
	// kind (`full` for a legacy zip), `origin: "recovery"`,
	// `restorePoint: null`. An existing marker is overwritten: the last
	// staging intent wins, exactly as on the route.
	const nonce = crypto.randomUUID();
	const kind = validated.manifest === null ? "full" : validated.manifest.kind;
	const marker: PendingRestoreMarker = {
		markerVersion: 1,
		mode: "replace",
		kind,
		origin: "recovery",
		uploadId,
		extractionDir: dataDirRelativePath(dataDir, validated.extractionDir),
		rootPrefix: validated.rootPrefix,
		restorePoint: null,
		nonce,
		stagedAt: createdAt.toISOString(),
	};
	try {
		await writeMarker(dataDir, backupsDir, marker);
	} catch (error) {
		// SU-12/A1: the marker write sits outside the link/validation cleanup
		// above, so its failure removes the staging directory THIS call
		// created (the link or the copy, the extraction) — nothing in
		// recovery mode ever sweeps it — and rethrows the ORIGINAL error.
		await removeFailedMarkerLeftovers(stagingDir, backupsDir, input.log, input.rm);
		throw error;
	}

	// 8. No retention runs here — no restore point was written, so there is
	// nothing to retain. One log line:
	input.log(
		`[backup] recovery restore staged: ${input.archiveName} (${kind}) — no restore-point archive: the current state could not be archived, the replaced folder will be its only copy`,
	);
	return {
		archiveName: input.archiveName,
		kind,
		createdAt: validated.manifest === null ? null : validated.manifest.createdAt,
		nonce,
	};
}

/**
 * The recovery staging's journal reader: the validator consults the running
 * journal only when the archive carries a schema version to compare, so
 * being called at all means the comparison is needed. The current database's
 * two failure modes — the read throws, or it answers `lastCreatedAt: null`
 * (no readable migration journal) — no longer refuse outright (SU-12/A1, the
 * owner's decision of 2026-12-08): the comparison falls back to the
 * APPLICATION's own migrations. Only a fallback that fails too keeps the
 * named `running_journal_unreadable` refusal, as it is today.
 */
function recoveryJournalReader(
	read: ReadRunningMigrationJournal,
	readApplicationMigrationJournal: ReadRunningMigrationJournal,
	log: AutoBackupLog,
): ReadRunningMigrationJournal {
	return async (): Promise<RunningMigrationJournal> => {
		let journal: RunningMigrationJournal;
		try {
			journal = await read();
		} catch (error) {
			return await readFallbackJournal(
				unprocessable("The current database's migration journal could not be read for the schema comparison.", {
					reason: "running_journal_unreadable",
					detail: error instanceof Error ? error.message : String(error),
				}),
				readApplicationMigrationJournal,
				log,
			);
		}
		if (journal.lastCreatedAt === null) {
			return await readFallbackJournal(
				unprocessable("The current database's migration journal could not be read for the schema comparison.", {
					reason: "running_journal_unreadable",
				}),
				readApplicationMigrationJournal,
				log,
			);
		}
		return journal;
	};
}

/**
 * The comparison's fallback (SU-12/A1): answer the application's own
 * migrations, or — when the fallback itself fails — rethrow the
 * current-database refusal exactly as it stood (the detail names the current
 * database's failure; the fallback's own error adds nothing the user could
 * act on). One log line names that the fallback was used.
 */
async function readFallbackJournal(
	currentDbRefusal: DomainError,
	readApplicationMigrationJournal: ReadRunningMigrationJournal,
	log: AutoBackupLog,
): Promise<RunningMigrationJournal> {
	try {
		const journal = await readApplicationMigrationJournal();
		log("[backup] the current database's migration journal was unreadable — the copy is compared with the application's own migrations");
		return journal;
	} catch (fallbackError) {
		// The fallback's own error is the developer's ONLY trace of why the
		// user was refused (the screen tells her to write to the developer) —
		// it is logged here before the refusal answers. The refusal itself
		// stays `running_journal_unreadable` with the CURRENT database's
		// failure as its detail, exactly as before.
		log(
			`[backup] the application's own migration journal could not be read either: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
			fallbackError,
		);
		throw currentDbRefusal;
	}
}

// ─── The recovery screen's list (SU-11/B) ────────────────────────────────────

/**
 * Every `.vtbackup` FILE directly in `<dataDir>/backups/`, newest TAKEN
 * first — the list sorts on `archivedAt`, the field the screens render
 * (FIX-V2), then by name — NOT validated here (that streams the whole
 * archive); the chosen one is validated in full when it is staged
 * ({@link stageRecoveryRestore}). An absent backups folder is an empty list.
 * A directory named `x.vtbackup` is not a backup, a `.tmp-` temp file is
 * never a restore source, and nothing but a `.vtbackup` name is listed.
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

// ─── The Data section's archive delete (BR-10) ─────────────────────────────

export interface DeleteRestorableArchiveInput {
	/** The archive's file NAME, directly in `<dataDir>/backups/` — it comes
	 *  from the wire. */
	readonly archiveName: string;
	/** The install's data directory. */
	readonly dataDir: string;
}

/**
 * Delete ONE archive already in `backups/` (the Data section's per-row
 * delete, BR-10): the same name gate as {@link stageRecoveryRestore} (the
 * gate refuses before any path is built), the file must EXIST and be a
 * regular file (a directory named `x.vtbackup` is not an archive), then the
 * ONE removal. Nothing else in `backups/` is ever touched: the caller's list
 * is `listRestorableArchives`, and a file that vanished between the list and
 * the delete is the named NotFound, never a silent no-op.
 */
export async function deleteRestorableArchive(input: DeleteRestorableArchiveInput): Promise<void> {
	assertRestorableArchiveName(input.archiveName);
	const archivePath = restorableArchivePath(input.dataDir, input.archiveName);
	const archiveStat = await stat(archivePath).catch(() => null);
	if (archiveStat === null || !archiveStat.isFile()) throw restorableArchiveNotFound();
	await rm(archivePath);
}
