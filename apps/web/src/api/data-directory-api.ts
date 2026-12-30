/**
 * The Data folder block's fetch seam (DS-13 part 1, DATA_DIRECTORY_SWITCH_
 * PLAN wave 4): the capability read the block renders from and the override
 * variable's removal its confirm dialog calls — through THE api seam
 * (client.ts's apiFetch — never a bare fetch).
 *
 * Conventions, per the section's other seams (backup-api.ts): the wire
 * shapes are the ONE declaration — the api-contracts zod schemas parse every
 * answer, never a hand re-zod or a blind cast; the paths are literal strings
 * here (the routes file's constants live server-side, the backup seam's own
 * precedent). The capability read is a STATUS display, never an error
 * surface: any failure — a network error, a non-ok answer, a body that
 * fails the schema — answers null and the block draws its one failed line
 * (`settings_data_location_failed`), exactly the storage report's contract.
 * The removal answers a discriminated RESULT union (the restore flow's law):
 * `failed` covers everything the wire could not say — including the route
 * itself being absent, because the button's server surface (the route, the
 * adapter method and the Windows mechanism) is the DS-12.4 backend part and
 * does not exist yet; the supervisor's ruling of 2026-12-27 lands the
 * contract shape and this client against it first. DS-12.4 mounts the path
 * below (`/api/data-directory/override/remove`) behind the direct-local
 * gate, naming the method on DataDirectoryRuntimeApi with its adapter.
 */

import {
	dataDirectoryCapabilitySchema,
	dataDirectoryCancelAnswerSchema,
	dataDirectoryConfirmAnswerSchema,
	dataDirectoryConfirmRequestSchema,
	dataDirectoryInspectAnswerSchema,
	dataDirectoryInspectRequestSchema,
	dataDirectoryOperationRequestSchema,
	dataDirectoryOperationStatusAnswerSchema,
	dataDirectoryRemoveOverrideAnswerSchema,
	dataDirectoryRemoveOverrideRequestSchema,
	dataDirectorySwitchCancelAnswerSchema,
	type DataDirectoryCapability,
	type DataDirectoryCancelAnswer,
	type DataDirectoryConfirmAnswer,
	type DataDirectoryConfirmRequest,
	type DataDirectoryInspectAnswer,
	type DataDirectoryInspectRequest,
	type DataDirectoryOperationRequest,
	type DataDirectoryOperationStatusAnswer,
	type DataDirectoryRefusal,
	type DataDirectoryRemoveOverrideAnswer,
	type DataDirectorySwitchCancelAnswer,
} from "@vibe-tavern/api-contracts";
import { apiFetch } from "./client.js";

/**
 * `GET /api/data-directory/capability` — what this launch can do with the
 * data folder. The route sits deliberately OUTSIDE the direct-local gate
 * (DS-12): a remote client is answered the `unavailable`/`remote` arm by
 * the server itself, so the block's remote line renders without the block
 * ever asking the host for anything. Any failure or foreign body answers
 * null — the failed state the block words (the supervisor's ruling of
 * 2026-12-27), never a thrown error into the section.
 */
export async function fetchDataDirectoryCapability(): Promise<DataDirectoryCapability | null> {
	let response: Response;
	try {
		response = await apiFetch("/api/data-directory/capability", { cache: "no-store" });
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
	const result = dataDirectoryCapabilitySchema.safeParse(parsed);
	return result.success ? result.data : null;
}

export type DataDirectoryRemoveOverrideOutcome =
	| { readonly kind: "accepted"; readonly recordedLocation: string }
	| { readonly kind: "refused"; readonly refusal: DataDirectoryRefusal }
	/** No answer this build could trust — a network error, a non-ok or
	 *  non-JSON answer, a body that fails the schema. The route itself is
	 *  absent until DS-12.4 lands, so a 404 is this arm too. */
	| { readonly kind: "failed" };

/**
 * `POST /api/data-directory/override/remove` — the
 * `settings_data_location_override_remove` button's action, bound to this
 * installation's own override: the request body is the empty
 * strict object (`dataDirectoryRemoveOverrideRequestSchema` — no path, ever;
 * the schema parse refuses any key before anything leaves the client). The
 * accepted answer carries the recorded active location — the override's root
 * written into the selection record before the variable left the USER-level
 * environment; `refused` names its cause from the shared vocabulary
 * (`override_machine_env` for a machine-level variable, never touched).
 */
export async function removeDataOverrideVariable(): Promise<DataDirectoryRemoveOverrideOutcome> {
	const parsed = dataDirectoryRemoveOverrideRequestSchema.safeParse({});
	if (!parsed.success) return { kind: "failed" };
	let response: Response;
	try {
		response = await apiFetch("/api/data-directory/override/remove", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(parsed.data),
		});
	} catch {
		return { kind: "failed" };
	}
	if (!response.ok) return { kind: "failed" };
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return { kind: "failed" };
	}
	const answer = dataDirectoryRemoveOverrideAnswerSchema.safeParse(body);
	if (!answer.success) return { kind: "failed" };
	const value: DataDirectoryRemoveOverrideAnswer = answer.data;
	return value.status === "accepted"
		? { kind: "accepted", recordedLocation: value.recordedLocation }
		: { kind: "refused", refusal: value.refusal };
}

/**
 * `POST /api/data-directory/inspect` — a picked folder's preview facts (or
 * the named refusal), for ONE action at a time. The answer parses through
 * the ONE schema union — every action's arms ride it, so the move, connect
 * and portable journeys share this seam and no journey re-zods anything.
 * Any failure or foreign body answers null — the caller decides what a
 * dead inspection looks like (the capability read's contract).
 */
export async function inspectDataDirectory(request: DataDirectoryInspectRequest): Promise<DataDirectoryInspectAnswer | null> {
	let response: Response;
	try {
		response = await apiFetch("/api/data-directory/inspect", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(request),
		});
	} catch {
		return null;
	}
	if (!response.ok) return null;
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return null;
	}
	const parsed = dataDirectoryInspectAnswerSchema.safeParse(body);
	return parsed.success ? parsed.data : null;
}

export type DataDirectoryConfirmOutcome =
	| {
			readonly kind: "accepted";
			readonly action: Extract<DataDirectoryConfirmAnswer, { status: "accepted" }>["action"];
			readonly operationId: string;
			readonly restartRequired: boolean;
	  }
	| { readonly kind: "refused"; readonly refusal: DataDirectoryRefusal }
	/** No answer this build could trust — a network error, a non-ok or
	 *  non-JSON answer, a body that fails the schema. The preview binding is
	 *  one-shot, so a failed confirm leaves nothing to retry with: the flow
	 *  re-inspects. */
	| { kind: "failed" };

/**
 * `POST /api/data-directory/confirm` — confirm a preview by its id and
 * NOTHING else (the schema is strict; the binding is one-shot). Accepted
 * mints the operation id the lifecycle polls by.
 */
export async function confirmDataDirectory(request: DataDirectoryConfirmRequest): Promise<DataDirectoryConfirmOutcome> {
	let response: Response;
	try {
		response = await apiFetch("/api/data-directory/confirm", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(request),
		});
	} catch {
		return { kind: "failed" };
	}
	if (!response.ok) return { kind: "failed" };
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return { kind: "failed" };
	}
	const answer = dataDirectoryConfirmAnswerSchema.safeParse(body);
	if (!answer.success) return { kind: "failed" };
	const value: DataDirectoryConfirmAnswer = answer.data;
	return value.status === "accepted"
		? { kind: "accepted", action: value.action, operationId: value.operationId, restartRequired: value.restartRequired }
		: { kind: "refused", refusal: value.refusal };
}

/**
 * `POST /api/data-directory/operations/status` — one operation's lifecycle
 * read by id. A failed read answers null and the poller keeps its last
 * state — a network blip is not an operation failure (the restore
 * progress poll's own contract), and the process-scoped `unknown` arm
 * arrives as a parsed answer, so the caller can stand down cleanly.
 */
export async function readDataDirectoryOperationStatus(request: DataDirectoryOperationRequest): Promise<DataDirectoryOperationStatusAnswer | null> {
	let response: Response;
	try {
		response = await apiFetch("/api/data-directory/operations/status", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(request),
		});
	} catch {
		return null;
	}
	if (!response.ok) return null;
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return null;
	}
	const parsed = dataDirectoryOperationStatusAnswerSchema.safeParse(body);
	return parsed.success ? parsed.data : null;
}

export type DataDirectoryCancelOutcome =
	| { readonly kind: "cancel_requested" }
	| { readonly kind: "refused"; readonly refusal: DataDirectoryRefusal }
	| { readonly kind: "failed" };

/**
 * `POST /api/data-directory/operations/cancel` — ask the operation to stop
 * at the next boundary. `cancel_requested` is not the stop itself: the
 * status poll answers `stopped` when the domain honored it.
 */
export async function cancelDataDirectoryOperation(request: DataDirectoryOperationRequest): Promise<DataDirectoryCancelOutcome> {
	let response: Response;
	try {
		response = await apiFetch("/api/data-directory/operations/cancel", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(request),
		});
	} catch {
		return { kind: "failed" };
	}
	if (!response.ok) return { kind: "failed" };
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return { kind: "failed" };
	}
	const answer = dataDirectoryCancelAnswerSchema.safeParse(body);
	if (!answer.success) return { kind: "failed" };
	const value: DataDirectoryCancelAnswer = answer.data;
	return value.status === "cancel_requested" ? { kind: "cancel_requested" } : { kind: "refused", refusal: value.refusal };
}

export type DataDirectorySwitchCancelOutcome =
	| { readonly kind: "cancelled" }
	| { readonly kind: "refused"; readonly refusal: DataDirectoryRefusal }
	| { readonly kind: "failed" };

/**
 * `POST /api/data-directory/switch/cancel` — the staged switch's cancel
 * (DS-13.6, the staged frame's `settings_data_switch_cancel` button): clear
 * the pending choice by its operation id, the active location standing
 * untouched. `cancelled` — the choice is cleared; `refused` — the id binds
 * no pending choice (`switch_unknown`). The same apiFetch shape as the
 * operation cancel: any unreadable answer — a network error, a non-ok or
 * non-JSON body, a schema failure — is `failed`, never a thrown error into
 * the frame.
 */
export async function cancelDataDirectorySwitch(request: DataDirectoryOperationRequest): Promise<DataDirectorySwitchCancelOutcome> {
	let response: Response;
	try {
		response = await apiFetch("/api/data-directory/switch/cancel", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(request),
		});
	} catch {
		return { kind: "failed" };
	}
	if (!response.ok) return { kind: "failed" };
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return { kind: "failed" };
	}
	const answer = dataDirectorySwitchCancelAnswerSchema.safeParse(body);
	if (!answer.success) return { kind: "failed" };
	const value: DataDirectorySwitchCancelAnswer = answer.data;
	return value.status === "cancelled" ? { kind: "cancelled" } : { kind: "refused", refusal: value.refusal };
}
