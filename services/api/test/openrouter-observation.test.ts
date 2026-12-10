import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { getOpenRouterEndpointsMirror, setOpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-lookup.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";
import { streamProviderExecutor } from "../src/infrastructure/ai/stream-provider-executor.js";
import { nonstreamingProviderExecute } from "../src/infrastructure/ai/nonstreaming-provider-executor.js";
import { prepareOpenRouterRpFetch } from "../src/infrastructure/ai/openrouter-rp-routing.js";
import type { ProviderExecutionInput } from "../src/infrastructure/ai/provider-execution-types.js";
import { testFetch } from "./test-fetch-seam.js";
import { strictTestDouble } from "./strict-test-double.js";
import { observeOpenRouterResponse } from "../src/infrastructure/ai/openrouter-observation.js";
import type { OpenRouterObservation } from "../src/infrastructure/ai/provider-execution-types.js";

const originalFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = originalFetch; });
afterAll(() => { globalThis.fetch = originalFetch; });

describe("OpenRouter response observation", () => {
  it("captures BYOK status only when the response provides consistent boolean evidence", async () => {
    for (const [raw, expected] of [
      ['{"usage":{"is_byok":false}}', false],
      ['{"usage":{"is_byok":true}}', true],
      ['{"usage":{"is_byok":"false"}}', undefined],
      ['{"usage":{}}', undefined],
      ['{"usage":{"is_byok":false},"openrouter_metadata":{"is_byok":true}}', undefined],
    ] as const) {
      const receipts: OpenRouterObservation[] = [];
      await observeOpenRouterResponse(new Response(raw), receipts, 1).text();
      expect(receipts[0]?.isByok).toBe(expected);
    }
  });

  it("rejects duplicate receipt members within a payload without erasing prior frames", async () => {
    for (const raw of [
      '{"id":"dual-usage","usage":{"cost":0.07},"usage":null}',
      '{"id":"dual-cost","usage":{"cost":0.07,"cost":0.09}}',
      '{"id":"first","id":null,"provider":"Other"}',
      '{"id":"counts","usage":{"prompt_tokens":8,"prompt_tokens":null}}',
      '{"id":"cache","usage":{"prompt_tokens_details":{"cached_tokens":7},"prompt_tokens_details":null}}',
      '{"id":"identity","provider":"First","provider":null}',
    ]) {
      const receipts: OpenRouterObservation[] = [];
      expect(await observeOpenRouterResponse(new Response(raw), receipts, 1).text()).toBe(raw);
      expect(receipts[0]?.cost).toBeUndefined();
      expect(receipts[0]?.generationId).toBeUndefined();
    }
    const receipts: OpenRouterObservation[] = [];
    const raw = 'data: {"id":"g","usage":{"cost":0.03}}\n\ndata: {"id":"g","usage":{"cost":0.07,"cost":0.09}}\n\ndata: {"id":"g","usage":{"cost":0.03}}\n\n';
    expect(await observeOpenRouterResponse(new Response(raw, { headers: { "content-type": "text/event-stream" } }), receipts, 1).text()).toBe(raw);
    expect(receipts[0]).toMatchObject({ generationId: "g", cost: "0.03" });
  });

  it("detects a known different provider at the same tier without leaking expectations to the wire", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-observation-provider-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      const profile = makeProviderProfileRow({ providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", proxyMode: "direct", openRouterModelPreferences: { "vendor/model": { routeTag: "amazon-bedrock/flex" } } });
      const input = strictTestDouble<ProviderExecutionInput>({ rpRouting: true, model: "vendor/model", profile, policySnapshot: undefined, transport: undefined, signal: undefined }, "provider mismatch");
      let body = "";
      let provider: string | null = "Google Vertex AI";
      let tier = "flex";
      let generation = 0;
      const inference = await prepareOpenRouterRpFetch(input, testFetch(async (url, init) => {
        if (String(url).includes("/endpoints")) return Response.json({ data: { id: "vendor/model", endpoints: [
          { tag: "amazon-bedrock/flex", provider_name: "Amazon Bedrock", service_tier: "flex", pricing: {} },
          { tag: "google-vertex/flex", provider_name: "Google Vertex AI", service_tier: "flex", pricing: {} },
        ] } });
        body = String(init?.body);
        const id = `g${++generation}`;
        return new Response(`data: ${JSON.stringify({ id, provider, service_tier: tier, usage: { cost: "0.05" } })}\n\ndata: ${JSON.stringify({ id, service_tier: "flex" })}\n\n`, { headers: { "content-type": "text/event-stream" } });
      }));
      const run = async () => { await (await inference.fetch!("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: "{}" })).text(); return inference.observations?.at(-1); };
      expect(await run()).toMatchObject({ provider: "Google Vertex AI", serviceTier: "flex", pinMismatch: true, cost: "0.05" });
      expect(JSON.parse(body)).toEqual({ model: "vendor/model", provider: { only: ["amazon-bedrock/flex"], allow_fallbacks: false }, service_tier: "flex" });
      provider = "Amazon Bedrock"; tier = "priority";
      expect(await run()).toMatchObject({ provider: "Amazon Bedrock", pinMismatch: true });
      provider = null; tier = "flex";
      const clean = await run();
      expect(clean?.pinMismatch).not.toBe(true);
      provider = "Unknown Vendor";
      expect((await run())?.pinMismatch).not.toBe(true);
    } finally { setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  });

  it("does not confuse literal dotted and escaped member names with receipt paths", async () => {
    const receipts: OpenRouterObservation[] = [];
    const raw = String.raw`{"id":"g","usage\u002ecost":0.07,"usage.prompt_tokens":9,"usage":{"prompt_tokens_details.cached_tokens":8}}`;
    expect(await observeOpenRouterResponse(new Response(raw), receipts, 1).text()).toBe(raw);
    expect(receipts[0]).toMatchObject({ generationId: "g" });
    expect(receipts[0]?.cost).toBeUndefined();
    expect(receipts[0]?.inputTokens).toBeUndefined();
    expect(receipts[0]?.cacheReadTokens).toBeUndefined();
  });

  it("discards incomplete SSE evidence after a completed content event", async () => {
    const receipts: OpenRouterObservation[] = [];
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
    const reader = observeOpenRouterResponse(new Response(body, { headers: { "content-type": "text/event-stream" } }), receipts, 1).body!.getReader();
    const encoder = new TextEncoder();
    source.enqueue(encoder.encode('data: {"id":"g","choices":[{"delta":{"content":"hello"}}]}\n\n'));
    await reader.read();
    source.enqueue(encoder.encode('data: {"id":"g","usage":{"cost":0.09},"choices":'));
    await reader.read();
    source.error(new Error("source disconnected"));
    await expect(reader.read()).rejects.toThrow("source disconnected");
    expect(receipts[0]).toMatchObject({ generationId: "g" });
    expect(receipts[0]?.firstResponseAt).toBeNumber();
    expect(receipts[0]?.cost).toBeUndefined();
  });

  it("does not settle a valid JSON payload without a terminating SSE event", async () => {
    const receipts: OpenRouterObservation[] = [];
    const raw = 'data: {"id":"g","usage":{"cost":0.07}}\n';
    const response = observeOpenRouterResponse(new Response(raw, { headers: { "content-type": "text/event-stream" } }), receipts, 1);
    expect(await response.text()).toBe(raw);
    expect(receipts[0]?.generationId).toBeUndefined();
    expect(receipts[0]?.cost).toBeUndefined();
  });

  it("rejects malformed completed events and bounds deep metadata without changing bytes", async () => {
    const receipts: OpenRouterObservation[] = [];
    const raw = 'data: {"id":"g","usage":{"cost":0.05},}\n\n' + `data: {"id":"g","other":${"[".repeat(80)}0${"]".repeat(80)},"usage":{"cost":0.1}}\n\n` + 'data: {"id":"g","usage":{"cost":0.02}}\n\n';
    const response = observeOpenRouterResponse(new Response(raw, { headers: { "content-type": "text/event-stream" } }), receipts, 1);
    expect(await response.text()).toBe(raw);
    expect(receipts[0]).toMatchObject({ generationId: "g", cost: "0.02" });
  });

  it("forwards cancellation upstream and discards an unfinished event", async () => {
    const receipts: OpenRouterObservation[] = [];
    let cancelled: unknown;
    const source = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: {"id":"g","usage":{"cost":0.08}')); },
      cancel(reason) { cancelled = reason; },
    });
    const reader = observeOpenRouterResponse(new Response(source, { headers: { "content-type": "text/event-stream" } }), receipts, 1).body!.getReader();
    await reader.read();
    await reader.cancel("stop");
    expect(cancelled).toBe("stop");
    expect(receipts[0]?.cost).toBeUndefined();
  });

  it("observes bare CR and split CRLF framing through the real streaming executor", async () => {
    const input: ProviderExecutionInput = {
      profile: makeProviderProfileRow({ providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", proxyMode: "direct" }),
      model: "vendor/model", rpRouting: true,
      prompt: { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: { messages: [{ role: "user", content: "hi" }] } },
    };
    const chunk = { id: "cr", object: "chat.completion.chunk", created: 0, model: "vendor/model" };
    const raw = ': ping\r\r' + [
      { ...chunk, choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }] },
      { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { ...chunk, choices: [], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3, cost: 0.05 } },
    ].map((frame) => `data: ${JSON.stringify(frame)}\r\r`).join('') + 'data: [DONE]\r\r';
    globalThis.fetch = testFetch(async () => new Response(raw, { headers: { "content-type": "text/event-stream" } }));
    const result = await streamProviderExecutor(input);
    for await (const _chunk of result.stream) { /* drain */ }
    await result.finished;
    expect(await result.text).toBe("hello");
    expect(result.openRouterObservations?.[0]?.cost).toBe("0.05");
    const receipts: OpenRouterObservation[] = [];
    const bytes = new TextEncoder().encode(': ping\r\ndata: {"id":"split",\r\ndata: "usage":{"cost":0.03}}\r\n\r\n');
    const split = new ReadableStream<Uint8Array>({ start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); } });
    await observeOpenRouterResponse(new Response(split, { headers: { "content-type": "text/event-stream" } }), receipts, 1).text();
    expect(receipts[0]?.cost).toBe("0.03");
  });

  it("captures billed JSON evidence on the shared RP fetch without tracing", async () => {
    const input = strictTestDouble<ProviderExecutionInput>({ rpRouting: true, model: "vendor/model", profile: { endpoint: "https://openrouter.ai/api/v1" }, policySnapshot: undefined, transport: undefined, signal: undefined }, "observation");
    const inference = await prepareOpenRouterRpFetch(input, testFetch(async () => new Response('{"id":"gen-1","provider":"Vendor","usage":{"cost":0.0000000416666666666667}}', { headers: { "content-type": "application/json" } })));
    const response = await inference.fetch!("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: "{}" });
    await response.text();
    expect(Reflect.get(inference, "observations")).toMatchObject([{ generationId: "gen-1", provider: "Vendor", cost: "0.0000000416666666666667" }]);
  });

  it("exposes the same untraced observations through both real executors", async () => {
    const input: ProviderExecutionInput = {
      profile: makeProviderProfileRow({ providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", proxyMode: "direct" }),
      model: "vendor/model", rpRouting: true,
      prompt: { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: { messages: [{ role: "user", content: "hi" }] } },
    };
    const chunk = { id: "gen-1", object: "chat.completion.chunk", created: 0, model: "vendor/model", provider: "Vendor", service_tier: "default", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] };
    globalThis.fetch = testFetch(async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { stream?: boolean };
      if (request.stream) return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: ${JSON.stringify({ ...chunk, choices: [], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5, cost: "0.1200" } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      return Response.json({ id: "gen-1", object: "chat.completion", created: 0, model: "vendor/model", provider: "Vendor", service_tier: "default", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5, cost: "0.1200" } });
    });
    const json = await nonstreamingProviderExecute(input);
    const stream = await streamProviderExecutor(input);
    for await (const _chunk of stream.stream) { /* drain the SDK stream */ }
    await stream.finished;
    for (const observations of [json.openRouterObservations, stream.openRouterObservations]) {
      expect(observations).toHaveLength(1);
      expect(observations?.[0]).toMatchObject({ generationId: "gen-1", provider: "Vendor", serviceTier: "default", inputTokens: 4, cost: "0.12" });
    }
  });

  it("retains contradictory vendor tier and charge on a verified pinned request", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-observation-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      const profile = makeProviderProfileRow({ providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", proxyMode: "direct", openRouterModelPreferences: { "vendor/model": { routeTag: "provider/flex" } } });
      const input = strictTestDouble<ProviderExecutionInput>({ rpRouting: true, model: "vendor/model", profile, policySnapshot: undefined, transport: undefined, signal: undefined }, "pinned observation");
      const inference = await prepareOpenRouterRpFetch(input, testFetch(async (url) => String(url).includes("/endpoints")
        ? Response.json({ data: { id: "vendor/model", endpoints: [{ tag: "provider/flex", provider_name: "Provider", service_tier: "flex", pricing: {} }] } })
        : Response.json({ id: "actual", provider: "Other", service_tier: "priority", usage: { cost: "0.1" } })));
      await (await inference.fetch!("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: "{}" })).text();
      expect(inference.observations).toMatchObject([{ generationId: "actual", provider: "Other", serviceTier: "priority", pinMismatch: true, cost: "0.1" }]);
      expect(inference.observations?.[0]?.endpointTag).toBeUndefined();
    } finally { setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  });

  it("preserves numeric lexemes, zero, unknown, and nested lookalikes", async () => {
    for (const [wire, expected] of [
      ['4.16666666666667e-8', '0.0000000416666666666667'],
      ['1.23e2', '123'], ['"0.0012300"', '0.00123'], ['0', '0'], ['null', undefined],
    ] as const) {
      const receipts: OpenRouterObservation[] = [];
      const raw = `{"id":"g","other":{"cost":999},"usage":{"cost":${wire},"prompt_tokens":0,"prompt_tokens_details":{"cached_tokens":0,"cache_write_tokens":0}}}`;
      expect(await observeOpenRouterResponse(new Response(raw), receipts, 12).text()).toBe(raw);
      expect(receipts[0]).toMatchObject({ generationId: "g", inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, sentAt: 12 });
      expect(receipts[0]?.cost).toBe(expected);
      expect(receipts[0]?.firstResponseAt).toBeUndefined();
    }
  });

  it("ignores upstream cost and absent fields, while decoding escaped receipt strings", async () => {
    const receipts: OpenRouterObservation[] = [];
    await observeOpenRouterResponse(new Response(String.raw`{"id":"g\"x","provider":"Vendor\u0020One","usage":{"upstream_inference_cost":12,"prompt_tokens_details":{"cached_tokens":null}}}`), receipts, 1).text();
    expect(receipts[0]).toMatchObject({ generationId: 'g"x', provider: "Vendor One" });
    expect(receipts[0]?.cost).toBeUndefined();
    expect(receipts[0]?.cacheReadTokens).toBeUndefined();
    expect(receipts[0]?.cacheWriteTokens).toBeUndefined();
  });

  it("passes chunk-split SSE unchanged, merges repeat frames and captures terminal usage and mismatch", async () => {
    const receipts: OpenRouterObservation[] = [];
    const raw = ': ping\n\ndata: {"id":"g","provider":"Other","service_tier":"priority","choices":[{"delta":{"content":"hello"}}]}\n\ndata: {"id":"g","usage":{"cost":0.01,"prompt_tokens":10,"prompt_tokens_details":{"cached_tokens":3,"cache_write_tokens":2}}}\n\ndata: {"id":"g","usage":{"cost":0.01}}\n\ndata: [DONE]\n\n';
    const bytes = new TextEncoder().encode(raw);
    const source = new ReadableStream<Uint8Array>({ start(controller) { for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7)); controller.close(); } });
    const response = observeOpenRouterResponse(new Response(source, { headers: { "content-type": "text/event-stream" } }), receipts, 100, { tier: "flex" });
    expect(await response.text()).toBe(raw);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ generationId: "g", provider: "Other", serviceTier: "priority", pinMismatch: true, cost: "0.01", inputTokens: 10, cacheReadTokens: 3, cacheWriteTokens: 2, sentAt: 100 });
    expect(receipts[0]?.firstResponseAt).toBeNumber();
    expect(receipts[0]?.endpointTag).toBeUndefined();
  });

  it("retains partial evidence through interruption and deduplicates IDs across steps", async () => {
    const receipts: OpenRouterObservation[] = [];
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const source = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    const response = observeOpenRouterResponse(new Response(source, { headers: { "content-type": "text/event-stream" } }), receipts, 1);
    const reader = response.body!.getReader();
    controller.enqueue(new TextEncoder().encode('data: {"id":"g1","usage":{"cost":"0.50"}}\n\n'));
    await reader.read();
    controller.error(new Error("interrupted"));
    await expect(reader.read()).rejects.toThrow("interrupted");
    await observeOpenRouterResponse(new Response('{"id":"g1","usage":{"cost":"0.500"}}'), receipts, 2).text();
    await observeOpenRouterResponse(new Response('{"id":"g2","usage":{"cost":"0.25"}}'), receipts, 3).text();
    expect(receipts).toHaveLength(2);
    expect(receipts.map((entry) => [entry.generationId, entry.cost])).toEqual([["g1", "0.5"], ["g2", "0.25"]]);
  });
});
