/**
 * useStoryDeck — DIRECTOR_DECK_CALENDAR_PLAN DK-13b.
 *
 * Pins the branch-deck cache hook contract (twin of `use-agent-plan.ts`):
 * null-owner no-op behavior, lazy single-flight GET per `(chatId, branchId)`,
 * honest `isLoading`/`error`/`retry` transitions without retry storms, branch
 * isolation across owners, `refreshStoryDeck` deduplication, `save`, `play`,
 * and typed `StoryDeckForeignGoalsError` 409 propagation.
 *
 * Test-hygiene L1: (1) relative imports only, zero out-of-repo paths;
 * (2) `globalThis.fetch` reset in beforeEach and restored in afterAll (R3),
 * no registry resets or real i18n init; (3) deterministic parked promises
 * and `waitFor` assertions, zero sleeps; (4) no OS assumptions;
 * (5) per-test `(chatId, branchId)` keys isolate module-global cache entries,
 * zero `mock.module` patches; (6) settled-state assertions; (7) happy-dom only.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import { EMPTY_STORY_DECK } from "@vibe-tavern/domain";
import type { AgentPlanTask, StoryDeck } from "@vibe-tavern/api-contracts";
import { useDomEnv } from "../../test/dom-env.js";

useDomEnv();

const { act, renderHook, waitFor } = await import("@testing-library/react");
const { StoryDeckForeignGoalsError } = await import("../api/agent-branch-deck-api.js");
const { refreshStoryDeck, useStoryDeck } = await import("./use-story-deck.js");

const originalFetch = globalThis.fetch;
const calls: Array<{ url: string; method: string; body?: string }> = [];
let customHandler: ((url: string, method: string, body?: string) => Promise<Response>) | null = null;

const DECK_A: StoryDeck = {
  cards: [
    { id: "c1", suit: "threat", title: "Sudden knock", body: "Someone is at the door." },
    { id: "c2", suit: "discovery", title: "Torn note", body: "Half an address remains." },
  ],
};

const PROMOTED_EVENT: AgentPlanTask = {
  id: "ev-promoted",
  title: "Sudden knock",
  body: "Someone is at the door.",
  status: "active",
};

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  calls.length = 0;
  customHandler = null;
  globalThis.fetch = testFetch(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://gateway.test").toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body !== undefined ? String(init.body) : undefined;
    calls.push({ url, method, ...(body !== undefined ? { body } : {}) });
    if (customHandler !== null) {
      return customHandler(url, method, body);
    }
    if (method === "GET") {
      return response({ deck: DECK_A });
    }
    return response({ deck: DECK_A });
  });
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("useStoryDeck", () => {
  it("stays idle and empty when chatId or branchId is null", async () => {
    const bothNull = renderHook(() => useStoryDeck(null, null));
    const missingBranch = renderHook(() => useStoryDeck("chat-null", null));
    const missingChat = renderHook(() => useStoryDeck(null, "branch-null"));

    expect(calls).toHaveLength(0);
    for (const hook of [bothNull, missingBranch, missingChat]) {
      expect(hook.result.current.deck).toEqual(EMPTY_STORY_DECK);
      expect(hook.result.current.isLoading).toBe(false);
      expect(hook.result.current.error).toBeNull();
      expect(() => hook.result.current.retry()).not.toThrow();
      await expect(hook.result.current.save(DECK_A)).rejects.toThrow("no branch owner");
      await expect(hook.result.current.play("c1")).rejects.toThrow("no branch owner");
    }
    expect(calls).toHaveLength(0);
  });

  it("runs a single-flight GET shared across subscribers and isolates branches", async () => {
    let resolveFirst!: (value: Response) => void;
    let resolveOther!: (value: Response) => void;
    customHandler = (url) => {
      if (url.includes("/branches/b-shared/deck")) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      if (url.includes("/branches/b-other/deck")) {
        return new Promise<Response>((resolve) => {
          resolveOther = resolve;
        });
      }
      return Promise.resolve(response({ deck: EMPTY_STORY_DECK }));
    };

    const sub1 = renderHook(() => useStoryDeck("c-shared", "b-shared"));
    const sub2 = renderHook(() => useStoryDeck("c-shared", "b-shared"));

    expect(calls.filter((call) => call.url.includes("/b-shared/"))).toHaveLength(1);
    expect(sub1.result.current.isLoading).toBe(true);
    expect(sub2.result.current.isLoading).toBe(true);
    expect(sub1.result.current.error).toBeNull();

    const other = renderHook(() => useStoryDeck("c-shared", "b-other"));
    expect(other.result.current.isLoading).toBe(true);

    await act(async () => {
      resolveFirst(response({ deck: DECK_A }));
    });
    await waitFor(() => expect(sub1.result.current.isLoading).toBe(false));
    expect(sub1.result.current.deck).toEqual(DECK_A);
    expect(sub2.result.current.deck).toEqual(DECK_A);
    expect(sub2.result.current.isLoading).toBe(false);
    expect(other.result.current.isLoading).toBe(true);

    await act(async () => {
      resolveOther(response({ deck: { cards: [DECK_A.cards[1]!] } }));
    });
    await waitFor(() => expect(other.result.current.isLoading).toBe(false));
    expect(other.result.current.deck.cards).toHaveLength(1);
    expect(sub1.result.current.deck.cards).toHaveLength(2);
  });

  it("exposes error on failed GET without retry storm and recovers cleanly on single-flight retry()", async () => {
    let attempt = 0;
    let resolveRetry!: (value: Response) => void;
    customHandler = () => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve(response({ error: { message: "Deck store unavailable" } }, 500));
      }
      return new Promise<Response>((resolve) => {
        resolveRetry = resolve;
      });
    };

    const sub1 = renderHook(() => useStoryDeck("c-err", "b-err"));
    await waitFor(() => expect(sub1.result.current.isLoading).toBe(false));
    expect(sub1.result.current.error).toBe("Deck store unavailable");
    expect(sub1.result.current.deck).toEqual(EMPTY_STORY_DECK);
    expect(calls).toHaveLength(1);

    // Re-render and second subscriber share the settled error without refiring GET.
    sub1.rerender();
    const sub2 = renderHook(() => useStoryDeck("c-err", "b-err"));
    expect(calls).toHaveLength(1);
    expect(sub2.result.current.error).toBe("Deck store unavailable");

    act(() => sub1.result.current.retry());
    expect(sub1.result.current.isLoading).toBe(true);
    expect(sub1.result.current.error).toBeNull();
    expect(sub2.result.current.isLoading).toBe(true);
    expect(calls).toHaveLength(2);

    // Concurrent retry/refresh while in flight keeps single-flight intact.
    act(() => sub2.result.current.retry());
    act(() => refreshStoryDeck("c-err", "b-err"));
    expect(calls).toHaveLength(2);

    await act(async () => {
      resolveRetry(response({ deck: DECK_A }));
    });
    await waitFor(() => expect(sub1.result.current.isLoading).toBe(false));
    expect(sub1.result.current.error).toBeNull();
    expect(sub1.result.current.deck).toEqual(DECK_A);
    expect(sub2.result.current.deck).toEqual(DECK_A);
  });

  it("retains loaded deck on refresh failure, updates cache on save/play, and surfaces typed 409", async () => {
    const remainingDeck: StoryDeck = { cards: [DECK_A.cards[1]!] };
    let mode: "ok" | "fail-get" | "put-ok" | "play-409" | "play-ok" = "ok";
    customHandler = () => {
      if (mode === "fail-get") {
        return Promise.resolve(response({ error: { message: "Temporary outage" } }, 503));
      }
      if (mode === "put-ok") {
        return Promise.resolve(response({ deck: remainingDeck }));
      }
      if (mode === "play-409") {
        return Promise.resolve(
          response(
            {
              error: {
                message: "Foreign goals exist",
                details: { code: "story_deck_foreign_goals", foreignGoalCount: 2 },
              },
            },
            409,
          ),
        );
      }
      if (mode === "play-ok") {
        return Promise.resolve(response({ deck: EMPTY_STORY_DECK, event: PROMOTED_EVENT }));
      }
      return Promise.resolve(response({ deck: DECK_A }));
    };

    const { result } = renderHook(() => useStoryDeck("c-ops", "b-ops"));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.deck).toEqual(DECK_A);

    mode = "fail-get";
    act(() => refreshStoryDeck("c-ops", "b-ops"));
    await waitFor(() => expect(result.current.error).toBe("Temporary outage"));
    expect(result.current.deck).toEqual(DECK_A);

    mode = "put-ok";
    await act(async () => {
      const saved = await result.current.save(remainingDeck);
      expect(saved).toEqual(remainingDeck);
    });
    expect(result.current.error).toBeNull();
    expect(result.current.deck).toEqual(remainingDeck);

    mode = "play-409";
    await expect(result.current.play("c2")).rejects.toBeInstanceOf(StoryDeckForeignGoalsError);
    expect(result.current.deck).toEqual(remainingDeck);

    mode = "play-ok";
    await act(async () => {
      const event = await result.current.play("c2", { replaceForeignGoals: true });
      expect(event).toEqual(PROMOTED_EVENT);
    });
    expect(result.current.deck).toEqual(EMPTY_STORY_DECK);
    const playCalls = calls.filter((call) => call.url.includes("/api/agent/chats/c-ops/branches/b-ops/deck/c2/play"));
    expect(playCalls).toHaveLength(2);
    expect(JSON.parse(playCalls.at(-1)?.body ?? "{}")).toEqual({ replaceForeignGoals: true });
    // Playing a card immediately refreshes the branch's agent plan cache so
    // the Events tab shows the newly promoted card without waiting for a turn.
    await waitFor(() =>
      expect(calls.some((call) => call.method === "GET" && call.url.includes("/api/agent/chats/c-ops/branches/b-ops/plan"))).toBe(true),
    );
  });
});
