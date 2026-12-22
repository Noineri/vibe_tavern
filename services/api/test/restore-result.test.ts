/**
 * The recorded restore outcome's write (SU-12/A3) — `writeResultBestEffort`
 * replaces the result file through the ONE atomic write (`writeFileAtomic`:
 * Bun.write to the `.tmp-` path, then the bounded-retry rename). The defect
 * it absorbs: on Windows `Bun.write` resolves before its own handle is gone,
 * so REPLACING a result file that was itself just written fails with EPERM
 * for under a millisecond usually (0.2% of replaces under load, the longest
 * 63 ms) — and this write is BEST-EFFORT by contract, so a bare rename did
 * not throw: the record was silently lost while the swap's outcome still
 * rode the hook's return value. The pin holds the result file open with a
 * read handle (the same block a scanner or the write's own lingering handle
 * produces) and requires the new record to land and no log line to appear.
 * On POSIX a read handle does not block a rename, so the hold is inert
 * there and the pin pins the bytes alone.
 */
import { closeSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import {
	pendingRestoreResultPath,
	readPendingRestoreResult,
	writeResultBestEffort,
	type PendingRestoreResult,
} from "../src/server/restore-result.js";
import type { MergeAccounting } from "../src/domain/backup/merge-accounting.js";

function resultWith(status: PendingRestoreResult["status"]): PendingRestoreResult {
	return {
		resultVersion: 1,
		status,
		mode: "replace",
		nonce: "nonce-su12a3-result",
		restorePoint: "pre-restore-su12a3.vtbackup",
		reason: null,
		detail: null,
		movedAsideDir: "replaced-su12a3",
		appliedCount: 4,
		finishedAt: "2026-12-09T00:00:00.000Z",
	};
}

describe("writeResultBestEffort — the recorded outcome's atomic write (SU-12/A3)", () => {
	it("replaces a result file held open by a read handle shortly after the call — the new record is on disk", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-restore-result-"));
		await mkdir(join(dataDir, "backups"), { recursive: true });
		const resultPath = pendingRestoreResultPath(dataDir);
		await Bun.write(resultPath, `${JSON.stringify(resultWith("rolled-back"), null, 2)}\n`);
		const logLines: Array<{ message: string; error: unknown }> = [];

		const handle = openSync(resultPath, "r");
		let released = false;
		const release = (): void => {
			if (released) return;
			released = true;
			closeSync(handle);
		};
		try {
			setTimeout(release, 5); // gone before the retry's second attempt (30 ms)
			await writeResultBestEffort(
				(message, error) => logLines.push({ message, error }),
				dataDir,
				resultWith("applied"),
			);
			// The NEW record is on disk — the best-effort write did not fail.
			const onDisk = JSON.parse(await readFile(resultPath, "utf-8")) as PendingRestoreResult;
			expect(onDisk.status).toBe("applied");
			expect(onDisk.nonce).toBe("nonce-su12a3-result");
			// And nothing was logged: a swallowed failure would show here first.
			expect(logLines).toEqual([]);
		} finally {
			release();
		}
	});
});

// ─── RV-11: the merge accounting rides the record — a record without the
// ─── new fields still reads, and a damaged one reads without them.

const accountingWith = (inserted: number): MergeAccounting => ({
	conflictPolicy: "take-backup",
	applied: { inserted, overwritten: 2, keptBoth: 0 },
	skippedEntities: { experience_copilot_threads: 1 },
	skippedRows: {},
	skippedJsonDocuments: { "chats.auto_summary_config_json": 1 },
	promotedDependents: {},
	restoredTraceRows: {},
	lostDependentRows: {},
	missingFileItems: [{ root: "coauthor/skills", id: "gone-skill" }],
	fileItems: { inserted: 1, overwritten: 0, keptBoth: 0, total: 1 },
	previewDrift: ["library_changed_during_staging"],
});

describe("readPendingRestoreResult — the merge accounting field (RV-11)", () => {
	it("reads a record written before the field existed — no accounting, everything else intact", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-restore-result-old-"));
		await mkdir(join(dataDir, "backups"), { recursive: true });
		const record = { ...resultWith("applied") };
		await writeFile(pendingRestoreResultPath(dataDir), `${JSON.stringify(record, null, 2)}\n`);
		const read = await readPendingRestoreResult(dataDir);
		expect(read).not.toBeNull();
		expect(read?.status).toBe("applied");
		expect(read?.appliedCount).toBe(4);
		expect(read?.mergeAccounting).toBeUndefined();
	});

	it("reads a record carrying an accounting field-by-field", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-restore-result-acc-"));
		await mkdir(join(dataDir, "backups"), { recursive: true });
		const accounting = accountingWith(4);
		const record: PendingRestoreResult = { ...resultWith("applied"), mergeAccounting: accounting };
		await writeFile(pendingRestoreResultPath(dataDir), `${JSON.stringify(record, null, 2)}\n`);
		const read = await readPendingRestoreResult(dataDir);
		expect(read?.mergeAccounting).toEqual(accounting);
	});

	it("drops a damaged accounting — a status display, not a data source", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-restore-result-junk-"));
		await mkdir(join(dataDir, "backups"), { recursive: true });
		const damaged = {
			...resultWith("applied"),
			mergeAccounting: { ...accountingWith(4), applied: { inserted: "many", overwritten: 0, keptBoth: 0 } },
		};
		await writeFile(pendingRestoreResultPath(dataDir), `${JSON.stringify(damaged, null, 2)}\n`);
		const read = await readPendingRestoreResult(dataDir);
		expect(read).not.toBeNull();
		expect(read?.status).toBe("applied");
		expect(read?.mergeAccounting).toBeUndefined();
	});
});

// ─── BR-13c: the live merge's failed file operations ride the record —
// ─── read back as written, dropped when damaged, absent when all landed.

describe("readPendingRestoreResult — the failedFiles field (BR-13c)", () => {
	it("reads failedFiles back as it was written, entry by entry", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-restore-result-failed-"));
		await mkdir(join(dataDir, "backups"), { recursive: true });
		const failedFiles = [
			{ name: "characters/shared-hero-2", reason: "fixture rename failure at the into-place move" },
			{ name: "themes/gone-theme.css", reason: "the staged copy is missing" },
		];
		const record: PendingRestoreResult = { ...resultWith("applied"), mode: "merge", failedFiles };
		await writeFile(pendingRestoreResultPath(dataDir), `${JSON.stringify(record, null, 2)}\n`);
		const read = await readPendingRestoreResult(dataDir);
		expect(read?.failedFiles).toEqual(failedFiles);
		// Every other field stayed intact beside it.
		expect(read?.status).toBe("applied");
		expect(read?.mode).toBe("merge");
	});

	it("answers no failedFiles field when the record carries none — every operation landed", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-restore-result-clean-"));
		await mkdir(join(dataDir, "backups"), { recursive: true });
		await writeFile(pendingRestoreResultPath(dataDir), `${JSON.stringify(resultWith("applied"), null, 2)}\n`);
		const read = await readPendingRestoreResult(dataDir);
		expect(read).not.toBeNull();
		expect(read?.failedFiles).toBeUndefined();
	});

	it("drops a damaged failedFiles — a status display, not a data source", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-restore-result-failed-junk-"));
		await mkdir(join(dataDir, "backups"), { recursive: true });
		for (const damaged of [
			{ failedFiles: "characters/shared-hero-2" },
			{ failedFiles: [{ name: "characters/shared-hero-2" }] },
			{ failedFiles: [{ name: 7, reason: "fixture" }] },
			{ failedFiles: [{ name: "characters/shared-hero-2", reason: null }] },
			{ failedFiles: ["a string entry"] },
		]) {
			await writeFile(pendingRestoreResultPath(dataDir), `${JSON.stringify({ ...resultWith("applied"), ...damaged }, null, 2)}\n`);
			const read = await readPendingRestoreResult(dataDir);
			expect(read, JSON.stringify(damaged)).not.toBeNull();
			expect(read?.failedFiles, JSON.stringify(damaged)).toBeUndefined();
		}
	});
});
