import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentThreadContextEvents, characters, chats, chatBranches, scripts,
  createStoreContainer, experienceCopilotMessages, experienceCopilotThreads,
} from "@vibe-tavern/db";
import {
  SIDECHAT_SEARCH_POLICY, sidechatSearchCursorPayloadSchema,
  sidechatSearchResponseSchema, sidechatSearchStaleErrorSchema,
} from "@vibe-tavern/api-contracts";
import { RuntimeApiAdapter } from "../src/api/adapters/runtime-api-adapter.js";
import { createApp } from "../src/server/app-factory.js";
import { conflict, validation } from "../src/shared/errors.js";
import { makeRuntimeApi } from "./routes-test-builders.js";
import { strictTestDouble } from "./strict-test-double.js";

// L1: (1) relative imports and join(tmpdir()) roots only; (2) no process-global,
// env, registry or module patches; connection-local FK changes restore in finally;
// (3) await real HTTP/committed SQLite, no sleeps/timeouts; (4) runtime paths,
// explicit canonical order; (5) fresh fixtures, no mock.module; (6) complete
// HTTP replies and saved rows, never transient state; (7) template-backed real
// stores with unique vt- data roots swept by the API preload. Real composite,
// route/domain/store boundary; fail-on-touch DI doubles ONLY for unrelated
// services, not generation providers: no profiles, model discovery or network.
const NOW = "2026-11-28T10:00:00.000Z";
type Stores = Awaited<ReturnType<typeof createStoreContainer>>;
type App = Awaited<ReturnType<typeof createApp>>;
type RequestHeaders = NonNullable<Parameters<App["request"]>[1]>["headers"];
type Args = ConstructorParameters<typeof RuntimeApiAdapter>;
const unused = <T extends object>(name: string): T => strictTestDouble<T>({}, `search HTTP unused ${name}`);

async function setup(options: { mobileAccessToken?: string; enforceMobileAuth?: boolean } = {}) {
  const dataRoot = await mkdtemp(join(tmpdir(), "vt-sidechat-search-api-"));
  const stores = await createStoreContainer(":memory:", dataRoot);
  // Exercise the actual composition root, not a cast/partial RuntimeApi that
  // could mask a forgotten constructor assignment. Every exercised slice is real.
  const runtime = new RuntimeApiAdapter(stores,
    unused<Args[1]>("providers"), unused<Args[2]>("proxy"),
    unused<Args[3]>("liveChat"), unused<Args[4]>("summary"),
    unused<Args[5]>("session"), unused<Args[6]>("presets"),
    unused<Args[7]>("assets"), unused<Args[8]>("mobileAccess"),
    unused<Args[9]>("objectives"), unused<Args[10]>("tracker"),
    unused<Args[11]>("skills"), unused<Args[12]>("dice"),
    unused<Args[13]>("experience"), unused<Args[14]>("resources"),
    unused<Args[15]>("replay"), unused<Args[16]>("effects"),
    unused<Args[17]>("context"), unused<Args[18]>("copilotSkills"),
  );
  const app = await createApp({ runtime, ...options });
  const db = stores.db;
  db.insert(characters).values({ id: "character", name: "Fixture", description: "", alternateGreetingsJson: "[]", extensionsJson: "{}", tagsJson: "[]", status: "active", createdAt: NOW, updatedAt: NOW }).run();
  db.insert(chats).values([
    { id: "chat", characterId: "character", activeBranchId: "active", title: "Fixture", summary: "", status: "active", createdAt: NOW, updatedAt: NOW },
    { id: "other-chat", characterId: "character", activeBranchId: "other-branch", title: "Other", summary: "", status: "active", createdAt: NOW, updatedAt: NOW },
  ]).run();
  db.insert(chatBranches).values([
    { id: "branch", chatId: "chat", label: "Inactive", createdAt: NOW },
    { id: "active", chatId: "chat", label: "Active", createdAt: NOW },
    { id: "other-branch", chatId: "other-chat", label: "Other", createdAt: NOW },
  ]).run();
  db.insert(scripts).values({ id: "script-row", name: "Fixture", createdAt: NOW, updatedAt: NOW }).run();
  db.insert(experienceCopilotThreads).values([
    { id: "t1", chatId: "chat", branchId: "branch", agentKind: "sidechat-ooc", createdAt: NOW, updatedAt: NOW },
    { id: "t2", chatId: "chat", branchId: "branch", agentKind: "sidechat-ooc", archivedAt: NOW, createdAt: NOW, updatedAt: NOW },
    { id: "other", chatId: "other-chat", branchId: "other-branch", agentKind: "sidechat-ooc", createdAt: NOW, updatedAt: NOW },
    { id: "director", chatId: "chat", branchId: "branch", agentKind: "director", createdAt: NOW, updatedAt: NOW },
    { id: "cross-chat", chatId: "chat", branchId: "other-branch", agentKind: "sidechat-ooc", createdAt: NOW, updatedAt: NOW },
    { id: "script", scriptId: "script-row", createdAt: NOW, updatedAt: NOW },
    { id: "draft", draftSessionId: "draft-row", createdAt: NOW, updatedAt: NOW },
    { id: "unowned", createdAt: NOW, updatedAt: NOW },
    { id: "mixed-script", chatId: "chat", branchId: "branch", agentKind: "sidechat-ooc", scriptId: "script-row", archivedAt: NOW, createdAt: NOW, updatedAt: NOW },
    { id: "mixed-draft", chatId: "chat", branchId: "branch", agentKind: "sidechat-ooc", draftSessionId: "draft-row", archivedAt: NOW, createdAt: NOW, updatedAt: NOW },
  ]).run();
  return { stores, db, runtime, app, dataRoot };
}
function message(stores: Stores, id: string, content = "alpha beta", seq: number | null = 0, threadId = "t1", role = "assistant") {
  stores.db.insert(experienceCopilotMessages).values({ id, threadId, content, seq, role, createdAt: NOW }).run();
}
function search(app: App, query: Record<string, string> = { q: "alpha" }, threadId = "t1", headers?: RequestHeaders) {
  return app.request(`http://localhost/api/agent/threads/${encodeURIComponent(threadId)}/search?${new URLSearchParams(query)}`, { headers });
}
async function page(response: Response) {
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  return sidechatSearchResponseSchema.parse(body);
}
function token(payload: unknown): string { return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url"); }
function three(stores: Stores) { for (let i = 0; i < 3; i++) message(stores, `m${i}`, "alpha beta", i); }

// Characterize the real fixture/composition before adding the new endpoint.
test("existing feed and legacy reads work through isolated real RuntimeApiAdapter fixtures", async () => {
  const a = await setup();
  const b = await setup();
  expect(a.runtime).toBeInstanceOf(RuntimeApiAdapter);
  expect(a.dataRoot).not.toBe(b.dataRoot);
  message(a.stores, "only-a");
  const feed = await a.app.request("http://localhost/api/agent/threads/t1/feed");
  expect(feed.status).toBe(200);
  const body = await feed.json() as { messages: Array<{ id: string }> };
  expect(body.messages.map((m) => m.id)).toEqual(["only-a"]);
  const legacy = await a.app.request("http://localhost/api/experience-copilot/t1/messages");
  expect(legacy.status).toBe(200);
  expect(await legacy.json()).toEqual(body.messages);
  const otherFixture = await b.app.request("http://localhost/api/experience-copilot/t1/messages");
  expect(await otherFixture.json()).toEqual([]);
});

test.each([
  ["PHAB beta", "Alphabet beta"], ["\"\u044f \u0434\u043e\u043c\"", "\u042f \u0414\u041e\u041c"],
  ["\u044f \u0434\u043e\u043c", "\u042f \u0414\u041e\u041c"],
  ["\"\u0442\u044b \u0438 \u044f\"", "\u0422\u042b \u0418 \u042f"], ["a b", "cabin"],
  ["\"say \"\"hi\"\"\"", "say \"hi\""], ["i\u0307ab", "\u0130ab"],
  ["\u10d0\u10d1\u10d2", "\u1c90\u1c91\u1c92"], ["%_ * OR NOT NEAR", "%_ * OR NOT NEAR"],
])("HTTP search retains the shared literal/Unicode grammar: %s", async (q, content) => {
  const { stores, app } = await setup();
  message(stores, "assistant", content, 1);
  message(stores, "user", content, 0, "t1", "user");
  message(stores, "other-thread", content, 0, "t2");
  message(stores, "other-chat", content, 0, "other");
  const result = await page(await search(app, { q }));
  expect(result.threadId).toBe("t1");
  expect(result.results.map((hit) => [hit.messageId, hit.role])).toEqual([["assistant", "assistant"], ["user", "user"]]);
  expect(result.scanComplete).toBe(true);
  expect(result.hasMore).toBe(false);
});

test("an archived session on an inactive branch stays searchable without mutating or creating sessions", async () => {
  const { stores, db, app } = await setup();
  message(stores, "archived", "alpha", 0, "t2");
  const before = db.select().from(experienceCopilotThreads).all();
  const chatsBefore = db.select().from(chats).all();
  const result = await page(await search(app, { q: "alpha" }, "t2"));
  expect(result.results.map((hit) => hit.messageId)).toEqual(["archived"]);
  expect(db.select().from(experienceCopilotThreads).all()).toEqual(before);
  expect(db.select().from(chats).all()).toEqual(chatsBefore);
});

test.each(["missing", "director", "script", "draft", "unowned", "cross-chat", "mixed-script", "mixed-draft"])(
  "ineligible/missing scope is the same typed HTTP 404: %s", async (id) => {
    const { stores, app } = await setup();
    if (id !== "missing") message(stores, `secret-${id}`, "alpha protected-source", 0, id);
    const response = await search(app, { q: "alpha" }, id);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { kind: "NotFound", resource: "ExperienceCopilotThread" } });
  },
);

test.each(["chats", "chat_branches"])("dangling real ownership is refused over HTTP: %s", async (table) => {
  const { stores, db, app } = await setup();
  message(stores, "body", "alpha");
  expect((await page(await search(app))).results).toHaveLength(1);
  db.$client.exec("PRAGMA foreign_keys=OFF");
  try { db.$client.exec(table === "chats" ? "DELETE FROM chats WHERE id='chat'" : "DELETE FROM chat_branches WHERE id='branch'"); }
  finally { db.$client.exec("PRAGMA foreign_keys=ON"); }
  const response = await search(app);
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ error: { kind: "NotFound" } });
});

test("only canonical persisted bodies appear, with bounded raw-text snippets instead of hidden fields", async () => {
  const { stores, db, app } = await setup();
  db.insert(experienceCopilotMessages).values([
    { id: "visible", threadId: "t1", role: "assistant", content: "<script>alpha</script>", seq: 0, reasoning: "hidden-sentinel", toolCallsJson: "[]", promptAttachmentsJson: "[]", createdAt: NOW },
    { id: "tool", threadId: "t1", role: "tool", content: "hidden-sentinel", seq: 1, createdAt: NOW },
    { id: "digest", threadId: "t1", role: "compact_summary", content: "hidden-sentinel", seq: 2, createdAt: NOW },
  ]).run();
  db.insert(agentThreadContextEvents).values({ id: "event", threadId: "t1", kind: "rp_sync", seq: 3, payloadJson: JSON.stringify({ fromPosition: 0, toPosition: 0, messages: [{ content: "hidden-sentinel" }] }), createdAt: NOW }).run();
  const result = await page(await search(app));
  expect(result.results.map((hit) => hit.messageId)).toEqual(["visible"]);
  expect(result.results[0]?.snippet).toBe("<script>alpha</script>");
  expect(result.results[0]?.matches).toEqual([{ start: 8, end: 13 }]);
  expect(Object.keys(result.results[0]!).sort()).toEqual(["createdAt", "matches", "messageId", "position", "role", "snippet"]);
  expect(JSON.stringify(result)).not.toContain("hidden-sentinel");
  expect((await page(await search(app, { q: "hidden-sentinel" }))).results).toEqual([]);
  expect(await stores.experienceCopilot.listMessages("t1")).toHaveLength(3);
});

const invalidInputs: Array<[string, Record<string, string>]> = [
  ["missing query", {}], ["empty", { q: "" }], ["short", { q: "ab" }],
  ["empty phrase", { q: '\"\"' }], ["unterminated", { q: '\"alpha' }],
  ["long", { q: "x".repeat(257) }], ["zero limit", { q: "alpha", limit: "0" }],
  ["negative limit", { q: "alpha", limit: "-1" }], ["fraction", { q: "alpha", limit: "1.5" }],
  ["NaN", { q: "alpha", limit: "NaN" }], ["over limit", { q: "alpha", limit: String(SIDECHAT_SEARCH_POLICY.maxLimit + 1) }],
  ["owner hint", { q: "alpha", chatId: "chat" }], ["kind hint", { q: "alpha", agentKind: "sidechat-ooc" }],
  ["unknown key", { q: "alpha", fullBody: "true" }],
];
test.each(invalidInputs)("HTTP schema rejects %s before missing-thread lookup", async (_label, input) => {
  const { app } = await setup();
  const response = await search(app, input, "does-not-exist");
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ success: false });
});

test("transport defaults and explicit maximum remain schema-owned, and empty snapshots are complete", async () => {
  const { stores, app } = await setup();
  expect(await page(await search(app))).toEqual({ threadId: "t1", historyEpoch: 0, head: null, results: [], hasMore: false, nextCursor: null, scanComplete: true });
  for (let i = 0; i <= SIDECHAT_SEARCH_POLICY.defaultLimit; i++) message(stores, `hit-${i}`, "alpha", i);
  const initial = await page(await search(app));
  expect(initial.results).toHaveLength(SIDECHAT_SEARCH_POLICY.defaultLimit);
  expect(initial.hasMore).toBe(true);
  const all = await page(await search(app, { q: "alpha", limit: String(SIDECHAT_SEARCH_POLICY.maxLimit) }));
  expect(all.results).toHaveLength(SIDECHAT_SEARCH_POLICY.defaultLimit + 1);
  expect(all.scanComplete).toBe(true);
});

test("opaque cursors preserve saved-head ordering across suffix appends and canonical query equivalents", async () => {
  const { stores, app } = await setup();
  three(stores);
  message(stores, "legacy-a", "alpha beta", null);
  message(stores, "legacy-b", "alpha beta", null);
  const first = await page(await search(app, { q: "alpha beta", limit: "1" }));
  expect(first.results.map((hit) => hit.messageId)).toEqual(["m2"]);
  expect(first.nextCursor).not.toBeNull();
  const decoded = sidechatSearchCursorPayloadSchema.parse(JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8")));
  expect(decoded).toMatchObject({ v: SIDECHAT_SEARCH_POLICY.cursorVersion, threadId: "t1", order: SIDECHAT_SEARCH_POLICY.order, epoch: first.historyEpoch });
  message(stores, "later", "alpha beta", 3);
  const ids = first.results.map((hit) => hit.messageId);
  let cursor = first.nextCursor;
  for (let i = 0; cursor !== null && i < 5; i++) {
    const next = await page(await search(app, { q: "ALPHA  beta", before: cursor, limit: "1" }));
    expect(next.head).toEqual(first.head);
    ids.push(...next.results.map((hit) => hit.messageId));
    cursor = next.nextCursor;
  }
  expect(cursor).toBeNull();
  expect(ids).toEqual(["m2", "m1", "m0", "legacy-b", "legacy-a"]);
});

test("malformed, version/order/query/thread/position-mismatched and extended cursors cannot restart or retarget search", async () => {
  const { stores, app } = await setup();
  three(stores);
  message(stores, "foreign", "alpha beta", 0, "t2");
  const first = await page(await search(app, { q: "alpha", limit: "1" }));
  const original = sidechatSearchCursorPayloadSchema.parse(JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8")));
  const bad = ["!!!", token(null), token([]), token({}), `${first.nextCursor}=`, "x".repeat(SIDECHAT_SEARCH_POLICY.maxCursorCharacters + 1),
    token({ ...original, v: 2 }), token({ ...original, order: "oldest-first" }),
    token({ ...original, threadId: "t2" }), token({ ...original, query: '["beta"]' }),
    token({ ...original, head: { ...original.head, id: "foreign" } }),
    token({ ...original, position: { ...original.position, id: "foreign" } }),
    token({ ...original, position: { ...original.position, record: "event" } }),
    token({ ...original, chatId: "chat" }),
  ];
  for (const before of bad) {
    const response = await search(app, { q: "alpha", before });
    expect(response.status).toBe(400);
  }
  const mismatchedQuery = await search(app, { q: "beta", before: first.nextCursor! });
  expect(mismatchedQuery.status).toBe(400);
  expect(await mismatchedQuery.json()).toMatchObject({ error: { kind: "Validation" } });
});

test.each([
  "UPDATE experience_copilot_messages SET content='changed alpha' WHERE id='m1'",
  "DELETE FROM experience_copilot_messages WHERE id='m2'",
  "UPDATE experience_copilot_messages SET role='tool' WHERE id='m2'",
])("invalidated search yields the exact flat 409 contract with current epoch: %s", async (sql) => {
  const { stores, db, app } = await setup();
  three(stores);
  const first = await page(await search(app, { q: "alpha", limit: "1" }));
  db.$client.exec(sql);
  const response = await search(app, { q: "alpha", before: first.nextCursor! });
  expect(response.status).toBe(409);
  const body: unknown = await response.json();
  const stale = sidechatSearchStaleErrorSchema.parse(body);
  const epoch = db.$client.query<{ epoch: number }, []>("SELECT history_epoch AS epoch FROM experience_copilot_threads WHERE id='t1'").get()!.epoch;
  expect(stale.code).toBe("SIDECHAT_SEARCH_STALE");
  expect(stale.historyEpoch).toBe(epoch);
  expect(stale.historyEpoch).toBeGreaterThan(first.historyEpoch);
  expect((await page(await search(app))).historyEpoch).toBe(epoch);
});

test("bounded zero-hit pages retain explicit continuation until the selected snapshot is exhausted", async () => {
  const { stores, app } = await setup();
  message(stores, "old-match", "cabin", 0);
  for (let i = 1; i <= 514; i++) message(stores, `miss-${i}`, "xx", i);
  const first = await page(await search(app, { q: "a b" }));
  expect(first.results).toEqual([]);
  expect(first.hasMore).toBe(true);
  expect(first.scanComplete).toBe(false);
  expect(first.nextCursor).not.toBeNull();
  const second = await page(await search(app, { q: "a b", before: first.nextCursor! }));
  expect(second.results.map((hit) => hit.messageId)).toEqual(["old-match"]);
  expect(second).toMatchObject({ hasMore: false, scanComplete: true, nextCursor: null });
});

test("mobile Bearer/query credentials are inherited, validated before queries and never forwarded into business input", async () => {
  const { stores, runtime, app } = await setup({ mobileAccessToken: "fixture-token", enforceMobileAuth: true });
  message(stores, "body", "alpha");
  const forwarded: unknown[] = [];
  const original = runtime.sidechatSearch.agentThreadSearch;
  runtime.sidechatSearch.agentThreadSearch = (id, query) => { forwarded.push(query); return original(id, query); };
  expect((await search(app)).status).toBe(401);
  expect((await search(app, { q: "ab" })).status).toBe(401);
  expect((await search(app, { q: "alpha" }, "t1", { Authorization: "Bearer wrong" })).status).toBe(401);
  expect((await search(app, { q: "alpha", token: "wrong" })).status).toBe(401);
  expect((await search(app, { q: "alpha", token: "fixture-token" }, "t1", { Authorization: "Bearer wrong" })).status).toBe(401);
  expect((await page(await search(app, { q: "alpha" }, "t1", { Authorization: "Bearer fixture-token" }))).results).toHaveLength(1);
  expect((await page(await search(app, { q: "alpha", token: "fixture-token" }))).results).toHaveLength(1);
  expect(forwarded).toEqual([{ q: "alpha", limit: SIDECHAT_SEARCH_POLICY.defaultLimit }, { q: "alpha", limit: SIDECHAT_SEARCH_POLICY.defaultLimit }]);
});

test("origin and remote-disabled-auth boundaries cannot be bypassed by the new endpoint", async () => {
  const { stores, app } = await setup({ mobileAccessToken: "fixture-token", enforceMobileAuth: true });
  message(stores, "body", "alpha");
  const headers = { Authorization: "Bearer fixture-token", Origin: `https://${crypto.randomUUID()}.invalid` };
  expect((await search(app, { q: "alpha" }, "t1", headers)).status).toBe(403);
  expect((await search(app, { q: "alpha" }, "t1", { Authorization: "Bearer fixture-token", "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
  expect((await search(app, { q: "alpha" }, "t1", { Authorization: "Bearer fixture-token", Origin: "http://localhost" })).status).toBe(200);
  const disabled = await setup({ enforceMobileAuth: true });
  expect((await search(disabled.app)).status).toBe(401);
});

test("only the known search-stale conflict is reshaped; unrelated errors keep app-wide mapping", async () => {
  const { runtime, app } = await setup();
  runtime.sidechatSearch.agentThreadSearch = async () => { throw validation("fixture invalid"); };
  const invalid = await search(app);
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ error: { kind: "Validation", message: "fixture invalid" } });
  runtime.sidechatSearch.agentThreadSearch = async () => { throw conflict("other conflict", { code: "OTHER", historyEpoch: 4 }); };
  const other = await search(app);
  expect(other.status).toBe(409);
  expect(await other.json()).toMatchObject({ error: { kind: "Conflict", details: { code: "OTHER", historyEpoch: 4 } } });
});

test.each([
  ["missing", undefined], ["negative", -1], ["fractional", 1.5],
  ["NaN", Number.NaN], ["infinite", Number.POSITIVE_INFINITY], ["text", "1"],
] as const)("a broken known-stale error cannot emit an invalid 409 epoch: %s", async (_label, historyEpoch) => {
  const { runtime, app } = await setup();
  runtime.sidechatSearch.agentThreadSearch = async () => { throw conflict("fixture broken", { code: "SIDECHAT_SEARCH_STALE", historyEpoch }); };
  const response = await search(app);
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ error: { kind: "Internal" } });
});

test("a stale-shaped detail on the wrong error kind keeps the ordinary app mapping", async () => {
  const { runtime, app } = await setup();
  runtime.sidechatSearch.agentThreadSearch = async () => { throw validation("fixture invalid", { code: "SIDECHAT_SEARCH_STALE", historyEpoch: 1 }); };
  const response = await search(app);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { kind: "Validation", details: { code: "SIDECHAT_SEARCH_STALE", historyEpoch: 1 } } });
});

test("search reads preserve coexisting feed, frozen detail and legacy-message responses byte for byte", async () => {
  const { stores, db, app } = await setup();
  three(stores);
  db.insert(agentThreadContextEvents).values({ id: "event", threadId: "t1", seq: 3, kind: "branch_forked", payloadJson: '{"at":3}', createdAt: NOW }).run();
  const paths = ["/api/agent/threads/t1/feed", "/api/agent/threads/t1/events/event", "/api/experience-copilot/t1/messages", "/api/agent/threads/t1/events"];
  const before: string[] = [];
  for (const path of paths) {
    const response = await app.request(`http://localhost${path}`);
    expect(response.status).toBe(200);
    before.push(await response.text());
  }
  expect((await page(await search(app))).results).toHaveLength(3);
  for (const [i, path] of paths.entries()) {
    const response = await app.request(`http://localhost${path}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(before[i]);
  }
});

test("the real runtime search slice delegates selected persisted bodies and safe projections", async () => {
  const { stores, runtime } = await setup();
  message(stores, "other-thread", "alpha", 0, "t2");
  message(stores, "other-chat", "alpha", 0, "other");
  stores.db.insert(experienceCopilotMessages).values({ id: "visible", threadId: "t1", role: "assistant", content: "<script>alpha</script>", seq: 0, reasoning: "hidden-sentinel", toolCallsJson: "[]", promptAttachmentsJson: "[]", createdAt: NOW }).run();
  const result = sidechatSearchResponseSchema.parse(await runtime.sidechatSearch.agentThreadSearch("t1", { q: "ALPHA", limit: 1 }));
  expect(result.threadId).toBe("t1");
  expect(result.results.map((hit) => hit.messageId)).toEqual(["visible"]);
  expect(result.results[0]?.snippet).toBe("<script>alpha</script>");
  expect(result.results[0]?.matches).toEqual([{ start: 8, end: 13 }]);
  expect(JSON.stringify(result)).not.toContain("hidden-sentinel");
  expect(result.scanComplete).toBe(true);
  expect(result.hasMore).toBe(false);
});

test("runtime delegation carries the opaque saved-head cursor without reloading a new snapshot", async () => {
  const { stores, runtime } = await setup();
  message(stores, "older", "alpha", 0);
  message(stores, "newer", "alpha", 1);
  const first = await runtime.sidechatSearch.agentThreadSearch("t1", { q: "alpha", limit: 1 });
  expect(first.results.map((hit) => hit.messageId)).toEqual(["newer"]);
  expect(first.hasMore).toBe(true);
  expect(first.nextCursor).not.toBeNull();
  if (first.nextCursor === null) throw new Error("Expected a nonempty runtime continuation");
  message(stores, "appended", "alpha", 2);
  const next = sidechatSearchResponseSchema.parse(await runtime.sidechatSearch.agentThreadSearch("t1", { q: "ALPHA", limit: 1, before: first.nextCursor }));
  expect(next.results.map((hit) => hit.messageId)).toEqual(["older"]);
  expect(next.head).toEqual(first.head);
  expect(next.historyEpoch).toBe(first.historyEpoch);
  expect(next.hasMore).toBe(false);
  expect(next.scanComplete).toBe(true);
});

test("shared route fixtures include the new slice while unused methods still fail closed", () => {
  const runtime = makeRuntimeApi({}, "search fixture");
  expect(Object.keys(runtime)).toContain("sidechatSearch");
  expect(() => runtime.sidechatSearch.agentThreadSearch).toThrow("sidechatSearch (uncalled seam)");
  expect(() => runtime.agentFeed.agentThreadFeedPage).toThrow("agentFeed (uncalled seam)");
});

test("shared route fixtures retain explicitly supplied search implementations", async () => {
  const result = sidechatSearchResponseSchema.parse({ threadId: "t1", historyEpoch: 0, head: null, results: [], hasMore: false, nextCursor: null, scanComplete: true });
  const received: Array<{ threadId: string; query: { q: string; limit: number } }> = [];
  const runtime = makeRuntimeApi({ sidechatSearch: { agentThreadSearch: async (threadId, query) => {
    received.push({ threadId, query });
    return result;
  } } }, "search fixture override");
  const reply = await runtime.sidechatSearch.agentThreadSearch("t1", { q: "alpha", limit: 1 });
  expect(received).toEqual([{ threadId: "t1", query: { q: "alpha", limit: 1 } }]);
  expect(reply).toBe(result);
  expect(() => runtime.agentFeed.agentThreadFeedPage).toThrow("agentFeed (uncalled seam)");
});
