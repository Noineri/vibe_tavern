import { randomUUID } from "node:crypto";
import type { DataDirectoryInspectAction, DataDirectoryLeftBehindBackup } from "@vibe-tavern/api-contracts";
import type { InspectedTargetFacts } from "../../domain/data-directory/target-inspection.js";

/**
 * The preview binding — the server side of the DS-11 confirm contract
 * (DATA_DIRECTORY_SWITCH_PLAN plan line 122, the data-directory-api.ts
 * doc): the inspect answer mints an OPAQUE preview id bound to THIS action
 * and the target's baseline facts, and the confirmation takes THAT id and
 * nothing else — never a second arbitrary path. The map below is the
 * process-scoped ONE store of those bindings: a preview the wiring minted
 * lives here until its confirm consumes it, so a consumed or unknown id is
 * the named `preview_unknown` refusal and the binding's carried facts are
 * what `folder_changed` compares the fresh re-inspection against
 * (target-inspection.ts `sameTargetPreview` — the wiring owns the compare,
 * the domain owns the equality).
 *
 * Nothing here expires: the operations are process-scoped the same way
 * (the status answer's `unknown` arm), and no owner-agreed sentence names
 * a TTL. The ids are randomUUID() — unguessable, never a path or a count.
 */

/**
 * What the preview showed BESIDE the target's baseline facts — the answer
 * facts the confirmation then carries into the operation: the portable
 * clone's left-behind rows (the owner's decision of 2026-12-27 — the copy
 * proceeds without the backups the inventory cannot vouch for, and the
 * completed status names the same rows the user confirmed) and its
 * confirmed byte halves (the progress status' {bytes} total, the same
 * numbers the preview stated). The move and connect previews carry none:
 * a move takes every backup, a connect copies nothing.
 */
export interface DataDirectoryPreviewPayload {
	readonly leftBehindBackups?: readonly DataDirectoryLeftBehindBackup[];
	readonly programBytes?: number;
	readonly dataBytes?: number;
}

/** What one preview id binds: the action it was minted for, the inspected
 *  target's baseline facts and the preview's own answer facts — all copied
 *  AT MINT, immune to later mutations of the caller's objects. */
export interface DataDirectoryPreviewBinding {
	readonly action: DataDirectoryInspectAction;
	readonly facts: InspectedTargetFacts;
	readonly payload: DataDirectoryPreviewPayload;
}

const bindings = new Map<string, DataDirectoryPreviewBinding>();

/** Copy the payload — a binding is a record of the past preview, so the
 *  caller's arrays are copied row by row and the numbers taken as they
 *  stood. */
function copyPayload(payload: DataDirectoryPreviewPayload): DataDirectoryPreviewPayload {
	return {
		leftBehindBackups: payload.leftBehindBackups?.map((row) => ({ path: row.path, reason: row.reason })),
		programBytes: payload.programBytes,
		dataBytes: payload.dataBytes,
	};
}

/** Copy the baseline facts — a binding is a record of the past inspection,
 *  so the caller's object and its dbStamp are copied field by field. */
function copyFacts(facts: InspectedTargetFacts): InspectedTargetFacts {
	return {
		spelled: facts.spelled,
		real: facts.real,
		exists: facts.exists,
		topLevelEntryCount: facts.topLevelEntryCount,
		dbStamp:
			facts.dbStamp === null
				? null
				: {
						dbSize: facts.dbStamp.dbSize,
						dbModifiedMs: facts.dbStamp.dbModifiedMs,
						walSize: facts.dbStamp.walSize,
						walModifiedMs: facts.dbStamp.walModifiedMs,
					},
	};
}

/** Mint the opaque preview id for one inspected target: binds the action,
 *  the baseline facts and the preview's answer facts server-side and
 *  returns the id the inspect answer carries. The previous bindings stay —
 *  a user may inspect two candidates before confirming one, and each
 *  confirm resolves through its own id. */
export function mintPreviewBinding(action: DataDirectoryInspectAction, facts: InspectedTargetFacts, payload: DataDirectoryPreviewPayload = {}): string {
	const previewId = randomUUID();
	bindings.set(previewId, { action, facts: copyFacts(facts), payload: copyPayload(payload) });
	return previewId;
}

export type PreviewBindingConsume =
	| { readonly status: "consumed"; readonly binding: DataDirectoryPreviewBinding }
	| { readonly status: "unknown" };

/** Resolve the confirm's id and consume it — ONE confirm per preview:
 *  the second request with the same id answers `unknown` (the wiring maps
 *  it to `preview_unknown`, the malformed-confirmation refusal). The
 *  binding's facts leave with it — the stale-target compare runs on the
 *  consumer's side against this snapshot. */
export function consumePreviewBinding(previewId: string): PreviewBindingConsume {
	const binding = bindings.get(previewId);
	if (binding === undefined) return { status: "unknown" };
	bindings.delete(previewId);
	return { status: "consumed", binding };
}

/** Tests only — production never resets the process-scoped store. */
export function __resetPreviewBindingsForTests(): void {
	bindings.clear();
}
