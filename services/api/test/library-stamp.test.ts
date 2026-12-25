/**
 * DS-3_zip_identity — the library stamp
 * (`server/data-directory/library-stamp.ts`): the LIBRARY's own identity
 * made durable inside the library — the stable-ID contract (the
 * supervisor's rework of 2026-12-25): a confirming operation reads the
 * stamp and reuses its token wherever one is readable, and mints only
 * where the library has none; a later check (DS-8) re-reads and compares.
 *
 * Pins the round-trip, the strict parser's refusals (absent, unreadable,
 * malformed, wrong version, garbage token — the disk's truth, never a
 * throw), the confirmation path's three answers (reusable — this build's
 * version or a newer version's valid shape; none — the mint set;
 * newer-unreadable — never overwritten, never minted over), the
 * fresh-library directory creation, the writer's plain last-write-wins
 * semantics (the transaction reaches it only on the mint path), and the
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
	parseLibraryStampIdentity,
	readLibraryIdentity,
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

	it("a direct second write replaces the first — a plain writer; the transaction reaches it only on the mint path", async () => {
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

describe("the confirmation path's read — the library's own identity, three answers", () => {
	it("this build's valid stamp → reusable, its token", () => {
		expect(
			parseLibraryStampIdentity({ formatVersion: LIBRARY_STAMP_FORMAT_VERSION, libraryToken: TOKEN_A }),
		).toEqual({ status: "reusable", libraryToken: TOKEN_A });
	});

	it("a NEWER format version with a valid token shape → reusable — read and reused, never overwritten", () => {
		expect(
			parseLibraryStampIdentity({ formatVersion: LIBRARY_STAMP_FORMAT_VERSION + 1, libraryToken: TOKEN_A }),
		).toEqual({ status: "reusable", libraryToken: TOKEN_A });
	});

	it("a newer format version with an INVALID token shape → newer-unreadable — never overwritten, never minted over", () => {
		expect(
			parseLibraryStampIdentity({ formatVersion: LIBRARY_STAMP_FORMAT_VERSION + 1, libraryToken: "zzz" }),
		).toEqual({ status: "newer-unreadable" });
		expect(parseLibraryStampIdentity({ formatVersion: LIBRARY_STAMP_FORMAT_VERSION + 1 })).toEqual({
			status: "newer-unreadable",
		});
	});

	it("not a stamp this build reads → none — the one case a confirmation mints", () => {
		expect(parseLibraryStampIdentity("not an object")).toEqual({ status: "none" });
		expect(parseLibraryStampIdentity([LIBRARY_STAMP_FORMAT_VERSION])).toEqual({ status: "none" });
		expect(parseLibraryStampIdentity({ libraryToken: TOKEN_A })).toEqual({ status: "none" });
		expect(
			parseLibraryStampIdentity({ formatVersion: LIBRARY_STAMP_FORMAT_VERSION - 1, libraryToken: TOKEN_A }),
		).toEqual({ status: "none" });
		expect(
			parseLibraryStampIdentity({ formatVersion: LIBRARY_STAMP_FORMAT_VERSION, libraryToken: "zzz" }),
		).toEqual({ status: "none" });
	});

	it("readLibraryIdentity — the disk's truth, never a throw: absent → none, malformed bytes → none, a valid stamp → reusable", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-library-stamp-"));
		expect(await readLibraryIdentity(dataDir)).toEqual({ status: "none" });
		await Bun.write(libraryStampPath(dataDir), "{not json");
		expect(await readLibraryIdentity(dataDir)).toEqual({ status: "none" });
		await writeLibraryStamp(dataDir, TOKEN_A);
		expect(await readLibraryIdentity(dataDir)).toEqual({ status: "reusable", libraryToken: TOKEN_A });
	});
});

describe("the plan's separations", () => {
	it("identity travels with the library — the stamp is NOT on the data-dir exclusion list", () => {
		expect(DATA_DIR_EXCLUSIONS.some((exclusion) => exclusion.entry === LIBRARY_STAMP_FILENAME)).toBe(false);
	});
});
