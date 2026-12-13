import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, mkdtemp, readdir as fsReaddir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createStoreContainer, openedDatabases, type StoreContainer } from "@vibe-tavern/db";
import { StorageAdapter } from "../src/api/adapters/storage-adapter.js";
import { createStorageRoutes } from "../src/api/routes/storage.js";
import type { ReadDataDirEntries } from "../src/domain/storage/storage-usage.js";
import { domainErrorToJson, httpStatusForDomainError, isDomainError } from "../src/shared/errors.js";

/**
 * BR-9 storage routes — the WIRE pins, over the real adapter and the real
 * domain modules (file-backed DB, temp data dir). Pinned here: the usage
 * report's response shape and no-store header; the preview's query-string
 * scope parsing through the run body's schema (missing/garbage
 * `olderThanDays` is a named 400, never silently "all"; a stray
 * `olderThanDays` on `scope=all` is a 400 too — strict schema); the run's
 * JSON scope parsing (malformed body, unknown fields); and the run actually
 * deleting only traces through the wire.
 */

let dataRoot = "";
let dataDir = "";
let stores: StoreContainer;
let app: Hono;

/** A string long enough to be chunked (TRACE_CHUNK_THRESHOLD = 256). */
const bigText = (seed: string, chars = 600): string => `${seed}-${"x".repeat(chars)}`;

async function seedChat(id: string): Promise<void> {
  stores.db.$client.exec(
    `INSERT INTO characters (id, name, created_at, updated_at) VALUES ('${id}_char', 'Char', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
     INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES ('${id}', '${id}_char', '${id}_branch', 'T', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
     INSERT INTO chat_branches (id, chat_id, label, created_at) VALUES ('${id}_branch', '${id}', 'root', '2025-01-01T00:00:00.000Z');
     INSERT INTO messages (id, chat_id, branch_id, role, author_type, position, content, state, created_at, updated_at)
       VALUES ('${id}_msg', '${id}', '${id}_branch', 'user', 'user', 0, 'seed', 'active', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');`,
  );
}

async function seedTrace(chatId: string, seed: string, createdAt: string): Promise<string> {
  const payload = bigText(seed);
  const stored = Buffer.from(Bun.zstdCompressSync(Buffer.from(payload)));
  const chunkId = new Bun.CryptoHasher("sha256").update(Buffer.from(payload)).digest("hex");
  stores.db.$client
    .query("INSERT OR IGNORE INTO prompt_trace_chunks (id, byte_size, content) VALUES (?, ?, ?)")
    .run(chunkId, stored.byteLength, stored);
  stores.db.$client
    .query("INSERT INTO prompt_traces (id, chat_id, branch_id, message_id, model, preset_name, assembled_layers_json, token_accounting_json, final_payload_json, activated_lore_entries_json, retrieved_memories_json, script_injections_json, latency_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(`trace_${seed}`, chatId, `${chatId}_branch`, `${chatId}_msg`, "m", "Default", Buffer.from("[]"), "{}", stored, "[]", "[]", "[]", 1, createdAt);
  stores.db.$client.query("INSERT INTO prompt_trace_chunk_refs (trace_id, chunk_id) VALUES (?, ?)").run(`trace_${seed}`, chunkId);
  return `trace_${seed}`;
}

const traceCount = (): number =>
  (stores.db.$client.query("SELECT count(*) AS n FROM prompt_traces").get() as { n: number }).n;

const DAY_MS = 86_400_000;
/**
 * Whole days from the old fixture date (2025-01-01) to just past it, so the
 * cleanup cutoff always lands between the two seeded traces on whatever day
 * the suite runs — never a machine-date assumption.
 */
const daysSinceOldTrace = (): number =>
  Math.max(1, Math.ceil((Date.now() - Date.parse("2025-01-01T00:00:00.000Z")) / DAY_MS) - 30);

/** The storage app over ONE adapter — the shared error mapping (a named
 *  DomainError keeps its kind's status; anything else stays the unnamed 500),
 *  exactly what the real server's app factory does. The OF-3 tests build
 *  their faulted adapters through this same builder. */
function buildApp(adapter: StorageAdapter): Hono {
  return new Hono()
    .onError((error, c) => {
      if (isDomainError(error)) {
        return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
      }
      return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
    })
    .route("/", createStorageRoutes(adapter));
}

beforeAll(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "vt-storage-api-"));
  dataDir = join(dataRoot, "data");
  await mkdir(dataDir, { recursive: true });
  stores = await createStoreContainer(join(dataDir, "vibe-tavern.db"), dataDir);
  // A data dir with one content folder and one excluded cache, so the usage
  // report carries real sections.
  await mkdir(join(dataDir, "backups"), { recursive: true });
  await writeFile(join(dataDir, "backups", "auto-1.vtbackup"), "b".repeat(128));
  await mkdir(join(dataDir, "kokoro-model-cache"), { recursive: true });
  await writeFile(join(dataDir, "kokoro-model-cache", "model.bin"), "k".repeat(256));

  app = buildApp(new StorageAdapter({ stores, dataDir }));
});

afterAll(async () => {
  // No manual rm here: the template-backed store connection holds the file
  // open on Windows (EBUSY), and the test:file wrapper's private TEMP root is
  // swept on exit; the preload's closeAllDbs sweep owns `vt-`-prefixed roots.
});

describe("GET /api/storage/usage", () => {
  it("answers the report with no-store and all three database groups", async () => {
    const res = await app.request("/api/storage/usage");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as {
      database: { fileSizeBytes: number; groups: { chats: number; traces: number; other: number } };
      dataDir: { folders: { name: string; sizeBytes: number }[]; excludedCaches: { name: string; reason: string; sizeBytes: number }[] };
    };
    expect(typeof body.database.fileSizeBytes).toBe("number");
    expect(body.database.fileSizeBytes).toBeGreaterThan(0);
    for (const group of ["chats", "traces", "other"] as const) {
      expect(typeof body.database.groups[group]).toBe("number");
    }
    expect(body.database.groups.other).toBeGreaterThan(0);
  });

  it("counts backups/ as a folder bar and lists the model cache separately", async () => {
    const res = await app.request("/api/storage/usage");
    const body = (await res.json()) as {
      dataDir: { folders: { name: string; sizeBytes: number }[]; excludedCaches: { name: string; reason: string; sizeBytes: number }[] };
    };
    const backups = body.dataDir.folders.find((folder) => folder.name === "backups");
    expect(backups?.sizeBytes).toBe(128);
    const caches = body.dataDir.excludedCaches.map((cache) => cache.name);
    expect(caches).toEqual(["kokoro-model-cache"]);
    expect(body.dataDir.excludedCaches[0]?.reason).toContain("re-downloadable");
    expect(body.dataDir.excludedCaches[0]?.sizeBytes).toBe(256);
  });
});

// ─── The partial report (OF-3, owner decision 2026-12-13) ────────────────────
//
// One unreadable folder answers a PARTIAL report naming it (200, no-store),
// with the database section intact — never an unnamed 500. Only a database
// that cannot be measured refuses the whole report, and it refuses BY NAME:
// the shared mapping's Storage status (507) with the stable reason.

/** A readdir double failing exactly `faultPath` with the named system code —
 *  the fault a denied or vanishing folder needs; Windows cannot grant a test
 *  a real denied directory deterministically. */
function readdirFaultingAt(faultPath: string, code: string): ReadDataDirEntries {
  return async (path) => {
    if (path === faultPath) {
      const error = new Error(`${code}: faulted scandir '${path}'`) as NodeJS.ErrnoException;
      error.code = code;
      throw error;
    }
    return fsReaddir(path, { withFileTypes: true });
  };
}

describe("GET /api/storage/usage — the partial report (OF-3)", () => {
  it("answers 200 naming the unreadable folder, with the database section intact — never an unnamed 500", async () => {
    const faulted = buildApp(
      new StorageAdapter({
        stores,
        dataDir,
        usageFs: { readdir: readdirFaultingAt(join(dataDir, "kokoro-model-cache"), "EACCES") },
      }),
    );
    const res = await faulted.request("/api/storage/usage");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as {
      database: { fileSizeBytes: number; groups: { chats: number; traces: number; other: number } };
      dataDir: { folders: { name: string; sizeBytes: number }[]; excludedCaches: { name: string; reason: string; sizeBytes: number }[]; unreadableFolders: string[] };
    };
    expect(body.dataDir.unreadableFolders).toEqual(["kokoro-model-cache"]);
    // The faulted cache is in NEITHER list with numbers; the rest answers.
    expect(body.dataDir.folders.find((folder) => folder.name === "kokoro-model-cache")).toBeUndefined();
    expect(body.dataDir.excludedCaches.map((cache) => cache.name)).toEqual([]);
    expect(body.dataDir.folders.find((folder) => folder.name === "backups")?.sizeBytes).toBe(128);
    // The database section stays — a folder fault never loses it.
    expect(body.database.fileSizeBytes).toBeGreaterThan(0);
    expect(body.database.groups.other).toBeGreaterThan(0);
  });

  it("answers the named Storage refusal (507) when the database cannot be measured — never an unnamed 500", async () => {
    const probeDir = await mkdtemp(join(tmpdir(), "vt-storage-api-db-"));
    const probe = await createStoreContainer(join(probeDir, "probe.db"), probeDir);
    // A closed store cannot answer tableHasRows or dbstat — the measurable
    // database's absence. The handle is deregistered so the suite's sweep
    // never meets a closed one.
    probe.db.$client.close();
    openedDatabases.delete(probe.db.$client);
    const dead = buildApp(new StorageAdapter({ stores: probe, dataDir }));
    const res = await dead.request("/api/storage/usage");
    expect(res.status).toBe(507);
    const body = (await res.json()) as { error: { kind: string; details: Record<string, unknown> } };
    expect(body.error.kind).toBe("Storage");
    expect(body.error.details["reason"]).toBe("storage_failure");
  });
});

describe("GET /api/storage/traces/cleanup/preview", () => {
  it("previews scope=all from the query string", async () => {
    const res = await app.request("/api/storage/traces/cleanup/preview?scope=all");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as { scope: string; traceCount: number; estimatedFreeableBytes: number; deferredChunkBytes: number; previewToken: string };
    expect(body.scope).toBe("all");
    expect(body.traceCount).toBe(0);
    expect(body.estimatedFreeableBytes).toBe(0);
    expect(body.deferredChunkBytes).toBe(0);
    // RV-14: the preview carries the token that binds the run's confirmation
    // to exactly this set.
    expect(typeof body.previewToken).toBe("string");
    expect(body.previewToken.length).toBeGreaterThan(0);
  });

  it("previews an olderThan scope with a seeded trace older than the cutoff", async () => {
    await seedChat("chat_p");
    const id = await seedTrace("chat_p", "preview-old", "2025-01-01T00:00:00.000Z");
    const res = await app.request(`/api/storage/traces/cleanup/preview?scope=olderThan&olderThanDays=${daysSinceOldTrace()}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { scope: string; olderThanDays: number; traceCount: number; estimatedFreeableBytes: number };
    expect(body.scope).toBe("olderThan");
    expect(body.olderThanDays).toBe(daysSinceOldTrace());
    expect(body.traceCount).toBe(1);
    expect(body.estimatedFreeableBytes).toBeGreaterThan(0);
    expect(id).toBeDefined();
  });

  it("rejects olderThan without olderThanDays, a garbage day count, and an out-of-range day count, with a named 400", async () => {
    const missing = await app.request("/api/storage/traces/cleanup/preview?scope=olderThan");
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: { kind: string } }).error.kind).toBe("Validation");
    const garbage = await app.request("/api/storage/traces/cleanup/preview?scope=olderThan&olderThanDays=soon");
    expect(garbage.status).toBe(400);
    const fractional = await app.request("/api/storage/traces/cleanup/preview?scope=olderThan&olderThanDays=1.5");
    expect(fractional.status).toBe(400);
    // RV-14: the review's one-billion-days overflow is a validation refusal,
    // not a silent `Invalid Date`.
    const billion = await app.request(`/api/storage/traces/cleanup/preview?scope=olderThan&olderThanDays=${1_000_000_000}`);
    expect(billion.status).toBe(400);
    expect(((await billion.json()) as { error: { kind: string } }).error.kind).toBe("Validation");
  });

  it("rejects an unknown scope with a named 400; unread query params are ignored on all", async () => {
    const unknown = await app.request("/api/storage/traces/cleanup/preview?scope=everything");
    expect(unknown.status).toBe(400);
    // Query-string contract: the route reads only the scope's own params, so
    // a stray `olderThanDays` on scope=all is simply unread (the STRICT
    // unknown-field gate belongs to the POST body — pinned below).
    const stray = await app.request("/api/storage/traces/cleanup/preview?scope=all&olderThanDays=30");
    expect(stray.status).toBe(200);
  });
});

describe("POST /api/storage/traces/cleanup", () => {
  /** The preview call, parsed — the run's confirmation binds to its token. */
  const previewToken = async (query: string): Promise<string> => {
    const res = await app.request(`/api/storage/traces/cleanup/preview${query}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { previewToken: string }).previewToken;
  };

  it("runs the cleanup for the posted scope and deletes only traces", async () => {
    await seedChat("chat_r");
    await seedTrace("chat_r", "run-old", "2025-01-01T00:00:00.000Z");
    const freshId = await seedTrace("chat_r", "run-fresh", "2999-01-01T00:00:00.000Z");
    // Earlier tests share this file-level store, so the expectation is read
    // from the state, never assumed: how many traces are older than the
    // cutoff this request will use.
    const cutoffIso = new Date(Date.now() - daysSinceOldTrace() * DAY_MS).toISOString();
    const expectedOlder = (stores.db.$client.query("SELECT count(*) AS n FROM prompt_traces WHERE created_at < ?").get(cutoffIso) as { n: number }).n;
    expect(expectedOlder).toBeGreaterThanOrEqual(1);
    const chatsBefore = (stores.db.$client.query("SELECT count(*) AS n FROM chats").get() as { n: number }).n;
    const messagesBefore = (stores.db.$client.query("SELECT count(*) AS n FROM messages").get() as { n: number }).n;

    const token = await previewToken(`?scope=olderThan&olderThanDays=${daysSinceOldTrace()}`);
    const res = await app.request("/api/storage/traces/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: { scope: "olderThan", olderThanDays: daysSinceOldTrace() }, previewToken: token }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as {
      scope: string;
      olderThanDays: number;
      deletedTraceCount: number;
      estimatedFreeableBytes: number;
      deferredChunkBytes: number;
      compaction: { status: string };
    };
    expect(body.scope).toBe("olderThan");
    expect(body.olderThanDays).toBe(daysSinceOldTrace());
    expect(body.deletedTraceCount).toBe(expectedOlder);
    expect(body.compaction).toEqual({ status: "vacuumed" });
    // Only the fresh (future-dated) trace survives.
    expect(traceCount()).toBe(1);
    const survivors = stores.db.$client.query("SELECT id FROM prompt_traces").all() as { id: string }[];
    expect(survivors.map((row) => row.id)).toEqual([freshId]);
    expect((stores.db.$client.query("SELECT count(*) AS n FROM chats").get() as { n: number }).n).toBe(chatsBefore);
    expect((stores.db.$client.query("SELECT count(*) AS n FROM messages").get() as { n: number }).n).toBe(messagesBefore);
  });

  it("accepts scope=all", async () => {
    await seedChat("chat_w");
    await seedTrace("chat_w", "wide-scope", "2025-02-01T00:00:00.000Z");
    const before = traceCount();
    expect(before).toBeGreaterThanOrEqual(1);
    const token = await previewToken("?scope=all");
    const res = await app.request("/api/storage/traces/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: { scope: "all" }, previewToken: token }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { scope: string; deletedTraceCount: number };
    expect(body.scope).toBe("all");
    expect(body.deletedTraceCount).toBe(before);
    expect(traceCount()).toBe(0);
  });

  it("refuses a run whose token does not match the current set with a named 409 and deletes nothing (RV-14)", async () => {
    await seedChat("chat_s");
    await seedTrace("chat_s", "stale-previewed", "2025-01-01T00:00:00.000Z");
    const staleToken = await previewToken("?scope=all");
    // A second trace lands after the preview, before the confirmation —
    // exactly the review's reproduction.
    await seedTrace("chat_s", "stale-latecomer", "2025-01-02T00:00:00.000Z");
    const before = traceCount();

    const res = await app.request("/api/storage/traces/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: { scope: "all" }, previewToken: staleToken }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { kind: string; details: Record<string, unknown> } };
    expect(body.error.kind).toBe("Conflict");
    expect(body.error.details["reason"]).toBe("preview_stale");
    expect(traceCount()).toBe(before);

    // The refreshed preview re-binds: the reconfirmed run goes through.
    const refreshedToken = await previewToken("?scope=all");
    const refreshed = await app.request("/api/storage/traces/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: { scope: "all" }, previewToken: refreshedToken }),
    });
    expect(refreshed.status).toBe(200);
    expect(((await refreshed.json()) as { deletedTraceCount: number }).deletedTraceCount).toBe(before);
    expect(traceCount()).toBe(0);
  });

  it("rejects a missing token, an out-of-range day count, a malformed body, a bad scope, and unknown fields with a named 400", async () => {
    // RV-14: the confirmation without a token is not a run.
    const missingToken = await app.request("/api/storage/traces/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: { scope: "all" } }),
    });
    expect(missingToken.status).toBe(400);
    const emptyToken = await app.request("/api/storage/traces/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: { scope: "all" }, previewToken: "" }),
    });
    expect(emptyToken.status).toBe(400);
    // RV-14: the review's one-billion-days body is a validation refusal.
    const billion = await app.request("/api/storage/traces/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: { scope: "olderThan", olderThanDays: 1_000_000_000 }, previewToken: "t" }),
    });
    expect(billion.status).toBe(400);
    const malformed = await app.request("/api/storage/traces/cleanup", { method: "POST", body: "not json" });
    expect(malformed.status).toBe(400);
    const badScope = await app.request("/api/storage/traces/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: { scope: "everything" }, previewToken: "t" }),
    });
    expect(badScope.status).toBe(400);
    const unknownField = await app.request("/api/storage/traces/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: { scope: "all" }, previewToken: "t", dryRun: true }),
    });
    expect(unknownField.status).toBe(400);
    const missingDays = await app.request("/api/storage/traces/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: { scope: "olderThan" }, previewToken: "t" }),
    });
    expect(missingDays.status).toBe(400);
    // Nothing was deleted by the refusals.
    expect(traceCount()).toBe(0);
  });
});
