import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer } from "@vibe-tavern/db";
import { getOpenRouterEndpointsMirror, setOpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-lookup.js";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { nonstreamingProviderExecute } from "../src/infrastructure/ai/nonstreaming-provider-executor.js";
import { testFetch } from "./test-fetch-seam.js";

const originalFetch = globalThis.fetch;
const originalMirror = getOpenRouterEndpointsMirror();
beforeEach(() => { globalThis.fetch = originalFetch; setOpenRouterEndpointsMirror(originalMirror); });
afterAll(() => { globalThis.fetch = originalFetch; setOpenRouterEndpointsMirror(originalMirror); });

test("prepared request places one cache marker before history and records its binding", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-cache-wire-"));
  const stores = await createStoreContainer(":memory:", root);
  const model = "anthropic/test";
  const profile = await stores.providers.create({ name: "Cache", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", defaultModel: model, proxyMode: "direct", openRouterModelPreferences: { [model]: { routeTag: "anthropic", cache: { enabled: true, ttl: "1h" } } } });
  setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
  let body: Record<string, unknown> | undefined;
  let bodyBytes = "";
  let implicit = false;
  globalThis.fetch = testFetch((url, init) => {
    if (String(url).endsWith("/endpoints")) return Response.json({ data: { id: model, endpoints: [{ tag: "anthropic", provider_name: "Anthropic", service_tier: null, supports_implicit_caching: implicit, pricing: { input_cache_write_1h: "0.01" } }] } });
    bodyBytes = String(init?.body);
    body = JSON.parse(bodyBytes);
    return Response.json({ id: "generation", object: "chat.completion", created: 0, model, choices: [{ index: 0, message: { role: "assistant", content: "Reply" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } });
  });
  const result = await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt: { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: { messages: [{ role: "system", content: "Stable" }, { role: "user", content: "Volatile" }] } } });
  expect(body?.messages).toEqual([{ role: "system", content: [{ type: "text", text: "Stable", cache_control: { type: "ephemeral", ttl: "1h" } }] }, { role: "user", content: "Volatile" }]);
  expect(result.openRouterObservations?.[0]).toMatchObject({ cacheRequestTtl: "1h", cachePolicy: "claude" });
  const firstHash = result.openRouterObservations?.[0]?.cachePrefixIdentity;
  expect(firstHash).toHaveLength(64);
  const prompt = { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: { messages: [{ role: "system", content: "Stable" }, { role: "user", content: "Another tail" }] } };
  const second = await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt });
  expect(second.openRouterObservations?.[0]?.cachePrefixIdentity).toBe(firstHash);
  const disabled = { ...profile, openRouterModelPreferences: { [model]: { routeTag: "anthropic", cache: { enabled: false, ttl: "1h" as const } } } };
  await nonstreamingProviderExecute({ profile: disabled, model, rpRouting: true, prompt });
  expect(body?.messages).toEqual(prompt.finalPayload.messages);
  const unmarkedBytes = bodyBytes;
  implicit = true;
  await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt });
  expect(bodyBytes).toBe(unmarkedBytes);
});
