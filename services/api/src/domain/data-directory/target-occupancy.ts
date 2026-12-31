/**
 * The ONE occupied-target read (DS-7b) — the publication's own guard,
 * shared by the copy operation's early refusal, the portable composition's
 * entry refusal, and both publications. A target that exists and holds
 * entries is OCCUPIED and is never replaced; an empty one is the preview's
 * ordinary answer the publication clears for the rename; an absent one is
 * simply created. The refusal's wording lives HERE once — every
 * `target_occupied` answer of the family carries the same spelling (the
 * plan's line: one spelling of the refusal), so a wording change follows
 * in one place and no second derivation can drift.
 */

import { readdir, stat } from "node:fs/promises";

/** What the target's own directory answers: absent, empty, or occupied by
 *  foreign contents (the entry count is the refusal's fact). A stat that
 *  fails with anything but ENOENT is a volume fact the caller's own error
 *  path owns — thrown, never guessed into a family. */
export type TargetOccupancy =
	| { readonly kind: "absent" }
	| { readonly kind: "empty" }
	| { readonly kind: "not_directory" }
	| { readonly kind: "occupied"; readonly entryCount: number };

/** Read the target's occupancy — the same stat-then-readdir the
 *  publications have always answered by, extracted so the early refusals
 *  (DS-7b) run the publication's own check rather than a second spelling
 *  of it. */
export async function readTargetOccupancy(target: string): Promise<TargetOccupancy> {
	const exists = await stat(target).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return false;
			throw error;
		},
	);
	if (!exists) return { kind: "absent" };
	try {
		const entries = await readdir(target);
		return entries.length === 0 ? { kind: "empty" } : { kind: "occupied", entryCount: entries.length };
	} catch (error) {
		// The previewed directory may have been replaced by a file, even
		// between stat and readdir. Other errors remain the caller's facts.
		if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return { kind: "not_directory" };
		throw error;
	}
}

/** The occupied refusal's detail — the publication's own sentence, ONE
 *  spelling (DS-7b): every `target_occupied` refusal of the family answers
 *  through this builder, never an inline second copy. */
export function targetOccupiedDetail(entryCount: number): string {
	return `the target holds ${entryCount} entr${entryCount === 1 ? "y" : "ies"} that are not this operation's — never replaced`;
}

/** A non-directory target is foreign content, never replaced. */
export const TARGET_NOT_DIRECTORY_DETAIL = "the target is no longer a directory — choose a folder and preview it again";

/** The publication rename's window refusal — the race's answer (the
 *  rename's own EEXIST/ENOTEMPTY family), the same refusal's other arm. */
export function publicationRenameOccupiedDetail(code: string): string {
	return `the publication rename refused to replace the target (${code}) — foreign contents are never overwritten`;
}
