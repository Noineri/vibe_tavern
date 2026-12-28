// L1: temporary paths are derived; fetch, viewport, stores, and token counter are restored;
// waits observe settled requests or UI states; each fixture owns a separate data root;
// real routes, database, UI, and provider adapter are exercised without network access.
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Window as HappyWindow } from "happy-dom";
import { EventBus, brandId, type ChatBranchId, type ChatId, type MessageId, type MessageVariantId } from "@vibe-tavern/domain";
import { setTokenCountFn } from "@vibe-tavern/prompt-pipeline";
import { closeAllDbs } from "@vibe-tavern/db";
import { Hono } from "hono";
import { toast } from "sonner";
import { wireMessage, wireProviderProfile, wireVariant } from "./wire-fixtures.js";
import { guardModelDiscovery } from "../../../services/api/test/model-discovery-guard.js";
import { createRuntimeStore } from "../../../services/api/src/runtime/session/session-runtime-store.js";
import { SessionRuntime } from "../../../services/api/src/runtime/session/session-runtime.js";
import { createAiAssistantDeps } from "../../../services/api/src/domain/ai-assistant/ai-assistant-deps.js";
import { countAiAssistantTokens, streamAiAssistant } from "../../../services/api/src/domain/ai-assistant/ai-assistant-stream.js";
import { createAiAssistantFeature } from "../../../services/api/src/domain/ai-assistant/ai-assistant-feature.js";
import { AiAssistantAdapter } from "../../../services/api/src/api/adapters/ai-assistant-adapter.js";
import { SettingsAdapter } from "../../../services/api/src/api/adapters/settings-adapter.js";
import { createSettingsRoutes } from "../../../services/api/src/api/routes/settings.js";
import { createOllamaModel } from "../../../services/api/src/domain/providers/ollama-adapter.js";
import { PromptAssemblyService } from "../../../services/api/src/domain/prompt/prompt-assembly-service.js";
import { StaticPromptResolver } from "../../../services/api/src/domain/prompt/prompt-resolver.js";
import { RegexHookService } from "../../../services/api/src/domain/regex/regex-hook-service.js";
import { CopilotProfileResolver } from "../../../services/api/src/domain/interactive/copilot/copilot-profile-resolver.js";
import { streamSidechatTurn, type SidechatStreamDeps } from "../../../services/api/src/domain/sidechat/sidechat-stream.js";

const nativeStreams = { ReadableStream: globalThis.ReadableStream, WritableStream: globalThis.WritableStream, TransformStream: globalThis.TransformStream, Response: globalThis.Response };
const { useDomEnv } = await import("./dom-env.js");
useDomEnv();
const domStreams = { ReadableStream: globalThis.ReadableStream, WritableStream: globalThis.WritableStream, TransformStream: globalThis.TransformStream, Response: globalThis.Response };
guardModelDiscovery("editor-fixture.test");
const { act, fireEvent, render, waitFor } = await import("@testing-library/react");
const { MessageAiEditorModal } = await import("../src/components/chat/MessageAiEditorModal.js");
const { TooltipProvider } = await import("../src/components/shared/Tooltip.js");
const { useMessageAiEditorStore } = await import("../src/stores/message-ai-editor-store.js");
const { getPendingMessageEditorSelection } = await import("../src/components/shared/ai-assistant/message-editor-selection-persistence.js");
const { useSnapshotStore } = await import("../src/stores/snapshot-store.js");
const { useProviderDataStore } = await import("../src/stores/provider-data-store.js");
const { fetchBootstrapAction, patchAgentKindSettingsAction, useBootstrapStore } = await import("../src/stores/api-actions/bootstrap-actions.js");
const originalFetch = globalThis.fetch;
const originalBootstrap = useBootstrapStore.getState();
const originalSnapshot = useSnapshotStore.getState();
const originalProviders = useProviderDataStore.getState();
const originalEditor = useMessageAiEditorStore.getState();
const browser = window as unknown as HappyWindow;
const originalWidth = window.innerWidth;

beforeEach(() => { Object.assign(globalThis, nativeStreams); });
afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.assign(globalThis, domStreams);
  browser.happyDOM.setWindowSize({ width: originalWidth });
  useBootstrapStore.setState(originalBootstrap, true);
  useSnapshotStore.setState(originalSnapshot, true);
  useProviderDataStore.setState(originalProviders, true);
  useMessageAiEditorStore.setState(originalEditor, true);
  setTokenCountFn(() => 0);
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  Object.assign(globalThis, domStreams);
  browser.happyDOM.setWindowSize({ width: originalWidth });
  setTokenCountFn(() => 0);
  await closeAllDbs();
});

test("one persisted editor selection survives Sidechat, reload, mobile, and reaches both providers", async () => {
  setTokenCountFn((value) => value.length);
  const dataRoot = await mkdtemp(join(tmpdir(), "vt-editor-identity-"));
  const stores = await createRuntimeStore(dataRoot);
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
  const created = await runtime.character.createFromScratch({ name: "Identity fixture", description: "Synthetic", firstMessage: "greeting" });
  const chat = await stores.chats.getById(created.activeChatId);
  if (!chat) throw new Error("Fixture chat missing");
  const profile = await stores.providers.create({ name: "Editor provider", providerPreset: "ollama", endpoint: "http://editor-fixture.test", defaultModel: "profile-default", contextBudget: 9000, maxTokens: 1000 });
  const otherProfile = await stores.providers.create({ name: "Other provider", providerPreset: "ollama", endpoint: "http://editor-fixture.test/other", defaultModel: "other-default", contextBudget: 9000, maxTokens: 1000 });
  const cachedModels = ["profile-default", "editor-a", "sidechat-b", "sidechat-b2", "other-default"].map((modelSlug) => ({ modelSlug, modelName: modelSlug, capabilities: { vision: false } }));
  await stores.providers.saveCachedModels(profile.id, cachedModels);
  await stores.providers.saveCachedModels(otherProfile.id, cachedModels);
  await stores.uiSettings.update({ messageEditorProviderId: profile.id, messageEditorModelName: "editor-a" });
  await stores.agentKindSettings.patch("sidechat-ooc", { providerProfileId: otherProfile.id, modelName: "sidechat-b" });
  const target = await stores.messages.addMessage({ chatId: chat.id, branchId: chat.activeBranchId, role: "assistant", authorType: "assistant", content: "source text", variants: ["source text"] });
  const source = await stores.messages.addVariant(target.id, "source text", undefined, undefined, undefined, "source-c");
  const apiDeps = createAiAssistantDeps(stores, runtime);
  const editorDeps = { ...apiDeps, resolveModel: (_profile: Parameters<typeof apiDeps.resolveModel>[0], model: string) => createOllamaModel({ baseURL: "http://editor-fixture.test", modelId: model }) };
  const adapter = new AiAssistantAdapter(stores, runtime);
  const router = new Hono();
  router.route("/", createSettingsRoutes(new SettingsAdapter(stores)));
  const doneModels: Array<string | null> = [];
  createAiAssistantFeature({
    ...adapter,
    countAiAssistantTokens: (body) => countAiAssistantTokens(body, editorDeps),
    streamAiAssistant: async function* (body, signal) {
      for await (const chunk of streamAiAssistant(body, editorDeps, signal)) {
        if (chunk.type === "done") doneModels.push(chunk.modelId ?? null);
        yield chunk;
      }
    },
  }).activate({ router, events: new EventBus() });
  router.get("/api/bootstrap", async (context) => context.json({
    initialChatId: null, snapshot: null, isFirstRun: false, allCharacters: [], promptPresets: [],
    uiSettings: await stores.uiSettings.get(),
    agentKindSettings: { "sidechat-ooc": { ...await stores.agentKindSettings.get("sidechat-ooc"), servesChatModes: [] } },
    isArmServer: false,
  }));
  router.post("/api/providers/:providerId/models", (context) => context.json({ models: cachedModels.map((model) => ({ id: model.modelSlug, label: model.modelName })) }));
  router.get("/api/ai-instruction-templates", (context) => context.json([]));
  const providerBodies: Array<{ model: string }> = [];
  const previewBodies: Array<{ providerProfileId: string; model: string }> = [];
  const streamBodies: Array<{ providerProfileId: string; model: string }> = [];
  const previewModels: string[] = [];
  const parkedWrite = Promise.withResolvers<void>();
  const settingsWrites: Array<{ messageEditorModelName?: string | null }> = [];
  let parkNextWrite = false;
  let failNextWrite = false;
  const guardedFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const inputUrl = input instanceof Request ? input.url : String(input);
    const normalized = inputUrl.replace(/^null(?=\/api\/)/, "");
    const url = new URL(normalized, "http://gateway.test");
    if (url.hostname === "editor-fixture.test") {
      if (url.pathname.endsWith("/models")) return guardedFetch(input, init);
      const request = new Request(input, init);
      providerBodies.push(await request.json() as { model: string });
      return new Response(`${JSON.stringify({ message: { role: "assistant", content: "candidate" }, done: false })}\n${JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop" })}\n`, { headers: { "Content-Type": "application/x-ndjson" } });
    }
    if (url.pathname === "/api/settings/ui" && init?.method === "PATCH") {
      settingsWrites.push(JSON.parse(String(init.body)));
      if (parkNextWrite) {
        parkNextWrite = false;
        await parkedWrite.promise;
      }
      if (failNextWrite) {
        failNextWrite = false;
        return new Response(JSON.stringify({ error: "synthetic save failure" }), { status: 500 });
      }
    }
    if (url.pathname === "/api/ai-assistant/tokens") previewBodies.push(JSON.parse(String(init?.body)));
    if (url.pathname === "/api/ai-assistant") streamBodies.push(JSON.parse(String(init?.body)));
    const response = await router.fetch(new Request(url, init));
    if (url.pathname === "/api/ai-assistant/tokens" && response.ok) {
      const result = await response.clone().json() as { model: string };
      previewModels.push(result.model);
    }
    return response;
  }, { preconnect: guardedFetch.preconnect });
  await fetchBootstrapAction({ silent: true, skipSnapshotSync: true });
  useProviderDataStore.setState({ profiles: [wireProviderProfile({ id: profile.id, name: "Editor provider", defaultModel: "profile-default" }), wireProviderProfile({ id: otherProfile.id, name: "Other provider", defaultModel: "other-default" })] });
  const chatId = brandId<ChatId>(chat.id);
  const targetId = brandId<MessageId>(target.id);
  const sourceId = brandId<MessageVariantId>(source.id);
  const message = wireMessage(target.id, {
    chatId,
    branchId: brandId<ChatBranchId>(chat.activeBranchId),
    content: "source text",
    variants: [wireVariant(target.id, source.variantIndex, {
      id: sourceId,
      content: "source text",
      modelId: "source-c",
      isSelected: true,
      finishReason: "stop",
    })],
    selectedVariantIndex: 0,
  });
  useSnapshotStore.setState({ messagesById: { [targetId]: message }, messageOrder: [] });
  const updateSidechat = async (providerProfileId: string, modelName: string) => {
    await patchAgentKindSettingsAction("sidechat-ooc", { providerProfileId, modelName }, async (_kind, patch) => ({ ...await stores.agentKindSettings.patch("sidechat-ooc", patch), servesChatModes: [] }));
  };
  await act(async () => { await updateSidechat(profile.id, "sidechat-b"); });
  act(() => { useMessageAiEditorStore.getState().openEditor({ requestedMode: "message_edit", targetChatId: chatId, targetMessageId: targetId, selectedVariantId: sourceId }); });
  const view = render(<TooltipProvider><MessageAiEditorModal /></TooltipProvider>);
  await waitFor(() => expect(view.baseElement.textContent).toContain("source-c"));
  await waitFor(() => expect(view.baseElement.textContent).toContain("editor-a"));
  await waitFor(() => expect(previewBodies.some((body) => body.providerProfileId === profile.id && body.model === "editor-a")).toBe(true));
  await waitFor(() => expect(previewModels).toContain("editor-a"));
  const selectModel = async (currentModel: string, nextModel: string) => {
    const trigger = Array.from(view.baseElement.querySelectorAll("button")).find((button) => button.textContent?.trim() === currentModel);
    if (!trigger) throw new Error(`Missing model trigger ${currentModel}`);
    await act(async () => { fireEvent.click(trigger); });
    const option = await waitFor(() => {
      const item = Array.from(view.baseElement.querySelectorAll("[cmdk-item]")).find((element) => element.getAttribute("data-value") === nextModel);
      expect(item).toBeTruthy();
      return item as HTMLElement;
    });
    await act(async () => { fireEvent.click(option); });
  };
  parkNextWrite = true;
  await selectModel("editor-a", "sidechat-b");
  await waitFor(() => expect(settingsWrites).toHaveLength(1));
  await selectModel("sidechat-b", "editor-a");
  expect(settingsWrites).toHaveLength(1);
  await act(async () => { parkedWrite.resolve(); });
  await waitFor(() => expect(settingsWrites).toHaveLength(2));
  await waitFor(() => expect(getPendingMessageEditorSelection()).toBeNull());
  expect((await stores.uiSettings.get()).messageEditorModelName).toBe("editor-a");
  const toastSpy = spyOn(toast, "error");
  try {
    failNextWrite = true;
    await selectModel("editor-a", "sidechat-b");
    await waitFor(() => expect(toastSpy).toHaveBeenCalled());
    expect((await stores.uiSettings.get()).messageEditorModelName).toBe("editor-a");
    act(() => { useMessageAiEditorStore.getState().closeEditor(); });
    act(() => { useMessageAiEditorStore.getState().openEditor({ requestedMode: "message_edit", targetChatId: chatId, targetMessageId: targetId, selectedVariantId: sourceId }); });
    await waitFor(() => expect(view.baseElement.textContent).toContain("sidechat-b"));
    await selectModel("sidechat-b", "editor-a");
    await waitFor(() => expect(getPendingMessageEditorSelection()).toBeNull());
  } finally {
    toastSpy.mockRestore();
  }
  await act(async () => { await updateSidechat(otherProfile.id, "sidechat-b2"); });
  const textarea = view.baseElement.querySelector("textarea");
  if (!textarea) throw new Error("Editor instruction missing");
  fireEvent.change(textarea, { target: { value: "Revise the source" } });
  const generate = await view.findByText("message_ai_editor_generate");
  await act(async () => { fireEvent.click(generate); });
  await waitFor(() => expect(providerBodies.some((body) => body.model === "editor-a")).toBe(true));
  expect(streamBodies.at(-1)).toMatchObject({ providerProfileId: profile.id, model: "editor-a" });
  await waitFor(() => expect(view.baseElement.textContent).toContain("candidate"));
  expect(doneModels).toContain("editor-a");
  await waitFor(() => expect(getPendingMessageEditorSelection()).toBeNull());
  act(() => { useMessageAiEditorStore.getState().closeEditor(); });
  view.unmount();
  useBootstrapStore.setState({ data: null });
  await act(async () => { await fetchBootstrapAction({ silent: true, skipSnapshotSync: true }); });
  expect(useBootstrapStore.getState().data?.uiSettings.messageEditorModelName).toBe("editor-a");
  expect(useBootstrapStore.getState().data?.agentKindSettings["sidechat-ooc"]?.modelName).toBe("sidechat-b2");
  act(() => { browser.happyDOM.setWindowSize({ width: 390 }); });
  act(() => { useMessageAiEditorStore.getState().openEditor({ requestedMode: "message_edit", targetChatId: chatId, targetMessageId: targetId, selectedVariantId: sourceId }); });
  const mobileView = render(<TooltipProvider><MessageAiEditorModal /></TooltipProvider>);
  await waitFor(() => expect(mobileView.container.ownerDocument.querySelector(".rounded-none.w-full.h-full")).toBeTruthy());
  await waitFor(() => expect(mobileView.baseElement.textContent).toContain("editor-a"));
  const mobileTextarea = mobileView.baseElement.querySelector("textarea");
  if (!mobileTextarea) throw new Error("Mobile editor instruction missing");
  fireEvent.change(mobileTextarea, { target: { value: "Revise on mobile" } });
  await act(async () => { fireEvent.click(await mobileView.findByText("message_ai_editor_generate")); });
  await waitFor(() => expect(providerBodies.filter((body) => body.model === "editor-a")).toHaveLength(2));
  expect(streamBodies.at(-1)).toMatchObject({ providerProfileId: profile.id, model: "editor-a" });
  await waitFor(() => expect(mobileView.baseElement.textContent).toContain("candidate"));
  await waitFor(() => expect(getPendingMessageEditorSelection()).toBeNull());

  const resolver = new StaticPromptResolver(stores, new RegexHookService(stores));
  const assembly = new PromptAssemblyService(stores, resolver, stores.content.fileStore);
  const profileResolver = new CopilotProfileResolver(stores);
  const sidechatResolved: Array<{ endpoint: string; model: string }> = [];
  const sidechatDeps: SidechatStreamDeps = {
    store: stores.experienceCopilot, agentPlans: stores.agentPlans,
    sync: { chats: stores.chats, messages: stores.messages, assembly, experienceCopilot: stores.experienceCopilot },
    context: { chats: stores.chats, characters: stores.characters, messages: stores.messages, traces: stores.traces, chatSummaries: stores.chatSummaries, experienceCopilot: stores.experienceCopilot, agentPlans: stores.agentPlans, storyDecks: stores.storyDecks, presets: stores.presets, assembly },
    attach: { chats: stores.chats, messages: stores.messages, assembly, experienceCopilot: stores.experienceCopilot },
    getProviderProfile: (id) => stores.providers.getById(id),
    getEffectiveProviderProfile: async (id) => { const selected = await stores.providers.getById(id); if (!selected) throw new Error("Missing Sidechat provider"); return selected; },
    resolveModel: (selected, model) => {
      sidechatResolved.push({ endpoint: selected.endpoint, model });
      return createOllamaModel({ baseURL: selected.endpoint, modelId: model });
    },
    resolveProfileForChat: (thread) => profileResolver.resolveForChat(thread.chatId, thread.agentKind),
    getAgentOwnModel: (selected) => stores.agentProfileModels.get(selected.agentKind, selected.id),
    db: stores.db,
  };
  const thread = await stores.experienceCopilot.startNewChatSession(chat.id, chat.activeBranchId, "sidechat-ooc");
  const sidechat = await stores.agentKindSettings.get("sidechat-ooc");
  if (!sidechat.providerProfileId || !sidechat.modelName) throw new Error("Missing Sidechat pair");
  const events = [];
  for await (const event of streamSidechatTurn({ threadId: thread.id, content: "Sidechat message", providerProfileId: sidechat.providerProfileId, model: sidechat.modelName }, sidechatDeps)) events.push(event);
  expect(events.some((event) => event.event === "finish")).toBe(true);
  expect(providerBodies.at(-1)?.model).toBe("sidechat-b2");
  expect(sidechatResolved.at(-1)).toEqual({ endpoint: otherProfile.endpoint, model: "sidechat-b2" });
  await stores.agentProfileModels.set("sidechat-ooc", "builtin", { providerProfileId: profile.id, modelName: "sidechat-b" });
  const secondThread = await stores.experienceCopilot.startNewChatSession(chat.id, chat.activeBranchId, "sidechat-ooc");
  const boundEvents = [];
  for await (const event of streamSidechatTurn({ threadId: secondThread.id, content: "Profile-bound message", providerProfileId: sidechat.providerProfileId, model: sidechat.modelName }, sidechatDeps)) boundEvents.push(event);
  expect(boundEvents.some((event) => event.event === "finish")).toBe(true);
  expect(providerBodies.at(-1)?.model).toBe("sidechat-b");
  expect(sidechatResolved.at(-1)).toEqual({ endpoint: profile.endpoint, model: "sidechat-b" });
  expect(mobileView.baseElement.textContent).toContain("editor-a");
  expect((await stores.uiSettings.get()).messageEditorModelName).toBe("editor-a");
});
