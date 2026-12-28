import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { simulateReadableStream, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { setTokenCountFn } from "@vibe-tavern/prompt-pipeline";
import { createRuntimeStore } from "../src/runtime/session/session-runtime-store.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { createAiAssistantDeps } from "../src/domain/ai-assistant/ai-assistant-deps.js";
import { buildUserMessage, countAiAssistantTokens, streamAiAssistant, type StreamDeps } from "../src/domain/ai-assistant/ai-assistant-stream.js";
import { getModeConfig } from "../src/domain/ai-assistant/ai-assistant-modes.js";
import { createOllamaModel } from "../src/domain/providers/ollama-adapter.js";
import { makeBuiltPipelineContext } from "./insights-test-builders.js";
import { testFetch } from "./test-fetch-seam.js";
import { guardModelDiscovery } from "./model-discovery-guard.js";

guardModelDiscovery("ai-assistant.test");

async function deps(overrides: Partial<StreamDeps> = {}): Promise<StreamDeps> {
  const base: Omit<StreamDeps, "db"> = {
    getCharacterById: async () => null,
    getPersonaById: async () => null,
    getLoreEntryById: async () => null,
    // The agent-suite LanguageModel stub (agent-core-characterization and 6
    // siblings): resolveModel is only invoked on streaming paths, which these
    // tests either override with a MockLanguageModelV4 or never reach.
    resolveModel: () => ({}) as LanguageModel,
    getProviderProfile: async () => ({ id: "profile_1", providerPreset: "openai", endpoint: "", apiKey: "key", defaultModel: "model_1", contextBudget: null, maxTokens: 2000, proxyMode: "inherit", proxyId: null }),
    getEffectiveProviderProfile: async () => ({ id: "profile_1", providerPreset: "openai", endpoint: "", apiKey: "key", defaultModel: "model_1", contextBudget: null, maxTokens: 2000, proxyMode: "inherit", proxyId: null }),
    getPresetPromptData: async () => ({ aiAssistantPrompts: { chat_impersonate: "Impersonate the character.", md_import: "Import this markdown." }, scriptAiSystemPrompt: null }),
    // The stream reads `built.context` only (ai-assistant-stream.ts:171) —
    // the rest of BuiltPipelineContext is inert defaults (the shared
    // insights-test-builders completion).
    buildChatImpersonationPipelineContext: async (input) =>
      makeBuiltPipelineContext({
        identity: { chatId: input.chatId },
        character: { id: "", name: "", description: "" },
        persona: null,
        lore: [],
        chat: { recentMessages: [] },
      }),
    getMessageEditorChat: async () => null,
    getMessageEditorMessages: async () => [],
    getMessageEditorVariantsByBranch: async () => new Map(),
    buildMessageEditorPipelineContext: async () => { throw new Error("message editor context is not configured"); },
  };
  // SP-4: prompt resolution now uses service-prompt profiles (db). Seed an
  // in-memory db with the same short prompts the old preset mock provided so
  // token-count expectations stay stable.
  let db: import("@vibe-tavern/db").AppDb;
  if ((overrides as { db?: import("@vibe-tavern/db").AppDb }).db) {
    db = (overrides as { db: import("@vibe-tavern/db").AppDb }).db;
  } else {
    const { createDb } = await import("@vibe-tavern/db");
    const { ServicePromptProfileStore, UiSettingsStore } = await import("@vibe-tavern/db");
    db = await createDb(":memory:");
    const ps = new ServicePromptProfileStore(db);
    const ui = new UiSettingsStore(db);
    await ps.ensureDefaultServicePromptProfile();
    const p = await ps.createServicePromptProfile({
      name: "TestAssistant",
      overrides: { chat_impersonate: "Impersonate the character.", md_import: "Import this markdown." },
    });
    await ui.update({ activeServicePromptProfileId: p.id });
  }
  return { db, ...base, ...overrides, db } as StreamDeps;
}

function mockModel(parts: LanguageModelV4StreamPart[]): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doStream: {
      stream: simulateReadableStream({ chunks: parts }),
    },
  });
}

const finishPart: LanguageModelV4StreamPart = {
  type: "finish",
  finishReason: { unified: "stop", raw: "stop" },
  usage: {
    inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  },
};

describe("AI assistant fullStream reasoning", () => {
  beforeEach(() => setTokenCountFn((text) => text.length));
  afterEach(() => setTokenCountFn(() => 0));

  it("forwards native reasoning separately and still splits inline think tags", async () => {
    const model = mockModel([
      { type: "stream-start", warnings: [] },
      { type: "reasoning-start", id: "reasoning-1" },
      { type: "reasoning-delta", id: "reasoning-1", delta: "native thought" },
      { type: "reasoning-end", id: "reasoning-1" },
      { type: "text-start", id: "text-1" },
      { type: "text-delta", id: "text-1", delta: "before <think>inline thought</think> answer" },
      { type: "text-end", id: "text-1" },
      finishPart,
    ]);
    const chunks = [];
    for await (const chunk of streamAiAssistant(
      { mode: "lore_entry", instruction: "Write an entry", providerProfileId: "profile_1", enabledLayers: [] },
      await deps({ resolveModel: () => model }),
    )) chunks.push(chunk);

    expect(chunks).toContainEqual({ type: "reasoning", text: "native thought" });
    expect(chunks).toContainEqual({ type: "reasoning", text: "inline thought" });
    expect(chunks).toContainEqual({ type: "text", text: "before " });
    expect(chunks).toContainEqual({ type: "text", text: " answer" });
  });

  it("parses md_import JSON from answer text, not native reasoning", async () => {
    const model = mockModel([
      { type: "stream-start", warnings: [] },
      { type: "reasoning-start", id: "reasoning-1" },
      { type: "reasoning-delta", id: "reasoning-1", delta: '{"name":"Reasoning must not parse"}' },
      { type: "reasoning-end", id: "reasoning-1" },
      { type: "text-start", id: "text-1" },
      { type: "text-delta", id: "text-1", delta: '{"name":"Answer"}' },
      { type: "text-end", id: "text-1" },
      finishPart,
    ]);
    const chunks = [];
    for await (const chunk of streamAiAssistant(
      { mode: "md_import", instruction: "Import this card", existingContent: "", providerProfileId: "profile_1", enabledLayers: [] },
      await deps({ resolveModel: () => model }),
    )) chunks.push(chunk);

    expect(chunks).toContainEqual({ type: "reasoning", text: '{"name":"Reasoning must not parse"}' });
    expect(chunks).toContainEqual({ type: "partial_json", json: expect.objectContaining({ name: "Answer" }) });
  });
  it("keeps native reasoning out of lore_keys answer text", async () => {
    const model = mockModel([
      { type: "stream-start", warnings: [] },
      { type: "reasoning-start", id: "reasoning-1" },
      { type: "reasoning-delta", id: "reasoning-1", delta: '{"keys":["private"]}' },
      { type: "reasoning-end", id: "reasoning-1" },
      { type: "text-start", id: "text-1" },
      { type: "text-delta", id: "text-1", delta: '{"keys":["answer"]}' },
      { type: "text-end", id: "text-1" },
      finishPart,
    ]);
    const chunks = [];
    for await (const chunk of streamAiAssistant(
      { mode: "lore_keys", instruction: "Generate keys", existingContent: "Entry", providerProfileId: "profile_1", enabledLayers: [] },
      await deps({ resolveModel: () => model }),
    )) chunks.push(chunk);

    expect(chunks).toContainEqual({ type: "text", text: '{"keys":["answer"]}' });
    expect(chunks.some((chunk) => chunk.type === "reasoning")).toBe(false);
  });

  it("emits SDK fullStream errors as assistant error chunks", async () => {
    const model = mockModel([
      { type: "stream-start", warnings: [] },
      { type: "error", error: new Error("provider failure") },
    ]);
    const chunks = [];
    for await (const chunk of streamAiAssistant(
      { mode: "lore_entry", instruction: "Write an entry", providerProfileId: "profile_1", enabledLayers: [] },
      await deps({ resolveModel: () => model }),
    )) chunks.push(chunk);

    expect(chunks).toContainEqual({ type: "error", error: "provider failure" });
  });

});

async function createMessageEditorRuntime() {
  const tempDir = resolve(tmpdir(), `vt-message-editor-${crypto.randomUUID().slice(0, 8)}`);
  await mkdir(resolve(tempDir, "data"), { recursive: true });
  const stores = await createRuntimeStore(resolve(tempDir, "data"));
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
  const created = await runtime.character.createFromScratch({ name: "Editor Probe", description: "test character", firstMessage: "greeting-marker" });
  const globalPreset = await stores.presets.create({ name: "Global assistant prompts", aiAssistantPrompts: JSON.stringify({ message_edit: "<global-message-editor-policy/>" }) });
  const chatPreset = await stores.presets.create({ name: "Chat assistant prompts", aiAssistantPrompts: JSON.stringify({ message_edit: "<chat-message-editor-policy/>" }) });
  await stores.uiSettings.update({ activePromptPresetId: globalPreset.id });
  await stores.chats.setPromptPreset(created.activeChatId, chatPreset.id);
  // SP-4: assistant prompts now come from service-prompt profiles, not preset JSON.
  // Seed a service profile so the message-editor prompt is deterministic for the trace test.
  const { ServicePromptProfileStore, UiSettingsStore } = await import("@vibe-tavern/db");
  const spStore = new ServicePromptProfileStore(stores.db);
  const uiStore2 = new UiSettingsStore(stores.db);
  await spStore.ensureDefaultServicePromptProfile();
  const svcProfile = await spStore.createServicePromptProfile({ name: "Editor Service", overrides: { message_edit: "<chat-message-editor-policy/>" } });
  await uiStore2.update({ activeServicePromptProfileId: svcProfile.id });
  const profile = await stores.providers.create({ name: "Message editor profile", providerPreset: "ollama", endpoint: "http://ai-assistant.test", defaultModel: "base-model", contextBudget: 9000, maxTokens: 1000, bindPerModel: true });
  await stores.providers.upsertModelSettings(profile.id, "editor-model", { contextBudget: 600, maxTokens: 17 });
  await stores.providers.saveCachedModels(profile.id, ["base-model", "editor-model"].map((modelSlug) => ({
    modelSlug, modelName: modelSlug, capabilities: { vision: false },
  })));
  const chat = await stores.chats.getById(created.activeChatId);
  if (!chat) throw new Error("Test chat was not created.");
  const cleanup = async () => {
    // Windows briefly holds the SQLite WAL handles after the runtime drops
    // them, so `rm` can race with EBUSY/EPERM. The temp dir is disposable (the
    // OS reaps it); a locked-dir error here must not fail the assertions that
    // already ran in the test body above.
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!(typeof code === "string" && ["EBUSY", "EPERM", "ENOTEMPTY"].includes(code))) throw err;
    }
  };
  return { runtime, stores, chat, profile, chatPreset, cleanup };
}


describe("AI assistant stream abort", () => {
  beforeEach(() => setTokenCountFn((text) => text.length));
  afterEach(() => setTokenCountFn(() => 0));

  /** NDJSON body whose lines arrive one per `delayMs` — aborts must stop the
   *  consumer mid-stream instead of draining all lines. Enqueueing into a
   *  cancelled stream throws; that is the normal shutdown path, not an error. */
  function slowNdjson(lines: string[], delayMs: number): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    let index = 0;
    return new ReadableStream({
      async pull(controller) {
        if (index >= lines.length) {
          controller.close();
          return;
        }
        await Bun.sleep(delayMs);
        try {
          controller.enqueue(encoder.encode(lines[index++]));
        } catch {
          // Stream cancelled by the consumer — stop producing.
        }
      },
    });
  }

  function contentLines(count: number): string[] {
    const lines = Array.from({ length: count }, (_, i) => `${JSON.stringify({ message: { role: "assistant", content: `part-${i} ` }, done: false })}\n`);
    lines.push(`${JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop" })}\n`);
    return lines;
  }

  async function stubFetchRecordingSignal(lines: string[], delayMs: number): Promise<{ signal: () => AbortSignal | null | undefined; restore: () => void }> {
    let recorded: AbortSignal | null | undefined;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = testFetch(async (_input: unknown, init?: RequestInit) => {
      recorded = init?.signal ?? null;
      return new Response(slowNdjson(lines, delayMs), { headers: { "Content-Type": "application/x-ndjson" } });
    });
    return { signal: () => recorded, restore: () => { globalThis.fetch = originalFetch; } };
  }

  it("threads the caller's signal into the provider fetch and stops the md_import stream quietly on abort", async () => {
    const LINES = 8;
    const recorder = await stubFetchRecordingSignal(contentLines(LINES), 15);
    const controller = new AbortController();
    let textChunks = 0;
    const chunks: string[] = [];
    try {
      const request = {
        mode: "md_import" as const, instruction: "Import this card.", existingContent: "# Imported card", providerProfileId: "profile_1", enabledLayers: ["character_base"],
      };
      for await (const chunk of streamAiAssistant(request, await deps({ resolveModel: (_profile, model) => createOllamaModel({ baseURL: "http://ai-assistant.test", modelId: model }) }), controller.signal)) {
        chunks.push(chunk.type);
        if (chunk.type === "text") {
          textChunks++;
          if (textChunks === 1) controller.abort();
        }
      }
    } finally {
      recorder.restore();
    }
    expect(recorder.signal()).toBeDefined();
    expect(recorder.signal()?.aborted).toBe(true);
    expect(chunks).not.toContain("error");
    expect(textChunks).toBeLessThan(LINES);
  });

  it("stops the normal streaming branch quietly on abort (no error chunk)", async () => {
    const LINES = 8;
    const recorder = await stubFetchRecordingSignal(contentLines(LINES), 15);
    const controller = new AbortController();
    let textChunks = 0;
    const chunks: string[] = [];
    try {
      const request = {
        mode: "chat_impersonate" as const, instruction: "Continue.", providerProfileId: "profile_1", enabledLayers: [], chatId: "chat_1",
      };
      for await (const chunk of streamAiAssistant(request, await deps({ resolveModel: (_profile, model) => createOllamaModel({ baseURL: "http://ai-assistant.test", modelId: model }) }), controller.signal)) {
        chunks.push(chunk.type);
        if (chunk.type === "text") {
          textChunks++;
          if (textChunks === 1) controller.abort();
        }
      }
    } finally {
      recorder.restore();
    }
    expect(recorder.signal()?.aborted).toBe(true);
    expect(chunks).not.toContain("error");
    expect(textChunks).toBeLessThan(LINES);
  });
});

describe("AI assistant stream prompt preparation", () => {
  beforeEach(() => setTokenCountFn((text) => text.length));
  afterEach(() => setTokenCountFn(() => 0));

  it("threads lore-key entry content and existing key sets into the generator request", () => {
    const message = buildUserMessage({
      mode: "lore_keys",
      instruction: "",
      existingContent: "The Crown of Veyra belongs to the royal archive.",
      providerProfileId: "profile_1",
      enabledLayers: [],
      existingKeys: ["Crown of Veyra"],
      existingSecondaryKeys: ["royal archive"],
      logic: "and_any",
    }, getModeConfig("lore_keys"));
    expect(message).toContain("The Crown of Veyra belongs to the royal archive.");
    expect(message).toContain('Existing primary keys (do NOT duplicate): ["Crown of Veyra"]');
    expect(message).toContain('Existing secondary keys (do NOT duplicate): ["royal archive"]');
  });

  it("builds the impersonation context through the dry full-RP pipeline", async () => {
    const calls: Array<{ chatId: string; contextBudget: number | null; responseReserve: number; recentMessageLimit: number; quietPrompt?: string }> = [];
    const result = await countAiAssistantTokens({
      mode: "chat_impersonate", instruction: "Continue.", providerProfileId: "profile_1", enabledLayers: [], chatId: "chat_1", recentMessageCount: 7, draftText: "draft-only-key",
    }, await deps({ buildChatImpersonationPipelineContext: async (input) => {
      calls.push(input);
      return makeBuiltPipelineContext({
        identity: { chatId: input.chatId },
        character: { id: "", name: "", description: "" },
        persona: null,
        lore: [],
        chat: { recentMessages: [{ id: "msg_1", role: "user", content: "Hello" }, { id: "msg_2", role: "assistant", content: "Hi" }] },
      });
    } }));
    expect(calls).toEqual([{
      chatId: "chat_1",
      model: "model_1",
      contextBudget: null,
      responseReserve: 2000,
      recentMessageLimit: 7,
      quietPrompt: "draft-only-key",
    }]);
    expect(result).toMatchObject({ model: "model_1", layerCount: 3, messageCount: 3, activatedLoreCount: 0 });
    expect(result.tokens).toBeGreaterThan(0);
  });

  it("activates lore from an impersonation draft without mutating timed state", async () => {
    const fixture = await createMessageEditorRuntime();
    try {
      const lorebook = await fixture.stores.lorebooks.createLorebook({
        name: "Draft lore",
        scopeType: "entity",
      });
      await fixture.stores.lorebooks.addLink(lorebook.id, "character", fixture.chat.characterId);
      const entry = await fixture.stores.lorebooks.createEntry(lorebook.id, {
        title: "Draft key",
        content: "Draft lore content",
        keys: ["draft-only-key"],
        stickyWindow: 3,
      });
      const before = JSON.stringify((await fixture.stores.chats.getBranch(fixture.chat.activeBranchId))?.loreActivationState);
      const result = await countAiAssistantTokens({
        mode: "chat_impersonate",
        instruction: "Continue.",
        providerProfileId: fixture.profile.id,
        model: "editor-model",
        enabledLayers: [],
        chatId: fixture.chat.id,
        draftText: "draft-only-key",
      }, createAiAssistantDeps(fixture.stores, fixture.runtime));

      expect(result.activatedLoreCount).toBe(1);
      expect(JSON.stringify((await fixture.stores.chats.getBranch(fixture.chat.activeBranchId))?.loreActivationState)).toBe(before);
      expect(entry.id).toBeTruthy();
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps md_import as a direct two-message path with no resolved context", async () => {
    let resolvedContext = false;
    const result = await countAiAssistantTokens({
      mode: "md_import", instruction: "Ignored when content exists.", existingContent: "# Imported card", providerProfileId: "profile_1", enabledLayers: ["character_base", "lore"],
    }, await deps({ getCharacterById: async () => { resolvedContext = true; return null; } }));
    expect(resolvedContext).toBeFalse();
    expect(result).toEqual({ tokens: 36, model: "model_1", layerCount: 2, messageCount: 2, activatedLoreCount: 0 });
  });

  it("builds canonical pre-target editor candidates without persistence", async () => {
    const fixture = await createMessageEditorRuntime();
    try {
      const before = await fixture.stores.messages.addMessage({ chatId: fixture.chat.id, branchId: fixture.chat.activeBranchId, role: "user", authorType: "user", content: "pre-target-marker" });
      const target = await fixture.stores.messages.addMessage({ chatId: fixture.chat.id, branchId: fixture.chat.activeBranchId, role: "assistant", authorType: "assistant", content: "selected-swipe-marker", variants: ["canonical-source-marker", "selected-swipe-marker"], selectedVariantIndex: 1 });
      await fixture.stores.messages.addMessage({ chatId: fixture.chat.id, branchId: fixture.chat.activeBranchId, role: "user", authorType: "user", content: "future-marker" });
      const source = await fixture.stores.messages.addVariant(target.id, "canonical-source-marker", undefined, undefined, undefined, "source-c");
      const selectedSource = await fixture.stores.messages.addVariant(target.id, "selected-swipe-marker");
      const targetVariants = await fixture.stores.messages.getVariants(target.id);
      expect(targetVariants.find((variant) => variant.id === source.id)?.isSelected).toBe(false);
      expect(targetVariants.find((variant) => variant.id === selectedSource.id)?.isSelected).toBe(true);

      const baseDeps = createAiAssistantDeps(fixture.stores, fixture.runtime);
      const pipelineInputs: Array<{ throughMessageId: string; excludeMessageIds: string[]; contextBudget: number | null; responseReserve: number }> = [];
      const streamedTokenEstimates: number[] = [];
      const runtimeDeps: StreamDeps = {
        ...baseDeps,
        resolveModel: (_profile, model) => createOllamaModel({ baseURL: "http://ai-assistant.test", modelId: model }),
        buildMessageEditorPipelineContext: async (input) => {
          pipelineInputs.push({ throughMessageId: input.throughMessageId, excludeMessageIds: input.excludeMessageIds, contextBudget: input.contextBudget, responseReserve: input.responseReserve });
          return baseDeps.buildMessageEditorPipelineContext(input);
        },
        logDebug: (event, data) => {
          if (event === "api.ai-assistant.assembly-complete" && typeof data.totalTokenEstimate === "number") streamedTokenEstimates.push(data.totalTokenEstimate);
        },
      };
      const request = {
        mode: "message_edit" as const, instruction: "revise the selected source", existingContent: "untrusted-client-source-marker", providerProfileId: fixture.profile.id, model: "editor-model", enabledLayers: [], chatId: fixture.chat.id, targetMessageId: target.id, sourceVariantIds: [source.id],
      };
      const messageIdsBefore = (await fixture.stores.messages.getMessages(fixture.chat.activeBranchId)).map((message) => message.id);
      const variantIdsBefore = [...(await fixture.stores.messages.getVariantsByBranch(fixture.chat.activeBranchId)).values()].flat().map((variant) => variant.id);
      const traceIdsBefore = (await fixture.stores.traces.getTracesByChat(fixture.chat.id)).map((trace) => trace.id);
      const preview = await countAiAssistantTokens(request, runtimeDeps);
      const mergeRequest = { ...request, mode: "message_merge" as const, sourceVariantIds: [source.id, selectedSource.id] };
      const mergePreview = await countAiAssistantTokens(mergeRequest, runtimeDeps);
      const annotateRequest = { ...request, mode: "message_tts_annotate" as const, instruction: "", existingContent: undefined };
      const annotatePreview = await countAiAssistantTokens(annotateRequest, runtimeDeps);
      expect(preview.model).toBe("editor-model");
      expect(mergePreview.model).toBe("editor-model");
      expect(annotatePreview.model).toBe("editor-model");
      const expectedPipelineInput = { throughMessageId: target.id, excludeMessageIds: [target.id], contextBudget: 600, responseReserve: 17 };
      expect(pipelineInputs).toEqual([expectedPipelineInput, expectedPipelineInput]);

      const originalFetch = globalThis.fetch;
      const serializedModelRequests: string[] = [];
      globalThis.fetch = testFetch(async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname === "ai-assistant.test" && url.pathname.endsWith("/models")) {
          return originalFetch(input, init);
        }
        serializedModelRequests.push(await new Request(input, init).text());
        return new Response(`${JSON.stringify({ message: { role: "assistant", content: "candidate-only" }, done: false })}\n${JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop" })}\n`, { headers: { "Content-Type": "application/x-ndjson" } });
      });
      try {
        const editChunks = [];
        for await (const chunk of streamAiAssistant(request, runtimeDeps)) editChunks.push(chunk);
        const mergeChunks = [];
        for await (const chunk of streamAiAssistant(mergeRequest, runtimeDeps)) mergeChunks.push(chunk);
        const annotateChunks = [];
        for await (const chunk of streamAiAssistant(annotateRequest, runtimeDeps)) annotateChunks.push(chunk);
        for (const chunks of [editChunks, mergeChunks]) {
          expect(chunks).toContainEqual({ type: "text", text: "candidate-only" });
          expect(chunks).toContainEqual({ type: "done", modelId: "editor-model", promptPresetId: fixture.chatPreset.id, finishReason: "stop" });
        }
        expect(annotateChunks).toContainEqual({ type: "text", text: "candidate-only" });
        expect(annotateChunks).toContainEqual({ type: "done" });
      } finally {
        globalThis.fetch = originalFetch;
      }

      expect(streamedTokenEstimates).toEqual([preview.tokens, mergePreview.tokens, annotatePreview.tokens, preview.tokens, mergePreview.tokens, annotatePreview.tokens]);
      const [editPayload, mergePayload, annotatePayload] = serializedModelRequests;
      if (!editPayload || !mergePayload || !annotatePayload) throw new Error("Message editor streams did not reach the provider.");
      expect(editPayload).toContain("<chat-message-editor-policy/>");
      expect(editPayload).not.toContain("<global-message-editor-policy/>");
      expect(JSON.parse(editPayload).model).toBe("editor-model");
      expect(JSON.parse(mergePayload).model).toBe("editor-model");
      expect(JSON.parse(annotatePayload).model).toBe("editor-model");
      expect(editPayload).toContain("source-c");
      expect(editPayload).toContain("canonical-source-marker");
      expect(editPayload).not.toContain("untrusted-client-source-marker");
      expect(editPayload).toContain("pre-target-marker");
      expect(editPayload).not.toContain("selected-swipe-marker");
      expect(editPayload).not.toContain("future-marker");
      expect(editPayload.indexOf("pre-target-marker")).toBeLessThan(editPayload.indexOf("<message-editor-instruction>"));
      expect(mergePayload).toContain("canonical-source-marker");
      expect(mergePayload).toContain("selected-swipe-marker");
      expect((await fixture.stores.messages.getMessages(fixture.chat.activeBranchId)).map((message) => message.id)).toEqual(messageIdsBefore);
      expect([...(await fixture.stores.messages.getVariantsByBranch(fixture.chat.activeBranchId)).values()].flat().map((variant) => variant.id)).toEqual(variantIdsBefore);
      expect((await fixture.stores.traces.getTracesByChat(fixture.chat.id)).map((trace) => trace.id)).toEqual(traceIdsBefore);
      expect(before.id).toBeTruthy();
    } finally {
      await fixture.cleanup();
    }
  });

  it("threads recentMessageCount into the message-editor pipeline context as recentMessageLimit", async () => {
    const fixture = await createMessageEditorRuntime();
    try {
      const target = await fixture.stores.messages.addMessage({ chatId: fixture.chat.id, branchId: fixture.chat.activeBranchId, role: "assistant", authorType: "assistant", content: "swipe-marker", variants: ["source-marker"], selectedVariantIndex: 0 });
      const [source] = await fixture.stores.messages.getVariants(target.id);
      if (!source) throw new Error("Source variant was not created.");

      const baseDeps = createAiAssistantDeps(fixture.stores, fixture.runtime);
      const pipelineInputs: Array<{ recentMessageLimit?: number }> = [];
      const runtimeDeps: StreamDeps = {
        ...baseDeps,
        resolveModel: (_profile, model) => createOllamaModel({ baseURL: "http://ai-assistant.test", modelId: model }),
        buildMessageEditorPipelineContext: async (input) => {
          pipelineInputs.push({ recentMessageLimit: input.recentMessageLimit });
          return baseDeps.buildMessageEditorPipelineContext(input);
        },
      };
      const request = {
        mode: "message_edit" as const, instruction: "revise the selected source", providerProfileId: fixture.profile.id, model: "editor-model",
        enabledLayers: [], chatId: fixture.chat.id, targetMessageId: target.id, sourceVariantIds: [source.id],
        recentMessageCount: 5,
      };
      await countAiAssistantTokens(request, runtimeDeps);
      expect(pipelineInputs).toEqual([{ recentMessageLimit: 5 }]);
    } finally {
      await fixture.cleanup();
    }
  });

  it("honors maxOutputTokens for message-editor streams (surfaced as num_predict in the provider body)", async () => {
    const fixture = await createMessageEditorRuntime();
    try {
      const target = await fixture.stores.messages.addMessage({ chatId: fixture.chat.id, branchId: fixture.chat.activeBranchId, role: "assistant", authorType: "assistant", content: "swipe-marker", variants: ["source-marker"], selectedVariantIndex: 0 });
      const [source] = await fixture.stores.messages.getVariants(target.id);
      if (!source) throw new Error("Source variant was not created.");

      const baseDeps = createAiAssistantDeps(fixture.stores, fixture.runtime);
      const runtimeDeps: StreamDeps = {
        ...baseDeps,
        resolveModel: (_profile, model) => createOllamaModel({ baseURL: "http://ai-assistant.test", modelId: model }),
      };
      const bodies: string[] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = testFetch(async (input, init) => {
        bodies.push(await new Request(input, init).text());
        return new Response(`${JSON.stringify({ message: { role: "assistant", content: "candidate-only" }, done: false })}\n${JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop" })}\n`, { headers: { "Content-Type": "application/x-ndjson" } });
      });
      try {
        const baseRequest = {
          mode: "message_edit" as const, instruction: "revise the selected source", providerProfileId: fixture.profile.id, model: "editor-model",
          enabledLayers: [], chatId: fixture.chat.id, targetMessageId: target.id, sourceVariantIds: [source.id],
        };
        const withCap: typeof baseRequest & { maxOutputTokens: number } = { ...baseRequest, maxOutputTokens: 500 };
        for await (const chunk of streamAiAssistant(withCap, runtimeDeps)) void chunk;
        for await (const chunk of streamAiAssistant(baseRequest, runtimeDeps)) void chunk;
      } finally {
        globalThis.fetch = originalFetch;
      }
      expect(bodies.length).toBe(2);
      expect(bodies[0]).toContain("num_predict");   // maxOutputTokens honored when sent
      expect(bodies[1]).not.toContain("num_predict"); // omitted (undefined) when not sent
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects noncanonical message editor targets and sources", async () => {
    const fixture = await createMessageEditorRuntime();
    try {
      const userTarget = await fixture.stores.messages.addMessage({ chatId: fixture.chat.id, branchId: fixture.chat.activeBranchId, role: "user", authorType: "user", content: "user-target-marker" });
      const target = await fixture.stores.messages.addMessage({ chatId: fixture.chat.id, branchId: fixture.chat.activeBranchId, role: "assistant", authorType: "assistant", content: "assistant-target-marker", variants: ["assistant-target-marker", "deleted-source-marker", "valid-source-marker"] });
      const other = await fixture.stores.messages.addMessage({ chatId: fixture.chat.id, branchId: fixture.chat.activeBranchId, role: "assistant", authorType: "assistant", content: "wrong-message-marker" });
      const variants = await fixture.stores.messages.getVariants(target.id);
      const deletedSource = variants.find((variant) => variant.content === "deleted-source-marker");
      const validSource = variants.find((variant) => variant.content === "valid-source-marker");
      const wrongSource = (await fixture.stores.messages.getVariants(other.id))[0];
      const userSource = (await fixture.stores.messages.getVariants(userTarget.id))[0];
      if (!deletedSource || !validSource || !wrongSource || !userSource) throw new Error("Invalid-source test variants were not created.");
      await fixture.stores.messages.deleteVariant(target.id, deletedSource.variantIndex);
      const inactiveBranch = await fixture.stores.chats.forkBranch(fixture.chat.id, target.id, "inactive editor branch");
      const inactiveTarget = (await fixture.stores.messages.getMessages(inactiveBranch.id)).find((message) => message.content === "assistant-target-marker");
      if (!inactiveTarget) throw new Error("Inactive-branch target was not created.");

      const cases = [
        { targetMessageId: target.id, sourceVariantIds: ["mvar_missing"], error: "Message editor source variant" },
        { targetMessageId: target.id, sourceVariantIds: [deletedSource.id], error: "Message editor source variant" },
        { targetMessageId: target.id, sourceVariantIds: [wrongSource.id], error: "Message editor source variant" },
        { targetMessageId: userTarget.id, sourceVariantIds: [userSource.id], error: "assistant" },
        { targetMessageId: inactiveTarget.id, sourceVariantIds: [validSource.id], error: "active branch" },
      ];
      const runtimeDeps = createAiAssistantDeps(fixture.stores, fixture.runtime);
      for (const testCase of cases) {
        await expect(countAiAssistantTokens({
          mode: "message_edit", instruction: "validate canonical source", providerProfileId: fixture.profile.id, model: "editor-model", enabledLayers: [], chatId: fixture.chat.id, targetMessageId: testCase.targetMessageId, sourceVariantIds: testCase.sourceVariantIds,
        }, runtimeDeps)).rejects.toThrow(testCase.error);
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps an edited message editable: editMessage does not flip state, so the editor reopens (regression: editor unusable after first Apply)", async () => {
    // Regression: MessageStore.editMessage used to flip `state` to 'edited',
    // and the editor target check rejected anything but 'complete' — so the
    // editor could only ever run once per message. The store no longer writes
    // 'edited' (a content edit leaves the committed state untouched), so a
    // second invocation must succeed.
    const fixture = await createMessageEditorRuntime();
    try {
      const target = await fixture.stores.messages.addMessage({ chatId: fixture.chat.id, branchId: fixture.chat.activeBranchId, role: "assistant", authorType: "assistant", content: "pre-edit-marker", variants: ["pre-edit-marker"] });
      const [source] = await fixture.stores.messages.getVariants(target.id);
      if (!source) throw new Error("Source variant was not created.");
      // Simulate a prior Apply / manual edit.
      await fixture.stores.messages.editMessage(target.id, "post-edit-marker", source.id);
      const refreshed = await fixture.stores.messages.getMessages(fixture.chat.activeBranchId);
      expect(refreshed.find((message) => message.id === target.id)?.state).toBe("complete");

      const runtimeDeps = createAiAssistantDeps(fixture.stores, fixture.runtime);
      // A second editor invocation on the same message must NOT throw
      // "committed assistant messages".
      await expect(countAiAssistantTokens({
        mode: "message_edit", instruction: "revise again", providerProfileId: fixture.profile.id, model: "editor-model", enabledLayers: [], chatId: fixture.chat.id, targetMessageId: target.id, sourceVariantIds: [source.id],
      }, runtimeDeps)).resolves.toEqual(expect.any(Object));
    } finally {
      await fixture.cleanup();
    }
  });
});
