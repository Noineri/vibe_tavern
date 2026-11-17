/** Real routes/adapter/SQLite; verifies ChatAdapter.updateInsightsConfig persists storyPlanEnabled alone and preserves unrelated flags (DK-12b). */
import { describe, expect, test } from "bun:test";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { HTTPException } from "hono/http-exception";
import { createStoreContainer } from "@vibe-tavern/db";
import { normalizeInsightsConfig, type InsightsConfig } from "@vibe-tavern/domain";
import { ChatAdapter } from "../src/api/adapters/chat-adapter.js";
import { createChatRoutes } from "../src/api/routes/chat.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { domainErrorToJson, httpStatusForDomainError, isDomainError } from "../src/shared/errors.js";

interface InsightsPatchResponse {
  activeChat?: {
    id: string;
    insightsConfig: InsightsConfig;
  };
}

async function setup() {
  const stores = await createStoreContainer(":memory:");
  await Promise.all([
    stores.personas.ensureDefault(),
    stores.presets.ensureDefault(),
    stores.uiSettings.ensureDefaults(),
  ]);
  const runtime = new SessionRuntime(stores);
  const created = await runtime.character.createFromScratch({ name: "Insights Owner", firstMessage: "Hi" });
  const chatId = created.activeChatId;
  // Only updateInsightsConfig & lifecycle/snapshot reads are exercised; unused heavy constructor deps stay local.
  const adapter = new ChatAdapter(
    stores,
    runtime,
    {} as ConstructorParameters<typeof ChatAdapter>[2],
    {} as ConstructorParameters<typeof ChatAdapter>[3],
    {} as ConstructorParameters<typeof ChatAdapter>[4],
    {} as ConstructorParameters<typeof ChatAdapter>[5],
    async () => null,
  );
  const app = createChatRoutes(adapter);
  app.onError((error, c) =>
    error instanceof HTTPException
      ? error.getResponse()
      : isDomainError(error)
        ? c.json(domainErrorToJson(error), httpStatusForDomainError(error) as ContentfulStatusCode)
        : c.json({ error: error.message }, 500),
  );

  async function patchInsights(body: unknown, targetChatId: string = chatId) {
    return app.request(`/api/chats/${targetChatId}/insights-config`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  return { stores, chatId, patchInsights };
}

describe("PATCH /api/chats/:chatId/insights-config storyPlanEnabled (DK-12b)", () => {
  test("toggling storyPlanEnabled alone persists true then false without no-oping or clobbering unrelated flags", async () => {
    const { stores, chatId, patchInsights } = await setup();

    const seeded = normalizeInsightsConfig({
      objectiveEnabled: true,
      trackerEnabled: false,
      storyPlanEnabled: false,
      diceEnabled: true,
      diceMode: "immersive",
      diceScriptIds: ["script_1"],
      diceActorBindings: { script_1: ["persona"] },
      tracker: { schema: { location: { $type: "string" } }, revision: 3 },
    });
    await stores.chats.updateInsightsConfig(chatId, { insightsConfig: seeded });

    // Enable storyPlanEnabled alone -> must write instead of hitting the adapter guard no-op.
    const enableRes = await patchInsights({ insightsConfig: { storyPlanEnabled: true } });
    expect(enableRes.status).toBe(200);
    const enabledBody = (await enableRes.json()) as InsightsPatchResponse;
    expect(enabledBody.activeChat?.insightsConfig.storyPlanEnabled).toBe(true);
    expect(enabledBody.activeChat?.insightsConfig).toEqual({
      ...seeded,
      storyPlanEnabled: true,
    });
    expect((await stores.chats.getById(chatId))?.insightsConfig).toEqual({
      ...seeded,
      storyPlanEnabled: true,
    });

    // Disable storyPlanEnabled alone -> explicit false survives and unrelated flags stay intact.
    const disableRes = await patchInsights({ insightsConfig: { storyPlanEnabled: false } });
    expect(disableRes.status).toBe(200);
    const disabledBody = (await disableRes.json()) as InsightsPatchResponse;
    expect(disabledBody.activeChat?.insightsConfig.storyPlanEnabled).toBe(false);
    expect((await stores.chats.getById(chatId))?.insightsConfig).toEqual(seeded);
  });

  test("unrelated insightsConfig PATCH preserves explicit storyPlanEnabled false and true", async () => {
    const { stores, chatId, patchInsights } = await setup();
    await stores.chats.updateInsightsConfig(chatId, {
      insightsConfig: normalizeInsightsConfig({ storyPlanEnabled: false, objectiveEnabled: false }),
    });

    const unrelatedOnOff = await patchInsights({ insightsConfig: { trackerEnabled: true } });
    expect(unrelatedOnOff.status).toBe(200);
    const bodyAfterTracker = (await unrelatedOnOff.json()) as InsightsPatchResponse;
    expect(bodyAfterTracker.activeChat?.insightsConfig.trackerEnabled).toBe(true);
    expect(bodyAfterTracker.activeChat?.insightsConfig.storyPlanEnabled).toBe(false);

    // Combined toggle on storyPlanEnabled + diceEnabled.
    const combinedRes = await patchInsights({
      insightsConfig: { storyPlanEnabled: true, diceEnabled: true },
    });
    expect(combinedRes.status).toBe(200);
    const afterCombined = (await stores.chats.getById(chatId))!.insightsConfig;
    expect(afterCombined.storyPlanEnabled).toBe(true);
    expect(afterCombined.diceEnabled).toBe(true);
    expect(afterCombined.trackerEnabled).toBe(true);

    // Another unrelated PATCH preserves storyPlanEnabled: true.
    const unrelatedOnEnabled = await patchInsights({ insightsConfig: { objectiveEnabled: true } });
    expect(unrelatedOnEnabled.status).toBe(200);
    const finalStored = (await stores.chats.getById(chatId))!.insightsConfig;
    expect(finalStored.storyPlanEnabled).toBe(true);
    expect(finalStored.objectiveEnabled).toBe(true);
    expect(finalStored.diceEnabled).toBe(true);
  });

  test("returns 404 for a missing chat", async () => {
    const { patchInsights } = await setup();
    const res = await patchInsights({ insightsConfig: { storyPlanEnabled: true } }, "chat_missing");
    expect(res.status).toBe(404);
  });
});
