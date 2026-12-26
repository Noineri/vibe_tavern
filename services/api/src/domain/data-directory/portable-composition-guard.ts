/**
 * The portable composition's process guard (DS-10 of the data-directory
 * switch plan) — the ONE per-process slot every composition movement claims
 * while it runs (portable-package.ts's program staging and publication,
 * portable-package-data.ts's library half), and the ONE answer the reverse
 * direction reads: a library copy operation (copy-operation.ts) refuses to
 * start beside an active composition. The frame is whole in both
 * directions — the composition's movements refuse beside a running copy
 * through `getActiveCopyOperation`; the copy refuses beside a running
 * composition through `getActivePortableComposition` here.
 *
 * WHY A LEAF MODULE: the guard was born inside portable-package.ts, which
 * the copy operation already imports (`COPY_IN_PROGRESS`,
 * `getActiveCopyOperation`) — importing the guard back from it would close
 * a module cycle, so the guard is re-homed to this leaf both sides read,
 * and portable-package.ts re-exports it so the family's consumers keep
 * their one import site.
 *
 * The slot is PROCESS state, never the composition's durable state: the
 * held journal beside the target is what survives a crash and names the
 * operation for the recovery; this guard only makes two movements of one
 * process impossible. The admission check and the claim are the caller's
 * own same-tick block (no await between them), exactly the way every
 * movement does it — the claim, never a lock, is what a second movement in
 * the same tick deterministically finds.
 */

interface ActivePortableComposition {
	readonly operationId: string;
	readonly target: string;
}

let activeComposition: ActivePortableComposition | null = null;

/** What the movements and the reverse direction read: the running
 *  movement's operation and target, or null when none is active. The copy
 *  operation's admission (copy-operation.ts) reads this answer beside its
 *  own — the composition frame's completion. */
export function getActivePortableComposition(): { readonly operationId: string; readonly target: string } | null {
	return activeComposition === null ? null : { operationId: activeComposition.operationId, target: activeComposition.target };
}

/** Test seam — the guard is process-global on purpose, so every test file
 *  that runs a movement resets it in `afterAll` (the copy operation's own
 *  discipline). */
export function __resetPortableCompositionForTests(): void {
	activeComposition = null;
}

/** Every movement claims the SAME process slot through this pair — ONE
 *  composition at a time in the process across every movement, never a
 *  second guard beside the copy operation's own. The admission check and
 *  the claim are the caller's own same-tick block (no await between them),
 *  exactly the way each movement's admission does it. */
export function beginPortableCompositionMovement(operationId: string, target: string): void {
	activeComposition = { operationId, target };
}

/** Release the slot — the movement's finally tail, refusal and answer
 *  alike; the composition's durable state is the held journal, never the
 *  process. */
export function endPortableCompositionMovement(): void {
	activeComposition = null;
}
