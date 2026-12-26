/**
 * DS-9 part 3 — the shipped Windows payload manifest
 * (`domain/data-directory/windows-payload-manifest.ts`): the part-1
 * inventory serialized beside the payload by both build scripts and
 * shipped by the installer into the install dir — the ground truth the
 * installed program is checked against.
 *
 * Why a manifest at all, when the inventory could just be collected from
 * the installed tree: a live collection reads whatever is there and can
 * never notice post-install drift — a resource quarantined by antivirus,
 * a file replaced from another build, a partial manual repair. The
 * manifest pins the bytes the distribution provably ran with.
 *
 * Pins the unit row's three: package contents compared (the round-trip,
 * and the ok check on a tree that still matches); the missing-resource
 * refusal (a file that left the tree after shipping); the wrong-version
 * refusal (bytes that drifted — a web asset, and the executable itself).
 * Plus the manifest's own refusals — missing (before any payload
 * refusal: no ground truth, nothing to compare), unreadable, and every
 * malformed shape with the offender named.
 *
 * mkdtemp `vt-windows-payload-manifest-` roots; no manual rm (the
 * test:file wrapper's private TEMP root is swept on exit). No env
 * mutations, no doubles — plain filesystem reads over synthetic trees.
 */
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	collectWindowsPayloadInventory,
	WINDOWS_EXECUTABLE_NAME,
	type WindowsPayloadAnswer,
	type WindowsPayloadInventory,
} from "../src/domain/data-directory/windows-payload-inventory.js";
import {
	readWindowsPayloadManifest,
	serializeWindowsPayloadManifest,
	verifyShippedWindowsPayload,
	writeWindowsPayloadManifest,
	WINDOWS_PAYLOAD_MANIFEST_FILENAME,
	WINDOWS_PAYLOAD_MANIFEST_FORMAT_VERSION,
	type ShippedWindowsPayloadVerification,
} from "../src/domain/data-directory/windows-payload-manifest.js";

/** The drizzle journal's real shape (packages/db/drizzle/meta/_journal.json):
 *  every entry's `tag` names the `<tag>.sql` the migrator will apply. */
const JOURNAL_BYTES = `${JSON.stringify({
	version: "7",
	dialect: "sqlite",
	entries: [{ idx: 0, version: "6", when: 1782435577546, tag: "0000_baseline", breakpoints: true }],
})}\n`;

/** One synthetic runnable distribution — ASCII-only so a file's byte size is
 *  its string length and the totals pin exactly. */
const PAYLOAD_FILES: Readonly<Record<string, string>> = {
	[WINDOWS_EXECUTABLE_NAME]: "synthetic-compiled-server-v1",
	"web/index.html": "<html>vibe tavern v1</html>",
	"web/assets/app-DLm4qz.js": "console.log('chunk v1');",
	"tokenizers/claude.json": "{\"name\":\"claude\"}",
	"tokenizers/qwen2.json": "{\"name\":\"qwen2\"}",
	"drizzle/meta/_journal.json": JOURNAL_BYTES,
	"drizzle/0000_baseline.sql": "CREATE TABLE baseline;",
	"prompts/summary-ai-prompt.md": "Summarize the scene. (v1)",
};

/** What drift looks like after shipping: bytes from another build. */
const DRIFTED_CHUNK = "console.log('chunk from another build');";
const DRIFTED_EXE = "synthetic-compiled-server-v2";

const PAYLOAD_TOTAL_BYTES = Object.values(PAYLOAD_FILES).reduce((sum, content) => sum + content.length, 0);

async function writeFiles(dir: string, files: Readonly<Record<string, string>>): Promise<void> {
	for (const [relativePath, content] of Object.entries(files)) {
		const absolutePath = join(dir, ...relativePath.split("/"));
		await mkdir(dirname(absolutePath), { recursive: true });
		await Bun.write(absolutePath, content);
	}
}

/** Build one disposable distribution and return its absolute path. */
async function buildDistribution(files: Readonly<Record<string, string>>): Promise<string> {
	const distDir = await mkdtemp(join(tmpdir(), "vt-windows-payload-manifest-"));
	await writeFiles(distDir, files);
	return distDir;
}

/** One distribution with its manifest shipped — the state an installed
 *  program starts from. */
async function shipReadyDistribution(): Promise<string> {
	const dist = await buildDistribution(PAYLOAD_FILES);
	const collected = okOf(await collectWindowsPayloadInventory(dist));
	await writeWindowsPayloadManifest(dist, collected);
	return dist;
}

function sha256Of(content: string): string {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(content);
	return hasher.digest("hex");
}

function okOf(answer: WindowsPayloadAnswer): WindowsPayloadInventory {
	if (answer.kind !== "ok") throw new Error(`expected an ok inventory; got ${JSON.stringify(answer)}`);
	return answer;
}

function shippedOkOf(verification: ShippedWindowsPayloadVerification): Extract<ShippedWindowsPayloadVerification, { kind: "ok" }> {
	if (verification.kind !== "ok") throw new Error(`expected an ok verification; got ${JSON.stringify(verification)}`);
	return verification;
}

// Narrowing helpers — each hands its call site the refusal member's own
// facts (the offender's path and digests, the detail line), never the
// whole union (the part-1 inventory test's idiom).
type ShippedRefusal = Extract<ShippedWindowsPayloadVerification, { kind: "refused" }>;
function refusalOf(verification: ShippedWindowsPayloadVerification, reason: "payload_manifest_missing"): Extract<ShippedRefusal, { reason: "payload_manifest_missing" }>;
function refusalOf(verification: ShippedWindowsPayloadVerification, reason: "payload_manifest_unreadable"): Extract<ShippedRefusal, { reason: "payload_manifest_unreadable" }>;
function refusalOf(verification: ShippedWindowsPayloadVerification, reason: "payload_manifest_malformed"): Extract<ShippedRefusal, { reason: "payload_manifest_malformed" }>;
function refusalOf(verification: ShippedWindowsPayloadVerification, reason: "partial_payload"): Extract<ShippedRefusal, { reason: "partial_payload" }>;
function refusalOf(verification: ShippedWindowsPayloadVerification, reason: "mixed_version_payload"): Extract<ShippedRefusal, { reason: "mixed_version_payload" }>;
function refusalOf(verification: ShippedWindowsPayloadVerification, reason: string): ShippedRefusal {
	if (verification.kind !== "refused" || verification.reason !== reason) {
		throw new Error(`expected a ${reason} refusal; got ${JSON.stringify(verification)}`);
	}
	return verification;
}

// ─── The shipped manifest — the verified inventory beside the payload ────────

describe("the shipped manifest — the verified inventory beside the payload", () => {
	it("round-trips: the file is the one serialized form, and reads back as the inventory that was written", async () => {
		const dist = await buildDistribution(PAYLOAD_FILES);
		const collected = okOf(await collectWindowsPayloadInventory(dist));

		const manifestPath = await writeWindowsPayloadManifest(dist, collected);

		const raw = await Bun.file(manifestPath).text();
		expect(raw).toBe(serializeWindowsPayloadManifest(collected));
		expect(raw.endsWith("\n")).toBe(true);
		const parsed: unknown = JSON.parse(raw);
		const parsedRecord = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Record<string, unknown>;
		// The format's identity on disk is its formatVersion — `kind` is an
		// in-memory discriminator and never serializes.
		expect(parsedRecord["formatVersion"]).toBe(WINDOWS_PAYLOAD_MANIFEST_FORMAT_VERSION);
		const rawEntries = parsedRecord["entries"];
		if (!Array.isArray(rawEntries)) throw new Error("the serialized manifest holds no entries array");
		expect(rawEntries.length).toBe(collected.entries.length);

		const read = await readWindowsPayloadManifest(dist);
		if (read.kind !== "ok") throw new Error(`expected the manifest to read back ok; got ${JSON.stringify(read)}`);
		expect(read.inventory.entries).toEqual(collected.entries);
		expect(read.inventory.totalBytes).toBe(PAYLOAD_TOTAL_BYTES);
	});

	it("sits outside the enumeration — the inventory never counts the manifest it ships", async () => {
		const dist = await buildDistribution(PAYLOAD_FILES);
		const before = okOf(await collectWindowsPayloadInventory(dist));
		await writeWindowsPayloadManifest(dist, before);

		const after = okOf(await collectWindowsPayloadInventory(dist));

		expect(after.entries).toEqual(before.entries);
		expect(after.entries.some((entry) => entry.path === WINDOWS_PAYLOAD_MANIFEST_FILENAME)).toBe(false);
		expect(await readdir(dist)).toContain(WINDOWS_PAYLOAD_MANIFEST_FILENAME);
	});
});

// ─── The installed program checked against its shipped manifest ───────────────

describe("the installed program checked against its shipped manifest", () => {
	it("answers ok on a tree that still matches what shipped", async () => {
		const dist = await buildDistribution(PAYLOAD_FILES);
		const collected = okOf(await collectWindowsPayloadInventory(dist));
		await writeWindowsPayloadManifest(dist, collected);

		const ok = shippedOkOf(await verifyShippedWindowsPayload(dist));

		expect(ok.inventory.entries).toEqual(collected.entries);
		expect(ok.inventory.totalBytes).toBe(PAYLOAD_TOTAL_BYTES);
	});

	it("refuses partial_payload naming the resource that left the tree after shipping", async () => {
		const dist = await shipReadyDistribution();
		await rm(join(dist, "web", "index.html"));

		const refusal = refusalOf(await verifyShippedWindowsPayload(dist), "partial_payload");

		expect(refusal.offenders.map((offender) => offender.path)).toEqual(["web/index.html"]);
	});

	it("refuses mixed_version_payload when a web asset's bytes drifted from what shipped", async () => {
		const dist = await shipReadyDistribution();
		await Bun.write(join(dist, "web", "assets", "app-DLm4qz.js"), DRIFTED_CHUNK);

		const refusal = refusalOf(await verifyShippedWindowsPayload(dist), "mixed_version_payload");

		expect(refusal.offenders.map((offender) => offender.path)).toEqual(["web/assets/app-DLm4qz.js"]);
		const offender = refusal.offenders[0];
		expect(offender.expectedSha256).toBe(sha256Of(PAYLOAD_FILES["web/assets/app-DLm4qz.js"]));
		expect(offender.actualSha256).toBe(sha256Of(DRIFTED_CHUNK));
	});

	it("refuses mixed_version_payload when the executable itself was replaced — the payload's first member", async () => {
		const dist = await shipReadyDistribution();
		await Bun.write(join(dist, WINDOWS_EXECUTABLE_NAME), DRIFTED_EXE);

		const refusal = refusalOf(await verifyShippedWindowsPayload(dist), "mixed_version_payload");

		expect(refusal.offenders.map((offender) => offender.path)).toEqual([WINDOWS_EXECUTABLE_NAME]);
		expect(refusal.offenders[0].actualSha256).toBe(sha256Of(DRIFTED_EXE));
	});

	it("refuses payload_manifest_missing before any payload refusal — no ground truth, nothing to compare", async () => {
		const dist = await buildDistribution(PAYLOAD_FILES);
		// The tree is ALSO partial — the manifest's own refusal must win.
		await rm(join(dist, "web", "index.html"));

		refusalOf(await verifyShippedWindowsPayload(dist), "payload_manifest_missing");
	});
});

// ─── The manifest's own refusals ──────────────────────────────────────────────

describe("the manifest's own refusals", () => {
	it("refuses payload_manifest_unreadable when something other than a regular file wears the manifest's name", async () => {
		const dist = await mkdtemp(join(tmpdir(), "vt-windows-payload-manifest-"));
		await mkdir(join(dist, WINDOWS_PAYLOAD_MANIFEST_FILENAME));

		const refusal = refusalOf(await verifyShippedWindowsPayload(dist), "payload_manifest_unreadable");

		expect(refusal.detail).toContain("regular file");
	});

	/** A well-formed entry the corrupt shapes mutate — no tree needed: the
	 *  parse never looks at the distribution, only at the manifest's bytes. */
	const WELL_FORMED_ENTRY = { path: "web/index.html", bytes: 21, sha256: "a".repeat(64) };

	function manifestRaw(overrides: Record<string, unknown>): string {
		return `${JSON.stringify({
			formatVersion: WINDOWS_PAYLOAD_MANIFEST_FORMAT_VERSION,
			entries: [WELL_FORMED_ENTRY],
			totalBytes: WELL_FORMED_ENTRY.bytes,
			...overrides,
		})}\n`;
	}

	const MALFORMED_CASES: ReadonlyArray<{ readonly label: string; readonly raw: string; readonly detailContains: string }> = [
		{ label: "not JSON", raw: "{not json", detailContains: "not valid JSON" },
		{ label: "not a JSON object", raw: "[]", detailContains: "not a JSON object" },
		{ label: "an absent formatVersion", raw: manifestRaw({ formatVersion: undefined }), detailContains: "formatVersion" },
		{ label: "a future formatVersion", raw: manifestRaw({ formatVersion: WINDOWS_PAYLOAD_MANIFEST_FORMAT_VERSION + 1 }), detailContains: "formatVersion" },
		{ label: "no entries array", raw: manifestRaw({ entries: {} }), detailContains: "no entries array" },
		{ label: "no entries at all", raw: manifestRaw({ entries: [], totalBytes: 0 }), detailContains: "no entries" },
		{ label: "an entry that is not an object", raw: manifestRaw({ entries: ["web/index.html"] }), detailContains: "not an object" },
		{ label: "an entry without a path", raw: manifestRaw({ entries: [{ bytes: 1, sha256: "a".repeat(64) }] }), detailContains: "no path" },
		{ label: "a path that traverses out", raw: manifestRaw({ entries: [{ ...WELL_FORMED_ENTRY, path: "../outside.html" }] }), detailContains: "../outside.html" },
		{ label: "a rooted path", raw: manifestRaw({ entries: [{ ...WELL_FORMED_ENTRY, path: "/escape.html" }] }), detailContains: "/escape.html" },
		{ label: "a backslash path", raw: manifestRaw({ entries: [{ ...WELL_FORMED_ENTRY, path: "web\\evil.html" }] }), detailContains: "web\\evil.html" },
		{ label: "negative bytes", raw: manifestRaw({ entries: [{ ...WELL_FORMED_ENTRY, bytes: -1 }] }), detailContains: "bytes" },
		{ label: "fractional bytes", raw: manifestRaw({ entries: [{ ...WELL_FORMED_ENTRY, bytes: 1.5 }] }), detailContains: "bytes" },
		{ label: "a non-hex digest", raw: manifestRaw({ entries: [{ ...WELL_FORMED_ENTRY, sha256: "XYZ" }] }), detailContains: "sha256" },
		{ label: "a path listed twice", raw: manifestRaw({ entries: [WELL_FORMED_ENTRY, WELL_FORMED_ENTRY], totalBytes: WELL_FORMED_ENTRY.bytes * 2 }), detailContains: "twice" },
		{ label: "totalBytes disagreeing with the entries", raw: manifestRaw({ totalBytes: WELL_FORMED_ENTRY.bytes + 1 }), detailContains: "totalBytes" },
		{ label: "an absent totalBytes", raw: manifestRaw({ totalBytes: undefined }), detailContains: "totalBytes" },
	];

	it("refuses each malformed shape with the offender named", async () => {
		for (const { label, raw, detailContains } of MALFORMED_CASES) {
			const dist = await mkdtemp(join(tmpdir(), "vt-windows-payload-manifest-"));
			await Bun.write(join(dist, WINDOWS_PAYLOAD_MANIFEST_FILENAME), raw);

			const answer = await verifyShippedWindowsPayload(dist);
			if (answer.kind !== "refused" || answer.reason !== "payload_manifest_malformed") {
				throw new Error(`${label}: expected a payload_manifest_malformed refusal; got ${JSON.stringify(answer)}`);
			}
			expect(answer.detail).toContain(detailContains);
		}
	});
});
