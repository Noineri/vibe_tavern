import { Hono } from "hono";
import { storageTraceCleanupRunSchema, storageTraceCleanupScopeSchema } from "@vibe-tavern/api-contracts";
import type { StorageRuntimeApi } from "../contract/storage-api.js";
import { validation } from "../../shared/errors.js";

/**
 * The storage routes (DATA_BACKUP_RESTORE_PLAN wave 6, BR-9).
 *
 * GET /api/storage/usage: the install's storage report — the database's
 * page bytes grouped chats/traces/other through `dbstat`, the data dir's
 * folders recursively sized (`backups/` counted like every other folder),
 * and the re-downloadable model caches listed separately. ONE folder that
 * cannot be read answers a PARTIAL report naming it (`unreadableFolders`,
 * OF-3), with the database section intact; only a database that cannot be
 * measured refuses the whole report — the named Storage refusal, never an
 * unnamed 500. Every response carries `Cache-Control: no-store` — the
 * numbers are live install state, not cache content.
 *
 * GET /api/storage/traces/cleanup/preview: the dry run. The retention scope
 * rides the query string (`scope=all`, or `scope=olderThan&olderThanDays=N`)
 * and parses through the SAME schema the run body nests; a missing,
 * malformed, or out-of-range `olderThanDays` (RV-14: beyond the
 * representable instant range) is a named 400, never silently treated as
 * "all" and never an `Invalid Date`. Answers the space to be freed in
 * actual compressed bytes plus the `previewToken` that binds the run's
 * confirmation to exactly this set (RV-14); while trace-storage v2 is
 * repairing legacy refs the chunk recovery is reported as
 * `deferredChunkBytes`, never claimed as freeable now.
 *
 * POST /api/storage/traces/cleanup: the real run, on the user's explicit
 * request — the scope nested in the JSON body next to the preview's
 * `previewToken` (RV-14). A token that no longer matches the scope's
 * current resolution is the named 409 `preview_stale` refusal and deletes
 * NOTHING — the client refreshes the preview and confirms again. Deletes
 * ONLY the prompt traces the confirmed set holds (chats and messages are
 * never touched), reclaims their solely-owned chunks, and runs the explicit
 * user-requested VACUUM, whose outcome the three-way `compaction` status
 * reports (a committed deletion is never reported as though nothing
 * changed). An empty scope runs nothing (no VACUUM — nothing to free) and
 * answers zeros with `compaction: skipped`.
 */
export function createStorageRoutes(runtime: StorageRuntimeApi) {
  return new Hono()
    .get("/api/storage/usage", async (c) => {
      const usage = await runtime.readStorageUsage();
      return c.json(usage, 200, { "Cache-Control": "no-store" });
    })
    .get("/api/storage/traces/cleanup/preview", async (c) => {
      // Query-string scope, parsed through the run body's nested schema. The
      // input is built per scope so the strict "all" member never sees a
      // stray `olderThanDays` key; "olderThan" without a parseable day count
      // becomes NaN and fails the schema like any other bad value — a named
      // 400, never silently treated as "all".
      const rawScope = c.req.query("scope");
      const rawDays = c.req.query("olderThanDays");
      const input =
        rawScope === "olderThan"
          ? {
              scope: "olderThan",
              olderThanDays: rawDays !== undefined && rawDays.trim() !== "" ? Number(rawDays) : Number.NaN,
            }
          : { scope: rawScope };
      const parsed = storageTraceCleanupScopeSchema.safeParse(input);
      if (!parsed.success) throw validation("Invalid trace cleanup scope.", { issues: parsed.error.issues });
      const preview = await runtime.previewTraceCleanup(parsed.data);
      return c.json(preview, 200, { "Cache-Control": "no-store" });
    })
    .post("/api/storage/traces/cleanup", async (c) => {
      const raw = await c.req.text().catch(() => "");
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        throw validation("Trace cleanup body must be JSON.");
      }
      const parsed = storageTraceCleanupRunSchema.safeParse(json);
      if (!parsed.success) throw validation("Invalid trace cleanup request.", { issues: parsed.error.issues });
      const result = await runtime.runTraceCleanup(parsed.data);
      return c.json(result, 200, { "Cache-Control": "no-store" });
    });
}
