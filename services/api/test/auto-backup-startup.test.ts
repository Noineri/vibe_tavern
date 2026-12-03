import { describe, it, expect } from "bun:test";
import { join } from "node:path";

import { scheduleAutomaticStartupBackup } from "../src/server/startup-maintenance.js";
import type { AutoBackupOutcome } from "../src/domain/backup/auto-backup-service.js";

/**
 * BR-3b — the automatic startup backup's boot wiring, tested with structural
 * fakes (the scheduleBootChunkSweep wiring-test discipline in
 * delete-chunk-reclaim.test.ts): the wrapper returns synchronously, starts
 * the unit only AFTER the trace-storage conversion's promise resolves, hands
 * the store's settings over, and a rejection anywhere in its chain is caught
 * and logged with the stable prefix — never surfaced into startup.
 */

type StartupDeps = Parameters<typeof scheduleAutomaticStartupBackup>[0];

/** One macrotask turn — every pending microtask (the wrapper's .then chain)
 *  settles before it; the fire-and-forget boot-pass idiom. */
async function tick(): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
}

interface CapturedCall {
	readonly dataDir: string;
	readonly dbPath: string;
	readonly enabled: boolean;
	readonly keepCount: number;
	readonly vtVersion: string;
	readonly logCalls: Array<{ message: string; error: unknown }>;
}

/** The injected unit: records what the wrapper handed over (and proves the
 *  log argument is callable — an unusable one would reject into the crash
 *  path instead of reaching this recording). */
function recordingUnit(calls: CapturedCall[]): StartupDeps["runAutomaticBackup"] {
	return async (input) => {
		const recordedError = new Error("recorded error");
		input.log("recorded message", recordedError);
		calls.push({
			dataDir: input.dataDir,
			dbPath: input.dbPath,
			enabled: input.enabled,
			keepCount: input.keepCount,
			vtVersion: input.vtVersion,
			logCalls: [{ message: "recorded message", error: recordedError }],
		});
		const outcome: AutoBackupOutcome = { status: "disabled" };
		return outcome;
	};
}

function baseDeps(overrides?: Partial<StartupDeps>): StartupDeps {
	return {
		conversion: Promise.resolve(),
		dataDir: join("vt-startup-fake", "data"),
		dbPath: join("vt-startup-fake", "data", "vibe-tavern.db"),
		settings: {
			get: async () => ({ autoBackupsEnabled: true, autoBackupKeepCount: 5 }),
		},
		vtVersion: "1.5.2-test",
		runAutomaticBackup: recordingUnit([]),
		...overrides,
	};
}

describe("scheduleAutomaticStartupBackup — the boot wiring (BR-3b)", () => {
	it("does not start the backup before the conversion resolves, starts it after", async () => {
		const calls: CapturedCall[] = [];
		let release!: (value: unknown) => void;
		const conversion = new Promise<unknown>((resolve) => {
			release = resolve;
		});
		scheduleAutomaticStartupBackup(baseDeps({ conversion, runAutomaticBackup: recordingUnit(calls) }));

		await tick();
		expect(calls).toEqual([]); // the conversion has not resolved — nothing started

		release(undefined);
		await tick();
		expect(calls).toHaveLength(1); // started only after the conversion resolved
	});

	it("hands the store's settings and the resolved seams to the unit", async () => {
		const calls: CapturedCall[] = [];
		scheduleAutomaticStartupBackup(
			baseDeps({
				settings: {
					get: async () => ({ autoBackupsEnabled: false, autoBackupKeepCount: 3 }),
				},
				runAutomaticBackup: recordingUnit(calls),
			}),
		);

		await tick();
		expect(calls).toHaveLength(1);
		expect(calls[0]?.enabled).toBe(false);
		expect(calls[0]?.keepCount).toBe(3);
		expect(calls[0]?.dataDir).toBe(join("vt-startup-fake", "data"));
		expect(calls[0]?.dbPath).toBe(join("vt-startup-fake", "data", "vibe-tavern.db"));
		expect(calls[0]?.vtVersion).toBe("1.5.2-test");
		// The unit receives a working log argument (the never-fail injection seam).
		expect(calls[0]?.logCalls).toHaveLength(1);
	});

	it("resolves and logs when the injected unit rejects — never into the boot sequence", async () => {
		const errors: unknown[] = [];
		const originalError = console.error;
		console.error = (...args: unknown[]) => {
			errors.push(args);
		};
		try {
			const returned = scheduleAutomaticStartupBackup(
				baseDeps({
					runAutomaticBackup: async () => Promise.reject(new Error("boom")),
				}),
			);
			expect(returned).toBeUndefined(); // synchronous, fire-and-forget
			await tick();
			expect(errors).toHaveLength(1);
			expect(String((errors[0] as unknown[])[0])).toContain("[backup] automatic startup backup crashed");
			expect((errors[0] as unknown[])[1]).toBeInstanceOf(Error);
		} finally {
			console.error = originalError;
		}
	});

	it("logs when the settings read itself fails — startup still unaffected", async () => {
		const errors: unknown[] = [];
		const originalError = console.error;
		console.error = (...args: unknown[]) => {
			errors.push(args);
		};
		try {
			scheduleAutomaticStartupBackup(
				baseDeps({
					settings: {
						get: async () => {
							throw new Error("settings store down");
						},
					},
				}),
			);
			await tick();
			expect(errors).toHaveLength(1);
			expect(String((errors[0] as unknown[])[0])).toContain("[backup] automatic startup backup crashed");
		} finally {
			console.error = originalError;
		}
	});
});
