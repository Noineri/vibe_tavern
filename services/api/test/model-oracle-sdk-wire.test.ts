import { afterAll, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer } from "@vibe-tavern/db";
import { brandId, COAUTHOR_TRANSPORT, EventBus, isRecord, type ChatId } from "@vibe-tavern/domain";
import { ChatAdapter } from "../src/api/adapters/chat-adapter.js";
import { LiveChatOrchestrator } from "../src/domain/chat/live-chat-orchestrator.js";
import { ProviderOrchestrator } from "../src/domain/providers/provider-orchestrator.js";
import { createProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { ModelOracleService } from "../src/domain/providers/model-oracle-service.js";
import { getModelOracleRuntime, replaceModelOracleRuntime } from "../src/domain/providers/model-oracle-runtime.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { createApp } from "../src/server/app-factory.js";
import { guardModelDiscovery } from "./model-discovery-guard.js";
import { makeRuntimeApi } from "./routes-test-builders.js";
import { strictTestDouble } from "./strict-test-double.js";

const initialRuntime = getModelOracleRuntime();
afterAll(() => replaceModelOracleRuntime(initialRuntime));
guardModelDiscovery("127.0.0.1");

test("the real chat routes carry RP's model overlay and Co-Author's independent settings across transports", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "vt-model-oracle-sdk-wire-"));
  const stores = await createStoreContainer(":memory:", dataDir);
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const unexpected: string[] = [];
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST" || !["/v1/chat/completions", "/v1/responses"].includes(path)) {
      unexpected.push(`${request.method} ${path}`);
      return new Response("Unexpected fixture request", { status: 400 });
    }
    const body: unknown = await request.json();
    if (!isRecord(body)) throw new Error("Expected model request body");
    calls.push({ path, body });
    const base = { id: "fixture", created: 0, model: body.model };
    if (path.endsWith("/responses")) return Response.json({ ...base,
      object: "response", status: "completed", created_at: 0,
      output: [{ id: "msg", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
      usage: { input_tokens: 2, output_tokens: 2, total_tokens: 4 },
    });
    if (body.stream) {
      const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      return new Response(chunk({ role: "assistant", content: "ok" }, null) + chunk({}, "stop") + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    }
    return Response.json({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } });
  } });

  try {
    const endpoint = `http://127.0.0.1:${provider.port}/v1`;
    await stores.uiSettings.ensureDefaults();
    const preset = await stores.presets.ensureDefault();
    const rp = await stores.providers.create({ name: "RP", endpoint, providerPreset: "openai_compat", proxyMode: "direct", defaultModel: "rp-unknown", bindPerModel: true, reasoningEffort: "low" });
    const coauthor = await stores.providers.create({ name: "Co-Author", endpoint, providerPreset: "openai_compat", proxyMode: "direct", defaultModel: "unused-coauthor-default", bindPerModel: true, reasoningEffort: "off" });
    await stores.providers.activate(rp.id);
    await stores.providers.upsertModelSettings(rp.id, "rp-unknown", { reasoningEffort: "medium" });
    await stores.providers.upsertModelSettings(coauthor.id, "gpt-5.2", { reasoningEffort: "low" });
    await stores.coauthorSettings.upsert(coauthor.id, { modelName: "gpt-5.2", settings: { reasoningEffort: "high" } });
    await stores.uiSettings.update({ coauthorProviderId: coauthor.id, reasoningEffortFallbackDirection: "lower" });
    await stores.providers.saveCachedModels(rp.id, [{ modelSlug: "rp-unknown", modelName: "RP", capabilities: { vision: false } }]);
    await stores.providers.saveCachedModels(coauthor.id, [{ modelSlug: "gpt-5.2", modelName: "Co-Author", capabilities: { vision: false } }]);
    const oracle = await ModelOracleService.create({ stores, dataDir, freshnessMs: 86_400_000 });
    oracle.start();

    const events = new EventBus();
    const profiles = createProviderProfileService(stores.providers, stores.proxies, events);
    const runtime = new SessionRuntime(stores, { getActiveProviderProfile: profiles.resolveActiveProviderProfile });
    const character = await stores.characters.create({ name: "Wire fixture", description: "Wire fixture." });
    const rpChat = await stores.chats.createChat({ characterId: character.id, promptPresetId: preset.id, title: "RP fixture" });
    const coChat = await runtime.chatLifecycle.createChatForCharacter(character.id, "coauthor");
    const orchestrator = new LiveChatOrchestrator(runtime.chatRuntime, runtime.chatApp, new ProviderOrchestrator(profiles), events,
      id => runtime.resolveChatModeStrategy(brandId<ChatId>(id)));
    const adapter = new ChatAdapter(stores, runtime, orchestrator,
      strictTestDouble({}, "unused chat summary"), profiles, strictTestDouble({}, "unused assets"), async () => null);
    const app = await createApp({ runtime: makeRuntimeApi({ chat: adapter }) });
    const post = (chatId: string, stream = false) => app.request(`/api/chats/${chatId}/messages${stream ? "/stream" : ""}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "Fixture turn" }),
    });
    const streamed = await post(rpChat.id, true);
    expect(streamed.status).toBe(200);
    expect(await streamed.text()).toContain("event: finish");
    const rpJson = await post(rpChat.id);
    expect(rpJson.status).toBe(200);
    expect(await rpJson.text()).toContain("ok");
    const chatJson = await post(coChat.activeChat.id);
    expect(chatJson.status).toBe(200);
    expect(await chatJson.text()).toContain("ok");
    await stores.providers.update(coauthor.id, { coauthorTransport: COAUTHOR_TRANSPORT.responses });
    const responsesJson = await post(coChat.activeChat.id);
    expect(responsesJson.status).toBe(200);
    expect(await responsesJson.text()).toContain("ok");
    expect(calls.map(({ path, body }) => [path, body.model, body.reasoning_effort ?? body.reasoning])).toEqual([
      ["/v1/chat/completions", "rp-unknown", "medium"], ["/v1/chat/completions", "rp-unknown", "medium"],
      ["/v1/chat/completions", "gpt-5.2", "high"], ["/v1/responses", "gpt-5.2", { effort: "high", summary: "detailed" }],
    ]);
    expect(calls[3]?.body.store).toBe(false);
    expect(unexpected).toEqual([]);
  } finally {
    replaceModelOracleRuntime(initialRuntime);
    await provider.stop(true);
    stores.db.$client.close();
  }
});
