/**
 * The restore preparation's progress seam (OF-13, DATA_BACKUP_RESTORE_PLAN
 * wave 9): the two fetches every waiting surface makes while a restore
 * preparation runs — the Data section's routes
 * (`GET /api/backup/restore/progress`, the confirming page's poll, the
 * midway page's poll, the two restore blocks' polls) and the recovery app's
 * twin (`GET /api/recovery/restore/progress`, the restore dialog's poll) —
 * through THE api seam (client.ts's apiFetch — never a bare fetch).
 *
 * The wire shape is a TYPE import from `@vibe-tavern/api`
 * (`RestoreProgressWireResponse` — the ONE declaration, the contract's alias
 * of the domain's snapshot). The runtime guard is field-by-field over
 * exactly the fields the displays read — a body this build cannot trust
 * answers null, and null is a status display's "nothing to draw", never an
 * error surface (the recorded-outcome fetch's law in backup-api.ts). A
 * failed fetch, a 403 (a remote viewer of the recovery app's read) and a
 * non-JSON body all answer null the same way.
 */

import type { RestoreProgressWireResponse } from "@vibe-tavern/api";
import { apiFetch } from "./client.js";

/**
 * Runtime guard over the progress contract's fields the displays read:
 * the two booleans, the operation and mode literals (or null), the phase
 * literal (or null), the server-clock elapsed milliseconds (a number or
 * null), and the step list — an array of entries, each a step code (a
 * string; an unknown code is the display's "no row for this step", never a
 * refused body), a state literal, the repeated boolean, and the share (null
 * or a done/total pair). Field-by-field, never a blind cast.
 */
export function isRestoreProgressResponse(value: unknown): value is RestoreProgressWireResponse {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	if (typeof record["active"] !== "boolean") return false;
	if (typeof record["staged"] !== "boolean") return false;
	const operation = record["operation"];
	if (operation !== null && operation !== "upload" && operation !== "archive-list" && operation !== "recovery") return false;
	const mode = record["mode"];
	if (mode !== null && mode !== "replace" && mode !== "merge") return false;
	const phase = record["phase"];
	if (phase !== null && phase !== "validating" && phase !== "staging") return false;
	const elapsedMs = record["elapsedMs"];
	if (elapsedMs !== null && typeof elapsedMs !== "number") return false;
	const steps = record["steps"];
	if (!Array.isArray(steps)) return false;
	for (const entry of steps) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
		const row = entry as Record<string, unknown>;
		if (typeof row["step"] !== "string") return false;
		const state = row["state"];
		if (state !== "done" && state !== "running" && state !== "waiting") return false;
		if (typeof row["repeated"] !== "boolean") return false;
		const share = row["share"];
		if (share !== null) {
			if (typeof share !== "object" || Array.isArray(share)) return false;
			const counts = share as Record<string, unknown>;
			if (typeof counts["done"] !== "number" || typeof counts["total"] !== "number") return false;
		}
	}
	return true;
}

/** One fetch's answer: the record, or null when nothing trustworthy came. */
export type RestoreProgressResult = RestoreProgressWireResponse | null;

async function fetchProgress(path: string): Promise<RestoreProgressResult> {
	let response: Response;
	try {
		response = await apiFetch(path, { cache: "no-store" });
	} catch {
		return null;
	}
	if (!response.ok) return null;
	let parsed: unknown;
	try {
		parsed = await response.json();
	} catch {
		return null;
	}
	if (!isRestoreProgressResponse(parsed)) return null;
	return parsed;
}

/**
 * `GET /api/backup/restore/progress` — the running preparation's step facts
 * on the healthy server: the validating or staging step it is at right now,
 * or the staged fact inside the exit grace (the preparation is complete, the
 * process is about to exit for the swap).
 */
export function fetchRestoreProgress(): Promise<RestoreProgressResult> {
	return fetchProgress("/api/backup/restore/progress");
}

/**
 * `GET /api/recovery/restore/progress` — the same record on the recovery
 * app (the restore dialog's poll). A remote viewer's 403 is null like every
 * other untrustworthy answer: the recovery screen's remote variant renders
 * no dialog at all, so no poll exists there to draw from.
 */
export function fetchRecoveryRestoreProgress(): Promise<RestoreProgressResult> {
	return fetchProgress("/api/recovery/restore/progress");
}
