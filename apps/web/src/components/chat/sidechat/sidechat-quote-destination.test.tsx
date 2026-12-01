/**
 * Real sidechat host + shell session authority, with network as the only port.
 * L1: (1) relative imports only; (2) fetch and every seeded store restored in
 * afterEach/afterAll, no registry reset or real i18n init; (3) parked responses
 * and resolved UI/store states, no sleeps; (4) URL parsing, no OS assumptions;
 * (5) shared shell harness + load-time real-spread Tooltip seam; (6) terminal
 * active/error/empty states and exact scope identity; (7) no DB, build, provider
 * generation, filesystem fixture or model discovery (cached provider model).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import type { ReactNode } from "react";
import { brandId, type AgentThreadOwner, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import { testFetch } from "@vibe-tavern/test-fetch";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import { agentFeedPageFromMessages } from "../../../../test/agent-feed-page.js";
import { chatThread, flushSessionLoad, jsonResponse, resetShellStores, seedShellStores, shellRouter } from "../../../../test/agent-shell-harness.js";
import { wireBranch, wireChat, wireProviderProfile } from "../../../../test/wire-fixtures.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { useBootstrapStore } from "../../../stores/api-actions/bootstrap-actions.js";
import { useProviderDataStore } from "../../../stores/provider-data-store.js";
import { useAgentTurnStore } from "../../../stores/agent-turn-store.js";
import { useAgentReviewRoundStore } from "../../../stores/agent-review-store.js";
import { useSidechatQuoteStore } from "../../../stores/sidechat-quote-store.js";
import { agentOwnerKey, getAgentHost } from "../../../lib/agent-host-registry.js";
import { AgentShell } from "../../shared/agent-shell/AgentShell.js";
import "./sidechat-host.js";

useDomEnv();
installI18nContextSeam();
const realTooltip = { ...(await import("../../shared/Tooltip.js")) };
mock.module("../../shared/Tooltip.js", () => ({ ...realTooltip,
  CustomTooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
const realFetch = globalThis.fetch;
const originals = { snapshot: useSnapshotStore.getState(), bootstrap: useBootstrapStore.getState(),
  providers: useProviderDataStore.getState(), turns: useAgentTurnStore.getState(),
  reviews: useAgentReviewRoundStore.getState(), quotes: useSidechatQuoteStore.getState() };
function restore() {
  globalThis.fetch = realFetch;
  useSnapshotStore.setState(originals.snapshot, true);
  useBootstrapStore.setState(originals.bootstrap, true);
  useProviderDataStore.setState(originals.providers, true);
  useAgentTurnStore.setState(originals.turns, true);
  useAgentReviewRoundStore.setState(originals.reviews, true);
  useSidechatQuoteStore.setState(originals.quotes, true);
}
const owner: AgentThreadOwner = { kind: "chat", chatId: "chat-1", branchId: "branch-1", agentKind: "sidechat-ooc" };
const key = agentOwnerKey(owner);
const chat = wireChat({ id: brandId<ChatId>("chat-1"), mode: "rp" });
const branch = wireBranch({ id: brandId<ChatBranchId>("branch-1"), chatId: chat.id });
const input = { text: " Selected text ", label: "Speaker · variant 2",
  source: { kind: "rp" as const, chatId: "chat-1", branchId: "branch-1", messageId: "m1", variantId: "v2" } };
const thread = chatThread({ id: "t1", title: "Current session" });
const nextThread = chatThread({ id: "t2", title: "Another session", archivedAt: "2026-01-01T00:00:00Z" });
let requests: string[] = [];
let activeRead: (() => Response | Promise<Response>) | null = null;
let activateRead: (() => Response | Promise<Response>) | null = null;
let state = { activeThread: thread as typeof thread | null, sessions: [thread, nextThread], newSession: chatThread({ id: "new" }), messages: [] };
const router = shellRouter({ agentChats: state, custom: ({ path, method }) => {
  requests.push(`${method} ${path.replace(/^\/null/, "")}`);
  if (method === "GET" && path.endsWith("/active") && activeRead) return activeRead();
  if (method === "POST" && path.endsWith("/activate")) return activateRead ? activateRead() : jsonResponse(nextThread);
  if (method === "GET" && path.endsWith("/agent-runs")) return jsonResponse([]);
  const id = /\/api\/agent\/threads\/([^/]+)\/feed$/.exec(path)?.[1];
  return id ? jsonResponse(agentFeedPageFromMessages(id, [])) : null;
} });
let render: typeof import("@testing-library/react").render;
let act: typeof import("@testing-library/react").act;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let waitFor: typeof import("@testing-library/react").waitFor;
let cleanup: typeof import("@testing-library/react").cleanup;
beforeAll(async () => { ({ render, act, fireEvent, waitFor, cleanup } = await import("@testing-library/react")); });
beforeEach(() => {
  restore(); resetShellStores();
  useSidechatQuoteStore.setState({ scope: null, quotes: [], delivery: null });
  seedShellStores({ activeChat: chat, activeBranch: branch, profiles: [wireProviderProfile({ id: "p1", isActive: true,
    defaultModel: "m1", cachedModels: { models: [{ id: "m1", label: "Model One", capabilities: { tools: true } }], cachedAt: "2026-01-01" } })] });
  state.activeThread = thread; state.sessions = [thread, nextThread]; requests = []; activeRead = null; activateRead = null;
  globalThis.fetch = testFetch(router);
});
afterEach(() => { cleanup(); restore(); });
afterAll(restore);
function stage(threadId: string | null) {
  const store = useSidechatQuoteStore.getState();
  const scope = store.activate(key, threadId);
  expect(store.stage(scope, input).ok).toBe(true);
  return { scope, quote: useSidechatQuoteStore.getState().quotes[0]! };
}
function deferred() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}
function shell(isMobile = false) { return <AgentShell kind="sidechat-ooc" owner={owner} isMobile={isMobile} />; }
// Enter act before the shared drain's dynamic RTL import can yield to reads.
const drain = () => act(async () => { await flushSessionLoad(); });
const starts = () => requests.filter((r) => /^POST .*\/session$/.test(r));

describe("quote destination — real shell lifecycle", () => {
  for (const mobile of [false, true]) it(`binds only the actual active read and preserves same-session remount (${mobile})`, async () => {
    const { scope, quote } = stage(null); const gate = deferred(); activeRead = () => gate.promise;
    const view = render(shell(mobile)); await drain();
    expect(requests.some((r) => r.endsWith("/active"))).toBe(true);
    expect(useSidechatQuoteStore.getState().scope).toBe(scope); expect(starts()).toEqual([]);
    await act(async () => { gate.resolve(jsonResponse(thread)); await flushSessionLoad(); });
    expect(useSidechatQuoteStore.getState().scope?.threadId).toBe("t1");
    const bound = useSidechatQuoteStore.getState().scope;
    expect(bound?.generation).toBe(scope.generation); expect(useSidechatQuoteStore.getState().quotes).toEqual([quote]);
    expect(view.getByTestId("copilot-chat-input")).toBeTruthy();
    view.unmount(); activeRead = null;
    const remount = render(shell(!mobile)); await drain();
    expect(remount.getByTestId("copilot-chat-input")).toBeTruthy();
    expect(useSidechatQuoteStore.getState().scope).toBe(bound); expect(useSidechatQuoteStore.getState().quotes[0]).toBe(quote);
    expect(starts()).toEqual([]);
  });
  it("does not create a missing session for a quote; explicit New session binds it", async () => {
    const { scope, quote } = stage(null); state.activeThread = null;
    const view = render(shell()); await drain();
    expect(starts()).toEqual([]); expect(useSidechatQuoteStore.getState().scope).toBe(scope);
    expect(view.queryByTestId("copilot-chat-input")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "agent_new_session" }));
    await waitFor(() => expect(useSidechatQuoteStore.getState().scope?.threadId).toBe("new"));
    expect(starts()).toHaveLength(1); expect(useSidechatQuoteStore.getState().quotes[0]).toBe(quote);
    expect(view.getByTestId("copilot-chat-input")).toBeTruthy();
  });
  it("keeps ordinary automatic creation unchanged when there is no quote intent", async () => {
    state.activeThread = null; const view = render(shell()); await drain();
    expect(starts()).toHaveLength(1); expect(view.getByTestId("copilot-chat-input")).toBeTruthy();
  });
  it("retains unresolved quotes on a failed active read and binds only the explicit retry", async () => {
    const { scope, quote } = stage(null); activeRead = () => jsonResponse({ error: { message: "Read refused" } }, 500);
    const view = render(shell()); await drain();
    expect(view.getByText("Read refused")).toBeTruthy(); expect(useSidechatQuoteStore.getState().scope).toBe(scope);
    expect(starts()).toEqual([]); activeRead = null;
    fireEvent.click(view.getByRole("button", { name: "agent_retry" }));
    await waitFor(() => expect(useSidechatQuoteStore.getState().scope?.threadId).toBe("t1"));
    expect(useSidechatQuoteStore.getState().quotes[0]).toBe(quote);
  });
  it("clears a hidden owner's quotes synchronously across canonical branch A-B-A", () => {
    const { scope } = stage("t1");
    useSnapshotStore.setState({ activeBranch: wireBranch({ id: brandId<ChatBranchId>("branch-2"), chatId: chat.id }) });
    expect(useSidechatQuoteStore.getState().quotes).toEqual([]);
    useSnapshotStore.setState({ activeBranch: branch });
    expect(useSidechatQuoteStore.getState().stage(scope, input)).toEqual({ ok: false, reason: "scope" });
  });
  it("ignores a disposed active read even after the same owner has remounted", async () => {
    stage(null); const gate = deferred(); activeRead = () => gate.promise;
    const old = render(shell()); await drain();
    expect(requests.some((r) => r.endsWith("/active"))).toBe(true);
    old.unmount(); activeRead = () => jsonResponse(nextThread);
    const current = render(shell()); await drain();
    expect(useSidechatQuoteStore.getState().scope?.threadId).toBe("t2");
    const { scope, quote } = stage("t2");
    await act(async () => { gate.resolve(jsonResponse(thread)); await flushSessionLoad(); });
    expect(current.getByTestId("copilot-chat-input")).toBeTruthy();
    expect(useSidechatQuoteStore.getState().scope).toBe(scope); expect(useSidechatQuoteStore.getState().quotes[0]).toBe(quote);
    expect(starts()).toEqual([]);
  });
  it("restarts actual resolution after canonical A-B-A even when React never mounted the intermediate owner", async () => {
    stage(null); const gate = deferred(); activeRead = () => gate.promise;
    render(shell()); await drain();
    activeRead = () => jsonResponse(nextThread);
    act(() => {
      useSnapshotStore.setState({ activeBranch: wireBranch({ id: brandId<ChatBranchId>("branch-2"), chatId: chat.id }) });
      useSnapshotStore.setState({ activeBranch: branch });
    });
    const { quote } = stage(null); await drain();
    await act(async () => { gate.resolve(jsonResponse(thread)); await flushSessionLoad(); });
    expect(useSidechatQuoteStore.getState().scope?.threadId).toBe("t2");
    expect(useSidechatQuoteStore.getState().quotes[0]).toBe(quote);
    expect(requests.filter((r) => r.endsWith("/active"))).toHaveLength(2);
    expect(starts()).toEqual([]);
  });
  it("binds only a successful explicit session switch; a refusal retains the exact quote batch", async () => {
    const { scope, quote } = stage("t1");
    const view = render(shell()); await drain();
    activateRead = () => jsonResponse({ error: { message: "Switch refused" } }, 500);
    fireEvent.click(view.getByRole("button", { name: "agent_switch_session" }));
    fireEvent.click(view.getByText("Another session")); await drain();
    expect(useSidechatQuoteStore.getState().scope).toBe(scope);
    expect(useSidechatQuoteStore.getState().quotes[0]).toBe(quote);
    activateRead = null;
    expect(view.getByRole("button", { name: "agent_switch_session" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(view.getByText("Another session")); await drain();
    expect(useSidechatQuoteStore.getState().scope?.threadId).toBe("t2");
    expect(useSidechatQuoteStore.getState().quotes).toEqual([]);
    expect(useSidechatQuoteStore.getState().stage(scope, input)).toEqual({ ok: false, reason: "scope" });
    expect(starts()).toEqual([]);
  });
  it("a superseded switch cannot consume or retarget selections staged for its successor", async () => {
    stage("t1"); const third = chatThread({ id: "t3", title: "Third session" });
    state.sessions = [thread, nextThread, third];
    const gate = deferred(); activateRead = () => gate.promise;
    const view = render(shell()); await drain();
    fireEvent.click(view.getByRole("button", { name: "agent_switch_session" }));
    fireEvent.click(view.getByText("Another session")); await drain();
    expect(useSidechatQuoteStore.getState().scope?.threadId).toBe("t1");
    activateRead = () => jsonResponse(third);
    fireEvent.click(view.getByText("Third session")); await drain();
    expect(useSidechatQuoteStore.getState().scope?.threadId).toBe("t3");
    const { scope, quote } = stage("t3");
    await act(async () => { gate.resolve(jsonResponse(nextThread)); await flushSessionLoad(); });
    expect(useSidechatQuoteStore.getState().scope).toBe(scope);
    expect(useSidechatQuoteStore.getState().quotes[0]).toBe(quote);
    expect(view.getByRole("button", { name: "agent_switch_session" }).textContent).toContain("Third session");
    expect(starts()).toEqual([]);
  });
  it("clears the actual owner on chat removal, but not equal snapshot reingestion", () => {
    const { scope, quote } = stage("t1");
    useSnapshotStore.setState({ activeChat: { ...chat }, activeBranch: { ...branch } });
    expect(useSidechatQuoteStore.getState().scope).toBe(scope); expect(useSidechatQuoteStore.getState().quotes[0]).toBe(quote);
    useSnapshotStore.setState({ activeChat: null, activeBranch: null });
    expect(useSidechatQuoteStore.getState().scope).toBeNull(); expect(useSidechatQuoteStore.getState().quotes).toEqual([]);
  });
  it("exposes a session lifecycle without changing the chat-only host into an editor bridge", () => {
    expect(getAgentHost("sidechat-ooc").sessionLifecycle).toBeDefined();
    expect(getAgentHost("sidechat-ooc").renderEditorPane).toBeUndefined();
  });
});
