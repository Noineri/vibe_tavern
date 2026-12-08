/**
 * The recovery screen's fetch seam (SU-11/C1): the calls the recovery UI
 * makes to the recovery-mode server (services/api/src/server/
 * recovery-app.ts), through THE api seam (client.ts's apiFetch — never a
 * bare fetch). SU-11/C2 added the restore dialog's two calls: the backups
 * list ({@link fetchRecoveryBackups}) and the restore staging
 * ({@link stageRecoveryRestore}).
 *
 * Recovery mode never answers 401 (the database is never opened, so there is
 * no access password to check — the routes answer a non-local peer 403), so
 * apiFetch's 401 "session revoked" path cannot fire here by server design.
 *
 * Answers are discriminated RESULTS, never thrown errors: on this screen a
 * failed request is a state to draw ("the server did not answer"), not an
 * exception to propagate.
 *
 * The contracts are TypeScript interfaces on the API side
 * (`RecoveryStatusResponse` and `RecoveryBackupsResponse`, re-exported from
 * @vibe-tavern/api) — the ONE declaration, never redeclared or re-zodded
 * here. At runtime each body is guarded by a named type predicate over
 * exactly the fields the UI reads; a 200 that does not pass (including the
 * ready app's SPA document answering an unknown /api path with a 200 once a
 * retry has succeeded) is the refusal/none result — the status code alone is
 * never trusted.
 */

import { RECOVERY_TOKEN_HEADER, recoveryRestoreRequestSchema } from "@vibe-tavern/api-contracts";
import type { RecoveryBackupsResponse, RecoveryStatusResponse } from "@vibe-tavern/api";
import { apiFetch } from "./client.js";

export type RecoveryStatusResult =
	| { readonly kind: "recovery"; readonly status: RecoveryStatusResponse }
	| { readonly kind: "remote" }
	| { readonly kind: "none" };

export type RecoveryRetryResult = "accepted" | "refused";

export type RecoveryBackupsResult =
	| { readonly kind: "list"; readonly backups: RecoveryBackupsResponse["backups"] }
	| { readonly kind: "refused" };

/**
 * The refused staging's facts, widened in SU-11/P (owner decision of
 * 2026-12-07): besides the server's technical message the refusal now
 * carries what the dialog's plain-sentence mapping reads — the HTTP status
 * (null when no answer came: a network error or a locally refused name),
 * the stable code (`error.details.reason` when the body carries a non-empty
 * string there), the named cause (`error.details.cause` — the recovery
 * server's `staging_failed` classifier answer), and the technical detail
 * (`error.details.detail` — the real WHY where the message is generic: the
 * staging_failed wrap's ENOSPC/EACCES text, the validator's extraction
 * error), each null when the server sent none. Still a discriminated
 * RESULT, never a thrown error.
 */
export type RecoveryRestoreStageResult =
	| { readonly kind: "staged" }
	| {
			readonly kind: "refused";
			readonly message: string | null;
			readonly detail: string | null;
			readonly status: number | null;
			readonly code: string | null;
			readonly cause: string | null;
		};

/** The refused staging's developer-report facts (SU-11/P B4): the server's
 *  code, named cause and technical message/detail, each null when the server
 *  sent none. The dialog hands them to app.tsx, which holds them for the
 *  recovery screen's copied error description; a successful staging reports
 *  null (the line is gone once the restore is about to close the app). */
export interface RecoveryRestoreRefusalFacts {
	readonly code: string | null;
	readonly cause: string | null;
	readonly message: string | null;
	readonly detail: string | null;
}

/**
 * Runtime guard over the status contract's fields the screen reads: the
 * failure's stage / storageUpdate / storeOpened / cause / reason / errorName,
 * appVersion (string or null), bootStartedAt, the action token, and
 * lastRestore (null, or an object with status, finishedAt and reason).
 * Field-by-field, never a blind cast — a status this build cannot trust must
 * fall back to the generic error, not paint half a screen.
 */
export function isRecoveryStatusResponse(value: unknown): value is RecoveryStatusResponse {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const candidate = value as Partial<RecoveryStatusResponse>;
	if (candidate.ok !== false) return false;
	const recovery: unknown = candidate.recovery;
	if (typeof recovery !== "object" || recovery === null || Array.isArray(recovery)) return false;
	const info = recovery as Partial<RecoveryStatusResponse["recovery"]>;
	const failure: unknown = info.failure;
	if (typeof failure !== "object" || failure === null || Array.isArray(failure)) return false;
	const fields = failure as Record<string, unknown>;
	if (fields["stage"] !== "restore-point" && fields["stage"] !== "boot") return false;
	if (
		fields["storageUpdate"] !== "not-reached" &&
		fields["storageUpdate"] !== "refused" &&
		fields["storageUpdate"] !== "approved" &&
		fields["storageUpdate"] !== "not-needed"
	) {
		return false;
	}
	if (typeof fields["storeOpened"] !== "boolean") return false;
	if (
		fields["cause"] !== "disk_full" &&
		fields["cause"] !== "access_denied" &&
		fields["cause"] !== "file_locked" &&
		fields["cause"] !== "database_damaged" &&
		fields["cause"] !== "unknown"
	) {
		return false;
	}
	if (typeof fields["reason"] !== "string") return false;
	if (typeof fields["errorName"] !== "string") return false;
	if (typeof info.appVersion !== "string" && info.appVersion !== null) return false;
	if (typeof info.bootStartedAt !== "string") return false;
	if (typeof info.actionToken !== "string") return false;
	const lastRestore: unknown = info.lastRestore;
	if (lastRestore !== null) {
		if (typeof lastRestore !== "object" || Array.isArray(lastRestore)) return false;
		const restore = lastRestore as Record<string, unknown>;
		if (restore["status"] !== "applied" && restore["status"] !== "rolled-back" && restore["status"] !== "failed") return false;
		if (typeof restore["finishedAt"] !== "string") return false;
		if (restore["reason"] !== null && typeof restore["reason"] !== "string") return false;
	}
	return true;
}

/**
 * `GET /api/recovery/status` — what happened and whether this device may act.
 * Relative URL on purpose: the recovery server serves the app bundle itself,
 * so the status endpoint is always same-origin.
 */
export async function fetchRecoveryStatus(): Promise<RecoveryStatusResult> {
	let response: Response;
	try {
		response = await apiFetch("/api/recovery/status");
	} catch {
		// A network error (the server is down mid-restart) is "no answer".
		return { kind: "none" };
	}
	if (response.status === 403) return { kind: "remote" };
	if (!response.ok) return { kind: "none" };
	let parsed: unknown;
	try {
		parsed = await response.json();
	} catch {
		// Not JSON at all — e.g. the READY app's SPA document answering an
		// unknown /api path with a 200 (what this route returns once a retry
		// has succeeded).
		return { kind: "none" };
	}
	if (!isRecoveryStatusResponse(parsed)) return { kind: "none" };
	return { kind: "recovery", status: parsed };
}

/**
 * `POST /api/recovery/retry` — run the start again in this same process.
 * `accepted` covers the 202 (the retry is running; the reload carries the
 * user into the app or into this screen again) AND the 409
 * `retry_in_progress` (a retry is already running — the server is already
 * past the old failure, so the reload is the right move exactly the same
 * way). Everything else — the `retry_not_safe` 409 (start the application
 * again instead), a 403, a network error — is `refused`.
 */
export async function retryRecovery(token: string): Promise<RecoveryRetryResult> {
	let response: Response;
	try {
		response = await apiFetch("/api/recovery/retry", {
			method: "POST",
			headers: { [RECOVERY_TOKEN_HEADER]: token },
		});
	} catch {
		return "refused";
	}
	if (response.status === 202) return "accepted";
	if (response.status === 409) {
		let body: unknown;
		try {
			body = await response.json();
		} catch {
			return "refused";
		}
		const reason = (body as { error?: { details?: { reason?: unknown } } } | null)?.error?.details?.reason;
		if (reason === "retry_in_progress") return "accepted";
	}
	return "refused";
}

/**
 * Runtime guard over the backups list contract: a `backups` array whose
 * items each carry the four fields the dialog reads — name, size,
 * modifiedAt, kind (one of the list's three). Field-by-field, never a blind
 * cast — a list this build cannot trust must fall back to the failed-list
 * line, not paint half-usable rows.
 */
export function isRecoveryBackupsResponse(value: unknown): value is RecoveryBackupsResponse {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const candidate = value as Partial<RecoveryBackupsResponse>;
	const backups: unknown = candidate.backups;
	if (!Array.isArray(backups)) return false;
	const kinds: readonly string[] = ["auto-backup", "pre-restore", "other"];
	for (const item of backups) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
		const archive = item as Record<string, unknown>;
		if (typeof archive["name"] !== "string" || archive["name"] === "") return false;
		if (typeof archive["size"] !== "number" || !Number.isFinite(archive["size"])) return false;
		if (typeof archive["modifiedAt"] !== "string") return false;
		if (typeof archive["kind"] !== "string" || !kinds.includes(archive["kind"])) return false;
	}
	return true;
}

/**
 * `GET /api/recovery/backups` — what can be staged from the backups folder
 * right now, newest first, NOT validated by the server (the chosen archive
 * is validated in full when it is staged). The route demands the LOCAL PEER
 * only and reads no token, so the call sends none. A 403 (a remote viewer),
 * a 5xx, a network error and a body that is not the contract's shape are all
 * `kind: "refused"` — the dialog's failed-list line, never a thrown error.
 */
export async function fetchRecoveryBackups(): Promise<RecoveryBackupsResult> {
	let response: Response;
	try {
		response = await apiFetch("/api/recovery/backups");
	} catch {
		// A network error (the server is down mid-restart) is "no answer".
		return { kind: "refused" };
	}
	if (!response.ok) return { kind: "refused" };
	let parsed: unknown;
	try {
		parsed = await response.json();
	} catch {
		// Not JSON at all — e.g. the READY app's SPA document answering an
		// unknown /api path with a 200.
		return { kind: "refused" };
	}
	if (!isRecoveryBackupsResponse(parsed)) return { kind: "refused" };
	return { kind: "list", backups: parsed.backups };
}

/**
 * `POST /api/recovery/restore` — stage the named archive for the
 * replace-restore swap at the next start. The token rides
 * RECOVERY_TOKEN_HEADER; the name rides the contract's request schema
 * (`recoveryRestoreRequestSchema`) — a name the schema refuses never leaves
 * the dialog (the refusal answers before any fetch). On 200 the staging
 * completed and the server schedules its own exit (`kind: "staged"`);
 * otherwise the refusal carries the server's `error.message` (null when the
 * body has none), the HTTP status (null when no answer came), the stable
 * code from `error.details.reason` and the named cause from
 * `error.details.cause` (SU-11/P B2 — each null when the body carries no
 * non-empty string there). The dialog maps the facts to one plain sentence
 * (`recovery-restore-failure-key.ts`) and keeps the message for the
 * developer's bug report.
 */
export async function stageRecoveryRestore(token: string, name: string): Promise<RecoveryRestoreStageResult> {
	const parsed = recoveryRestoreRequestSchema.safeParse({ name });
	if (!parsed.success) return { kind: "refused", message: null, detail: null, status: null, code: null, cause: null };
	let response: Response;
	try {
		response = await apiFetch("/api/recovery/restore", {
			method: "POST",
			headers: { [RECOVERY_TOKEN_HEADER]: token, "Content-Type": "application/json" },
			body: JSON.stringify(parsed.data),
		});
	} catch {
		return { kind: "refused", message: null, detail: null, status: null, code: null, cause: null };
	}
	if (response.ok) return { kind: "staged" };
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		// Not JSON at all: the status still says who answered, nothing else.
		return { kind: "refused", message: null, detail: null, status: response.status, code: null, cause: null };
	}
	const error = (body as { error?: { message?: unknown; details?: Record<string, unknown> } | null })?.error;
	const message = error?.message;
	const details = error?.details;
	const reason = details?.["reason"];
	const cause = details?.["cause"];
	const extractedDetail = details?.["detail"];
	return {
		kind: "refused",
		message: typeof message === "string" && message !== "" ? message : null,
		detail: typeof extractedDetail === "string" && extractedDetail !== "" ? extractedDetail : null,
		status: response.status,
		code: typeof reason === "string" && reason !== "" ? reason : null,
		cause: typeof cause === "string" && cause !== "" ? cause : null,
	};
}
