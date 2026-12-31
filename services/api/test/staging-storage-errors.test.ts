/**
 * RV-5b — the staging boundary's storage-error vocabulary: the classifier's
 * mapping, the probe seam's room ask, and the real probe's contract on the
 * installed runtime. Pure module pins — the staging functions that USE them
 * are pinned where the seams are reachable (upload-staging.test.ts for the
 * append write seam, backup-validator.test.ts for the extraction boundary,
 * restore-stage.test.ts and live-merge-restore.test.ts through the real
 * stagings, and the route suites for the wire envelope).
 *
 * No disk is ever filled: the probe seam answers "not enough", the write
 * seams throw the system's own no-space error, and the numbers are the
 * tests' to inject (the plan's rule for this unit).
 */
import { describe, it, expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, statfs } from "node:fs/promises";import { tmpdir } from "node:os";
import { join } from "node:path";
import { DomainError, isDomainError } from "../src/shared/errors.js";
import {
	STAGING_SPACE_MARGIN_BYTES,
	assertStagingRoom,
	classifyStorageFailure,
	statFreeBytes,
	type StatFreeBytes,
} from "../src/domain/backup/storage-errors.js";

/** A raw system error carrying an errno `code` — the shape node's fs and
 *  Bun's io answer with when the volume refuses. */
function errnoError(code: string, message: string): Error {
	return Object.assign(new Error(message), { code });
}

/** Run an async call, resolve it into either its rejection or null. */
async function caughtRejection(run: () => Promise<unknown>): Promise<unknown> {
	try {
		await run();
	} catch (error) {
		return error;
	}
	return null;
}

/** Unwrap a caught rejection into its DomainError or fail the test. */
function expectDomainError(caught: unknown): DomainError {
	expect(caught).not.toBeNull();
	if (!isDomainError(caught)) throw new Error(`expected a DomainError, got: ${String(caught)}`);
	return caught;
}

describe("classifyStorageFailure", () => {
	it("names a no-space failure: the Storage kind, the insufficient_space reason, the system code and the path in details", () => {
		const error = expectDomainError(
			classifyStorageFailure(errnoError("ENOSPC", "no space left on device"), "/staging/upload/archive.vtbackup"),
		);
		expect(error.kind).toBe("Storage");
		expect(error.details?.reason).toBe("insufficient_space");
		expect(error.details?.code).toBe("ENOSPC");
		expect(error.details?.path).toBe("/staging/upload/archive.vtbackup");
		// The quota and per-file-limit failures are the same "cannot hold it"
		// family — the same reason, their own code.
		for (const code of ["EDQUOT", "EFBIG"]) {
			const quota = expectDomainError(classifyStorageFailure(errnoError(code, "quota"), undefined));
			expect(quota.kind).toBe("Storage");
			expect(quota.details?.reason).toBe("insufficient_space");
			expect(quota.details?.code).toBe(code);
		}
	});

	it("names the other volume failures (a denied permission, an I/O error) as storage_failure with the system code", () => {
		for (const code of ["EACCES", "EPERM", "EROFS", "EIO", "EMFILE", "ENFILE"]) {
			const error = expectDomainError(classifyStorageFailure(errnoError(code, "the volume refused"), "dest"));
			expect(error.kind).toBe("Storage");
			expect(error.details?.reason).toBe("storage_failure");
			expect(error.details?.code).toBe(code);
			expect(error.details?.path).toBe("dest");
		}
	});

	it("never re-classifies an already-named DomainError — a validator refusal passes through untouched", () => {
		const named = new DomainError({ kind: "Unprocessable", message: "not a backup", details: { reason: "corrupt_archive" } });
		expect(classifyStorageFailure(named)).toBeNull();
	});

	it("answers null for everything that is not a storage failure — the raw error stays itself", () => {
		expect(classifyStorageFailure(new Error("plain failure"))).toBeNull();
		expect(classifyStorageFailure(errnoError("ENOENT", "gone"))).toBeNull();
		expect(classifyStorageFailure(errnoError("EISDIR", "a directory"))).toBeNull();
		expect(classifyStorageFailure(errnoError("EBUSY", "the Windows handle linger"))).toBeNull();
		expect(classifyStorageFailure("a string thrown")).toBeNull();
		expect(classifyStorageFailure(undefined)).toBeNull();
		expect(classifyStorageFailure(null)).toBeNull();
	});
});

describe("assertStagingRoom", () => {
	const PATH = "/staging/volume/dir";

	it("passes when the volume answers at least the required bytes", async () => {
		const probe: StatFreeBytes = async () => 1024;
		await assertStagingRoom({ path: PATH, requiredBytes: 1024, statFree: probe });
		await assertStagingRoom({ path: PATH, requiredBytes: 1, statFree: probe });
	});

	it("refuses with the named insufficient_space refusal carrying both sides of the comparison", async () => {
		const probe: StatFreeBytes = async () => 4096;
		const caught = await caughtRejection(() => assertStagingRoom({ path: PATH, requiredBytes: 8192, statFree: probe }));
		const error = expectDomainError(caught);
		expect(error.kind).toBe("Storage");
		expect(error.details?.reason).toBe("insufficient_space");
		expect(error.details?.requiredBytes).toBe(8192);
		expect(error.details?.freeBytes).toBe(4096);
		expect(error.details?.path).toBe(PATH);
	});

	it("a probe that fails does not refuse — the need is unknown, never proven absent", async () => {
		// The room check refuses only on POSITIVE knowledge of insufficiency;
		// a probe that cannot answer (a vanished mount point, a statfs error)
		// lets the staging proceed — a write that then fails is classified at
		// the boundary into the same named vocabulary.
		const brokenProbe: StatFreeBytes = async () => {
			throw errnoError("EACCES", "the probe itself was refused");
		};
		await assertStagingRoom({ path: PATH, requiredBytes: 1 << 30, statFree: brokenProbe });
	});
});

describe("statFreeBytes — the real probe on the installed runtime", () => {
	it("answers a positive free-byte count for a directory on this volume", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-storage-errors-"));
		const free = await statFreeBytes(root);
		expect(Number.isSafeInteger(free)).toBe(true);
		expect(free).toBeGreaterThan(0);
	});

	it("answers the nearest existing ancestor's volume for a path that does not exist yet (DS-17)", async () => {
		// The destination folder a copy names usually does not exist yet;
		// statfs refuses a missing path with ENOENT, so the probe walks up
		// to the nearest existing folder — the volume the folder will be
		// created on — and answers its numbers.
		const root = await mkdtemp(join(tmpdir(), "vt-storage-errors-"));
		const calls: string[] = [];
		let sampledBytes = 0;
		const target = join(root, "arrives", "later");
		const free = await statFreeBytes(target, async (path) => {
			calls.push(path);
			const stats = await statfs(path);
			sampledBytes = Number(stats.bavail) * Number(stats.bsize);
			return stats;
		});
		expect(calls).toEqual([target, join(root, "arrives"), root]);
		expect(free).toBe(sampledBytes);
		expect(free).toBeGreaterThan(0);
	});

	it("answers a file's volume when the nearest existing ancestor is a file", async () => {
		// statfs answers a file's path with the file's volume the same way
		// it answers a folder's — the probe accepts that: a folder cannot be
		// created under a file (that failure surfaces later as the copy's
		// own error), and the probe's only job is the volume's bytes.
		const root = await mkdtemp(join(tmpdir(), "vt-storage-errors-"));
		const file = join(root, "occupied.txt");
		await Bun.write(file, "x");
		const calls: string[] = [];
		let sampledBytes = 0;
		const target = join(file, "under-it");
		const free = await statFreeBytes(target, async (path) => {
			calls.push(path);
			const stats = await statfs(path);
			sampledBytes = Number(stats.bavail) * Number(stats.bsize);
			return stats;
		});
		expect(calls).toEqual([target, file]);
		expect(free).toBe(sampledBytes);
	});

	it("refuses a blank path — no volume is named", async () => {
		await expect(statFreeBytes("")).rejects.toThrow();
	});

	it("refuses a path whose every ancestor is missing — no volume answers", async () => {
		// Reachable only where a volume root itself can be missing (an
		// unmounted drive). On Windows a missing drive letter is discovered
		// at runtime — no machine assumption is baked in; on POSIX the root
		// always exists, so the walk always finds an ancestor and there is
		// nothing to construct.
		if (process.platform !== "win32") return;
		const missingDrive = [..."CDEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => `${letter}:\\`).find((rootPath) => !existsSync(rootPath));
		if (missingDrive === undefined) return; // every letter is mounted — nothing to probe with
		await expect(statFreeBytes(join(missingDrive, "arrives", "later"))).rejects.toThrow();
	});
});

describe("the margin stays small", () => {
	it("the room ask is the bytes plus a fixed margin measured in tens of MiB, not fractions of the need", () => {
		// A refusal that was not inevitable blocks a repair (the owner's rule
		// of 2026-12-12): the margin guards filesystem slack only. Pinned so a
		// "safer-feeling" growth of the margin is a deliberate decision.
		expect(STAGING_SPACE_MARGIN_BYTES).toBe(16 * 1024 * 1024);
	});
});
