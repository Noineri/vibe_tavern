import { apiFetch } from "./client.js";
import { fsOpenPathRequestSchema } from "@vibe-tavern/api-contracts";

/** Mirrors the API contract `OpenDataDirResult` (services/api contract/system-api.ts). */
export type OpenDataDirResult = { opened: true } | { available: false } | { error: string };

/**
 * Ask the server to open its data directory in the OS file manager.
 * Desktop-only by contract; the About section hides the button on phones and
 * the adapter answers `{ available: false }` for the APK regardless.
 */
export async function openDataDir(): Promise<OpenDataDirResult> {
  const response = await apiFetch("/api/fs/open-data-dir", { method: "POST" });
  if (!response.ok) throw new Error(`fs/open-data-dir: HTTP ${response.status}`);
  return (await response.json()) as OpenDataDirResult;
}

/**
 * `POST /api/fs/open-path` — open ONE given existing directory in the OS
 * file manager (the portable done screen's `settings_data_portable_open_copy`, DS-13
 * part 4). Direct-local-gated on the server like its two sisters; the route
 * and adapter are the DS-12.5 backend part and do not exist yet — a 404
 * rides the thrown error, the caller's failed toast (the openDataDir
 * idiom). The body parses through the ONE contract schema before anything
 * leaves the client — a relative path refuses here, never on the wire.
 */
export async function openPath(path: string): Promise<OpenDataDirResult> {
  const parsed = fsOpenPathRequestSchema.safeParse({ path });
  if (!parsed.success) throw new Error(`fs/open-path: ${parsed.error.issues[0]?.message ?? "invalid path"}`);
  const response = await apiFetch("/api/fs/open-path", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(parsed.data),
  });
  if (!response.ok) throw new Error(`fs/open-path: HTTP ${response.status}`);
  return (await response.json()) as OpenDataDirResult;
}
