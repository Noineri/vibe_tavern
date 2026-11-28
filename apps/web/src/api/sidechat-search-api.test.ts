/**
 * fork #1 of apps/web/src/api/agent-feed-api.test.ts — fetch-boundary client + real host wiring.
 * Differences: search-only opt-in, literal q/opaque before, flat stale contract,
 * encoded thread scope and native cancellation; feed/detail remain unchanged.
 * L1: (1) relative imports, URL fixtures only, no filesystem roots;
 * (2) fetch restored before/after each and afterAll, no env/store/registry resets;
 * built-in host registration uses normal module init, no custom registrations;
 * (3) awaited results/controlled promises, no sleeps or widened timeouts;
 * (4) URL parsing and explicit ordering, no OS/file-order assumptions;
 * (5) fresh fetch fixtures, no mock.module or cross-file ordering assumptions;
 * (6) terminal responses/refusals;
 * (7) no DB, provider, filesystem setup or network; only fetch is substituted.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { SIDECHAT_SEARCH_POLICY, type SidechatSearchResponse } from "@vibe-tavern/api-contracts";
import type { AgentHostTransport } from "../lib/agent-host-registry.js";

const { useDomEnv } = await import("../../test/dom-env.js");
useDomEnv();
let api: typeof import("./sidechat-search-api.js");
let getAgentHost: typeof import("../lib/agent-host-registry.js").getAgentHost;
let RpcError: typeof import("./unwrap.js").RpcError;
beforeAll(async () => {
  api = await import("./sidechat-search-api.js");
  ({ getAgentHost } = await import("../lib/agent-host-registry.js"));
  ({ RpcError } = await import("./unwrap.js"));
  await import("../components/build/editors/copilot/experience-agent-host.js");
  await import("../components/build/editors/script-agent-host.js");
  await import("../components/chat/sidechat/sidechat-host.js");
});
const originalFetch = globalThis.fetch;
type FetchImplementation = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => ReturnType<typeof fetch>;
let requests: Array<{ url: URL; init: RequestInit | undefined }> = [];
function installFetch(implementation: FetchImplementation) {
  globalThis.fetch = Object.assign(mock<FetchImplementation>(async (input, init) => {
    requests.push({ url: new URL(input.toString(), "http://localhost"), init });
    return implementation(input, init);
  }), { preconnect: originalFetch.preconnect });
}
function respondWith(status: number, body: unknown) {
  installFetch(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
}
beforeEach(() => { globalThis.fetch = originalFetch; requests = []; });
afterEach(() => { globalThis.fetch = originalFetch; });
afterAll(() => { globalThis.fetch = originalFetch; });

const NOW = "2026-11-28T12:00:00.000Z";
function page(threadId = "t1"): SidechatSearchResponse {
  const position = { record: "message" as const, seq: 1, createdAt: NOW, id: "m1" };
  return {
    threadId, historyEpoch: 3, head: position,
    results: [{ messageId: "m1", role: "assistant", createdAt: NOW, position, snippet: "<b>alpha</b>", matches: [{ start: 3, end: 8 }] }],
    hasMore: false, nextCursor: null, scanComplete: true,
  };
}
async function failure(read: Promise<unknown>): Promise<unknown> {
  return read.then(() => undefined, (error: unknown) => error);
}

describe("sidechat search transport", () => {
  it("GETs exactly the selected thread and preserves plain snippets/ranges without a full-history read", async () => {
    const expected = page();
    respondWith(200, expected);
    expect(await api.getSidechatSearchPage("t1", { q: "alpha" })).toEqual(expected);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url.pathname.endsWith("/api/agent/threads/t1/search")).toBe(true);
    expect(requests[0]?.init?.method).toBe("GET");
    expect(requests[0]?.init?.body).toBeUndefined();
    expect(requests[0]?.url.searchParams.get("q")).toBe("alpha");
    expect(requests[0]?.url.searchParams.has("limit")).toBe(false);
    expect(requests[0]?.url.searchParams.has("before")).toBe(false);
  });

  it("encodes thread identity exactly once and keeps literal q/cursor data and explicit bounds", async () => {
    const threadId = "t/1 ?#%2F";
    const q = '  "\u044f \u0434\u043e\u043c" "say ""hi""" %_ * OR &+  ';
    const before = "opaque+/?=&%2F";
    respondWith(200, page(threadId));
    const query = { q, before, limit: SIDECHAT_SEARCH_POLICY.maxLimit, threadId: "foreign", chatId: "foreign", agentKind: "script", token: "not-business-data" };
    await api.getSidechatSearchPage(threadId, query);
    expect(requests).toHaveLength(1);
    const url = requests[0]?.url;
    expect(url?.pathname.endsWith(`/api/agent/threads/${encodeURIComponent(threadId)}/search`)).toBe(true);
    expect(url?.searchParams.get("q")).toBe(q);
    expect(url?.searchParams.get("before")).toBe(before);
    expect(url?.searchParams.get("limit")).toBe(String(SIDECHAT_SEARCH_POLICY.maxLimit));
    expect(Array.from(url?.searchParams.keys() ?? []).sort()).toEqual(["before", "limit", "q"]);
  });

  it.each([1, SIDECHAT_SEARCH_POLICY.maxLimit])("passes a valid explicit limit unchanged: %s", async (limit) => {
    respondWith(200, page());
    await api.getSidechatSearchPage("t1", { q: "a b", limit });
    expect(requests[0]?.url.searchParams.get("limit")).toBe(String(limit));
    expect(requests).toHaveLength(1);
  });

  it.each([0, -1, 1.5, Number.NaN, SIDECHAT_SEARCH_POLICY.maxLimit + 1])("does not clamp or broaden a refused limit: %s", async (limit) => {
    respondWith(400, { error: "invalid limit" });
    const error = await failure(api.getSidechatSearchPage("t1", { q: "alpha", limit }));
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ status: 400, message: "invalid limit" });
    expect(requests[0]?.url.searchParams.get("limit")).toBe(String(limit));
    expect(requests).toHaveLength(1);
  });

  it.each(["", " "])("preserves even a refused falsy/whitespace cursor instead of dropping it: %s", async (before) => {
    respondWith(400, { error: "invalid cursor" });
    const error = await failure(api.getSidechatSearchPage("t1", { q: "alpha", before }));
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ status: 400, message: "invalid cursor" });
    expect(requests[0]?.url.searchParams.has("before")).toBe(true);
    expect(requests[0]?.url.searchParams.get("before")).toBe(before);
    expect(requests).toHaveLength(1);
  });

  it("preserves empty incomplete pages and their continuation without auto-scanning", async () => {
    const expected = { ...page(), results: [], hasMore: true, nextCursor: "opaque-next", scanComplete: false };
    respondWith(200, expected);
    expect(await api.getSidechatSearchPage("t1", { q: "a b" })).toEqual(expected);
    expect(requests).toHaveLength(1);
  });

  it("preserves a complete empty snapshot without manufacturing hits or a head", async () => {
    const expected: SidechatSearchResponse = { threadId: "t1", historyEpoch: 0, head: null, results: [], hasMore: false, nextCursor: null, scanComplete: true };
    respondWith(200, expected);
    expect(await api.getSidechatSearchPage("t1", { q: "alpha" })).toEqual(expected);
    expect(requests).toHaveLength(1);
  });

  it("echoes the exact returned cursor rather than decoding it or restarting a later page", async () => {
    const first = { ...page(), hasMore: true, nextCursor: "opaque+/?=&", scanComplete: false };
    respondWith(200, first);
    const result = await api.getSidechatSearchPage("t1", { q: "alpha" });
    respondWith(200, { ...page(), results: [] });
    await api.getSidechatSearchPage("t1", { q: "alpha", before: result.nextCursor ?? undefined });
    expect(requests).toHaveLength(2);
    expect(requests[1]?.url.searchParams.get("before")).toBe(first.nextCursor);
  });

  it("refuses a foreign thread echo instead of exposing another session's hits", async () => {
    respondWith(200, page("foreign"));
    await expect(api.getSidechatSearchPage("t1", { q: "alpha" })).rejects.toThrow("thread");
    expect(requests).toHaveLength(1);
  });

  it.each([0, 7, Number.MAX_SAFE_INTEGER])("maps only a valid flat stale 409, carrying current epoch %s without retry", async (historyEpoch) => {
    respondWith(409, { error: "refresh this search", code: "SIDECHAT_SEARCH_STALE", historyEpoch });
    const error = await failure(api.getSidechatSearchPage("t1", { q: "alpha", before: "old-cursor" }));
    expect(error).toBeInstanceOf(api.SidechatSearchStaleError);
    if (!(error instanceof api.SidechatSearchStaleError)) throw new Error("Expected a typed search-stale error");
    expect(error.name).toBe("SidechatSearchStaleError");
    expect(error.code).toBe("SIDECHAT_SEARCH_STALE");
    expect(error.historyEpoch).toBe(historyEpoch);
    expect(error.message).toBe("refresh this search");
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["unknown code", { error: "other conflict", code: "AGENT_FEED_STALE_WINDOW", historyEpoch: 2 }],
    ["missing epoch", { error: "bad stale", code: "SIDECHAT_SEARCH_STALE" }],
    ["negative epoch", { error: "bad stale", code: "SIDECHAT_SEARCH_STALE", historyEpoch: -1 }],
    ["fractional epoch", { error: "bad stale", code: "SIDECHAT_SEARCH_STALE", historyEpoch: 1.5 }],
    ["null epoch", { error: "bad stale", code: "SIDECHAT_SEARCH_STALE", historyEpoch: null }],
    ["text epoch", { error: "bad stale", code: "SIDECHAT_SEARCH_STALE", historyEpoch: "2" }],
    ["unsafe epoch", { error: "bad stale", code: "SIDECHAT_SEARCH_STALE", historyEpoch: Number.MAX_SAFE_INTEGER + 1 }],
    ["missing message", { code: "SIDECHAT_SEARCH_STALE", historyEpoch: 2 }],
    ["extra field", { error: "bad stale", code: "SIDECHAT_SEARCH_STALE", historyEpoch: 2, unexpected: true }],
    ["nested envelope", { error: { message: "nested conflict", details: { code: "SIDECHAT_SEARCH_STALE", historyEpoch: 2 } } }],
  ])("does not misclassify a malformed/different conflict: %s", async (_label, body) => {
    respondWith(409, body);
    const error = await failure(api.getSidechatSearchPage("t1", { q: "alpha" }));
    expect(error).toBeInstanceOf(RpcError);
    expect(error).not.toBeInstanceOf(api.SidechatSearchStaleError);
    expect(error).toMatchObject({ status: 409 });
    expect(requests).toHaveLength(1);
  });

  it("reads an ordinary conflict body once and preserves its shared error message", async () => {
    const response = new Response(JSON.stringify({ error: { message: "another conflict" } }), { status: 409 });
    const read = response.json.bind(response);
    let reads = 0;
    response.json = () => { reads++; return read(); };
    installFetch(async () => response);
    const error = await failure(api.getSidechatSearchPage("t1", { q: "alpha" }));
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ status: 409, message: "another conflict" });
    expect(reads).toBe(1);
    expect(response.bodyUsed).toBe(true);
  });

  it("keeps malformed conflict JSON on the ordinary RpcError path", async () => {
    installFetch(async () => new Response("not json", { status: 409 }));
    const error = await failure(api.getSidechatSearchPage("t1", { q: "alpha" }));
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ status: 409, message: "Request failed: 409" });
  });

  it.each([400, 403, 404, 422, 500, 503])("preserves the existing error mapping without retries: HTTP %s", async (status) => {
    respondWith(status, { error: { message: `refused ${status}` } });
    const error = await failure(api.getSidechatSearchPage("t1", { q: '"', before: "bad-cursor" }));
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ status, message: `refused ${status}` });
    expect(requests[0]?.url.searchParams.get("q")).toBe('"');
    expect(requests[0]?.url.searchParams.get("before")).toBe("bad-cursor");
    expect(requests).toHaveLength(1);
  });

  it("does not promote a stale-shaped body with a non-409 status", async () => {
    respondWith(500, { error: "server failed", code: "SIDECHAT_SEARCH_STALE", historyEpoch: 2 });
    const error = await failure(api.getSidechatSearchPage("t1", { q: "alpha" }));
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ status: 500, message: "server failed" });
  });

  it("propagates network refusal unchanged without extra requests", async () => {
    const error = new TypeError("offline fixture");
    installFetch(async () => { throw error; });
    expect(await failure(api.getSidechatSearchPage("t1", { q: "alpha" }))).toBe(error);
    expect(requests).toHaveLength(1);
  });

  it("forwards the native signal and preserves cancellation without retrying", async () => {
    const entered = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    const controller = new AbortController();
    installFetch(async (_input, init) => {
      const signal = init?.signal;
      if (signal) signal.addEventListener("abort", () => response.reject(signal.reason), { once: true });
      entered.resolve();
      return response.promise;
    });
    const outcome = api.getSidechatSearchPage("t1", { q: "alpha" }, controller.signal).then(
      (value) => ({ kind: "ready" as const, value }),
      (error: unknown) => ({ kind: "failed" as const, error }),
    );
    try {
      await entered.promise;
      expect(requests[0]?.init?.signal).toBe(controller.signal);
      controller.abort();
      const result = await outcome;
      expect(result.kind).toBe("failed");
      if (result.kind !== "failed") throw new Error("Expected cancellation");
      expect(result.error).toBe(controller.signal.reason);
      expect(requests).toHaveLength(1);
    } finally {
      controller.abort();
      response.resolve(new Response(JSON.stringify(page())));
      await outcome;
    }
  });
});

describe("search host capability", () => {
  it("only sidechat opts in by identity; feed/detail bindings remain the existing functions", async () => {
    const feed = await import("./agent-feed-api.js");
    const sidechat = getAgentHost("sidechat-ooc").transport;
    expect(sidechat.search).toBe(api.getSidechatSearchPage);
    for (const kind of ["experience", "script"]) expect(getAgentHost(kind).transport.search).toBeUndefined();
    for (const kind of ["experience", "script", "sidechat-ooc"]) {
      const transport = getAgentHost(kind).transport;
      expect(transport.feed?.page).toBe(feed.getAgentFeedPage);
      expect(transport.feed?.detail).toBe(feed.getAgentEventDetail);
    }
  });

  it("the actual registered capability makes only the selected search request", async () => {
    respondWith(200, page());
    const search = getAgentHost("sidechat-ooc").transport.search;
    expect(search).toBeDefined();
    if (!search) throw new Error("Missing sidechat search capability");
    const result = await search("t1", { q: "alpha", limit: 1 });
    expect(result.results.map((hit) => hit.messageId)).toEqual(["m1"]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url.pathname.endsWith("/api/agent/threads/t1/search")).toBe(true);
  });

  it("a legacy custom transport remains valid without search/feed/runs and keeps its full-list seam", async () => {
    const source = getAgentHost("experience").transport;
    const legacy: AgentHostTransport = { ...source };
    delete legacy.feed;
    delete legacy.runs;
    delete legacy.search;
    expect(legacy.search).toBeUndefined();
    expect(legacy.feed).toBeUndefined();
    expect(legacy.listMessages).toBe(source.listMessages);
    respondWith(200, []);
    expect(await legacy.listMessages("t1")).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url.pathname.endsWith("/api/experience-copilot/t1/messages")).toBe(true);
  });
});
