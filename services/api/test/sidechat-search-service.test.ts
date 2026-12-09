import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentThreadContextEvents, characters, chats, chatBranches, scripts,
  createStoreContainer, experienceCopilotMessages, experienceCopilotThreads,
  ExperienceCopilotStore,
} from "@vibe-tavern/db";
import {
  SIDECHAT_SEARCH_POLICY, sidechatSearchCursorPayloadSchema,
  sidechatSearchQuerySchema, sidechatSearchResponseSchema,
} from "@vibe-tavern/api-contracts";
import type { SidechatSearchQuery } from "@vibe-tavern/api-contracts";
import { DomainError, httpStatusForDomainError, type DomainErrorStatus } from "../src/shared/errors.js";
import { loadSidechatSearch, type SidechatSearchDeps } from "../src/domain/sidechat/sidechat-search.js";
import { decodeCursorToken, encodeCursorToken } from "../src/domain/agent/agent-cursor-token.js";

// L1: (1) relative imports + join(tmpdir()) only; (2) no global/env/registry
// mutations; connection-local FK changes restore in finally; (3) resolved
// promises/committed SQL only, no sleeps; (4) runtime-derived paths, explicit
// IDs/order; (5) isolated real stores plus narrow per-fixture wrappers, no
// module mocks; (6) complete responses/errors after reads, never transient
// state; (7) template-backed fresh containers with unique vt- roots, swept by
// the API preload; no migrations, provider fakes, model discovery or network.
const NOW = "2026-11-27T10:00:00.000Z";
type Stores = Awaited<ReturnType<typeof createStoreContainer>>;
type SearchRequest = Parameters<ExperienceCopilotStore["searchMessages"]>[1];

async function setup() {
  const dataRoot = await mkdtemp(join(tmpdir(), "vt-sidechat-search-service-"));
  const stores = await createStoreContainer(":memory:", dataRoot);
  const db = stores.db;
  db.insert(characters).values({ id: "character", name: "Fixture", description: "", alternateGreetingsJson: "[]", extensionsJson: "{}", tagsJson: "[]", status: "active", createdAt: NOW, updatedAt: NOW }).run();
  db.insert(chats).values([
    { id: "chat", characterId: "character", activeBranchId: "active-branch", title: "Fixture", summary: "", status: "active", createdAt: NOW, updatedAt: NOW },
    { id: "other-chat", characterId: "character", activeBranchId: "other-branch", title: "Other", summary: "", status: "active", createdAt: NOW, updatedAt: NOW },
  ]).run();
  db.insert(chatBranches).values([
    { id: "branch", chatId: "chat", label: "Selected inactive branch", createdAt: NOW },
    { id: "active-branch", chatId: "chat", label: "Active", createdAt: NOW },
    { id: "other-branch", chatId: "other-chat", label: "Other", createdAt: NOW },
  ]).run();
  db.insert(scripts).values({ id: "script-row", name: "Fixture", createdAt: NOW, updatedAt: NOW }).run();
  db.insert(experienceCopilotThreads).values([
    { id: "t1", chatId: "chat", branchId: "branch", agentKind: "sidechat-ooc", createdAt: NOW, updatedAt: NOW },
    { id: "t2", chatId: "chat", branchId: "branch", agentKind: "sidechat-ooc", archivedAt: NOW, createdAt: NOW, updatedAt: NOW },
    { id: "other", chatId: "other-chat", branchId: "other-branch", agentKind: "sidechat-ooc", createdAt: NOW, updatedAt: NOW },
    { id: "director", chatId: "chat", branchId: "branch", agentKind: "director", createdAt: NOW, updatedAt: NOW },
    { id: "cross-chat", chatId: "chat", branchId: "other-branch", agentKind: "sidechat-ooc", archivedAt: NOW, createdAt: NOW, updatedAt: NOW },
    { id: "script", scriptId: "script-row", createdAt: NOW, updatedAt: NOW },
    { id: "draft", draftSessionId: "draft-row", createdAt: NOW, updatedAt: NOW },
    { id: "unowned", createdAt: NOW, updatedAt: NOW },
  ]).run();
  const store = new ExperienceCopilotStore(db);
  const requests: SearchRequest[] = [];
  const deps = {
    store: {
      getById: (id: string) => store.getById(id),
      searchMessages: (id: string, request: SearchRequest) => {
        requests.push(request);
        return store.searchMessages(id, request);
      },
    },
    chats: {
      getById: (id: string) => stores.chats.getById(id),
      getBranch: (id: string) => stores.chats.getBranch(id),
    },
  } satisfies SidechatSearchDeps;
  return { stores, db, store, deps, requests, dataRoot };
}
function message(stores: Stores, id: string, content: string, seq = 0, threadId = "t1", role = "assistant") {
  stores.db.insert(experienceCopilotMessages).values({ id, threadId, role, content, seq, createdAt: NOW }).run();
}
function q(input: unknown = { q: "alpha" }): SidechatSearchQuery { return sidechatSearchQuerySchema.parse(input); }
function token(input: unknown): string { return Buffer.from(JSON.stringify(input), "utf8").toString("base64url"); }
async function refusal(promise: Promise<unknown>, kind: DomainError["kind"], status: DomainErrorStatus) {
  try { await promise; } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    if (!(error instanceof DomainError)) throw error;
    expect(error.kind).toBe(kind);
    expect(httpStatusForDomainError(error)).toBe(status);
    return error;
  }
  throw new Error("Expected typed domain refusal");
}

test.each([
  ["PHAB beta", "alphabet BETA"],
  ['"\u044f \u0434\u043e\u043c"', "\u042f \u0414\u041e\u041c"],
  ["\u044f \u0434\u043e\u043c", "\u0434\u043e\u043c \u042f"],
  ['"\u0442\u044b \u0438 \u044f"', "\u0422\u042b \u0418 \u042f"],
  ["a b", "ba"],
  ["i\u0307ab", "\u0130AB"],
  ["\u10d0\u10d1\u10d2", "\u1c90\u1c91\u1c92"],
  ["%_ * OR NOT NEAR", "%_ * OR NOT NEAR"],
])("real scoped search preserves the shared literal grammar: %s", async (query, content) => {
  const { stores, deps, requests } = await setup();
  message(stores, "hit", content);
  message(stores, "foreign", content, 0, "other");
  const page = await loadSidechatSearch(deps, "t1", q({ q: query }));
  expect(page.results.map((hit) => hit.messageId)).toEqual(["hit"]);
  expect(sidechatSearchResponseSchema.safeParse(page).success).toBe(true);
  expect(requests[0]?.expectedOwner).toEqual({ chatId: "chat", branchId: "branch" });
  expect(requests[0]?.limit).toBe(SIDECHAT_SEARCH_POLICY.defaultLimit);
});

test.each(["missing", "director", "script", "draft", "unowned", "cross-chat"])(
  "missing/ineligible thread returns the same scoped 404 before any search: %s", async (threadId) => {
    const { stores, deps, requests } = await setup();
    if (threadId !== "missing") message(stores, "hidden", "alpha", 0, threadId);
    const error = await refusal(loadSidechatSearch(deps, threadId, q()), "NotFound", 404);
    expect(error.resource).toBe("ExperienceCopilotThread");
    expect(requests).toEqual([]);
  },
);

test("an archived selected session on an inactive branch stays searchable without creating or switching anything", async () => {
  const { stores, db, deps } = await setup();
  message(stores, "archived", "alpha", 0, "t2");
  message(stores, "active", "alpha", 0, "t1");
  const before = db.$client.query("SELECT * FROM experience_copilot_threads ORDER BY id").all();
  const page = await loadSidechatSearch(deps, "t2", q());
  expect(page.results.map((hit) => hit.messageId)).toEqual(["archived"]);
  expect(db.$client.query("SELECT * FROM experience_copilot_threads ORDER BY id").all()).toEqual(before);
  expect((await stores.chats.getById("chat"))?.activeBranchId).toBe("active-branch");
});

test.each(["chat", "branch"])("a dangling %s is refused without running the search", async (target) => {
  const { db, deps, requests } = await setup();
  db.$client.exec("PRAGMA foreign_keys = OFF");
  try { db.$client.exec(target === "chat" ? "DELETE FROM chats WHERE id='chat'" : "DELETE FROM chat_branches WHERE id='branch'"); }
  finally { db.$client.exec("PRAGMA foreign_keys = ON"); }
  await refusal(loadSidechatSearch(deps, "t1", q()), "NotFound", 404);
  expect(requests).toEqual([]);
});

test("the store rechecks the server-derived owner if it changes after domain validation", async () => {
  const { stores, db, deps, requests } = await setup();
  message(stores, "hidden-after-move", "alpha");
  const racing = { ...deps, chats: { ...deps.chats, getBranch: async (id: string) => {
    const original = await deps.chats.getBranch(id);
    db.$client.exec("UPDATE experience_copilot_threads SET chat_id='other-chat',branch_id='other-branch',archived_at='moved' WHERE id='t1'");
    return original;
  } } } satisfies SidechatSearchDeps;
  await refusal(loadSidechatSearch(racing, "t1", q()), "NotFound", 404);
  expect(requests[0]?.expectedOwner).toEqual({ chatId: "chat", branchId: "branch" });
});

test("only persisted user/assistant bodies participate, not tools/digests/reasoning/attachments/events", async () => {
  const { stores, db, deps } = await setup();
  message(stores, "body", "alpha", 0, "t1", "user");
  message(stores, "compacted-original", "alpha", 1);
  for (const [index, role] of ["tool", "digest", "system"].entries()) message(stores, role, "hiddenword", index + 2, "t1", role);
  message(stores, "metadata", "ordinary", 5);
  db.$client.exec("UPDATE experience_copilot_messages SET reasoning='hiddenword', tool_calls_json='hiddenword', prompt_attachments_json='hiddenword' WHERE id='metadata'");
  db.insert(agentThreadContextEvents).values({ id: "snapshot", threadId: "t1", kind: "rp_sync", seq: 6, payloadJson: '{"body":"hiddenword"}', createdAt: NOW }).run();
  expect((await loadSidechatSearch(deps, "t1", q({ q: "hiddenword" }))).results).toEqual([]);
  expect((await loadSidechatSearch(deps, "t1", q())).results.map((hit) => hit.messageId)).toEqual(["compacted-original", "body"]);
});

test("cursor envelopes round-trip exact coordinates and permit canonical query equivalents without mixing new suffix rows", async () => {
  const { stores, db, deps } = await setup();
  for (let seq = 0; seq < 3; seq++) message(stores, `m${seq}`, "alpha", seq);
  const first = await loadSidechatSearch(deps, "t1", q({ q: "alpha", limit: "1" }));
  expect(first.results.map((hit) => hit.messageId)).toEqual(["m2"]);
  expect(first.head).not.toBeNull();
  if (first.head === null) throw new Error("Expected a nonempty search snapshot head");
  const payload = sidechatSearchCursorPayloadSchema.parse(JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8")));
  expect(payload).toEqual({ v: SIDECHAT_SEARCH_POLICY.cursorVersion, threadId: "t1", query: "alpha", order: SIDECHAT_SEARCH_POLICY.order, epoch: first.historyEpoch, head: first.head, position: first.results[0]!.position });
  message(stores, "suffix", "alpha", 3);
  const next = await loadSidechatSearch(deps, "t1", q({ q: " ALPHA ", limit: "2", before: first.nextCursor }));
  expect(next.results.map((hit) => hit.messageId)).toEqual(["m1", "m0"]);
  expect(next.head).toEqual(first.head);
  expect(next.scanComplete).toBe(true);
  expect(next.nextCursor).toBeNull();
  db.$client.exec("UPDATE experience_copilot_messages SET content='changed' WHERE id='m1'");
  const error = await refusal(loadSidechatSearch(deps, "t1", q({ q: "alpha", before: first.nextCursor })), "Conflict", 409);
  expect(error.details?.code).toBe("SIDECHAT_SEARCH_STALE");
  expect(error.details?.historyEpoch).toBeGreaterThan(first.historyEpoch);
});

test.each([
  ["whitespace", "not a token"], ["junk", "!!!"], ["array", token([])], ["null", token(null)],
  ["empty object", token({})], ["missing fields", token({ v: 99 })],
  ["over transport bound", "x".repeat(SIDECHAT_SEARCH_POLICY.maxCursorCharacters + 1)],
])(
  "malformed cursor transport or payload is a typed 400: %s", async (_label, before) => {
    const { deps, requests } = await setup();
    await refusal(loadSidechatSearch(deps, "t1", { q: "alpha", limit: 30, before }), "Validation", 400);
    expect(requests).toEqual([]);
  },
);

test("version/order/unknown fields, foreign positions and query identity cannot retarget a continuation", async () => {
  const { stores, deps } = await setup();
  for (let seq = 0; seq < 3; seq++) message(stores, `m${seq}`, "alpha", seq);
  message(stores, "foreign", "alpha", 0, "other");
  const first = await loadSidechatSearch(deps, "t1", q({ q: "alpha", limit: "1" }));
  const payload = sidechatSearchCursorPayloadSchema.parse(JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8")));
  for (const changed of [
    { ...payload, v: 2 }, { ...payload, order: "oldest-first" }, { ...payload, owner: "other-chat" },
    { ...payload, threadId: "other" }, { ...payload, query: "beta" },
    { ...payload, head: { ...payload.head, id: "foreign" } },
    { ...payload, position: { ...payload.position, id: "foreign" } },
    { ...payload, epoch: payload.epoch + 1 },
  ]) {
    const isEpoch = changed.epoch !== payload.epoch;
    await refusal(loadSidechatSearch(deps, "t1", q({ q: "alpha", before: token(changed) })), isEpoch ? "Conflict" : "Validation", isEpoch ? 409 : 400);
  }
  for (const before of [first.nextCursor! + "!!!", first.nextCursor! + "="]) {
    await refusal(loadSidechatSearch(deps, "t1", { q: "alpha", limit: 30, before }), "Validation", 400);
  }
});

test("bounded zero-hit scans preserve wire continuation until the actual snapshot is exhausted", async () => {
  const { stores, db, deps } = await setup();
  db.$client.transaction(() => { for (let seq = 0; seq < 520; seq++) message(stores, `candidate-${String(seq).padStart(4, "0")}`, seq === 0 ? "a b" : "ordinary", seq); })();
  const first = await loadSidechatSearch(deps, "t1", q({ q: "a b" }));
  expect(first.results).toEqual([]);
  expect(first.hasMore).toBe(true);
  expect(first.scanComplete).toBe(false);
  expect(first.nextCursor).not.toBeNull();
  expect(sidechatSearchResponseSchema.safeParse(first).success).toBe(true);
  const next = await loadSidechatSearch(deps, "t1", q({ q: "a b", before: first.nextCursor }));
  expect(next.results.map((hit) => hit.messageId)).toEqual(["candidate-0000"]);
  expect(next.scanComplete).toBe(true);
});

test("safe projection strips hidden fields at every level and ignores client-shaped ownership hints", async () => {
  const { stores, deps, requests } = await setup();
  message(stores, "visible", "alpha <b>plain text</b>");
  message(stores, "older", "alpha", 0);
  const secret = "DO_NOT_EMIT_THIS_METADATA";
  const poisoned = { ...deps, store: { ...deps.store, searchMessages: async (id: string, request: SearchRequest) => {
    const result = await deps.store.searchMessages(id, request);
    if (result.status !== "ready") return result;
    return { ...result, hidden: secret,
      head: result.head && { ...result.head, hidden: secret },
      nextCursor: result.nextCursor && { ...result.nextCursor, hidden: secret,
        head: { ...result.nextCursor.head, hidden: secret }, position: { ...result.nextCursor.position, hidden: secret },
      },
      results: result.results.map((hit) => ({ ...hit, content: secret, reasoning: secret,
        position: { ...hit.position, hidden: secret }, matches: hit.matches.map((range) => ({ ...range, hidden: secret })),
      })),
    };
  } } } satisfies SidechatSearchDeps;
  const query = { ...q({ q: "alpha", limit: "1" }), chatId: "other-chat", branchId: "other-branch", expectedOwner: { chatId: "other-chat", branchId: "other-branch" } };
  const page = await loadSidechatSearch(poisoned, "t1", query);
  expect(sidechatSearchResponseSchema.safeParse(page).success).toBe(true);
  expect(JSON.stringify(page)).not.toContain(secret);
  const decoded: unknown = JSON.parse(Buffer.from(page.nextCursor!, "base64url").toString("utf8"));
  expect(sidechatSearchCursorPayloadSchema.safeParse(decoded).success).toBe(true);
  expect(JSON.stringify(decoded)).not.toContain(secret);
  expect(page.results[0]!.snippet).not.toContain("<mark>");
  expect(requests[0]?.expectedOwner).toEqual({ chatId: "chat", branchId: "branch" });
});

test.each([
  ["zero", 0], ["negative", -1], ["fractional", 1.5], ["NaN", Number.NaN],
  ["over transport bound", SIDECHAT_SEARCH_POLICY.maxLimit + 1],
] as const)("domain limit %s is rejected, never clamped or passed into the larger internal scan budget", async (_label, limit) => {
  const { deps, requests } = await setup();
  await refusal(loadSidechatSearch(deps, "t1", { q: "alpha", limit }), "Validation", 400);
  expect(requests).toEqual([]);
});

test.each(["", "ab", '"alpha', '""', "x".repeat(257)])("invalid query retains a shared grammar reason without scanning: %s", async (query) => {
  const { deps, requests } = await setup();
  const error = await refusal(loadSidechatSearch(deps, "t1", { q: query, limit: 30 }), "Validation", 400);
  expect(typeof error.details?.sidechatSearchQueryError).toBe("string");
  expect(requests).toEqual([]);
});

test("an empty eligible session returns the complete empty wire snapshot", async () => {
  const { deps } = await setup();
  const page = await loadSidechatSearch(deps, "t1", q());
  expect(page).toEqual({ threadId: "t1", historyEpoch: 0, head: null, results: [], hasMore: false, nextCursor: null, scanComplete: true });
  expect(sidechatSearchResponseSchema.safeParse(page).success).toBe(true);
});

test("the explicit transport maximum is accepted unchanged, not clamped to the default", async () => {
  const { stores, deps, requests } = await setup();
  message(stores, "body", "alpha");
  const page = await loadSidechatSearch(deps, "t1", q({ q: "alpha", limit: String(SIDECHAT_SEARCH_POLICY.maxLimit) }));
  expect(requests[0]?.limit).toBe(SIDECHAT_SEARCH_POLICY.maxLimit);
  expect(page.results.map((hit) => hit.messageId)).toEqual(["body"]);
});

test("search dependencies expose no provider, creation or full-history seam", async () => {
  const { deps } = await setup();
  expect(Object.keys(deps).sort()).toEqual(["chats", "store"]);
  expect(Object.keys(deps.store).sort()).toEqual(["getById", "searchMessages"]);
  expect(Object.keys(deps.chats).sort()).toEqual(["getBranch", "getById"]);
});

test("projection fails closed on a non-message position rather than coercing or leaking it", async () => {
  const { stores, deps } = await setup();
  message(stores, "hit", "alpha");
  const bad = { ...deps, store: { ...deps.store, searchMessages: async (id: string, request: SearchRequest) => {
    const result = await deps.store.searchMessages(id, request);
    return result.status === "ready" && result.head !== null
      ? { ...result, head: { ...result.head, record: "event" as const } }
      : result;
  } } } satisfies SidechatSearchDeps;
  await refusal(loadSidechatSearch(bad, "t1", q()), "Internal", 500);
});

test("an oversized real continuation is refused without truncating its identity", async () => {
  const { stores, deps } = await setup();
  message(stores, "old", "alpha", 0);
  message(stores, "x".repeat(SIDECHAT_SEARCH_POLICY.maxCursorCharacters), "alpha", 1);
  message(stores, "new", "alpha", 2);
  await refusal(loadSidechatSearch(deps, "t1", q({ q: "alpha", limit: "2" })), "Internal", 500);
});

test("the shared codec preserves legacy base64url JSON bytes and typed decode errors", async () => {
  expect(encodeCursorToken({ v: 1 })).toBe("eyJ2IjoxfQ");
  expect(decodeCursorToken("eyJ2IjoxfQ", "The fixture cursor")).toEqual({ v: 1 });
  // Legacy Buffer decoding is intentionally unchanged; search checks its own canonical transport.
  expect(decodeCursorToken("eyJ2IjoxfQ==!!!", "The fixture cursor")).toEqual({ v: 1 });
  await refusal(Promise.resolve().then(() => decodeCursorToken("!!!", "The fixture cursor")), "Validation", 400);
});
