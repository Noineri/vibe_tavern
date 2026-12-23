// ORR-107 — the warm request carries what the generation carries, attachments
// included (owner ruling 2026-12-23: a manual warm is an ordinary user request to
// the selected model with the current prompt and a one-token answer cap). The pins
// run on the real serializer — the same assembly → toSdkMessages → vision-gate →
// openai-compatible adapter chain both lanes run — never on hand-built bodies:
// 1. a message with an image the model accepts yields a warm candidate whose
//    messagesBytes carries the same image part the generation's body carries;
// 2. two assemblies give the same bytes and the same replayIdentity;
// 3. a content-part shape outside the captured allowlist still refuses;
// 4. the tools decision: a request with tool definitions and tool calls is
//    byte-stable across two assemblies (the same messagesBytes and settings, the
//    tools array and tool_choice included), so those fields ride the warm under
//    that proof;
// 5. the two lanes read one rule: the automatic replay's capture accepts the
//    generation's image body unchanged.
// No live provider and no network probe: the generation here goes to a captured
// fake transport through the testFetch seam, and the warm preparation captures
// its own body through its fake fetch and never sends. Zero real requests.
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brandId, COAUTHOR_TRANSPORT, effectiveContextBudget, isRecord, type ChatId } from "@vibe-tavern/domain";
import { createStoreContainer } from "@vibe-tavern/db";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { prepareOpenRouterManualWarm } from "../src/domain/chat/openrouter-manual-warm-prepare.js";
import { parseOpenRouterEndpoints } from "../src/domain/providers/openrouter-endpoints-parser.js";
import type { OpenRouterPinWire } from "../src/domain/providers/provider-transport.js";
import { nonstreamingProviderExecute } from "../src/infrastructure/ai/nonstreaming-provider-executor.js";
import { prepareOpenRouterReplay, reusableWarmText, warmRequestSettings } from "../src/infrastructure/ai/openrouter-warm-request.js";
import { prepareProviderTools, resolveModel } from "../src/infrastructure/ai/provider-executor-utils.js";
import { generateText, tool, type ModelMessage } from "ai";
import { z } from "zod";
import { testFetch } from "./test-fetch-seam.js";

const MODEL = "example/model";
const TAG = "route";
const API = "https://openrouter.ai/api/v1";
// A 1x1 PNG: a valid image the vision gate re-encodes (JPEG) deterministically,
// so the same attachment bytes serialize to the same data URL on every assembly.
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const ATTACHMENT = [{ id: "att-1", assetId: "asset-1", type: "image", name: "pic.png", mimeType: "image/png", sizeBytes: 96 }];

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "vt-warm-attachments-"));
  const assetsDir = join(root, "assets");
  await mkdir(assetsDir, { recursive: true });
  await writeFile(join(assetsDir, "asset-1.png"), Buffer.from(PNG_BASE64, "base64"));
  const stores = await createStoreContainer(":memory:", root);
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
  const created = await runtime.character.createFromScratch({ name: "Fixture", description: "Fixture", firstMessage: "Hello" });
  const chatId = brandId<ChatId>(created.activeChatId);
  const chat = await stores.chats.getById(chatId);
  if (!chat?.activeBranchId) throw new Error("Missing branch");
  const branchId = chat.activeBranchId;
  const profile = await stores.providers.create({ name: "Fixture", providerPreset: "openrouter", endpoint: API,
    apiKey: "fixture", defaultModel: MODEL, openRouterModelPreferences: { [MODEL]: { routeTag: TAG } } });
  const stored = await stores.providers.getById(profile.id);
  if (!stored) throw new Error("Missing fixture profile");
  if (typeof stored.keyRevision !== "string" || !stored.keyRevision) throw new Error("Missing fixture credential revision");
  const user = await stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "What is this?",
    attachmentsJson: JSON.stringify(ATTACHMENT) });
  const assetLoader = async (assetId: string) => assetId === "asset-1" ? Buffer.from(PNG_BASE64, "base64") : null;
  const wire: OpenRouterPinWire = { model: MODEL, provider: { only: [TAG], allow_fallbacks: false }, service_tier: "default" };
  const endpoint = parseOpenRouterEndpoints({ data: { id: MODEL, endpoints: [{ tag: TAG, provider_name: "Fixture", pricing: {} }] } }).endpoints[0]!;
  const replyBody = (id: string) => Response.json({ id, provider: "Fixture", service_tier: "default",
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Answer" } }],
    usage: { prompt_tokens: 10, completion_tokens: 1, cost: "0" } });
  return { root, stores, runtime, chatId, branchId, profile: stored, user, assetLoader, wire, endpoint, replyBody };
}

/** The ordinary generation's serialized body for the fixture's assembled conversation, through the
 *  real non-streaming executor (the send path's own assembly → media → adapter chain) with the
 *  ambient fetch as the captured transport. */
async function generationBody(h: Awaited<ReturnType<typeof setup>>): Promise<Record<string, unknown>> {
  const prompt = await h.runtime.chatRuntime.assemblePromptPreview(h.chatId, { model: MODEL,
    contextBudget: effectiveContextBudget(h.profile.contextBudget, h.profile.tokenPadding), responseReserve: h.profile.maxTokens, readOnly: true });
  const bodies: string[] = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = testFetch(async (_url, init) => {
    bodies.push(String(init?.body));
    return h.replyBody("gen-1");
  });
  try {
    const result = await nonstreamingProviderExecute({ profile: h.profile, model: MODEL, prompt,
      transport: COAUTHOR_TRANSPORT.chatCompletions, assetLoader: h.assetLoader,
      cachedModels: [{ modelSlug: MODEL, capabilities: { vision: true } }] });
    expect(result.text).toBe("Answer");
  } finally {
    globalThis.fetch = previousFetch;
  }
  if (bodies.length !== 1) throw new Error("Expected exactly one captured generation request");
  const parsed: unknown = JSON.parse(bodies[0]!);
  if (!isRecord(parsed)) throw new Error("Expected a serialized chat request object");
  return parsed;
}

test("a message with an image the model accepts warms the same image part the generation's body carries", async () => {
  const h = await setup();
  const candidate = await prepareOpenRouterManualWarm({ chatId: h.chatId, message: { id: h.user.id, role: "user" }, profile: h.profile,
    route: { kind: "pin", wire: h.wire, endpoint: h.endpoint }, chatRuntime: h.runtime.chatRuntime, media: { hasVision: true, assetLoader: h.assetLoader } });
  if (!candidate || !("messagesBytes" in candidate)) throw new Error("Expected the warm candidate the generation can send");
  const body = await generationBody(h);
  const genMessages = body.messages;
  if (!Array.isArray(genMessages)) throw new Error("Expected the captured generation messages");
  // The warm's messages are the generation's messages, byte for byte — the image part included.
  expect(candidate.messagesBytes).toBe(JSON.stringify(genMessages));
  const tail = genMessages[genMessages.length - 1];
  if (!isRecord(tail) || tail.role !== "user" || !Array.isArray(tail.content)) throw new Error("Expected the multimodal user tail");
  expect(tail).toEqual({ role: "user", content: [
    { type: "text", text: "What is this?" },
    { type: "image_url", image_url: { url: expect.any(String) } },
  ] });
  const image = tail.content[1];
  if (!isRecord(image) || !isRecord(image.image_url) || typeof image.image_url.url !== "string") throw new Error("Expected the image part");
  expect(image.image_url.url).toMatch(/^data:image\/jpeg;base64,/);
});

test("two assemblies give the same bytes and the same replayIdentity", async () => {
  const h = await setup();
  const prepare = () => prepareOpenRouterManualWarm({ chatId: h.chatId, message: { id: h.user.id, role: "user" }, profile: h.profile,
    route: { kind: "pin", wire: h.wire, endpoint: h.endpoint }, chatRuntime: h.runtime.chatRuntime, media: { hasVision: true, assetLoader: h.assetLoader } });
  const first = await prepare();
  const second = await prepare();
  if (!first || !("messagesBytes" in first) || !second || !("messagesBytes" in second)) throw new Error("Expected both warm candidates");
  expect(second.messagesBytes).toBe(first.messagesBytes);
  expect(second.replayIdentity).toBe(first.replayIdentity);
});

// ORR-108 — the preparation's named refusals: the warm runs no describe or transcribe step (owner
// ruling 2026-12-18), so the vision gate's two impossibilities each answer their reason instead of
// a bare `undefined`, and the page can say what to do next.
test("an image the model cannot take with no stored description refuses as image-not-described", async () => {
  const h = await setup();
  const refusal = await prepareOpenRouterManualWarm({ chatId: h.chatId, message: { id: h.user.id, role: "user" }, profile: h.profile,
    route: { kind: "pin", wire: h.wire, endpoint: h.endpoint }, chatRuntime: h.runtime.chatRuntime, media: { hasVision: false, assetLoader: h.assetLoader } });
  expect(refusal).toEqual({ notSentReason: "image-not-described" });
});

test("a voice note with no transcript refuses as voice-not-transcribed", async () => {
  const h = await setup();
  // A second user turn carries the voice note; the earlier image gets the earlier-message note
  // policy (hasVision false), so the untranscribed voice note is the only gate refusal here.
  await h.stores.messages.addMessage({ chatId: h.chatId, branchId: h.branchId, role: "user", authorType: "user", content: "Listen to this",
    attachmentsJson: JSON.stringify([{ id: "att-2", assetId: "asset-2", type: "audio", name: "note.webm", mimeType: "audio/webm", sizeBytes: 96 }]) });
  const refusal = await prepareOpenRouterManualWarm({ chatId: h.chatId, message: null, profile: h.profile,
    route: { kind: "pin", wire: h.wire, endpoint: h.endpoint }, chatRuntime: h.runtime.chatRuntime, media: { hasVision: false, assetLoader: h.assetLoader } });
  expect(refusal).toEqual({ notSentReason: "voice-not-transcribed" });
});

test("the generation's image body carries the serialized part shapes the allowlist reads", async () => {
  const h = await setup();
  const body = await generationBody(h);
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) throw new Error("Expected the captured messages");
  const tail = messages[messages.length - 1];
  if (!isRecord(tail) || tail.role !== "user" || !Array.isArray(tail.content)) throw new Error("Expected the multimodal user tail");
  expect(tail).toEqual({ role: "user", content: [
    { type: "text", text: "What is this?" },
    { type: "image_url", image_url: { url: expect.any(String) } },
  ] });
  const image = tail.content[1];
  if (!isRecord(image) || !isRecord(image.image_url) || typeof image.image_url.url !== "string") throw new Error("Expected the image part");
  expect(image.image_url.url).toMatch(/^data:image\/jpeg;base64,/);
});

test("a content-part shape outside the captured allowlist still refuses", () => {
  const base = { model: MODEL, messages: [{ role: "user", content: "hi" }], max_tokens: 1 };
  // The adapter's user-tail shape rides: an array whose every part is a text or an image part.
  expect(reusableWarmText({ ...base, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }, true)).toBe(true);
  expect(reusableWarmText({ ...base, messages: [{ role: "user", content: [
    { type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } }] }] }, true)).toBe(true);
  // Everything else the adapter does not produce refuses: a video or audio part shape, an extra
  // field on a part, an extra field inside image_url, a non-string url.
  expect(reusableWarmText({ ...base, messages: [{ role: "user", content: [
    { type: "video_url", video_url: { url: "data:video/webm;base64,AAAA" } }] }] }, true)).toBe(false);
  expect(reusableWarmText({ ...base, messages: [{ role: "user", content: [
    { type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }] }] }, true)).toBe(false);
  expect(reusableWarmText({ ...base, messages: [{ role: "user", content: [
    { type: "text", text: "hi", extra: 1 }] }] }, true)).toBe(false);
  expect(reusableWarmText({ ...base, messages: [{ role: "user", content: [
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", extra: 1 } }] }] }, true)).toBe(false);
  expect(reusableWarmText({ ...base, messages: [{ role: "user", content: [
    { type: "image_url", image_url: { url: 5 } }] }] }, true)).toBe(false);
  // A part-carrying message stays otherwise what it was: role and content alone.
  expect(reusableWarmText({ ...base, messages: [{ role: "user", content: [{ type: "text", text: "hi" }], new_future_field: {} }] }, true)).toBe(false);
});

test("the tools decision: the serializer's tool body is byte-stable across two assemblies", async () => {
  const h = await setup();
  const tools = prepareProviderTools({ lookup: tool({ description: "Lookup a fact",
    inputSchema: z.object({ q: z.string() }), execute: async ({ q }: { q: string }) => `answer to ${q}` }) });
  const conversation: ModelMessage[] = [
    { role: "user", content: "Question" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: { q: "TOOL_INPUT" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call-1", toolName: "lookup", output: { type: "json", value: { result: "TOOL_OUTPUT" } } }] },
    { role: "user", content: "Thanks" },
  ];
  const runOnce = async () => {
    const bodies: string[] = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = testFetch(async (_url, init) => {
      bodies.push(String(init?.body));
      return h.replyBody("tools-probe");
    });
    try {
      const model = resolveModel(h.profile, MODEL, COAUTHOR_TRANSPORT.chatCompletions, globalThis.fetch, undefined);
      await generateText({ model, messages: conversation, tools, allowSystemInMessages: true, maxRetries: 0, maxOutputTokens: 1 });
    } finally {
      globalThis.fetch = previousFetch;
    }
    if (bodies.length !== 1) throw new Error("Expected exactly one captured tool request");
    return bodies[0]!;
  };
  const first = await runOnce();
  const second = await runOnce();
  // The proof the tools decision rides: the same messagesBytes and the same settings, the tools
  // array and tool_choice included — nothing moves between assemblies.
  expect(first).toBe(second);
  const parsed: unknown = JSON.parse(first);
  if (!isRecord(parsed)) throw new Error("Expected a serialized chat request object");
  const request = parsed as Record<string, unknown> & { messages: unknown[] };
  const assistant = request.messages[1];
  const toolMessage = request.messages[2];
  if (!isRecord(assistant) || !isRecord(toolMessage)) throw new Error("Expected the tool conversation messages");
  expect(assistant).toEqual({ role: "assistant", content: null,
    tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: "{\"q\":\"TOOL_INPUT\"}" } }] });
  expect(toolMessage).toEqual({ role: "tool", tool_call_id: "call-1", content: "{\"result\":\"TOOL_OUTPUT\"}" });
  expect(request.tools).toEqual([{ type: "function", function: { name: "lookup", description: "Lookup a fact",
    parameters: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false } } }]);
  expect(request.tool_choice).toBe("auto");
  // The proof's acceptance: the byte-stable captured tool body passes the same guard both warm
  // lanes read, so a tool request rides the warm under it.
  expect(reusableWarmText(request, true)).toBe(true);
  // The settings the replay identity would hash: the tool fields ride inside them unchanged.
  const settings = warmRequestSettings(request);
  expect(settings.tools).toEqual(request.tools);
  expect(settings.tool_choice).toBe("auto");
});

test("the automatic replay's capture reads the same rule as the manual preparation", async () => {
  const h = await setup();
  const body = await generationBody(h);
  const prompt = await h.runtime.chatRuntime.assemblePromptPreview(h.chatId, { model: MODEL,
    contextBudget: effectiveContextBudget(h.profile.contextBudget, h.profile.tokenPadding), responseReserve: h.profile.maxTokens, readOnly: true });
  // One rule, two lanes: the capture lane accepts the generation's image conversation unchanged,
  // exactly as the manual preparation serialized it above.
  const candidate = prepareOpenRouterReplay({ profile: h.profile, model: MODEL, prompt }, body, h.wire);
  if (!candidate) throw new Error("Expected the capture lane to accept the image conversation");
  expect(candidate.messagesBytes).toBe(JSON.stringify(body.messages));
});
