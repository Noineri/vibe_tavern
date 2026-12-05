import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { brandId, type ChatId } from "@vibe-tavern/domain";
import type { EstimateChatSummaryBudgetInput } from "@vibe-tavern/api-contracts";
import { useDomEnv } from "../../../test/dom-env.js";
import type { SummaryBudgetRequest } from "./use-summary-budget.js";

useDomEnv();
const originalFetch = globalThis.fetch;
const requests: Array<{ input: EstimateChatSummaryBudgetInput; signal?: AbortSignal | null; reply: (response: Response) => void }> = [];
let act: typeof import("@testing-library/react").act;
let renderHook: typeof import("@testing-library/react").renderHook;
let waitFor: typeof import("@testing-library/react").waitFor;
let useSummaryBudget: typeof import("./use-summary-budget.js").useSummaryBudget;

beforeAll(async () => {
  ({ act, renderHook, waitFor } = await import("@testing-library/react"));
  ({ useSummaryBudget } = await import("./use-summary-budget.js"));
});

beforeEach(() => {
  globalThis.fetch = originalFetch;
  requests.length = 0;
  const fetchBudget: typeof fetch = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
    const pathname = new URL(url instanceof Request ? url.url : String(url), "http://localhost").pathname;
    if (!pathname.endsWith("/api/chats/chat-1/summaries/budget") || init?.method !== "POST") {
      throw new Error(`Unexpected budget test request: ${pathname}`);
    }
    const input: EstimateChatSummaryBudgetInput = JSON.parse(String(init.body));
    return new Promise<Response>((reply) => { requests.push({ input, signal: init.signal, reply }); });
  }, { preconnect: originalFetch.preconnect });
  globalThis.fetch = fetchBudget;
});

afterAll(() => { globalThis.fetch = originalFetch; });

const chatId = brandId<ChatId>("chat-1");
function query(branchId: string, summarizedTo: number, contextBudget = 128): SummaryBudgetRequest {
  return { chatId, input: { branchId, summarizedFrom: 1, summarizedTo, contextBudget, providerProfileId: "provider", model: "summary-model" } };
}
function result(index: number, inputTokens: number, branchId = requests[index]!.input.branchId) {
  const { input, reply } = requests[index]!;
  reply(Response.json({ branchId, inputTokens, contextBudget: input.contextBudget }));
}

// Replies deliberately ignore AbortSignal: aborting a client is not proof the
// server stopped, and a late result must never paint over the current range.
test("debounces slider ticks and fences late requests across scope and budget changes", async () => {
  const view = renderHook((request: SummaryBudgetRequest | null) => useSummaryBudget(request), { initialProps: null as SummaryBudgetRequest | null });
  view.rerender(query("a", 20));
  view.rerender(query("a", 85));
  const large = query("a", 100);
  view.rerender(large);
  expect(view.result.current).toBeNull();
  await waitFor(() => expect(requests.map((r) => r.input)).toEqual([large.input]));
  const next = query("b", 20, 512);
  view.rerender(next);
  await waitFor(() => expect(requests.map((r) => r.input)).toEqual([large.input, next.input]));
  expect(requests[0]?.signal?.aborted).toBe(true);
  await act(async () => { result(1, 60); });
  expect(view.result.current).toEqual({ branchId: "b", inputTokens: 60, contextBudget: 512 });
  await act(async () => { result(0, 900); });
  expect(view.result.current?.inputTokens).toBe(60);
  view.rerender(null);
  expect(view.result.current).toBeNull();
  expect(requests[1]?.signal?.aborted).toBe(true);
});

test("a mismatched branch or a cleared request cannot certify a fit", async () => {
  const a = query("a", 20);
  const view = renderHook((request: SummaryBudgetRequest | null) => useSummaryBudget(request), { initialProps: a as SummaryBudgetRequest | null });
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => { result(0, 2, "wrong-branch"); });
  expect(view.result.current).toBeNull();
  view.rerender(query("a", 21));
  await waitFor(() => expect(requests).toHaveLength(2));
  view.rerender(null);
  await act(async () => { result(1, 200); });
  expect(view.result.current).toBeNull();
});
