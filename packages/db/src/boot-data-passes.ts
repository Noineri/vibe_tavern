import type { Database } from 'bun:sqlite';
import { dedupePromptTracePayloads } from './trace-chunk-migration.js';
import { backfillTraceVariants } from './trace-variant-backfill.js';
import { reconcileStorageIntoDb } from './storage-reconcile.js';
import { moveRetiredStorageFiles } from './storage-file-move.js';

/**
 * Options the caller hands the boot data passes. The storage migration passes
 * (the reconcile and the retired-file move) are gated: they run ONLY when the
 * caller passes {@link BootDataPassesOptions.storageReconcile} — plain data
 * carrying the pre-store restore-point gate's approval (the gate lives in
 * `services/api`, which `packages/db` may not import). Every caller without
 * the option — every test and script store construction — skips both passes.
 */
export interface BootDataPassesOptions {
  /** The data dir the storage migration passes read their file copies from. */
  readonly storageReconcile?: { readonly dataDir: string };
}

/**
 * One-time JS data passes that run at the end of `createDb()`, after every
 * schema pass (migrate + repair + rebuild), so all tables/columns exist.
 * Each pass is idempotent and crash-resumable and carries its own
 * `app_data_migrations` marker, so a crash mid-pass just re-runs it on the
 * next boot — see the individual modules for their safety properties.
 *
 * The storage reconcile pass (STORAGE_UNIFICATION_PLAN Wave 2) is registered
 * here but GATED: no {@link BootDataPassesOptions.storageReconcile} option, no
 * pass — the restore-point decision is made before the database is opened and
 * carried in as plain data.
 */
export async function runBootDataPasses(sqlite: Database, options?: BootDataPassesOptions): Promise<void> {
  // Trace payload dedup (see trace-chunk-migration.ts). On large legacy DBs
  // this rewrites every prompt_traces row once and then VACUUMs — expect a
  // one-time slower boot with a smaller DB file afterwards.
  const dedupeStats = dedupePromptTracePayloads(sqlite);
  if (dedupeStats && dedupeStats.rewritten > 0) {
    console.log(`[db] Trace chunk dedup: ${dedupeStats.rewritten}/${dedupeStats.traces} traces rewritten, ${dedupeStats.chunksStored} unique chunks stored (~${(dedupeStats.freedBytesEstimate / 1048576).toFixed(0)} MB of payload moved off rows)${dedupeStats.vacuumed ? ', VACUUM complete' : ''}.`);
  }

  // SC-23b pass: link legacy prompt traces to the swipe that produced them
  // (see trace-variant-backfill.ts). Structural + idempotent; anything the
  // structural rules cannot resolve stays NULL (unknown producer).
  const backfillStats = backfillTraceVariants(sqlite);
  if (backfillStats && backfillStats.linked > 0) {
    console.log(`[db] Trace variant backfill: ${backfillStats.linked}/${backfillStats.traces} legacy traces linked, ${backfillStats.leftNull} left null (unknown producer).`);
  }

  // STORAGE_UNIFICATION_PLAN Wave 2: reconcile the file copies of character /
  // named-version / summary text into the database — only when the pre-store
  // restore-point gate approved the run. Counts and (bounded) relative paths
  // only in the log — never a file's text or a column's value.
  const reconcile = options?.storageReconcile;
  if (reconcile === undefined) return;
  const reconcileStats = await reconcileStorageIntoDb({ sqlite, dataDir: reconcile.dataDir });
  if (reconcileStats !== null) {
    console.log(
      `[db] Storage reconcile: characters ${reconcileStats.characters.written} written, ${reconcileStats.characters.unchanged} unchanged, ${reconcileStats.characters.noFolder} row-only of ${reconcileStats.characters.total}; ST originals ${reconcileStats.stOriginals.written} written, ${reconcileStats.stOriginals.absent} absent; versions ${reconcileStats.versions.activeWritten} active + ${reconcileStats.versions.inactiveWritten} inactive written, ${reconcileStats.versions.skipped} settled of ${reconcileStats.versions.total}; summaries ${reconcileStats.summaries.written} written, ${reconcileStats.summaries.missing} missing, ${reconcileStats.summaries.skipped} settled of ${reconcileStats.summaries.total}; unresolved ${reconcileStats.unresolved.length}.`,
    );
    for (const item of reconcileStats.unresolved.slice(0, 20)) {
      console.log(`[db] Storage reconcile: not reconciled — ${item.path} (${item.reason})`);
    }
    if (reconcileStats.unresolved.length > 20) {
      console.log(`[db] Storage reconcile: … ${reconcileStats.unresolved.length - 20} more unresolved paths omitted.`);
    }
  }

  // STORAGE_UNIFICATION_PLAN Wave 4: move the retired text files into
  // backups/pre-unification-<date>/ — rename only, media untouched, nothing
  // deleted; the one owner-approved exception (2026-12-07) is that a
  // versions/ directory the pass EMPTIED is removed after its contents moved.
  // The pass itself refuses to run before the reconcile pass's
  // completion marker exists, so a boot whose reconcile did not finish (or
  // was denied) never moves a file; a boot whose reconcile already completed
  // (the gate's already-reconciled approval) resumes or completes the move.
  const fileMove = await moveRetiredStorageFiles({ sqlite, dataDir: reconcile.dataDir });
  if (fileMove !== null) {
    console.log(`[db] Storage file move: ${fileMove.moved.length} retired text file(s) moved to backups/${fileMove.destination}/, ${fileMove.heldBack.length} held back, ${fileMove.emptyVersionDirsRemoved} empty versions/ folder(s) removed.`);
    for (const item of fileMove.heldBack.slice(0, 20)) {
      console.log(`[db] Storage file move: held back — ${item.path} (${item.reason})`);
    }
    if (fileMove.heldBack.length > 20) {
      console.log(`[db] Storage file move: … ${fileMove.heldBack.length - 20} more held-back paths omitted.`);
    }
  }
}
