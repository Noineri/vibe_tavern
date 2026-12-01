/**
 * L1.1: All imports are relative/workspace paths; no filesystem fixtures.
 * L1.2: Restore every seeded store, fetch, matchMedia, translation/notification spies and hydrated profile caches, subscriptions and the exact written navigation key beforeEach/afterAll.
 * L1.3: Park actual HTTP response streams and assert committed UI states; no sleeps or timeout changes.
 * L1.4: No OS keys, path separators, filesystem order or native-phone claims.
 * L1.5: Real shell/host/inputs, quote state/formatter, controller and HTTP parser; shared delegation-safe i18n/Markdown seams and one strict network port.
 * L1.6: Assert actual draft/file/chip lifetimes and exact outgoing content; trusted frozen quote fixtures do not substitute for source-selection coverage.
 * L1.7: No DB/build/image encoding/provider generation; cached capability-bearing model and documented Virtuoso measurement context.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import i18next from "i18next";
import { toast } from "sonner";
import { brandId, isRecord, type AgentThreadOwner, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import { experienceCopilotStreamRequestSchema, type ExperienceCopilotContextLink, type AgentChatSettingsWire } from "@vibe-tavern/api-contracts";
import { testFetch } from "@vibe-tavern/test-fetch";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import { installReactMarkdownSeam, seamCalls } from "../../../../test/react-markdown-seam.js";
import { agentFeedPageFromMessages } from "../../../../test/agent-feed-page.js";
import { chatThread, flushSessionLoad, jsonResponse, seedShellStores, shellRouter, type AgentChatsRouterState } from "../../../../test/agent-shell-harness.js";
import { wireBranch, wireCharacter, wireChat, wireProviderProfile } from "../../../../test/wire-fixtures.js";
import { agentOwnerKey, getAgentHost } from "../../../lib/agent-host-registry.js";
import { captureSidechatQuoteDestination, routeSidechatSelectionQuote } from "../../../lib/agent-host-navigation.js";
import { formatSidechatQuotes } from "../../../lib/sidechat-quote.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { useChatStore } from "../../../stores/chat-store.js";
import { useBootstrapStore } from "../../../stores/api-actions/bootstrap-actions.js";
import { useProviderDataStore } from "../../../stores/provider-data-store.js";
import { useAgentProfileModelStore } from "../../../stores/agent-profile-model-store.js";
import { useCopilotProfileStore } from "../../../stores/copilot-profile-store.js";
import { useAgentTurnStore } from "../../../stores/agent-turn-store.js";
import { useAgentStreamingStore } from "../../../stores/agent-streaming-store.js";
import { useAgentLiveStreamStore } from "../../../stores/agent-live-stream-store.js";
import { useAgentReviewRoundStore } from "../../../stores/agent-review-store.js";
import { useDirectorSwipeDraftStore } from "../../../stores/director-swipe-draft-store.js";
import { useSidechatQuoteStore } from "../../../stores/sidechat-quote-store.js";
import { useSidechatVariantAttachmentsStore } from "../../../stores/sidechat-variant-attachments-store.js";
import { useSidechatOpenStore, SIDECHAT_OPEN_KEY_PREFIX } from "../../../stores/sidechat-open-store.js";
import { useSidechatMobileStore } from "../../../stores/sidechat-mobile-store.js";
import { useNavigationStore } from "../../../stores/navigation-store.js";

useDomEnv({ failOnNetwork: true }); installI18nContextSeam(); installReactMarkdownSeam();
const { act, cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
const { VirtuosoMockContext } = await import("react-virtuoso");
const { TooltipProvider } = await import("../Tooltip.js");
const { AgentShell } = await import("./AgentShell.js");
await import("../../chat/sidechat/sidechat-host.js");

function preserve<State extends object>(store: { getState(): State; setState(state: State, replace: true): void }) {
  const original = store.getState();
  return () => store.setState(original, true);
}
const restoreStores = [preserve(useSnapshotStore), preserve(useChatStore), preserve(useBootstrapStore), preserve(useProviderDataStore),
  preserve(useAgentTurnStore), preserve(useAgentStreamingStore), preserve(useAgentLiveStreamStore), preserve(useAgentReviewRoundStore),
  preserve(useDirectorSwipeDraftStore), preserve(useSidechatVariantAttachmentsStore), preserve(useSidechatOpenStore),
  preserve(useSidechatMobileStore), preserve(useNavigationStore), preserve(useAgentProfileModelStore), preserve(useCopilotProfileStore)];
const restoreQuotes = preserve(useSidechatQuoteStore);
const originalFetch = globalThis.fetch, originalMatchMedia = window.matchMedia;
const chat = wireChat({ id: brandId<ChatId>("chat-1"), mode: "rp" });
const branch = wireBranch({ id: brandId<ChatBranchId>("b1"), chatId: chat.id });
const owner: AgentThreadOwner = { kind: "chat", agentKind: "sidechat-ooc", chatId: chat.id, branchId: branch.id };
const ownerKey = agentOwnerKey(owner), threadId = "t1", kind = "sidechat-ooc";
const openKey = `${SIDECHAT_OPEN_KEY_PREFIX}${chat.id}`, originalOpen = localStorage.getItem(openKey);
const literal = "  selected <img src=\"https://fixture.invalid/x\"> **literal**\r\n> fence ` [link](https://fixture.invalid)\t🌙  ";
const frozenInput = (text: string) => ({ text, label: "Original RP · variant 2", source: {
  kind: "rp" as const, chatId: chat.id, branchId: branch.id, messageId: "original-rp", variantId: "selected-v2",
} });
let mobile = false, responseStatus = 200, uploadCount = 0;
let bodies: Record<string, unknown>[] = [], unexpected: string[] = [], mutations: string[] = [];
let links: ExperienceCopilotContextLink[] = [];
let notices: unknown[][] = [];
let sessions: AgentChatsRouterState;
let disposers: Array<() => void> = [];
let spies: Array<{ mockRestore(): void }> = [];
const lanes: ReturnType<typeof responseLane>[] = [];

function responseLane() {
  let writer: ReadableStreamDefaultController<Uint8Array> | null = null, closed = false;
  const body = new ReadableStream<Uint8Array>({ start(controller) { writer = controller; }, cancel() { closed = true; } });
  const emit = (event: string, data: unknown) => {
    if (closed || writer === null) throw new Error("The response lane is already closed");
    writer.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  };
  return {
    response: new Response(body, { headers: { "Content-Type": "text/event-stream" } }), emit,
    close() { if (!closed && writer !== null) { closed = true; writer.close(); } },
    finish() { if (!closed) { emit("finish", { finishReason: "stop" }); closed = true; writer?.close(); } },
  };
}
function restore() {
  for (const dispose of disposers.splice(0)) dispose();
  for (const spy of spies.splice(0)) spy.mockRestore();
  globalThis.fetch = originalFetch; window.matchMedia = originalMatchMedia;
  for (const restoreStore of restoreStores) restoreStore();
  restoreQuotes(); seamCalls.length = 0;
  if (originalOpen === null) localStorage.removeItem(openKey); else localStorage.setItem(openKey, originalOpen);
}
beforeEach(() => {
  restore(); lanes.length = 0; bodies = []; unexpected = []; mutations = []; links = []; notices = []; mobile = false; responseStatus = 200; uploadCount = 0;
  sessions = { activeThread: chatThread({ id: threadId }), sessions: [chatThread({ id: threadId })], newSession: chatThread({ id: "new" }), messages: [] };
  window.matchMedia = (query) => ({ get matches() { return query.includes("max-width") && mobile; }, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false });
  spies.push(spyOn(i18next, "t").mockReturnValue("Fixture composer feedback"));
  spies.push(spyOn(toast, "info").mockImplementation((...args) => { notices.push(args); return "fixture-stop-notice"; }));
  useChatStore.setState({ activeChatId: chat.id, draft: "Untouched RP draft", generations: {}, editingMessageId: null });
  seedShellStores({ activeChat: chat, activeBranch: branch, profiles: [wireProviderProfile({ id: "p1", isActive: true, defaultModel: "model",
    cachedModels: { models: [{ id: "model", label: "Fixture model", capabilities: { tools: true, vision: false } }], cachedAt: "2026-01-01" } })],
    agentKinds: { [kind]: { agentKind: kind, providerProfileId: null, modelName: null, defaultProfileId: null,
      updatedAt: "", servesChatModes: ["rp"], autoCompactDefault: true } } });
  useSnapshotStore.setState({ allCharacters: [wireCharacter({ id: "hero", name: "Pinned hero" })] });
  useAgentTurnStore.setState({ turnsByThread: {}, feedByThread: {}, todoByThread: {} });
  useAgentStreamingStore.setState({ streaming: {} });
  useAgentLiveStreamStore.setState({ liveByThread: {} }); useAgentReviewRoundStore.setState({ roundsByThread: {} });
  useSidechatVariantAttachmentsStore.setState({ pendingByChatBranch: {} });
  useSidechatQuoteStore.setState({ scope: null, quotes: [], delivery: null }); useSidechatQuoteStore.getState().activate(ownerKey, threadId);
  const router = shellRouter({ agentChats: sessions, custom: ({ path, method, init }) => {
    if (method === "GET" && path === `/api/agent/chats/${chat.id}/${kind}/settings`) {
      return jsonResponse({ chatId: chat.id, agentKind: kind, profileId: null, updatedAt: null } satisfies AgentChatSettingsWire);
    }
    if (method === "GET" && path === `/api/agent/kinds/${kind}/profiles/builtin/model`) return jsonResponse({ model: null });
    if (method === "GET" && path === "/api/copilot/profiles") return jsonResponse({ profiles: [] });
    if (method === "GET" && path.endsWith("/agent-runs")) return jsonResponse([]);
    if (method === "GET" && path.endsWith("/feed")) return jsonResponse(agentFeedPageFromMessages(threadId, []));
    if (method === "POST" && path.endsWith("/assets/upload")) return jsonResponse({ assetId: `asset-${++uploadCount}`, url: "fixture", tokenCount: 5 });
    if (method === "POST" && path.endsWith("/stop")) {
      const active = lanes.at(-1);
      if (active === undefined) throw new Error("Stop requires an actual owned stream");
      // Server-owned Stop acknowledges the request, then relays its terminal
      // abort; it does not locally abort the client's subscribed reader.
      active.emit("abort", { partialLength: 0 }); active.close();
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && path.endsWith("/stream")) {
      const body: unknown = JSON.parse(String(init?.body));
      if (!isRecord(body)) throw new Error("A stream request must be a record");
      bodies.push(body);
      if (responseStatus !== 200) return jsonResponse({ error: { message: "Fixture admission failure" } }, responseStatus);
      const lane = responseLane(); lanes.push(lane); return lane.response;
    }
    return null;
  } });
  globalThis.fetch = testFetch(async (input, init) => {
    const url = new URL(String(input), "http://gateway.test");
    url.pathname = url.pathname.replace(/^\/null(?=\/api\/)/, "");
    if (init?.method && init.method !== "GET") mutations.push(`${init.method} ${url.pathname}`);
    const response = await router(url.href, init);
    if (response.status === 500) { unexpected.push(`${init?.method ?? "GET"} ${url.pathname}`); throw new Error(await response.text()); }
    return response;
  });
});
afterEach(async () => {
  await act(async () => { for (const lane of lanes) lane.finish(); await flushSessionLoad(); });
  cleanup();
  await act(async () => { await flushSessionLoad(); });
  expect(unexpected).toEqual([]);
});
afterAll(restore);

type View = ReturnType<typeof render>;
function ui(phone: boolean) {
  return <TooltipProvider><VirtuosoMockContext.Provider value={{ viewportHeight: 400, itemHeight: 40 }}>
    <AgentShell kind={kind} owner={owner} isMobile={phone} />
  </VirtuosoMockContext.Provider></TooltipProvider>;
}
async function mount(phone: boolean) {
  if (sessions.activeThread !== null) {
    const current = sessions.activeThread;
    if (!isRecord(current)) throw new Error("The mounted thread fixture must be a wire record");
    const active = { ...current, contextLinks: links };
    sessions.activeThread = active;
    sessions.sessions = sessions.sessions.map((session) => {
      if (!isRecord(session)) throw new Error("A session fixture must be a wire record");
      return session.id === current.id ? active : session;
    });
  }
  mobile = phone; const view = render(ui(phone));
  await waitFor(() => expect(view.getByRole("button", { name: "sidechat_search_title" })).toBeDefined());
  await act(async () => { await flushSessionLoad(); });
  return view;
}
function input(view: View): HTMLTextAreaElement {
  const node = view.getByTestId("copilot-chat-input");
  if (!(node instanceof HTMLTextAreaElement)) throw new Error("The real controlled composer textarea is required");
  return node;
}
function stage(text = literal) {
  const state = useSidechatQuoteStore.getState();
  const scope = state.scope;
  if (scope === null) throw new Error("A real quote destination must be bound");
  act(() => { expect(state.stage(scope, frozenInput(text), "").ok).toBe(true); });
  return useSidechatQuoteStore.getState().quotes.at(-1)!;
}
function attached(view: View) { return within(view.getByTestId("agent-attached-row")); }
async function attach(view: View, name: string) {
  const picker = view.container.querySelector('input[type="file"]');
  if (!(picker instanceof HTMLInputElement)) throw new Error("The real file picker is required");
  fireEvent.change(picker, { target: { files: [new File(["Fixture notes"], name, { type: "text/plain" })] } });
  await waitFor(() => expect(attached(view).getByText(name)).toBeDefined());
}
function setText(view: View, text: string) { fireEvent.change(input(view), { target: { value: text } }); }
function send(view: View) { fireEvent.click(view.getByTestId("copilot-send-btn")); }
async function saved(index = 0) {
  await act(async () => { lanes[index]!.emit("user-message-saved", { messageId: `own-user-${index}` }); await flushSessionLoad(); });
}
async function finish(view: View, index = 0) {
  await act(async () => { lanes[index]!.finish(); await flushSessionLoad(); });
  await waitFor(() => expect(view.queryByTestId("copilot-cancel-btn")).toBeNull());
}
function publishAsk() {
  useAgentTurnStore.getState().upsertActivity(kind, threadId, { toolCallId: "ask", toolName: "ask_user", status: "done",
    ask: { question: "Which scene?", options: ["Morning", "Evening"], recommended: "Morning", status: "awaiting_answer" } });
  useAgentTurnStore.getState().appendActivityRef(kind, threadId, "ask");
}
function lifecycle() {
  const value = getAgentHost(kind).sessionLifecycle;
  if (!value) throw new Error("The actual sidechat session lifecycle is required");
  return value;
}

for (const phone of [false, true]) describe(`real ${phone ? "mobile" : "desktop"} quote composer`, () => {
  it("mounts the shared literal inspector and removal beside independent pins, whole variants and files", async () => {
    links = [{ targetType: "character", targetId: "hero" }];
    useSidechatVariantAttachmentsStore.getState().attachVariants(chat.id, branch.id,
      [{ messageId: "whole-row", variantId: "whole-v", variantNumber: 2, selected: true }]);
    const view = await mount(phone); await attach(view, "kept.md"); const quote = stage();
    const strip = view.getByTestId("agent-attached-row");
    expect(strip.contains(view.getByRole("group", { name: "sidechat_quote_drafts" }))).toBe(true);
    expect(strip.contains(view.getByTestId("sidechat-variant-chip-whole-row-whole-v"))).toBe(true);
    expect(strip.contains(view.getByTestId("copilot-context-pill-character-hero"))).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "sidechat_quote_inspect" }));
    expect(view.getByTestId("sidechat-quote-text").textContent).toBe(literal);
    fireEvent.click(view.getByRole("button", { name: "close" }));
    fireEvent.click(view.getByRole("button", { name: "sidechat_quote_remove_source" }));
    expect(useSidechatQuoteStore.getState().quotes.some((value) => value.id === quote.id)).toBe(false);
    expect(attached(view).getByText("kept.md")).toBeDefined();
    expect(view.getByTestId("copilot-context-pill-character-hero")).toBeDefined();
    expect(view.getByTestId("sidechat-variant-chip-whole-row-whole-v")).toBeDefined();
    expect(bodies).toEqual([]); expect(useChatStore.getState().draft).toBe("Untouched RP draft");
  });

  for (const question of ["", "  Why this passage? \n\t"]) it(`sends ${question ? "quote plus untrimmed text" : "quote-only"} and clears only after its own save`, async () => {
    const view = await mount(phone), node = input(view); stage(); setText(view, question);
    const expected = formatSidechatQuotes(useSidechatQuoteStore.getState().quotes, question);
    expect(view.getByTestId("copilot-send-btn").hasAttribute("disabled")).toBe(false);
    send(view);
    expect(input(view)).toBe(node); expect(node.value).toBe(question);
    expect(useSidechatQuoteStore.getState().quotes).toHaveLength(1);
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]!.content).toBe(expected);
    expect(Object.keys(bodies[0]!)).toEqual(["content", "providerProfileId", "model"]);
    if (!question) await waitFor(() => {
      // Assert the actual optimistic rendering, not whether the parser seam
      // happened to run again for a previously rendered markdown document.
      const paragraphs = Array.from(view.container.querySelectorAll(".md-content blockquote p"), (node) => node.textContent);
      expect(paragraphs).toEqual([frozenInput(literal).label, literal]);
      expect(view.container.querySelector(".md-content :is(a,img)")).toBeNull();
    });
    fireEvent.keyDown(node, { key: "Enter" });
    expect(bodies).toHaveLength(1);
    await saved();
    await waitFor(() => expect(useSidechatQuoteStore.getState().quotes).toHaveLength(0));
    expect(node.value).toBe("");
    await finish(view);
  });

  for (const outcome of ["error", "stop"]) it(`keeps newer text/files/selections after saved-then-${outcome}`, async () => {
    const view = await mount(phone); stage(); setText(view, "Original question"); await attach(view, "old.md");
    const expected = formatSidechatQuotes(useSidechatQuoteStore.getState().quotes, "Original question");
    send(view);
    expect(input(view).value).toBe("Original question"); expect(attached(view).getByText("old.md")).toBeDefined();
    await waitFor(() => expect(bodies).toHaveLength(1));
    const next = stage("A later selection"); setText(view, "Newer question"); await attach(view, "new.md");
    expect(bodies[0]!.content).toBe(expected);
    expect(experienceCopilotStreamRequestSchema.parse(bodies[0]).attachments?.map((value) => value.name)).toEqual(["old.md"]);
    await saved();
    await waitFor(() => expect(attached(view).queryByText("old.md")).toBeNull());
    expect(input(view).value).toBe("Newer question"); expect(attached(view).getByText("new.md")).toBeDefined();
    expect(useSidechatQuoteStore.getState().quotes.map((value) => value.id)).toEqual([next.id]);
    if (outcome === "stop") {
      fireEvent.click(view.getByTestId("copilot-cancel-btn"));
      expect(notices).toEqual([["Fixture composer feedback"]]);
    }
    else await act(async () => { lanes[0]!.emit("error", { message: "Fixture provider failed" }); lanes[0]!.close(); await flushSessionLoad(); });
    await waitFor(() => expect(view.queryByTestId("copilot-cancel-btn")).toBeNull());
    expect(input(view).value).toBe("Newer question"); expect(attached(view).getByText("new.md")).toBeDefined();
    expect(useSidechatQuoteStore.getState().quotes.map((value) => value.id)).toEqual([next.id]);
    expect(useSidechatQuoteStore.getState().delivery).toBeNull();
  });

  it("keeps the frozen input unconfirmed when server Stop finishes without an own-save receipt", async () => {
    const view = await mount(phone); const quote = stage(); setText(view, "Stopped question"); await attach(view, "stopped.md");
    send(view); await waitFor(() => expect(bodies).toHaveLength(1));
    fireEvent.click(view.getByTestId("copilot-cancel-btn"));
    await waitFor(() => expect(view.queryByTestId("copilot-cancel-btn")).toBeNull());
    expect(input(view).value).toBe("Stopped question"); expect(attached(view).getByText("stopped.md")).toBeDefined();
    expect(useSidechatQuoteStore.getState().quotes.map((value) => value.id)).toEqual([quote.id]);
    expect(useSidechatQuoteStore.getState().delivery?.status).toBe("unconfirmed");
    expect(view.getByText("sidechat_quote_unconfirmed")).toBeDefined();
    expect(view.getByTestId("copilot-send-btn").hasAttribute("disabled")).toBe(true);
    expect(notices).toEqual([["Fixture composer feedback"]]);
  });

  for (const status of [400, 503, 200]) it(`retains original input on ${status === 200 ? "receiptless completion" : `HTTP ${status}`}`, async () => {
    responseStatus = status;
    const view = await mount(phone); const quote = stage(); setText(view, "Retain this question"); await attach(view, "retain.md");
    send(view);
    expect(input(view).value).toBe("Retain this question"); expect(attached(view).getByText("retain.md")).toBeDefined();
    await waitFor(() => expect(bodies).toHaveLength(1));
    if (status === 200) await finish(view);
    else await waitFor(() => expect(view.queryByTestId("copilot-cancel-btn")).toBeNull());
    expect(input(view).value).toBe("Retain this question"); expect(attached(view).getByText("retain.md")).toBeDefined();
    expect(useSidechatQuoteStore.getState().quotes.map((value) => value.id)).toEqual([quote.id]);
    expect(useSidechatQuoteStore.getState().delivery?.status ?? null).toBe(status === 400 ? null : "unconfirmed");
    expect(view.getByTestId("copilot-send-btn").hasAttribute("disabled")).toBe(status !== 400);
    if (status !== 400) {
      fireEvent.click(view.getByRole("button", { name: "sidechat_quote_remove_source" }));
      expect(view.getByText("sidechat_quote_unconfirmed")).toBeDefined();
      expect(view.getByTestId("copilot-send-btn").hasAttribute("disabled")).toBe(true);
      fireEvent.keyDown(input(view), { key: "Enter" }); expect(bodies).toHaveLength(1);
    }
  });

  it("does not erase a newer local text A-B-A even when the final string matches", async () => {
    const view = await mount(phone); stage(); setText(view, "Same question"); send(view);
    expect(input(view).value).toBe("Same question");
    await waitFor(() => expect(bodies).toHaveLength(1));
    act(() => { setText(view, "Replacement"); setText(view, "Same question"); });
    await saved();
    await waitFor(() => expect(useSidechatQuoteStore.getState().quotes).toHaveLength(0));
    expect(input(view).value).toBe("Same question"); await finish(view);
  });

  it("cannot clear a successor composer after a same-session breakpoint remount", async () => {
    const view = await mount(phone); const first = stage(); setText(view, "Old composer"); send(view);
    await waitFor(() => expect(bodies).toHaveLength(1));
    const oldNode = input(view); mobile = !phone; view.rerender(ui(!phone));
    expect(input(view)).not.toBe(oldNode); setText(view, "Successor composer");
    const next = stage("Successor quote");
    expect(useSidechatQuoteStore.getState().quotes.map((value) => value.id)).toEqual([first.id, next.id]);
    await saved();
    await waitFor(() => expect(useSidechatQuoteStore.getState().quotes.map((value) => value.id)).toEqual([next.id]));
    expect(input(view).value).toBe("Successor composer"); await finish(view);
  });

  it("leaves quotes/files for the next normal message while answering the actual ask", async () => {
    const view = await mount(phone); const quote = stage(); await attach(view, "next-message.md");
    act(publishAsk);
    expect(view.getByText("sidechat_quote_next_answer")).toBeDefined(); setText(view, "  Morning please  "); send(view);
    expect(input(view).value).toBe(""); expect(attached(view).getByText("next-message.md")).toBeDefined();
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(experienceCopilotStreamRequestSchema.parse(bodies[0]).answer).toEqual({ toolCallId: "ask", text: "Morning please" });
    expect(bodies[0]!.content).toBeUndefined(); expect(bodies[0]!.attachments).toBeUndefined();
    expect(useSidechatQuoteStore.getState().delivery).toBeNull();
    expect(useSidechatQuoteStore.getState().quotes.map((value) => value.id)).toEqual([quote.id]); await finish(view);
  });

  it("refuses rather than retargets a prepared quoted send when an ask appears synchronously", async () => {
    const view = await mount(phone); const quote = stage(); setText(view, "Not an answer"); await attach(view, "not-an-answer.md");
    let published = false;
    disposers.push(useSidechatQuoteStore.subscribe((state) => {
      if (!published && state.delivery?.status === "sending") { published = true; publishAsk(); }
    }));
    send(view); await act(async () => { await flushSessionLoad(); });
    expect(published).toBe(true); expect(bodies).toEqual([]);
    expect(input(view).value).toBe("Not an answer"); expect(attached(view).getByText("not-an-answer.md")).toBeDefined();
    expect(useSidechatQuoteStore.getState().delivery).toBeNull();
    expect(useSidechatQuoteStore.getState().quotes.map((value) => value.id)).toEqual([quote.id]);
    expect(view.getByText("sidechat_quote_next_answer")).toBeDefined();
  });

  it("preserves IME/native shortcuts and desktop Enter versus mobile newline", async () => {
    const view = await mount(phone); stage(); setText(view, "Keyboard question");
    expect(fireEvent.keyDown(input(view), { key: "Enter", isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input(view), { key: "Enter", keyCode: 229 })).toBe(true);
    expect(fireEvent.keyDown(input(view), { key: "Enter", shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(input(view), { key: "c", ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(input(view), { key: "f", ctrlKey: true })).toBe(true);
    expect(bodies).toEqual([]); expect(useSidechatQuoteStore.getState().delivery).toBeNull();
    expect(fireEvent.keyDown(input(view), { key: "Enter" })).toBe(phone);
    if (phone) { expect(bodies).toEqual([]); send(view); }
    await waitFor(() => expect(bodies).toHaveLength(1)); await saved();
    expect(useSidechatQuoteStore.getState().quotes).toHaveLength(0); await finish(view);
  });

  it("preserves the ordinary path when quote-only destination authority is unavailable", async () => {
    useSnapshotStore.setState({ activeChat: null, activeBranch: null });
    useSidechatQuoteStore.setState({ scope: null, quotes: [], delivery: null });
    const view = await mount(phone); setText(view, "  Ordinary without quotes  ");
    const quoteState = useSidechatQuoteStore.getState();
    expect(view.queryByTestId("agent-composer-content-notice")).toBeNull();
    send(view); expect(input(view).value).toBe("");
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(experienceCopilotStreamRequestSchema.parse(bodies[0]).content).toBe("Ordinary without quotes");
    await saved(); expect(useSidechatQuoteStore.getState()).toBe(quoteState); await finish(view);
  });

  it("preserves ordinary trimming, immediate clearing, file-only defaults and later edits without a quote ticket", async () => {
    const view = await mount(phone); await attach(view, "ordinary.md"); setText(view, "  Ordinary message  "); send(view);
    expect(input(view).value).toBe(""); expect(attached(view).queryByText("ordinary.md")).toBeNull();
    expect(useSidechatQuoteStore.getState().delivery).toBeNull();
    await waitFor(() => expect(bodies).toHaveLength(1)); expect(bodies[0]!.content).toBe("Ordinary message");
    setText(view, "Later ordinary draft"); await saved(); expect(input(view).value).toBe("Later ordinary draft"); await finish(view);
    setText(view, ""); await attach(view, "only-file.md"); send(view);
    expect(attached(view).queryByText("only-file.md")).toBeNull(); await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]!.content).toBeUndefined();
    expect(experienceCopilotStreamRequestSchema.parse(bodies[1]).attachments?.map((value) => value.name)).toEqual(["only-file.md"]);
    await finish(view, 1);
  });

  it("shows aggregate overflow without changing text, files, pins, whole variants or the frozen quote", async () => {
    links = [{ targetType: "character", targetId: "hero" }];
    useSidechatVariantAttachmentsStore.getState().attachVariants(chat.id, branch.id,
      [{ messageId: "whole-row", variantId: "whole-v", variantNumber: 2, selected: true }]);
    const view = await mount(phone); const quote = stage(); await attach(view, "overflow.md"); const text = "x".repeat(50_000); setText(view, text);
    expect(view.getByTestId("copilot-send-btn").hasAttribute("disabled")).toBe(true);
    expect(view.getByText("Fixture composer feedback")).toBeDefined();
    const glyph = view.getByTestId("agent-composer-content-notice").querySelector('[aria-hidden="true"]');
    expect(glyph?.classList.contains("shrink-0")).toBe(true);
    fireEvent.keyDown(input(view), { key: "Enter" });
    expect(input(view).value).toBe(text); expect(attached(view).getByText("overflow.md")).toBeDefined();
    expect(view.getByTestId("copilot-context-pill-character-hero")).toBeDefined();
    expect(view.getByTestId("sidechat-variant-chip-whole-row-whole-v")).toBeDefined();
    expect(useSidechatQuoteStore.getState().quotes.map((value) => value.id)).toEqual([quote.id]);
    expect(useSidechatQuoteStore.getState().delivery).toBeNull(); expect(bodies).toEqual([]);
  });

  it("shows one waiting-session explanation and never creates or sends to another session", async () => {
    sessions.activeThread = null; useSidechatQuoteStore.getState().activate(ownerKey, null); stage();
    useSidechatVariantAttachmentsStore.getState().attachVariants(chat.id, branch.id,
      [{ messageId: "waiting-whole", variantId: "waiting-v", variantNumber: 2, selected: true }]);
    mobile = phone; const view = render(ui(phone));
    await act(async () => { await flushSessionLoad(); });
    expect(view.getAllByText("sidechat_quote_waiting_session")).toHaveLength(1);
    expect(view.getByText("agent_new_session")).toBeDefined();
    expect(view.getByTestId("sidechat-variant-chip-waiting-whole-waiting-v")).toBeDefined();
    expect(view.queryByTestId("agent-composer-content-notice")).toBeNull();
    // Preserve the real empty-session shell: read-only quotes, no input yet.
    expect(view.queryByTestId("copilot-send-btn")).toBeNull();
    expect(useSidechatQuoteStore.getState().scope?.threadId).toBeNull();
    expect(bodies).toEqual([]); expect(mutations).toEqual([]);
  });

  it("keeps the actual mounted draft reader after same-destination generation A-B-A", async () => {
    const view = await mount(phone); const text = "x".repeat(50_000); setText(view, text);
    act(() => { lifecycle().onResolved?.(owner, "other"); lifecycle().onResolved?.(owner, threadId); });
    const destination = captureSidechatQuoteDestination();
    if (!destination) throw new Error("The actual destination is required");
    let result: Awaited<ReturnType<typeof routeSidechatSelectionQuote>> | undefined;
    await act(async () => { result = await routeSidechatSelectionQuote(destination, frozenInput("Another fragment")); });
    expect(result).toMatchObject({ ok: false, reason: "too-long" });
    expect(input(view).value).toBe(text); expect(useSidechatQuoteStore.getState().quotes).toEqual([]); expect(bodies).toEqual([]);
  });

  it("does not clear text/files when saved-state subscribers change session A-B-A before the consumer callback", async () => {
    const view = await mount(phone); stage(); setText(view, "Retained after session change"); await attach(view, "new-session.md"); send(view);
    await waitFor(() => expect(bodies).toHaveLength(1));
    let switched = false;
    disposers.push(useSidechatQuoteStore.subscribe((state, previous) => {
      if (!switched && previous.delivery !== null && state.delivery === null) {
        switched = true; lifecycle().onResolved?.(owner, "other"); lifecycle().onResolved?.(owner, threadId);
        const current = useSidechatQuoteStore.getState();
        if (!current.scope) throw new Error("The successor scope is required");
        expect(current.stage(current.scope, frozenInput("Successor generation"), "Retained after session change").ok).toBe(true);
      }
    }));
    await saved();
    await waitFor(() => expect(switched).toBe(true));
    expect(input(view).value).toBe("Retained after session change"); expect(attached(view).getByText("new-session.md")).toBeDefined();
    expect(useSidechatQuoteStore.getState().quotes.map((value) => value.text)).toEqual(["Successor generation"]); await finish(view);
  });
});
