/**
 * Story card send-state & conflict handlers (Wave 5, DK-22c):
 * - `readStoryCardSendState` is subtractive (undefined when unloaded or empty)
 *   and returns `{ storyCardCommit: { stagedRevision } }` when cards are staged
 * - `tryHandleStoryCardSendConflict` catches `stale_revision` (when cards are
 *   staged) and `cards_not_found`, restores the draft, refreshes the branch
 *   deck cache, and leaves Dice-only `stale_revision` untouched for Dice
 *
 * Test-hygiene L1: (1) repo-relative imports only; (2) restores globalThis.fetch,
 * snapshot store, and chat store in afterEach/afterAll; (3) waitFor only, no
 * sleeps; (4) no OS assumptions; (5) mock.module with ...real spread for sonner;
 * (6) pins resolved states; (7) no DB/fs setup.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import { brandId, normalizeInsightsConfig, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import type { StoryDeck } from "@vibe-tavern/api-contracts";
import { useDomEnv } from "../../test/dom-env.js";
import { wireChat } from "../../test/wire-fixtures.js";
import { DiceApiError } from "../api/dice-api.js";
import { ProviderStreamError } from "../api/provider-stream-error.js";
import { useChatStore } from "../stores/chat-store.js";
import { useSnapshotStore } from "../stores/snapshot-store.js";

useDomEnv();
const { renderHook, waitFor } = await import("@testing-library/react");

const mocks = { toastInfo: mock() };
const realSonner = { ...(await import("sonner")) };
mock.module("sonner", () => ({
  ...realSonner,
  toast: { ...realSonner.toast, info: mocks.toastInfo },
}));

let readStoryCardSendState: typeof import("./chat-send-conflict-handlers.js").readStoryCardSendState;
let tryHandleStoryCardSendConflict: typeof import("./chat-send-conflict-handlers.js").tryHandleStoryCardSendConflict;
let useStoryDeck: typeof import("./use-story-deck.js").useStoryDeck;
beforeAll(async () => {
  const handlers = await import("./chat-send-conflict-handlers.js");
  readStoryCardSendState = handlers.readStoryCardSendState;
  tryHandleStoryCardSendConflict = handlers.tryHandleStoryCardSendConflict;
  useStoryDeck = (await import("./use-story-deck.js")).useStoryDeck;
});

const decksByBranch = new Map<string, StoryDeck>();
const deckGets = new Map<string, number>();
const originalFetch = globalThis.fetch;

function seedChat(chatId: string, branchId: string): ChatId {
  const cid = brandId<ChatId>(chatId);
  useSnapshotStore.getState().ingestSnapshot({
    activeChat: wireChat({
      id: cid,
      activeBranchId: brandId<ChatBranchId>(branchId),
      insightsConfig: normalizeInsightsConfig({ storyPlanEnabled: true }),
    }),
  });
  return cid;
}

beforeEach(() => {
  decksByBranch.clear();
  deckGets.clear();
  mocks.toastInfo.mockReset();
  useChatStore.getState().setDraft("");
  globalThis.fetch = testFetch(async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.includes("/deck")) {
      const branchId = url.split("/branches/")[1]?.split("/")[0] ?? "";
      deckGets.set(branchId, (deckGets.get(branchId) ?? 0) + 1);
      return new Response(JSON.stringify({ deck: decksByBranch.get(branchId) ?? { cards: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  });
});

afterEach(() => {
  useSnapshotStore.setState({ activeChat: null, activeBranch: null });
  useChatStore.getState().setDraft("");
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("chat-send-conflict-handlers — story cards (DK-22c)", () => {
  it("readStoryCardSendState is undefined when unloaded/empty and captures stagedRevision when staged", async () => {
    const chatId = seedChat("scch-c1", "scch-b1");
    expect(readStoryCardSendState(chatId)).toEqual({ commitIntent: undefined, scope: null });

    decksByBranch.set("scch-b1", {
      cards: [],
      staged: [{ kind: "tarot", id: "t1", name: "The Moon", catalogKey: "major-18-moon" }],
      stagedRevision: 4,
    });
    const hook = renderHook(() => useStoryDeck(chatId, "scch-b1"));
    await waitFor(() => expect(hook.result.current.staged).toHaveLength(1));

    expect(readStoryCardSendState(chatId)).toEqual({
      commitIntent: { storyCardCommit: { stagedRevision: 4 } },
      scope: { chatId, branchId: "scch-b1" },
    });
  });

  it("tryHandleStoryCardSendConflict handles stale_revision & cards_not_found by restoring draft, refreshing deck, and toasting", async () => {
    const chatId = seedChat("scch-c2", "scch-b2");
    decksByBranch.set("scch-b2", {
      cards: [],
      staged: [{ kind: "tarot", id: "t1", name: "The Fool", catalogKey: "major-00-fool" }],
      stagedRevision: 2,
    });
    const hook = renderHook(() => useStoryDeck(chatId, "scch-b2"));
    await waitFor(() => expect(hook.result.current.staged).toHaveLength(1));
    const getsBefore = deckGets.get("scch-b2") ?? 0;

    // Non-stream 409 DiceApiError with code="stale_revision"
    const handled = tryHandleStoryCardSendConflict(
      new DiceApiError(409, "stale", "stale_revision"),
      chatId,
      "Keep my draft!",
      undefined,
    );
    expect(handled).toBe(true);
    expect(useChatStore.getState().draft).toBe("Keep my draft!");
    await waitFor(() => expect(deckGets.get("scch-b2")).toBe(getsBefore + 1));
    expect(mocks.toastInfo).toHaveBeenCalledTimes(1);

    // Stream ProviderStreamError with code="cards_not_found"
    useChatStore.getState().setDraft("");
    const handledNotFound = tryHandleStoryCardSendConflict(
      new ProviderStreamError("cards missing", "unknown", "cards_not_found"),
      chatId,
      "Keep draft 2",
      undefined,
    );
    expect(handledNotFound).toBe(true);
    expect(useChatStore.getState().draft).toBe("Keep draft 2");
  });

  it("yields stale_revision when no story cards are staged so Dice conflict handling still owns it", () => {
    const chatId = seedChat("scch-c3", "scch-b3");
    const handled = tryHandleStoryCardSendConflict(
      new DiceApiError(409, "dice stale", "stale_revision"),
      chatId,
      "Dice draft",
      undefined,
    );
    expect(handled).toBe(false);
    expect(mocks.toastInfo).not.toHaveBeenCalled();
  });
});
