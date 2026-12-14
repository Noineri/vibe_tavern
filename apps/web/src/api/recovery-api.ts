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

import {
	RECOVERY_TOKEN_HEADER,
	recoveryRestoreRequestSchema,
	recoveryStartupFailureSchema,
	type RecoveryStartupFailure,
} from "@vibe-tavern/api-contracts";
import type { RecoveryBackupsResponse, RecoveryStatusResponse } from "@vibe-tavern/api";
import { apiFetch } from "./client.js";

/**
 * SU-12/B item 1: the two DECLARATIONS of the failure's wire shape — the
 * schema's inferred type (`RecoveryStartupFailure`, the runtime guard's
 * law) and the contract interface (`RecoveryStatusResponse["recovery"]["failure"]`,
 * what `@vibe-tavern/api` promises) — are tied together at compile time:
 * each must extend the other. Today only a server test would see a drift
 * between them (the guard would then refuse every real status and the
 * screen would fall back to its generic error for EVERY user); with this
 * line a field added to one declaration and not the other is a type error
 * at the next `bun run typecheck`, naming this constant. Assigned to `true`:
 * the conditional type resolves to `true` only when each side extends the
 * other — assigning `true` to a `false`-resolving check does not compile.
 */
type FailureShapeDeclarationsTied =
	RecoveryStartupFailure extends RecoveryStatusResponse["recovery"]["failure"]
		? RecoveryStatusResponse["recovery"]["failure"] extends RecoveryStartupFailure
			? true
			: false
		: false;
const FAILURE_SHAPE_DECLARATIONS_TIED: FailureShapeDeclarationsTied = true;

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
 * Runtime guard over the status contract's fields the screen reads:
 * appVersion (string or null), bootStartedAt, the action token, and
 * lastRestore (null, or an object with status, finishedAt and reason), plus
 * the two damaged-note facts (OF-9's `refusedOverDamagedMarker` boolean,
 * OF-6's `startAnyway` choice object).
 * The failure's shape is NOT a hand-kept list — it is validated by the ONE
 * wire schema (`recoveryStartupFailureSchema`, @vibe-tavern/api-contracts:
 * strict, so an unknown key refuses; SU-12/B item 1). A second hand-written
 * list of the same fields is a defect from copy #2 (AGENTS.md §3) and is
 * exactly how `restorePointPath` came to be missed once — the dialog splits
 * it the moment the screen mounts, so a value of another type would throw
 * during the render and unmount the whole screen. The hand-written checks
 * stay for what the schema does not cover. Field-by-field, never a blind
 * cast — a status this build cannot trust must fall back to the generic
 * error, not paint half a screen.
 */
export function isRecoveryStatusResponse(value: unknown): value is RecoveryStatusResponse {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const candidate = value as Partial<RecoveryStatusResponse>;
	if (candidate.ok !== false) return false;
	const recovery: unknown = candidate.recovery;
	if (typeof recovery !== "object" || recovery === null || Array.isArray(recovery)) return false;
	const info = recovery as Partial<RecoveryStatusResponse["recovery"]>;
	// The failure object: the schema's verdict is the whole check — stage,
	// storageUpdate, storeOpened, storeReady, restorePointPath,
	// restoreAtThisStart, reason, errorName, cause, and no unknown key.
	if (!recoveryStartupFailureSchema.safeParse(info.failure).success) return false;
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
	// OF-9: the damaged-note refusal fact — THIS start's own refusal was over
	// a damaged pending-restore marker (the reason kinds are the server's ONE
	// list; the web never re-derives them). Demanded like every other field:
	// a status this build cannot trust falls back to the generic error, never
	// paints half a screen.
	if (typeof info.refusedOverDamagedMarker !== "boolean") return false;
	// OF-6: the damaged marker's choice — an object with an `available`
	// boolean and a null-or-string `evidence`. Demanded like every other
	// field: a status this build cannot trust falls back to the generic
	// error, never paints half a screen.
	const startAnyway: unknown = info.startAnyway;
	if (typeof startAnyway !== "object" || startAnyway === null || Array.isArray(startAnyway)) return false;
	const choice = startAnyway as Record<string, unknown>;
	if (typeof choice["available"] !== "boolean") return false;
	if (choice["evidence"] !== null && typeof choice["evidence"] !== "string") return false;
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
 * items each carry the fields the dialog reads — name, size, modifiedAt,
 * archivedAt (FIX-V1: the server-derived stamp-in-name date the rows
 * render), kind (one of the list's three), manifestKind (OF-7: what the
 * copy's own manifest says it carries, null when it cannot be read). Field-
 * by-field, never a blind cast — a list this build cannot trust must fall
 * back to the failed-list line, not paint half-usable rows.
 */
export function isRecoveryBackupsResponse(value: unknown): value is RecoveryBackupsResponse {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const candidate = value as Partial<RecoveryBackupsResponse>;
	const backups: unknown = candidate.backups;
	if (!Array.isArray(backups)) return false;
	const kinds: readonly string[] = ["auto-backup", "pre-restore", "other"];
	const manifestKinds: readonly string[] = ["full", "db-only", "db-and-files", "db-files-and-avatars"];
	for (const item of backups) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
		const archive = item as Record<string, unknown>;
		if (typeof archive["name"] !== "string" || archive["name"] === "") return false;
		if (typeof archive["size"] !== "number" || !Number.isFinite(archive["size"])) return false;
		if (typeof archive["modifiedAt"] !== "string") return false;
		if (typeof archive["archivedAt"] !== "string") return false;
		if (typeof archive["kind"] !== "string" || !kinds.includes(archive["kind"])) return false;
		// OF-7: the row's content sentence reads the manifest fact — a list
		// without it would silently say the database alone again, the defect
		// OF-7 fixed.
		if (archive["manifestKind"] !== null && (typeof archive["manifestKind"] !== "string" || !manifestKinds.includes(archive["manifestKind"]))) {
			return false;
		}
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
 * completed and the server schedules its own exit (`kind: "staged"`); so is
 * the 409 whose `error.details.reason` is `exit_scheduled` (SU-12/B item 1):
 * the staging succeeded, the exit after it is pending and only the answer
 * was lost — the outcome is exactly "a restore is staged and the
 * application is closing". Every other conflict and every other failure is
 * a refusal carrying the server's `error.message` (null when the body has
 * none), the HTTP status (null when no answer came), the stable code from
 * `error.details.reason` and the named cause from `error.details.cause`
 * (SU-11/P B2 — each null when the body carries no non-empty string there).
 * The dialog maps the facts to one plain sentence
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
	// The staged-restore exit pending (SU-12/B item 1): a refusal's SHAPE, but
	// the outcome of a success — answered as `staged` so the dialog shows the
	// same unclosable "the app is about to close" end state as after a 200.
	if (response.status === 409 && reason === "exit_scheduled") return { kind: "staged" };
	return {
		kind: "refused",
		message: typeof message === "string" && message !== "" ? message : null,
		detail: typeof extractedDetail === "string" && extractedDetail !== "" ? extractedDetail : null,
		status: response.status,
		code: typeof reason === "string" && reason !== "" ? reason : null,
		cause: typeof cause === "string" && cause !== "" ? cause : null,
	};
}

/** The Start anyway call's result (OF-6): a discriminated RESULT, never a
 *  thrown error — on this screen a failed request is a state to draw. */
export type RecoveryStartAnywayResult =
	| { readonly kind: "accepted" }
	| {
			readonly kind: "refused";
			/** The HTTP status of the refusal; null when no answer came. */
			readonly status: number | null;
			/** The server's stable code (`error.details.reason`); null when the
			 *  body carries none — a developer-facing fact; the dialog renders
			 *  the ONE approved refusal line for every refusal (OF-6's
			 *  verbatim copy). */
			readonly code: string | null;
	  };

/**
 * `POST /api/recovery/start-anyway` — the damaged marker's Start anyway
 * (OF-6): the confirmed press sets the damaged pending-restore marker aside,
 * records the Data section's warning and runs the start again in the same
 * process. 202 is `accepted` — the answer went out BEFORE the rerun, so the
 * reload carries the user into the app or into this screen again (the retry
 * button's own contract). Every refusal carries the HTTP status (null when
 * no answer came) and the stable code from `error.details.reason` (null when
 * the body carries none); the token rides RECOVERY_TOKEN_HEADER and the
 * request's body is not read.
 */
export async function startRecoveryAnyway(token: string): Promise<RecoveryStartAnywayResult> {
	let response: Response;
	try {
		response = await apiFetch("/api/recovery/start-anyway", {
			method: "POST",
			headers: { [RECOVERY_TOKEN_HEADER]: token },
		});
	} catch {
		return { kind: "refused", status: null, code: null };
	}
	if (response.status === 202) return { kind: "accepted" };
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return { kind: "refused", status: response.status, code: null };
	}
	const reason = (body as { error?: { details?: { reason?: unknown } } } | null)?.error?.details?.reason;
	return {
		kind: "refused",
		status: response.status,
		code: typeof reason === "string" && reason !== "" ? reason : null,
	};
}
