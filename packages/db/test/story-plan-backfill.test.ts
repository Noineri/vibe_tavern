import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createDb, type AppDb } from "../src/db-connection.js";
import * as schema from "../src/db-schema.js";
import { createStoreContainer } from "../src/persistence.js";
import { ChatStore } from "../src/stores/chat-store.js";
import { backfillStoryPlanEnabled } from "../src/stores/story-plan-backfill.js";

const FIXED_NOW = "2026-11-17T00:00:00.000Z";
const tempDirs: string[] = [];

afterAll(async () => {
  for (const dir of tempDirs.splice(0)) {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on Windows if SQLite handle closes later in store-cleanup preload.
    }
  }
});

function seedCharacterAndChat(
  db: AppDb,
  opts: {
    chatId: string;
    branchId: string;
    insightsConfigJson: string;
  },
): void {
  const existingChar = db
    .select({ id: schema.characters.id })
    .from(schema.characters)
    .where(eq(schema.characters.id, "char_1"))
    .get();
  if (!existingChar) {
    db.insert(schema.characters)
      .values({
        id: "char_1",
        name: "BackfillChar",
        description: "",
        alternateGreetingsJson: "[]",
        extensionsJson: "{}",
        tagsJson: "[]",
        status: "active",
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
      })
      .run();
  }

  db.insert(schema.chats)
    .values({
      id: opts.chatId,
      characterId: "char_1",
      personaId: null,
      activeBranchId: opts.branchId,
      promptPresetId: null,
      title: opts.chatId,
      summary: "",
      messageHistoryLimit: 0,
      insightsConfigJson: opts.insightsConfigJson,
      status: "active",
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    })
    .run();

  db.insert(schema.chatBranches)
    .values({
      id: opts.branchId,
      chatId: opts.chatId,
      parentBranchId: null,
      forkedFromMessageId: null,
      label: "Main",
      createdAt: FIXED_NOW,
    })
    .run();
}

function seedPlanRow(db: AppDb, id: string, chatId: string, branchId: string, content: unknown): void {
  db.insert(schema.agentBranchPlans)
    .values({
      id,
      chatId,
      branchId,
      contentJson: typeof content === "string" ? content : JSON.stringify(content),
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    })
    .run();
}

function seedDeckRow(db: AppDb, id: string, chatId: string, branchId: string, content: unknown): void {
  db.insert(schema.storyBranchDecks)
    .values({
      id,
      chatId,
      branchId,
      contentJson: typeof content === "string" ? content : JSON.stringify(content),
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    })
    .run();
}

function rawConfigJson(db: AppDb, chatId: string): string {
  const row = db
    .select({ insightsConfigJson: schema.chats.insightsConfigJson })
    .from(schema.chats)
    .where(eq(schema.chats.id, chatId))
    .get();
  if (!row) throw new Error(`Missing chat ${chatId}`);
  return row.insightsConfigJson;
}

describe("backfillStoryPlanEnabled (DK-12b)", () => {
  test("backfills legacy chats with non-empty plan or deck lacking the key, while leaving empty/unrelated chats untouched", async () => {
    const db = await createDb(":memory:");
    const legacyCfg = JSON.stringify({
      objectiveEnabled: true,
      trackerEnabled: true,
      diceEnabled: true,
      diceMode: "immersive",
      diceScriptIds: ["dice_1"],
      diceActorBindings: { dice_1: ["persona"] },
      tracker: { schema: { mood: { $type: "string" } }, revision: 2 },
    });

    // 1. Legacy chat with non-empty plan -> should backfill, preserving all unrelated fields.
    seedCharacterAndChat(db, { chatId: "chat_plan", branchId: "br_plan", insightsConfigJson: legacyCfg });
    seedPlanRow(db, "plan_1", "chat_plan", "br_plan", {
      goal: "",
      constraints: [],
      tasks: [{ id: "t1", title: "Reach the gate", body: "", status: "active" }],
    });

    // 2. Legacy chat with goal-only plan & minimal JSON -> should backfill.
    seedCharacterAndChat(db, {
      chatId: "chat_goal_only",
      branchId: "br_goal",
      insightsConfigJson: '{"objectiveEnabled":false,"trackerEnabled":false}',
    });
    seedPlanRow(db, "plan_2", "chat_goal_only", "br_goal", {
      goal: "Survive the night",
      constraints: [],
      tasks: [],
    });

    // 3. Legacy chat with non-empty deck -> should backfill.
    seedCharacterAndChat(db, {
      chatId: "chat_deck",
      branchId: "br_deck",
      insightsConfigJson: '{"objectiveEnabled":false,"trackerEnabled":false}',
    });
    seedDeckRow(db, "deck_1", "chat_deck", "br_deck", {
      cards: [{ id: "c1", suit: "mystery", title: "A locked cellar", body: "" }],
    });

    // 4. Chats with empty / whitespace-only / invalid plan or empty / invalid deck -> must stay off & untouched.
    seedCharacterAndChat(db, {
      chatId: "chat_empty_plan",
      branchId: "br_ep",
      insightsConfigJson: '{"objectiveEnabled":false,"trackerEnabled":false}',
    });
    seedPlanRow(db, "plan_empty", "chat_empty_plan", "br_ep", {
      goal: "   ",
      constraints: [""],
      tasks: [{ id: "bad", title: "   ", body: "", status: "pending" }],
    });

    seedCharacterAndChat(db, {
      chatId: "chat_corrupt_plan",
      branchId: "br_cp",
      insightsConfigJson: '{"objectiveEnabled":false,"trackerEnabled":false}',
    });
    seedPlanRow(db, "plan_corrupt", "chat_corrupt_plan", "br_cp", {
      goal: "",
      constraints: [],
      tasks: [
        { id: "a1", title: "First active", body: "", status: "active" },
        { id: "a2", title: "Second active", body: "", status: "active" },
      ],
    });

    seedCharacterAndChat(db, {
      chatId: "chat_empty_deck",
      branchId: "br_ed",
      insightsConfigJson: '{"objectiveEnabled":false,"trackerEnabled":false}',
    });
    seedDeckRow(db, "deck_empty", "chat_empty_deck", "br_ed", {
      cards: [{ id: "bad", suit: "not_a_suit", title: "Bad suit", body: "" }],
    });

    seedCharacterAndChat(db, {
      chatId: "chat_bare",
      branchId: "br_bare",
      insightsConfigJson: '{"objectiveEnabled":false,"trackerEnabled":false}',
    });

    const updatedCount = await backfillStoryPlanEnabled(db, { now: () => "2026-11-17T01:00:00.000Z" });
    expect(updatedCount).toBe(3);

    const store = new ChatStore(db);
    const planChat = await store.getById("chat_plan");
    expect(planChat?.insightsConfig.storyPlanEnabled).toBe(true);
    expect(planChat?.insightsConfig.objectiveEnabled).toBe(true);
    expect(planChat?.insightsConfig.trackerEnabled).toBe(true);
    expect(planChat?.insightsConfig.diceEnabled).toBe(true);
    expect(planChat?.insightsConfig.diceMode).toBe("immersive");
    expect(planChat?.insightsConfig.diceScriptIds).toEqual(["dice_1"]);
    expect(planChat?.insightsConfig.diceActorBindings).toEqual({ dice_1: ["persona"] });
    expect(planChat?.insightsConfig.tracker?.schema).toEqual({ mood: { $type: "string" } });

    expect((await store.getById("chat_goal_only"))?.insightsConfig.storyPlanEnabled).toBe(true);
    expect((await store.getById("chat_deck"))?.insightsConfig.storyPlanEnabled).toBe(true);

    for (const untouchedId of ["chat_empty_plan", "chat_corrupt_plan", "chat_empty_deck", "chat_bare"]) {
      expect((await store.getById(untouchedId))?.insightsConfig.storyPlanEnabled).toBe(false);
      expect(rawConfigJson(db, untouchedId)).toBe('{"objectiveEnabled":false,"trackerEnabled":false}');
    }
  });

  test("explicit false always wins and mapRow read never mutates the DB", async () => {
    const db = await createDb(":memory:");
    const store = new ChatStore(db);

    const explicitFalseJson = JSON.stringify({
      objectiveEnabled: true,
      trackerEnabled: false,
      storyPlanEnabled: false,
      diceEnabled: false,
      diceMode: "normal",
      diceScriptIds: null,
      diceActorBindings: null,
    });
    seedCharacterAndChat(db, {
      chatId: "chat_explicit_false",
      branchId: "br_ef",
      insightsConfigJson: explicitFalseJson,
    });
    seedPlanRow(db, "plan_ef", "chat_explicit_false", "br_ef", {
      goal: "Hidden goal",
      constraints: [],
      tasks: [{ id: "t1", title: "Step 1", body: "", status: "active" }],
    });
    seedDeckRow(db, "deck_ef", "chat_explicit_false", "br_ef", {
      cards: [{ id: "c1", suit: "threat", title: "Ambush", body: "" }],
    });

    // Legacy chat NOT backfilled yet: reading via ChatStore.mapRow returns false and never writes to DB.
    const legacyBeforeJson = '{"objectiveEnabled":false,"trackerEnabled":false}';
    seedCharacterAndChat(db, {
      chatId: "chat_read_only",
      branchId: "br_ro",
      insightsConfigJson: legacyBeforeJson,
    });
    seedPlanRow(db, "plan_ro", "chat_read_only", "br_ro", {
      goal: "",
      constraints: [],
      tasks: [{ id: "t2", title: "Step 2", body: "", status: "pending" }],
    });

    const readOnly = await store.getById("chat_read_only");
    expect(readOnly?.insightsConfig.storyPlanEnabled).toBe(false);
    expect(rawConfigJson(db, "chat_read_only")).toBe(legacyBeforeJson);

    // Boot pass: backfills ONLY chat_read_only, never chat_explicit_false.
    const count = await backfillStoryPlanEnabled(db);
    expect(count).toBe(1);
    expect((await store.getById("chat_read_only"))?.insightsConfig.storyPlanEnabled).toBe(true);
    expect((await store.getById("chat_explicit_false"))?.insightsConfig.storyPlanEnabled).toBe(false);
    expect(rawConfigJson(db, "chat_explicit_false")).toBe(explicitFalseJson);
  });

  test("running twice is idempotent and toggling storyPlanEnabled off afterward survives createStoreContainer boot", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "vt-story-plan-backfill-"));
    tempDirs.push(dataRoot);
    const dbPath = join(dataRoot, "backfill.db");

    // Seed an existing pre-DK-12a DB directly via createDb (before createStoreContainer boots).
    const rawDb = await createDb(dbPath);
    seedCharacterAndChat(rawDb, {
      chatId: "chat_boot",
      branchId: "br_boot",
      insightsConfigJson: '{"objectiveEnabled":false,"trackerEnabled":false}',
    });
    seedDeckRow(rawDb, "deck_boot", "chat_boot", "br_boot", {
      cards: [{ id: "c1", suit: "change", title: "Sudden frost", body: "Windows ice over." }],
    });
    seedCharacterAndChat(rawDb, {
      chatId: "chat_new",
      branchId: "br_new",
      insightsConfigJson: '{"objectiveEnabled":false,"trackerEnabled":false}',
    });

    // Boot #1 via createStoreContainer: backfills chat_boot, keeps chat_new false.
    const container1 = await createStoreContainer(dbPath, dataRoot);
    const bootChat1 = await container1.chats.getById("chat_boot");
    const newChat1 = await container1.chats.getById("chat_new");
    expect(bootChat1?.insightsConfig.storyPlanEnabled).toBe(true);
    expect(newChat1?.insightsConfig.storyPlanEnabled).toBe(false);

    // User explicitly turns storyPlanEnabled back OFF.
    await container1.chats.updateInsightsConfig("chat_boot", {
      insightsConfig: { ...bootChat1!.insightsConfig, storyPlanEnabled: false },
    });

    // Boot #2 via createStoreContainer: explicit `false` wins across restarts, and backfill is a no-op.
    const container2 = await createStoreContainer(dbPath, dataRoot);
    expect((await container2.chats.getById("chat_boot"))?.insightsConfig.storyPlanEnabled).toBe(false);
    expect((await container2.chats.getById("chat_new"))?.insightsConfig.storyPlanEnabled).toBe(false);
    expect(await backfillStoryPlanEnabled(container2.db)).toBe(0);
  });
});
