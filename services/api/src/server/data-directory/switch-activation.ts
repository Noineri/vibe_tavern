/**
 * The switch's services (DS-8 of the data-directory switch plan) — the
 * apply a restart runs, the staging-side re-anchor a copy runs before it
 * stages, and the recovery services that answer the states around them.
 * The unit's required result: "Switch on restart or recover without
 * losing either library."
 *
 * THE APPLY (`applyPendingBootSwitch`): the pending choice a copy staged
 * (DS-7's `stagePendingChoice` — the plan's "persist a pending selection
 * tied to the verified target") becomes the active location ONLY through
 * this operation-scoped apply at the next boot, never on read
 * (selection-store.ts's contract). The tie to the verified target is the
 * copy journal DS-7 left beside it (copy-journal.ts — "the resume is the
 * restart recovery's"): the journal must name THIS operation and sit at or
 * past the publication boundary, and the library standing at the target
 * must carry the token the journal recorded as published — a restart
 * retries the same operation without copying twice, a target that changed
 * after its verification never activates, and a partially migrated target
 * is never discarded (the not-applied answer leaves the record, the pending
 * choice and the journal exactly as they stand, so a later restart — or
 * the copy's own resume — reads the same facts again).
 *
 * The connect-existing flow has no journal at its target (the plan's step
 * names it beside copy-and-switch): its staging is a later unit's route;
 * the boot side accepts a journal-less pending whose target is a standing
 * stamped library — never an empty or foreign folder — and the identity
 * it records is the target's own stamp token (the stable-ID contract:
 * the confirming operation reads the library's stamp and reuses its
 * token).
 *
 * The apply runs behind the override check boot-resolution.ts already
 * makes: while `VIBE_TAVERN_DATA_DIR` is set the boot opens the override's
 * root and the pending choice is neither applied nor cancelled (the
 * owner's agreement of 2026-12-25 — automation relies on the variable, and
 * the interface explains the waiting switch in wave 4).
 *
 * THE RE-ANCHOR (`anchorRecordToBootedRoot`): the staging-side half of the
 * same agreement — before a pending choice is staged (a copy may stage one
 * while the variable is set), the record's active location must be the
 * booted root, so that removing the variable later opens the same library,
 * never a change of it by surprise. The copy operation calls it in its
 * same-PC tail.
 *
 * THE RECOVERY SERVICES (`returnToPreviousWorkingLocation`,
 * `cancelPendingSwitch`): the plan's step — "Offer retry, locate the same
 * library, or explicit return to the last working location; check identity
 * before returning and never discard a partially migrated target." The
 * retry is the recovery app's own button; locating is a later unit's
 * dialog; the return and the cancellation are here — the return
 * identity-checked against the previous location's stamp, the
 * cancellation operation-scoped and releasing only the operation's own
 * directory beside the target.
 *
 * Facts and stable reason codes only — never a sentence (the boot's
 * refusal precedent; the interface's sentences are agreed with the owner
 * before wave 4).
 */

import { resolve } from "node:path";
import { isPublishedCopyPhase, readCopyJournal, releaseCopyOperation } from "../../domain/data-directory/copy-journal.js";
import {
	LOCATION_SELECTION_FORMAT_VERSION,
	applyPendingChoice,
	identityForLibraryToken,
	readLocationSelection,
	writeLocationSelection,
	cancelPendingChoice,
	returnToPreviousLocation,
	type LocationSelectionRecord,
} from "./selection-store.js";
import { getCurrentVersion } from "../updater.js";
import { readLibraryStamp, writeLibraryStamp } from "./library-stamp.js";

/** Why a pending choice did not activate — stable codes; the pending stays
 *  for a later restart, and wave 4 maps each to the owner-agreed sentence.
 *  A code without an agreed sentence goes to the supervisor at the
 *  station. */
export type PendingSwitchRefusal =
	| "journal_unreadable"
	| "journal_foreign_operation"
	| "journal_unpublished"
	| "target_stamp_missing"
	| "target_stamp_mismatch";

/** The apply's answer for one boot: applied, or not applied with its
 *  stable reason. The target and the operation ID ride along — the boot
 *  log's facts. */
export type PendingSwitchApply =
	| { readonly state: "applied"; readonly operationId: string; readonly target: string }
	| {
			readonly state: "not-applied";
			readonly operationId: string;
			readonly target: string;
			readonly refusalReason: PendingSwitchRefusal;
	  };

export interface PendingSwitchOutcome {
	/** The record the boot continues from: the applied record when the
	 *  switch landed, the input record untouched when it did not. */
	readonly record: LocationSelectionRecord;
	/** Null when the record carried no pending choice — nothing to do. */
	readonly apply: PendingSwitchApply | null;
}

function notApplied(operationId: string, target: string, refusalReason: PendingSwitchRefusal): PendingSwitchApply {
	return { state: "not-applied", operationId, target, refusalReason };
}

/**
 * Apply the record's pending choice at a boot — the switch itself. The old
 * selection is never lost: the store's own transition moves it into the
 * previous working location WITH its identity (selection-store.ts
 * `applyPendingChoice`), so a later return to it can be identity-checked
 * first. The applied switch's operation directory is released (the
 * journal's purpose is served — the published library stands on its own);
 * a release that cannot run now is litter named by its journal and never
 * fails the applied switch.
 */
export async function applyPendingBootSwitch(
	settingsFile: string,
	record: LocationSelectionRecord,
): Promise<PendingSwitchOutcome> {
	const pending = record.pendingChoice;
	if (pending === null) return { record, apply: null };
	const target = resolve(pending.location);
	const operationId = pending.operationId;

	const journal = await readCopyJournal(target);
	if (journal.status === "rejected") {
		// Never overwritten, never followed — the reservation's own
		// contract for a journal this build cannot identify.
		return { record, apply: notApplied(operationId, target, "journal_unreadable") };
	}
	if (journal.status === "ok" && journal.journal.operationId !== operationId) {
		// Another operation's — or another install's — material at the
		// target; the pending is never followed across operations.
		return { record, apply: notApplied(operationId, target, "journal_foreign_operation") };
	}
	if (journal.status === "ok" && !isPublishedCopyPhase(journal.journal.phase)) {
		// The copy was interrupted before its publication boundary — the
		// restart recovery for an in-flight copy is the operation's own
		// resume, never an activation over a half-staged tree.
		return { record, apply: notApplied(operationId, target, "journal_unpublished") };
	}
	if (journal.status === "ok" && journal.journal.libraryToken === undefined) {
		// A published journal always records its published token
		// (copy-operation.ts's publication boundary); one without it is not
		// this build's published fact — never a blind activation.
		return { record, apply: notApplied(operationId, target, "target_stamp_missing") };
	}

	// The library standing at the target — the strict reader (the
	// comparison this apply makes): its token must be the token the
	// journal recorded as published, else the target changed after its
	// verification and the switch must not move the install onto it.
	const stamp = await readLibraryStamp(target);
	if (stamp === null) return { record, apply: notApplied(operationId, target, "target_stamp_missing") };
	if (journal.status === "ok" && stamp.libraryToken !== journal.journal.libraryToken) {
		return { record, apply: notApplied(operationId, target, "target_stamp_mismatch") };
	}

	const applied = await applyPendingChoice(settingsFile, {
		operationId,
		confirmedIdentity: identityForLibraryToken(stamp.libraryToken),
	});

	// The resume's sweep: the journal beside the applied target is this
	// operation's own material and its purpose is served — release it
	// whole. Never a failure of the applied switch (copy-operation.ts's
	// own release belt): litter that cannot be removed now stays named by
	// its journal.
	if (journal.status === "ok") {
		await releaseCopyOperation(target, operationId).catch((error: unknown) => {
			console.warn(
				`[data-root] the applied switch's operation directory could not be released (${
					error instanceof Error ? error.message : String(error)
				}) — the journal names it`,
			);
		});
	}

	return { record: applied, apply: { state: "applied", operationId, target } };
}

// ─── The staging-side re-anchor (the owner's agreement of 2026-12-25) ─────────

/** Why the record was left as it stood — the facts the staging's own refusal
 *  then carries (copy-operation.ts maps the store's typed conflicts into its
 *  `staging-refused` phase). */
export type RecordAnchor =
	| { readonly state: "anchored"; readonly record: LocationSelectionRecord }
	| { readonly state: "untouched"; readonly reason: "record_rejected" | "record_in_flight" };

/**
 * Anchor the record's active location to the booted root BEFORE a pending
 * choice is staged over it (the owner's agreement of 2026-12-25, the
 * corrections' line: "a switch may be STAGED while the variable is set:
 * before `stagePendingChoice` runs then, the record's active location must
 * be the override's root — confirmed from the library's stamp when the
 * record is missing or names another location — so that removing the
 * variable later never changes the library by surprise").
 *
 * The identity is the CALLER's verified fact — the copy operation's own read
 * of the source library's stamp (reused where one stands, the operation's
 * mint where none); the mint case stamps the SOURCE with the same token, so
 * the anchored identity verifies at every later check (the confirmation
 * contract: mint and stamp where the library has none). A REJECTED record is
 * never overwritten (the recovery UI owns the repair); an IN-FLIGHT record
 * stays the first-use transaction's (the staging refuses `not_initialized`
 * and carries the fact). The displaced active location moves into the
 * previous working location WITH its identity — a later return to it is
 * identity-checked first (below).
 */
export async function anchorRecordToBootedRoot(
	settingsFile: string,
	input: {
		/** The booted root — the copy's source, the root the boot opened. */
		readonly dataDir: string;
		/** The source library's confirmed identity (the caller's verified
		 *  fact — read from its stamp, or the operation's mint). */
		readonly identity: { readonly libraryToken: string; readonly confirmedAt: string };
		/** The operation's minted token when the source library had NO stamp
		 *  — the source is stamped with it here; null when the source's own
		 *  stamp stood. */
		readonly mintedToken: string | null;
	},
): Promise<RecordAnchor> {
	const read = await readLocationSelection(settingsFile);
	if (read.status === "rejected") return { state: "untouched", reason: "record_rejected" };
	if (read.status === "ok" && !read.record.completedInitialization) {
		return { state: "untouched", reason: "record_in_flight" };
	}
	const bootedRoot = resolve(input.dataDir);
	if (read.status === "ok" && read.record.activeLocation === bootedRoot) {
		// Already anchored — the ordinary same-PC boot (the record came FROM
		// the boot's own resolution). Never a guess, never a rewrite.
		return { state: "anchored", record: read.record };
	}
	// The record is missing, or an established record names another location
	// (the boot ran under an environment override): anchor it to the booted
	// root. The mint case stamps the source so the anchored identity verifies
	// — and names this build's version (DS-3b): the mint is a write.
	if (input.mintedToken !== null) {
		await writeLibraryStamp(input.dataDir, input.mintedToken, getCurrentVersion());
	}
	const record: LocationSelectionRecord = {
		formatVersion: LOCATION_SELECTION_FORMAT_VERSION,
		activeLocation: bootedRoot,
		activeIdentity: input.identity,
		pendingChoice: read.status === "ok" ? read.record.pendingChoice : null,
		previousWorkingLocation:
			read.status === "ok"
				? { location: read.record.activeLocation, identity: read.record.activeIdentity }
				: null,
		completedInitialization: true,
	};
	await writeLocationSelection(settingsFile, record);
	return { state: "anchored", record };
}

// ─── The recovery services the states offer (the plan's step) ─────────────────

/** Why a return to the previous working location was refused — stable codes;
 *  wave 4 maps each to the owner-agreed sentence. */
export type ReturnRefusal =
	| "record_missing"
	| "record_rejected"
	| "no_previous_location"
	| "previous_library_missing"
	| "previous_identity_mismatch";

/** The return's answer: returned, or refused with its stable reason and the
 *  location the refusal is about. */
export type ReturnOutcome =
	| { readonly status: "returned"; readonly record: LocationSelectionRecord; readonly location: string }
	| { readonly status: "refused"; readonly reason: ReturnRefusal; readonly location: string };

/**
 * Return to the last working location — the plan's step: "explicit return
 * to the last working location; check identity before returning". The
 * identity check re-reads the PREVIOUS library's stamp and compares it with
 * the identity the record carried for that location (selection-store's
 * contract: the previous working location travels WITH its identity for
 * exactly this check) — a missing library or a different volume under the
 * same path refuses, never a silent return onto another library's content.
 * The location being left moves into the previous slot with its own
 * identity (the store's own transition), so a later return back is checked
 * the same way.
 */
export async function returnToPreviousWorkingLocation(settingsFile: string): Promise<ReturnOutcome> {
	const read = await readLocationSelection(settingsFile);
	if (read.status === "missing") {
		return { status: "refused", reason: "record_missing", location: "" };
	}
	if (read.status === "rejected") {
		return { status: "refused", reason: "record_rejected", location: "" };
	}
	const previous = read.record.previousWorkingLocation;
	if (previous === null) {
		return { status: "refused", reason: "no_previous_location", location: read.record.activeLocation };
	}
	const stamp = await readLibraryStamp(previous.location);
	if (stamp === null) {
		return { status: "refused", reason: "previous_library_missing", location: previous.location };
	}
	if (stamp.libraryToken !== previous.identity.libraryToken) {
		return { status: "refused", reason: "previous_identity_mismatch", location: previous.location };
	}
	const record = await returnToPreviousLocation(settingsFile);
	return { status: "returned", record, location: previous.location };
}

/** Why a pending switch's cancellation was refused — the store's own
 *  operation-scoping codes. */
export type CancelSwitchRefusal =
	| "record_missing"
	| "record_rejected"
	| "no_pending_choice"
	| "operation_id_mismatch";

/** The cancellation's answer: cancelled (the pending removed, the operation
 *  directory beside the target released), or refused with its stable
 *  reason. */
export type CancelSwitchOutcome =
	| { readonly status: "cancelled"; readonly record: LocationSelectionRecord; readonly target: string }
	| { readonly status: "refused"; readonly reason: CancelSwitchRefusal };

/**
 * Cancel a staged switch — operation-scoped exactly like the store's own
 * transition (only the operation that staged the choice cancels it), plus
 * the release of the operation directory beside the target: its journal
 * named a switch that will never apply, and the staging inside it is
 * positively identified operation-owned material (the copy operation's own
 * cancel cleans the same). The TARGET itself is never touched — a
 * published library stands as the user's folder whatever the switch did.
 */
export async function cancelPendingSwitch(
	settingsFile: string,
	operationId: string,
): Promise<CancelSwitchOutcome> {
	const read = await readLocationSelection(settingsFile);
	if (read.status === "missing") return { status: "refused", reason: "record_missing" };
	if (read.status === "rejected") return { status: "refused", reason: "record_rejected" };
	const pending = read.record.pendingChoice;
	if (pending === null) return { status: "refused", reason: "no_pending_choice" };
	if (pending.operationId !== operationId) return { status: "refused", reason: "operation_id_mismatch" };
	const record = await cancelPendingChoice(settingsFile, operationId);
	// The journal's purpose died with the pending: release the operation
	// directory beside the target (never the target itself), and never fail
	// the cancellation over a release that cannot run now — the journal
	// names the litter until a later attempt.
	await releaseCopyOperation(pending.location, operationId).catch((error: unknown) => {
		console.warn(
			`[data-root] the cancelled switch's operation directory could not be released (${
				error instanceof Error ? error.message : String(error)
			}) — the journal names it`,
		);
	});
	return { status: "cancelled", record, target: pending.location };
}
