/**
 * The merge's file-only content plan (DATA_BACKUP_RESTORE_PLAN RV-9, wave 9
 * item 9) — the vocabulary and the decisions for the content a full archive
 * carries as FILES, not rows: the user themes (`themes/<id>.css`, the user
 * theme library's root) and the file-backed skill libraries, one writable
 * user root per library (the built-in skill roots live in the read-only
 * assets tree, never enter a backup, and never merge).
 *
 * Everything here is pure: the filesystem facts arrive as arguments, probed
 * by merge-file-inventory.ts (`scanMergeFileContent`) — the same split that
 * keeps the merge engine filesystem-free (the stager probes, the engine
 * decides). The engine consumes the planner's entries and re-id seeds; the
 * preview's per-root counts ride `mergeAnalysis` under the root paths; RV-10
 * turns the entries into the marker's file operations and RV-11 carries the
 * counts through the staging and the recorded result.
 *
 * The rules, per the plan's wording:
 * - classification follows the database roots' three buckets: new (only in
 *   the backup), identical (both sides, every file's bytes equal), conflict
 *   (both sides, at least one differing file — a file present on one side
 *   only IS a difference);
 * - the ONE conflict choice decides every conflict exactly as it decides a
 *   database entity's: keep-current plans nothing (the current file stays),
 *   take-backup plans the backup's files over the current name, keep-both
 *   plans the backup's copy under a fresh, collision-free id — the
 *   deterministic `-2`/`-3` suffix rule ({@link collisionResolve}, fork #2
 *   of CharacterDirectoryRegistry.collisionResolve over merge-time name
 *   sets);
 * - an arriving row that names a file neither side carries is counted and
 *   named (`missingFileItemsFromReferences`) — never a refusal (the owner's
 *   rule of 2026-12-12: nothing here blocks launching Vibe Tavern or trying
 *   to repair an install; a missing or unresolvable file is counted);
 * - references: when keep-both re-ids a skill, every ARRIVING row's
 *   reference to it follows the fresh id (the engine seeds its id map with
 *   the re-id seeds; the declared sites below are how the rewrites find the
 *   columns); the CURRENT install's rows are never rewritten — the kept
 *   skill keeps its id, so its references stay valid as they are.
 *
 * Themes carry no reference sites: no merged table names a theme id
 * (`ui_settings.theme` is a singleton column the merge never touches), so a
 * re-id'd theme needs no rewrite.
 */

import { relative as relativePath, resolve as resolvePath, sep } from "node:path";
import type { JsonReferenceSite } from "./backup-json-columns.js";
import { resolveUserSkillsRoot } from "../coauthor/skills/skill-scanner.js";
import { resolveCopilotUserSkillsRoot } from "../interactive/copilot/experience-copilot-module.js";
import { resolveScriptAgentUserSkillsRoot } from "../agent/script-agent/script-agent-module.js";
import { resolveSidechatUserSkillsRoot } from "../agent/kinds/sidechat-ooc-kind.js";

// ─── The conflict choice ─────────────────────────────────────────────────────

/**
 * The ONE conflict choice the user made for all conflicts (the plan's
 * "ask on restore" rule — one choice, per root entity and per file item).
 * Declared HERE since RV-9 (the file planner is the extracted consumer that
 * needs it without importing the engine); the engine re-exports it so every
 * existing importer keeps its path.
 */
export type MergeConflictPolicy = "keep-current" | "take-backup" | "keep-both";

export const MERGE_CONFLICT_POLICIES: readonly MergeConflictPolicy[] = [
	"keep-current",
	"take-backup",
	"keep-both",
] as const;

// ─── The supported roots ─────────────────────────────────────────────────────

export interface MergeFileRoot {
	readonly kind: "theme" | "skill";
	/**
	 * The data-dir-relative root path (forward slashes) — the preview's
	 * analysis key, the engine id map's key for this root's ids, and the
	 * inventory walk's root on both trees.
	 */
	readonly path: string;
}

/** The user theme library's root (user-theme-library.ts: `themes/<id>.css`). */
export const THEME_FILE_ROOT = "themes";

/**
 * The data-dir-relative name of one resolver's user skill root, derived at
 * load over a probe dir — the resolvers are THE source of the skill roots;
 * this is their one relative-name derivation (a new library joins by adding
 * its resolver here and the server wiring it already needs).
 */
const PROBE_DATA_DIR = resolvePath("/vibe-tavern-merge-file-roots");
const relativeRootPath = (resolver: (dataDir: string) => string): string =>
	relativePath(PROBE_DATA_DIR, resolvePath(resolver(PROBE_DATA_DIR))).split(sep).join("/");

export const COAUTHOR_SKILLS_ROOT = relativeRootPath(resolveUserSkillsRoot);
export const COPILOT_SKILLS_ROOT = relativeRootPath(resolveCopilotUserSkillsRoot);
export const SCRIPT_SKILLS_ROOT = relativeRootPath(resolveScriptAgentUserSkillsRoot);
export const SIDECHAT_SKILLS_ROOT = relativeRootPath(resolveSidechatUserSkillsRoot);

/** Every supported file-only content root, in canonical order. */
export const MERGE_FILE_ROOTS: readonly MergeFileRoot[] = [
	{ kind: "theme", path: THEME_FILE_ROOT },
	{ kind: "skill", path: COAUTHOR_SKILLS_ROOT },
	{ kind: "skill", path: COPILOT_SKILLS_ROOT },
	{ kind: "skill", path: SCRIPT_SKILLS_ROOT },
	{ kind: "skill", path: SIDECHAT_SKILLS_ROOT },
];

/**
 * The roots' data-dir-relative paths, in the same canonical order — the ONE
 * derived list every consumer that walks or gates by path reads (the
 * automatic backup's pack walk, the restore hook's scoped extras walk, the
 * `db-and-files` manifest kind's entry-scope rule); never a second mapping
 * of `MERGE_FILE_ROOTS`.
 */
export const MERGE_FILE_ROOT_PATHS: readonly string[] = MERGE_FILE_ROOTS.map((root) => root.path);

/** The kind of a supported root path, or undefined when unsupported. */
export function mergeFileRootKind(path: string): "theme" | "skill" | undefined {
	return MERGE_FILE_ROOTS.find((root) => root.path === path)?.kind;
}

// ─── The reference sites ─────────────────────────────────────────────────────

/**
 * One column whose values are ids of a file root. Declared like the BR-2
 * inventory's sites but targeting a FILE root (no DB table): the scalar ones
 * ride the engine's id-map rewrite at INSERT time (merge-apply-statements
 * indexes them beside the database pointer sites), the JSON ones ride the
 * BR-8b post-insert pass (merge-json-rewrite indexes them beside the declared
 * JSON sites) — the backing BR-8b non-entity verdicts stand (no DB table is
 * referenced); these sites are the merge-time transform the verdicts'
 * "files on disk" notes have pointed at since RV-9.
 */
export interface MergeFileReferenceSite {
	readonly table: string;
	readonly column: string;
	/** The file root path this column's ids live under. */
	readonly root: string;
	readonly note: string;
}

/** Columns that carry one skill id per row (scalar). */
export const MERGE_FILE_SCALAR_SITES: readonly MergeFileReferenceSite[] = [
	{
		table: "message_variants",
		column: "coauthor_skill_id",
		root: COAUTHOR_SKILLS_ROOT,
		note: "The Co-Author skill that generated the variant — resolved against the coauthor skill catalog at read time.",
	},
];

/** Columns that carry an array of skill ids (a JSON bare id array). */
export const MERGE_FILE_JSON_SITES: readonly MergeFileReferenceSite[] = [
	{
		table: "coauthor_modules",
		column: "skill_ids_json",
		root: COAUTHOR_SKILLS_ROOT,
		note: "The module's Co-Author skill catalog ids (coauthor-module-store parseStringArray).",
	},
	{
		table: "copilot_profiles",
		column: "skill_ids_json",
		root: COPILOT_SKILLS_ROOT,
		note: "Legacy profile skill ids (never read since PM-8) — rewritten like the live shape so a kept-both re-id never dangles a stored value.",
	},
];

// ─── The facts, the entries, the plan ────────────────────────────────────────

/** How one file-only item compares between the two trees (the probed fact). */
export type MergeFileItemFact = "missing-live" | "identical" | "differs";

/** Per root, per BACKUP-carried item id, how the two sides compare. */
export type MergeFileItemFacts = Readonly<Record<string, Readonly<Record<string, MergeFileItemFact>>>>;

/** Per root, the CURRENT install's item ids (sorted). */
export type MergeFileCurrentIds = Readonly<Record<string, readonly string[]>>;

/** One arriving file-only item the stager must place (RV-10 turns this into
 *  the marker's file operation; RV-11 counts it). Parallel in shape to the
 *  engine's media entity entries: kind, backup id, applied id, action. */
export interface MergeFilePlanEntry {
	readonly kind: "theme" | "skill";
	/** The data-dir-relative root the item lives under. */
	readonly root: string;
	/** The item's id in the BACKUP (theme file stem / skill folder name). */
	readonly backupId: string;
	/** The id the item carries after the merge (fresh when re-id'd). */
	readonly appliedId: string;
	readonly action: "insert" | "overwrite" | "reid";
}

/** One keep-both re-id the engine must seed its id map with, so arriving
 *  rows' references (the sites above) follow the fresh id. */
export interface MergeFileReidSeed {
	readonly root: string;
	readonly backupId: string;
	readonly appliedId: string;
}

export interface MergeFilePlan {
	readonly entries: readonly MergeFilePlanEntry[];
	readonly reidSeeds: readonly MergeFileReidSeed[];
}

/**
 * Collision-free id for a keep-both arrival: the candidate, suffixed `-2`,
 * `-3`, … against the taken set (case-folded — Windows paths are
 * case-insensitive, so every platform honors the stricter rule).
 *
 * fork #2 of CharacterDirectoryRegistry.collisionResolve (packages/db) —
 * the same deterministic rule, over merge-time name sets: the current
 * install's items, the backup's items, and the ids this merge already
 * assigned.
 */
export function collisionResolve(candidate: string, taken: ReadonlySet<string>): string {
	const normalize = (name: string): string => name.toLowerCase();
	if (!taken.has(normalize(candidate))) return candidate;
	let n = 2;
	while (taken.has(normalize(`${candidate}-${n}`))) n += 1;
	return `${candidate}-${n}`;
}

/**
 * The file-only content plan under the ONE conflict choice: identical items
 * plan nothing; missing-live items insert under their own id; a conflict is
 * decided by the policy — keep-current plans nothing, take-backup overwrites
 * under the same id, keep-both re-ids under a fresh, collision-free id and
 * reports the seed. Deterministic: roots in canonical order, ids sorted, so
 * a retake (RV-6) derives the same plan from the same facts.
 */
export function planMergeFileItems(
	policy: MergeConflictPolicy,
	facts: MergeFileItemFacts,
	currentIds: MergeFileCurrentIds,
): MergeFilePlan {
	const entries: MergeFilePlanEntry[] = [];
	const reidSeeds: MergeFileReidSeed[] = [];
	for (const root of MERGE_FILE_ROOTS) {
		const rootFacts = facts[root.path] ?? {};
		// The name set every fresh id resolves against: the current install's
		// items plus every backup-carried id (conservative — an id that arrives
		// under any policy occupies its name), case-folded.
		const taken = new Set<string>(
			[...(currentIds[root.path] ?? []), ...Object.keys(rootFacts)].map((id) => id.toLowerCase()),
		);
		for (const backupId of Object.keys(rootFacts).sort()) {
			const fact = rootFacts[backupId];
			if (fact === "identical") continue; // both sides agree — nothing to place
			if (fact === "missing-live") {
				entries.push({ kind: root.kind, root: root.path, backupId, appliedId: backupId, action: "insert" });
				continue;
			}
			// A conflict — the ONE choice decides it.
			if (policy === "keep-current") continue; // the current file stays; nothing arrives
			if (policy === "take-backup") {
				entries.push({ kind: root.kind, root: root.path, backupId, appliedId: backupId, action: "overwrite" });
				continue;
			}
			const appliedId = collisionResolve(backupId, taken);
			taken.add(appliedId.toLowerCase());
			entries.push({ kind: root.kind, root: root.path, backupId, appliedId, action: "reid" });
			if (appliedId !== backupId) reidSeeds.push({ root: root.path, backupId, appliedId });
		}
	}
	return { entries, reidSeeds };
}

/** One file-only reference inside an arriving row that resolves nowhere. */
export interface MergeFileMissingItem {
	readonly root: string;
	readonly id: string;
}

/**
 * The missing items behind the arriving rows' file references: a referenced
 * id is missing when it names no backup-carried file (absent from the facts)
 * AND no current file (absent from the current ids) — a reference either
 * side can satisfy resolves. Deduped per root+id (the ITEM is missing, not
 * each naming row) and sorted, so the count and its names are stable.
 */
export function missingFileItemsFromReferences(
	referencesByRoot: Readonly<Record<string, ReadonlySet<string>>>,
	facts: MergeFileItemFacts,
	currentIds: MergeFileCurrentIds,
): readonly MergeFileMissingItem[] {
	const missing: MergeFileMissingItem[] = [];
	for (const root of MERGE_FILE_ROOTS) {
		const currentSet = new Set(currentIds[root.path] ?? []);
		const referenced = referencesByRoot[root.path] ?? [];
		for (const id of [...new Set(referenced)].sort()) {
			if (facts[root.path]?.[id] !== undefined || currentSet.has(id)) continue;
			missing.push({ root: root.path, id });
		}
	}
	return missing;
}
