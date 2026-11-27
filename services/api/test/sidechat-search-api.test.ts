import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  characters, chats, chatBranches, scripts,
  createStoreContainer, experienceCopilotMessages, experienceCopilotThreads,
} from "@vibe-tavern/db";
import { sidechatSearchResponseSchema } from "@vibe-tavern/api-contracts";
import { RuntimeApiAdapter } from "../src/api/adapters/runtime-api-adapter.js";
import { createApp } from "../src/server/app-factory.js";
import { makeRuntimeApi } from "./routes-test-builders.js";
import { strictTestDouble } from "./strict-test-double.js";

// L1: (1) relative imports and join(tmpdir()) roots only; (2) no process-global,
// env, registry or module patches; (3) await real committed reads, no sleeps or
// widened timeouts; (4) runtime paths and explicit canonical order; (5) fresh
// fixtures, no mock.module; (6) completed reads and stable fail-on-touch errors;
// (7) template-backed stores with unique vt- roots swept by the API preload.
// The runtime/composite/domain/store and existing HTTP boundaries stay real.
// Only unrelated services and the route-fixture subject use explicit DI doubles;
// no generation profiles, model discovery or network are exercised.
const NOW = "2026-11-28T10:00:00.000Z";
type Stores = Awaited<ReturnType<typeof createStoreContainer>>;
type Args = ConstructorParameters<typeof RuntimeApiAdapter>;
const unused = <T extends object>(name: string): T => strictTestDouble<T>({}, `search API unused ${name}`);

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
