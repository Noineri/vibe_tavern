import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseSidechatSearchQuery } from "@vibe-tavern/domain";
import { createDb, type AppDb } from "../src/db-connection.js";
import * as schema from "../src/db-schema.js";
import { ExperienceCopilotStore } from "../src/stores/experience-copilot-store.js";
import {
  buildSidechatSearchCandidateQuery, readSidechatMessageSearch, rebuildSidechatSearchIndex,
  SIDECHAT_SEARCH_SCAN_POLICY, type SidechatSearchPageResult,
} from "../src/stores/sidechat-message-search.js";

// L1: (1) only derived vt- temp paths; (2) no globals/env/registry mutations;
// (3) awaited opens and synchronous real SQL, no sleeps; (4) join/tmpdir and
// explicit coordinate order; (5) no mocks, isolated DB per test; (6) committed
// rows/cursors/SQL plans, not transient state; (7) template-backed createDb,
// bounded rows, one WAL snapshot fixture, no providers/builds/content roots.
const NOW = "2026-11-27T10:00:00.000Z";
const HOUSE = "\u044f \u0434\u043e\u043c";

function ready(result: SidechatSearchPageResult) {
  expect(result.status).toBe("ready");
  if (result.status !== "ready") throw new Error(`Expected ready, got ${result.status}`);
  return result;
}
function cursor(page: ReturnType<typeof ready>) {
  expect(page.nextCursor).not.toBeNull();
  if (!page.nextCursor) throw new Error("Expected continuation");
  return page.nextCursor;
}
function parsed(q: string) {
  const result = parseSidechatSearchQuery(q);
  if (!result.ok) throw new Error(result.error);
  return result.query;
}
async function setup(path = ":memory:") {
  const db = await createDb(path);
  db.insert(schema.characters).values({ id: "character", name: "Fixture", description: "", alternateGreetingsJson: "[]", extensionsJson: "{}", tagsJson: "[]", status: "active", createdAt: NOW, updatedAt: NOW }).run();
  db.insert(schema.chats).values({ id: "chat", characterId: "character", activeBranchId: "branch", title: "Fixture", summary: "", status: "active", createdAt: NOW, updatedAt: NOW }).run();
  db.insert(schema.chatBranches).values({ id: "branch", chatId: "chat", label: "Fixture", createdAt: NOW }).run();
  db.insert(schema.experienceCopilotThreads).values([
    { id: "t1", chatId: "chat", branchId: "branch", agentKind: "sidechat-ooc", createdAt: NOW, updatedAt: NOW },
    { id: "t2", chatId: "chat", branchId: "branch", agentKind: "sidechat-ooc", archivedAt: NOW, createdAt: NOW, updatedAt: NOW },
    { id: "director", chatId: "chat", branchId: "branch", agentKind: "director", createdAt: NOW, updatedAt: NOW },
    { id: "draft", draftSessionId: "draft-session", createdAt: NOW, updatedAt: NOW },
  ]).run();
  let id = 0;
  const store = new ExperienceCopilotStore(db, {
    clock: { now: () => NOW }, idGenerator: { next: (prefix) => `${prefix}-${String(++id).padStart(6, "0")}` },
  });
  return { db, store };
}
function insert(db: AppDb, id: string, content: string, seq: number | null = 0, role = "assistant", threadId = "t1", createdAt = NOW) {
  db.insert(schema.experienceCopilotMessages).values({ id, threadId, role, content, seq, createdAt }).run();
}

test.each([
  ["PHAB beta", "alphabet ... beta"],
  [`"${HOUSE}"`, `prefix \u042f \u0414\u041e\u041c suffix`],
  ["\u044f \u0434\u043e\u043c", "\u0414\u041e\u041c ... \u042f"],
  ['"\u0442\u044b \u0438 \u044f"', "\u0422\u042b \u0418 \u042f"],
  ['"say ""hi"""', 'we say "hi" now'],
  ["%_ * OR NOT NEAR", "literal %_ * OR NOT NEAR"],
  ["alpha q", "alpha ... q"],
])("real store search preserves literal AND/phrase semantics: %s", async (q, content) => {
  const { db, store } = await setup();
  insert(db, "hit", content);
  insert(db, "wrong", "unrelated text", 1);
  const page = ready(await store.searchMessages("t1", { q, limit: 30 }));
  expect(page.results.map((hit) => hit.messageId)).toEqual(["hit"]);
  expect(page.scanComplete).toBe(true);
  expect(page.hasMore).toBe(false);
  expect(page.nextCursor).toBeNull();
});

test.each([
  ["i\u0307ab", "\u0130AB"],
  ["\u10d0\u10d1\u10d2", "\u1c90\u1c91\u1c92"],
  ["\u0391\u039f\u03a3", "\u0391\u039f\u03a3"],
])("canonical Unicode matches survive native FTS folding gaps: %s", async (q, content) => {
  const { db, store } = await setup();
  insert(db, "unicode", content);
  const page = ready(await store.searchMessages("t1", { q, limit: 30 }));
  expect(page.results.map((hit) => hit.messageId)).toEqual(["unicode"]);
  const hit = page.results[0]!;
  expect(hit.matches.length).toBeGreaterThan(0);
  for (const range of hit.matches) expect(hit.snippet.slice(range.start, range.end).length).toBeGreaterThan(0);
});

test("phrases do not normalize whitespace, accents, yo, punctuation or operator syntax", async () => {
  const { db, store } = await setup();
  insert(db, "spaces", "say  hi");
  insert(db, "accent", "\u00e9ab", 1);
  insert(db, "yo", "\u0451\u0436\u0438\u043a", 2);
  for (const q of ['"say hi"', "e\u0301ab", "\u0435\u0436\u0438\u043a", "alpha OR missing", '" OR 1=1 --"']) {
    expect(ready(await store.searchMessages("t1", { q, limit: 30 })).results).toEqual([]);
  }
});

test("only selected-thread eligible bodies are searched, including archived sessions", async () => {
  const { db, store } = await setup();
  insert(db, "body", "alpha", 0, "user");
  insert(db, "compacted", "alpha compacted original", 1);
  insert(db, "tool", "alpha", 2, "tool");
  insert(db, "digest", "alpha", 3, "digest");
  insert(db, "system", "alpha", 4, "system");
  insert(db, "metadata", "ordinary", 5);
  db.$client.exec("UPDATE experience_copilot_messages SET reasoning='alpha', tool_calls_json='alpha', prompt_attachments_json='[]' WHERE id='metadata'");
  insert(db, "other-session", "alpha", 0, "assistant", "t2");
  insert(db, "other-kind", "alpha", 0, "assistant", "director");
  db.insert(schema.agentThreadContextEvents).values({ id: "snapshot", threadId: "t1", seq: 6, kind: "rp_sync", payloadJson: JSON.stringify({ text: "alpha" }), createdAt: NOW }).run();
  expect(ready(await store.searchMessages("t1", { q: "alpha", limit: 30 })).results.map((hit) => hit.messageId)).toEqual(["compacted", "body"]);
  expect(ready(await store.searchMessages("t2", { q: "alpha", limit: 30 })).results.map((hit) => hit.messageId)).toEqual(["other-session"]);
  for (const id of ["director", "draft", "missing"]) expect((await store.searchMessages(id, { q: "alpha", limit: 30 })).status).toBe("missing-thread");
});

test("canonical newest-first paging crosses equal-time seq ties and the NULL legacy prefix without gaps", async () => {
  const { db, store } = await setup();
  for (const [id, seq, time] of [
    ["legacy-a", null, "2099-01-01T00:00:00.000Z"], ["legacy-b", null, "2099-01-01T00:00:00.000Z"],
    ["seq-zero", 0, "2099-01-01T00:00:00.000Z"], ["seq-a", 1, NOW], ["seq-b", 1, NOW],
  ] as const) insert(db, id, "alpha", seq, "assistant", "t1", time);
  let page = ready(await store.searchMessages("t1", { q: "alpha", limit: 2 }));
  const head = page.head;
  const ids = page.results.map((hit) => hit.messageId);
  for (let step = 0; page.hasMore && step < 5; step++) {
    page = ready(await store.searchMessages("t1", { q: "ALPHA", limit: 2, cursor: cursor(page) }));
    expect(page.head).toEqual(head);
    ids.push(...page.results.map((hit) => hit.messageId));
  }
  expect(ids).toEqual(["seq-b", "seq-a", "seq-zero", "legacy-b", "legacy-a"]);
  expect(page.scanComplete).toBe(true);
  expect(new Set(ids).size).toBe(ids.length);
});

test.each(["a b", "alpha q"])("a bounded empty intermediate page retains continuation: %s", async (q) => {
  const { db, store } = await setup();
  const budget = SIDECHAT_SEARCH_SCAN_POLICY.maxCandidates;
  db.$client.transaction(() => {
    for (let seq = 0; seq < budget + 2; seq++) insert(db, `m-${String(seq).padStart(4, "0")}`, seq === 0 ? "alpha q ab" : "alpha zzz", seq);
  })();
  const first = ready(await store.searchMessages("t1", { q, limit: 30 }));
  expect(first.results).toEqual([]);
  expect(first.scanComplete).toBe(false);
  expect(first.hasMore).toBe(true);
  expect(cursor(first).position.id).toBe("m-0002");
  const second = ready(await store.searchMessages("t1", { q, limit: 30, cursor: cursor(first) }));
  expect(second.results.map((hit) => hit.messageId)).toEqual(["m-0000"]);
  expect(second.scanComplete).toBe(true);
  expect(second.hasMore).toBe(false);
});

test("absent all-short terms report exhaustion only after the last bounded candidate batch", async () => {
  const { db, store } = await setup();
  db.$client.transaction(() => {
    for (let seq = 0; seq <= SIDECHAT_SEARCH_SCAN_POLICY.maxCandidates; seq++) insert(db, `absent-${seq}`, "zzz", seq);
  })();
  const first = ready(await store.searchMessages("t1", { q: "x y", limit: 30 }));
  expect(first.results).toEqual([]);
  expect(first.scanComplete).toBe(false);
  const last = ready(await store.searchMessages("t1", { q: "x y", limit: 30, cursor: cursor(first) }));
  expect(last.results).toEqual([]);
  expect(last.scanComplete).toBe(true);
  expect(last.nextCursor).toBeNull();
});

test("a hit limit never advances past unreturned matches", async () => {
  const { db, store } = await setup();
  for (let seq = 0; seq < 4; seq++) insert(db, `hit-${seq}`, "alpha", seq);
  let page = ready(await store.searchMessages("t1", { q: "alpha", limit: 1 }));
  const ids: string[] = [];
  for (let step = 0; step < 4; step++) {
    ids.push(...page.results.map((hit) => hit.messageId));
    if (!page.hasMore) break;
    expect(cursor(page).position.id).toBe(page.results[0]!.messageId);
    page = ready(await store.searchMessages("t1", { q: "alpha", limit: 1, cursor: cursor(page) }));
  }
  expect(ids).toEqual(["hit-3", "hit-2", "hit-1", "hit-0"]);
  expect(page.scanComplete).toBe(true);
});

test("cursors bind thread, parsed query, epoch, real message positions and first-page head", async () => {
  const { db, store } = await setup();
  for (let seq = 0; seq < 3; seq++) insert(db, `hit-${seq}`, "alpha", seq);
  insert(db, "foreign", "alpha", 0, "assistant", "t2");
  const first = ready(await store.searchMessages("t1", { q: "alpha", limit: 1 }));
  const before = cursor(first);
  for (const bad of [
    { ...before, threadId: "t2" }, { ...before, query: "beta" },
    { ...before, head: { ...before.head, id: "foreign" } },
    { ...before, position: { ...before.position, id: "foreign" } },
    { ...before, position: { ...before.position, seq: 99 } },
    { ...before, position: { ...before.position, createdAt: "2000-01-01T00:00:00.000Z" } },
    { ...before, head: { ...before.head, record: "event" as const } },
    { ...before, position: { ...before.position, record: "event" as const } },
    { ...before, head: { ...before.head, id: "hit-0", seq: 0 } },
  ]) expect((await store.searchMessages("t1", { q: "alpha", limit: 1, cursor: bad })).status).toBe("invalid-cursor");
  expect((await store.searchMessages("t1", { q: "alpha", limit: 1, cursor: { ...before, epoch: before.epoch + 1 } })).status).toBe("stale-window");
  expect((await store.searchMessages("t1", { q: "beta", limit: 1, cursor: before })).status).toBe("invalid-cursor");
});

test("suffix appends stay outside a saved head, while destructive source edits invalidate it", async () => {
  const { db, store } = await setup();
  await store.appendMessage("t1", { role: "user", content: "alpha old" });
  const middle = await store.appendMessage("t1", { role: "assistant", content: "alpha middle" });
  const first = ready(await store.searchMessages("t1", { q: "alpha", limit: 1 }));
  const appended = await store.appendMessage("t1", { role: "assistant", content: "alpha new" });
  const second = ready(await store.searchMessages("t1", { q: "alpha", limit: 30, cursor: cursor(first) }));
  expect(second.historyEpoch).toBe(first.historyEpoch);
  expect(second.head).toEqual(first.head);
  expect(second.results.some((hit) => hit.messageId === appended.id)).toBe(false);
  expect(second.results).toHaveLength(1);
  db.$client.query("UPDATE experience_copilot_messages SET content = ? WHERE id = ?").run("changed", middle.id);
  expect((await store.searchMessages("t1", { q: "alpha", limit: 30, cursor: cursor(first) })).status).toBe("stale-window");
});

test.each([
  "DELETE FROM experience_copilot_messages WHERE id='hit-2'",
  "UPDATE experience_copilot_messages SET role='tool' WHERE id='hit-2'",
  "UPDATE experience_copilot_messages SET seq=9 WHERE id='hit-0'",
  "INSERT INTO experience_copilot_messages(id,thread_id,role,content,seq,created_at) VALUES('inserted','t1','assistant','alpha',0,'2026-11-27T10:00:00.000Z')",
])("invalidating source writes return stale before checking a removed/changed cursor: %s", async (write) => {
  const { db, store } = await setup();
  for (let seq = 0; seq < 3; seq++) insert(db, `hit-${seq}`, "alpha", seq);
  const first = ready(await store.searchMessages("t1", { q: "alpha", limit: 1 }));
  db.$client.exec(write);
  const result = await store.searchMessages("t1", { q: "alpha", limit: 1, cursor: cursor(first) });
  expect(result.status).toBe("stale-window");
  if (result.status !== "stale-window") throw new Error("Expected stale cursor");
  expect(result.historyEpoch).toBeGreaterThan(first.historyEpoch);
});

test("a rolled-back source edit preserves the existing search cursor and matching tokens", async () => {
  const { db, store } = await setup();
  for (let seq = 0; seq < 3; seq++) insert(db, `hit-${seq}`, "alpha", seq);
  const first = ready(await store.searchMessages("t1", { q: "alpha", limit: 1 }));
  expect(() => db.$client.transaction(() => {
    db.$client.exec("UPDATE experience_copilot_messages SET content='beta' WHERE id='hit-1'");
    throw new Error("fixture rollback");
  })()).toThrow("fixture rollback");
  const next = ready(await store.searchMessages("t1", { q: "alpha", limit: 30, cursor: cursor(first) }));
  expect(next.historyEpoch).toBe(first.historyEpoch);
  expect(next.results.map((hit) => hit.messageId)).toEqual(["hit-1", "hit-0"]);
});

test("astral and duplicate short terms produce bounded, whole-code-point highlights", async () => {
  const { db, store } = await setup();
  insert(db, "astral", "\ud83d\ude00".repeat(800));
  const page = ready(await store.searchMessages("t1", { q: "\ud83d\ude00 \ud83d\ude00", limit: 30 }));
  const hit = page.results[0]!;
  expect(Array.from(hit.snippet).length).toBeLessThanOrEqual(512);
  expect(hit.matches.length).toBeLessThanOrEqual(SIDECHAT_SEARCH_SCAN_POLICY.maxMatchRanges);
  expect(hit.matches.length).toBeGreaterThan(0);
  for (const range of hit.matches) expect(hit.snippet.slice(range.start, range.end)).toBe("\ud83d\ude00");
});

test("epoch, head, canonical content and index reads share a real WAL snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-sidechat-snapshot-"));
  const path = join(root, "fixture.db");
  const { db } = await setup(path);
  insert(db, "snapshot-hit", "alpha");
  const writer = await createDb(path);
  const initial = ready(readSidechatMessageSearch(db, "t1", { q: "alpha", limit: 30 }));
  db.$client.transaction(() => {
    db.$client.query("SELECT history_epoch FROM experience_copilot_threads WHERE id='t1'").get();
    writer.$client.exec("UPDATE experience_copilot_messages SET content='beta' WHERE id='snapshot-hit'");
    const during = ready(readSidechatMessageSearch(db, "t1", { q: "alpha", limit: 30 }));
    expect(during.historyEpoch).toBe(initial.historyEpoch);
    expect(during.head).toEqual(initial.head);
    expect(during.results.map((hit) => hit.messageId)).toEqual(["snapshot-hit"]);
  })();
  const after = ready(readSidechatMessageSearch(db, "t1", { q: "alpha", limit: 30 }));
  expect(after.historyEpoch).toBeGreaterThan(initial.historyEpoch);
  expect(after.results).toEqual([]);
});

test("the executed candidate SQL uses FTS or thread seek indexes and binds literal data without OFFSET", async () => {
  const { db } = await setup();
  insert(db, "plan", "alpha");
  for (const q of ["alpha q", "a b", "i\u0307ab"]) for (const nullSeq of [false, true]) {
    const sql = buildSidechatSearchCandidateQuery("t1", { query: parsed(q), nullSeq, limit: 7 });
    expect(sql).not.toBeNull();
    if (!sql) throw new Error("Expected candidate query");
    expect(sql.text).not.toMatch(/\bOFFSET\b/i);
    expect(sql.text).not.toMatch(/SELECT\s+\*/i);
    expect(sql.text).not.toMatch(/\bcontent\b/i);
    expect(sql.params.at(-1)).toBe(7);
    const plan = db.$client.query<{ detail: string }, typeof sql.params>(`EXPLAIN QUERY PLAN ${sql.text}`).all(...sql.params).map((row) => row.detail).join("\n");
    if (q === "alpha q") expect(plan).toMatch(/VIRTUAL TABLE INDEX.*M/);
    else expect(plan).toContain("idx_experience_copilot_messages_feed_seek");
    expect(db.$client.query(sql.text).all(...sql.params).length).toBeLessThanOrEqual(7);
  }
});

test("projection returns bounded plain-text snippets and exact non-splitting UTF-16 highlight ranges only", async () => {
  const { db, store } = await setup();
  const content = `${"x".repeat(800)} \ud83d\ude00 <b>\u0130AB</b> alpha ${"z".repeat(800)}`;
  insert(db, "snippet", content);
  const page = ready(await store.searchMessages("t1", { q: "i\u0307ab alpha", limit: 30 }));
  const hit = page.results[0]!;
  expect(Object.keys(hit).sort()).toEqual(["createdAt", "matches", "messageId", "position", "role", "snippet"]);
  expect(Array.from(hit.snippet).length).toBeLessThanOrEqual(512);
  expect(hit.snippet).toContain("<b>\u0130AB</b>");
  expect(hit.snippet).not.toContain("<mark>");
  const matched = hit.matches.map((range) => hit.snippet.slice(range.start, range.end));
  expect(matched).toContain("\u0130AB");
  expect(matched).toContain("alpha");
  for (const range of hit.matches) {
    expect(range.start).toBeGreaterThanOrEqual(0);
    expect(range.end).toBeLessThanOrEqual(hit.snippet.length);
    expect(range.end).toBeGreaterThan(range.start);
    for (const boundary of [range.start, range.end]) {
      const code = hit.snippet.charCodeAt(boundary);
      expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
    }
  }
});

test("canonical content rejects stale FTS positives and transactional rebuild repairs derived data only", async () => {
  const { db, store } = await setup();
  insert(db, "alpha", "alpha");
  insert(db, "beta", "beta", 1);
  const source = db.$client.query("SELECT * FROM experience_copilot_messages ORDER BY id").all();
  const epoch = db.$client.query("SELECT history_epoch FROM experience_copilot_threads WHERE id='t1'").get();
  db.$client.exec("UPDATE sidechat_message_search SET content='alpha' WHERE rowid=(SELECT id FROM sidechat_search_documents WHERE message_id='beta')");
  expect(ready(await store.searchMessages("t1", { q: "alpha", limit: 30 })).results.map((hit) => hit.messageId)).toEqual(["alpha"]);
  db.$client.exec("DELETE FROM sidechat_search_documents WHERE message_id='alpha'");
  db.$client.exec("INSERT INTO sidechat_message_search(rowid,content) VALUES(999999,'alpha orphan')");
  store.rebuildSearchIndex();
  expect(ready(await store.searchMessages("t1", { q: "alpha", limit: 30 })).results.map((hit) => hit.messageId)).toEqual(["alpha"]);
  expect(db.$client.query("SELECT * FROM experience_copilot_messages ORDER BY id").all()).toEqual(source);
  expect(db.$client.query("SELECT history_epoch FROM experience_copilot_threads WHERE id='t1'").get()).toEqual(epoch);
  const documents = db.$client.query("SELECT * FROM sidechat_search_documents ORDER BY id").all();
  const indexed = db.$client.query("SELECT rowid,content FROM sidechat_message_search ORDER BY rowid").all();
  db.$client.exec("CREATE TEMP TRIGGER refuse_rebuild BEFORE INSERT ON sidechat_search_documents BEGIN SELECT RAISE(ABORT, 'fixture rebuild refusal'); END");
  expect(() => rebuildSidechatSearchIndex(db)).toThrow("fixture rebuild refusal");
  expect(db.$client.query("SELECT * FROM sidechat_search_documents ORDER BY id").all()).toEqual(documents);
  expect(db.$client.query("SELECT rowid,content FROM sidechat_message_search ORDER BY rowid").all()).toEqual(indexed);
});

test.each(["cross-chat", "moved-owner", "missing-chat", "missing-branch", "mixed-script", "mixed-draft"])(
  "the search snapshot refuses invalid ownership or a changed server-prechecked owner: %s", async (change) => {
    const { db, store } = await setup();
    insert(db, "body", "alpha");
    const request = { q: "alpha", limit: 30, expectedOwner: { chatId: "chat", branchId: "branch" } };
    expect(ready(await store.searchMessages("t1", request)).results.map((hit) => hit.messageId)).toEqual(["body"]);
    db.insert(schema.chats).values({ id: "other-chat", characterId: "character", activeBranchId: "other-branch", title: "Other", summary: "", status: "active", createdAt: NOW, updatedAt: NOW }).run();
    db.insert(schema.chatBranches).values({ id: "other-branch", chatId: "other-chat", label: "Other", createdAt: NOW }).run();
    if (change === "cross-chat") db.$client.exec("UPDATE experience_copilot_threads SET branch_id='other-branch' WHERE id='t1'");
    if (change === "moved-owner") db.$client.exec("UPDATE experience_copilot_threads SET chat_id='other-chat', branch_id='other-branch' WHERE id='t1'");
    if (change === "mixed-draft") db.$client.exec("UPDATE experience_copilot_threads SET draft_session_id='draft-other' WHERE id='t1'");
    if (["missing-chat", "missing-branch", "mixed-script"].includes(change)) {
      db.$client.exec("PRAGMA foreign_keys = OFF");
      try {
        if (change === "missing-chat") db.$client.exec("DELETE FROM chats WHERE id='chat'");
        if (change === "missing-branch") db.$client.exec("DELETE FROM chat_branches WHERE id='branch'");
        if (change === "mixed-script") db.$client.exec("UPDATE experience_copilot_threads SET script_id='missing-script' WHERE id='t1'");
      } finally { db.$client.exec("PRAGMA foreign_keys = ON"); }
    }
    expect(await store.searchMessages("t1", request)).toEqual({ status: "missing-thread" });
    if (change === "moved-owner") {
      expect(ready(await store.searchMessages("t1", { ...request, expectedOwner: { chatId: "other-chat", branchId: "other-branch" } })).results.map((hit) => hit.messageId)).toEqual(["body"]);
    }
  },
);

test("empty and invalid queries/limits do not broaden a search or expose unrelated history", async () => {
  const { db, store } = await setup();
  const empty = ready(await store.searchMessages("t1", { q: "alpha", limit: 30 }));
  expect(empty.head).toBeNull();
  expect(empty.results).toEqual([]);
  expect(empty.scanComplete).toBe(true);
  insert(db, "body", "alpha");
  for (const q of ["", "ab", '"alpha', '""', "x".repeat(257)]) expect((await store.searchMessages("t1", { q, limit: 30 })).status).toBe("invalid-query");
  for (const limit of [0, -1, 1.5, Number.NaN, SIDECHAT_SEARCH_SCAN_POLICY.maxCandidates + 1]) {
    await expect(store.searchMessages("t1", { q: "alpha", limit })).rejects.toThrow();
  }
});
