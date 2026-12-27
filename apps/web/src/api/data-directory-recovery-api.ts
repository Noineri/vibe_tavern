/**
 * The pre-store recovery surface's fetch seam (DS-14, DATA_DIRECTORY_SWITCH_
 * PLAN wave 4): the boot's named states and their actions — the surface the
 * recovery app mounts beside its own routes when the boot refused
 * (recovery-app.ts's `dataDirectory` slice, its own direct-local gate), read
 * by the first-use screen (FirstUseScreen.tsx) through THE api seam
 * (client.ts's apiFetch — never a bare fetch).
 *
 * Conventions, per the section's other seams (data-directory-api.ts, the
 * recovery screen's own recovery-api.ts): every body parses through the ONE
 * api-contracts zod schema (dataDirectoryRecoveryStatusSchema /
 * dataDirectoryRecoveryActionAnswerSchema) — never a hand re-zod or a blind
 * cast; the paths are literal strings here (the routes file's constants
 * live server-side, the data-directory seam's own precedent). The routes
 * demand NO recovery token (their gate is the direct-local check alone), so
 * these calls send none; the caller only reaches them after the old
 * recovery status answered a LOCAL peer (use-vibe-tavern-app.ts's law), so
 * a 403 here is a foreign body, not a signal this build acts on.
 *
 * The status read is a fallback decision, never an error surface: any
 * failure — a network error, the route itself absent (a start that failed
 * rather than refused mounts no slice: the recovery app answers the unknown
 * /api path with its SPA document or a 404 — the recovery-api.ts
 * precedent), a body that fails the schema — answers null and the caller
 * keeps the old recovery screen (only a parsed named state replaces it: the
 * first-use arm its screen, the five location arms theirs — DS-14 part 2's
 * named screen beside it). The action answers a discriminated RESULT union —
 * on this screen a failed request is a state to draw, never an exception to
 * propagate.
 */

import {
	dataDirectoryRecoveryActionAnswerSchema,
	dataDirectoryRecoveryActionRequestSchema,
	dataDirectoryRecoveryStatusSchema,
	type DataDirectoryRecoveryAction,
	type DataDirectoryRecoveryActionAnswer,
	type DataDirectoryRecoveryActionRequest,
	type DataDirectoryRecoveryStatus,
	type DataDirectoryRefusal,
} from "@vibe-tavern/api-contracts";
import { apiFetch } from "./client.js";

/** The status's first-use arm — the ONE arm the first-use screen draws
 *  (FirstUseScreen.tsx); the five location/settings arms are
 *  LocationRecoveryStatus below (DS-14 part 2's named screen). */
export type FirstUseRecoveryStatus = Extract<DataDirectoryRecoveryStatus, { state: "first_use" }>;

/** The status's five location/settings arms — the ONE arm the named
 *  location screen draws (DataLocationRecoveryScreen.tsx): location_
 *  missing / location_changed / location_unwritable and the rejected
 *  record's settings_damaged / settings_newer. */
export type LocationRecoveryStatus = Exclude<DataDirectoryRecoveryStatus, { state: "first_use" }>;

/**
 * `GET /api/data-directory/recovery/status` — the boot's named state with
 * exactly the facts its sentences' placeholders need (the schema's own
 * per-state doc). Relative URL on purpose: the recovery server serves the
 * app bundle itself, so the endpoint is always same-origin.
 */
export async function fetchDataDirectoryRecoveryStatus(): Promise<DataDirectoryRecoveryStatus | null> {
	let response: Response;
	try {
		response = await apiFetch("/api/data-directory/recovery/status", { cache: "no-store" });
	} catch {
		return null;
	}
	if (!response.ok) return null;
	let parsed: unknown;
	try {
		parsed = await response.json();
	} catch {
		// Not JSON at all — e.g. the recovery app's SPA document answering an
		// unknown /api path with a 200 when no slice is mounted.
		return null;
	}
	const result = dataDirectoryRecoveryStatusSchema.safeParse(parsed);
	return result.success ? result.data : null;
}

/**
 * The recovery action's outcome, per the answer schema's three arms plus
 * the seam's own `failed` (no answer this build could trust — a network
 * error, a non-ok or non-JSON answer, a body that fails the schema). The
 * screen draws each arm's own state: `accepted` hands control to a fresh
 * boot when `restartRequired` stands (the reload law), `no_selection` is
 * find_folder's quiet nothing-changed answer, `refused` names its cause
 * from the shared vocabulary.
 */
export type DataDirectoryRecoveryActionOutcome =
	| {
			readonly kind: "accepted";
			readonly action: DataDirectoryRecoveryAction;
			readonly operationId: string | null;
			readonly restartRequired: boolean;
	  }
	| { readonly kind: "no_selection" }
	| { readonly kind: "refused"; readonly refusal: DataDirectoryRefusal }
	| { readonly kind: "failed" };

/**
 * `POST /api/data-directory/recovery/action` — run one action the state's
 * tuple offers. The request body is the strict schema ({action, confirm} —
 * a path key is refused on the wire, the plan's discipline): a body the
 * schema refuses never leaves the client (the refusal answers before any
 * fetch, the stageRecoveryRestore precedent). The first-use choices demand
 * no confirmation step — they act on the status's own server-side facts
 * (the schema's own doc), so the caller sends `confirm: false`.
 */
export async function runDataDirectoryRecoveryAction(request: DataDirectoryRecoveryActionRequest): Promise<DataDirectoryRecoveryActionOutcome> {
	const parsed = dataDirectoryRecoveryActionRequestSchema.safeParse(request);
	if (!parsed.success) return { kind: "failed" };
	let response: Response;
	try {
		response = await apiFetch("/api/data-directory/recovery/action", {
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
	const answer = dataDirectoryRecoveryActionAnswerSchema.safeParse(body);
	if (!answer.success) return { kind: "failed" };
	const value: DataDirectoryRecoveryActionAnswer = answer.data;
	switch (value.status) {
		case "accepted":
			return {
				kind: "accepted",
				action: value.action,
				operationId: value.operationId,
				restartRequired: value.restartRequired,
			};
		case "no_selection":
			return { kind: "no_selection" };
		case "refused":
			return { kind: "refused", refusal: value.refusal };
	}
}
