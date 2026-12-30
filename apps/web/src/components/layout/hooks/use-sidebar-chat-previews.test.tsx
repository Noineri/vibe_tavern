import { testFetch } from "@vibe-tavern/test-fetch";
import { expect, test } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";
import { wireMessage } from "../../../../test/wire-fixtures.js";

useDomEnv({ failOnNetwork: false });
const { act, renderHook, waitFor } = await import("@testing-library/react");
const { useSidebarChatPreviews } = await import("./use-sidebar-chat-previews.js");

test("requests scoped previews sequentially in batches only when enabled", async () => {
  const originalFetch = globalThis.fetch;
  const batches: string[][] = [];
  globalThis.fetch = testFetch(async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { chatIds: string[]; characterId: string };
    expect(body.characterId).toBe("character");
    batches.push(body.chatIds);
    return Response.json({ previews: body.chatIds.map((chatId) => ({ chatId, branchId: "branch", messageId: "message", text: chatId })) });
  });
  try {
    const chatIds = Array.from({ length: 65 }, (_, index) => `chat-${index}`);
    const view = renderHook(({ enabled }) => useSidebarChatPreviews({ enabled, chatIds, characterId: "character" }), { initialProps: { enabled: false } });
    expect(batches).toEqual([]);
    view.rerender({ enabled: true });
    await waitFor(() => expect(Object.keys(view.result.current).length).toBe(65));
    expect(batches.map((batch) => batch.length)).toEqual([64, 1]);
    view.rerender({ enabled: false });
    expect(view.result.current).toEqual({});
    view.rerender({ enabled: true });
    expect(view.result.current).toEqual({});
    view.unmount();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("discards late responses after scope changes and opt-out", async () => {
  const originalFetch = globalThis.fetch;
  const resolvers: Array<(response: Response) => void> = [];
  globalThis.fetch = testFetch(() => new Promise<Response>((resolve) => resolvers.push(resolve)));
  try {
    const view = renderHook(({ enabled, characterId }) => useSidebarChatPreviews({ enabled, chatIds: [characterId], characterId }), { initialProps: { enabled: true, characterId: "first" } });
    await waitFor(() => expect(resolvers.length).toBe(1));
    view.rerender({ enabled: true, characterId: "second" });
    await waitFor(() => expect(resolvers.length).toBe(2));
    view.rerender({ enabled: true, characterId: "first" });
    await waitFor(() => expect(resolvers.length).toBe(3));
    await act(async () => {
      resolvers[0]!(Response.json({ previews: [{ chatId: "first", branchId: "branch", messageId: "message", text: "old" }] }));
      resolvers[1]!(Response.json({ previews: [{ chatId: "second", branchId: "branch", messageId: "message", text: "new" }] }));
    });
    expect(view.result.current).toEqual({});
    resolvers[2]!(Response.json({ previews: [{ chatId: "first", branchId: "branch", messageId: "message", text: "latest" }] }));
    await waitFor(() => expect(view.result.current.first?.text).toBe("latest"));
    expect(view.result.current.second).toBeUndefined();
    view.rerender({ enabled: false, characterId: "first" });
    expect(view.result.current).toEqual({});
    view.unmount();
  } finally { globalThis.fetch = originalFetch; }
});

test("refreshes committed revisions and display rules, and clears failures", async () => {
  const originalFetch = globalThis.fetch;
  const { useSnapshotStore } = await import("../../../stores/snapshot-store.js");
  const { invalidateActiveRegexPresets } = await import("../../../hooks/use-active-regex-presets.js");
  let requests = 0;
  globalThis.fetch = testFetch(async () => {
    requests += 1;
    if (requests === 4) return new Response("error", { status: 500 });
    return Response.json({ previews: [{ chatId: "chat", branchId: "branch", messageId: "message", text: `version ${requests}` }] });
  });
  try {
    useSnapshotStore.setState({ messagesById: { message: wireMessage("message") } });
    const view = renderHook(() => useSidebarChatPreviews({ enabled: true, chatIds: ["chat"] }));
    await waitFor(() => expect(view.result.current.chat?.text).toBe("version 1"));
    act(() => useSnapshotStore.getState().updateMessage("message", { content: "stream delta" }));
    expect(requests).toBe(1);
    act(() => useSnapshotStore.getState().invalidateChatPreview("chat"));
    await waitFor(() => expect(view.result.current.chat?.text).toBe("version 2"));
    act(() => invalidateActiveRegexPresets());
    await waitFor(() => expect(view.result.current.chat?.text).toBe("version 3"));
    act(() => useSnapshotStore.getState().invalidateChatPreview("chat"));
    await waitFor(() => expect(requests).toBe(4));
    await waitFor(() => expect(view.result.current).toEqual({}));
    view.unmount();
  } finally { globalThis.fetch = originalFetch; }
});
