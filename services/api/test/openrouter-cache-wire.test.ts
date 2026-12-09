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

test("Claude caches the growing prefix at request level and records its binding", async () => {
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
  expect(body?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  expect(body?.messages).toEqual([{ role: "system", content: "Stable" }, { role: "user", content: "Volatile" }]);
  expect(result.openRouterObservations?.[0]).toMatchObject({ cacheRequestTtl: "1h", cachePolicy: "claude" });
  const firstHash = result.openRouterObservations?.[0]?.cachePrefixIdentity;
  expect(firstHash).toHaveLength(64);
  const prompt = { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: { messages: [{ role: "system", content: "Stable" }, { role: "user", content: "Another tail" }] } };
  const second = await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt });
  expect(second.openRouterObservations?.[0]?.cachePrefixIdentity).toBe(firstHash);
  const fiveMinute = { ...profile, openRouterModelPreferences: { [model]: { routeTag: "anthropic", cache: { enabled: true, ttl: "5m" as const } } } };
  await nonstreamingProviderExecute({ profile: fiveMinute, model, rpRouting: true, prompt });
  expect(body?.cache_control).toEqual({ type: "ephemeral" });
  const disabled = { ...profile, openRouterModelPreferences: { [model]: { routeTag: "anthropic", cache: { enabled: false, ttl: "1h" as const } } } };
  await nonstreamingProviderExecute({ profile: disabled, model, rpRouting: true, prompt });
  expect(body?.messages).toEqual(prompt.finalPayload.messages);
  const unmarkedBytes = bodyBytes;
  implicit = true;
  await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt });
  expect(bodyBytes).toBe(unmarkedBytes);
});


test("Gemini marks history immediately before the final user, excluding prefill and continuation", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-cache-gemini-"));
  const stores = await createStoreContainer(":memory:", root);
  const model = "google/test";
  const profile = await stores.providers.create({ name: "Cache", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", defaultModel: model, proxyMode: "direct", openRouterModelPreferences: { [model]: { routeTag: "google-ai-studio", cache: { enabled: true, ttl: "5m" } } } });
  setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
  let body: Record<string, unknown> | undefined;
  globalThis.fetch = testFetch((url, init) => {
    if (String(url).endsWith("/endpoints")) return Response.json({ data: { id: model, endpoints: [{ tag: "google-ai-studio", provider_name: "Google", service_tier: null, supports_implicit_caching: false, pricing: { input_cache_write: "0.01" } }] } });
    body = JSON.parse(String(init?.body));
    return Response.json({ id: "generation", object: "chat.completion", created: 0, model, choices: [{ index: 0, message: { role: "assistant", content: "Reply" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } });
  });
  const messages = [{ role: "system", content: "Stable" }, { role: "user", content: "Earlier" }, { role: "assistant", content: "History" }, { role: "user", content: "Continue" }, { role: "assistant", content: "Prefill" }];
  const prompt = { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: { messages } };
  const result = await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt });
  expect(body?.cache_control).toBeUndefined();
  expect(body?.messages).toEqual([messages[0], messages[1], { role: "assistant", content: [{ type: "text", text: "History", cache_control: { type: "ephemeral" } }] }, messages[3], messages[4]]);
  const hash = result.openRouterObservations?.[0]?.cachePrefixIdentity;
  expect(hash).toHaveLength(64);
  const changedTail = { ...prompt, finalPayload: { messages: [...messages.slice(0, 3), { role: "user", content: "Different continuation" }, messages[4]!] } };
  const samePrefix = await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt: changedTail });
  expect(samePrefix.openRouterObservations?.[0]?.cachePrefixIdentity).toBe(hash);
  const changedHistory = { ...prompt, finalPayload: { messages: [messages[0]!, messages[1]!, { role: "assistant", content: "Changed history" }, ...messages.slice(3)] } };
  const differentPrefix = await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt: changedHistory });
  expect(differentPrefix.openRouterObservations?.[0]?.cachePrefixIdentity).not.toBe(hash);
  const firstUser = { ...prompt, finalPayload: { messages: [{ role: "user", content: "First" }] } };
  const noBoundary = await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt: firstUser });
  expect(body?.messages).toEqual(firstUser.finalPayload.messages);
  expect(noBoundary.openRouterObservations?.[0]?.cachePrefixIdentity).toBeUndefined();
});
