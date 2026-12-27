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
	dataDirectoryRemoveOverrideAnswerSchema,
	dataDirectoryRemoveOverrideRequestSchema,
	type DataDirectoryCapability,
	type DataDirectoryRemoveOverrideAnswer,
	type DataDirectoryRefusal,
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
