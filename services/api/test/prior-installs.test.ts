/**
 * RV-15_prior_install_api — the Data section's inventory of the folders
 * completed restores moved aside, and its manual removal (DATA_BACKUP_
 * RESTORE_PLAN wave 9, item 15).
 *
 * A `backups/replaced-<timestamp>/` folder is the OLD install a replace swap
 * moved aside — on a recovery restore it is the ONLY copy of the replaced
 * state. Since the owner's decision of 2026-12-23 the inventory also lists
 * the merge's own aside folder `replaced-by-merge-<timestamp>/` — the live
 * files a merge's operations overwrote, a kind of its own ("Files
 * overwritten by a merge"), because two different things used to carry ONE
 * folder name and the list could not tell them apart. This unit lets the
 * owner list the kept copies with their size and remove one BY HAND, and
 * its defect class is the one the independent audit hunts: a wrong removal
 * here deletes the user's whole prior install. Every audit scenario below
 * is a test on real folders in temporary data roots:
 *
 *  - the list enumerates exactly the whole-name `replaced-<stamp>` and
 *    `replaced-by-merge-<stamp>` patterns, each row with the kind its own
 *    pattern says, with the recursive byte size and the name's own moment
 *    (identity), and answers `removable` per entry with the stable reason
 *    when not;
 *  - a LIVE pending-restore marker protects every folder of either kind
 *    (the swap may need its replaced folder — the need is unknown, never
 *    proven absent), and an UNREADABLE marker protects the same way; a
 *    resolved marker (`swapCompleted`) protects nothing;
 *  - the delete rechecks recovery ownership AT DELETION TIME (a marker
 *    staged after the list still refuses), refuses names outside the two
 *    patterns (unknown), an unknown name (NotFound), a plain FILE with a
 *    replaced name (ambiguous), and a LINKED entry (a symlink — refused
 *    through the lstat seam deterministically, before any removal, with the
 *    planted target surviving);
 *  - nothing here deletes automatically: the retention sweep never touches a
 *    replaced folder even with keepCount 0.
 *
 * Every filesystem fixture is an mkdtemp `vt-prior-installs-` root (the
 * preloads' sweep owns cleanup); the marker file is written through the ONE
 * path derivation, exactly as retention's tests do.
 */
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	deletePriorInstall,
	listPriorInstalls,
	type PriorInstallEntryStat,
} from "../src/domain/backup/prior-installs.js";
import { retainRestorePoints } from "../src/domain/backup/restore-point-retention.js";
import { pendingRestoreMarkerPath } from "../src/domain/backup/pending-restore-marker-live.js";

/** Whole-name pattern fixtures with DISTINCT chronological stamps — the
 *  names the writers themselves write: the swap's `replaced-` plus the
 *  backupTimestamp stamp, and the live merge's `replaced-by-merge-` plus the
 *  SAME stamp spelling (restore-point-retention.ts's two patterns). */
const OLD_NAME = "replaced-2026-12-01T10-00-00-000Z";
const NEW_NAME = "replaced-2026-12-02T10-00-00-000Z";
const MERGE_NAME = "replaced-by-merge-2026-12-03T10-00-00-000Z";
const OLD_STAMP_ISO = "2026-12-01T10:00:00.000Z";
const NEW_STAMP_ISO = "2026-12-02T10:00:00.000Z";
const MERGE_STAMP_ISO = "2026-12-03T10:00:00.000Z";

const QUIET_LOG = (): void => {};

interface dataFixture {
	readonly dataDir: string;
	readonly backupsDir: string;
}

async function makeDataRoot(): Promise<dataFixture> {
	const dataDir = await mkdtemp(join(tmpdir(), "vt-prior-installs-"));
	const backupsDir = join(dataDir, "backups");
	await mkdir(backupsDir, { recursive: true });
	return { dataDir, backupsDir };
}

/** Seed one prior-install folder with a nested tree; returns the exact byte
 *  sum the list must report. */
async function seedPriorInstall(backupsDir: string, name: string, files: Record<string, string>): Promise<number> {
	let bytes = 0;
	for (const [relative, content] of Object.entries(files)) {
		const absolute = join(backupsDir, name, ...relative.split("/"));
		await mkdir(join(absolute, ".."), { recursive: true });
		await writeFile(absolute, content, "utf-8");
		bytes += Buffer.byteLength(content, "utf-8");
	}
	return bytes;
}

async function writeMarker(dataDir: string, fields: Record<string, unknown>): Promise<void> {
	await writeFile(
		pendingRestoreMarkerPath(dataDir),
		`${JSON.stringify({ markerVersion: 1, mode: "replace", ...fields })}\n`,
		"utf-8",
	);
}

/** The live marker of a swap in flight — no completion record. The extraction
 *  field is present, so the reader can name what it needs; it names NO
 *  replaced folder (the record is unreadable about it), which is exactly why
 *  every replaced folder must be protected while a marker is live. */
const LIVE_MARKER_FIELDS = {
	extractionDir: "backups/staging/11111111-2222-3333-4444-555555555555/extracted",
	restorePoint: "pre-restore-2026-12-01T10-00-00-000Z.vtbackup",
};

/** The real lstat wrapped into the module's structural stat shape — the seam
 *  tests delegate to it for every path their fixture does not fake. */
async function realEntryStat(path: string): Promise<PriorInstallEntryStat> {
	const { lstat } = await import("node:fs/promises");
	const entry = await lstat(path);
	return { isDirectory: entry.isDirectory(), isSymbolicLink: entry.isSymbolicLink(), size: entry.size };
}

describe("listPriorInstalls — the inventory", () => {
	it("lists exactly the replaced-<stamp> and replaced-by-merge-<stamp> folders, each with the kind its own pattern says, newest first, with recursive sizes and the name's moment", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		const oldBytes = await seedPriorInstall(backupsDir, OLD_NAME, {
			"vibe-tavern.db": "0123456789",
			"characters/alpha/identity.json": "abcde",
		});
		const newBytes = await seedPriorInstall(backupsDir, NEW_NAME, {
			"vibe-tavern.db": "0123456789abcdef01",
		});
		const mergeBytes = await seedPriorInstall(backupsDir, MERGE_NAME, {
			"characters/shared/avatar.png": "overwritten-bytes",
		});
		// Noise that is never a prior install: a name outside either whole
		// pattern, a restore-point file, an ordinary file.
		await mkdir(join(backupsDir, "replaced-not-a-stamp"), { recursive: true });
		await writeFile(join(backupsDir, "pre-restore-2026-12-01T10-00-00-000Z.vtbackup"), "point", "utf-8");
		await writeFile(join(backupsDir, "notes.txt"), "not an install", "utf-8");

		const entries = await listPriorInstalls(dataDir, { log: QUIET_LOG });

		expect(entries.map((entry) => entry.name)).toEqual([MERGE_NAME, NEW_NAME, OLD_NAME]);
		expect(entries.map((entry) => entry.kind)).toEqual(["merge", "install", "install"]);
		expect(entries.map((entry) => entry.bytes)).toEqual([mergeBytes, newBytes, oldBytes]);
		expect(entries.map((entry) => entry.replacedAt)).toEqual([MERGE_STAMP_ISO, NEW_STAMP_ISO, OLD_STAMP_ISO]);
		for (const entry of entries) {
			expect(entry.removable).toBe(true);
			expect(entry.blockedReason).toBeNull();
		}
	});

	it("an absent backups folder answers an empty list", async () => {
		const { dataDir } = await makeDataRoot();
		const entries = await listPriorInstalls(dataDir, { log: QUIET_LOG });
		expect(entries).toEqual([]);
	});

	it("a LIVE pending-restore marker protects every folder of either kind — removable false with the stable reason", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		await seedPriorInstall(backupsDir, OLD_NAME, { "vibe-tavern.db": "old" });
		await seedPriorInstall(backupsDir, MERGE_NAME, { "characters/shared/avatar.png": "aside" });
		await writeMarker(dataDir, LIVE_MARKER_FIELDS);

		const entries = await listPriorInstalls(dataDir, { log: QUIET_LOG });

		expect(entries.map((entry) => entry.name)).toEqual([MERGE_NAME, OLD_NAME]);
		for (const entry of entries) {
			expect(entry.removable).toBe(false);
			expect(entry.blockedReason).toBe("protected_by_pending_restore");
		}
	});

	it("an UNREADABLE marker protects every folder the same way — the need is unknown, never proven absent", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		await seedPriorInstall(backupsDir, OLD_NAME, { "vibe-tavern.db": "old" });
		await writeFile(pendingRestoreMarkerPath(dataDir), "{ this is not json", "utf-8");

		const entries = await listPriorInstalls(dataDir, { log: QUIET_LOG });

		expect(entries[0]?.removable).toBe(false);
		expect(entries[0]?.blockedReason).toBe("protected_by_pending_restore");
	});

	it("a RESOLVED marker (swapCompleted) protects nothing — the completed copies are removable", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		await seedPriorInstall(backupsDir, OLD_NAME, { "vibe-tavern.db": "old" });
		await writeMarker(dataDir, { ...LIVE_MARKER_FIELDS, swapCompleted: true });

		const entries = await listPriorInstalls(dataDir, { log: QUIET_LOG });

		expect(entries[0]?.removable).toBe(true);
		expect(entries[0]?.blockedReason).toBeNull();
	});

	it("a plain FILE with a replaced name is listed but never removable — unsafe_prior_install_path", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		await writeFile(join(backupsDir, OLD_NAME), "just a file", "utf-8");

		const entries = await listPriorInstalls(dataDir, { log: QUIET_LOG });

		expect(entries.map((entry) => entry.name)).toEqual([OLD_NAME]);
		expect(entries[0]?.removable).toBe(false);
		expect(entries[0]?.blockedReason).toBe("unsafe_prior_install_path");
		expect(entries[0]?.bytes).toBe(Buffer.byteLength("just a file", "utf-8"));
	});

	it("a LINKED entry (a symlink, forced through the lstat seam) is listed but never removable", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		await seedPriorInstall(backupsDir, OLD_NAME, { "vibe-tavern.db": "old" });
		const linkedName = "replaced-2026-12-03T10-00-00-000Z";
		// The entry exists on disk as a plain file — what readdir can see —
		// and the seam answers for it what lstat answers for a symbolic link.
		// The classification reads the ONE lstat seam, so this pins the same
		// linked path a real symlink takes, deterministically on every OS.
		await writeFile(join(backupsDir, linkedName), "link", "utf-8");
		const entryPath = join(backupsDir, linkedName);

		const entries = await listPriorInstalls(dataDir, {
			log: QUIET_LOG,
			lstatEntry: async (path) => {
				if (path === entryPath) return { isDirectory: false, isSymbolicLink: true, size: 0 };
				return await realEntryStat(path);
			},
		});

		expect(entries.map((entry) => entry.name)).toEqual([linkedName, OLD_NAME]);
		const linked = entries.find((entry) => entry.name === linkedName);
		expect(linked?.removable).toBe(false);
		expect(linked?.blockedReason).toBe("unsafe_prior_install_path");
	});
});

describe("deletePriorInstall — the manual removal", () => {
	it("removes exactly the named folder and leaves every sibling intact", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		await seedPriorInstall(backupsDir, OLD_NAME, { "vibe-tavern.db": "old" });
		await seedPriorInstall(backupsDir, NEW_NAME, { "vibe-tavern.db": "new" });
		await writeFile(join(backupsDir, "auto-2026-12-01T10-00-00-000Z.vtbackup"), "archive", "utf-8");

		await deletePriorInstall({ name: OLD_NAME, dataDir, log: QUIET_LOG });

		expect(await Bun.file(join(backupsDir, OLD_NAME, "vibe-tavern.db")).exists()).toBe(false);
		expect(await Bun.file(join(backupsDir, NEW_NAME, "vibe-tavern.db")).exists()).toBe(true);
		expect(await Bun.file(join(backupsDir, "auto-2026-12-01T10-00-00-000Z.vtbackup")).exists()).toBe(true);
	});

	it("refuses a name outside either pattern before any path is built — invalid_prior_install_name", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		await seedPriorInstall(backupsDir, OLD_NAME, { "vibe-tavern.db": "old" });
		await seedPriorInstall(backupsDir, MERGE_NAME, { "characters/shared/avatar.png": "aside" });
		const hostileNames = [
			"../replaced-2026-12-01T10-00-00-000Z",
			`../${MERGE_NAME}`,
			`${OLD_NAME}/child`,
			`${OLD_NAME}\\sibling`,
			"replaced-not-a-stamp",
			"replaced-by-merge-not-a-stamp",
			// A shaped-but-impossible stamp normalizes to some other moment —
			// a name no writer could have encoded is refused, never removed.
			"replaced-by-merge-2026-13-40T99-99-99-999Z",
			"replaced-2026-13-40T99-99-99-999Z",
			`${OLD_NAME}.vtbackup`,
			"replaced-",
			"replaced-by-merge-",
			"",
		];

		for (const name of hostileNames) {
			try {
				await deletePriorInstall({ name, dataDir, log: QUIET_LOG });
				throw new Error(`the hostile name was not refused: ${JSON.stringify(name)}`);
			} catch (error) {
				if (error instanceof Error && error.message.startsWith("the hostile name was not refused")) throw error;
				expect((error as { details?: Record<string, unknown> }).details?.["reason"], name).toBe("invalid_prior_install_name");
			}
		}
		// Nothing was removed.
		expect(await Bun.file(join(backupsDir, OLD_NAME, "vibe-tavern.db")).exists()).toBe(true);
		expect(await Bun.file(join(backupsDir, MERGE_NAME, "characters", "shared", "avatar.png")).exists()).toBe(true);
	});

	it("removes a merge-kind folder by its own name — the files a merge overwrote go the same way", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		await seedPriorInstall(backupsDir, MERGE_NAME, { "characters/shared/avatar.png": "aside" });
		await seedPriorInstall(backupsDir, OLD_NAME, { "vibe-tavern.db": "old" });

		await deletePriorInstall({ name: MERGE_NAME, dataDir, log: QUIET_LOG });

		expect(await Bun.file(join(backupsDir, MERGE_NAME, "characters", "shared", "avatar.png")).exists()).toBe(false);
		// The sibling of the other kind stays.
		expect(await Bun.file(join(backupsDir, OLD_NAME, "vibe-tavern.db")).exists()).toBe(true);
	});

	it("answers the named NotFound for a right-shaped name with no folder", async () => {
		const { dataDir } = await makeDataRoot();
		try {
			await deletePriorInstall({ name: "replaced-2026-12-05T10-00-00-000Z", dataDir, log: QUIET_LOG });
			throw new Error("the unknown name was not refused");
		} catch (error) {
			if (error instanceof Error && error.message === "the unknown name was not refused") throw error;
			expect((error as { kind?: string }).kind).toBe("NotFound");
			expect((error as { details?: Record<string, unknown> }).details?.["reason"]).toBe("prior_install_not_found");
		}
	});

	it("refuses to remove a plain FILE named like a folder — unsafe_prior_install_path; the file survives", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		await writeFile(join(backupsDir, OLD_NAME), "just a file", "utf-8");

		try {
			await deletePriorInstall({ name: OLD_NAME, dataDir, log: QUIET_LOG });
			throw new Error("the plain file was not refused");
		} catch (error) {
			if (error instanceof Error && error.message === "the plain file was not refused") throw error;
			expect((error as { details?: Record<string, unknown> }).details?.["reason"]).toBe("unsafe_prior_install_path");
		}
		expect(await Bun.file(join(backupsDir, OLD_NAME)).exists()).toBe(true);
	});

	it("refuses a LINKED entry before any removal — a planted target survives untouched", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		// The entry path does not exist on disk; the seam makes it read as a
		// symlink pointing at the planted target. A removal that followed the
		// link would erase the target's content; the refusal must land first.
		const linkedName = "replaced-2026-12-04T10-00-00-000Z";
		const targetDir = join(await mkdtemp(join(tmpdir(), "vt-prior-installs-target-")), "real-install");
		await mkdir(targetDir, { recursive: true });
		await writeFile(join(targetDir, "vibe-tavern.db"), "the only copy", "utf-8");
		const entryPath = join(backupsDir, linkedName);

		try {
			await deletePriorInstall({
				name: linkedName,
				dataDir,
				log: QUIET_LOG,
				lstatEntry: async (path) => {
					if (path === entryPath) return { isDirectory: false, isSymbolicLink: true, size: 0 };
					return await realEntryStat(path);
				},
			});
			throw new Error("the linked entry was not refused");
		} catch (error) {
			if (error instanceof Error && error.message === "the linked entry was not refused") throw error;
			expect((error as { details?: Record<string, unknown> }).details?.["reason"]).toBe("unsafe_prior_install_path");
		}
		expect(await Bun.file(join(targetDir, "vibe-tavern.db")).exists()).toBe(true);
	});

	it("rechecks recovery ownership AT DELETION TIME — a marker staged after the list still refuses", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		await seedPriorInstall(backupsDir, OLD_NAME, { "vibe-tavern.db": "old" });
		// The list answered removable a moment before...
		const before = await listPriorInstalls(dataDir, { log: QUIET_LOG });
		expect(before[0]?.removable).toBe(true);
		// ...and then a restore was staged on another device.
		await writeMarker(dataDir, LIVE_MARKER_FIELDS);

		try {
			await deletePriorInstall({ name: OLD_NAME, dataDir, log: QUIET_LOG });
			throw new Error("the deletion-time recheck did not refuse");
		} catch (error) {
			if (error instanceof Error && error.message === "the deletion-time recheck did not refuse") throw error;
			expect((error as { details?: Record<string, unknown> }).details?.["reason"]).toBe("protected_by_pending_restore");
		}
		expect(await Bun.file(join(backupsDir, OLD_NAME, "vibe-tavern.db")).exists()).toBe(true);
	});

	it("an UNREADABLE marker refuses the delete — the need is unknown", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		await seedPriorInstall(backupsDir, OLD_NAME, { "vibe-tavern.db": "old" });
		await writeFile(pendingRestoreMarkerPath(dataDir), "{ this is not json", "utf-8");

		try {
			await deletePriorInstall({ name: OLD_NAME, dataDir, log: QUIET_LOG });
			throw new Error("the unreadable marker did not refuse the delete");
		} catch (error) {
			if (error instanceof Error && error.message === "the unreadable marker did not refuse the delete") throw error;
			expect((error as { details?: Record<string, unknown> }).details?.["reason"]).toBe("protected_by_pending_restore");
		}
		expect(await Bun.file(join(backupsDir, OLD_NAME, "vibe-tavern.db")).exists()).toBe(true);
	});

	it("a RESOLVED marker (swapCompleted) does not refuse — the completed copy is removable", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		await seedPriorInstall(backupsDir, OLD_NAME, { "vibe-tavern.db": "old" });
		await writeMarker(dataDir, { ...LIVE_MARKER_FIELDS, swapCompleted: true });

		await deletePriorInstall({ name: OLD_NAME, dataDir, log: QUIET_LOG });

		expect(await Bun.file(join(backupsDir, OLD_NAME, "vibe-tavern.db")).exists()).toBe(false);
	});

	// The owner's decision on the review's choice 5: NO automatic deletion.
	// Retention is the one automatic remover in backups/ — pin that it never
	// touches a replaced folder even when every restore point is excess.
	it("no automatic deletion: retention with keepCount 0 removes restore points but never a replaced folder", async () => {
		const { dataDir, backupsDir } = await makeDataRoot();
		await seedPriorInstall(backupsDir, OLD_NAME, { "vibe-tavern.db": "old" });
		await writeFile(join(backupsDir, "pre-restore-2026-12-01T10-00-00-000Z.vtbackup"), "point", "utf-8");

		const removed = await retainRestorePoints(backupsDir, 0, QUIET_LOG);

		expect(removed).toEqual(["pre-restore-2026-12-01T10-00-00-000Z.vtbackup"]);
		expect(await Bun.file(join(backupsDir, OLD_NAME, "vibe-tavern.db")).exists()).toBe(true);
	});
});
