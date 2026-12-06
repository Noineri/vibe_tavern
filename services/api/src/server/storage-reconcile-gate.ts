/**
 * The storage reconcile restore-point gate (STORAGE_UNIFICATION_PLAN Wave 2;
 * owner ruling 2026-12-04, approved — "before the reconcile pass writes its
 * first byte on an install, a complete restore point is written"; "no restore
 * point, no migration").
 *
 * Runs on EVERY start, AWAITED, between the pending-restore swap and the store
 * open — the BR-6 start-up pattern: before any database connection exists,
 * never throwing into boot (every outcome is a value the caller logs and acts
 * on). `packages/db` may not import `services/api`, so the decision rides into
 * `createDb` as plain data: approved → the caller opens the store with
 * `{ storageReconcile: { dataDir } }`. A denied gate refuses the start before
 * the store opens — no restore point, no start (owner decision 2026-12-07):
 * nothing is opened or changed, and the reason is on the boot log and in the
 * recovery state.
 *
 * The restore point is a COMPLETE BR-3 full archive — database, API keys and
 * traces included, every included data-dir file — made with the backup units'
 * own code and checked with their validator:
 *   `createVtBackup` (secrets+traces included) → staged via `startStagedUpload`
 *   (the BR-4 staging layout) → `validateStagedBackup` (BR-5) → renamed to the
 *   final name → the validation marker written LAST (atomic tmp+rename).
 *
 * «Does a complete restore point exist» is answered from the filesystem alone,
 * always readable before the database is opened: the pair
 * `backups/pre-unification-restore-point.vtbackup` +
 * `backups/pre-unification-restore-point.validated.json` counts only when the
 * marker exists, names the artifact, and its recorded size matches. The
 * marker-last discipline means a start that crashed mid-creation leaves a
 * `.partial`-free but markerless (or size-mismatched) state that never counts —
 * the next start simply writes a fresh restore point of the same (still
 * un-reconciled) state. Once per install: the artifact is a fixed name, and a
 * start whose pass is already complete (a readonly peek at the pass's own
 * `app_data_migrations` marker — never a createDb) touches nothing at all.
 *
 * A fresh install (no database file yet) has nothing to restore: the gate
 * approves without an archive and the pass runs as its own no-op on the empty
 * database. A denied start reports the reason through the same console channel
 * the backup units use, every start, until the install is fixed — and refuses
 * the start before the store opens: nothing is opened or changed, and the
 * reason is in the recovery state.
 */

import { rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import type {
  CreateBackupInput,
  CreatedVtBackup,
} from "../domain/backup/backup-service.js";
import { createVtBackup } from "../domain/backup/backup-service.js";
import type {
  ReadRunningMigrationJournal,
  RunningMigrationJournal,
  ValidateStagedBackupInput,
  ValidatedBackup,
} from "../domain/backup/backup-validator.js";
import { validateStagedBackup } from "../domain/backup/backup-validator.js";
import { backupStagingRoot, startStagedUpload } from "../domain/backup/upload-staging.js";
import { writeArchiveToFile } from "../domain/backup/auto-backup-service.js";

/** The restore-point artifact — a fixed name, so an install holds exactly one. */
const ARTIFACT_NAME = "pre-unification-restore-point.vtbackup";
/** The validation marker — the commit point, written only after a successful validation. */
const MARKER_NAME = "pre-unification-restore-point.validated.json";
/** The pass's own completion marker (storage-reconcile.ts) — a completed pass needs no restore point. */
const RECONCILE_COMPLETE_MARKER = "storage_reconcile_v1";

export type StorageReconcileGateOutcome =
  | {
      readonly status: "approved";
      /** `created` — written and validated this start; `reused` — a complete pair from an interrupted earlier start; `fresh-install` — no database yet, nothing to restore; `already-reconciled` — the pass completed on an earlier start. */
      readonly mode: "created" | "reused" | "fresh-install" | "already-reconciled";
      readonly restorePointPath: string | null;
    }
  | { readonly status: "denied"; readonly reason: string };

export interface StorageReconcileGateDeps {
  readonly dataDir: string;
  /** The live DB file path from resolveRuntimeStorePaths — never recomputed. */
  readonly dbPath: string;
  /** The running VT version for the archive's manifest (the updater seam). */
  readonly vtVersion: string;
  /** The start-up log channel (the backup units' console discipline). */
  readonly log: (message: string, error?: unknown) => void;
  /** Clock, injectable for tests; defaults to the wall clock. */
  readonly now?: () => Date;
  /** Injectable units so the wiring test drives failures (TokenCountBackfillDeps discipline). */
  readonly createBackup?: (input: CreateBackupInput) => Promise<CreatedVtBackup>;
  readonly validateBackup?: (input: ValidateStagedBackupInput) => Promise<ValidatedBackup>;
  readonly readRunningMigrationJournal?: ReadRunningMigrationJournal;
}

interface RestorePointMarker {
  readonly kind: "storage-reconcile-restore-point";
  readonly archive: string;
  readonly size: number;
  readonly createdAt: string | null;
  readonly validatedAt: string;
}

export async function ensureStorageReconcileRestorePoint(deps: StorageReconcileGateDeps): Promise<StorageReconcileGateOutcome> {
  try {
    return await runGate(deps);
  } catch (error) {
    // The belt under the never-throw contract (the BR-6 wrapper's discipline):
    // every expected outcome is already a value; this catches the unexpected.
    const reason = error instanceof Error ? error.message : String(error);
    deps.log(`[storage] reconcile restore-point gate: denied — unexpected gate failure; the start is refused before the store opens, nothing is opened or changed.`, error);
    return { status: "denied", reason };
  }
}

async function runGate(deps: StorageReconcileGateDeps): Promise<StorageReconcileGateOutcome> {
  const backupsDir = join(deps.dataDir, "backups");
  const artifactPath = join(backupsDir, ARTIFACT_NAME);
  const markerPath = join(backupsDir, MARKER_NAME);

  // 0. A completed pass needs no restore point, ever again — a readonly peek
  //    at the pass's own completion marker (no createDb, no migrations), so a
  //    second post-completion start touches nothing at all.
  if (await isReconcileComplete(deps.dbPath)) {
    deps.log(`[storage] reconcile restore-point gate: the storage reconcile pass is already complete — nothing to do.`);
    return { status: "approved", mode: "already-reconciled", restorePointPath: null };
  }

  // 1. Fresh install: no database file yet — nothing exists to restore, and
  //    the pass is a no-op on the empty database this start creates.
  if (!(await pathExists(deps.dbPath))) {
    deps.log(`[storage] reconcile restore-point gate: fresh install (no database yet) — nothing to restore; the reconcile pass may run.`);
    return { status: "approved", mode: "fresh-install", restorePointPath: null };
  }

  // 2. Reuse: a complete pair from an earlier (interrupted) start. The marker
  //    is the commit point — a crashed creation never left one that matches.
  const reuse = await reusableRestorePoint(artifactPath, markerPath);
  if (reuse !== null) {
    deps.log(`[storage] reconcile restore-point gate: reusing the restore point ${ARTIFACT_NAME} (created ${reuse.createdAt ?? "unknown"}).`);
    return { status: "approved", mode: "reused", restorePointPath: artifactPath };
  }

  // 3. Create — the backup units' own code end to end, then the marker.
  try {
    const now = deps.now ?? (() => new Date());
    const createdAt = now();
    const staged = await startStagedUpload(deps.dataDir);
    try {
      const created = await (deps.createBackup ?? createVtBackup)({
        dataDir: deps.dataDir,
        dbPath: deps.dbPath,
        // A COMPLETE restore point: keys and traces ride, exactly the
        // contents a BR-6 restore point carries.
        secretsIncluded: true,
        tracesIncluded: true,
        vtVersion: deps.vtVersion,
        now,
      });
      await writeArchiveToFile(created.archive, staged.archivePath);
      const validated = await (deps.validateBackup ?? validateStagedBackup)({
        archivePath: staged.archivePath,
        stagingRoot: backupStagingRoot(deps.dataDir),
        dataDir: deps.dataDir,
        readRunningMigrationJournal: deps.readRunningMigrationJournal ?? readJournalFromFile(deps.dbPath),
      });
      const size = (await stat(staged.archivePath)).size;
      // The archive's final name — its existence is the availability answer;
      // the marker (written after it, atomically) is the "complete" answer.
      await rename(staged.archivePath, artifactPath);
      const marker: RestorePointMarker = {
        kind: "storage-reconcile-restore-point",
        archive: ARTIFACT_NAME,
        size,
        createdAt: validated.preview.createdAt ?? createdAt.toISOString(),
        validatedAt: now().toISOString(),
      };
      await writeAtomic(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
      deps.log(`[storage] reconcile restore-point gate: restore point written and validated — ${ARTIFACT_NAME} (${size} bytes); the reconcile pass may run.`);
      return { status: "approved", mode: "created", restorePointPath: artifactPath };
    } finally {
      // The staging tree never keeps the gate's leftovers: on success the
      // archive was renamed out (the extraction and the validator's temp DB
      // copy go with the dir), on failure the partial archive goes too. A
      // crash before this line leaves the upload for BR-4's start-up sweep.
      await rm(staged.stagingDir, { recursive: true, force: true });
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    deps.log(`[storage] reconcile restore-point gate: denied — the restore point could not be written or validated; the start is refused before the store opens, nothing is opened or changed.`, error);
    deps.log(`[storage] reconcile restore-point gate: reason: ${reason}`);
    return { status: "denied", reason };
  }
}

/** True when the artifact + a matching validation marker exist (filesystem
 *  only — readable before the database is opened). */
async function reusableRestorePoint(artifactPath: string, markerPath: string): Promise<{ createdAt: string | null } | null> {
  try {
    const marker = JSON.parse(await Bun.file(markerPath).text()) as RestorePointMarker;
    if (marker.kind !== "storage-reconcile-restore-point" || marker.archive !== ARTIFACT_NAME) return null;
    const size = (await stat(artifactPath)).size;
    if (size !== marker.size) return null;
    return { createdAt: marker.createdAt ?? null };
  } catch {
    // The marker is absent, unreadable, or the artifact is gone — a crashed
    // creation never counts as a restore point; the caller writes a fresh one.
    return null;
  }
}

/** Readonly peek at the pass's completion marker — no createDb, no migrations.
 *  False for a fresh install (no file) or a pre-marker-table schema. */
async function isReconcileComplete(dbPath: string): Promise<boolean> {
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      const row = db.prepare("SELECT name FROM app_data_migrations WHERE name = ?").get(RECONCILE_COMPLETE_MARKER);
      return row !== undefined && row !== null;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/**
 * The validator's journal seam, pre-store: the running install's journal read
 * from the DB FILE readonly (no store connection exists yet).
 *
 * fork #1 of BackupAdapter.readRunningMigrationJournal (backup-adapter.ts) —
 * the same two facts (highest created_at + applied count) from the file the
 * store will open, because the gate runs before any connection exists.
 */
function readJournalFromFile(dbPath: string): ReadRunningMigrationJournal {
  return async (): Promise<RunningMigrationJournal> => {
    const db = new Database(dbPath, { readonly: true });
    try {
      const last = db.prepare("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1").get() as { created_at: unknown } | undefined;
      const count = db.prepare("SELECT COUNT(*) AS count FROM __drizzle_migrations").get() as { count: number };
      const value = last === undefined ? undefined : last.created_at;
      return {
        lastCreatedAt: typeof value === "number" && Number.isFinite(value) ? value : null,
        appliedMigrationCount: Number(count.count),
      };
    } finally {
      db.close();
    }
  };
}

async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** Marker write: tmp file + rename, so a crash mid-write leaves no readable
 *  marker and the pair stays incomplete (the next start recreates). */
async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await Bun.write(tmp, text);
  await rename(tmp, path);
}
