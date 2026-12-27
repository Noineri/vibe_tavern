import { z } from "zod";

/**
 * The host fs route family's request schemas (the /api/fs/* surface, the
 * contracts' own file — the data-directory schemas live beside this one).
 *
 * `POST /api/fs/open-path` — open the given existing directory in the OS
 * file manager (the portable done screen's `settings_data_portable_open_copy`, DS-13
 * part 4). Direct-local-gated like its two sisters (`/api/fs/native-dialog`,
 * `/api/fs/open-data-dir` — the plan's line: direct-local authorization
 * before every host action); the route and adapter are the DS-12.5 backend
 * part, and until it lands no server answers the path. The response is the
 * existing open-data-dir result shape (`services/api` contract
 * system-api.ts `OpenDataDirResult`; the web client mirrors it in
 * `apps/web/src/api/system-api.ts`) — reused, never duplicated here.
 *
 * `path` is ONE absolute directory path. The schema itself refuses a
 * relative path — the contract's own check (the data-directory inspect
 * request leaves the shape to the wiring, but a host route that opens a
 * client-named path refuses the shape on the wire): a Windows drive root
 * (`C:\…`, `C:/…`) or a POSIX root (`/…`), the two spellings `isAbsolute`
 * accepts across the platforms the server runs on — a bare drive prefix
 * (`D:`) is not a path and refuses. Strict: any extra key refuses.
 */
export const fsOpenPathRequestSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .regex(/^(?:[A-Za-z]:[\\/]|\/)/, "the path must be absolute"),
  })
  .strict();

export type FsOpenPathRequest = z.infer<typeof fsOpenPathRequestSchema>;
