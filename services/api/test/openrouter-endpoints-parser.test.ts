import { expect, test } from "bun:test";
import { compareOpenRouterMoney, normalizeOpenRouterMoney, openRouterPricePerMillion, sumOpenRouterMoney } from "@vibe-tavern/domain";
import { parseOpenRouterEndpoints } from "../src/domain/providers/openrouter-endpoints-parser.js";

const endpoint = (tag: string, service_tier: string | null) => ({ tag, service_tier, provider_name: "Google", name: `Google ${tag}`, quantization: "fp16", supported_parameters: ["temperature"], pricing: { prompt: "0.00000075", completion: "0.00000375", input_cache_read: "0.0000000375" } });

test("retains Hydrogen tiers, precise prices and distinct variant hints without inference", () => {
  const rows = parseOpenRouterEndpoints({ data: { id: "openrouter/hydrogen", endpoints: [
    endpoint("google-ai-studio/flex", "flex"), endpoint("google-ai-studio", null),
    { ...endpoint("google-vertex/global", null), quantization: "int8", pricing: { prompt: "0.0000000416666666666667", completion: "0" } },
    { tag: "other/us", provider_name: "Google", pricing: {} },
  ] } });
  expect(rows.modelId).toBe("openrouter/hydrogen");
  expect(rows.endpoints.map((row) => row.tag)).toEqual(["google-ai-studio/flex", "google-ai-studio", "google-vertex/global", "other/us"]);
  expect(rows.endpoints[0]?.serviceTier).toBe("flex");
  expect(rows.endpoints[1]?.serviceTier).toBeNull();
  expect(rows.endpoints[3]).not.toHaveProperty("serviceTier");
  expect(rows.endpoints[2]?.quantization).toBe("int8");
  expect(rows.endpoints[2]?.pricing).toEqual({ prompt: "0.0000000416666666666667", completion: "0" });
  expect(rows.endpoints[3]?.pricing).toEqual({});
  const price = rows.endpoints[0]!.pricing;
  expect([price.prompt, price.input_cache_read, price.completion].map((v) => openRouterPricePerMillion(v!))).toEqual(["0.75", "0.0375", "3.75"]);
});

test("retains Claude route tags without inventing Flex", () => {
  const tags = ["anthropic", "claude-on-aws", "amazon-bedrock/global", "azure/global", "google-vertex/global"];
  const catalog = parseOpenRouterEndpoints({ data: { id: "anthropic/claude-sonnet-5", endpoints: tags.map((tag) => endpoint(tag, null)) } });
  expect(catalog.endpoints.map((row) => row.tag)).toEqual(tags);
  expect(catalog.endpoints.every((row) => row.serviceTier === null)).toBe(true);
});

test("decimal operations are exact and malformed prices fail closed", () => {
  expect(normalizeOpenRouterMoney("1.2300")).toBe("1.23");
  expect(sumOpenRouterMoney(["0.1", "0.2", "0.0000000416666666666667"])).toBe("0.3000000416666666666667");
  expect(compareOpenRouterMoney("0.10000000000000000001", "0.1")).toBe(1);
  expect(openRouterPricePerMillion("0.0000000416666666666667")).toBe("0.0416666666666667");
  for (const value of ["-1", "1e-9", "01", ".1", "", "1."]) {
    expect(() => normalizeOpenRouterMoney(value)).toThrow();
    expect(() => parseOpenRouterEndpoints({ data: { id: "a/b", endpoints: [{ ...endpoint("a", null), pricing: { prompt: value } }] } })).toThrow();
  }
});

test("keeps reservation rates and conditional pricing without inventing a flat fee", () => {
  const raw = { ...endpoint("google-ai-studio/flex", "flex"), pricing: {
    prompt: "0.000002", completion: "0.00001", internal_reasoning: "0.00001000", discount: 0,
    input_cache_read: "0.0000001", input_cache_write: "0.0000001875",
    overrides: [{ min_prompt_tokens: 10000, completion: "0.0000120", image: "0.0001" }],
  } };
  const parse = (row: unknown) => parseOpenRouterEndpoints({ data: { id: "google/gemini-4-carbon", endpoints: [row] } }).endpoints[0];
  expect(parse(raw)?.pricing.internal_reasoning).toBe("0.00001");
  expect(parse(raw)?.pricing).not.toHaveProperty("request");
  expect(parse(raw)?.pricingOverrides).toEqual([{ minPromptTokens: 10000, pricing: { completion: "0.000012" } }]);
  expect(() => parse({ ...raw, pricing: { ...raw.pricing, internal_reasoning: "unknown" } })).toThrow();
});
