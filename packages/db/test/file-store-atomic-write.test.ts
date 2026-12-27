/** writeFileAtomic (file-store, SU-12/A3) — ONE atomic write: Bun.write to a
 * temp path, then renameWithRetry into place. The measured defect it absorbs
 * (supervisor, 2026-12-09, bun 1.4.4 on Windows): Bun.write resolves BEFORE
 * its own handle is gone, so REPLACING a file that was itself just written
 * fails with EPERM for under a millisecond usually (27 of 12,000 replaces
 * under load, the longest 62.75 ms) — and an ordinary open read handle on
 * the destination blocks the replacing rename the same way (measured fact 4),
 * which is how these pins hold the failure window open.
 * The hold blocking a rename is Windows semantics: the hold-window pins are
 * Windows-only (the smallest honest scope), the plain-write pins run
 * everywhere.
 * HOW each pin holds: a writeFileAtomic pin may release its hold from a
 * timer — the write's retries and that release ride the same event loop,
 * so their order keeps under load (holdOpen below). A pin on a BARE rename
 * must not: a bare rename has no retry timer, its one syscall rides the fs
 * threadpool unordered against any release timer, and under the full-gate
 * load it once landed after the timer had closed the handle (gate red
 * 2026-12-27, ds-14.1 round 1 — the rename succeeded and the pin stopped
 * pinning). Those pins hold the handle through the whole awaited call and
 * close it in finally. */
import { closeSync, openSync } from "node:fs";
import { mkdtemp, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { writeFileAtomic } from "../src/file-store.js";

const IS_WINDOWS = process.platform === "win32";

/** Open a read handle on `path` and release it from a timer `afterMs` in —
 * both timers ride the same event loop, so the write's retries and the
 * release keep their order under load. The returned release() is idempotent
 * and the test's finally always calls it too: the handle is never leaked. */
function holdOpen(path: string, afterMs: number): { release: () => void } {
	const handle = openSync(path, "r");
	let released = false;
	const release = (): void => {
		if (released) return;
		released = true;
		closeSync(handle);
	};
	setTimeout(release, afterMs);
	return { release };
}

test.skipIf(!IS_WINDOWS)("control — a bare replacing rename over a destination held by a read handle fails with EPERM", async () => {
	const root = await mkdtemp(join(tmpdir(), "vt-atomic-write-"));
	const target = join(root, "target.json");
	const source = join(root, "source.json");
	await Bun.write(target, "old-bytes");
	await Bun.write(source, "moved-source");

	// Held through the WHOLE await, closed in finally — never a timed
	// release: a bare rename has no retry timer to order one against (the
	// 50 ms one lost that race once under the gate's load). The invariant
	// is read at the moment it holds.
	const handle = openSync(target, "r");
	try {
		await expect(rename(source, target)).rejects.toThrow("EPERM");
		// The blocked rename never landed.
		expect(await Bun.file(target).text()).toBe("old-bytes");
	} finally {
		closeSync(handle);
	}
});

test("a destination held open shortly past the call still receives the new bytes", async () => {
	const root = await mkdtemp(join(tmpdir(), "vt-atomic-write-"));
	const target = join(root, "target.json");
	const temp = join(root, ".tmp-target.json");
	await Bun.write(target, "old-bytes");

	// Released at 5 ms — the retry's second attempt comes at 30 ms, so the
	// bounded retry absorbs exactly the hold a just-written file's own
	// lingering handle produces (under a millisecond usually, longest 63 ms).
	const { release } = holdOpen(target, 5);
	try {
		await writeFileAtomic(temp, target, "new-bytes");
		expect(await Bun.file(target).text()).toBe("new-bytes");
		expect(await Bun.file(temp).exists()).toBe(false);
	} finally {
		release();
	}
});

test.skipIf(!IS_WINDOWS)("a destination held past the whole retry budget still fails with EPERM — nothing hangs", async () => {
	const root = await mkdtemp(join(tmpdir(), "vt-atomic-write-"));
	const target = join(root, "target.json");
	const temp = join(root, ".tmp-target.json");
	await Bun.write(target, "old-bytes");

	// Held through the WHOLE await — the retry's whole 0/30/90 ms budget
	// elapses under the hold by construction: a permanently held path
	// still fails, and the rejection comes at once (the third attempt,
	// ~90 ms), never a hang. The timed release this pin used before
	// (150 ms) had the same unordered threadpool race the control pin's
	// 50 ms one lost under gate load.
	const handle = openSync(target, "r");
	try {
		await expect(writeFileAtomic(temp, target, "new-bytes")).rejects.toThrow("EPERM");
		// The rename never landed: the old bytes are untouched.
		expect(await Bun.file(target).text()).toBe("old-bytes");
	} finally {
		closeSync(handle);
	}
});

test("a plain write puts the bytes in place and removes the temp file", async () => {
	const root = await mkdtemp(join(tmpdir(), "vt-atomic-write-"));
	const target = join(root, "target.json");
	const temp = join(root, ".tmp-target.json");

	await writeFileAtomic(temp, target, "payload-bytes");

	expect(await Bun.file(target).text()).toBe("payload-bytes");
	expect(await Bun.file(temp).exists()).toBe(false);
});

test("a failing temp write leaves the target's old bytes untouched", async () => {
	const root = await mkdtemp(join(tmpdir(), "vt-atomic-write-"));
	const target = join(root, "target.json");
	await Bun.write(target, "old-bytes");
	// A parent path component that is an existing FILE fails the temp write
	// (EEXIST from the auto-created parent). A MISSING folder cannot inject
	// this failure: Bun.write creates parent directories (measured
	// 2026-12-09, bun 1.4.4), so the packet's "folder that does not exist"
	// example succeeds and would prove nothing.
	const blocker = join(root, "blocker");
	await Bun.write(blocker, "a file, not a folder");
	const temp = join(blocker, ".tmp-target.json");

	await expect(writeFileAtomic(temp, target, "new-bytes")).rejects.toThrow();
	// The temp write failed BEFORE the rename: the target keeps its bytes.
	expect(await Bun.file(target).text()).toBe("old-bytes");
});
