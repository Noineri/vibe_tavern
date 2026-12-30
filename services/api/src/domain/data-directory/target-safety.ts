/**
 * The target-safety table — the PURE half of the DS-5 preview
 * (DATA_DIRECTORY_SWITCH_PLAN, "Normalize real paths, case, aliases and
 * existing ancestors; reject self-copy, nesting in either direction, link
 * escapes, application payload/rollback directories, in-use roots"): the
 * comparisons that decide whether a candidate target may be published
 * into AT ALL, decided over facts the filesystem walk has already
 * resolved (target-inspection.ts owns the walk and supplies every input —
 * real paths, the link verdict, the normalized known roots), so the whole
 * table runs on any host with no filesystem in it, exactly as the
 * location policy is pure in its inputs (location-policy.ts).
 *
 * What is compared, and why each family is a refusal:
 *   - `self_copy` — the target IS the active library root (the copy
 *     flow's own source, whatever spelling or alias reached it): the
 *     copy would read and write the same tree.
 *   - `nested` — the target and the active root nest in either
 *     direction: a target inside the source makes the copy read itself
 *     into itself, a target around it publishes the running library's
 *     parent as the new root.
 *   - `in_use` — the target is another root the caller knows is in use
 *     or staged (the selection record's pending and previous locations):
 *     the plan forbids two writers on one library, and a staged location
 *     belongs to the operation that staged it. By EQUALITY only — the
 *     nesting rule is the copy source's; the staged roots are libraries,
 *     not parents.
 *   - `application_rollback_directory` / `application_directory` — the
 *     target is at or inside one of the updater's rollback directories
 *     (update-rollback-names.ts, the ONE list), or at/inside the
 *     distribution's own program directory. The one sanctioned
 *     exception is the distribution's own `data/` child — exactly that
 *     child, never deeper (the plan's "the one sanctioned adjacent root");
 *     deeper would nest the library under the name the updater owns.
 *   - `link_escape` — the target's existing chain contains a symbolic
 *     link or junction: the recorded active location must BE a real path
 *     (the selection record persists it absolute; a link's destination
 *     can change under it), so a link-mediated target is refused however
 *     safe its real end looks — the same distrust prior-installs.ts
 *     applies to a symlinked folder ("a removal must never follow"; a
 *     switch must never follow either).
 *
 * ORDER, when several families hold at once: the honest primary first.
 * The comparisons run on the REAL resolved path, so a link cannot
 * disguise an unsafe root — a junction spelled under the USB drive but
 * really the active library answers `self_copy` (WHICH library it is),
 * not `link_escape` (how it got there); the link verdict is the residual
 * refusal for a link whose real end is otherwise safe. The rollback
 * verdict answers before the payload verdict (the more specific name
 * inside the program directory).
 *
 * Facts and stable reason codes only — no sentence the user reads; the
 * interface's texts are agreed with the owner before wave 4 (the boot's
 * refusal precedent, boot-resolution.ts). The `detail` lines are
 * developer-facing fact lines, never interface copy.
 */

import { join, resolve, sep } from "node:path";
import { OLD_BACKUP_PREFIX, ROLLBACK_DIR_NAMES } from "../update/update-rollback-names.js";

/** The one sanctioned adjacent root's name — the distribution's own
 *  `data/` child, the same literal the location policy resolves for the
 *  ZIP channel's default (location-policy.ts channelDefaultDataDir) and
 *  the updater's PROTECTED_NAMES protect: a probe literal, not a second
 *  path derivation. */
const SANCTIONED_ADJACENT_NAME = "data";

/** Why a candidate target is refused — stable codes; wave 4 maps each to
 *  the owner-agreed sentence. */
export type UnsafeTargetReason =
	| "self_copy"
	| "nested"
	| "in_use"
	| "application_rollback_directory"
	| "application_directory"
	| "link_escape";

/** Which way the active root and the target nest. */
export type NestingDirection = "target-inside-root" | "root-inside-target";

/** The refusal's facts: the reason, the developer-facing fact line, and
 *  the family's own payload (the nesting direction). */
export interface UnsafeTargetVerdict {
	readonly safe: false;
	readonly reason: UnsafeTargetReason;
	readonly detail: string;
	readonly direction?: NestingDirection;
}

export type TargetSafetyVerdict = { readonly safe: true } | UnsafeTargetVerdict;

/** The pure table's inputs — every path already normalized by the walk
 *  (target-inspection.ts), the case verdict supplied by the caller from
 *  the ONE platform derivation (backup-service.ts
 *  FILESYSTEM_IS_CASE_INSENSITIVE), so the table is testable on any host. */
export interface TargetSafetyFacts {
	/** Whether the host filesystem folds case in path comparisons. */
	readonly caseInsensitive: boolean;
	/** The target's REAL resolved absolute path. */
	readonly target: string;
	/** The target's existing chain contains a symbolic link or junction
	 *  (the walk's lstat verdict). */
	readonly linkMediated: boolean;
	/** This process's active library root — the copy flow's source,
	 *  always in use. */
	readonly activeRoot: string;
	/** Other roots the caller knows are in use or staged (the selection
	 *  record's pending and previous locations). Equality only. */
	readonly inUseRoots?: readonly string[];
	/** The distribution's own program directory, when the caller knows
	 *  one — absent for launch modes with no program directory. */
	readonly programDir?: string;
}

function folded(path: string, caseInsensitive: boolean): string {
	return caseInsensitive ? path.toLowerCase() : path;
}

/** One location as the comparisons see it: resolve-normalized, case-folded
 *  for the comparison itself (the fold is the INPUT's verdict, exactly as
 *  the location policy takes its platform). Exported for the copy
 *  operation's admission guard — the SAME comparison decides whether the
 *  operation's target and its inspection's spelled target are one folder's
 *  two spellings (copy-operation.ts); a second comparison there would be a
 *  copy of this knowledge, free to drift from it. */
export function sameLocation(left: string, right: string, caseInsensitive: boolean): boolean {
	return folded(resolve(left), caseInsensitive) === folded(resolve(right), caseInsensitive);
}

/** parent contains child (both absolute, neither required to exist). The
 *  separator is the platform's own (`sep`) — resolve() has already
 *  normalized both spellings to it. */
function containsLocation(parent: string, child: string, caseInsensitive: boolean): boolean {
	const foldedParent = folded(resolve(parent), caseInsensitive);
	const foldedChild = folded(resolve(child), caseInsensitive);
	const withSeparator = foldedParent.endsWith(sep) ? foldedParent : `${foldedParent}${sep}`;
	return foldedChild.startsWith(withSeparator);
}

/** Split an absolute path into its components (the drive or root included,
 *  as one component) — component-wise comparisons, never prefix slices:
 *  `C:\lib` must not contain `C:\library`. */
function pathComponents(path: string): string[] {
	return resolve(path).split(/[\\/]+/).filter((component) => component.length > 0);
}

/** The target's components below the program directory, when it is at or
 *  inside one (an empty array when it IS the program directory): `null`
 *  when the target is not at or inside the program directory. */
function componentsBelowProgramDir(target: string, programDir: string, caseInsensitive: boolean): string[] | null {
	const targetComponents = pathComponents(target);
	const programComponents = pathComponents(programDir);
	if (targetComponents.length < programComponents.length) return null;
	for (let index = 0; index < programComponents.length; index += 1) {
		if (folded(targetComponents[index], caseInsensitive) !== folded(programComponents[index], caseInsensitive)) {
			return null;
		}
	}
	return targetComponents.slice(programComponents.length);
}

/** True when the target is exactly the distribution's own `data/` child —
 *  the one sanctioned adjacent root (the plan's line), wherever the
 *  program directory's real path sits. Also the composition's fact for
 *  the answer's `sanctionedAdjacentRoot` field. */
export function isSanctionedAdjacentDataRoot(target: string, programDir: string, caseInsensitive: boolean): boolean {
	const components = componentsBelowProgramDir(target, programDir, caseInsensitive);
	return components !== null && components.length === 1 && folded(components[0], caseInsensitive) === SANCTIONED_ADJACENT_NAME;
}

/** A rollback directory's name — the ONE list (update-rollback-names.ts):
 *  `.old`, `.next`, `.update-pending`, and every `.old-<epoch>` backup
 *  through the prefix. Read here, never re-spelled. */
function isRollbackComponent(component: string, caseInsensitive: boolean): boolean {
	const foldedComponent = folded(component, caseInsensitive);
	const rollbackNames = ROLLBACK_DIR_NAMES.map((name) => folded(name, caseInsensitive));
	return (
		rollbackNames.includes(foldedComponent)
		|| foldedComponent.startsWith(folded(OLD_BACKUP_PREFIX, caseInsensitive))
	);
}

/**
 * Decide whether a candidate target is safe to publish into — pure: no
 * filesystem access, every input a fact the walk resolved. See the module
 * header for the families, their refusals' reasons, and the order the
 * honest primary answers in.
 */
export function decideTargetSafety(facts: TargetSafetyFacts): TargetSafetyVerdict {
	const target = resolve(facts.target);
	const activeRoot = resolve(facts.activeRoot);
	const caseInsensitive = facts.caseInsensitive;

	// 1. Self-copy — the active root itself, whatever spelling reached it.
	if (sameLocation(target, activeRoot, caseInsensitive)) {
		return {
			safe: false,
			reason: "self_copy",
			detail: `the target is this install's active library root (${activeRoot})`,
		};
	}

	// 2. Nesting in either direction — the copy source's family.
	if (containsLocation(activeRoot, target, caseInsensitive)) {
		return { safe: false, reason: "nested", direction: "target-inside-root", detail: `the target is inside the active library root (${activeRoot})` };
	}
	if (containsLocation(target, activeRoot, caseInsensitive)) {
		return { safe: false, reason: "nested", direction: "root-inside-target", detail: `the active library root (${activeRoot}) is inside the target` };
	}

	// 3. In-use roots — the other libraries this machine's install uses or
	//    has staged. Equality only (see the module header for the line).
	for (const inUse of facts.inUseRoots ?? []) {
		if (sameLocation(target, inUse, caseInsensitive)) {
			return { safe: false, reason: "in_use", detail: `the target is a location this install already uses or has staged (${resolve(inUse)})` };
		}
	}

	// 4. The application families — only where the caller knows a program
	//    directory. Rollback first (the more specific name inside it).
	if (facts.programDir !== undefined) {
		const programDir = resolve(facts.programDir);
		const components = componentsBelowProgramDir(target, programDir, caseInsensitive);
		if (components !== null) {
			if (components.length > 0 && isRollbackComponent(components[0], caseInsensitive)) {
				return {
					safe: false,
					reason: "application_rollback_directory",
					detail: `the target is at or inside an update rollback directory (${join(programDir, components[0])})`,
				};
			}
			if (!isSanctionedAdjacentDataRoot(target, programDir, caseInsensitive)) {
				return {
					safe: false,
					reason: "application_directory",
					detail: `the target is at or inside the distribution's own directory (${programDir}); the one sanctioned adjacent root is its ${SANCTIONED_ADJACENT_NAME}/ child`,
				};
			}
		}
	}

	// 5. Link escape — the residual refusal: everything above ran on the
	//    REAL path, so a link that disguised an unsafe root has already
	//    answered; what remains is a link whose real end is otherwise safe,
	//    and a switch must never record a link-mediated location.
	if (facts.linkMediated) {
		return {
			safe: false,
			reason: "link_escape",
			detail: `the target's own chain is a symbolic link or junction; the real location (${target}) must be selected directly`,
		};
	}

	return { safe: true };
}
