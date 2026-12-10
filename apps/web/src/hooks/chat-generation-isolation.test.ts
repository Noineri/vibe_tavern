/** BR-0: real controller -> HTTP/SSE -> snapshot stores, with only fetch doubled. */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createElement } from "react";
import { toast } from "sonner";
import type { DetachedWindowAPI } from "happy-dom";
import { brandId, normalizeInsightsConfig, type CharacterId, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import type { AppSnapshot, ProviderProfileRecord } from "../api/types.js";
import { useDomEnv } from "../../test/dom-env.js";
import { wireBranch, wireCharacter, wireChat, wireMessage, wireProviderProfile, wireUiSettings } from "../../test/wire-fixtures.js";

useDomEnv({ failOnNetwork: true });
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = window.location.href;
browser.happyDOM.setURL("http://localhost");
const { act, fireEvent, render, renderHook, waitFor } = await import("@testing-library/react");
const { useChatController } = await import("./use-chat-controller.js");
const { refreshChatSnapshotCache } = await import("./generation-batch-lifecycle.js");
const { useChatStore } = await import("../stores/chat-store.js");
const { useSnapshotStore } = await import("../stores/snapshot-store.js");
const { useProviderStore } = await import("../stores/provider-store.js");
const { useProviderDataStore } = await import("../stores/provider-data-store.js");
const { useGenerationQueueStore } = await import("../stores/generation-queue-store.js");
const { useBootstrapStore } = await import("../stores/api-actions/bootstrap-actions.js");
const { useModalStore } = await import("../stores/modal-store.js");
const localeHelpers = await import("../i18n/locale-helpers.js");

const originalFetch = globalThis.fetch;
const originalProviders = useProviderDataStore.getState();
const originalConnection = useProviderStore.getState().connection;
const originalModals = useModalStore.getState();
const originalBootstrap = useBootstrapStore.getState();
const originalChat = useChatStore.getState();
const originalSnapshot = useSnapshotStore.getState();
const originalQueue = useGenerationQueueStore.getState();
const A = brandId<ChatId>("chat-a");
const B = brandId<ChatId>("chat-b");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Fields unrelated to snapshot ingestion are deliberately absent — AppSnapshot
 *  fields are Partial, and each present field is a complete wire row. */
function snapshot(chatId: ChatId, content: string, insights = false): AppSnapshot {
  return {
    activeChat: wireChat({
      id: chatId,
      characterId: brandId<CharacterId>(`character-${chatId}`),
      mode: "rp",
      insightsConfig: normalizeInsightsConfig({ objectiveEnabled: insights, trackerEnabled: false }),
    }),
    character: wireCharacter({ id: `character-${chatId}`, name: `Character ${chatId}` }),
    activeBranch: wireBranch({ id: brandId<ChatBranchId>(`branch-${chatId}`), chatId }),
    messages: [wireMessage(`reply-${chatId}`, {
      chatId,
      branchId: brandId<ChatBranchId>(`branch-${chatId}`),
      content,
    })],
  };
}

let snapshots: Record<string, AppSnapshot>;
let generation: ReturnType<typeof deferred<Response>>;
let requested: ReturnType<typeof deferred<void>>;
let completion: ReturnType<typeof deferred<void>>;
let requests: string[];
let stopStream: (() => void) | null;

beforeEach(() => {
  globalThis.fetch = originalFetch;
  snapshots = { [A]: snapshot(A, "Old reply A", true), [B]: snapshot(B, "Visible reply B") };
  generation = deferred<Response>();
  requested = deferred<void>();
  completion = deferred<void>();
  requests = [];
  stopStream = null;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = url.slice(url.indexOf("/api/"));
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    requests.push(`${method} ${path}`);
    if (path === `/api/chats/${A}/generation/stop`) {
      stopStream?.();
      return Response.json({ stopped: true });
    }
    if (method === "GET" && path === `/api/chats/${A}`) return Response.json(snapshots[A]);
    if (method === "GET" && path === `/api/chats/${B}`) return Response.json(snapshots[B]);
    if (path === `/api/chats/${A}/insights/completion-refresh`) {
      completion.resolve();
      const { target } = JSON.parse(String(init?.body)) as { target: Record<string, unknown> };
      return Response.json({ target: { chatId: A, ...target }, patch: {} });
    }
    if (method === "POST" && path.startsWith(`/api/chats/${A}/`)) {
      requested.resolve();
      const signal = init?.signal;
      return new Promise<Response>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError")), { once: true });
        void generation.promise.then(resolve, reject);
      });
    }
    throw new Error(`Unexpected HTTP request: ${method} ${path}`);
  }, { preconnect: originalFetch.preconnect });
  useSnapshotStore.getState().clear();
  useSnapshotStore.getState().ingestSnapshot(snapshots[A]!);
  useChatStore.setState({ activeChatId: A, selectedCharacterId: `character-${A}`, generations: {}, draft: "Hello A", draftAttachments: [], messageActionId: null });
  useProviderDataStore.setState({ profiles: [wireProviderProfile({ id: "profile", isActive: true, defaultModel: "model" })],
    modelSettingsByProfile: {}, coauthorSettingsByProfile: {},
  });
  useProviderStore.setState({ connection: { ...originalConnection, streamResponse: true } });
  useGenerationQueueStore.setState({ jobsByChat: {}, recordsByChat: {}, batchesByChat: {} });
  useBootstrapStore.setState({ data: null });
});

afterEach(() => { globalThis.fetch = originalFetch; });
afterAll(() => {
  globalThis.fetch = originalFetch;
  useProviderDataStore.setState(originalProviders);
  useProviderStore.setState({ connection: originalConnection });
  useModalStore.setState(originalModals);
  useBootstrapStore.setState(originalBootstrap);
  useChatStore.setState(originalChat);
  useSnapshotStore.setState(originalSnapshot);
  useGenerationQueueStore.setState(originalQueue);
  browser.happyDOM.setURL(originalUrl);
});

function expectVisible(chatId: ChatId, content: string): void {
  const state = useSnapshotStore.getState();
  expect(useChatStore.getState().activeChatId).toBe(chatId);
  expect(useChatStore.getState().selectedCharacterId).toBe(`character-${chatId}`);
  expect(state.activeChat?.id).toBe(chatId);
  expect(state.character?.id).toBe(`character-${chatId}`);
  expect(state.character?.name).toBe(`Character ${chatId}`);
  expect(state.messageOrder).toEqual([`reply-${chatId}`]);
  expect(state.messagesById[`reply-${chatId}`]?.content).toBe(content);
}

type Controller = ReturnType<typeof useChatController>;
const lanes: Array<[string, (controller: Controller) => Promise<unknown>]> = [
  ["send", (controller) => controller.handleSend()],
  ["regenerate", (controller) => controller.handleRegenerateMessage(`reply-${A}`)],
  ["continue", (controller) => controller.handleContinueMessage(`reply-${A}`)],
  ["generate-reply", (controller) => controller.handleResend()],
  ["queue", (controller) => controller.runRegenerateJob(A, `reply-${A}`)],
];

for (const streaming of [true, false]) {
describe(`generation isolation (streaming=${streaming})`, () => {
  test.each(lanes)("%s finishes away from its chat without replacing the visible snapshot", async (_name, run) => {
    useProviderStore.setState({ connection: { ...originalConnection, streamResponse: streaming } });
    const { result } = renderHook(() => useChatController());
    let pending!: Promise<unknown>;
    await act(async () => { pending = run(result.current); await requested.promise; });
    expect(useChatStore.getState().generations[A]?.isSending).toBe(true);
    await act(async () => { await result.current.handleSwitchChat(B); });
    expect(useChatStore.getState().generations[A]?.isSending).toBe(true);
    expect(useChatStore.getState().generations[A]?.abortController?.signal.aborted).toBe(false);
    expectVisible(B, "Visible reply B");
    snapshots[A] = snapshot(A, "Finished reply A", true);

    await act(async () => {
      generation.resolve(streaming
        ? new Response('event: text-delta\ndata: {"delta":"A"}\n\nevent: finish\ndata: {"finishReason":"stop"}\n\n', { headers: { "Content-Type": "text/event-stream" } })
        : Response.json(snapshots[A]));
      await pending;
    });

    expectVisible(B, "Visible reply B");
    expect(useChatStore.getState().generations[A]?.isSending).toBe(false);
    if (_name === "send" || _name === "generate-reply") {
      expect(requests).toContain(`POST /api/chats/${A}/insights/completion-refresh`);
      await completion.promise;
    }
    await act(async () => { await result.current.handleSwitchChat(A); });
    expectVisible(A, "Finished reply A");
  });

  test("an abort after switching keeps the visible chat and loads the partial reply on return", async () => {
    useProviderStore.setState({ connection: { ...originalConnection, streamResponse: streaming } });
    const { result } = renderHook(() => useChatController());
    let pending!: Promise<void>;
    await act(async () => { pending = result.current.handleSend(); await requested.promise; });
    if (streaming) {
      // Keep the real SSE reader parked mid-body, not just the HTTP headers.
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`event: generation-context\ndata: ${JSON.stringify({ runId: "run-a", chatId: A, branchId: `branch-${A}`, operation: "send", messageId: null })}\n\nevent: text-delta\ndata: {"delta":"A"}\n\n`));
          stopStream = () => { controller.enqueue(new TextEncoder().encode('event: abort\ndata: {"partialLength":1}\n\n')); controller.close(); };
        },
      });
      await act(async () => {
        generation.resolve(new Response(body));
        await waitFor(() => expect(useChatStore.getState().generations[A]?.generationStatus).toBe("streaming"));
      });
    }
    await act(async () => { await result.current.handleSwitchChat(B); });
    snapshots[A] = snapshot(A, "Partial reply A", true);

    await act(async () => { useChatStore.getState().abortGeneration(A); await pending; });

    expectVisible(B, "Visible reply B");
    expect(useChatStore.getState().generations[A]?.isSending).toBe(false);
    expect(requests).toContain(`GET /api/chats/${A}`);
    await act(async () => { await result.current.handleSwitchChat(A); });
    expectVisible(A, "Partial reply A");
  });

  test("failure recovery fetches the generating chat without replacing the visible one", async () => {
    useProviderStore.setState({ connection: { ...originalConnection, streamResponse: streaming } });
    const { result } = renderHook(() => useChatController());
    let pending!: Promise<void>;
    await act(async () => { pending = result.current.handleSend(); await requested.promise; });
    await act(async () => { await result.current.handleSwitchChat(B); });
    snapshots[A] = snapshot(A, "Reply kept after provider failure", true);
    await act(async () => {
      generation.resolve(streaming
        ? new Response('event: user-message-saved\ndata: {}\n\nevent: error\ndata: {"message":"Provider disconnected","category":"network","partialSaved":true}\n\n')
        : Response.json({ error: { message: "Provider disconnected", userMessageSaved: true } }, { status: 502 }));
      await pending;
    });
    expect(requests).toContain(`GET /api/chats/${A}`);
    expectVisible(B, "Visible reply B");
    await act(async () => { await result.current.handleSwitchChat(A); });
    expectVisible(A, "Reply kept after provider failure");
  });

  test("a generation watched in its own chat still ingests its final snapshot", async () => {
    useProviderStore.setState({ connection: { ...originalConnection, streamResponse: streaming } });
    const { result } = renderHook(() => useChatController());
    let pending!: Promise<void>;
    await act(async () => { pending = result.current.handleSend(); await requested.promise; });
    snapshots[A] = snapshot(A, "Finished reply A", true);
    await act(async () => {
      generation.resolve(streaming
        ? new Response('event: finish\ndata: {"finishReason":"stop"}\n\n')
        : Response.json(snapshots[A]));
      await pending;
    });
    expectVisible(A, "Finished reply A");
    expect(requests).toContain(`POST /api/chats/${A}/insights/completion-refresh`);
  });
});
}

function clickToastAction(action: Parameters<typeof toast.error>[1], label: string) {
  const button = action?.action;
  if (typeof button !== "object" || !button || !("onClick" in button)) throw new Error("Expected a recovery action");
  const view = render(createElement("button", { onClick: button.onClick }, button.label));
  fireEvent.click(view.getByRole("button", { name: label }));
}

function planProfile(id: string, isActive: boolean): ProviderProfileRecord {
  return wireProviderProfile({ id, isActive, providerPreset: "openai", defaultModel: `${id}-model`, authorization: {
    authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: `${id}-account` }, displayLabel: id, email: null, readiness: "ready",
  } });
}

test.each([false, true])("RP waits for the complete plan reply with streaming off (per-model binding=%s)", async (bindPerModel) => {
  const rp = { ...planProfile("rp", true), bindPerModel, streamResponse: bindPerModel };
  useProviderDataStore.getState().setProfiles([rp]);
  if (bindPerModel) useProviderDataStore.getState().setModelSettings(rp.id, [{
    id: "rp-overlay", providerProfileId: rp.id, modelId: rp.defaultModel!, settings: { streamResponse: false }, createdAt: "", updatedAt: "",
  }]);
  const { result } = renderHook(() => useChatController());
  let pending!: Promise<void>;
  await act(async () => { pending = result.current.handleSend(); await requested.promise; });
  expectVisible(A, "Old reply A");
  expect(useChatStore.getState().generations[A]?.isSending).toBe(true);
  await act(async () => {
    generation.resolve(Response.json(snapshot(A, "Complete plan reply")));
    await pending;
  });
  expect(requests).toEqual([`POST /api/chats/${A}/messages`]);
  expectVisible(A, "Complete plan reply");
});

test.each([true, false])("Co-Author's plan authorization refusal keeps its draft and recovers the dispatched source (streaming=%s)", async (streaming) => {
  const rp = planProfile("rp", true);
  const author = planProfile("author", false);
  useProviderDataStore.getState().setProfiles([rp, author]);
  useProviderStore.setState({ connection: { ...originalConnection, streamResponse: !streaming } });
  if (!streaming) useProviderDataStore.getState().setCoauthorSettings(author.id, {
    providerProfileId: author.id, modelName: author.defaultModel, sortOrder: null, settings: { streamResponse: false },
    createdAt: author.createdAt, updatedAt: author.updatedAt,
  });
  const currentChat = snapshots[A]!;
  useSnapshotStore.getState().ingestSnapshot({ ...currentChat, activeChat: { ...currentChat.activeChat!, mode: "coauthor" } });
  const setup = { initialChatId: A, snapshot: null, isFirstRun: false, allCharacters: [], promptPresets: [],
    uiSettings: { ...wireUiSettings(), coauthorProviderId: author.id }, agentKindSettings: {}, isArmServer: false };
  useBootstrapStore.setState({ data: setup });
  const show = spyOn(toast, "error").mockImplementation(() => "test-toast");
  const translation = spyOn(localeHelpers, "getT").mockReturnValue((key) => key);
  try {
    const { result } = renderHook(() => useChatController());
    let pending!: Promise<void>;
    await act(async () => { pending = result.current.handleSend(); await requested.promise; });
    await act(async () => {
      useBootstrapStore.setState({ data: { ...setup, uiSettings: { ...setup.uiSettings, coauthorProviderId: rp.id } } });
      generation.resolve(Response.json({ error: { message: "Raw refusal", details: { category: "plan_authorization" } } }, { status: 401 }));
      await pending;
    });
    expect(useChatStore.getState().draft).toBe("Hello A");
    expect(show.mock.calls[0]?.[0]).toBe("provider_plan_needs_sign_in");
    expect(useModalStore.getState().isProviderModalOpen).toBe(false);
    clickToastAction(show.mock.calls[0]?.[1], "provider_plan_sign_in_again");
    expect(useModalStore.getState().providerPlanRecoveryTarget).toEqual({ profileId: author.id, binding: { kind: "local", accountId: "author-account" } });
    expect(requests).toEqual([`POST /api/chats/${A}/messages${streaming ? "/stream" : ""}`]);
  } finally {
    useModalStore.setState(originalModals);
    show.mockRestore();
    translation.mockRestore();
  }
});

test("a plan limit after a partial reply keeps the server copy and opens only official Usage by request", async () => {
  useProviderDataStore.getState().setProfiles([planProfile("rp", true)]);
  const show = spyOn(toast, "error").mockImplementation(() => "test-toast");
  const open = spyOn(window, "open").mockReturnValue(null);
  const translation = spyOn(localeHelpers, "getT").mockReturnValue((key) => key);
  try {
    const { result } = renderHook(() => useChatController());
    let pending!: Promise<void>;
    await act(async () => { pending = result.current.handleSend(); await requested.promise; });
    snapshots[A] = snapshot(A, "Kept partial reply");
    await act(async () => {
      generation.resolve(new Response('event: user-message-saved\ndata: {}\n\nevent: text-delta\ndata: {"delta":"Kept"}\n\nevent: error\ndata: {"message":"Raw refusal","category":"plan_usage_limit","partialSaved":true}\n\n'));
      await pending;
    });
    expectVisible(A, "Kept partial reply");
    expect(useChatStore.getState().draft).toBe("");
    expect(show.mock.calls[0]?.[0]).toBe("provider_plan_usage_limit");
    expect(show.mock.calls[0]?.[1]?.description).toBe("provider_error_partial_saved_desc");
    expect(open).not.toHaveBeenCalled();
    clickToastAction(show.mock.calls[0]?.[1], "provider_plan_manage_usage");
    expect(open).toHaveBeenCalledWith("https://chatgpt.com/settings/usage", "_blank", "noopener,noreferrer");
    expect(requests).toEqual([`POST /api/chats/${A}/messages/stream`, `GET /api/chats/${A}`]);
  } finally {
    show.mockRestore();
    open.mockRestore();
    translation.mockRestore();
  }
});

test("a refresh checks the active chat after its HTTP response, not before it", async () => {
  const response = deferred<Response>();
  const fetched = deferred<void>();
  const transport = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith(`/api/chats/${A}`)) {
      fetched.resolve();
      return response.promise;
    }
    return transport(input, init);
  }, { preconnect: originalFetch.preconnect });
  const pending = refreshChatSnapshotCache(A);
  await fetched.promise;
  const { result } = renderHook(() => useChatController());
  await act(async () => { await result.current.handleSwitchChat(B); });
  response.resolve(Response.json(snapshot(A, "Late reply A")));
  await pending;

  expectVisible(B, "Visible reply B");
});
