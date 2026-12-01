/** Bounded retry around node rename for the Windows transient
 * sharing-violation class (file-store.renameWithRetry). The double injects
 * the exact errno family observed in the wild: an antivirus/indexer handle
 * holds the just-written tree for milliseconds (TEST_SUITE_SPEED_REPORT
 * 2026-11-17, character-roundtrip EPERM inside the fixture's own isolated
 * root). Real-filesystem sanity rides the default node impl. */
import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renameWithRetry } from "../src/file-store.js";

function errno(code: string): Error {
	const err = new Error(`injected ${code}`);
	(err as NodeJS.ErrnoException).code = code;
	return err;
}

test("retries the transient EPERM/EBUSY/EACCES class and succeeds once the holder releases", async () => {
	for (const code of ["EPERM", "EBUSY", "EACCES"]) {
		let calls = 0;
		await renameWithRetry("old", "new", async () => {
			calls += 1;
			if (calls === 1) throw errno(code);
		}, 0);
		expect(calls).toBe(2);
	}
});

test("contract failures throw on the first attempt, unretried", async () => {
	for (const code of ["ENOENT", "EEXIST", "ENOTEMPTY"]) {
		let calls = 0;
		const impl = async (): Promise<void> => {
			calls += 1;
			throw errno(code);
		};
		await expect(renameWithRetry("old", "new", impl, 0)).rejects.toThrow(`injected ${code}`);
		expect(calls).toBe(1);
	}
});

test("a persistent holder still throws after exactly the two retries", async () => {
	let calls = 0;
	const impl = async (): Promise<void> => {
		calls += 1;
		throw errno("EPERM");
	};
	await expect(renameWithRetry("old", "new", impl, 0)).rejects.toThrow("injected EPERM");
	expect(calls).toBe(3);
});

test("the default impl performs a real rename on disk", async () => {
	const root = await mkdtemp(join(tmpdir(), "vt-rename-retry-"));
	const oldPath = join(root, "a.txt");
	const newPath = join(root, "b.txt");
	await Bun.write(oldPath, "payload");
	await renameWithRetry(oldPath, newPath);
	expect(await Bun.file(newPath).text()).toBe("payload");
	expect(await Bun.file(oldPath).exists()).toBe(false);
});
