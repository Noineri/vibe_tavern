import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { closeSync, openSync } from "node:fs";

import {
  CharacterDirectoryRegistry,
  CharacterFolder,
  CharacterStore,
  ContentStore,
  createDb,
  createFileStore,
} from "@vibe-tavern/db";
import { ensureStorageReconcileRestorePoint } from "../src/server/storage-reconcile-gate.js";
import { extractArchive } from "../src/server/archive-extract.js";
import { validateStagedBackup } from "../src/domain/backup/backup-validator.js";
import { createRuntimeStore } from "../src/runtime/session/session-runtime-store.js";

// SU-3/B: the restore-point gate that runs BEFORE the store opens on every
// start (the BR-6 start-up pattern). The complete restore point is a real BR-3
// full archive (keys and traces included) built with the backup units' own
// code and checked with their validator; the four pins of the unit notes live
// here. Fixtures ride template-backed createDb on vt- mkdtemp roots.

const ARTIFACT_NAME = "pre-unification-restore-point.vtbackup";
const MARKER_NAME = "pre-unification-restore-point.validated.json";

const FIXED_NOW = "2026-06-15T00:00:00.000Z";
let counter = 0;
const idGen = { next: (prefix: string) => `${prefix}_su3bgate_${++counter}` };
const fixedClock = { now: () => FIXED_NOW };

interface Fixture {
  root: string;
  dbPath: string;
  charId: string;
}

/** A small install: one character whose folder text differs from the row. */
async function seedFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "vt-su3b-gate-"));
  const dbPath = join(root, "vibe-tavern.db");
  const db = await createDb(dbPath);
  const content = new ContentStore({ fileStore: createFileStore(root) });
  const folder = new CharacterFolder(content);
  const registry = new CharacterDirectoryRegistry(content);
  await registry.init();
  const characters = new CharacterStore(db, { folder, registry, clock: fixedClock, idGenerator: idGen });
  const char = await characters.create({ name: "Gate Char", description: "store text", firstMessage: "hi" });
  const dir = (await registry.resolve(char.id)) as string;
  await folder.writeVtfFolder(dir, { ...toVtf(char), description: "folder text" }, char.id);
  db.$client.close();
  return { root, dbPath, charId: char.id };
}

/** The VTF content subset for fixture folder rewrites (plain fixture literal). */
function toVtf(char: { name: string; description: string; firstMessage: string | null }) {
  return {
    name: char.name,
    description: char.description,
    personalitySummary: null,
    defaultScenario: null,
    firstMessage: char.firstMessage ?? "",
    mesExample: null,
    mesExampleMode: "always",
    mesExampleDepth: 4,
    alternateGreetings: [] as string[],
    postHistoryInstructions: null,
    creatorNotes: null,
    depthPrompt: null,
    depthPromptDepth: null,
    depthPromptRole: null,
    systemPrompt: null,
    tags: [] as string[],
    extensions: {} as Record<string, unknown>,
  };
}

/** Recursive sha256 over every file of the tree (fork #2 of the audit test's walk). */
async function hashTree(root: string, prefix = ""): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = join(root, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of await hashTree(abs, rel)) hashes.set(k, v);
    } else {
      const bytes = new Uint8Array(await Bun.file(abs).arrayBuffer());
      hashes.set(rel, new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
    }
  }
  return hashes;
}

function gateLog(): { lines: string[]; log: (message: string, error?: unknown) => void } {
  const lines: string[] = [];
  return { lines, log: (message) => void lines.push(String(message)) };
}

/** The real gate input over a fixture (injectable units left at their real units). */
function gateInput(fixture: Fixture, overrides: Partial<Parameters<typeof ensureStorageReconcileRestorePoint>[0]> = {}) {
  const { lines, log } = gateLog();
  return {
    deps: {
      dataDir: fixture.root,
      dbPath: fixture.dbPath,
      vtVersion: "test-1.0.0",
      log,
      ...overrides,
    },
    lines,
  };
}

/** The start's store open — through the PRODUCTION seam with the gate's
 *  decision, exactly as server-runtime performs it (not a hand-built option:
 *  the forwarding through createRuntimeStore → createStoreContainer → createDb
 *  is part of what these pins cover). */
async function openStore(fixture: Fixture, approved: boolean): Promise<void> {
  const stores = await createRuntimeStore(
    fixture.root,
    approved ? { storageReconcile: { dataDir: fixture.root } } : undefined,
  );
  stores.db.$client.close();
}

function reconcileMarkerPresent(fixture: Fixture): boolean {
  const db = new Database(fixture.dbPath, { readonly: true });
  try {
    const row = db.prepare("SELECT name FROM app_data_migrations WHERE name = 'storage_reconcile_v1'").get();
    return row !== undefined && row !== null;
  } finally {
    db.close();
  }
}

describe("storage reconcile restore-point gate (SU-3/B)", () => {
  test("pin 1 — an impossible restore point denies the pass and changes nothing", async () => {
    const fixture = await seedFixture();
    const before = await hashTree(fixture.root);
    const { deps, lines } = gateInput(fixture, {
      createBackup: async () => {
        throw new Error("injected backup failure");
      },
    });
    const outcome = await ensureStorageReconcileRestorePoint(deps);
    expect(outcome.status).toBe("denied");
    if (outcome.status === "denied") expect(outcome.reason).toContain("injected backup failure");
    expect(lines.some((line) => line.includes("denied"))).toBe(true);
    // The gate wrote nothing, and the denied start's store open (no option →
    // the pass skipped) leaves the DB and every data file byte-identical. The
    // SQLite sidecars (-wal/-shm) are excluded: the real start forces WAL, so
    // a delete-mode-at-rest proof is unavailable here, and any readonly open
    // rewrites read-marks in a pre-existing -shm (the audit's documented
    // fact) — they are SQLite's operational files, not data.
    await openStore(fixture, false);
    const after = await hashTree(fixture.root);
    const isSidecar = (key: string) => key.endsWith("-shm") || key.endsWith("-wal");
    const beforeData = new Map([...before].filter(([key]) => !isSidecar(key)));
    const afterData = new Map([...after].filter(([key]) => !isSidecar(key)));
    expect([...afterData.keys()].sort()).toEqual([...beforeData.keys()].sort());
    for (const [path, hash] of beforeData) {
      expect(afterData.get(path), `${path} changed`).toBe(hash);
    }
    expect(before.has("vibe-tavern.db")).toBe(true);
    expect(after.get("vibe-tavern.db")).toBe(before.get("vibe-tavern.db"));
    expect(reconcileMarkerPresent(fixture)).toBe(false);
    const rowDb = new Database(fixture.dbPath, { readonly: true });
    const row = rowDb.prepare("SELECT description FROM characters WHERE id = ?").get(fixture.charId) as { description: string };
    rowDb.close();
    expect(row.description).toBe("store text"); // the pass did not run
  }, 60_000);

  test("pin 2 — a created restore point runs the pass once; a second start changes nothing", async () => {
    const fixture = await seedFixture();
    const { deps: deps1 } = gateInput(fixture);
    const outcome1 = await ensureStorageReconcileRestorePoint(deps1);
    expect(outcome1.status).toBe("approved");
    if (outcome1.status !== "approved" || outcome1.mode !== "created") throw new Error(`expected created, got ${JSON.stringify(outcome1)}`);
    const backups = join(fixture.root, "backups");
    expect(await stat(join(backups, ARTIFACT_NAME)).then((s) => s.size)).toBeGreaterThan(0);
    expect(await stat(join(backups, MARKER_NAME)).then((s) => s.isFile())).toBe(true);

    await openStore(fixture, true); // start 1: the pass runs
    expect(reconcileMarkerPresent(fixture)).toBe(true);
    const rowDb = new Database(fixture.dbPath, { readonly: true });
    const row = rowDb.prepare("SELECT description FROM characters WHERE id = ?").get(fixture.charId) as { description: string };
    rowDb.close();
    expect(row.description).toBe("folder text");
    const afterStart1 = await hashTree(fixture.root);

    // Start 2: the gate sees the completed pass, writes nothing; the store
    // open is a no-op. Nothing changes.
    const { deps: deps2 } = gateInput(fixture);
    const outcome2 = await ensureStorageReconcileRestorePoint(deps2);
    expect(outcome2.status).toBe("approved");
    if (outcome2.status !== "approved" || outcome2.mode !== "already-reconciled") {
      throw new Error(`expected already-reconciled, got ${JSON.stringify(outcome2)}`);
    }
    await openStore(fixture, true);
    const afterStart2 = await hashTree(fixture.root);
    expect([...afterStart2.keys()].sort()).toEqual([...afterStart1.keys()].sort());
    for (const [path, hash] of afterStart1) {
      expect(afterStart2.get(path), `${path} changed`).toBe(hash);
    }
    expect(reconcileMarkerPresent(fixture)).toBe(true);
  }, 120_000);

  test("pin 3 — a start interrupted after the restore point reuses it (never a second archive)", async () => {
    const fixture = await seedFixture();
    const { deps: deps1 } = gateInput(fixture);
    const outcome1 = await ensureStorageReconcileRestorePoint(deps1);
    expect(outcome1.status).toBe("approved");
    if (outcome1.status !== "approved" || outcome1.mode !== "created") throw new Error("expected created");
    const artifactPath = outcome1.restorePointPath as string;

    // The start dies here: the restore point exists, the pass never ran (no
    // completion marker).
    expect(reconcileMarkerPresent(fixture)).toBe(false);

    const { deps: deps2 } = gateInput(fixture);
    const outcome2 = await ensureStorageReconcileRestorePoint(deps2);
    expect(outcome2.status).toBe("approved");
    if (outcome2.status !== "approved" || outcome2.mode !== "reused") {
      throw new Error(`expected reused, got ${JSON.stringify(outcome2)}`);
    }
    expect(outcome2.restorePointPath).toBe(artifactPath); // the same restore point, not a fresh one
    const backups = await readdir(join(fixture.root, "backups"));
    expect(backups.filter((name) => name.endsWith(".vtbackup"))).toEqual([ARTIFACT_NAME]);

    // The resumed start completes the pass through the reused restore point.
    await openStore(fixture, true);
    expect(reconcileMarkerPresent(fixture)).toBe(true);
  }, 120_000);

  test("pin 4 — a half-written restore point never counts as one", async () => {
    const fixture = await seedFixture();
    const backups = join(fixture.root, "backups");
    await mkdir(backups, { recursive: true });
    // A crashed start's leftovers: a truncated artifact at the final name
    // without its validation marker.
    await Bun.write(join(backups, ARTIFACT_NAME), "not a backup archive");
    const truncatedSize = (await stat(join(backups, ARTIFACT_NAME))).size;

    const { deps } = gateInput(fixture);
    const outcome = await ensureStorageReconcileRestorePoint(deps);
    expect(outcome.status).toBe("approved");
    if (outcome.status !== "approved" || outcome.mode !== "created") throw new Error(`expected a fresh creation, got ${JSON.stringify(outcome)}`);
    const realSize = (await stat(join(backups, ARTIFACT_NAME))).size;
    expect(realSize).toBeGreaterThan(truncatedSize); // the truncated file was replaced by a complete archive
    // The marker now matches the real archive's size.
    const marker = JSON.parse(await Bun.file(join(backups, MARKER_NAME)).text()) as { size: number; archive: string };
    expect(marker.archive).toBe(ARTIFACT_NAME);
    expect(marker.size).toBe(realSize);

    // The other half-written window: a complete artifact whose marker is gone
    // (a crash between the rename and the marker write) also never counts.
    const { deps: deps2 } = gateInput(fixture);
    const outcome2 = await ensureStorageReconcileRestorePoint(deps2);
    expect(outcome2.status).toBe("approved");
    if (outcome2.status !== "approved" || outcome2.mode !== "reused") throw new Error("the complete pair must be reused");
    await rm(join(backups, MARKER_NAME));
    const { deps: deps3 } = gateInput(fixture);
    const outcome3 = await ensureStorageReconcileRestorePoint(deps3);
    expect(outcome3.status).toBe("approved");
    if (outcome3.status !== "approved" || outcome3.mode !== "created") throw new Error("an artifact without its marker must be recreated");
    // The recreated pair is self-consistent (the reuse check's exact rule).
    // A fresh archive is not byte-identical to the old one — manifest and zip
    // timestamps are embedded — so the pin is the pair's consistency, and the
    // artifact was demonstrably rewritten (validatedAt advanced).
    const recreatedSize = (await stat(join(backups, ARTIFACT_NAME))).size;
    const marker3 = JSON.parse(await Bun.file(join(backups, MARKER_NAME)).text()) as { size: number; validatedAt: string };
    expect(marker3.size).toBe(recreatedSize);
    const { deps: deps4 } = gateInput(fixture);
    const outcome4 = await ensureStorageReconcileRestorePoint(deps4);
    expect(outcome4.status).toBe("approved");
    if (outcome4.status !== "approved" || outcome4.mode !== "reused") throw new Error("the recreated pair must count");
  }, 120_000);

  test("pin 5 — a stored media file carrying the zip data-descriptor signature does not block the restore point", async () => {
    const fixture = await seedFixture();
    // Found by the rehearsal on the owner's copy (2026-12-06): one of her PNGs
    // carried the four bytes a streaming zip reader takes for the end of an
    // entry. The extractor cut the file short, the validator refused the
    // archive, and the gate denied the pass — on every start. The file rides
    // STORED (already-compressed media), so its bytes reach the archive as
    // they are; the real backup and the real validator run here.
    await mkdir(join(fixture.root, "assets"), { recursive: true });
    const media = new Uint8Array(300 * 1024);
    let lcgState = 20261206;
    for (let i = 0; i < media.length; i++) {
      lcgState = (Math.imul(lcgState, 1664525) + 1013904223) >>> 0;
      media[i] = lcgState >>> 24;
    }
    media.set(Uint8Array.from([0x50, 0x4b, 0x07, 0x08]), 100_000);
    await Bun.write(join(fixture.root, "assets", "probe-media.png"), media);
    const { deps, lines } = gateInput(fixture);
    const outcome = await ensureStorageReconcileRestorePoint(deps);
    expect(outcome.status).toBe("approved");
    if (outcome.status !== "approved" || outcome.mode !== "created") {
      throw new Error(`expected created, got ${JSON.stringify(outcome)}; gate log: ${lines.join(" | ")}`);
    }
    expect(lines.some((line) => line.includes("denied"))).toBe(false);

    // What a restore would give back is the file whole.
    const extracted = await mkdtemp(join(tmpdir(), "vt-su3b-gate-extract-"));
    try {
      await extractArchive(outcome.restorePointPath as string, extracted);
      const restored = await readFile(join(extracted, "assets", "probe-media.png"));
      expect(restored.length).toBe(media.length);
      expect(Buffer.from(media).equals(restored)).toBe(true);
    } finally {
      await rm(extracted, { recursive: true, force: true });
    }
  }, 120_000);

  test("a failed validation denies the pass and leaves no staged leftovers", async () => {
    const fixture = await seedFixture();
    const { deps, lines } = gateInput(fixture, {
      validateBackup: async () => {
        throw new Error("injected validation failure");
      },
    });
    const outcome = await ensureStorageReconcileRestorePoint(deps);
    expect(outcome.status).toBe("denied");
    if (outcome.status === "denied") expect(outcome.reason).toContain("injected validation failure");
    expect(lines.some((line) => line.includes("denied"))).toBe(true);
    const backups = join(fixture.root, "backups");
    const entries = await readdir(backups).catch(() => [] as string[]);
    expect(entries.filter((name) => name === ARTIFACT_NAME || name === MARKER_NAME)).toEqual([]);
    // The staging tree holds no abandoned upload (the gate cleans its own).
    const staging = await readdir(join(backups, "staging")).catch(() => [] as string[]);
    expect(staging).toEqual([]);
  }, 60_000);

  test("pin 6 — the validation marker write survives a read handle held on the marker (SU-12/A3)", async () => {
    const fixture = await seedFixture();
    const backups = join(fixture.root, "backups");
    await mkdir(backups, { recursive: true });
    // A junk marker: the reuse check fails (it does not parse), so this
    // start CREATES the restore point and REPLACES the marker — exactly the
    // replacing write the retry must carry. (On Windows Bun.write resolves
    // before its own handle is gone, so a replacing rename over a marker a
    // previous start left fails with EPERM for under a millisecond usually;
    // a read handle blocks it the same way.)
    const markerPath = join(backups, MARKER_NAME);
    await Bun.write(markerPath, "{ junk from an earlier start }");

    const { deps, lines } = gateInput(fixture, {
      validateBackup: async (input) => {
        // The hold opens when the marker write is moments away: after the
        // validator returns, the gate stats the archive, renames it into
        // place and writes the marker — well inside the 45 ms the handle
        // stays open. Released at 45 ms: past the retry's first two
        // attempts (0 and 30 ms), gone before the third (90 ms).
        const validated = await validateStagedBackup(input);
        const handle = openSync(markerPath, "r");
        let released = false;
        const release = (): void => {
          if (released) return;
          released = true;
          closeSync(handle);
        };
        setTimeout(release, 45);
        return validated;
      },
    });
    const outcome = await ensureStorageReconcileRestorePoint(deps);
    expect(outcome.status).toBe("approved");
    if (outcome.status !== "approved" || outcome.mode !== "created") {
      throw new Error(`expected created, got ${JSON.stringify(outcome)}; gate log: ${lines.join(" | ")}`);
    }
    expect(lines.some((line) => line.includes("denied"))).toBe(false);
    // The marker on disk is the NEW record — the pair counts as complete.
    const marker = JSON.parse(await Bun.file(markerPath).text()) as { kind: string; archive: string; size: number };
    expect(marker.kind).toBe("storage-reconcile-restore-point");
    expect(marker.archive).toBe(ARTIFACT_NAME);
    expect(marker.size).toBe((await stat(join(backups, ARTIFACT_NAME))).size);
  }, 60_000);

  test("a fresh install has nothing to restore — approved without an archive", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-su3b-fresh-"));
    const { deps } = gateInput({ root, dbPath: join(root, "vibe-tavern.db"), charId: "" });
    const outcome = await ensureStorageReconcileRestorePoint(deps);
    expect(outcome.status).toBe("approved");
    if (outcome.status !== "approved" || outcome.mode !== "fresh-install") throw new Error(`expected fresh-install, got ${JSON.stringify(outcome)}`);
    expect(outcome.restorePointPath).toBeNull();
    const backups = await readdir(join(root, "backups")).catch(() => [] as string[]);
    expect(backups).toEqual([]);
  }, 60_000);
});

describe("server-runtime placement — the gate decides (the source is the guarantee)", () => {
  // The pending-restore-wiring idiom: no test boots createRuntimeApp (a full
  // boot needs tokenizer files and a real environment), so the contract is
  // pinned at the source: NO restore point, NO start (owner decision
  // 2026-12-07) — between the awaited gate call and the store open the code
  // throws StartupRefusedError on the denied outcome, and the store open
  // still carries the storageReconcile option ONLY under the approved gate.
  // A silently-ignored denial (the old skip-and-start) or a dropped option
  // (the pass never runs on any install) both fail this pin.
  test("a denied gate refuses the start before the store opens; the store open carries the decision only under the approved gate", async () => {
    const source = await readFile(join(import.meta.dir, "..", "src", "server", "server-runtime.ts"), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    const gateCall = code.indexOf("await ensureStorageReconcileRestorePoint(");
    const storeCall = code.indexOf("await createRuntimeStore(");
    expect(gateCall).toBeGreaterThanOrEqual(0);
    expect(storeCall).toBeGreaterThan(gateCall); // the gate runs awaited, before the store opens
    const between = code.slice(gateCall, storeCall);
    expect(between).toContain('status === "denied"');
    expect(between).toContain("StartupRefusedError");
    const callSite = code.slice(storeCall, code.indexOf(");", storeCall));
    expect(callSite).toContain('reconcileGate.status === "approved"');
    expect(callSite).toContain("storageReconcile");
  });
});
