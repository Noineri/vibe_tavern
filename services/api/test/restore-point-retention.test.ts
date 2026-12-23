/**
 * RV-3_recovery_boot — restore-point retention spares what a live
 * pending-restore marker names (DATA_BACKUP_RESTORE_PLAN wave 9, item 3).
 *
 * THE pin of this unit's cleanup search: before the live-marker refusal, a
 * boot whose swap had failed CONTINUED past the hook, the reconcile gate
 * wrote a fresh restore point, and `retainRestorePoints` — keeping the
 * newest three — removed the OLDEST one, which the kept marker named as its
 * rollback fallback. The rollback material a live marker references is no
 * longer removable: the named file survives, the excess falls on the next
 * oldest, and the spared removal is logged. A resolved marker (a
 * finished-outcome record) protects nothing — its swap can never run again;
 * a live but unreadable marker removes nothing at all, because the need is
 * unknown, never proven absent.
 *
 * The no-marker case pins the ORIGINAL contract (newest N kept, oldest
 * first) on the same boundary, so the spare is provably an addition, not a
 * rewrite. RV-4 extends the spare to the marker's `sourceArchive` — the
 * selected archive is protected during retention too (plan item 4). Every
 * marker file is written directly (raw JSON) — retention reads the disk's
 * truth, exactly as the sweep does. mkdtemp `vt-restore-retention-` roots;
 * no manual rm.
 */
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	isMergeAsideDirName,
	isReplacedDirName,
	parseMergeAsideDirTimestamp,
	parseReplacedDirTimestamp,
	retainRestorePoints,
} from "../src/domain/backup/restore-point-retention.js";
import { pendingRestoreMarkerPath } from "../src/domain/backup/pending-restore-marker-live.js";

/** Restore-point names with DISTINCT chronological stamps — retention's own
 *  whole-name pattern (the module's fixture discipline: names its parser
 *  accepts, timestamps sortable oldest → newest). */
const NAMES = [
	"pre-restore-2026-12-01T10-00-00-000Z.vtbackup",
	"pre-restore-2026-12-02T10-00-00-000Z.vtbackup",
	"pre-restore-2026-12-03T10-00-00-000Z.vtbackup",
	"pre-restore-2026-12-04T10-00-00-000Z.vtbackup",
];

async function makeBackupsDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "vt-restore-retention-"));
	const backupsDir = join(dir, "backups");
	await mkdir(backupsDir, { recursive: true });
	return backupsDir;
}

async function seedRestorePoints(backupsDir: string): Promise<void> {
	for (const [index, name] of NAMES.entries()) {
		await writeFile(join(backupsDir, name), `restore-point bytes ${index}`, "utf-8");
	}
}

async function writeMarker(backupsDir: string, fields: Record<string, unknown>): Promise<void> {
	await writeFile(
		pendingRestoreMarkerPath(join(backupsDir, "..")),
		`${JSON.stringify({ markerVersion: 1, mode: "replace", ...fields })}\n`,
		"utf-8",
	);
}

const QUIET_LOG = (): void => {};

describe("retainRestorePoints — RV-3: a live marker's restore point survives", () => {
	it("THE pin: the marker-named oldest restore point is spared; the excess falls on the next oldest", async () => {
		const backupsDir = await makeBackupsDir();
		await seedRestorePoints(backupsDir);
		// The failed swap's live marker — its rollback fallback IS the oldest
		// point, the one pre-RV-3 retention removed.
		await writeMarker(backupsDir, {
			extractionDir: "backups/staging/11111111-2222-3333-4444-555555555555/extracted",
			restorePoint: NAMES[0],
		});
		const lines: string[] = [];
		const removed = await retainRestorePoints(backupsDir, 3, (message) => lines.push(message));

		// Four points, keep 3, one excess — and the excess is taken from the
		// SECOND oldest, never from the named one.
		expect(removed).toEqual([NAMES[1]]);
		for (const name of NAMES) {
			if (name !== NAMES[1]) {
				await expect(Bun.file(join(backupsDir, name)).exists()).resolves.toBe(true);
			}
		}
		// The spare is a logged decision, never a silent skip.
		expect(lines.join("\n")).toContain(NAMES[0]);
	});

	it("without a marker the original contract stands — newest N kept, oldest removed first", async () => {
		const backupsDir = await makeBackupsDir();
		await seedRestorePoints(backupsDir);
		const removed = await retainRestorePoints(backupsDir, 3, QUIET_LOG);
		expect(removed).toEqual([NAMES[0]]);
	});

	it("a resolved marker (a finished-outcome record) protects nothing — its swap can never run again", async () => {
		const backupsDir = await makeBackupsDir();
		await seedRestorePoints(backupsDir);
		await writeMarker(backupsDir, {
			extractionDir: "backups/staging/11111111-2222-3333-4444-555555555555/extracted",
			restorePoint: NAMES[0],
			swapCompleted: true,
		});
		const removed = await retainRestorePoints(backupsDir, 3, QUIET_LOG);
		expect(removed).toEqual([NAMES[0]]);
	});

	it("a live but unreadable marker removes NOTHING — the need is unknown, never proven absent", async () => {
		const backupsDir = await makeBackupsDir();
		await seedRestorePoints(backupsDir);
		await writeFile(pendingRestoreMarkerPath(join(backupsDir, "..")), "{ this is not json", "utf-8");
		const removed = await retainRestorePoints(backupsDir, 3, QUIET_LOG);
		expect(removed).toEqual([]);
	});

	it("a live recovery marker (a null restore point by definition) names no file — retention proceeds", async () => {
		const backupsDir = await makeBackupsDir();
		await seedRestorePoints(backupsDir);
		await writeMarker(backupsDir, {
			origin: "recovery",
			extractionDir: "backups/staging/11111111-2222-3333-4444-555555555555/extracted",
			restorePoint: null,
		});
		const removed = await retainRestorePoints(backupsDir, 3, QUIET_LOG);
		expect(removed).toEqual([NAMES[0]]);
	});

	it("the spared point still counts toward the keep count — the excess comes from the oldest unnamed", async () => {
		const backupsDir = await makeBackupsDir();
		await seedRestorePoints(backupsDir);
		// The named point is the NEWEST (the staging's own restore point): one
		// excess still falls, on the oldest unnamed.
		await writeMarker(backupsDir, {
			extractionDir: "backups/staging/11111111-2222-3333-4444-555555555555/extracted",
			restorePoint: NAMES[3],
		});
		const removed = await retainRestorePoints(backupsDir, 3, QUIET_LOG);
		expect(removed).toEqual([NAMES[0]]);
	});

	// RV-4: the marker's SOURCE archive is protected material too — the
	// selected archive is spared during retention (plan item 4), and the
	// excess falls on the next oldest unnamed point so the count still holds.
	it("RV-4: the marker's source archive is spared the same way — the excess falls on the next oldest unnamed", async () => {
		const backupsDir = await makeBackupsDir();
		await seedRestorePoints(backupsDir);
		// The pending restore was staged FROM the oldest point (an old restore
		// point re-staged from the list) while its rollback fallback is the
		// newest: BOTH names are protected.
		await writeMarker(backupsDir, {
			extractionDir: "backups/staging/11111111-2222-3333-4444-555555555555/extracted",
			restorePoint: NAMES[3],
			sourceArchive: NAMES[0],
		});
		const lines: string[] = [];
		const removed = await retainRestorePoints(backupsDir, 3, (message) => lines.push(message));

		// Four points, keep 3, one excess — taken from the SECOND oldest, never
		// from the named source.
		expect(removed).toEqual([NAMES[1]]);
		for (const name of NAMES) {
			if (name !== NAMES[1]) {
				await expect(Bun.file(join(backupsDir, name)).exists()).resolves.toBe(true);
			}
		}
		// The spare is a logged decision, never a silent skip.
		expect(lines.join("\n")).toContain(NAMES[0]);
	});

	// A source archive whose name is not a restore-point name (the common
	// listed restore's auto backup) is never in this retention's delete set,
	// so it protects nothing here.
	it("RV-4: a source archive that is not a restore-point name spares nothing here — retention proceeds", async () => {
		const backupsDir = await makeBackupsDir();
		await seedRestorePoints(backupsDir);
		await writeMarker(backupsDir, {
			origin: "recovery",
			extractionDir: "backups/staging/11111111-2222-3333-4444-555555555555/extracted",
			restorePoint: null,
			sourceArchive: "auto-2026-12-01T00-00-00-000Z.vtbackup",
		});
		const removed = await retainRestorePoints(backupsDir, 3, QUIET_LOG);
		expect(removed).toEqual([NAMES[0]]);
	});
});

// The owner's decision of 2026-12-23: the live merge's aside folder takes a
// name of its own (`replaced-by-merge-<stamp>`), so the Data section's list
// can tell the files a merge overwrote from a swap's prior install, and the
// start-up swap's own scan (which reads `replaced-` names only) never meets
// a merge's leftover under the swap's name. The two whole-name patterns are
// built from the ONE stamp pattern in the module — each name matches its own
// pattern and never the other's.
describe("the merge's aside name — its own pattern beside the swap's", () => {
	const SWAP_NAME = "replaced-2026-12-01T10-00-00-000Z";
	const MERGE_NAME = "replaced-by-merge-2026-12-01T10-00-00-000Z";
	const MERGE_STAMP_ISO = "2026-12-01T10:00:00.000Z";

	it("the merge's name matches its own pattern and NOT the swap's — the kinds never blur", () => {
		expect(isMergeAsideDirName(MERGE_NAME)).toBe(true);
		expect(isReplacedDirName(MERGE_NAME)).toBe(false);
	});

	it("the swap's name does not match the merge's pattern", () => {
		expect(isReplacedDirName(SWAP_NAME)).toBe(true);
		expect(isMergeAsideDirName(SWAP_NAME)).toBe(false);
	});

	it("the merge parser answers the stamp's moment — and null for anything else, including the swap's name, a foreign shape and a shaped-but-impossible stamp", () => {
		expect(parseMergeAsideDirTimestamp(MERGE_NAME)).toBe(Date.parse(MERGE_STAMP_ISO));
		expect(parseMergeAsideDirTimestamp(SWAP_NAME)).toBeNull();
		expect(parseMergeAsideDirTimestamp("replaced-by-merge-not-a-stamp")).toBeNull();
		expect(parseMergeAsideDirTimestamp(`../${MERGE_NAME}`)).toBeNull();
		// A stamp whose calendar fields cannot round-trip normalizes to some
		// other moment — a name no writer could have encoded is not a folder
		// name of this kind.
		expect(parseMergeAsideDirTimestamp("replaced-by-merge-2026-13-40T99-99-99-999Z")).toBeNull();
		// The swap parser keeps the same truth for its own pattern.
		expect(parseReplacedDirTimestamp(SWAP_NAME)).toBe(Date.parse(MERGE_STAMP_ISO));
		expect(parseReplacedDirTimestamp(MERGE_NAME)).toBeNull();
		expect(parseReplacedDirTimestamp("replaced-2026-13-40T99-99-99-999Z")).toBeNull();
	});
});
