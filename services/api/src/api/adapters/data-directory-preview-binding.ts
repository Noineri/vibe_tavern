import { randomUUID } from "node:crypto";
import type { DataDirectoryInspectAction } from "@vibe-tavern/api-contracts";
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

/** What one preview id binds: the action it was minted for and the
 *  inspected target's baseline facts, copied AT MINT — the binding keeps
 *  what was inspected, immune to later mutations of the caller's object. */
export interface DataDirectoryPreviewBinding {
	readonly action: DataDirectoryInspectAction;
	readonly facts: InspectedTargetFacts;
}

const bindings = new Map<string, DataDirectoryPreviewBinding>();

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

/** Mint the opaque preview id for one inspected target: binds the action
 *  and the baseline facts server-side and returns the id the inspect
 *  answer carries. The previous bindings stay — a user may inspect two
 *  candidates before confirming one, and each confirm resolves through
 *  its own id. */
export function mintPreviewBinding(action: DataDirectoryInspectAction, facts: InspectedTargetFacts): string {
	const previewId = randomUUID();
	bindings.set(previewId, { action, facts: copyFacts(facts) });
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
