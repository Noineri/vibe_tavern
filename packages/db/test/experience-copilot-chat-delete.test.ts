import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createDb } from "../src/db-connection.js";
import * as schema from "../src/db-schema.js";
import { ExperienceCopilotStore } from "../src/stores/experience-copilot-store.js";
import { deleteChatSession, deleteScriptSession } from "../src/stores/experience-copilot-chat-delete.js";
import { readSidechatMessageSearch } from "../src/stores/sidechat-message-search.js";
import type { StoreClock, StoreIdGenerator } from "../src/persistence.js";

const FIXED_NOW = "2026-12-29T00:00:00.000Z";
let clockBase = Date.parse(FIXED_NOW);
let clockStep = 0;
function makeClock(): StoreClock {
  return { now: () => new Date(clockBase + clockStep++ * 1000).toISOString() };
}
let idCounter = 0;
const idGen: StoreIdGenerator = { next: (prefix) => `${prefix}_chatdel_${++idCounter}` };

async function setup() {
  clockStep = 0;
  const db = await createDb(":memory:");
  db.insert(schema.characters).values({
    id: "char_1", name: "TestChar", description: "",
    alternateGreetingsJson: "[]", extensionsJson: "{}", tagsJson: "[]",
    status: "active", createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
  }).run();
  for (const chatId of ["chat_1", "chat_2"]) {
    db.insert(schema.chats).values({
      id: chatId, characterId: "char_1", personaId: null,
      activeBranchId: `${chatId}_br1`, promptPresetId: null,
      title: chatId, summary: "", messageHistoryLimit: 0,
      status: "active", createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
    }).run();
    db.insert(schema.chatBranches).values([
      { id: `${chatId}_br1`, chatId, parentBranchId: null, forkedFromMessageId: null, label: "main", createdAt: FIXED_NOW },
      { id: `${chatId}_br2`, chatId, parentBranchId: null, forkedFromMessageId: null, label: "fork", createdAt: FIXED_NOW },
    ]).run();
  }
  db.insert(schema.agentBranchPlans).values({
    id: "plan_1", chatId: "chat_1", branchId: "chat_1_br1",
    contentJson: JSON.stringify({ tasks: [] }), createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
  }).run();
  db.insert(schema.storyBranchDecks).values({
    id: "deck_1", chatId: "chat_1", branchId: "chat_1_br1",
    contentJson: JSON.stringify({}), createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
  }).run();
  const store = new ExperienceCopilotStore(db, { clock: makeClock(), idGenerator: idGen });
  return { db, store };
}

function attach(assetId: string) {
  return [{
    id: `att_${assetId}`,
    type: "image" as const,
    name: `${assetId}.png`,
    mimeType: "image/png",
    sizeBytes: 42,
    assetId,
    includeInPrompt: true,
  }];
}

describe("deleteChatSession", () => {
  test("removes only the targeted archived session, cascades dependents and FTS hits, and preserves siblings, plans, decks, and neighbors", async () => {
    const { db, store } = await setup();
    const doomed = await store.startNewChatSession("chat_1", "chat_1_br1", "sidechat-ooc", "Same title");
    const doomedMsg = await store.appendMessage(doomed.id, {
      role: "user", content: "needle_deleted_alpha", attachments: attach("asset_unique"),
    });
    await store.appendContextEvent(doomed.id, "rp_sync", { marker: "gone" });
    db.insert(schema.agentReviewRounds).values({
      threadId: doomed.id, chatId: null, envelopeJson: "{}", updatedAt: FIXED_NOW,
    }).run();

    const active = await store.startNewChatSession("chat_1", "chat_1_br1", "sidechat-ooc", "Same title");
    await store.appendMessage(active.id, {
      role: "user", content: "needle_surviving_beta", attachments: attach("asset_shared"),
    });
    await store.appendMessage(doomed.id, {
      role: "assistant", content: "shared attachment ref", attachments: attach("asset_shared"),
    });

    const otherKind = await store.startNewChatSession("chat_1", "chat_1_br1", "other-kind", "Other kind");
    const otherBranch = await store.startNewChatSession("chat_1", "chat_1_br2", "sidechat-ooc", "Other branch");
    const otherChat = await store.startNewChatSession("chat_2", "chat_2_br1", "sidechat-ooc", "Other chat");
    const scriptThread = await store.startNewSession("script_1", "Script thread");

    const beforeActive = await store.getById(active.id);
    const result = deleteChatSession({ db }, "chat_1", "chat_1_br1", "sidechat-ooc", doomed.id);

    expect(result.status).toBe("deleted");
    if (result.status !== "deleted") return;
    expect(result.wasActive).toBe(false);
    expect(result.deletedThreadId).toBe(doomed.id);
    expect(result.assetIds.sort()).toEqual(["asset_shared", "asset_unique"]);
    expect(result.sessions.map((s) => s.id)).toEqual([active.id]);
    expect(result.activeThread?.id).toBe(active.id);
    // Active sibling keeps its archivedAt and updatedAt untouched.
    expect((await store.getById(active.id))?.updatedAt).toBe(beforeActive?.updatedAt);
    expect((await store.getById(active.id))?.archivedAt).toBeNull();

    // Cascaded rows removed.
    expect(await store.getById(doomed.id)).toBeNull();
    expect(await store.listMessages(doomed.id)).toEqual([]);
    expect(db.select().from(schema.agentThreadContextEvents).where(eq(schema.agentThreadContextEvents.threadId, doomed.id)).all()).toEqual([]);
    expect(db.select().from(schema.agentReviewRounds).where(eq(schema.agentReviewRounds.threadId, doomed.id)).all()).toEqual([]);
    expect(db.select().from(schema.sidechatSearchDocuments).where(eq(schema.sidechatSearchDocuments.messageId, doomedMsg.id)).all()).toEqual([]);

    // FTS integrity check and hit verification.
    db.$client.exec("INSERT INTO sidechat_message_search(sidechat_message_search) VALUES('integrity-check')");
    const deletedSearch = readSidechatMessageSearch(db, doomed.id, { q: "needle_deleted_alpha", limit: 10 });
    expect(deletedSearch.status).toBe("missing-thread");
    const remainingFts = db.$client
      .query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM sidechat_message_search WHERE content LIKE '%needle_deleted_alpha%'")
      .get();
    expect(remainingFts?.cnt).toBe(0);
    const activeSearch = readSidechatMessageSearch(db, active.id, { q: "needle_surviving_beta", limit: 10 });
    expect(activeSearch.status).toBe("ready");
    if (activeSearch.status === "ready") {
      expect(activeSearch.results).toHaveLength(1);
    }

    // Shared asset reference still exists in active sibling.
    expect(await store.hasMessageAttachmentAssetReference("asset_shared")).toBe(true);
    expect(await store.hasMessageAttachmentAssetReference("asset_unique")).toBe(false);

    // Branch plan, story deck, chat, and neighboring owners survive.
    expect(db.select().from(schema.agentBranchPlans).where(eq(schema.agentBranchPlans.id, "plan_1")).all()).toHaveLength(1);
    expect(db.select().from(schema.storyBranchDecks).where(eq(schema.storyBranchDecks.id, "deck_1")).all()).toHaveLength(1);
    expect(db.select().from(schema.chats).where(eq(schema.chats.id, "chat_1")).all()).toHaveLength(1);
    expect(await store.getById(otherKind.id)).not.toBeNull();
    expect(await store.getById(otherBranch.id)).not.toBeNull();
    expect(await store.getById(otherChat.id)).not.toBeNull();
    expect(await store.getById(scriptThread.id)).not.toBeNull();
  });

  test("deleting the active session promotes the most recently updated sibling with stable id tie-break and keeps its updatedAt", async () => {
    const { db, store } = await setup();
    const older = await store.startNewChatSession("chat_1", "chat_1_br1", "sidechat-ooc", "Older");
    const middle = await store.startNewChatSession("chat_1", "chat_1_br1", "sidechat-ooc", "Middle");
    const current = await store.startNewChatSession("chat_1", "chat_1_br1", "sidechat-ooc", "Current");

    // Force identical updatedAt/createdAt on two surviving siblings so id DESC wins deterministically.
    const tieTime = "2026-12-29T05:00:00.000Z";
    db.update(schema.experienceCopilotThreads)
      .set({ updatedAt: tieTime, createdAt: tieTime, archivedAt: tieTime })
      .where(eq(schema.experienceCopilotThreads.id, older.id)).run();
    db.update(schema.experienceCopilotThreads)
      .set({ updatedAt: tieTime, createdAt: tieTime, archivedAt: tieTime })
      .where(eq(schema.experienceCopilotThreads.id, middle.id)).run();
    const expectedFallbackId = [older.id, middle.id].sort((a, b) => b.localeCompare(a))[0]!;

    const result = deleteChatSession({ db }, "chat_1", "chat_1_br1", "sidechat-ooc", current.id);
    expect(result.status).toBe("deleted");
    if (result.status !== "deleted") return;
    expect(result.wasActive).toBe(true);
    expect(result.activeThread?.id).toBe(expectedFallbackId);
    expect(result.activeThread?.archivedAt).toBeNull();
    expect(result.activeThread?.updatedAt).toBe(tieTime);
    expect(result.sessions.filter((s) => s.archivedAt === null).map((s) => s.id)).toEqual([expectedFallbackId]);
  });

  test("deleting the last session leaves activeThread null and sessions empty", async () => {
    const { db, store } = await setup();
    const only = await store.startNewChatSession("chat_1", "chat_1_br1", "sidechat-ooc", "Only");

    const result = deleteChatSession({ db }, "chat_1", "chat_1_br1", "sidechat-ooc", only.id);
    expect(result.status).toBe("deleted");
    if (result.status !== "deleted") return;
    expect(result.wasActive).toBe(true);
    expect(result.activeThread).toBeNull();
    expect(result.sessions).toEqual([]);
    expect(await store.getActiveForChat("chat_1", "chat_1_br1", "sidechat-ooc")).toBeNull();
  });

  test("wrong chat, branch, kind, script/draft row, or stale id returns missing without touching rows", async () => {
    const { db, store } = await setup();
    const target = await store.startNewChatSession("chat_1", "chat_1_br1", "sidechat-ooc", "Target");
    const scriptThread = await store.startNewSession("script_1", "Script");
    db.insert(schema.experienceCopilotThreads).values({
      id: "draft_1", scriptId: null, draftSessionId: "d1",
      title: "Draft", archivedAt: null, createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
    }).run();

    expect(deleteChatSession({ db }, "chat_2", "chat_1_br1", "sidechat-ooc", target.id)).toEqual({ status: "missing" });
    expect(deleteChatSession({ db }, "chat_1", "chat_1_br2", "sidechat-ooc", target.id)).toEqual({ status: "missing" });
    expect(deleteChatSession({ db }, "chat_1", "chat_1_br1", "other-kind", target.id)).toEqual({ status: "missing" });
    expect(deleteChatSession({ db }, "chat_1", "chat_1_br1", "sidechat-ooc", scriptThread.id)).toEqual({ status: "missing" });
    expect(deleteChatSession({ db }, "chat_1", "chat_1_br1", "sidechat-ooc", "draft_1")).toEqual({ status: "missing" });
    expect(deleteChatSession({ db }, "chat_1", "chat_1_br1", "sidechat-ooc", "missing_id")).toEqual({ status: "missing" });
    expect(() => deleteChatSession({ db }, "chat_1", "chat_1_br1", "", target.id)).toThrow();

    expect(await store.getById(target.id)).not.toBeNull();
    expect(await store.getById(scriptThread.id)).not.toBeNull();
    expect(await store.getById("draft_1")).not.toBeNull();
  });
});

describe("deleteScriptSession", () => {
  test("removes only the targeted archived script session, cascades dependents, and preserves siblings, script, plan, and neighbors", async () => {
    const { db, store } = await setup();
    db.insert(schema.scripts).values({
      id: "script_1", name: "MiniApp", createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
    }).run();
    db.insert(schema.agentPlans).values({
      id: "splan_1", scriptId: "script_1", contentJson: JSON.stringify({ tasks: [] }),
      createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
    }).run();

    const doomed = await store.startNewSession("script_1", "Same title");
    await store.appendMessage(doomed.id, {
      role: "user", content: "script deleted msg", attachments: attach("s_asset_unique"),
    });
    await store.appendMessage(doomed.id, {
      role: "assistant", content: "script shared ref", attachments: attach("s_asset_shared"),
    });
    await store.appendContextEvent(doomed.id, "rp_sync", { marker: "gone" });
    db.insert(schema.agentReviewRounds).values({
      threadId: doomed.id, chatId: null, envelopeJson: "{}", updatedAt: FIXED_NOW,
    }).run();

    const active = await store.startNewSession("script_1", "Same title");
    await store.appendMessage(active.id, {
      role: "user", content: "script surviving msg", attachments: attach("s_asset_shared"),
    });
    const otherScript = await store.startNewSession("script_2", "Other script");
    const chatThread = await store.startNewChatSession("chat_1", "chat_1_br1", "sidechat-ooc", "Chat thread");

    const beforeActive = await store.getById(active.id);
    const result = deleteScriptSession({ db }, "script_1", doomed.id);

    expect(result.status).toBe("deleted");
    if (result.status !== "deleted") return;
    expect(result.wasActive).toBe(false);
    expect(result.deletedThreadId).toBe(doomed.id);
    expect(result.assetIds.sort()).toEqual(["s_asset_shared", "s_asset_unique"]);
    expect(result.sessions.map((s) => s.id)).toEqual([active.id]);
    expect(result.activeThread?.id).toBe(active.id);
    expect((await store.getById(active.id))?.updatedAt).toBe(beforeActive?.updatedAt);
    expect((await store.getById(active.id))?.archivedAt).toBeNull();

    expect(await store.getById(doomed.id)).toBeNull();
    expect(await store.listMessages(doomed.id)).toEqual([]);
    expect(db.select().from(schema.agentThreadContextEvents).where(eq(schema.agentThreadContextEvents.threadId, doomed.id)).all()).toEqual([]);
    expect(db.select().from(schema.agentReviewRounds).where(eq(schema.agentReviewRounds.threadId, doomed.id)).all()).toEqual([]);

    expect(await store.hasMessageAttachmentAssetReference("s_asset_shared")).toBe(true);
    expect(await store.hasMessageAttachmentAssetReference("s_asset_unique")).toBe(false);

    expect(db.select().from(schema.scripts).where(eq(schema.scripts.id, "script_1")).all()).toHaveLength(1);
    expect(db.select().from(schema.agentPlans).where(eq(schema.agentPlans.id, "splan_1")).all()).toHaveLength(1);
    expect(await store.getById(otherScript.id)).not.toBeNull();
    expect(await store.getById(chatThread.id)).not.toBeNull();
  });

  test("deleting the active script session promotes the most recently updated sibling with stable id tie-break and keeps its updatedAt", async () => {
    const { db, store } = await setup();
    const older = await store.startNewSession("script_1", "Older");
    const middle = await store.startNewSession("script_1", "Middle");
    const current = await store.startNewSession("script_1", "Current");

    const tieTime = "2026-12-29T06:00:00.000Z";
    db.update(schema.experienceCopilotThreads)
      .set({ updatedAt: tieTime, createdAt: tieTime, archivedAt: tieTime })
      .where(eq(schema.experienceCopilotThreads.id, older.id)).run();
    db.update(schema.experienceCopilotThreads)
      .set({ updatedAt: tieTime, createdAt: tieTime, archivedAt: tieTime })
      .where(eq(schema.experienceCopilotThreads.id, middle.id)).run();
    const expectedFallbackId = [older.id, middle.id].sort((a, b) => b.localeCompare(a))[0]!;

    const result = deleteScriptSession({ db }, "script_1", current.id);
    expect(result.status).toBe("deleted");
    if (result.status !== "deleted") return;
    expect(result.wasActive).toBe(true);
    expect(result.activeThread?.id).toBe(expectedFallbackId);
    expect(result.activeThread?.archivedAt).toBeNull();
    expect(result.activeThread?.updatedAt).toBe(tieTime);
    expect(result.sessions.filter((s) => s.archivedAt === null).map((s) => s.id)).toEqual([expectedFallbackId]);
  });

  test("deleting the last script session leaves activeThread null and sessions empty", async () => {
    const { db, store } = await setup();
    const only = await store.startNewSession("script_1", "Only");

    const result = deleteScriptSession({ db }, "script_1", only.id);
    expect(result.status).toBe("deleted");
    if (result.status !== "deleted") return;
    expect(result.wasActive).toBe(true);
    expect(result.activeThread).toBeNull();
    expect(result.sessions).toEqual([]);
    expect(await store.getActive("script_1")).toBeNull();
  });

  test("wrong scriptId, chat-owned row, draft row, stale id, or empty scriptId rejects without touching rows", async () => {
    const { db, store } = await setup();
    const target = await store.startNewSession("script_1", "Target");
    const chatThread = await store.startNewChatSession("chat_1", "chat_1_br1", "sidechat-ooc", "Chat");
    db.insert(schema.experienceCopilotThreads).values({
      id: "draft_s1", scriptId: null, draftSessionId: "ds1",
      title: "Draft", archivedAt: null, createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
    }).run();

    expect(deleteScriptSession({ db }, "script_2", target.id)).toEqual({ status: "missing" });
    expect(deleteScriptSession({ db }, "script_1", chatThread.id)).toEqual({ status: "missing" });
    expect(deleteScriptSession({ db }, "script_1", "draft_s1")).toEqual({ status: "missing" });
    expect(deleteScriptSession({ db }, "script_1", "missing_id")).toEqual({ status: "missing" });
    expect(() => deleteScriptSession({ db }, "", target.id)).toThrow();

    expect(await store.getById(target.id)).not.toBeNull();
    expect(await store.getById(chatThread.id)).not.toBeNull();
    expect(await store.getById("draft_s1")).not.toBeNull();
  });
});
