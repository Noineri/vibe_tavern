import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb } from "@vibe-tavern/db";

import { readJournalFromFile } from "../src/server/migration-journal-file.js";

// SU-11/B2 step 3: the running install's migration journal read from the
// database FILE, readonly, before any connection exists — ONE export for every
// pre-store consumer. The storage-reconcile gate's private copy is gone; the
// recovery wiring passes this same function as the restore staging's journal
// seam. The placement pin follows the pending-restore-wiring source-read
// idiom: the source IS the one-derivation guarantee.

describe("readJournalFromFile — the one file-only journal reader (SU-11/B2)", () => {
	// The mkdtemp roots are `vt-`-prefixed and NOT removed by hand: the
	// template-backed connection holds the DB file open on Windows (EBUSY on
	// rm), and the test:file wrapper's private TEMP root sweep owns cleanup
	// (restore-stage.test.ts's discipline).

	test("reads the journal from a real database FILE: the highest created_at and the applied count", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-journal-file-"));
		const dbPath = join(root, "vibe-tavern.db");
		const db = await createDb(dbPath);
		db.$client.close();
		const journal = await readJournalFromFile(dbPath)();
		expect(journal.appliedMigrationCount).toBeGreaterThan(0);
		expect(journal.lastCreatedAt).not.toBeNull();
		expect(typeof journal.lastCreatedAt).toBe("number");
		expect(Number.isFinite(journal.lastCreatedAt)).toBe(true);
	});

	test("an unreadable database file propagates — the callers own the named refusals", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-journal-file-"));
		const absent = join(root, "absent.db");
		expect(readJournalFromFile(absent)()).rejects.toThrow();
	});

	test("the storage gate and the recovery wiring use THIS export — no private copy remains", async () => {
		const gateSource = await readFile(join(import.meta.dir, "..", "src", "server", "storage-reconcile-gate.ts"), "utf8");
		const gateCode = gateSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		expect(gateCode).toContain("migration-journal-file.js");
		expect(gateCode).toMatch(/readJournalFromFile\(deps\.dbPath\)/);
		expect(gateCode).not.toMatch(/function readJournalFromFile/);

		const runtimeSource = await readFile(join(import.meta.dir, "..", "src", "server", "recovery-mode.ts"), "utf8");
		const runtimeCode = runtimeSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		expect(runtimeCode).toMatch(/readJournalFromFile\(resolveRuntimeStorePaths\(config\.dataDir\)\.dbPath\)/);
	});
});
