import type { StoreContainer } from "@vibe-tavern/db";
import type { BackupCreateRequest, BackupRestoreRequest } from "@vibe-tavern/api-contracts";
import type {
  BackupArchiveNameRequest,
  BackupDownload,
  BackupRestoreInput,
  BackupRestoreAnswer,
  BackupRestoreStatus,
  BackupRuntimeApi,
  BackupUploadChunkInput,
  BackupUploadCompleteInput,
  BackupUploadCompleted,
  BackupUploadProgress,
  BackupUploadStarted,
  BackupValidated,
  BackupValidateInput,
  PriorInstallEntry,
  PriorInstallNameRequest,
} from "../contract/backup-api.js";
import type { RestorableArchive } from "../../domain/backup/restore-service.js";
import { deletePriorInstall, listPriorInstalls } from "../../domain/backup/prior-installs.js";
import type { RecoveryRestoreResponse } from "../contract/recovery-api.js";
import { createVtBackup } from "../../domain/backup/backup-service.js";
import {
  appendStagedUploadChunk,
  backupStagingRoot,
  completeStagedUpload,
  stagedUploadArchivePath,
  startStagedUpload,
} from "../../domain/backup/upload-staging.js";
import { validateStagedBackup, type RunningMigrationJournal } from "../../domain/backup/backup-validator.js";
import { beginRestoreProgress, endRestoreProgress, RESTORE_PROGRESS_STEPS } from "../../domain/backup/restore-progress.js";
import {
  deleteRestorableArchive,
  listRestorableArchives,
  stageHealthyArchiveRestore,
  stageReplaceRestore,
} from "../../domain/backup/restore-service.js";
import { applyLiveMergeRestore, MERGE_WHILE_BUSY_MESSAGE, MERGE_WHILE_BUSY_REASON } from "../../domain/backup/live-merge-restore.js";
import type { StatFreeBytes } from "../../domain/backup/storage-errors.js";
import { readApplicationMigrationJournal } from "../../server/migration-journal-file.js";
import { readPendingRestoreResult } from "../../server/pending-restore.js";
import { conflict, internal, validation } from "../../shared/errors.js";
import { resolveRuntimeStorePaths } from "../../runtime/session/session-runtime-store.js";
import { getCurrentVersion } from "../../server/updater.js";

/**
 * The backup slice (BR-3 create + BR-4 chunked upload staging + BR-5
 * validation + BR-6 replace-restore staging and its status read): hands the
 * domain modules their runtime inputs and returns what the routes stream or
 * store. Same delegation boundary as the diagnostics adapter — no business
 * logic here.
 *
 * The DB file path comes from `resolveRuntimeStorePaths` — the ONE seam the
 * runtime itself opened the store through (`createRuntimeStore` calls it with
 * the same data dir), honouring `VIBE_TAVERN_DB_PATH`. It is never recomputed
 * as `join(dataDir, "vibe-tavern.db")` here. The VT version comes from the
 * updater seam. The upload methods hand the staging module the data dir —
 * the only runtime input it takes; the upload id and the staged layout are
 * the module's own. Validation (BR-5) hands the validator the same staging
 * derivation plus the running journal, read through the store connection the
 * runtime opened (`readRunningMigrationJournal` below) — routes never run
 * SQL, and the validator never opens the live DB. The restore staging (BR-6)
 * hands the staging function the same seam-derived dbPath, the same journal
 * reader, and the updater-seam version, and its status read delegates to the
 * hook module's own result-file parse. Errors the adapter raises itself
 * stay the narrow exception: the staging and validator modules throw the
 * shared `DomainError`s with their stable reasons (`offset_mismatch`,
 * `checksum_mismatch`, `schema_newer`, `unsupported_restore_mode`,
 * `staging_in_progress`, …) and they propagate to the shared error mapping
 * unchanged; the journal read maps to `internal`, and BR-13b/13c add the
 * merge gate's named refusal (`refuseMergeWhileBusy` below): the merge
 * route reads it before the merge starts (the FIRST read), and the live
 * apply reads it again under `applying` — a generation or a run in flight
 * is refused with a word, never merged over. RV-5b: the
 * storage refusals ride the same propagation — the `Storage` kind (507) the
 * staging modules name volume failures with — and the free-space probe
 * behind them is this deps object's OPTIONAL `statFree` seam (defaults to
 * the ONE real probe; a test answers "not enough"; production wiring never
 * passes it).
 */
export class BackupAdapter implements BackupRuntimeApi {
    constructor(
        private readonly deps: {
            stores: StoreContainer;
            dataDir: string;
            statFree?: StatFreeBytes;
            /** BR-13b: the server's ONE busy answer (server-busy.ts, composed
             *  in runtime-api-adapter.ts) — true while any registry of
             *  in-flight writes has work. Optional so a test hands its own
             *  answer; production wiring always passes the real one. */
            isBusy?: () => boolean;
        },
    ) {}

    /** The stable Conflict reason of the merge gate's busy refusal (BR-13b):
     *  a merge must not start while a generation or a run is in flight.
     *  Aliased from the domain's ONE source (live-merge-restore.ts), which
     *  the SECOND read — inside the live apply, under `applying` — shares. */
    static readonly MERGE_WHILE_BUSY = MERGE_WHILE_BUSY_REASON;

    /** BR-13b: the named refusal a merge uses — a `Conflict` whose
     *  `details.reason` is `merge_while_busy`, thrown only while the busy
     *  answer says the server has in-flight write work. No-op otherwise:
     *  the refusal must never fire on a quiet server. BR-13c: the merge
     *  route's FIRST read of the gate — before any long work; the live
     *  apply reads it again under `applying`, right before the write. */
    refuseMergeWhileBusy(): void {
        if (this.deps.isBusy?.() !== true) return;
        throw conflict(MERGE_WHILE_BUSY_MESSAGE, {
            reason: BackupAdapter.MERGE_WHILE_BUSY,
        });
    }

    /** The injected-logger idiom of the callers' wiring — the console owned here. */
    private readonly log: (message: string, error?: unknown) => void = (message, error) => {
        if (error !== undefined) console.error(message, error);
        else console.log(message);
    };

    createBackup = async (input: BackupCreateRequest): Promise<BackupDownload> => {
        const { dbPath } = resolveRuntimeStorePaths(this.deps.dataDir);
        return await createVtBackup({
            dataDir: this.deps.dataDir,
            dbPath,
            vtVersion: getCurrentVersion(),
            secretsIncluded: input.secretsIncluded,
            tracesIncluded: input.tracesIncluded,
        });
    };

    listBackupArchives = async (): Promise<readonly RestorableArchive[]> => {
        return await listRestorableArchives(this.deps.dataDir, { log: this.log });
    };

    restoreBackupArchive = async (input: BackupArchiveNameRequest): Promise<RecoveryRestoreResponse> => {
        // RV-4 (plan item 4, the owner's decisions of 2026-12-12): a restore
        // from the archives list on the HEALTHY running server is staged the
        // way an uploaded replace is — validate in full, a fresh VERIFIED
        // restore point of the current state (the same runtime-seam dbPath
        // and updater-seam version `restoreBackup` hands its stager), its
        // retention, the marker LAST naming the restore point and the source
        // archive. The owner's rule bounds it: a restore point that cannot
        // be made never refuses the restore — the staging goes on without
        // one and the marker takes the recovery form, so the emergency
        // semantics live on exactly where the install cannot be archived.
        // The SU-11/A1 journal fallback (the owner's decision) rides along
        // as before: the live store's journal is the first reader, and a
        // live read that fails falls back to the application's own
        // migrations — the same two readers the recovery route wires. The
        // domain's staging result maps onto the ONE wire declaration (the
        // recovery contract's RecoveryRestoreResponse) here, so the route
        // answers exactly what the recovery route answers.
        const { dbPath } = resolveRuntimeStorePaths(this.deps.dataDir);
        const staged = await stageHealthyArchiveRestore({
            archiveName: input.name,
            dataDir: this.deps.dataDir,
            dbPath,
            vtVersion: getCurrentVersion(),
            readRunningMigrationJournal: () => Promise.resolve(this.readRunningMigrationJournal()),
            readApplicationMigrationJournal: readApplicationMigrationJournal(),
            statFree: this.deps.statFree,
            log: this.log,
        });
        return { restartRequired: true, name: staged.archiveName, kind: staged.kind, createdAt: staged.createdAt };
    };

    deleteBackupArchive = async (input: BackupArchiveNameRequest): Promise<void> => {
        return await deleteRestorableArchive({ archiveName: input.name, dataDir: this.deps.dataDir });
    };

    startBackupUpload = async (): Promise<BackupUploadStarted> => {
        return await startStagedUpload(this.deps.dataDir);
    };

    appendBackupUploadChunk = async (input: BackupUploadChunkInput): Promise<BackupUploadProgress> => {
        // The `index` is client progress metadata (BR-4 stage A's named
        // decision): the staged position is keyed on the declared offset
        // alone, which is what makes a stale index harmless and a stale
        // offset the client's resume point.
        return await appendStagedUploadChunk(this.deps.dataDir, input.uploadId, input.offset, input.data, { statFree: this.deps.statFree });
    };

    completeBackupUpload = async (input: BackupUploadCompleteInput): Promise<BackupUploadCompleted> => {
        return await completeStagedUpload(this.deps.dataDir, input.uploadId, input.size, input.sha256);
    };

    validateBackupUpload = async (input: BackupValidateInput): Promise<BackupValidated> => {
        const { dbPath } = resolveRuntimeStorePaths(this.deps.dataDir);
        // OF-13: the preview validation is a preparation like a staging — its
        // step facts (extract → checks → database → merge-analysis) are what
        // every waiting surface draws while it runs. The mode is null: the
        // user has not chosen yet. The declared list is what THIS call runs:
        // the validator's four checks (the merge analysis always runs — the
        // currentDbPath below is supplied). A begin refused (a staging is
        // running and already tracked) is left alone — this validation's end
        // clears nothing of it.
        const tracked = beginRestoreProgress({
            operation: "upload",
            mode: null,
            steps: [RESTORE_PROGRESS_STEPS.extract, RESTORE_PROGRESS_STEPS.checks, RESTORE_PROGRESS_STEPS.database, RESTORE_PROGRESS_STEPS.mergeAnalysis],
        });
        try {
            return await validateStagedBackup({
                archivePath: stagedUploadArchivePath(this.deps.dataDir, input.uploadId),
                stagingRoot: backupStagingRoot(this.deps.dataDir),
                dataDir: this.deps.dataDir,
                readRunningMigrationJournal: async () => this.readRunningMigrationJournal(),
                // BR-7: the merge analysis compares the staged snapshot against THIS
                // install — the same runtime-seam db path, never a recomputed
                // default (the validator itself still never opens the live DB; the
                // analysis module opens it read-only).
                currentDbPath: dbPath,
                // RV-5b: the room asks (extraction, inspection copy, analysis copy)
                // probe through the deps' optional seam.
                statFree: this.deps.statFree,
            });
        } finally {
            if (tracked) endRestoreProgress();
        }
    };

    restoreBackup = async (input: BackupRestoreInput): Promise<BackupRestoreAnswer> => {
        const { dbPath } = resolveRuntimeStorePaths(this.deps.dataDir);
        const log = this.log;
        if (input.mode === "merge") {
            // The domain re-gate behind the schema: a merge without its ONE
            // conflict choice is a named refusal (BR-10's i18n key), never a
            // silent default.
            if (input.conflictPolicy === undefined) {
                throw validation("The merge restore requires a conflict policy.", {
                    reason: "missing_conflict_policy",
                });
            }
            // BR-13c: the FIRST read of the busy gate, before any long work —
            // a busy server merges nothing. The live apply reads it AGAIN
            // under `applying`, right before anything is written (the two
            // reads share the ONE refusal above).
            this.refuseMergeWhileBusy();
            return await applyLiveMergeRestore({
                uploadId: input.uploadId,
                dataDir: this.deps.dataDir,
                dbPath,
                conflictPolicy: input.conflictPolicy,
                vtVersion: getCurrentVersion(),
                readRunningMigrationJournal: async () => this.readRunningMigrationJournal(),
                resolveCharacterDirectory: (characterId) => this.deps.stores.characterDirectory.resolve(characterId),
                listCharacterDirectories: async () => this.deps.stores.content.listSubdirs("characters"),
                isBusy: this.deps.isBusy,
                statFree: this.deps.statFree,
                log,
            });
        }
        // The domain re-gate behind the schema, the replace twin: the wire
        // field is optional for the merge mode's sake, so a replace body
        // carrying a choice is contradictory input — a named refusal (the
        // same two-layer precedent), never a silently dropped value.
        if (input.conflictPolicy !== undefined) {
            throw validation("The replace restore does not take a conflict policy.", {
                reason: "conflict_policy_on_replace",
            });
        }
        return await stageReplaceRestore({
            uploadId: input.uploadId,
            dataDir: this.deps.dataDir,
            dbPath,
            mode: input.mode,
            vtVersion: getCurrentVersion(),
            readRunningMigrationJournal: async () => this.readRunningMigrationJournal(),
            statFree: this.deps.statFree,
            log,
        });
    };

    readRestoreStatus = async (): Promise<BackupRestoreStatus> => {
        return await readPendingRestoreResult(this.deps.dataDir);
    };

    // RV-15: the prior-install surface — both operations delegate to the
    // domain module, whose name gate, shape rule and deletion-time
    // recovery-ownership recheck carry the whole safety; the adapter adds
    // the wiring's logger and nothing else.
    listPriorInstalls = async (): Promise<readonly PriorInstallEntry[]> => {
        return await listPriorInstalls(this.deps.dataDir, { log: this.log });
    };

    deletePriorInstall = async (input: PriorInstallNameRequest): Promise<void> => {
        return await deletePriorInstall({ name: input.name, dataDir: this.deps.dataDir, log: this.log });
    };

    /**
     * The running install's migration journal, read through the ONE store
     * connection the runtime opened (the stores seam — routes never run SQL,
     * and the validator never opens the live DB at all). The comparison fact
     * is the journal's highest `created_at`, read the same way the validator
     * reads the snapshot's side (and the migration repair reads it), plus the
     * applied count. A non-numeric value is reported as `null` — the validator
     * refuses restores when the running version is unknown, which is the safe
     * direction: a broken journal on THIS install means its own migrations
     * could not run either.
     */
    private readRunningMigrationJournal(): RunningMigrationJournal {
        try {
            const last = this.deps.stores.db.$client
                .query("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1")
                .get() as { created_at: unknown } | undefined;
            const count = this.deps.stores.db.$client
                .query("SELECT COUNT(*) AS count FROM __drizzle_migrations")
                .get() as { count: number };
            const value = last === undefined ? undefined : last.created_at;
            return {
                lastCreatedAt: typeof value === "number" && Number.isFinite(value) ? value : null,
                appliedMigrationCount: Number(count.count),
            };
        } catch (error) {
            // The journal table is guaranteed by createDb's migration run; a
            // failure here is an install-state anomaly, surfaced as a named
            // internal error instead of a raw SQLite error.
            throw internal("The running install's migration journal could not be read.", error);
        }
    }
}
