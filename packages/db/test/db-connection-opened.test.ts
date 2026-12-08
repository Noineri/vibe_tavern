/**
 * SU-12/A1 pins on createDb's open contract:
 *  - `onOpened` fires the moment the handle is open and registered — BEFORE
 *    the first migration statement — in both of createDb's branches (the
 *    real-migrations path and the template-clone path);
 *  - an initialization that fails (a broken migrations-folder override is the
 *    packet's way) throws the ORIGINAL error, closes the handle — the db file
 *    is removable again, the observable that an open SQLite handle would
 *    block on Windows — and deregisters it from the test registry;
 *  - the finally's `PRAGMA foreign_keys = ON` never masks the original error
 *    (pinned through the thrown message: it is the open's own cause, never a
 *    pragma failure on a closed handle).
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { openedDatabases } from "../src/db-test-sweep.js";
import { createDb } from "../src/db-connection.js";

describe("createDb — the onOpened callback (SU-12/A1)", () => {
  test("on the real-migrations path it fires after the handle is open and BEFORE the first migration statement", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-db-onopened-"));
    const dbPath = join(root, "vibe-tavern.db");
    try {
      // Observed through arrays, never through closure-mutated lets: control-
      // flow narrowing holds a mutated `let x = false` at its initializer for
      // the assertion below, and `expect(x).toBe(true)` then fails the
      // typecheck on the narrowed type (the test-type gate's TS2769).
      const firedFlags: boolean[] = [];
      const journalRowsAtOpen: number[] = [];
      const db = await createDb(dbPath, undefined, {
        realMigrations: true,
        onOpened: () => {
          firedFlags.push(true);
          // Before migrate() runs, the journal table does not exist yet —
          // the observable difference between "the file is open" (an empty
          // database, a separate readonly probe answers 0 rows) and "the
          // open returned" (the migrations have replayed by then).
          const probe = new Database(dbPath, { readonly: true });
          try {
            const row = probe.query("SELECT COUNT(*) AS c FROM __drizzle_migrations").get() as { c: number };
            journalRowsAtOpen.push(Number(row.c));
          } catch {
            journalRowsAtOpen.push(0);
          } finally {
            probe.close();
            // bun:sqlite releases a closed handle's file asynchronously until
            // GC — the pending-restore suite's lesson; a synchronous full GC
            // is the deterministic release (the test-file wrapper's TEMP
            // sweep handles the rest, but the root rm below must not race).
            Bun.gc(true);
          }
        },
      });
      try {
        expect(firedFlags).toEqual([true]);
        expect(journalRowsAtOpen).toEqual([0]);
        const after = db.$client.query("SELECT COUNT(*) AS c FROM __drizzle_migrations").get() as { c: number };
        expect(Number(after.c)).toBeGreaterThan(0);
      } finally {
        db.$client.close();
        Bun.gc(true);
      }
    } finally {
      // No eager rm of the root: bun releases closed SQLite handles
      // asynchronously (GC makes it deterministic for the ASSERTIONS, never
      // for the OS), and an rm here races that release on Windows. The
      // store-cleanup preload's closeAllDbs sweep owns every vt- root at
      // process exit — the testing skill's own teardown contract.
    }
  });

  test("on the template-clone path it fires too", async () => {
    // (array observation — see the narrowing note in the sibling test)
    const firedFlags: boolean[] = [];
    const db = await createDb(":memory:", undefined, {
      onOpened: () => {
        firedFlags.push(true);
      },
    });
    try {
      expect(firedFlags).toEqual([true]);
    } finally {
      db.$client.close();
    }
  });
});

describe("createDb — a failed open closes its handle (SU-12/A1)", () => {
  test("a broken migrations-folder override throws the ORIGINAL error, the handle is closed and deregistered", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-db-openfail-"));
    const dbPath = join(root, "vibe-tavern.db");
    const missingMigrationsFolder = join(root, "no-such-migrations");
    try {
      let thrown: unknown = null;
      try {
        await createDb(dbPath, missingMigrationsFolder);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      const message = (thrown as Error).message;
      // The ORIGINAL failure — the missing migrations folder, in drizzle's
      // own wording — surfaces untouched; neither the finally's PRAGMA on the
      // closed handle nor the close itself masks it.
      expect(message).toMatch(/meta\/_journal\.json|ENOENT|no such file/i);
      expect(message).not.toMatch(/PRAGMA|foreign_keys|not open/i);

      // bun:sqlite releases a CLOSED handle's file asynchronously until GC —
      // the synchronous full GC makes the release deterministic, so the rm
      // below observes "closed", not a GC clock (the pending-restore idiom).
      Bun.gc(true);

      // The handle is CLOSED: the db file is removable again (an open SQLite
      // handle holds the file on Windows — the closeAllDbs lesson).
      await rm(dbPath, { force: true });

      // And deregistered: the same path opens cleanly again — no zombie lock,
      // no half-closed handle in the registry.
      const reopened = await createDb(dbPath, undefined, { realMigrations: true });
      reopened.$client.close();
      Bun.gc(true);
      // The root's leftovers (the reopened DB's sidecars) die with the
      // preload's closeAllDbs sweep — no eager rm against an async release.
    } finally {
      // (see the sibling test — the sweep owns the vt- root)
    }
  });
});

describe("createDb — a failed open on a DAMAGED database file (SU-12/A1 R-E)", () => {
  test("a text file as the database throws the original SQLiteError, the registry does not grow, the file is removable", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-db-damaged-"));
    const dbPath = join(root, "vibe-tavern.db");
    await writeFile(dbPath, "plain text, not a database", "utf-8");
    const registrySizeBefore = openedDatabases.size;

    let thrown: unknown = null;
    try {
      await createDb(dbPath);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    // The ORIGINAL failure — the file is not a database, thrown at the very
    // first pragma — surfaces untouched, never masked by a pragma on a
    // closed handle or by the cleanup.
    expect((thrown as Error).message).toMatch(/file is not a database/i);
    expect((thrown as Error).message).not.toMatch(/foreign_keys|not open/i);

    // The registry does not grow: the failed open's handle is closed and
    // deregistered (before R-E this failure leaked the open handle — the
    // statements before the guarded block ran unguarded).
    expect(openedDatabases.size).toBe(registrySizeBefore);

    // The handle is CLOSED: the file is removable (an open SQLite handle
    // holds the file on Windows — the closeAllDbs lesson). The synchronous
    // full GC makes the release deterministic (the pending-restore idiom).
    Bun.gc(true);
    await rm(dbPath, { force: true });
  });
});
