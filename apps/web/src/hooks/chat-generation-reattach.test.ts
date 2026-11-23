/** Real app attachment/controller/HTTP/parser/stores; only fetch is doubled. */
import { afterAll, beforeEach, expect, test } from "bun:test";
import { brandId, normalizeInsightsConfig, type CharacterId, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import type { ChatGenerationOperation } from "@vibe-tavern/api-contracts";
import type { AppSnapshot, ProviderProfileRecord } from "../api/types.js";
import { useDomEnv } from "../../test/dom-env.js";
import { wireBranch, wireCharacter, wireChat, wireMessage, wireVariant } from "../../test/wire-fixtures.js";
import { testFetch } from "@vibe-tavern/test-fetch";

useDomEnv();
const { act, renderHook, waitFor } = await import("@testing-library/react");
const { useChatController } = await import("./use-chat-controller.js");
const { useChatGenerationAttachment } = await import("./use-chat-generation-attachment.js");
const { useChatStore } = await import("../stores/chat-store.js");
const { useSnapshotStore } = await import("../stores/snapshot-store.js");
const { useCoauthorTurnStore } = await import("../stores/coauthor-turn-store.js");
const { useProviderStore } = await import("../stores/provider-store.js");
const { useProviderDataStore } = await import("../stores/provider-data-store.js");
const { useGenerationQueueStore } = await import("../stores/generation-queue-store.js");
const { useChatRunActivityStore } = await import("../stores/chat-run-activity-store.js");
const { useIsStreamingTarget } = await import("../stores/chat-selectors.js");
const { cancelQueueJob } = await import("./use-generation-queue.js");

const originalFetch = globalThis.fetch;
const stores = [useChatStore, useSnapshotStore, useCoauthorTurnStore, useProviderStore, useProviderDataStore, useGenerationQueueStore, useChatRunActivityStore] as const;
// Each store's own closure preserves its type; no process-global reset leaks.
const restores = stores.map((store) => {
  const state = store.getState();
  return () => { Reflect.apply(store.setState, store, [state, true]); };
});
beforeEach(() => { globalThis.fetch = originalFetch; restores.forEach((restore) => restore()); });
afterAll(() => { globalThis.fetch = originalFetch; restores.forEach((restore) => restore()); });

const A = brandId<ChatId>("reattach-a"), B = brandId<ChatId>("reattach-b");
function snapshot(chatId: ChatId, mode: "rp" | "coauthor", content?: string): AppSnapshot {
  return {
    activeChat: wireChat({
      id: chatId,
      characterId: brandId<CharacterId>("character"),
      mode,
      insightsConfig: normalizeInsightsConfig({ objectiveEnabled: false, trackerEnabled: false }),
    }),
    character: wireCharacter({ id: "character", name: "Character" }),
    activeBranch: wireBranch({ id: brandId<ChatBranchId>(`branch-${chatId}`), chatId }),
    messages: [
      wireMessage("user", { chatId, branchId: brandId<ChatBranchId>(`branch-${chatId}`), role: "user", authorType: "user", content: "Committed request" }),
      ...(content ? [wireMessage("assistant", { chatId, branchId: brandId<ChatBranchId>(`branch-${chatId}`), role: "assistant", content })] : []),
    ],
  };
}
const frame = (id: number, event: string, data: unknown) => `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((done) => { resolve = done; }), resolve };
}

async function fixture(mode: "rp" | "coauthor", operation: ChatGenerationOperation, run: (h: ReturnType<typeof setup>) => Promise<void>) {
  const h = setup(mode, operation);
  try { await run(h); }
  finally { await act(async () => { h.unmount?.(); h.closeAll(); await Promise.resolve(); }); }
}
function setup(mode: "rp" | "coauthor", operation: ChatGenerationOperation) {
  let active = true, refused = false;
  let current = snapshot(A, mode, operation.messageId ? "Old assistant" : undefined);
  const requests: string[] = [];
  const readers: Array<{ writer: ReadableStreamDefaultController<Uint8Array>; closed: boolean; seq: number }> = [];
  const encoder = new TextEncoder();
  let snapshotOverride: (() => Promise<Response>) | undefined;
  let replayBarrier: Promise<void> | undefined;
  let noRetainedRun = false;
  const context = { ...operation, runId: "run-a", chatId: A, branchId: `branch-${A}` };
  const send = (reader: typeof readers[number], event: string, data: unknown) => {
    if (!reader.closed) reader.writer.enqueue(encoder.encode(frame(++reader.seq, event, data)));
  };
  globalThis.fetch = testFetch(async (input, init) => {
    const url = new URL(String(input), "http://gateway.test");
    const path = url.pathname.slice(url.pathname.indexOf("/api/")), method = init?.method ?? "GET";
    requests.push(`${method} ${path}`);
    if (path === "/api/agent-runs") return Response.json(active ? [{ threadId: `chat:${A}` }] : []);
    if (path === `/api/chats/${A}/generation/stop`) return Response.json({ stopped: true });
    if (path.startsWith(`/api/chats/${A}/queue`)) {
      if (method === "DELETE") return Response.json({ ok: true });
      return Response.json(useGenerationQueueStore.getState().jobsByChat[A] ?? []);
    }
    if (path === `/api/chats/${A}/generation`) {
      if (replayBarrier) await replayBarrier;
      if (noRetainedRun) { current = snapshot(A, mode, "Final reply"); return new Response(null, { status: 204 }); }
      return new Response(new ReadableStream<Uint8Array>({
      start(writer) {
        const reader = { writer, closed: false, seq: 0 };
        readers.push(reader);
        send(reader, "generation-context", context);
        if (operation.operation === "send") send(reader, "user-message-saved", { messageId: "user" });
        send(reader, "generation-metadata", { modelId: "resolved", presetName: "Preset" });
        send(reader, "reasoning-delta", { delta: "Thinking" });
        send(reader, "text-delta", { delta: "Partial reply" });
      },
      cancel() { const reader = readers.at(-1); if (reader) reader.closed = true; },
      }));
    }
    if (path === `/api/chats/${A}`) return snapshotOverride ? snapshotOverride() : Response.json(current);
    if (path === `/api/chats/${B}`) return Response.json(snapshot(B, "rp", "Other chat"));
    if (method === "POST" && refused) return Response.json({ code: "AGENT_RUN_ACTIVE", error: "Already running" }, { status: 409 });
    throw new Error(`Unexpected request ${method} ${path}`);
  });
  useSnapshotStore.getState().clear();
  useSnapshotStore.getState().ingestSnapshot(current);
  useChatStore.setState({ activeChatId: A, generations: {}, draft: "Keep my draft", draftAttachments: [], messageActionId: null });
  useProviderDataStore.setState({ profiles: [{ id: "provider", isActive: true, defaultModel: "model" } as ProviderProfileRecord] });
  useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: true } }));
  useGenerationQueueStore.setState({ jobsByChat: {}, recordsByChat: {}, batchesByChat: {} });
  useChatRunActivityStore.setState({ running: {}, ready: {} });
  const h = {
    requests, readers, context, unmount: undefined as (() => void) | undefined,
    mount() {
      const hook = renderHook(() => { const chat = useChatController(); useChatGenerationAttachment(chat.reattachGeneration); return chat; });
      h.unmount = hook.unmount;
      return hook;
    },
    setActive(value: boolean) { active = value; },
    nextRun() { active = true; context.runId = "run-b"; },
    refuse() { refused = true; },
    delaySnapshot(fn: () => Promise<Response>) { snapshotOverride = fn; },
    delayReplay(barrier: Promise<void>) { replayBarrier = barrier; },
    loseRetainedRun() { noRetainedRun = true; },
    finish(cancelled = false, finalSnapshot?: AppSnapshot) {
      active = false; current = finalSnapshot ?? snapshot(A, mode, cancelled ? "Partial reply" : "Final reply");
      for (const reader of readers) if (!reader.closed) {
        send(reader, cancelled ? "abort" : "finish", cancelled ? { partialLength: 13 } : { finishReason: "stop" });
        reader.writer.close(); reader.closed = true;
      }
    },
    closeAll() { for (const reader of readers) if (!reader.closed) { reader.writer.close(); reader.closed = true; } },
  };
  return h;
}

for (const mode of ["rp", "coauthor"] as const) for (const operation of [
  { operation: "send", messageId: null }, { operation: "generate", messageId: null },
  { operation: "regenerate", messageId: "assistant" }, { operation: "continue", messageId: "assistant" },
] satisfies ChatGenerationOperation[]) {
  test(`${mode} ${operation.operation}: reload reattaches to the exact target and final message without consuming the draft`, async () => {
    await fixture(mode, operation, async (h) => {
      h.mount();
      await waitFor(() => expect(useChatStore.getState().generations[A]?.streamingReasoningText).toBe("Thinking"));
      expect(useChatStore.getState().generations[A]).toMatchObject({ isSending: true, context: h.context, streamingMessageId: operation.messageId, pendingUserMessageContent: null, modelId: "resolved" });
      expect(useChatStore.getState().draft).toBe("Keep my draft");
      expect(h.requests.filter((request) => request.startsWith("POST"))).toEqual([]);
      await act(async () => { h.finish(); });
      await waitFor(() => expect(useChatStore.getState().generations[A]?.isSending).toBe(false));
      expect(useSnapshotStore.getState().messagesById.assistant?.content).toBe("Final reply");
      expect(useSnapshotStore.getState().messageOrder.filter((id) => id === "user")).toHaveLength(1);
    });
  });
}

for (const mode of ["rp", "coauthor"] as const) {
  test(`${mode}: switch away detaches GET without Stop; returning replays once with no doubled text`, async () => {
    await fixture(mode, { operation: "send", messageId: null }, async (h) => {
      const hook = h.mount();
      await waitFor(() => expect(h.readers).toHaveLength(1));
      await act(async () => { await hook.result.current.handleSwitchChat(B); });
      expect(h.requests.filter((request) => request.endsWith("/stop"))).toEqual([]);
      expect(useSnapshotStore.getState().activeChat?.id).toBe(B);
      await act(async () => { await hook.result.current.handleSwitchChat(A); });
      await waitFor(() => expect(h.readers).toHaveLength(2));
      await waitFor(() => expect(useChatStore.getState().generations[A]?.streamingRevealedText).toBe("Partial reply"));
      await act(async () => { h.finish(); });
      await waitFor(() => expect(useChatStore.getState().generations[A]?.isSending).toBe(false));
    });
  });

  test(`${mode}: Stop after reattach POSTs once and keeps busy until partial persistence`, async () => {
    await fixture(mode, { operation: "regenerate", messageId: "assistant" }, async (h) => {
      const hook = h.mount();
      await waitFor(() => expect(useChatStore.getState().generations[A]?.context).toEqual(h.context));
      await act(async () => { hook.result.current.handleCancelGeneration(); hook.result.current.handleCancelGeneration(); });
      expect(h.requests.filter((request) => request.endsWith("/stop"))).toHaveLength(1);
      expect(useChatStore.getState().generations[A]?.isSending).toBe(true);
      expect(useChatStore.getState().generations[A]?.abortController?.signal.aborted).toBe(false);
      await act(async () => { h.finish(true); });
      await waitFor(() => expect(useChatStore.getState().generations[A]?.isSending).toBe(false));
      expect(useSnapshotStore.getState().messagesById.assistant?.content).toBe("Partial reply");
    });
  });
}

test("HTTP 409 follows the winning run, restores only the refused draft and never repeats POST", async () => {
  await fixture("rp", { operation: "regenerate", messageId: "assistant" }, async (h) => {
    h.refuse();
    // Exercise the action without the app's discovery effect (the send/409 race).
    const hook = renderHook(() => useChatController()); h.unmount = hook.unmount;
    let pending!: Promise<void>;
    await act(async () => { pending = hook.result.current.handleSend(); });
    await waitFor(() => expect(h.readers).toHaveLength(1));
    expect(useChatStore.getState().draft).toBe("Keep my draft");
    expect(useChatStore.getState().generations[A]?.streamingMessageId).toBe("assistant");
    await act(async () => { h.finish(); await pending; });
    expect(h.requests.filter((request) => request === `POST /api/chats/${A}/messages/stream`)).toHaveLength(1);
  });
});

test("a running queue job uses the same explicit server Stop rather than aborting the reader", async () => {
  await fixture("rp", { operation: "regenerate", messageId: "assistant" }, async (h) => {
    h.mount();
    await waitFor(() => expect(useChatStore.getState().generations[A]?.context).toEqual(h.context));
    useGenerationQueueStore.getState().enqueueJob({ chatId: A, messageId: "assistant", model: "model", promptPresetId: null });
    const job = useGenerationQueueStore.getState().jobsByChat[A]![0]!;
    useGenerationQueueStore.getState().markRunning(job.id);
    await act(async () => { await cancelQueueJob(job.id); });
    expect(h.requests).toContain(`DELETE /api/chats/${A}/queue/${job.id}`);
    expect(useChatStore.getState().generations[A]?.isSending).toBe(true);
    await act(async () => { h.finish(true); });
    await waitFor(() => expect(useChatStore.getState().generations[A]?.isSending).toBe(false));
  });
});

test("queue invalidation attaches an idle chat and a next job starting before local settlement is not lost", async () => {
  await fixture("rp", { operation: "regenerate", messageId: "assistant" }, async (h) => {
    h.setActive(false); h.mount();
    await waitFor(() => expect(h.requests).toContain(`GET /api/chats/${A}`));
    const job = { id: "first", chatId: A, messageId: "assistant", model: "model", promptPresetId: null, status: "running" as const, enqueuedAt: 1 };
    await act(async () => { h.setActive(true); useGenerationQueueStore.getState().replaceServerJobs(A, [job]); });
    await waitFor(() => expect(h.readers).toHaveLength(1));
    expect(useChatStore.getState().generations[A]?.context?.runId).toBe("run-a");
    await act(async () => {
      h.finish(); h.nextRun();
      useGenerationQueueStore.getState().replaceServerJobs(A, [{ ...job, status: "done", variantIndex: 1 }, { ...job, id: "next" }]);
    });
    await waitFor(() => expect(h.readers).toHaveLength(2));
    expect(useChatStore.getState().generations[A]?.context?.runId).toBe("run-b");
    expect(h.requests.filter((request) => request.startsWith("POST"))).toEqual([]);
    await act(async () => {
      h.finish(); useGenerationQueueStore.getState().replaceServerJobs(A, [{ ...job, status: "done" }, { ...job, id: "next", status: "done" }]);
    });
    await waitFor(() => expect(useChatStore.getState().generations[A]?.isSending).toBe(false));
    expect(useSnapshotStore.getState().messagesById.assistant?.content).toBe("Final reply");
  });
});

test("a background queue invalidation never attaches over the current chat and returning discovers its run", async () => {
  await fixture("rp", { operation: "regenerate", messageId: "assistant" }, async (h) => {
    useChatStore.setState({ activeChatId: B });
    useSnapshotStore.getState().ingestSnapshot(snapshot(B, "rp", "Other chat"));
    h.setActive(false); h.mount();
    await act(async () => {
      h.setActive(true);
      useGenerationQueueStore.getState().replaceServerJobs(A, [{ id: "background", chatId: A, messageId: "assistant", model: "model", promptPresetId: null, status: "running", enqueuedAt: 1 }]);
    });
    expect(h.readers).toHaveLength(0);
    expect(useSnapshotStore.getState().activeChat?.id).toBe(B);
    await act(async () => {
      useChatStore.setState({ activeChatId: A });
      useSnapshotStore.getState().ingestSnapshot(snapshot(A, "rp", "Old assistant"));
    });
    await waitFor(() => expect(h.readers).toHaveLength(1));
    await act(async () => { h.finish(); });
    await waitFor(() => expect(useChatStore.getState().generations[A]?.isSending).toBe(false));
  });
});

test("idle discovery neither erases the draft nor attaches a retained completed stream", async () => {
  await fixture("rp", { operation: "generate", messageId: null }, async (h) => {
    h.setActive(false); h.mount();
    await waitFor(() => expect(h.requests).toContain("GET /api/agent-runs"));
    expect(h.readers).toHaveLength(0);
    expect(useChatStore.getState().draft).toBe("Keep my draft");
    expect(useChatStore.getState().generations[A]?.isSending ?? false).toBe(false);
  });
});

test("completion between navigation and discovery refetches the final snapshot without replaying it", async () => {
  await fixture("rp", { operation: "generate", messageId: null }, async (h) => {
    h.finish(); h.mount();
    await waitFor(() => expect(useSnapshotStore.getState().messagesById.assistant?.content).toBe("Final reply"));
    expect(h.readers).toHaveLength(0);
    expect(useChatStore.getState().draft).toBe("Keep my draft");
  });
});

test("existing local reader and repeated controller consumers do not create another GET", async () => {
  await fixture("rp", { operation: "generate", messageId: null }, async (h) => {
    useChatStore.getState().startGeneration(A);
    const hook = renderHook(() => {
      const chat = useChatController(); useChatController(); useChatController();
      useChatGenerationAttachment(chat.reattachGeneration);
      return chat;
    }); h.unmount = hook.unmount;
    expect(h.readers).toHaveLength(0);
    expect(h.requests).toEqual([]);
  });
});

test("a slow saved-user snapshot from a detached subscription cannot repaint a reopened chat", async () => {
  await fixture("rp", { operation: "send", messageId: null }, async (h) => {
    const slow = deferred<Response>(), requested = deferred<void>();
    let first = true;
    h.delaySnapshot(() => {
      if (first) { first = false; requested.resolve(); return slow.promise; }
      return Promise.resolve(Response.json(snapshot(A, "rp", "Reopened")));
    });
    const hook = h.mount();
    await requested.promise;
    await act(async () => { useChatStore.getState().setActiveChatId(B); });
    await act(async () => {
      useSnapshotStore.getState().ingestSnapshot(snapshot(A, "rp", "Reopened"));
      useChatStore.getState().setActiveChatId(A);
    });
    try {
      slow.resolve(Response.json(snapshot(A, "rp", "Stale")));
      await act(async () => { await Promise.resolve(); });
      expect(useSnapshotStore.getState().messagesById.assistant?.content).not.toBe("Stale");
    } finally { hook.unmount(); }
  });
});

test("Stop before the first context waits for server ownership without detaching or losing the request", async () => {
  await fixture("rp", { operation: "generate", messageId: null }, async (h) => {
    const ready = deferred<void>(); h.delayReplay(ready.promise);
    const hook = h.mount();
    try {
      await waitFor(() => expect(useChatStore.getState().generations[A]?.isSending).toBe(true));
      await act(async () => { hook.result.current.handleCancelGeneration(); });
      expect(h.requests.filter((request) => request.endsWith("/stop"))).toHaveLength(0);
      expect(useChatStore.getState().generations[A]?.abortController?.signal.aborted).toBe(false);
      await act(async () => { ready.resolve(); });
      await waitFor(() => expect(h.requests.filter((request) => request.endsWith("/stop"))).toHaveLength(1));
      await act(async () => { h.finish(true); });
      await waitFor(() => expect(useChatStore.getState().generations[A]?.isSending).toBe(false));
    } finally { ready.resolve(); }
  });
});

test("a run disappearing between discovery and GET settles from the canonical snapshot", async () => {
  await fixture("rp", { operation: "generate", messageId: null }, async (h) => {
    h.loseRetainedRun(); h.mount();
    await waitFor(() => expect(useSnapshotStore.getState().messagesById.assistant?.content).toBe("Final reply"));
    expect(useChatStore.getState().generations[A]?.isSending).toBe(false);
    expect(h.requests.filter((request) => request.startsWith("POST"))).toEqual([]);
    expect(h.readers).toHaveLength(0);
  });
});

test("a sidechat-started swipe wakes the idle chat, exposes its streaming target and refreshes variants without navigation", async () => {
  await fixture("rp", { operation: "regenerate", messageId: "assistant" }, async (h) => {
    h.setActive(false); h.mount();
    await waitFor(() => expect(h.requests).toContain(`GET /api/chats/${A}`));
    const target = renderHook(() => useIsStreamingTarget("assistant"));
    try {
      expect(target.result.current).toBe(false);
      await act(async () => { h.setActive(true); useChatRunActivityStore.getState().setRunning(A, true); });
      await waitFor(() => expect(target.result.current).toBe(true));
      expect(useChatStore.getState().generations[A]?.context).toEqual(h.context);
      expect(useChatStore.getState().draft).toBe("Keep my draft");
      const final = snapshot(A, "rp", "Directed swipe");
      final.messages = final.messages!.map((message) => message.id === "assistant" ? {
        ...message, selectedVariantIndex: 1,
        variants: [wireVariant("assistant", 0, { content: "Old assistant" }), wireVariant("assistant", 1, { content: "Directed swipe", isSelected: true })],
      } : message);
      await act(async () => { h.finish(false, final); useChatRunActivityStore.getState().setRunning(A, false); });
      await waitFor(() => expect(target.result.current).toBe(false));
      const stored = useSnapshotStore.getState().messagesById.assistant;
      expect(stored?.content).toBe("Directed swipe");
      expect(stored?.selectedVariantIndex).toBe(1);
      expect(stored?.variants.map((variant) => variant.content)).toEqual(["Old assistant", "Directed swipe"]);
      expect(h.readers).toHaveLength(1);
      expect(h.requests.filter((request) => request.startsWith("POST"))).toEqual([]);
    } finally { target.unmount(); }
  });
});

test("a sidechat-started swipe uses the ordinary Stop and persists partial output before clearing busy state", async () => {
  await fixture("rp", { operation: "regenerate", messageId: "assistant" }, async (h) => {
    h.setActive(false); const hook = h.mount();
    await waitFor(() => expect(h.requests).toContain(`GET /api/chats/${A}`));
    await act(async () => { h.setActive(true); useChatRunActivityStore.getState().setRunning(A, true); });
    await waitFor(() => expect(useChatStore.getState().generations[A]?.context).toEqual(h.context));
    await act(async () => { hook.result.current.handleCancelGeneration(); hook.result.current.handleCancelGeneration(); });
    expect(h.requests.filter((request) => request.endsWith("/stop"))).toHaveLength(1);
    expect(useChatStore.getState().generations[A]?.isSending).toBe(true);
    expect(useChatStore.getState().generations[A]?.abortController?.signal.aborted).toBe(false);
    await act(async () => { h.finish(true); useChatRunActivityStore.getState().setRunning(A, false); });
    await waitFor(() => expect(useChatStore.getState().generations[A]?.isSending).toBe(false));
    expect(useSnapshotStore.getState().messagesById.assistant?.content).toBe("Partial reply");
  });
});

test("a lifecycle wake retained during a local reader attaches the next run after local settlement", async () => {
  await fixture("rp", { operation: "regenerate", messageId: "assistant" }, async (h) => {
    h.mount();
    await waitFor(() => expect(h.readers).toHaveLength(1));
    await act(async () => {
      h.finish(); h.nextRun();
      useChatRunActivityStore.getState().setRunning(A, true);
    });
    await waitFor(() => expect(h.readers).toHaveLength(2));
    expect(useChatStore.getState().generations[A]?.context?.runId).toBe("run-b");
    expect(h.requests.filter((request) => request.startsWith("POST"))).toEqual([]);
    await act(async () => { h.finish(); useChatRunActivityStore.getState().setRunning(A, false); });
    await waitFor(() => expect(useChatStore.getState().generations[A]?.isSending).toBe(false));
  });
});

test("a swipe finishing before lifecycle discovery still refreshes the selected variant", async () => {
  await fixture("rp", { operation: "regenerate", messageId: "assistant" }, async (h) => {
    h.setActive(false); h.mount();
    await waitFor(() => expect(h.requests).toContain(`GET /api/chats/${A}`));
    await act(async () => {
      h.finish();
      useChatRunActivityStore.getState().setRunning(A, true);
      useChatRunActivityStore.getState().setRunning(A, false);
    });
    await waitFor(() => expect(useSnapshotStore.getState().messagesById.assistant?.content).toBe("Final reply"));
    expect(h.readers).toHaveLength(0);
    expect(useChatStore.getState().draft).toBe("Keep my draft");
  });
});

test("a background run lifecycle never attaches over the visible chat", async () => {
  await fixture("rp", { operation: "regenerate", messageId: "assistant" }, async (h) => {
    useChatStore.setState({ activeChatId: B });
    useSnapshotStore.getState().ingestSnapshot(snapshot(B, "rp", "Other chat"));
    h.setActive(false); h.mount();
    await waitFor(() => expect(h.requests).toContain(`GET /api/chats/${B}`));
    const before = h.requests.length;
    await act(async () => { h.setActive(true); useChatRunActivityStore.getState().setRunning(A, true); });
    expect(h.requests).toHaveLength(before);
    expect(h.readers).toHaveLength(0);
    expect(useSnapshotStore.getState().activeChat?.id).toBe(B);
    expect(useSnapshotStore.getState().messagesById.assistant?.content).toBe("Other chat");
  });
});
