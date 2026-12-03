import { Hono } from "hono";
import { backupCreateRequestSchema } from "@vibe-tavern/api-contracts";
import type { BackupCreateRequest } from "@vibe-tavern/api-contracts";
import type { BackupRuntimeApi } from "../contract/backup-api.js";
import { validation } from "../../shared/errors.js";

/**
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
 */
export function createBackupRoutes(runtime: BackupRuntimeApi) {
  return new Hono().post("/api/backup", async (c) => {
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
  });
}
