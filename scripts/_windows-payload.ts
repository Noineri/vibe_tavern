/**
 * The Windows payload's ONE composition and verification seam (DS-9 of the
 * data-directory switch plan, part 2) — what both Windows build scripts
 * (`scripts/build-windows-dist.ts`, `scripts/build-standalone.ts`) consume
 * so neither holds a payload list of its own. The list itself lives in the
 * part-1 inventory
 * (`services/api/src/domain/data-directory/windows-payload-inventory.ts`):
 * this module derives its trees from `WINDOWS_PAYLOAD_TREES` and its
 * executable's name from `WINDOWS_EXECUTABLE_NAME`, and adds only the two
 * things the inventory does not know — where the repository composes each
 * tree from, and the loud failure a build script turns into exit 1.
 *
 * The composition is ENUMERATION-DRIVEN, never a mirror: each target is
 * exactly `join(distDir, tree)` for one enumerated tree, so nothing beside
 * the sources can ride the distribution (the plan's "never recursively
 * copy Program Files" — an installed tree sitting around a source
 * contributes nothing). The prompts tree is the shared copier's own case
 * (`_prompt-assets.ts`): flat `*.md` plus every nested prompt tree, the
 * `tokenizers/` runtime excluded to its own enumerated target — the
 * historical incident that copier exists for is a wholesale copy shipping
 * without ANY copilot prompt.
 *
 * The exclusions hold by construction on both sides: the composition
 * writes only the enumerated trees, and the verification's enumeration
 * sees only the executable and those trees — so the installer marker
 * (`.vibe-tavern-install`), the uninstaller, the updater's scratch
 * (`.old`, `.next`, `.update-pending`, `.old-<epoch>`), the host's
 * settings (`ZIP_SETTINGS_FILENAME`), the data root with the fresh-install
 * seed and every prior copy stay outside the payload whatever the tree
 * around it holds. `_windows-payload.test.ts` pins each of those names
 * planted beside a complete distribution.
 *
 * The verification is the part-1 inventory over the tree the build just
 * produced: every loader's probe must answer present — a distribution that
 * cannot run is never archived or installed. A refusal throws the
 * inventory's own typed facts (stable reason code plus each offender's
 * path and developer-facing detail); the caller's step() prints it and the
 * build exits 1.
 *
 * The sources are an argument, not a constant: the seam the tests point at
 * a disposable synthetic repository (the batch's hazard rule — a build
 * script's test never touches a real tree).
 */

import { cp } from "node:fs/promises";
import { join } from "node:path";
import { pathExists } from "./_fs.js";
import { copyPromptAssets } from "./_prompt-assets.js";
import { writeWindowsPayloadManifest } from "../services/api/src/domain/data-directory/windows-payload-manifest.js";
import {
	collectWindowsPayloadInventory,
	WINDOWS_EXECUTABLE_NAME,
	WINDOWS_PAYLOAD_TREES,
	type WindowsPayloadInventory,
	type WindowsPayloadRefusal,
} from "../services/api/src/domain/data-directory/windows-payload-inventory.js";

/** One payload tree's name — derived from the inventory's own list, so a
 *  tree added there forces every consumer to follow at compile time. */
export type WindowsPayloadTree = (typeof WINDOWS_PAYLOAD_TREES)[number];

/** Where each enumerated tree is composed from — keyed by the inventory's
 *  own tree names, one derivation. The prompts entry names the ASSETS dir
 *  (the copier reads it and excludes `tokenizers/` itself); the other
 *  three name the tree directories. */
export type WindowsPayloadSources = Readonly<Record<WindowsPayloadTree, string>>;

/** The repository's own payload sources, resolved from its root: the built
 *  frontend (`out/apps/web`, written by the build step that runs before
 *  composition in both scripts), the tokenizer runtime, the SQLite
 *  migrations and the AI assistant prompt assets. */
export function repoWindowsPayloadSources(root: string): WindowsPayloadSources {
	return {
		web: join(root, "out", "apps", "web"),
		tokenizers: join(root, "services", "api", "assets", "tokenizers"),
		drizzle: join(root, "packages", "db", "drizzle"),
		prompts: join(root, "services", "api", "assets"),
	};
}

/**
 * Compose the payload trees into a distribution directory — the one
 * composition both Windows build scripts build their distributions from.
 * Copies exactly the inventory's enumerated trees from their sources, in
 * the inventory's fixed order, and nothing else. Returns the copied
 * target paths for the caller's build log. Throws loudly when a source is
 * missing (a build step that silently produced nothing must not ship a
 * partial distribution).
 */
export async function composeWindowsPayload(distDir: string, sources: WindowsPayloadSources): Promise<string[]> {
	const copied: string[] = [];
	for (const tree of WINDOWS_PAYLOAD_TREES) {
		const source = sources[tree];
		if (!(await pathExists(source))) {
			throw new Error(`the ${tree} payload tree's source is missing: ${source}`);
		}
		const target = join(distDir, tree);
		if (tree === "prompts") {
			copied.push(...(await copyPromptAssets(source, target)));
		} else {
			await cp(source, target, { recursive: true });
			copied.push(target);
		}
	}
	return copied;
}

/** The inventory's typed refusal as one developer-facing fact line — the
 *  stable reason code plus each offender's path and detail. */
function describeWindowsPayloadRefusal(refusal: WindowsPayloadRefusal): string {
	if (refusal.reason === "unreadable_drizzle_journal") {
		return `unreadable_drizzle_journal: ${refusal.detail}`;
	}
	const offenders = refusal.offenders.map((offender) => `${offender.path} (${offender.detail})`).join("; ");
	return `${refusal.reason}: ${offenders}`;
}

/**
 * Verify a built distribution through the part-1 inventory: the tree this
 * build just produced must answer a COMPLETE runnable payload — the
 * executable (`${WINDOWS_EXECUTABLE_NAME}`) and every loader's probe — or
 * the build fails with the inventory's own facts. Files beyond the
 * enumerated trees never refuse anything (see the module header: the
 * exclusions are the enumeration's blindness).
 */
export async function verifyBuiltWindowsPayload(distDir: string): Promise<WindowsPayloadInventory> {
	const answer = await collectWindowsPayloadInventory(distDir);
	if (answer.kind === "refused") {
		throw new Error(`the built distribution refused payload verification — ${describeWindowsPayloadRefusal(answer)}`);
	}
	return answer;
}

/**
 * The build's ship step (DS-9 part 3): verify the built tree through the
 * inventory, then write the verified inventory beside the payload as the
 * shipped manifest — the ground truth the installed program is later
 * checked against (`verifyShippedWindowsPayload` in the manifest module;
 * the installer's `vibe-tavern.iss` packages the file into `{app}`). The
 * manifest sits at the distribution root, OUTSIDE the enumerated trees,
 * so it never enters the inventory it describes; writing it after the
 * verification keeps it exactly the bytes the build proved runnable.
 */
export async function verifyAndShipWindowsPayload(distDir: string): Promise<WindowsPayloadInventory> {
	const inventory = await verifyBuiltWindowsPayload(distDir);
	await writeWindowsPayloadManifest(distDir, inventory);
	return inventory;
}
