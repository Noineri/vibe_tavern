/**
 * The verified Windows payload inventory (DS-9 of the data-directory switch
 * plan) — the ONE accounting of what a runnable Windows distribution holds
 * beside the data directory: the executable and the matching `web/`,
 * `tokenizers/`, `drizzle/` and `prompts/` trees, every runtime resource
 * the process loads at boot or on first use. Shared by the two build
 * scripts (`scripts/build-windows-dist.ts`, `scripts/build-standalone.ts`,
 * each verifying the tree it just produced) and the portable-copy service
 * (DS-10: composes the copy's program folder from exactly these entries and
 * publishes only after the composed folder answers equal).
 *
 * The inventory is an ENUMERATION, not a filter: it walks the one
 * executable and the four trees and sees nothing else — so the installer
 * marker (`.vibe-tavern-install`), the uninstaller, the updater's scratch
 * (`.old`, `.next`, `.update-pending`), the host's settings, the data root
 * with the fresh-install seed and every prior copy stay outside by
 * construction. A composition that publishes inventory entries can never
 * recursively copy a Program Files tree: what it copies is the list, never
 * a mirrored folder.
 *
 * "Matching" (the plan's word) is byte-equality against the REFERENCE
 * inventory — the actual distribution that provably runs beside this
 * build's executable. The distributions carry no readable version marker
 * today (the exe's `VIBE_TAVERN_VERSION` is baked into the binary, not on
 * disk), so the reference is the one honest ground: a target that misses a
 * reference entry is a partial installation; one whose file bytes differ
 * is a mixed-version installation (a resource pulled from another build).
 *
 * The structural probes are the loaders' own, not invented here: the
 * executable (the .iss's AppExeName, build-windows-dist.ts's finalOutfile),
 * `web/index.html` (server/standalone-paths.ts's webEnabled probe),
 * `tokenizers/claude.json` (infrastructure/ai/tokenizer-service.ts's dir
 * probe requires it), `drizzle/meta/_journal.json` plus every journal tag's
 * `.sql` (packages/db/src/db-connection.ts's walk-up probe; drizzle's
 * migrate() applies each tag), and at least one flat `.md` under `prompts/`
 * (scripts/_prompt-assets.ts's own build-abort guard).
 *
 * The answer carries facts and stable reason codes, never a sentence the
 * user reads (the copy family's precedent, copy-inventory.ts; wave 4 and
 * the build scripts own every text). `detail` lines are developer-facing.
 * Files beyond the inventory never refuse anything — a prompt edited beside
 * the executable is the loader's own live-edit feature
 * (shared/prompt-asset-loader.ts), and an extra file rides the copy's
 * destination like any other byte the caller counted.
 *
 * The only throws are the loud input validations and raw IO from a
 * distribution that changed or broke mid-read (an unaccounted tree must
 * never become an under-counted inventory); every plan-level decision is a
 * typed value.
 */

import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { validation } from "../../shared/errors.js";

/** The Windows executable's name in both distributions (the compiled
 *  standalone server; the installer ships the same name). */
export const WINDOWS_EXECUTABLE_NAME = "vibe-tavern.exe";

/** The four runtime trees, walked in this fixed order. */
export const WINDOWS_PAYLOAD_TREES = ["web", "tokenizers", "drizzle", "prompts"] as const;

/** One payload file — its `/`-joined path inside the distribution, its
 *  size and its SHA-256 (streamed, backup-validator.ts's checksum shape:
 *  the compiled exe is hundreds of MB and never read whole into memory). */
export interface WindowsPayloadEntry {
	readonly path: string;
	readonly bytes: number;
	readonly sha256: string;
}

/** One refusing entry — the path and the developer-facing fact line. */
export interface WindowsPayloadOffender {
	readonly path: string;
	readonly detail: string;
}

/** The plan's two refusal classes plus the journal's own fact, as stable
 *  reason codes. Fixed order when several hold: partial, then the journal,
 *  then mixed-version (a target must be complete before version agreement
 *  means anything). */
export type WindowsPayloadRefusal =
	| { readonly kind: "refused"; readonly reason: "partial_payload"; readonly offenders: readonly WindowsPayloadOffender[] }
	| { readonly kind: "refused"; readonly reason: "unreadable_drizzle_journal"; readonly detail: string }
	| {
			readonly kind: "refused";
			readonly reason: "mixed_version_payload";
			readonly offenders: readonly (WindowsPayloadOffender & {
				readonly expectedSha256: string;
				readonly actualSha256: string;
			})[];
	  };

/** A complete distribution's accounting — every file the four trees and
 *  the executable hold, sorted by path. */
export interface WindowsPayloadInventory {
	readonly kind: "ok";
	readonly entries: readonly WindowsPayloadEntry[];
	/** Σ entry.bytes — the fact the copy inventory's `programPayloadBytes`
	 *  input named (copy-inventory.ts): the destination's need for the
	 *  program half of a portable copy. */
	readonly totalBytes: number;
}

export type WindowsPayloadAnswer = WindowsPayloadInventory | WindowsPayloadRefusal;

/** `verifyWindowsPayloadInventory`'s success: the TARGET's own inventory
 *  (extras included — they ride the destination like any counted byte),
 *  after every reference entry answered present and byte-equal. */
export interface WindowsPayloadVerificationOk {
	readonly kind: "ok";
	readonly inventory: WindowsPayloadInventory;
}

export type WindowsPayloadVerification = WindowsPayloadVerificationOk | WindowsPayloadRefusal;

/** A distribution/program directory argument must be absolute — the loud
 *  input validation both this inventory and the shipped-manifest module
 *  (windows-payload-manifest.ts) throw. */
export function assertAbsoluteDistribution(field: string, value: string): void {
	if (value.length === 0 || !isAbsolute(value)) {
		throw validation(`the Windows payload inventory's ${field} must be an absolute path`, {
			reason: "path_not_absolute",
			field,
			value,
		});
	}
}

/** A probe must find a REGULAR file — a directory wearing the name (or a
 *  symlink to nowhere) is not a resource the process can load. */
async function probeIsFile(absolutePath: string): Promise<boolean> {
	const fileStat = await stat(absolutePath).catch(() => null);
	return fileStat !== null && fileStat.isFile();
}

// ─── The drizzle journal — the migrator's own manifest of required files ──────

type JournalRead = { readonly tags: readonly string[] } | { readonly detail: string };

/** Read the journal the way migrate() consumes it: the `entries` array,
 *  each entry's `tag` naming the `<tag>.sql` file that must sit beside it.
 *  Anything else is a journal this build's migrator cannot run on. */
function readDrizzleJournalTags(raw: string): JournalRead {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return { detail: `the journal is not valid JSON (${error instanceof Error ? error.message : String(error)})` };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { detail: "the journal is not a JSON object" };
	}
	const entries = (parsed as Record<string, unknown>)["entries"];
	if (!Array.isArray(entries)) {
		return { detail: "the journal holds no entries array" };
	}
	const tags: string[] = [];
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			return { detail: "a journal entry is not an object" };
		}
		const tag = (entry as Record<string, unknown>)["tag"];
		if (typeof tag !== "string" || tag.length === 0) {
			return { detail: "a journal entry carries no migration tag" };
		}
		tags.push(tag);
	}
	return { tags };
}

// ─── The walk ────────────────────────────────────────────────────────────────

/** Digest one payload file — streamed SHA-256, never a whole-file read. */
async function digestPayloadFile(absolutePath: string, path: string): Promise<WindowsPayloadEntry> {
	const hasher = new Bun.CryptoHasher("sha256");
	const stream = Bun.file(absolutePath).stream();
	const reader = stream.getReader();
	let bytes = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value) {
			bytes += value.byteLength;
			hasher.update(value);
		}
	}
	return { path, bytes, sha256: hasher.digest("hex") };
}

/** One tree's files, name-sorted at every level (a payload tree is built
 *  by this project's own packagers; the sort makes the inventory identical
 *  on a case-insensitive Windows checkout and a Linux CI one). Entries
 *  that are neither file nor directory never enter — the probes already
 *  guarantee the required set, and an exotic extra never refuses. */
async function walkPayloadTree(treeRoot: string, prefix: string, out: WindowsPayloadEntry[]): Promise<void> {
	const children = await readdir(treeRoot, { withFileTypes: true });
	children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const child of children) {
		const childAbs = join(treeRoot, child.name);
		if (child.isDirectory()) {
			await walkPayloadTree(childAbs, `${prefix}${child.name}/`, out);
		} else if (child.isFile()) {
			out.push(await digestPayloadFile(childAbs, `${prefix}${child.name}`));
		}
	}
}

// ─── The inventory ───────────────────────────────────────────────────────────

/**
 * The distribution's own inventory (DS-9's answer). Probes the loaders'
 * required set first — a distribution that fails any probe is partial,
 * whatever else it holds, and is refused before a single digest is spent.
 * A distribution that passes holds a complete runnable payload, and every
 * file under its four trees is accounted, digested and sorted.
 */
export async function collectWindowsPayloadInventory(distDir: string): Promise<WindowsPayloadAnswer> {
	assertAbsoluteDistribution("distribution directory", distDir);
	const root = resolve(distDir);
	const offenders: WindowsPayloadOffender[] = [];

	if (!(await probeIsFile(join(root, WINDOWS_EXECUTABLE_NAME)))) {
		offenders.push({ path: WINDOWS_EXECUTABLE_NAME, detail: "the Windows executable is missing" });
	}
	if (!(await probeIsFile(join(root, "web", "index.html")))) {
		offenders.push({ path: "web/index.html", detail: "the web bundle's entry point is missing" });
	}
	if (!(await probeIsFile(join(root, "tokenizers", "claude.json")))) {
		offenders.push({ path: "tokenizers/claude.json", detail: "the tokenizer runtime's probe file is missing" });
	}

	// The journal is the migrator's own manifest: every tag it lists must
	// have its `.sql` beside it, or the first boot's migrate() fails.
	const journalPath = join(root, "drizzle", "meta", "_journal.json");
	let journalDetail: string | null = null;
	if (await probeIsFile(journalPath)) {
		const journal = readDrizzleJournalTags(await Bun.file(journalPath).text());
		if ("detail" in journal) {
			journalDetail = journal.detail;
		} else {
			for (const tag of journal.tags) {
				if (!(await probeIsFile(join(root, "drizzle", `${tag}.sql`)))) {
					offenders.push({
						path: `drizzle/${tag}.sql`,
						detail: "the journal lists this migration and its file is missing",
					});
				}
			}
		}
	} else {
		offenders.push({ path: "drizzle/meta/_journal.json", detail: "the migration journal is missing" });
	}

	// The packagers' own guard: a prompts tree with no flat prompt file
	// never passed any build (scripts/_prompt-assets.ts's abort).
	const promptEntries = await readdir(join(root, "prompts"), { withFileTypes: true }).catch(() => null);
	if (promptEntries === null || !promptEntries.some((entry) => entry.isFile() && entry.name.endsWith(".md"))) {
		offenders.push({ path: "prompts/", detail: "the prompt tree holds no flat prompt file" });
	}

	// The refusal families in the header's fixed order: partial first, then
	// the journal's own fact.
	if (offenders.length > 0) {
		return { kind: "refused", reason: "partial_payload", offenders };
	}
	if (journalDetail !== null) {
		return { kind: "refused", reason: "unreadable_drizzle_journal", detail: journalDetail };
	}

	// The executable is the payload's first member, not a mere probe: it
	// enters the inventory like any tree file, so the verification compares
	// a copy's exe byte-for-byte against the reference distribution's — the
	// plan's "check the executable" holds for every consumer of this answer.
	const entries: WindowsPayloadEntry[] = [
		await digestPayloadFile(join(root, WINDOWS_EXECUTABLE_NAME), WINDOWS_EXECUTABLE_NAME),
	];
	for (const tree of WINDOWS_PAYLOAD_TREES) {
		await walkPayloadTree(join(root, tree), `${tree}/`, entries);
	}
	entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
	return { kind: "ok", entries, totalBytes };
}

/**
 * The portable copy's verification (the plan's "matching"): the target
 * must be a complete distribution AND byte-equal to the reference on every
 * entry the reference holds. A target that passes is the same runnable
 * payload as the distribution the reference was collected from — the same
 * executable, the same web bundle, the same migrations, the same prompts.
 * Target files the reference does not hold never refuse: they are user
 * additions riding the destination, not a version disagreement.
 */
export async function verifyWindowsPayloadInventory(
	targetDir: string,
	reference: WindowsPayloadInventory,
): Promise<WindowsPayloadVerification> {
	const target = await collectWindowsPayloadInventory(targetDir);
	if (target.kind === "refused") {
		return target;
	}

	const targetByPath = new Map(target.entries.map((entry) => [entry.path, entry]));
	const missing: WindowsPayloadOffender[] = [];
	const mismatched: (WindowsPayloadOffender & { readonly expectedSha256: string; readonly actualSha256: string })[] = [];
	for (const referenceEntry of reference.entries) {
		const targetEntry = targetByPath.get(referenceEntry.path);
		if (targetEntry === undefined) {
			missing.push({
				path: referenceEntry.path,
				detail: "the reference payload holds this entry and the target does not",
			});
		} else if (targetEntry.sha256 !== referenceEntry.sha256) {
			mismatched.push({
				path: referenceEntry.path,
				detail: "the target's bytes differ from the reference distribution",
				expectedSha256: referenceEntry.sha256,
				actualSha256: targetEntry.sha256,
			});
		}
	}

	// The fixed order: partial before mixed-version.
	if (missing.length > 0) {
		return { kind: "refused", reason: "partial_payload", offenders: missing };
	}
	if (mismatched.length > 0) {
		return { kind: "refused", reason: "mixed_version_payload", offenders: mismatched };
	}
	return { kind: "ok", inventory: target };
}
