/**
 * DS-3_zip_identity — the library stamp
 * (`server/data-directory/library-stamp.ts`): DS-2's identity contract
 * made durable inside the library — the token a confirming operation
 * writes, and a later check (DS-8) re-reads and compares.
 *
 * Pins the round-trip, the strict parser's refusals (absent, unreadable,
 * malformed, wrong version, garbage token — the disk's truth, never a
 * throw), the fresh-library directory creation, the atomic re-stamp (the
 * first-use transaction's re-run owns the library it resumes), and the
 * plan's other side of the seed's exclusion: identity TRAVELS with the
 * library, so the stamp is deliberately NOT on the data-dir exclusion
 * list.
 *
 * mkdtemp `vt-library-stamp-` roots; no manual rm (the test:file wrapper's
 * private TEMP root is swept on exit). No env mutations, no doubles —
 * plain writes and reads.
 */
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	LIBRARY_STAMP_FILENAME,
	LIBRARY_STAMP_FORMAT_VERSION,
	libraryStampPath,
	parseLibraryStamp,
	readLibraryStamp,
	writeLibraryStamp,
} from "../src/server/data-directory/library-stamp.js";
import { DATA_DIR_EXCLUSIONS } from "../src/domain/backup/backup-inventory.js";
import { DomainError } from "../src/shared/errors.js";

const TOKEN_A = "11111111-2222-3333-4444-555555555555";
const TOKEN_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

/** Run the action and capture its refusal — never a resolved call mistaken
 *  for a pass, and never a second invocation of a side-effecting action. */
async function refusalOf(action: () => Promise<unknown>): Promise<unknown> {
	try {
		await action();
	} catch (error) {
		return error;
	}
	throw new Error("expected the call to refuse; it resolved instead");
}

describe("write → read round-trip", () => {
	it("writes <data>/.vibe-tavern-library-stamp.json and reads the token back", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-library-stamp-"));
		await writeLibraryStamp(dataDir, TOKEN_A);
		expect(await readLibraryStamp(dataDir)).toEqual({
			formatVersion: LIBRARY_STAMP_FORMAT_VERSION,
			libraryToken: TOKEN_A,
		});
		expect(await Bun.file(libraryStampPath(dataDir)).exists()).toBe(true);
	});

	it("creates the library directory when absent — a fresh library's first durable write", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-library-stamp-"));
		const dataDir = join(root, "library");
		await writeLibraryStamp(dataDir, TOKEN_A);
		expect((await readLibraryStamp(dataDir))?.libraryToken).toBe(TOKEN_A);
	});

	it("a re-run overwrites the previous stamp — the resumed transaction owns the library", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-library-stamp-"));
		await writeLibraryStamp(dataDir, TOKEN_A);
		await writeLibraryStamp(dataDir, TOKEN_B);
		expect((await readLibraryStamp(dataDir))?.libraryToken).toBe(TOKEN_B);
	});

	it("refuses a non-UUID token loudly", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-library-stamp-"));
		const error = await refusalOf(() => writeLibraryStamp(dataDir, "not-a-uuid"));
		expect(error).toBeInstanceOf(DomainError);
		if (!(error instanceof DomainError)) throw new Error("the refusal is not a DomainError");
		expect(error.kind).toBe("Validation");
		expect(error.details?.["reason"]).toBe("invalid_library_token");
	});
});

describe("read — the disk's truth, never a throw", () => {
	it("absent → null", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-library-stamp-"));
		expect(await readLibraryStamp(dataDir)).toBeNull();
	});

	it("a directory at the stamp path (unreadable bytes) → null", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-library-stamp-"));
		await mkdir(libraryStampPath(dataDir));
		expect(await readLibraryStamp(dataDir)).toBeNull();
	});

	it("malformed JSON → null", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-library-stamp-"));
		await Bun.write(libraryStampPath(dataDir), "{not json");
		expect(await readLibraryStamp(dataDir)).toBeNull();
	});

	it("a newer format version → null — a newer Vibe Tavern's stamp, refused as such", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-library-stamp-"));
		await Bun.write(
			libraryStampPath(dataDir),
			`${JSON.stringify({ formatVersion: LIBRARY_STAMP_FORMAT_VERSION + 1, libraryToken: TOKEN_A })}\n`,
		);
		expect(await readLibraryStamp(dataDir)).toBeNull();
	});

	it("a garbage token → null", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-library-stamp-"));
		await Bun.write(
			libraryStampPath(dataDir),
			`${JSON.stringify({ formatVersion: LIBRARY_STAMP_FORMAT_VERSION, libraryToken: "zzz" })}\n`,
		);
		expect(await readLibraryStamp(dataDir)).toBeNull();
	});

	it("an array → null", () => {
		expect(parseLibraryStamp([{ formatVersion: 1, libraryToken: TOKEN_A }])).toBeNull();
	});
});

describe("the plan's separations", () => {
	it("identity travels with the library — the stamp is NOT on the data-dir exclusion list", () => {
		expect(DATA_DIR_EXCLUSIONS.some((exclusion) => exclusion.entry === LIBRARY_STAMP_FILENAME)).toBe(false);
	});
});
