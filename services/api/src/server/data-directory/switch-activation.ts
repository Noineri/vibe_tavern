/**
 * The switch's boot-side services (DS-8 of the data-directory switch plan)
 * — the apply a restart runs, and the recovery services that answer the
 * states around it. The unit's required result: "Switch on restart or
 * recover without losing either library."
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
 * Facts and stable reason codes only — never a sentence (the boot's
 * refusal precedent; the interface's sentences are agreed with the owner
 * before wave 4).
 */

import { resolve } from "node:path";
import { isPublishedCopyPhase, readCopyJournal, releaseCopyOperation } from "../../domain/data-directory/copy-journal.js";
import {
	applyPendingChoice,
	identityForLibraryToken,
	type LocationSelectionRecord,
} from "./selection-store.js";
import { readLibraryStamp } from "./library-stamp.js";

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
