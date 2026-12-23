import { Hono } from "hono";
import type { Context } from "hono";
import {
  backupCreateRequestSchema,
  backupRestoreRequestSchema,
  backupUploadChunkRequestSchema,
  backupUploadCompleteRequestSchema,
  backupUploadStartRequestSchema,
  backupValidateRequestSchema,
  recoveryRestoreRequestSchema,
} from "@vibe-tavern/api-contracts";
import type { BackupCreateRequest } from "@vibe-tavern/api-contracts";
import type { BackupRuntimeApi, BackupValidateWireResponse } from "../contract/backup-api.js";
import type { RecoveryRestoreResponse } from "../contract/recovery-api.js";
import { isDirectLocalRequest } from "../../domain/mobile-access/direct-local.js";
import { shutdownAfterUpdate } from "../../domain/update/update-orchestrator.js";
import { readRestoreProgressSnapshot } from "../../domain/backup/restore-progress.js";
import { stopRuntimeServer } from "../../server/runtime-shutdown.js";
import { validation } from "../../shared/errors.js";

/**
 * The injected ending of a completed replace-restore staging: stop serving,
 * then exit for good — the updater's path (`shutdownAfterUpdate`), which does
 * NOT relaunch the process (that lesson is the updater's own). Injected into
 * {@link createBackupRoutes} so no test ever exits the test process; the
 * production pair is the default.
 */
export interface RestoreExitDeps {
  readonly stopServer: () => boolean | Promise<boolean>;
  readonly exit: (code: number) => void;
}

const PRODUCTION_EXIT: RestoreExitDeps = {
  stopServer: stopRuntimeServer,
  exit: (code) => process.exit(code),
};

/**
 * How long the process stays alive after a completed staging so the route's
 * `{ restartRequired: true }` answer flushes to the client before the port
 * closes — the updater's `finishAndExit` grace, applied to the restore
 * route's single response (the updater's SPA treats a dropped connection
 * after "swapping" as completed; BR-10's UI gets the same courtesy).
 * Exported: the route tests observe exactly this window when pinning that a
 * REFUSED staging never exits (one derivation of the window).
 *
 * RV-6 moved the constant's HOME to the domain's hold module
 * (domain/backup/restore-hold.ts — the staged hold's lift window is derived
 * from it, and the domain cannot import from the api layer); it is
 * re-exported here so every importer keeps its path.
 */
export { RESTORE_EXIT_GRACE_MS } from "../../domain/backup/restore-hold.js";
import { RESTORE_EXIT_GRACE_MS } from "../../domain/backup/restore-hold.js";

/**
 * The ONE direct-local derivation, ANSWERED per request — never a gate
 * (RV-0, the owner's remote-boundary decision of 2026-12-12: Vibe Tavern is
 * a single-user product, so every backup operation is available from any
 * device the owner authorized). The wire fact rides the responses the
 * section already reads (the archive list, the restore preview) so its
 * confirms can warn, in the owner's wording, that a restore confirmed from
 * ANOTHER device closes Vibe Tavern and it must be started again on the
 * device it runs on.
 */
function requestIsDirectLocal(c: Context): boolean {
  return isDirectLocalRequest({
    remoteIp: c.get("remoteIp"),
    url: new URL(c.req.url),
    headers: c.req.raw.headers,
  });
}

/**
 * The backup routes (DATA_BACKUP_RESTORE_PLAN).
 *
 * POST /api/backup (BR-3): the whole-install `.vtbackup` download, streamed.
 *
 * Options live in the JSON body; the SAME idiom as the diagnostics zip route
 * applies: an absent or empty body means both checkboxes off, but a body
 * that IS present must parse and validate — malformed input is a named
 * rejection, never silently treated as both-off.
 *
 * Headers on every response: `Cache-Control: no-store` (the archive can hold
 * API keys — a browser cache is no place for it), `Content-Disposition:
 * attachment` with a `.vtbackup` filename, and the zip content type. The
 * archive is streamed (`c.body(<stream>)`), never buffered into a
 * `Uint8Array` of the whole file. The production compression middleware
 * leaves this response alone: `application/zip` is not a compressible
 * content type, so the already-deflated entries are never re-deflated.
 *
 * POST /api/backup/upload, …/:uploadId/chunk, …/:uploadId/complete (BR-4):
 * the chunked restore upload. A restore archive is bigger than one request
 * may carry — Bun's `maxRequestBodySize` (default 128 MB, server-wide) also
 * caps streamed bodies and VT deliberately sets no override — so the client
 * slices the file; the server appends into
 * `<dataDir>/backups/staging/<uploadId>/` and completes with a size +
 * SHA-256 verification. The wire contract:
 *   - start returns ONLY the server-issued upload id — staging paths stay
 *     server-side, and the id is generated here, so a request never supplies
 *     a path fragment (the route hands whatever id arrived straight to the
 *     adapter; the staging module is the ONE gate that validates the id
 *     shape before any path is built);
 *   - a chunk's metadata (index + offset) is parsed from the query string
 *     and validated BEFORE the body is read, then the body is read ONCE as
 *     raw bytes — one copy at chunk size, never the whole upload (a body
 *     larger than one chunk is refused by our ceiling; larger than the
 *     runtime's 128 MB cap never reaches the route at all — the limit is
 *     NOT raised, which is why the upload is chunked);
 *   - complete's declared size and SHA-256 are verified by the staging
 *     module; any mismatch removes the staged upload and surfaces as a named
 *     422, a stale offset as a named 409 carrying the current size (the
 *     client's resume point);
 *   - every response carries `Cache-Control: no-store` — staged archives can
 *     hold API keys, exactly like the download above.
 *
 * POST /api/backup/upload/validate (BR-5, wave 3.2): validate one completed
 * staged upload and return the restore preview. The upload id travels in the
 * JSON body (`uploadId`); a body that does not parse or carry exactly that is
 * a named 400. Validation runs the wave's checks IN FULL before anything
 * else happens to the archive and answers 200 with the preview as JSON —
 * VT version and date (null for a legacy data-dir zip), counts per entity,
 * the merge analysis's per-root new/identical/conflict counts (BR-7: how
 * many backup entities are new, identical and in conflict against THIS
 * install), `secretsIncluded`, `tracesIncluded`, the dropped-entries
 * list the exclusion rule reports, and — RV-0 — the per-request
 * `directLocal` fact (the ONE `isDirectLocalRequest` derivation) the
 * section's confirm warns from. The server-side staging facts (the
 * extraction directory, the DB file, the legacy root, the parsed manifest)
 * stay OFF the wire — they are BR-6's to read from the staged tree, not the
 * client's. Every refusal — a hostile body id (the validator's
 * staging-layout guard), an unknown upload, a traversal or duplicate entry,
 * a corrupt, newer or unupgradable database — surfaces as its named
 * `DomainError` through the shared error mapping, with the stable reason
 * codes documented on the contract slice's validate operation (BR-10's i18n
 * keys). No-store here too: a preview of an archive that may hold API keys
 * is no cache content.
 *
 * POST /api/backup/restore (BR-6 wave 4 + BR-8 + BR-13c): apply one
 * VALIDATED upload — the body is `{ uploadId, mode, conflictPolicy? }`.
 * `mode: "replace"` stages the replace swap: nothing live is written — the
 * complete restore point, the marker and the staged set land under the
 * excluded backups/ tree — and ONLY when the staging completed does the
 * route end the process through the updater's path: `shutdownAfterUpdate`
 * stops the runtime server and exits; it does NOT relaunch — after the
 * updater's grace so the `{ restartRequired: true }` answer reaches the
 * client first (the non-dismissable restart notice is BR-10's). A staging
 * refusal never exits: the server keeps serving so the user can pick another
 * archive. RV-6: the completed staging holds the process for the grace —
 * the app's restore-hold middleware refuses data-changing requests with the
 * named 503 `restore_staged_awaiting_restart` while it lasts, a further
 * staging is the named Conflict `restore_already_staged`, and a write that
 * overtook the staging's snapshot is answered by taking the copy again —
 * never by refusing the restore.
 *
 * `mode: "merge"` (BR-8; BR-13c, "Merge without a restart" — the owner's
 * decision) applies the merge to the WORKING INSTALLATION while the server
 * runs: the rows in the engine's one transaction, the media and file
 * operations right after, the outcome recorded before the answer. No marker,
 * no exit — the route answers `{ restartRequired: false }` and keeps
 * serving. While the merge writes, the hold's `applying` state refuses every
 * data-changing request with the named 503 `restore_merge_in_progress`, and
 * a busy server (a generation or a run in flight) is refused with the named
 * Conflict `merge_while_busy` — before any long work and again right before
 * the write.
 *
 * GET /api/backup/restore/status: the last swap's recorded outcome — the JSON
 * body is the result the start-up hook or the live merge wrote (applied, or
 * failed with its stable reason code), or literal `null` when no outcome is
 * recorded. The client reads it after a restart to report how the swap went;
 * a live merge's outcome rides the same route without one (BR-13e's page
 * builds on it). BR-10 owns the copy.
 *
 * GET /api/backup/restore/progress (OF-13): the running restore preparation's
 * step facts — the ONE record the domain keeps of what the validation, the
 * staging or the live merge is doing right now (the wire shape is the
 * contract's `RestoreProgressWireResponse`, aliased from the progress
 * module). A read like the status route, so it passes the restore-hold
 * middleware's grace window too: while the hold is `staged` it answers the
 * staged snapshot (the preparation is complete, the process is about to exit
 * for the swap) — that is how a page that did not confirm the restore learns
 * it is complete; while the hold is `applying` (a live merge writing) it
 * keeps answering the running record. The confirming page, a page opened
 * meanwhile, and the recovery dialog all poll it at the loading
 * placeholder's one-second interval; the route adds nothing: the snapshot is
 * the domain module's own read.
 *
 * GET /api/backup/archives + POST /api/backup/archives/restore + DELETE
 * /api/backup/archives/:name (BR-10): the Data section's archive surface —
 * the archives-list machinery reused, not rebuilt (`listRestorableArchives`,
 * and since RV-4 `stageHealthyArchiveRestore` — validate in full, a fresh
 * VERIFIED restore point of the current state, retention, the marker last;
 * the emergency recovery screen keeps `stageRecoveryRestore`). Since RV-0
 * (the owner's remote-boundary decision of 2026-12-12) EVERY one of the
 * three answers every device the owner authorized — the single-user product
 * has no local-only backup action, and the BR-10 direct-local gate is gone;
 * the list carries the ONE `isDirectLocalRequest` derivation as `directLocal`
 * (see `requestIsDirectLocal` above) so a restore confirmed from another
 * device can warn, in its confirm, that Vibe Tavern will close and must be
 * started again on the device it runs on. The staging reuses the recovery
 * request schema (`{ name }`), validates the archive IN FULL, and exits
 * through the updater's path exactly as the upload flow's restore route
 * does, after the same grace — whoever's device confirmed it.
 *
 * GET /api/backup/prior-installs + DELETE /api/backup/prior-installs/:name
 * (RV-15, plan item 15 — the owner's decision on the review's choice 5):
 * the Data section's surface of the folders completed restores moved aside —
 * the inventory of the kept `backups/replaced-<timestamp>/` and
 * `backups/replaced-by-merge-<timestamp>/` folders with their recursive
 * size, identity, `kind` and per-entry `removable`, and the BY-HAND removal
 * of ONE completed copy. The routes add nothing: both delegate to the domain
 * module (`domain/backup/prior-installs.ts`), whose name-pattern gate,
 * shape rule and DELETION-TIME recovery-ownership recheck are the safety
 * (a wrong removal there deletes the user's whole prior install). There is
 * NO automatic deletion on this surface. The delete is a data-changing
 * request like any other: while a completed staging holds the exit grace,
 * the restore-hold middleware refuses it with the named 503 — and the
 * marker the staging wrote refuses it again at the domain, whichever wins
 * the race. `Cache-Control: no-store` on both (a prior install can hold
 * API keys, exactly like the archive list).
 */
export function createBackupRoutes(runtime: BackupRuntimeApi, exitDeps: RestoreExitDeps = PRODUCTION_EXIT) {
  return new Hono()
    .post("/api/backup", async (c) => {
      let input: BackupCreateRequest = { secretsIncluded: false, tracesIncluded: false };
      const raw = await c.req.text().catch(() => "");
      if (raw.trim() !== "") {
        let json: unknown;
        try {
          json = JSON.parse(raw);
        } catch {
          throw validation("Backup request body must be JSON.");
        }
        const parsed = backupCreateRequestSchema.safeParse(json);
        if (!parsed.success) throw validation("Invalid backup request.", { issues: parsed.error.issues });
        input = parsed.data;
      }
      const created = await runtime.createBackup(input);
      return c.body(created.archive, 200, {
        "Cache-Control": "no-store",
        "Content-Type": created.contentType,
        "Content-Disposition": `attachment; filename="${created.suggestedFilename}"`,
      });
    })
    .post("/api/backup/upload", async (c) => {
      const raw = await c.req.text().catch(() => "");
      if (raw.trim() !== "") {
        let json: unknown;
        try {
          json = JSON.parse(raw);
        } catch {
          throw validation("Backup upload start body must be JSON.");
        }
        const parsed = backupUploadStartRequestSchema.safeParse(json);
        if (!parsed.success) throw validation("Invalid backup upload start.", { issues: parsed.error.issues });
      }
      const started = await runtime.startBackupUpload();
      return c.json({ uploadId: started.uploadId }, 200, { "Cache-Control": "no-store" });
    })
    .post("/api/backup/upload/:uploadId/chunk", async (c) => {
      const uploadId = c.req.param("uploadId");
      const rawIndex = c.req.query("index");
      const rawOffset = c.req.query("offset");
      // Metadata first — a malformed request is refused before a byte of body
      // is read. Missing, empty, or non-numeric query values fail the schema.
      const parsed = backupUploadChunkRequestSchema.safeParse({
        index: rawIndex !== undefined && rawIndex.trim() !== "" ? Number(rawIndex) : Number.NaN,
        offset: rawOffset !== undefined && rawOffset.trim() !== "" ? Number(rawOffset) : Number.NaN,
      });
      if (!parsed.success) throw validation("Invalid backup upload chunk metadata.", { issues: parsed.error.issues });
      // Raw bytes, read once — one copy of ONE chunk, never the whole upload.
      // The read itself can reject: a body beyond the runtime's 128 MB cap is
      // refused by Bun (the client gets the transport's empty 413 whatever we
      // answer here — probed on the installed Bun 1.4.4), and a client can
      // disconnect mid-body. Observing the rejection keeps it out of the
      // unhandled-rejection log; the named ceiling rejection below is the one
      // our API clients can ever see.
      let body: ArrayBuffer;
      try {
        body = await c.req.arrayBuffer();
      } catch {
        // The runtime or the client already killed the body — answer the
        // named rejection for whatever connection is still listening.
        throw validation("Upload chunk body could not be read.");
      }
      const data = new Uint8Array(body);
      const progress = await runtime.appendBackupUploadChunk({
        uploadId,
        index: parsed.data.index,
        offset: parsed.data.offset,
        data,
      });
      return c.json({ stagedBytes: progress.stagedBytes }, 200, { "Cache-Control": "no-store" });
    })
    .post("/api/backup/upload/:uploadId/complete", async (c) => {
      const uploadId = c.req.param("uploadId");
      const raw = await c.req.text().catch(() => "");
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        throw validation("Backup upload completion body must be JSON.");
      }
      const parsed = backupUploadCompleteRequestSchema.safeParse(json);
      if (!parsed.success) throw validation("Invalid backup upload completion.", { issues: parsed.error.issues });
      const completed = await runtime.completeBackupUpload({
        uploadId,
        size: parsed.data.size,
        sha256: parsed.data.sha256,
      });
      return c.json(
        { uploadId: completed.uploadId, size: completed.size, sha256: completed.sha256 },
        200,
        { "Cache-Control": "no-store" },
      );
    })
    .post("/api/backup/upload/validate", async (c) => {
      const raw = await c.req.text().catch(() => "");
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        throw validation("Backup validation body must be JSON.");
      }
      const parsed = backupValidateRequestSchema.safeParse(json);
      if (!parsed.success) throw validation("Invalid backup validation request.", { issues: parsed.error.issues });
      const validated = await runtime.validateBackupUpload({ uploadId: parsed.data.uploadId });
      // The wire shape is the ONE declared response (`BackupValidateWireResponse`):
      // BR-7's merge analysis rides the same preview — per root entity, how many
      // backup entities are new / identical / in conflict against the current
      // install; never-analysed roots carry zeros. RV-0: the per-request
      // direct-local fact rides too — the confirm's restart warning reads it.
      const wire: BackupValidateWireResponse = {
        vtVersion: validated.preview.vtVersion,
        createdAt: validated.preview.createdAt,
        entityCounts: validated.preview.entityCounts,
        mergeAnalysis: validated.preview.mergeAnalysis ?? {},
        secretsIncluded: validated.preview.secretsIncluded,
        tracesIncluded: validated.preview.tracesIncluded,
        droppedEntries: validated.droppedEntries,
        directLocal: requestIsDirectLocal(c),
      };
      return c.json(wire, 200, { "Cache-Control": "no-store" });
    })
    .post("/api/backup/restore", async (c) => {
      const raw = await c.req.text().catch(() => "");
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        throw validation("Backup restore body must be JSON.");
      }
      const parsed = backupRestoreRequestSchema.safeParse(json);
      if (!parsed.success) throw validation("Invalid backup restore request.", { issues: parsed.error.issues });
      const staged = await runtime.restoreBackup({
        uploadId: parsed.data.uploadId,
        mode: parsed.data.mode,
        conflictPolicy: parsed.data.conflictPolicy,
      });
      // A REPLACE continues to the restart: restore point written, verified
      // and retained, marker in place. ONLY NOW does the process end, through
      // the updater's path: stop serving, exit, never relaunch. The grace
      // lets this very answer reach the client first; a refused staging never
      // reaches this. `outcome: "restore"` (FIX-V1): the exit's log line
      // names the restore, not an update.
      // A MERGE (BR-13c) applied to the working installation — its answer
      // says no restart is needed (`restartRequired: false`, the literal on
      // the merge variant), nothing is scheduled, and the server keeps
      // serving; the outcome is already recorded for the status route.
      if (staged.restartRequired) {
        setTimeout(() => {
          void shutdownAfterUpdate(exitDeps.stopServer, exitDeps.exit, { outcome: "restore" });
        }, RESTORE_EXIT_GRACE_MS);
      }
      return c.json({ restartRequired: staged.restartRequired }, 200, { "Cache-Control": "no-store" });
    })
    .get("/api/backup/restore/status", async (c) => {
      const outcome = await runtime.readRestoreStatus();
      return c.json(outcome, 200, { "Cache-Control": "no-store" });
    })
    // ── OF-13: the running preparation's step facts ────────────────────────
    // The record is the progress module's own read (routes add nothing); the
    // staged hold's answer rides inside the snapshot, so the exit grace's
    // "the preparation is complete" fact is the same route.
    .get("/api/backup/restore/progress", async (c) => {
      const progress = readRestoreProgressSnapshot();
      return c.json(progress, 200, { "Cache-Control": "no-store" });
    })
    // ── BR-10: the Data section's archive surface ──────────────────────────
    // Since RV-0 every one of the three answers EVERY device the owner
    // authorized (the owner's remote-boundary decision of 2026-12-12) — the
    // list additionally carries the per-request direct-local fact the
    // section's remote-restore warning reads.
    .get("/api/backup/archives", async (c) => {
      const archives = await runtime.listBackupArchives();
      return c.json({ archives, directLocal: requestIsDirectLocal(c) }, 200, { "Cache-Control": "no-store" });
    })
    .post("/api/backup/archives/restore", async (c) => {
      const raw = await c.req.text().catch(() => "");
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        throw validation("Backup archive restore body must be JSON.");
      }
      // The ONE wire name schema — the recovery screen's request shape reused.
      const parsed = recoveryRestoreRequestSchema.safeParse(json);
      if (!parsed.success) throw validation("Invalid backup archive restore request.", { issues: parsed.error.issues });
      const staged = await runtime.restoreBackupArchive({ name: parsed.data.name });
      // The staging completed — the marker is in place (RV-4: a fresh
      // VERIFIED restore point too, unless the current state could not be
      // archived — then the marker takes the recovery form).
      // ONLY NOW does the process end, through the updater's path, after the
      // same grace — the restart notice is BR-10's, identical to the upload
      // flow's. A refused staging never exits. `outcome: "restore"` (FIX-V1).
      setTimeout(() => {
        void shutdownAfterUpdate(exitDeps.stopServer, exitDeps.exit, { outcome: "restore" });
      }, RESTORE_EXIT_GRACE_MS);
      // `staged` is already the ONE declared wire answer
      // (`RecoveryRestoreResponse` — the recovery contract's shape, mapped in
      // the adapter); the route forwards it verbatim.
      return c.json(staged, 200, { "Cache-Control": "no-store" });
    })
    .delete("/api/backup/archives/:name", async (c) => {
      // Hono decodes the percent-encoding; the name reaches the staging
      // module's own gate, which refuses anything that is not a plain
      // `.vtbackup` file name before any path is built.
      await runtime.deleteBackupArchive({ name: c.req.param("name") });
      return c.json({ deleted: true }, 200, { "Cache-Control": "no-store" });
    })
    // ── RV-15: the Data section's prior-install surface ───────────────────
    .get("/api/backup/prior-installs", async (c) => {
      const priorInstalls = await runtime.listPriorInstalls();
      return c.json({ priorInstalls }, 200, { "Cache-Control": "no-store" });
    })
    .delete("/api/backup/prior-installs/:name", async (c) => {
      // Hono decodes the percent-encoding; the name reaches the domain
      // module's own gate, which refuses anything that is not the whole
      // `replaced-<timestamp>` or `replaced-by-merge-<timestamp>` pattern
      // before any path is built — and rechecks recovery ownership right
      // before the removal (RV-15).
      await runtime.deletePriorInstall({ name: c.req.param("name") });
      return c.json({ deleted: true }, 200, { "Cache-Control": "no-store" });
    });
}
