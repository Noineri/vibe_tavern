/**
 * The recovery screen's fetch seam (SU-11/C1): the two calls the recovery
 * screen makes to the recovery-mode server (services/api/src/server/
 * recovery-app.ts), through THE api seam (client.ts's apiFetch — never a
 * bare fetch). The restore calls (backups list, restore staging) belong to
 * the next unit (SU-11/C2) and are deliberately absent.
 *
 * Recovery mode never answers 401 (the database is never opened, so there is
 * no access password to check — the routes answer a non-local peer 403), so
 * apiFetch's 401 "session revoked" path cannot fire here by server design.
 *
 * Answers are discriminated RESULTS, never thrown errors: on this screen a
 * failed request is a state to draw ("the server did not answer"), not an
 * exception to propagate.
 *
 * The status contract is a TypeScript interface on the API side
 * (`RecoveryStatusResponse`, re-exported from @vibe-tavern/api) — the ONE
 * declaration, never redeclared or re-zodded here. At runtime the body is
 * guarded by {@link isRecoveryStatusResponse} over exactly the fields the
 * screen reads; a 200 that does not pass (including the ready app's SPA
 * document answering an unknown /api path with a 200 once a retry has
 * succeeded) is `kind: "none"` — the status code alone is never trusted.
 */

import { RECOVERY_TOKEN_HEADER } from "@vibe-tavern/api-contracts";
import type { RecoveryStatusResponse } from "@vibe-tavern/api";
import { apiFetch } from "./client.js";

export type RecoveryStatusResult =
	| { readonly kind: "recovery"; readonly status: RecoveryStatusResponse }
	| { readonly kind: "remote" }
	| { readonly kind: "none" };

export type RecoveryRetryResult = "accepted" | "refused";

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
