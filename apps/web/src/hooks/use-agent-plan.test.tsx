import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import { useDomEnv } from "../../test/dom-env.js";
import type { AgentPlan } from "@vibe-tavern/api-contracts";

useDomEnv();

const { act, renderHook, waitFor } = await import("@testing-library/react");
const { parseAgentPlanToolArgs, parseAgentPlanToolResult, ingestAgentPlan, readAgentPlan, subscribeAgentPlan, useAgentPlan } = await import("./use-agent-plan.js");

const originalFetch = globalThis.fetch;
const calls: Array<{ url: string; method: string; body?: string }> = [];
let customGetHandler: ((url: string) => Promise<Response>) | null = null;

const PLAN: AgentPlan = {
  goal: "Ship the editor",
  constraints: ["Keep it focused"],
  tasks: [{ id: "task_1", title: "Build panel", body: "Use shared fields", status: "active" }],
};

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  calls.length = 0;
  customGetHandler = null;
  const fetchRouter = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://gateway.test").toString();
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ url, method, ...(init?.body !== undefined ? { body: String(init.body) } : {}) });
    if (method === "GET" && customGetHandler !== null) {
      return customGetHandler(url);
    }
    // SC-0i: branch-route reads answer with a branch goal so the isolation
    // test can tell the owners apart by content, not just by URL.
    if (method === "GET") {
      const goal = url.includes("/branches/") ? "Branch plan" : url.includes("owner-b") ? "Owner B" : PLAN.goal;
      return response({ plan: { ...PLAN, goal } });
    }
    return response({ plan: PLAN });
  };
  globalThis.fetch = testFetch(fetchRouter);
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("useAgentPlan", () => {
  it("parses only a complete plan call and successful result envelope", () => {
    expect(parseAgentPlanToolArgs({ plan: PLAN })).toEqual(PLAN);
    expect(parseAgentPlanToolArgs({ plan: { goal: "missing fields" } })).toBeNull();
    expect(parseAgentPlanToolResult({ ok: true, activeTitle: "Build panel", remaining: 1 })).toEqual({ ok: true, activeTitle: "Build panel", remaining: 1 });
    expect(parseAgentPlanToolResult({ ok: false, error: "save failed" })).toBeNull();
  });

  it("starts one lazy GET per owner and never mixes owners", async () => {
    const ownerA = { kind: "script" as const, scriptId: "lazy-owner-a" };
    const ownerB = { kind: "script" as const, scriptId: "lazy-owner-b" };
    const first = renderHook(() => useAgentPlan(ownerA));

    expect(calls).toHaveLength(1);
    await waitFor(() => expect(first.result.current.plan.goal).toBe("Ship the editor"));
    first.rerender();
    expect(calls).toHaveLength(1);

    const second = renderHook(() => useAgentPlan(ownerB));
    await waitFor(() => expect(second.result.current.plan.goal).toBe("Owner B"));
    expect(calls).toHaveLength(2);
    expect(first.result.current.plan.goal).toBe("Ship the editor");
  });

  it("a branch owner reads and writes the branch route, never the script route (SC-0i)", async () => {
    const owner = { kind: "chatBranch" as const, chatId: "sc0i-chat", branchId: "sc0i-branch" };
    const { result } = renderHook(() => useAgentPlan(owner));

    await waitFor(() => expect(result.current.plan.goal).toBe("Branch plan"));
    const get = calls.find((call) => call.method === "GET");
    expect(get?.url).toContain("/api/agent/chats/sc0i-chat/branches/sc0i-branch/plan");
    expect(calls.some((call) => call.url.includes("/api/scripts/"))).toBe(false);

    const saved = await result.current.save({ ...PLAN, goal: "Branch edit" });
    expect(saved.goal).toBe("Ship the editor");
    const put = calls.find((call) => call.method === "PUT");
    expect(put?.url).toContain("/api/agent/chats/sc0i-chat/branches/sc0i-branch/plan");
    expect(JSON.parse(put?.body ?? "{}")).toEqual({ plan: expect.objectContaining({ goal: "Branch edit" }) });
  });

  it("script and branch entries never mix (SC-0i)", async () => {
    const scriptOwner = { kind: "script" as const, scriptId: "sc0i-isolation-script" };
    const branchOwner = { kind: "chatBranch" as const, chatId: "sc0i-chat", branchId: "sc0i-isolation-branch" };
    const scriptHook = renderHook(() => useAgentPlan(scriptOwner));
    const branchHook = renderHook(() => useAgentPlan(branchOwner));

    await waitFor(() => expect(scriptHook.result.current.plan.goal).toBe("Ship the editor"));
    await waitFor(() => expect(branchHook.result.current.plan.goal).toBe("Branch plan"));
    expect(scriptHook.result.current.plan.goal).toBe("Ship the editor");
    expect(branchHook.result.current.plan.goal).toBe("Branch plan");
  });

  it("an undefined owner performs no fetch and stays empty (absent plan block, SC-0i)", async () => {
    const before = calls.length;
    const { result } = renderHook(() => useAgentPlan(undefined));

    expect(calls).toHaveLength(before);
    expect(result.current.plan).toEqual({ goal: "", constraints: [], tasks: [] });
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeNull();
    expect(() => result.current.retry()).not.toThrow();
    // The controller feeds tool results unconditionally — without an owner
    // that feed must be a silent no-op, never a crash mid-turn.
    expect(() => result.current.applyToolResult({ args: { plan: PLAN }, output: { ok: true } })).not.toThrow();
    expect(calls).toHaveLength(before);
    // Saving without an owner is a programming error (the editor UI is never
    // rendered then) — caught loudly, never a silent dropped edit.
    await expect(result.current.save(PLAN)).rejects.toThrow("no plan owner");
  });

  it("exposes error honestly on failed GET without retry storm, and recovers on retry() (DK-13b)", async () => {
    const owner = { kind: "chatBranch" as const, chatId: "dk13b-err-chat", branchId: "dk13b-err-branch" };
    let resolvePending!: (value: Response) => void;
    let attempt = 0;
    customGetHandler = () => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve(response({ error: { message: "Database locked" } }, 500));
      }
      return new Promise<Response>((resolve) => {
        resolvePending = resolve;
      });
    };

    const first = renderHook(() => useAgentPlan(owner));
    await waitFor(() => expect(first.result.current.isLoading).toBe(false));
    expect(first.result.current.error).toBe("Database locked");
    expect(first.result.current.plan).toEqual({ goal: "", constraints: [], tasks: [] });
    expect(calls).toHaveLength(1);

    // Rerendering or mounting a second subscriber must not storm failed GETs.
    first.rerender();
    const second = renderHook(() => useAgentPlan(owner));
    expect(calls).toHaveLength(1);
    expect(second.result.current.error).toBe("Database locked");

    // Explicit retry clears the stale error immediately and stays single-flight.
    act(() => first.result.current.retry());
    expect(first.result.current.isLoading).toBe(true);
    expect(first.result.current.error).toBeNull();
    expect(second.result.current.isLoading).toBe(true);
    expect(calls).toHaveLength(2);

    act(() => first.result.current.retry());
    expect(calls).toHaveLength(2);

    await act(async () => {
      resolvePending(response({ plan: { ...PLAN, goal: "Recovered plan" } }));
    });
    await waitFor(() => expect(first.result.current.isLoading).toBe(false));
    expect(first.result.current.error).toBeNull();
    expect(first.result.current.plan.goal).toBe("Recovered plan");
    expect(second.result.current.plan.goal).toBe("Recovered plan");
  });

  it("retains a loaded plan if a refresh fails, and clears error on save or ingestAgentPlan (DK-13b)", async () => {
    const owner = { kind: "chatBranch" as const, chatId: "dk13b-clear-chat", branchId: "dk13b-clear-branch" };
    const { result } = renderHook(() => useAgentPlan(owner));
    await waitFor(() => expect(result.current.plan.goal).toBe("Branch plan"));

    customGetHandler = () => Promise.resolve(response({ error: { message: "Temporary outage" } }, 503));
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.error).toBe("Temporary outage");
    expect(result.current.plan.goal).toBe("Branch plan");

    await act(async () => {
      await result.current.save({ ...PLAN, goal: "Saved after error" });
    });
    expect(result.current.error).toBeNull();
    expect(result.current.plan.goal).toBe("Ship the editor");

    // A later failed refresh error clears on authoritative ingestAgentPlan too.
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.error).toBe("Temporary outage"));
    act(() => ingestAgentPlan(owner, { ...PLAN, goal: "Ingested plan" }));
    expect(result.current.error).toBeNull();
    expect(result.current.plan.goal).toBe("Ingested plan");
  });

  it("replaces the owner cache only after a successful plan tool result", async () => {
    const owner = { kind: "script" as const, scriptId: "tool-result-owner" };
    const { result } = renderHook(() => useAgentPlan(owner));
    await waitFor(() => expect(result.current.plan.goal).toBe("Ship the editor"));

    const replacement: AgentPlan = { ...PLAN, goal: "Use the streamed plan", tasks: [{ ...PLAN.tasks[0]!, title: "Replace cache" }] };
    act(() => result.current.applyToolResult({ args: { plan: replacement }, output: { ok: true, activeTitle: "Replace cache", remaining: 1 } }));
    expect(result.current.plan).toEqual(replacement);

    act(() => result.current.applyToolResult({ args: { plan: PLAN }, output: { ok: false, error: "not saved" } }));
    expect(result.current.plan).toEqual(replacement);
  });

  it("ingestAgentPlan pushes an already-saved server plan into the cache with no fetch (DR-10a)", async () => {
    const owner = { kind: "chatBranch" as const, chatId: "dr10-chat", branchId: "dr10-branch" };
    const { result } = renderHook(() => useAgentPlan(owner));
    await waitFor(() => expect(result.current.plan.goal).toBe("Branch plan"));
    const getsBefore = calls.filter((call) => call.method === "GET").length;

    const accepted: AgentPlan = {
      goal: "Accepted proposal",
      constraints: [],
      tasks: [{ id: "ev1", title: "First event", body: "", status: "active" }],
    };
    act(() => ingestAgentPlan(owner, accepted));

    expect(result.current.plan).toEqual(accepted);
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(getsBefore);
  });
});

describe("readAgentPlan / subscribeAgentPlan (DR-13)", () => {
  it("readAgentPlan returns the entry's plan and never starts a fetch (a pure visibility read)", () => {
    const owner = { kind: "chatBranch" as const, chatId: "dr13-read-chat", branchId: "dr13-read-branch" };
    const getsBefore = calls.filter((call) => call.method === "GET").length;

    // A cold entry reads empty — and creates no GET (the strip owns loading).
    expect(readAgentPlan(owner)).toEqual({ goal: "", constraints: [], tasks: [] });
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(getsBefore);

    act(() => ingestAgentPlan(owner, PLAN));
    expect(readAgentPlan(owner)).toEqual(PLAN);
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(getsBefore);
  });

  it("subscribeAgentPlan fires on every entry replace and stops after unsubscribe", () => {
    const owner = { kind: "chatBranch" as const, chatId: "dr13-sub-chat", branchId: "dr13-sub-branch" };
    let notifications = 0;
    const unsubscribe = subscribeAgentPlan(owner, () => { notifications += 1; });

    act(() => ingestAgentPlan(owner, PLAN));
    act(() => ingestAgentPlan(owner, { ...PLAN, goal: "Second replace" }));
    expect(notifications).toBe(2);

    unsubscribe();
    act(() => ingestAgentPlan(owner, { ...PLAN, goal: "After unsubscribe" }));
    expect(notifications).toBe(2);
  });
});
