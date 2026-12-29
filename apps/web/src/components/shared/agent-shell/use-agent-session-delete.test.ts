import { beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import type {
  AgentChatSessionDeleteResult,
  AgentThreadEventWire,
  CopilotTodoItem,
  ExperienceCopilotContextLink,
  ExperienceCopilotMessageWire,
  ExperienceCopilotThreadWire,
} from "@vibe-tavern/api-contracts";
import type { AgentThreadOwner } from "@vibe-tavern/domain";
import { useDomEnv } from "../../../../test/dom-env.js";
import { RpcError } from "../../../api/unwrap.js";
import { agentThreadKey, type AgentHostTransport } from "../../../lib/agent-host-registry.js";
import { useAgentTurnStore } from "../../../stores/agent-turn-store.js";
import { useAgentLiveStreamStore } from "../../../stores/agent-live-stream-store.js";
import { useAgentPendingReviewStore } from "../../../stores/agent-pending-review-store.js";
import { useAgentReviewOutcomeStore } from "../../../stores/agent-review-outcome-store.js";
import { useAgentReviewRoundStore } from "../../../stores/agent-review-store.js";
import { useDirectorSwipeDraftStore } from "../../../stores/director-swipe-draft-store.js";
import type { UseAgentSessionDeleteArgs } from "./use-agent-session-delete.js";

useDomEnv();

let renderHook: typeof import("@testing-library/react").renderHook;
let act: typeof import("@testing-library/react").act;
let useAgentSessionDelete: typeof import("./use-agent-session-delete.js").useAgentSessionDelete;
let clearDeletedAgentThreadState: typeof import("./use-agent-session-delete.js").clearDeletedAgentThreadState;

beforeAll(async () => {
  ({ renderHook, act } = await import("@testing-library/react"));
  ({ useAgentSessionDelete, clearDeletedAgentThreadState } = await import("./use-agent-session-delete.js"));
});

const KIND = "sidechat-ooc";
const OWNER: AgentThreadOwner = { kind: "chat", chatId: "chat-1", branchId: "branch-1", agentKind: KIND };

function thread(id: string, over: Partial<ExperienceCopilotThreadWire> = {}): ExperienceCopilotThreadWire {
  return {
    id,
    scriptId: null,
    draftSessionId: null,
    title: id,
    archivedAt: null,
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
    metrics: null,
    contextLinks: [],
    todo: [],
    ...over,
  };
}

function makeHarness(overrides: Partial<UseAgentSessionDeleteArgs> = {}) {
  let activeId: string | null = overrides.threadId !== undefined ? overrides.threadId : "t2";
  let sessions: ExperienceCopilotThreadWire[] = overrides.sessions ?? [
    thread("t2", { title: "Dup" }),
    thread("t1", { title: "Dup", archivedAt: "2026-12-29T00:00:00.000Z" }),
  ];
  let messages: ExperienceCopilotMessageWire[] = [];
  let events: AgentThreadEventWire[] = [];
  let contextLinks: ExperienceCopilotContextLink[] = [];
  let todo: CopilotTodoItem[] | undefined = undefined;
  let seq = 0;
  let lastGuard: ((id?: string | null) => boolean) | null = null;
  const deletedIdsRef = { current: new Set<string>() };
  const ownerRef = { current: OWNER };

  const transport: Pick<AgentHostTransport, "deleteSession" | "listMessages"> = {
    deleteSession: mock(async (): Promise<AgentChatSessionDeleteResult> => ({
      deletedThreadId: "t1",
      wasActive: false,
      sessions: [thread("t2", { title: "Dup" })],
      activeThread: thread("t2", { title: "Dup" }),
    })),
    listMessages: mock(async (): Promise<ExperienceCopilotMessageWire[]> => [{
      id: "m1",
      threadId: "t1",
      role: "user",
      content: "hi",
      toolCallsJson: null,
      toolCallId: null,
      reasoning: null,
      reasoningDurationMs: null,
      createdAt: "2026-12-29T00:00:00.000Z",
    }]),
  };

  const fetchEvents = mock(async () => [] as AgentThreadEventWire[]);
  const fetchSessions = mock(async () => {});
  const loadSession = mock(async () => {});
  const beginSessionOperation = mock(() => {
    const mine = ++seq;
    const guard = (nextId?: string | null) => {
      void nextId;
      return mine === seq;
    };
    lastGuard = guard;
    return guard;
  });

  const args: UseAgentSessionDeleteArgs = {
    kind: KIND,
    ownerRef,
    transport,
    sessions,
    threadId: activeId,
    isPagedFeed: false,
    isSending: false,
    deletedIdsRef,
    beginSessionOperation,
    setThreadId: mock((v) => { activeId = typeof v === "function" ? v(activeId) : v; }),
    setContextLinks: mock((v) => { contextLinks = typeof v === "function" ? v(contextLinks) : v; }),
    setThreadTodo: mock((v) => { todo = typeof v === "function" ? v(todo) : v; }),
    setMessages: mock((v) => { messages = typeof v === "function" ? v(messages) : v; }),
    setEvents: mock((v) => { events = typeof v === "function" ? v(events) : v; }),
    setSessions: mock((v) => { sessions = typeof v === "function" ? v(sessions) : v; }),
    fetchEvents,
    fetchSessions,
    loadSession,
    t: ((key: string) => key) as UseAgentSessionDeleteArgs["t"],
    ...overrides,
  };

  return {
    args,
    transport,
    deletedIdsRef,
    fetchEvents,
    fetchSessions,
    loadSession,
    beginSessionOperation,
    getState: () => ({ activeId, sessions, messages, events, contextLinks, todo, lastGuard }),
  };
}

beforeEach(() => {
  useAgentTurnStore.setState({ turnsByThread: {}, feedByThread: {}, todoByThread: {} });
  useAgentLiveStreamStore.setState({ liveByThread: {} });
  useAgentPendingReviewStore.setState({ summariesByThread: {} });
  useAgentReviewOutcomeStore.setState({ outcomesByThread: {}, supersededByThread: {} });
  useAgentReviewRoundStore.setState({ roundsByThread: {} });
  useDirectorSwipeDraftStore.setState({ draftsByThread: {} });
});

describe("clearDeletedAgentThreadState", () => {
  it("drops only the deleted thread's store entries and keeps siblings intact", () => {
    useAgentTurnStore.getState().setTodo(KIND, "t1", [{ title: "gone", status: "pending" }]);
    useAgentTurnStore.getState().setTodo(KIND, "t2", [{ title: "keep", status: "pending" }]);
    useAgentLiveStreamStore.getState().appendLiveDeltas(KIND, "t1", { text: "stream1", reasoning: "r1" });
    useAgentLiveStreamStore.getState().appendLiveDeltas(KIND, "t2", { text: "stream2", reasoning: "r2" });
    useAgentPendingReviewStore.getState().publish(KIND, "t1", { buffers: [], acceptAll: () => {}, open: () => {} });
    useAgentPendingReviewStore.getState().publish(KIND, "t2", { buffers: [], acceptAll: () => {}, open: () => {} });
    useAgentReviewOutcomeStore.getState().record(KIND, "t1", { target: "rules", roundId: "r1", outcome: "applied" });
    useAgentReviewOutcomeStore.getState().record(KIND, "t2", { target: "rules", roundId: "r2", outcome: "applied" });
    useAgentReviewRoundStore.getState().captureDangling(KIND, "t1", { baseRules: "", baseVisual: "" });
    useAgentReviewRoundStore.getState().captureDangling(KIND, "t2", { baseRules: "", baseVisual: "" });
    useDirectorSwipeDraftStore.getState().setDraft(agentThreadKey(KIND, "t1"), "tc1", "draft1");
    useDirectorSwipeDraftStore.getState().setDraft(agentThreadKey(KIND, "t2"), "tc2", "draft2");

    clearDeletedAgentThreadState(KIND, "t1");

    expect(useAgentTurnStore.getState().getTodo(KIND, "t1")).toEqual([]);
    expect(useAgentTurnStore.getState().getTodo(KIND, "t2")).toEqual([{ title: "keep", status: "pending" }]);
    expect(useAgentLiveStreamStore.getState().liveByThread[agentThreadKey(KIND, "t1")]).toBeUndefined();
    expect(useAgentLiveStreamStore.getState().liveByThread[agentThreadKey(KIND, "t2")]?.text).toBe("stream2");
    expect(useAgentPendingReviewStore.getState().summariesByThread[agentThreadKey(KIND, "t1")]).toBeUndefined();
    expect(useAgentPendingReviewStore.getState().summariesByThread[agentThreadKey(KIND, "t2")]).toBeDefined();
    expect(useAgentReviewOutcomeStore.getState().outcomesByThread[agentThreadKey(KIND, "t1")]).toBeUndefined();
    expect(useAgentReviewOutcomeStore.getState().outcomesByThread[agentThreadKey(KIND, "t2")]).toBeDefined();
    expect(useAgentReviewRoundStore.getState().roundsByThread[agentThreadKey(KIND, "t1")]).toBeUndefined();
    expect(useAgentReviewRoundStore.getState().roundsByThread[agentThreadKey(KIND, "t2")]).toBeDefined();
    expect(useDirectorSwipeDraftStore.getState().draftsByThread[agentThreadKey(KIND, "t1")]).toBeUndefined();
    expect(useDirectorSwipeDraftStore.getState().draftsByThread[agentThreadKey(KIND, "t2")]?.tc2).toBe("draft2");
  });
});

describe("useAgentSessionDelete", () => {
  it("cancel leaves all state untouched", async () => {
    const h = makeHarness();
    const { result } = renderHook(() => useAgentSessionDelete(h.args));

    act(() => result.current.requestDelete("t1", "Dup"));
    expect(result.current.pendingDelete?.threadId).toBe("t1");

    act(() => result.current.cancelDelete());
    expect(result.current.pendingDelete).toBeNull();
    expect(h.transport.deleteSession).not.toHaveBeenCalled();
    expect(h.getState().activeId).toBe("t2");
  });

  it("deleting an archived sibling keeps active thread, messages, and events untouched and records deletedId", async () => {
    const h = makeHarness();
    const { result } = renderHook(() => useAgentSessionDelete(h.args));

    act(() => result.current.requestDelete("t1", "Dup"));
    await act(async () => { await result.current.confirmDelete(); });

    expect(h.transport.deleteSession).toHaveBeenCalledWith(OWNER, "t1");
    expect(h.deletedIdsRef.current.has("t1")).toBe(true);
    expect(h.getState().activeId).toBe("t2");
    expect(h.getState().sessions.map((s) => s.id)).toEqual(["t2"]);
    expect(h.transport.listMessages).not.toHaveBeenCalled();
    expect(h.beginSessionOperation).not.toHaveBeenCalled();
  });

  it("deleting the active session switches to the authoritative fallback and invalidates earlier reads", async () => {
    const h = makeHarness({ threadId: "t2" });
    (h.transport.deleteSession as ReturnType<typeof mock>).mockResolvedValueOnce({
      deletedThreadId: "t2",
      wasActive: true,
      sessions: [thread("t1", { title: "Dup" })],
      activeThread: thread("t1", { title: "Dup" }),
    });
    const staleGuard = h.beginSessionOperation();
    const { result } = renderHook(() => useAgentSessionDelete(h.args));

    act(() => result.current.requestDelete("t2", "Dup"));
    await act(async () => { await result.current.confirmDelete(); });

    expect(staleGuard()).toBe(false);
    expect(h.getState().activeId).toBe("t1");
    expect(h.transport.listMessages).toHaveBeenCalledWith("t1");
    expect(h.fetchEvents).toHaveBeenCalledWith("t1");
    expect(h.deletedIdsRef.current.has("t2")).toBe(true);
  });

  it("deleting the last session clears threadId to null without calling listMessages", async () => {
    const h = makeHarness({ threadId: "t2", sessions: [thread("t2")] });
    (h.transport.deleteSession as ReturnType<typeof mock>).mockResolvedValueOnce({
      deletedThreadId: "t2",
      wasActive: true,
      sessions: [],
      activeThread: null,
    });
    const { result } = renderHook(() => useAgentSessionDelete(h.args));

    act(() => result.current.requestDelete("t2", "t2"));
    expect(result.current.pendingDelete?.isLast).toBe(true);
    await act(async () => { await result.current.confirmDelete(); });

    expect(h.getState().activeId).toBeNull();
    expect(h.getState().sessions).toEqual([]);
    expect(h.transport.listMessages).not.toHaveBeenCalled();
  });

  it("retains the modal with the server error on 409/500 for retry, and closes + refreshes on 404", async () => {
    const h = makeHarness({ threadId: "t2" });
    (h.transport.deleteSession as ReturnType<typeof mock>)
      .mockRejectedValueOnce(new RpcError("Stop the active generation first.", 409))
      .mockRejectedValueOnce(new RpcError("Already deleted.", 404));
    const { result } = renderHook(() => useAgentSessionDelete(h.args));

    act(() => result.current.requestDelete("t1", "Dup"));
    await act(async () => { await result.current.confirmDelete(); });
    expect(result.current.pendingDelete?.error).toBe("Stop the active generation first.");

    await act(async () => { await result.current.confirmDelete(); });
    expect(result.current.pendingDelete).toBeNull();
    expect(h.deletedIdsRef.current.has("t1")).toBe(true);
    expect(h.fetchSessions).toHaveBeenCalledTimes(1);
    expect(h.loadSession).not.toHaveBeenCalled();
  });
});
