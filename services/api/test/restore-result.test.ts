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
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import {
	pendingRestoreResultPath,
	writeResultBestEffort,
	type PendingRestoreResult,
} from "../src/server/restore-result.js";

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
