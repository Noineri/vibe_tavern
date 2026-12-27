/**
 * The remove-override action (DATA_DIRECTORY_SWITCH_PLAN DS-12.4; the
 * contract's `dataDirectoryRemoveOverrideRequestSchema` /
 * `dataDirectoryRemoveOverrideAnswerSchema` — DS-13.1's and final): the
 * data folder block's remove-variable button, bound to THIS installation's
 * own override, never to a path (the request is the strict empty object).
 *
 * The owner's order of 2026-12-25 is the requirement (the corrections'
 * item 8; the supervisor's notes for this unit):
 *
 * 1. a MACHINE-level variable is refused `override_machine_env` before
 *    anything is written — never touched: no machine-wide write, no
 *    elevation, no prompt;
 * 2. the override's root is recorded as the active location FIRST
 *    (`anchorRecordToBootedRoot`, the identity read from the library's
 *    stamp — the connect flow's own anchor order). Its refusal IS the
 *    answer and the variable stays — the record's family keeps its
 *    existing code (`folder_unwritable` beside the settings file, the
 *    staging-conflict precedent; `newer_stamp_unreadable` for a newer
 *    stamp this build never re-stamps over);
 * 3. only then the variable leaves the USER-level Windows environment
 *    through the injected seam (override-removal.ts — the production
 *    mechanism broadcasts the change itself);
 * 4. `accepted` carries `recordedLocation` — the root the record names
 *    now, so the same folder (or a staged switch) reopens at the next
 *    start.
 *
 * A provenance that names no removable user-level variable (`launcher`,
 * or null when no override governs this boot) has NO honest code in the
 * vocabulary — the schema's refused arm settles only the machine-level
 * variable and the record's own refusals. The block shows the remove
 * button for a user-level provenance alone (the corrections' item 8), so
 * the product never sends this request in those states; a direct local
 * caller that does is thrown loudly (the channel-unavailable surface's
 * own discipline: an answer would lie about where the variable lives).
 */

import type { DataDirectoryRemoveOverrideAnswer, DataDirectoryRemoveOverrideRequest } from "@vibe-tavern/api-contracts";
import { validation } from "../../shared/errors.js";
import { anchorRecordToBootedRoot } from "../../server/data-directory/switch-activation.js";
import { identityForLibraryToken, mintLibraryIdentity } from "../../server/data-directory/selection-store.js";
import { readLibraryIdentity } from "../../server/data-directory/library-stamp.js";
import { OVERRIDE_ENV_VARIABLE, type RemoveUserEnvVariable } from "../../server/data-directory/override-removal.js";
import type { CapabilityOverrideSource } from "./data-directory-capability.js";

/** What the wiring supplies (the operations deps' own discipline). */
export interface DataDirectoryOverrideRemovalDeps {
	/** The install's selection record — REQUIRED: the composition supplies
	 *  it on every managed channel, and a missing one is a wiring bug. */
	readonly settingsFile: string;
	/** The booted root — the override's root the record is anchored to. */
	readonly activeRoot: string;
	/** The override's provenance, boot-primed (override-provenance.ts) —
	 *  the ONE answer for this process, the capability arm's own source. */
	readonly overrideSource: () => CapabilityOverrideSource | null;
	/** The USER-level environment removal seam — production binds the ONE
	 *  real mechanism; a test injects a fake that records its calls. */
	readonly removeUserEnvVariable: RemoveUserEnvVariable;
}

/** The removal over the injected seams (see the module header for the
 *  order — it is the requirement, not a suggestion). */
export async function removeOverrideVariable(
	_request: DataDirectoryRemoveOverrideRequest,
	deps: DataDirectoryOverrideRemovalDeps,
): Promise<DataDirectoryRemoveOverrideAnswer> {
	const source = deps.overrideSource();
	if (source === "machine-env") {
		// Step 1: the machine-level variable is refused BY NAME before
		// anything is written — never touched.
		return { status: "refused", refusal: { code: "override_machine_env" } };
	}
	if (source !== "user-env") {
		throw validation("the remove-override action answers only a user-level override provenance", { source: source ?? "none" });
	}
	// Step 2: record first — the connect flow's own anchor order, the
	// identity read from the library's stamp (reused where its stamp
	// stands, the mint where none).
	const identityRead = await readLibraryIdentity(deps.activeRoot);
	if (identityRead.status === "newer-unreadable") {
		return { status: "refused", refusal: { code: "newer_stamp_unreadable" } };
	}
	const identity = identityRead.status === "reusable" ? identityForLibraryToken(identityRead.libraryToken) : mintLibraryIdentity();
	const anchor = await anchorRecordToBootedRoot(deps.settingsFile, {
		dataDir: deps.activeRoot,
		identity,
		mintedToken: identityRead.status === "reusable" ? null : identity.libraryToken,
	});
	if (anchor.state === "untouched") {
		// The record's refusal IS the answer — the variable stays (the
		// record family's existing code, the staging-conflict precedent).
		return { status: "refused", refusal: { code: "folder_unwritable", path: deps.settingsFile } };
	}
	// Step 3: only now the variable leaves the USER-level environment.
	await deps.removeUserEnvVariable(OVERRIDE_ENV_VARIABLE);
	// Step 4: the acceptance IS the fact — the root the record names now.
	return { status: "accepted", recordedLocation: anchor.record.activeLocation };
}
