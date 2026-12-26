/**
 * The shipped Windows payload manifest (DS-9 of the data-directory switch
 * plan, part 3) — the part-1 inventory serialized beside the payload by
 * both build scripts (`scripts/build-windows-dist.ts`,
 * `scripts/build-standalone.ts`, through `scripts/_windows-payload.ts`)
 * and shipped into the install dir by the installer
 * (`installer/vibe-tavern.iss`): the ground truth the installed program
 * is checked against (`verifyShippedWindowsPayload` — the portable
 * copy's source verification (DS-10) and any later consumer read it the
 * same way).
 *
 * Why a manifest at all, when the inventory could just be collected from
 * the installed tree: a live collection reads whatever is there and can
 * never notice post-install drift — a resource quarantined by antivirus,
 * a file replaced from another build, a partial manual repair. The
 * manifest pins the bytes the distribution provably ran with; the check
 * refuses a tree that no longer matches (the inventory's own
 * partial_payload / mixed_version_payload) and a tree whose ground truth
 * itself is gone or unreadable (payload_manifest_missing /
 * payload_manifest_unreadable / payload_manifest_malformed).
 *
 * The manifest sits at the distribution root, OUTSIDE the four
 * enumerated trees, so it never enters the inventory it describes — the
 * same construction that keeps the fresh-install seed and the installer
 * marker outside the payload. The write happens after the build's
 * verification, so the file is exactly the inventory that passed.
 *
 * The answer carries facts and stable reason codes, never a sentence the
 * user reads (the inventory's own precedent, copy-inventory.ts);
 * `detail` lines are developer-facing. The only throws are the loud
 * input validations; every plan-level decision is a typed value.
 */

import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
	assertAbsoluteDistribution,
	verifyWindowsPayloadInventory,
	type WindowsPayloadEntry,
	type WindowsPayloadInventory,
	type WindowsPayloadVerification,
} from "./windows-payload-inventory.js";

/** The manifest's file name — the one spelling (the data-directory
 *  family's `.vibe-tavern-<thing>.json` convention, library-stamp.ts's). */
export const WINDOWS_PAYLOAD_MANIFEST_FILENAME = ".vibe-tavern-payload-manifest.json";

/** The on-disk format's identity. A manifest with any other version is
 *  refused malformed rather than mis-parsed (library-stamp.ts's
 *  formatVersion precedent). */
export const WINDOWS_PAYLOAD_MANIFEST_FORMAT_VERSION = 1;

/** The on-disk shape — the inventory's own entries and total, plus the
 *  format's identity. `kind` is an in-memory discriminator and never
 *  serializes: on disk the formatVersion is the identity. */
interface WindowsPayloadManifestFile {
	readonly formatVersion: number;
	readonly entries: readonly WindowsPayloadEntry[];
	readonly totalBytes: number;
}

/** The manifest's own refusals, in the fixed order the shipped check
 *  answers them: the ground truth's own facts before the payload's (no
 *  ground truth means nothing else can mean anything). */
export type WindowsPayloadManifestRefusal =
	| { readonly kind: "refused"; readonly reason: "payload_manifest_missing"; readonly detail: string }
	| { readonly kind: "refused"; readonly reason: "payload_manifest_unreadable"; readonly detail: string }
	| { readonly kind: "refused"; readonly reason: "payload_manifest_malformed"; readonly detail: string };

/** A read manifest — the inventory it shipped, or why the ground truth
 *  itself is unavailable. */
export type WindowsPayloadManifestRead =
	| { readonly kind: "ok"; readonly inventory: WindowsPayloadInventory }
	| WindowsPayloadManifestRefusal;

/** The installed program checked against its shipped manifest: the
 *  manifest's own refusal first, then the inventory's fixed order
 *  (partial before mixed-version). */
export type ShippedWindowsPayloadVerification = WindowsPayloadVerification | WindowsPayloadManifestRefusal;

/** The manifest's one serialized form — 2-space JSON with a trailing
 *  newline (library-stamp.ts's shape). */
export function serializeWindowsPayloadManifest(inventory: WindowsPayloadInventory): string {
	const manifest: WindowsPayloadManifestFile = {
		formatVersion: WINDOWS_PAYLOAD_MANIFEST_FORMAT_VERSION,
		entries: inventory.entries,
		totalBytes: inventory.totalBytes,
	};
	return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** Write the manifest beside the payload — both build scripts' ship
 *  step, through `scripts/_windows-payload.ts`. Returns the written path
 *  for the caller's build log. */
export async function writeWindowsPayloadManifest(distDir: string, inventory: WindowsPayloadInventory): Promise<string> {
	assertAbsoluteDistribution("manifest directory", distDir);
	const manifestPath = join(distDir, WINDOWS_PAYLOAD_MANIFEST_FILENAME);
	await Bun.write(manifestPath, serializeWindowsPayloadManifest(inventory));
	return manifestPath;
}

function malformedManifest(detail: string): WindowsPayloadManifestRefusal {
	return { kind: "refused", reason: "payload_manifest_malformed", detail };
}

/** Parse the manifest's bytes the way the shipped check consumes them.
 *  A manifest is build output, but it is read from a tree the user (or an
 *  attacker) can edit: every shape violation is a typed refusal naming
 *  the offender, never a mis-parse — and a path that would leave the
 *  distribution refuses before any verification joins into it. */
function parseWindowsPayloadManifest(raw: string): WindowsPayloadManifestRead {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return malformedManifest(`the payload manifest is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return malformedManifest("the payload manifest is not a JSON object");
	}
	const record = parsed as Record<string, unknown>;
	const formatVersion = record["formatVersion"];
	if (formatVersion !== WINDOWS_PAYLOAD_MANIFEST_FORMAT_VERSION) {
		return malformedManifest(
			`the payload manifest's formatVersion is not ${WINDOWS_PAYLOAD_MANIFEST_FORMAT_VERSION} (found ${JSON.stringify(formatVersion)})`,
		);
	}
	const rawEntries = record["entries"];
	if (!Array.isArray(rawEntries)) {
		return malformedManifest("the payload manifest holds no entries array");
	}
	if (rawEntries.length === 0) {
		return malformedManifest("the payload manifest holds no entries");
	}
	const entries: WindowsPayloadEntry[] = [];
	const seenPaths = new Set<string>();
	for (const rawEntry of rawEntries) {
		if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) {
			return malformedManifest("a payload manifest entry is not an object");
		}
		const entryRecord = rawEntry as Record<string, unknown>;
		const path = entryRecord["path"];
		if (typeof path !== "string" || path.length === 0) {
			return malformedManifest("a payload manifest entry carries no path");
		}
		if (isAbsolute(path) || path.startsWith("/") || path.includes("\\") || path.split("/").includes("..")) {
			return malformedManifest(`a payload manifest entry's path is not a relative /-joined path inside the distribution: ${path}`);
		}
		const bytes = entryRecord["bytes"];
		if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) {
			return malformedManifest(`a payload manifest entry's bytes is not a non-negative integer: ${path}`);
		}
		const sha256 = entryRecord["sha256"];
		if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
			return malformedManifest(`a payload manifest entry's sha256 is not a lowercase hex digest: ${path}`);
		}
		if (seenPaths.has(path)) {
			return malformedManifest(`the payload manifest lists a path twice: ${path}`);
		}
		seenPaths.add(path);
		entries.push({ path, bytes, sha256 });
	}
	const totalBytes = record["totalBytes"];
	if (typeof totalBytes !== "number" || !Number.isSafeInteger(totalBytes) || totalBytes < 0) {
		return malformedManifest("the payload manifest's totalBytes is not a non-negative integer");
	}
	const entriesSum = entries.reduce((sum, entry) => sum + entry.bytes, 0);
	if (totalBytes !== entriesSum) {
		return malformedManifest(
			`the payload manifest's totalBytes disagrees with its entries (manifest: ${totalBytes}, entries: ${entriesSum})`,
		);
	}
	return { kind: "ok", inventory: { kind: "ok", entries, totalBytes } };
}

/** Read a distribution's shipped manifest — the ground truth it was
 *  published with, or the typed reason it is unavailable. */
export async function readWindowsPayloadManifest(distDir: string): Promise<WindowsPayloadManifestRead> {
	assertAbsoluteDistribution("manifest directory", distDir);
	const manifestPath = join(distDir, WINDOWS_PAYLOAD_MANIFEST_FILENAME);
	const fileStat = await stat(manifestPath).catch(() => null);
	if (fileStat === null) {
		return {
			kind: "refused",
			reason: "payload_manifest_missing",
			detail: `the payload manifest is missing (expected ${WINDOWS_PAYLOAD_MANIFEST_FILENAME} beside the executable)`,
		};
	}
	if (!fileStat.isFile()) {
		return {
			kind: "refused",
			reason: "payload_manifest_unreadable",
			detail: "the payload manifest's path is held by something other than a regular file",
		};
	}
	let raw: string;
	try {
		raw = await Bun.file(manifestPath).text();
	} catch (error) {
		return {
			kind: "refused",
			reason: "payload_manifest_unreadable",
			detail: `reading the payload manifest failed (${error instanceof Error ? error.message : String(error)})`,
		};
	}
	return parseWindowsPayloadManifest(raw);
}

/**
 * The installed program checked against its shipped manifest (the plan's
 * "the installed program is checked against it"): read the ground truth
 * the distribution shipped, then verify the tree as it stands today —
 * a file that left answers partial_payload, bytes that drifted answer
 * mixed_version_payload, and a manifest that is itself gone, unreadable
 * or malformed answers its own refusal before either. An ok answer holds
 * the target's own inventory, extras included (the part-1 contract).
 */
export async function verifyShippedWindowsPayload(programDir: string): Promise<ShippedWindowsPayloadVerification> {
	const manifest = await readWindowsPayloadManifest(programDir);
	if (manifest.kind === "refused") {
		return manifest;
	}
	return verifyWindowsPayloadInventory(programDir, manifest.inventory);
}
