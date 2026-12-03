/**
 * BR-4 — the staging sweep's boot wiring, tested with structural fakes (the
 * auto-backup-startup.test.ts discipline, which itself follows the
 * scheduleBootChunkSweep wiring-test rules): the wrapper returns
 * synchronously, starts the sweep only AFTER the trace-storage conversion's
 * promise resolves, hands it the data dir, and a rejection anywhere in its
 * chain is caught and logged with the stable prefix — never surfaced into
 * startup. One case runs the REAL sweep through the wiring over a temp data
 * dir, proving the injected seam is the domain function's signature and that
 * abandoned staging is actually emptied while foreign files survive.
 */
import { describe, it, expect } from "bun:test";
import { mkdir, mkdtemp, writeFile, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { scheduleStagingSweep } from "../src/server/startup-maintenance.js";
import { sweepStagedUploads } from "../src/domain/backup/upload-staging.js";

type SweepDeps = Parameters<typeof scheduleStagingSweep>[0];

/** One macrotask turn — every pending microtask (the wrapper's .then chain)
 *  settles before it; the fire-and-forget boot-pass idiom. */
async function tick(): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * The wiring is fire-and-forget (it never awaits the sweep it starts), so a
 * real-FS case waits on the TERMINAL DISK STATE — bounded turns of the event
 * loop until the path is gone — never a bare sleep and never a fixed tick
 * count.
 */
async function waitUntilGone(path: string): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (!(await stat(path).then(() => true, () => false))) return;
		await tick();
	}
	throw new Error(`still present after 200 turns: ${path}`);
}

function recordingSweep(calls: string[]): SweepDeps["sweepStagedUploads"] {
	return async (dataDir) => {
		calls.push(dataDir);
		return { removedUploadIds: [] };
	};
}

function baseDeps(overrides?: Partial<SweepDeps>): SweepDeps {
	return {
		conversion: Promise.resolve(),
		dataDir: join("vt-upload-sweep-fake", "data"),
		sweepStagedUploads: recordingSweep([]),
		...overrides,
	};
}

describe("scheduleStagingSweep — the boot wiring (BR-4)", () => {
	it("returns synchronously and sweeps only after the conversion resolves, with the data dir", async () => {
		const calls: string[] = [];
		let release!: (value: unknown) => void;
		const conversion = new Promise<unknown>((resolve) => {
			release = resolve;
		});
		const returned = scheduleStagingSweep(baseDeps({ conversion, sweepStagedUploads: recordingSweep(calls) }));

		expect(returned).toBeUndefined(); // synchronous, fire-and-forget
		await tick();
		expect(calls).toEqual([]); // the conversion has not resolved — nothing ran

		release(undefined);
		await tick();
		expect(calls).toEqual([join("vt-upload-sweep-fake", "data")]);
	});

	it("a rejection is caught and logged with the stable prefix — never into startup", async () => {
		const errors: unknown[] = [];
		const originalError = console.error;
		console.error = (...args: unknown[]) => {
			errors.push(args);
		};
		try {
			scheduleStagingSweep(
				baseDeps({
					sweepStagedUploads: async () => Promise.reject(new Error("boom")),
				}),
			);
			await tick();
			expect(errors).toHaveLength(1);
			expect(String((errors[0] as unknown[])[0])).toContain("[backup] startup staging sweep crashed");
			expect((errors[0] as unknown[])[1]).toBeInstanceOf(Error);
		} finally {
			console.error = originalError;
		}
	});

	it("the real sweep through the wiring empties staging and spares every foreign file", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "vt-upload-sweep-"));
		const uploadId = crypto.randomUUID();
		const stagingDir = join(dataDir, "backups", "staging", uploadId);
		const archivePath = join(stagingDir, "archive.vtbackup");
		await mkdir(stagingDir, { recursive: true });
		await writeFile(archivePath, "abandoned-upload-bytes");
		// The foreign classes: a file directly in backups/ and a data-dir file.
		await mkdir(join(dataDir, "backups"), { recursive: true });
		const foreignPath = join(dataDir, "backups", "auto-2026-01-01T00-00-00-000Z.vtbackup");
		await writeFile(foreignPath, "automatic-backup-bytes");
		const dbStandIn = join(dataDir, "vibe-tavern.db");
		await writeFile(dbStandIn, "live-db-stand-in");
		const foreignBytes = await readFile(foreignPath);
		const dbBytes = await readFile(dbStandIn);

		scheduleStagingSweep(baseDeps({ dataDir, sweepStagedUploads: sweepStagedUploads }));
		// The abandoned upload is gone once the fire-and-forget sweep's own fs
		// chain reached its terminal state; staging/ itself remains, empty.
		await waitUntilGone(stagingDir);
		expect(await readdir(join(dataDir, "backups", "staging"))).toEqual([]);
		// Every foreign file survives byte-identical.
		expect(await readFile(foreignPath)).toEqual(foreignBytes);
		expect(await readFile(dbStandIn)).toEqual(dbBytes);
	});
});
