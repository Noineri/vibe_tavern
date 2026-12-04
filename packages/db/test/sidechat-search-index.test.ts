import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "../src/db-connection.js";
import * as schema from "../src/db-schema.js";
import { splitMigrationStatements } from "../src/db-migration-repair.js";
import { ExperienceCopilotStore } from "../src/stores/experience-copilot-store.js";
import { deleteCopilotTurn } from "../src/stores/experience-copilot-turn-delete.js";
import { buildJournalCutFolder, REAL_DRIZZLE_DIR } from "./migration-journal-cut.js";

// L1: (1) import.meta.dir/relative paths and join(tmpdir()) roots;
// (2) no global/registry/env patches; createDb tracks handles for suite cleanup;
// (3) synchronous SQL/awaited store results, no sleeps; (4) runtime-derived paths
// and explicit SQL ordering; (5) no mocks or shared-process state changes;
// (6) committed values or invariants read inside the transaction under test;
// (7) cheap createDb fixtures, real migration subjects built once in beforeAll
// plus one existing-file upgrade/reopen; no provider or content-root container.

type Db = Awaited<ReturnType<typeof createDb>>;
const NOW = "2026-11-26T10:00:00.000Z";
const PREVIOUS_TAG = "0139_kind_the_stranger";
const MAP_TAG = "0140_sidechat-search-documents";
const INDEX_TAG = "0141_sidechat-search";
const ruHouse = "\u0434\u043e\u043c";
const ruHouseUpper = "\u0414\u041e\u041c";

// Owner rows are seeded with raw SQL, never typed `db.insert()`: drizzle's
// insert builder enumerates EVERY column of the CURRENT schema (omitted keys
// become NULL literals in the statement), so a typed insert cannot write into
// a journal-cut database whose schema predates later columns (see
// migration-journal-cut.ts's contract: seed legacy rows with raw SQL). The
// statements name exactly the columns a historical database already has and
// produce the same rows the previous typed seed wrote — next_seq is 0 only on
// t1/t2, NULL elsewhere; omitted defaulted columns take their DB defaults.
function seedOwners(db: Db) {
  db.$client.run(`INSERT INTO characters (id, name, description, alternate_greetings_json, extensions_json, tags_json, status, created_at, updated_at)
    VALUES ('character', 'Fixture', '', '[]', '{}', '[]', 'active', '${NOW}', '${NOW}')`);
  db.$client.run(`INSERT INTO chats (id, character_id, persona_id, active_branch_id, prompt_preset_id, title, summary, message_history_limit, status, created_at, updated_at)
    VALUES ('chat-1', 'character', NULL, 'branch-1', NULL, 'Fixture', '', 0, 'active', '${NOW}', '${NOW}'),
           ('chat-2', 'character', NULL, 'branch-other', NULL, 'Fixture', '', 0, 'active', '${NOW}', '${NOW}')`);
  db.$client.run(`INSERT INTO chat_branches (id, chat_id, parent_branch_id, forked_from_message_id, label, created_at)
    VALUES ('branch-1', 'chat-1', NULL, NULL, 'branch-1', '${NOW}'),
           ('branch-2', 'chat-1', NULL, NULL, 'branch-2', '${NOW}'),
           ('branch-fork', 'chat-1', NULL, NULL, 'branch-fork', '${NOW}'),
           ('branch-other', 'chat-2', NULL, NULL, 'branch-other', '${NOW}')`);
  db.$client.run(`INSERT INTO experience_copilot_threads (id, chat_id, branch_id, agent_kind, next_seq, archived_at, draft_session_id, created_at, updated_at)
    VALUES ('t1', 'chat-1', 'branch-1', 'sidechat-ooc', 0, NULL, NULL, '${NOW}', '${NOW}'),
           ('t2', 'chat-1', 'branch-2', 'sidechat-ooc', 0, NULL, NULL, '${NOW}', '${NOW}'),
           ('archived', 'chat-1', 'branch-1', 'sidechat-ooc', NULL, '${NOW}', NULL, '${NOW}', '${NOW}'),
           ('director', 'chat-1', 'branch-1', 'director', NULL, NULL, NULL, '${NOW}', '${NOW}'),
           ('other', 'chat-2', 'branch-other', 'sidechat-ooc', NULL, NULL, NULL, '${NOW}', '${NOW}'),
           ('draft', NULL, NULL, NULL, NULL, NULL, 'draft-session', '${NOW}', '${NOW}')`);
}

async function setup() {
  const db = await createDb(":memory:");
  seedOwners(db);
  let step = 0;
  let nextId = 0;
  const store = new ExperienceCopilotStore(db, {
    clock: { now: () => new Date(Date.parse(NOW) + ++step * 1000).toISOString() },
    idGenerator: { next: (prefix) => `${prefix}-index-${String(++nextId).padStart(4, "0")}` },
  });
  return { db, store };
}

function insert(db: Db, id: string, content: string, role = "assistant", threadId = "t1") {
  db.insert(schema.experienceCopilotMessages).values({ id, threadId, role, content, createdAt: NOW }).run();
}

/** Fixture oracle only: production bounded scans/cursors belong to SQC-2b. */
function hits(db: Db, expression: string, threadId: string | null = null): string[] {
  return db.$client.query<{ message_id: string }, [string, string | null, string | null]>(`
    SELECT documents.message_id FROM sidechat_message_search
    JOIN sidechat_search_documents AS documents ON documents.id = sidechat_message_search.rowid
    JOIN sidechat_search_source AS source ON source.message_id = documents.message_id
    WHERE sidechat_message_search MATCH ? AND (? IS NULL OR source.thread_id = ?)
    ORDER BY documents.message_id
  `).all(expression, threadId, threadId).map((row) => row.message_id);
}

function documents(db: Db) {
  return db.$client.query<{ id: number; message_id: string }, []>(
    "SELECT id, message_id FROM sidechat_search_documents ORDER BY message_id",
  ).all();
}

function consistent(db: Db) {
  const client = db.$client;
  client.exec("INSERT INTO sidechat_message_search(sidechat_message_search) VALUES('integrity-check')");
  expect(client.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(client.query(`SELECT documents.message_id FROM sidechat_search_documents AS documents
    LEFT JOIN sidechat_search_source AS source ON source.message_id = documents.message_id
    WHERE source.message_id IS NULL ORDER BY documents.message_id`).all()).toEqual([]);
  expect(client.query(`SELECT source.message_id FROM sidechat_search_source AS source
    LEFT JOIN sidechat_search_documents AS documents ON documents.message_id = source.message_id
    WHERE documents.id IS NULL ORDER BY source.message_id`).all()).toEqual([]);
  expect(client.query(`SELECT rowid FROM sidechat_message_search
    WHERE rowid NOT IN (SELECT id FROM sidechat_search_documents)`).all()).toEqual([]);
  expect(client.query(`SELECT documents.id FROM sidechat_search_documents AS documents
    JOIN sidechat_search_source AS source ON source.message_id = documents.message_id
    LEFT JOIN sidechat_message_search ON sidechat_message_search.rowid = documents.id
    WHERE sidechat_message_search.rowid IS NULL OR sidechat_message_search.content IS NOT source.content`).all()).toEqual([]);
}

function rebuild(db: Db) {
  db.transaction(() => {
    // Canonical repair, not merely FTS's native re-tokenization of its own copy.
    db.$client.exec(`DELETE FROM sidechat_message_search;
      DELETE FROM sidechat_search_documents;
      INSERT INTO sidechat_search_documents(message_id) SELECT message_id FROM sidechat_search_source;`);
    consistent(db);
  });
}

function originals(db: Db) {
  return ["experience_copilot_threads", "experience_copilot_messages", "agent_thread_context_events"].map((table) => (
    db.$client.query(`SELECT * FROM ${table} ORDER BY id`).all()
  ));
}

describe("SQC-2a baseline canonical write boundaries", () => {
  test("baseline: real append/edit keeps payloads and interleaved sequencing", async () => {
    const { db, store } = await setup();
    const user = await store.appendMessage("t1", { role: "user", content: "original request" });
    const assistant = await store.appendMessage("t1", { role: "assistant", content: "original answer", reasoning: "private reasoning" });
    await store.updateAssistantContent("t1", assistant.id, "edited answer");
    const rows = await store.listMessages("t1");
    expect(rows.map((row) => [row.id, row.role, row.content, row.seq])).toEqual([
      [user.id, "user", "original request", 0], [assistant.id, "assistant", "edited answer", 1],
    ]);
    expect(rows[1]?.reasoning).toBe("private reasoning");
    expect(db.$client.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  });
});

describe("SQC-2a real migration boundary", () => {
  let fresh: Db;
  let previousBytes: Uint8Array;
  let previousRows: ReturnType<typeof originals>;

  beforeAll(async () => {
    fresh = await createDb(":memory:", undefined, { realMigrations: true });
    const folder = await buildJournalCutFolder(PREVIOUS_TAG);
    const work = await mkdtemp(join(tmpdir(), "vt-search-before-"));
    const path = join(work, "before.db");
    const previous = await createDb(path, folder);
    seedOwners(previous);
    insert(previous, "compacted-user", `original alpha ${ruHouse}`, "user");
    insert(previous, "assistant", "visible beta");
    insert(previous, "tool", "toolneedle", "tool");
    insert(previous, "digest", "digestneedle", "digest");
    insert(previous, "wrong-kind", "directorneedle", "assistant", "director");
    insert(previous, "draft-message", "draftneedle", "user", "draft");
    insert(previous, "old-session", "archivedneedle", "user", "archived");
    previous.$client.exec(`UPDATE experience_copilot_messages SET reasoning = 'reasoningneedle',
      tool_calls_json = '[{"arguments":"argumentsneedle"}]', attachments_json = '["fileneedle"]',
      prompt_attachments_json = '["attachmentneedle"]' WHERE id = 'assistant'`);
    previous.insert(schema.agentThreadContextEvents).values({
      id: "snapshot", threadId: "t1", kind: "rp_sync", payloadJson: '{"messages":[{"content":"snapshotneedle"}]}', createdAt: NOW,
    }).run();
    previousRows = originals(previous);
    previous.$client.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;");
    previous.$client.close();
    previousBytes = new Uint8Array(await Bun.file(path).arrayBuffer());
  });

  test("fresh native SQLite installs a trigram/full-detail index and stable integer document identity", () => {
    const client = fresh.$client;
    const sql = client.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'sidechat_message_search'").get()?.sql;
    expect(sql).toContain("fts5");
    expect(sql).toContain("trigram case_sensitive 0");
    expect(sql).toContain("detail=full");
    const columns = client.query<{ name: string; type: string; pk: number }, []>("PRAGMA table_info(sidechat_search_documents)").all();
    expect(columns.find((column) => column.name === "id")).toMatchObject({ type: "INTEGER", pk: 1 });
    expect(client.query<{ name: string }, []>("PRAGMA table_info(sidechat_message_search)").all().map((column) => column.name)).toEqual(["content"]);
    expect(client.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'agent_feed_%'").all()).toHaveLength(6);
    expect(client.query<{ detail: string }, [string]>("EXPLAIN QUERY PLAN SELECT rowid FROM sidechat_message_search WHERE sidechat_message_search MATCH ?")
      .all('"alpha"').some((row) => /VIRTUAL TABLE INDEX .*M[0-9]/u.test(row.detail))).toBe(true);
    consistent(fresh);
  });

  test("the two new journal watermarks are strictly increasing and custom triggers remain whole repair statements", async () => {
    const journal = await Bun.file(join(REAL_DRIZZLE_DIR, "meta", "_journal.json")).json() as {
      entries: { tag: string; when: number }[];
    };
    const before = journal.entries.findIndex((entry) => entry.tag === PREVIOUS_TAG);
    expect(journal.entries[before + 1]?.tag).toBe(MAP_TAG);
    expect(journal.entries[before + 2]?.tag).toBe(INDEX_TAG);
    expect(journal.entries[before + 1]!.when).toBeGreaterThan(journal.entries[before]!.when);
    expect(journal.entries[before + 2]!.when).toBeGreaterThan(journal.entries[before + 1]!.when);
    const sql = await Bun.file(join(REAL_DRIZZLE_DIR, `${INDEX_TAG}.sql`)).text();
    const statements = splitMigrationStatements(sql);
    expect(statements.filter((statement) => statement.startsWith("CREATE TRIGGER"))).toHaveLength(7);
    expect(statements.filter((statement) => statement.startsWith("CREATE TRIGGER")).every((statement) => statement.endsWith("END"))).toBe(true);
    const snapshot = await Bun.file(join(REAL_DRIZZLE_DIR, "meta", "0141_snapshot.json")).json() as { tables: Record<string, unknown> };
    expect(snapshot.tables["sidechat_search_documents"]).toBeDefined();
  });

  test("an existing-data upgrade backfills only eligible text and reopens without rewriting source bytes", async () => {
    const work = await mkdtemp(join(tmpdir(), "vt-search-upgrade-"));
    const path = join(work, "upgrade.db");
    await Bun.write(path, previousBytes);
    const upgraded = await createDb(path);
    expect(originals(upgraded)).toEqual(previousRows);
    expect(hits(upgraded, '"alpha"')).toEqual(["compacted-user"]);
    expect(hits(upgraded, '"beta"')).toEqual(["assistant"]);
    expect(hits(upgraded, '"archivedneedle"')).toEqual(["old-session"]);
    for (const needle of ["toolneedle", "digestneedle", "directorneedle", "draftneedle", "reasoningneedle", "argumentsneedle", "fileneedle", "attachmentneedle", "snapshotneedle"]) {
      expect(hits(upgraded, `"${needle}"`)).toEqual([]);
    }
    const identities = documents(upgraded);
    const stamps = upgraded.$client.query("SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at").all();
    consistent(upgraded);
    upgraded.$client.close();
    const reopened = await createDb(path);
    expect(originals(reopened)).toEqual(previousRows);
    expect(documents(reopened)).toEqual(identities);
    expect(reopened.$client.query("SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at").all()).toEqual(stamps);
    expect(hits(reopened, '"alpha"')).toEqual(["compacted-user"]);
    consistent(reopened);
  });
});

describe("SQC-2a transactional trigram maintenance", () => {
  test("native trigram matching supports RU/EN infixes, AND, contiguous short-word phrases and literal punctuation", async () => {
    const { db } = await setup();
    insert(db, "match", `Alphabet ${ruHouseUpper} before \u044f ${ruHouseUpper} after say "hi" 100% a_b foo* caf\u00e9`);
    insert(db, "apart", `alpha \u044f ... ${ruHouse}`);
    expect(hits(db, '"PHAB"')).toEqual(["match"]);
    expect(hits(db, `"${ruHouse}"`)).toEqual(["apart", "match"]);
    expect(hits(db, `"alpha" AND "${ruHouse}"`)).toEqual(["apart", "match"]);
    expect(hits(db, `"\u044f ${ruHouse}"`)).toEqual(["match"]);
    expect(hits(db, '"say ""hi"""')).toEqual(["match"]);
    for (const needle of ["100%", "a_b", "foo*", "caf\u00e9"]) expect(hits(db, `"${needle}"`)).toEqual(["match"]);
    expect(hits(db, '"cafe"')).toEqual([]);
    expect(hits(db, '"\u044f"')).toEqual([]); // Native gap; SQC-2b must use the shared SQL predicate, not drop this term.
    consistent(db);
  });

  test("only eligible sidechat message bodies are indexed, never metadata or another host kind", async () => {
    const { db, store } = await setup();
    const user = await store.appendMessage("t1", { role: "user", content: "visibleneedle" });
    await store.appendMessage("t1", { role: "digest", content: "digestneedle", toolCallId: user.id });
    await store.appendMessage("t1", { role: "assistant", content: "answerneedle", reasoning: "reasoningneedle", toolCallsJson: '[{"arguments":"argumentsneedle"}]' });
    for (const role of ["tool", "system"]) insert(db, role, "hiddenneedle", role);
    insert(db, "director", "hiddenneedle", "user", "director");
    insert(db, "draft", "hiddenneedle", "user", "draft");
    insert(db, "archived", "archivedneedle", "user", "archived");
    expect(hits(db, '"visibleneedle"')).toEqual([user.id]);
    expect(hits(db, '"archivedneedle"')).toEqual(["archived"]);
    for (const needle of ["digestneedle", "reasoningneedle", "argumentsneedle", "hiddenneedle"]) expect(hits(db, `"${needle}"`)).toEqual([]);
    consistent(db);
  });

  test("empty bodies, metadata/no-op writes and source-ID changes preserve the right document", async () => {
    const { db } = await setup();
    insert(db, "empty", "", "user");
    insert(db, "message", "renameneedle");
    const identity = documents(db).find((document) => document.message_id === "message")!.id;
    db.$client.exec(`CREATE TEMP TRIGGER reject_metadata_reindex BEFORE UPDATE ON main.sidechat_search_documents
      BEGIN SELECT RAISE(ABORT, 'unexpected metadata reindex'); END;`);
    expect(() => db.$client.exec("UPDATE sidechat_search_documents SET message_id = message_id WHERE message_id = 'message'"))
      .toThrow("unexpected metadata reindex");
    db.$client.exec(`UPDATE experience_copilot_messages SET reasoning = 'hidden', seq = 99, content = content WHERE id = 'message';
      DROP TRIGGER reject_metadata_reindex;
      UPDATE experience_copilot_messages SET id = 'renamed' WHERE id = 'message';`);
    expect(documents(db)).toHaveLength(2);
    expect(documents(db).find((document) => document.message_id === "renamed")?.id).toBe(identity);
    expect(hits(db, '"renameneedle"')).toEqual(["renamed"]);
    consistent(db);
  });

  test("an index write refusal aborts the real assistant edit without changing its source or epoch", async () => {
    const { db, store } = await setup();
    const message = await store.appendMessage("t1", { role: "assistant", content: "originalneedle" });
    const before = originals(db);
    const identities = documents(db);
    db.$client.exec(`CREATE TEMP TRIGGER refuse_index_edit BEFORE UPDATE ON main.sidechat_search_documents
      BEGIN SELECT RAISE(ABORT, 'fixture index refusal'); END;`);
    await expect(store.updateAssistantContent("t1", message.id, "refusedneedle")).rejects.toThrow("fixture index refusal");
    expect(originals(db)).toEqual(before);
    expect(documents(db)).toEqual(identities);
    expect(hits(db, '"originalneedle"')).toEqual([message.id]);
    expect(hits(db, '"refusedneedle"')).toEqual([]);
    consistent(db);
  });

  test("real assistant edits remove old tokens while retaining the source and document identities", async () => {
    const { db, store } = await setup();
    const message = await store.appendMessage("t1", { role: "assistant", content: "oldneedle" });
    const before = documents(db);
    await store.updateAssistantContent("t1", message.id, "newneedle");
    expect(hits(db, '"oldneedle"')).toEqual([]);
    expect(hits(db, '"newneedle"')).toEqual([message.id]);
    expect(documents(db)).toEqual(before);
    consistent(db);
  });

  test("role, thread and thread-eligibility changes remove and restore the right projection", async () => {
    const { db } = await setup();
    insert(db, "message", "needle");
    db.$client.exec("UPDATE experience_copilot_messages SET thread_id = 't2' WHERE id = 'message'");
    expect(hits(db, '"needle"', "t1")).toEqual([]);
    expect(hits(db, '"needle"', "t2")).toEqual(["message"]);
    for (const role of ["tool", "digest", "system", "assistant", "user"]) {
      db.$client.query("UPDATE experience_copilot_messages SET role = ? WHERE id = 'message'").run(role);
      expect(hits(db, '"needle"')).toEqual(["assistant", "user"].includes(role) ? ["message"] : []);
      consistent(db);
    }
    db.$client.exec("UPDATE experience_copilot_messages SET thread_id = 'director' WHERE id = 'message'");
    expect(hits(db, '"needle"')).toEqual([]);
    db.$client.exec("UPDATE experience_copilot_messages SET thread_id = 't2' WHERE id = 'message'");
    for (const update of ["agent_kind = 'unavailable'", "chat_id = NULL", "branch_id = NULL"]) {
      db.$client.exec(`UPDATE experience_copilot_threads SET ${update} WHERE id = 't2'`);
      expect(hits(db, '"needle"')).toEqual([]);
      db.$client.exec("UPDATE experience_copilot_threads SET agent_kind = 'sidechat-ooc', chat_id = 'chat-1', branch_id = 'branch-2' WHERE id = 't2'");
      expect(hits(db, '"needle"')).toEqual(["message"]);
      consistent(db);
    }
  });

  test.each([0, 1])("REPLACE, ignored inserts and UPSERT remain coherent with recursive_triggers=%i", async (recursive) => {
    const { db } = await setup();
    db.$client.exec(`PRAGMA recursive_triggers = ${recursive}`);
    insert(db, "message", "oldneedle");
    db.$client.exec(`INSERT OR IGNORE INTO experience_copilot_messages(id, thread_id, role, content, created_at)
      VALUES ('message', 't2', 'tool', 'ignoredneedle', '${NOW}')`);
    expect(hits(db, '"oldneedle"')).toEqual(["message"]);
    db.$client.exec(`INSERT OR REPLACE INTO experience_copilot_messages(id, thread_id, role, content, created_at)
      VALUES ('message', 't2', 'assistant', 'replacedneedle', '${NOW}')`);
    expect(hits(db, '"oldneedle"')).toEqual([]);
    expect(hits(db, '"replacedneedle"', "t2")).toEqual(["message"]);
    db.$client.exec(`INSERT INTO experience_copilot_messages(id, thread_id, role, content, created_at)
      VALUES ('message', 't1', 'assistant', 'upsertneedle', '${NOW}')
      ON CONFLICT(id) DO UPDATE SET thread_id = excluded.thread_id, content = excluded.content`);
    expect(hits(db, '"replacedneedle"')).toEqual([]);
    expect(hits(db, '"upsertneedle"', "t1")).toEqual(["message"]);
    db.$client.exec(`INSERT OR REPLACE INTO experience_copilot_messages(id, thread_id, role, content, created_at)
      VALUES ('message', 't1', 'tool', 'hiddenneedle', '${NOW}')`);
    expect(hits(db, '"upsertneedle"')).toEqual([]);
    expect(hits(db, '"hiddenneedle"')).toEqual([]);
    consistent(db);
  });

  test("regenerate and turn deletion keep unrelated turns and other threads searchable", async () => {
    const { db, store } = await setup();
    const user = await store.appendMessage("t1", { role: "user", content: "userneedle" });
    const answer = await store.appendMessage("t1", { role: "assistant", content: "answerneedle" });
    const next = await store.appendMessage("t1", { role: "user", content: "nextneedle" });
    const other = await store.appendMessage("other", { role: "assistant", content: "otherneedle" });
    expect((await deleteCopilotTurn({ db }, "t1", answer.id, false)).status).toBe("deleted");
    expect(hits(db, '"answerneedle"')).toEqual([]);
    expect(hits(db, '"userneedle"')).toEqual([user.id]);
    expect((await deleteCopilotTurn({ db }, "t1", user.id, true)).status).toBe("deleted");
    expect(hits(db, '"userneedle"')).toEqual([]);
    expect(hits(db, '"nextneedle"')).toEqual([next.id]);
    expect(hits(db, '"otherneedle"')).toEqual([other.id]);
    consistent(db);
  });

  test("the real branch fork indexes new persisted IDs without borrowing the source identity", async () => {
    const { db, store } = await setup();
    const source = await store.appendMessage("t1", { role: "assistant", content: "forkneedle" });
    const copy = await store.forkChatThreadToBranch("t1", "branch-fork", {
      eventPayload: (_kind, payloadJson) => ({ payloadJson }),
      frontierJson: (value) => value,
      trailingEvent: { kind: "branch_forked", payload: {} },
    });
    expect(copy).not.toBeNull();
    if (!copy) throw new Error("Expected a persisted fork");
    const [message] = await store.listMessages(copy.id);
    expect(message?.id).not.toBe(source.id);
    expect(hits(db, '"forkneedle"', "t1")).toEqual([source.id]);
    expect(hits(db, '"forkneedle"', copy.id)).toEqual([message!.id]);
    consistent(db);
  });

  test.each([
    "DELETE FROM experience_copilot_threads WHERE id = 't1'",
    "DELETE FROM chat_branches WHERE id = 'branch-1'",
    "DELETE FROM chats WHERE id = 'chat-1'",
  ])("foreign-key cascade cleans documents and tokens: %s", async (statement) => {
    const { db } = await setup();
    insert(db, "removed", "removedneedle");
    insert(db, "survivor", "survivorneedle", "assistant", "other");
    db.$client.exec(statement);
    expect(hits(db, '"removedneedle"')).toEqual([]);
    expect(hits(db, '"survivorneedle"')).toEqual(["survivor"]);
    consistent(db);
  });

  test("rollback and constraint refusal restore source rows, document IDs, tokens and epochs together", async () => {
    const { db } = await setup();
    insert(db, "message", "originalneedle");
    const before = originals(db);
    const identities = documents(db);
    expect(() => db.transaction(() => {
      db.$client.exec("UPDATE experience_copilot_messages SET content = 'temporaryneedle' WHERE id = 'message'");
      insert(db, "new", "newneedle");
      expect(hits(db, '"temporaryneedle"')).toEqual(["message"]);
      expect(hits(db, '"newneedle"')).toEqual(["new"]);
      throw new Error("abort fixture");
    })).toThrow("abort fixture");
    expect(() => insert(db, "invalid", "invalidneedle", "assistant", "missing-thread")).toThrow();
    expect(originals(db)).toEqual(before);
    expect(documents(db)).toEqual(identities);
    expect(hits(db, '"originalneedle"')).toEqual(["message"]);
    expect(hits(db, '"temporaryneedle"')).toEqual([]);
    expect(hits(db, '"newneedle"')).toEqual([]);
    consistent(db);
  });

  test("VACUUM and native index rebuild retain integer-document to persisted-message identity", async () => {
    const { db } = await setup();
    insert(db, "remove", "discardneedle");
    insert(db, "keep", "survivorneedle");
    db.$client.exec("DELETE FROM experience_copilot_messages WHERE id = 'remove'");
    const before = documents(db);
    db.$client.exec("VACUUM; INSERT INTO sidechat_message_search(sidechat_message_search) VALUES('rebuild');");
    expect(documents(db)).toEqual(before);
    expect(hits(db, '"survivorneedle"')).toEqual(["keep"]);
    expect(hits(db, '"discardneedle"')).toEqual([]);
    consistent(db);
  });

  test("canonical transactional rebuild removes orphan tokens, restores missing documents and rolls back atomically", async () => {
    const { db } = await setup();
    insert(db, "keep", "canonicalneedle");
    const source = originals(db);
    db.$client.exec("DELETE FROM sidechat_search_documents; INSERT INTO sidechat_message_search(rowid, content) VALUES (99999, 'orphanneedle');");
    rebuild(db);
    expect(hits(db, '"canonicalneedle"')).toEqual(["keep"]);
    expect(db.$client.query("SELECT rowid FROM sidechat_message_search WHERE sidechat_message_search MATCH '\"orphanneedle\"'").all()).toEqual([]);
    const identities = documents(db);
    expect(() => db.transaction(() => {
      rebuild(db);
      throw new Error("abort rebuild");
    })).toThrow("abort rebuild");
    expect(documents(db)).toEqual(identities);
    expect(originals(db)).toEqual(source);
    consistent(db);
  });
});
