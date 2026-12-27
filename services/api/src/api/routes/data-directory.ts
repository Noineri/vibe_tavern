import { Hono, type MiddlewareHandler } from "hono";
import { dataDirectoryRecoveryActionRequestSchema } from "@vibe-tavern/api-contracts";
import { isDirectLocalRequest } from "../../domain/mobile-access/direct-local.js";
import { validation } from "../../shared/errors.js";
import type { DataDirectoryRuntimeApi } from "../contract/data-directory-api.js";
import { HOST_ACTIONS_LOCAL_MESSAGE } from "./fs.js";

/**
 * The data-directory routes (DATA_DIRECTORY_SWITCH_PLAN DS-12): the wire
 * over the runtime API's data-directory slice. This commit mounts the
 * PRE-STORE RECOVERY SURFACE — the boot's named states and their actions
 * (data-directory-recovery-schema.ts) — which the composition serves
 * wherever the boot refused (the recovery app and, with wave 4, the
 * first-use screen); the Data block's runtime routes (capability, the
 * preview, the confirm, the operation lifecycle) join here over the same
 * surface object in the composition step.
 *
 * ── The direct-local gate ─────────────────────────────────────────────
 * Both recovery routes expose PATHS (the status names the data dir, the
 * settings file, the previous and default locations) and the action
 * route drives HOST work (the native picker, the record writes) — the
 * plan's step: direct-local authorization before exposing paths or
 * running host actions, on the pre-store surface too. A valid remote
 * mobile token does not make a session local; the loopback socket, the
 * loopback URL host and the absence of forwarding headers do (the ONE
 * derivation, direct-local.ts). The refusal sentence is read from fs.ts
 * (its comment: the later parts of DS-12 read it from there and never
 * re-spell it — the owner's sentence, her decision of 2026-12-27).
 *
 * fork #1 of fs.ts's requireDirectLocal (the same gate, scoped to this
 * module's own paths — never `*`: routes/index mounts sub-apps at "/",
 * and an unscoped middleware would gate every route of the composed API,
 * the gate round of 2026-12-27). fs.ts carries the fork count in its
 * header comment.
 *
 * `no-store` on every answer: the same URL answers differently for a
 * local and a remote peer, and the status changes with the disk.
 */
const requireDirectLocal: MiddlewareHandler = async (c, next) => {
  const directLocal = isDirectLocalRequest({
    remoteIp: c.get("remoteIp"),
    url: new URL(c.req.url),
    headers: c.req.raw.headers,
  });
  if (!directLocal) {
    return c.json({ error: HOST_ACTIONS_LOCAL_MESSAGE }, 403, { "Cache-Control": "no-store" });
  }
  await next();
};

export const DATA_DIRECTORY_RECOVERY_STATUS_PATH = "/api/data-directory/recovery/status";
export const DATA_DIRECTORY_RECOVERY_ACTION_PATH = "/api/data-directory/recovery/action";

/**
 * The data-directory routes over the surface's recovery slice — the
 * narrow type so this file grows route by route with the slice; the
 * composition hands the full `DataDirectoryRuntimeApi`.
 */
export function createDataDirectoryRoutes(
  surface: Pick<DataDirectoryRuntimeApi, "readRecoveryStatus" | "runRecoveryAction">,
) {
  return new Hono()
    .use("/api/data-directory/*", requireDirectLocal)
    .get(DATA_DIRECTORY_RECOVERY_STATUS_PATH, async (c) => {
      return c.json(await surface.readRecoveryStatus(), 200, { "Cache-Control": "no-store" });
    })
    .post(DATA_DIRECTORY_RECOVERY_ACTION_PATH, async (c) => {
      // The schema is strict ({action, confirm} — a path key is refused on
      // the wire, the plan's discipline); a malformed body is the named
      // validation, the app's error mapping answers it.
      let json: unknown;
      try {
        json = await c.req.json();
      } catch {
        throw validation("The recovery action body must be JSON.");
      }
      const parsed = dataDirectoryRecoveryActionRequestSchema.safeParse(json);
      if (!parsed.success) {
        throw validation("Invalid data-directory recovery action request.", { issues: parsed.error.issues });
      }
      return c.json(await surface.runRecoveryAction(parsed.data), 200, { "Cache-Control": "no-store" });
    });
}
