import { expect, test } from "bun:test";
import { parseOpenRouterEndpoints } from "../src/domain/providers/openrouter-endpoints-parser.js";
import { deriveOpenRouterCachePolicy } from "../src/domain/providers/openrouter-cache-policy.js";

function endpoint(tag: string, pricing: Record<string, string>, implicit = false) {
  return parseOpenRouterEndpoints({ data: { id: "model/test", endpoints: [{ tag, provider_name: "Provider", supports_implicit_caching: implicit, pricing }] } }).endpoints[0]!;
}

test("policy requires documented exact routes and verified endpoint facts", () => {
  const claude = endpoint("anthropic", { input_cache_write: "0.01", input_cache_write_1h: "0.02" });
  expect(deriveOpenRouterCachePolicy({ model: "anthropic/test", endpoint: claude, transport: "chat_completions" })).toMatchObject({ kind: "explicit", mode: "request-level", ttls: ["5m", "1h"], sliding: true });
  expect(deriveOpenRouterCachePolicy({ model: "anthropic/test", endpoint: endpoint("anthropic", {}), transport: "chat_completions" })).toMatchObject({ kind: "explicit", ttls: ["5m"] });
  expect(deriveOpenRouterCachePolicy({ model: "google/test", endpoint: endpoint("google-ai-studio", { input_cache_write: "0.01" }), transport: "chat_completions" })).toMatchObject({ kind: "explicit", mode: "block-before-final-user", ttls: ["5m"], sliding: false });
  for (const [model, row] of [["google/test", endpoint("google-ai-studio", {})], ["openai/test", endpoint("openai", { input_cache_write: "1" })], ["anthropic/test", endpoint("anthropic", {}, true)]] as const) {
    expect(deriveOpenRouterCachePolicy({ model, endpoint: row, transport: "chat_completions" }).kind).toBe("observational");
  }
  expect(deriveOpenRouterCachePolicy({ model: "anthropic/test", transport: "chat_completions" }).kind).toBe("observational");
  expect(deriveOpenRouterCachePolicy({ model: "google/test", endpoint: endpoint("google-ai-studio", {}, true), transport: "chat_completions" })).toMatchObject({ kind: "observational", implicitLifetime: "variable-average-3-5m" });
});

test("discounted read evidence does not grant an explicit marker or a TTL", () => {
  for (const [model, tag] of [["google/gemini-4-carbon", "google-ai-studio/flex"], ["google/gemini-4-carbon", "google-ai-studio"], ["google/gemini-4-carbon", "google-vertex/global"], ["openai/gpt-5.6", "openai"]] as const) {
    const row = endpoint(tag, { prompt: "0.000002", completion: "0.000012", input_cache_read: "0.0000001", input_cache_write: "0.000001" });
    expect(deriveOpenRouterCachePolicy({ model, endpoint: row, transport: "chat_completions" })).toEqual({
      kind: "observational", cacheReadPrice: "0.0000001", replayReadBenefit: true,
    });
  }
  const noDiscount = endpoint("openai", { prompt: "0.000002", input_cache_read: "0.000002" });
  expect(deriveOpenRouterCachePolicy({ model: "openai/gpt-5.6", endpoint: noDiscount, transport: "chat_completions" })).not.toHaveProperty("replayReadBenefit");
});
