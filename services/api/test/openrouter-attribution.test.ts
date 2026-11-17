/**
 * Unit + transport-boundary tests for OpenRouter App Attribution headers.
 *
 * All external-boundary tests use injected `fetch` doubles via `testFetch`
 * (tier T1 — no `globalThis.fetch` mutations, no `mock.module`, no DB).
 */

import { describe, expect, it } from "bun:test";
import { generateText } from "ai";
import { COAUTHOR_TRANSPORT, GENERATION_MODE } from "@vibe-tavern/domain";

import {
  OPENROUTER_ATTRIBUTION_HEADERS,
  buildHeaders,
  isOpenRouterEndpoint,
  openRouterHeadersForEndpoint,
} from "../src/domain/providers/provider-transport.js";
import {
  listProviderModels,
  probeProviderConnection,
  testProviderChat,
} from "../src/domain/providers/provider-gateway.js";
import { openRouterImageGenFactory } from "../src/domain/imagegen/backends/openrouter.js";
import { resolveModel } from "../src/infrastructure/ai/provider-executor-utils.js";
import { testFetch } from "./test-fetch-seam.js";

const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1";
const PNG_BYTES = Buffer.from("iVBORw0KGgo=", "base64");

interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
}

function normalizeHeaders(headers: RequestInit["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  const parsed = new Headers(headers);
  for (const [key, value] of parsed.entries()) {
    out[key] = value;
  }
  return out;
}

function makeRecordingFetch(responder: (url: string, init?: RequestInit) => Response) {
  const calls: RecordedRequest[] = [];
  const fetchImpl = testFetch(async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rawHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    calls.push({ url, headers: normalizeHeaders(rawHeaders) });
    return responder(url, init);
  });
  return { fetch: fetchImpl, calls };
}

function expectAttributionHeadersPresent(headers: Record<string, string>) {
  expect(headers["http-referer"]).toBe(OPENROUTER_ATTRIBUTION_HEADERS["HTTP-Referer"]);
  expect(headers["x-openrouter-title"]).toBe(OPENROUTER_ATTRIBUTION_HEADERS["X-OpenRouter-Title"]);
  expect(headers["x-openrouter-categories"]).toBe(OPENROUTER_ATTRIBUTION_HEADERS["X-OpenRouter-Categories"]);
}

function expectAttributionHeadersAbsent(headers: Record<string, string>) {
  expect(headers["http-referer"]).toBeUndefined();
  expect(headers["x-openrouter-title"]).toBeUndefined();
  expect(headers["x-openrouter-categories"]).toBeUndefined();
}

function jsonOk(payload: unknown): Response {
  return Response.json(payload, { status: 200 });
}

describe("OpenRouter attribution helpers", () => {
  it("matches openrouter.ai and its subdomains while rejecting lookalikes and non-HTTP schemes", () => {
    expect(isOpenRouterEndpoint("https://openrouter.ai/api/v1")).toBe(true);
    expect(isOpenRouterEndpoint("https://OPENROUTER.AI/api/v1")).toBe(true);
    expect(isOpenRouterEndpoint("https://api.openrouter.ai/v1")).toBe(true);
    expect(isOpenRouterEndpoint("openrouter.ai/api/v1")).toBe(true);
    expect(isOpenRouterEndpoint("openrouter.ai:443/api/v1")).toBe(true);

    expect(isOpenRouterEndpoint("")).toBe(false);
    expect(isOpenRouterEndpoint("https://api.openai.com/v1")).toBe(false);
    expect(isOpenRouterEndpoint("http://127.0.0.1:8080/v1")).toBe(false);
    expect(isOpenRouterEndpoint("https://notopenrouter.ai/api/v1")).toBe(false);
    expect(isOpenRouterEndpoint("https://openrouter.ai.evil.com/v1")).toBe(false);
    expect(isOpenRouterEndpoint("https://evil.com/?next=openrouter.ai")).toBe(false);
    expect(isOpenRouterEndpoint("file:///openrouter.ai")).toBe(false);
  });

  it("openRouterHeadersForEndpoint returns a fresh copy only for openrouter.ai hosts", () => {
    const first = openRouterHeadersForEndpoint(OPENROUTER_ENDPOINT);
    expect(first).toEqual({
      "HTTP-Referer": "https://github.com/Noineri/vibe_tavern",
      "X-OpenRouter-Title": "Vibe Tavern",
      "X-OpenRouter-Categories": "roleplay,creative-writing",
    });
    if (first) first["X-OpenRouter-Title"] = "Mutated";
    expect(openRouterHeadersForEndpoint(OPENROUTER_ENDPOINT)?.["X-OpenRouter-Title"]).toBe("Vibe Tavern");
    expect(openRouterHeadersForEndpoint("https://api.openai.com/v1")).toBeUndefined();
  });

  it("buildHeaders adds OpenRouter attribution headers only when endpoint targets openrouter.ai", () => {
    const orHeaders = buildHeaders("sk-or", true, OPENROUTER_ENDPOINT);
    expect(orHeaders).toEqual({
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: "Bearer sk-or",
      "HTTP-Referer": "https://github.com/Noineri/vibe_tavern",
      "X-OpenRouter-Title": "Vibe Tavern",
      "X-OpenRouter-Categories": "roleplay,creative-writing",
    });

    const otherHeaders = buildHeaders("sk-oa", true, "https://api.openai.com/v1");
    expect(otherHeaders).toEqual({
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: "Bearer sk-oa",
    });
  });
});

describe("LLM resolvers send OpenRouter attribution headers only to openrouter.ai", () => {
  it("sends attribution headers for openai_compat chat completions on openrouter.ai", async () => {
    const { fetch, calls } = makeRecordingFetch(() =>
      jsonOk({
        id: "chat-1",
        object: "chat.completion",
        created: 0,
        model: "openai/gpt-4o",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );

    const model = resolveModel(
      { providerPreset: "openrouter", endpoint: OPENROUTER_ENDPOINT, apiKey: "sk-or-chat" },
      "openai/gpt-4o",
      COAUTHOR_TRANSPORT.chatCompletions,
      fetch,
    );
    await generateText({ model, prompt: "hi" });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${OPENROUTER_ENDPOINT}/chat/completions`);
    expect(calls[0].headers["authorization"]).toBe("Bearer sk-or-chat");
    expectAttributionHeadersPresent(calls[0].headers);
  });

  it("sends attribution headers for openai_compat raw text completion on openrouter.ai", async () => {
    const { fetch, calls } = makeRecordingFetch(() =>
      jsonOk({
        id: "cmpl-1",
        object: "text_completion",
        model: "m",
        choices: [{ text: "ok", finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );

    const model = resolveModel(
      {
        providerPreset: "openrouter",
        endpoint: OPENROUTER_ENDPOINT,
        apiKey: "sk-or-tc",
        generationMode: GENERATION_MODE.completion,
      },
      "m",
      COAUTHOR_TRANSPORT.chatCompletions,
      fetch,
    );
    await generateText({ model, prompt: "hi" });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${OPENROUTER_ENDPOINT}/completions`);
    expect(calls[0].headers["authorization"]).toBe("Bearer sk-or-tc");
    expectAttributionHeadersPresent(calls[0].headers);
  });

  it("sends attribution headers for Responses API transport on openrouter.ai", async () => {
    const { fetch, calls } = makeRecordingFetch(() =>
      jsonOk({
        id: "resp_1",
        object: "response",
        created_at: 0,
        status: "completed",
        model: "openai/gpt-5.2",
        output: [
          {
            id: "msg_1",
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: "ok", annotations: [] }],
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      }),
    );

    const model = resolveModel(
      { providerPreset: "openrouter", endpoint: OPENROUTER_ENDPOINT, apiKey: "sk-or-resp" },
      "openai/gpt-5.2",
      COAUTHOR_TRANSPORT.responses,
      fetch,
    );
    await generateText({ model, prompt: "hi" });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${OPENROUTER_ENDPOINT}/responses`);
    expect(calls[0].headers["authorization"]).toBe("Bearer sk-or-resp");
    expectAttributionHeadersPresent(calls[0].headers);
  });

  it("sends attribution headers for Anthropic protocol when pointed at openrouter.ai", async () => {
    const { fetch, calls } = makeRecordingFetch(() =>
      jsonOk({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "anthropic/claude-sonnet-4",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );

    const model = resolveModel(
      { providerPreset: "anthropic", endpoint: "https://openrouter.ai/api/v1", apiKey: "sk-or-ant" },
      "anthropic/claude-sonnet-4",
      undefined,
      fetch,
    );
    await generateText({ model, prompt: "hi" });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://openrouter.ai/api/v1/messages");
    expectAttributionHeadersPresent(calls[0].headers);
  });

  it("omits OpenRouter attribution headers for non-OpenRouter LLM endpoints", async () => {
    const { fetch, calls } = makeRecordingFetch((url) => {
      if (url.endsWith("/responses")) {
        return jsonOk({
          id: "resp_1",
          object: "response",
          created_at: 0,
          status: "completed",
          model: "gpt-5.2",
          output: [
            {
              id: "msg_1",
              type: "message",
              status: "completed",
              role: "assistant",
              content: [{ type: "output_text", text: "ok", annotations: [] }],
            },
          ],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        });
      }
      if (url.endsWith("/messages")) {
        return jsonOk({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      }
      return jsonOk({
        id: "chat-1",
        object: "chat.completion",
        created: 0,
        model: "gpt-4o",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    });

    await generateText({
      model: resolveModel(
        { providerPreset: "openai", endpoint: "https://api.openai.com/v1", apiKey: "sk-oa" },
        "gpt-4o",
        COAUTHOR_TRANSPORT.chatCompletions,
        fetch,
      ),
      prompt: "hi",
    });
    await generateText({
      model: resolveModel(
        { providerPreset: "openai", endpoint: "https://api.openai.com/v1", apiKey: "sk-oa" },
        "gpt-5.2",
        COAUTHOR_TRANSPORT.responses,
        fetch,
      ),
      prompt: "hi",
    });
    await generateText({
      model: resolveModel(
        { providerPreset: "anthropic", endpoint: "https://api.anthropic.com/v1", apiKey: "sk-ant" },
        "claude-sonnet-4",
        undefined,
        fetch,
      ),
      prompt: "hi",
    });

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expectAttributionHeadersAbsent(call.headers);
    }
  });
});

describe("provider-gateway operations send OpenRouter attribution headers only to openrouter.ai", () => {
  it("attaches attribution headers on probe, testChat, and listModels for openrouter.ai", async () => {
    const { fetch, calls } = makeRecordingFetch((url) => {
      if (url.endsWith("/chat/completions")) {
        return jsonOk({ choices: [{ message: { content: "hi" } }] });
      }
      return jsonOk({ data: [{ id: "openai/gpt-4o" }] });
    });

    await probeProviderConnection({ baseUrl: OPENROUTER_ENDPOINT, apiKey: "sk-or", providerType: "openai_compat", fetch });
    await testProviderChat({ baseUrl: OPENROUTER_ENDPOINT, apiKey: "sk-or", model: "openai/gpt-4o", providerType: "openai_compat", fetch });
    await listProviderModels({ baseUrl: OPENROUTER_ENDPOINT, apiKey: "sk-or", providerType: "openai_compat", fetch });

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expectAttributionHeadersPresent(call.headers);
    }
  });

  it("omits attribution headers on local/other endpoints", async () => {
    const { fetch, calls } = makeRecordingFetch((url) => {
      if (url.endsWith("/chat/completions")) {
        return jsonOk({ choices: [{ message: { content: "hi" } }] });
      }
      return jsonOk({ data: [{ id: "local-model" }] });
    });

    await probeProviderConnection({ baseUrl: "http://127.0.0.1:11434/v1", apiKey: "k", providerType: "openai_compat", fetch });
    await testProviderChat({ baseUrl: "http://127.0.0.1:11434/v1", apiKey: "k", model: "local-model", providerType: "openai_compat", fetch });
    await listProviderModels({ baseUrl: "http://127.0.0.1:11434/v1", apiKey: "k", providerType: "openai_compat", fetch });

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expectAttributionHeadersAbsent(call.headers);
    }
  });
});

describe("OpenRouter image-gen sends attribution headers to API endpoints but not image CDN downloads", () => {
  it("attaches headers on generate, listModels, and probe, and omits them on remote image downloads", async () => {
    const { fetch, calls } = makeRecordingFetch((url) => {
      if (url === "https://cdn.example.com/generated.png") {
        return new Response(PNG_BYTES, { status: 200, headers: { "Content-Type": "image/png" } });
      }
      if (url.includes("/chat/completions")) {
        return jsonOk({
          choices: [{ message: { role: "assistant", images: [{ image_url: { url: "https://cdn.example.com/generated.png" } }] } }],
        });
      }
      return jsonOk({ data: [{ id: "google/gemini-2.5-flash-image" }] });
    });

    const backend = openRouterImageGenFactory({
      endpoint: OPENROUTER_ENDPOINT,
      apiKey: "sk-or-img",
      fetch,
    });

    await backend.generate({ prompt: "a cozy tavern", model: "google/gemini-2.5-flash-image" });
    await backend.listModels();
    await backend.probe();

    expect(calls.map((c) => c.url)).toEqual([
      `${OPENROUTER_ENDPOINT}/chat/completions`,
      "https://cdn.example.com/generated.png",
      `${OPENROUTER_ENDPOINT}/models?output_modalities=image`,
      `${OPENROUTER_ENDPOINT}/models?output_modalities=image`,
    ]);

    expectAttributionHeadersPresent(calls[0].headers);
    expectAttributionHeadersAbsent(calls[1].headers);
    expectAttributionHeadersPresent(calls[2].headers);
    expectAttributionHeadersPresent(calls[3].headers);
  });
});
