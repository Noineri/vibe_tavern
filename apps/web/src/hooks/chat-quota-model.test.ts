import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createChatQuotaModel, formatChatQuotaCharge } from "./chat-quota-model.js";

const originalFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = originalFetch; });
afterAll(() => { globalThis.fetch = originalFetch; });

const summary = { requestCount: 1, knownCount: 1, unknownCount: 0, knownCostUsd: "0.000001" };
const receipt = { requestId: "r", providerProfileId: "p", sentAt: "2026-01-01T00:00:00.000Z", firstResponseAt: null, generationId: "g", provider: "actual", serviceTier: "flex", endpointTag: null, costUsd: "0", inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: null, pinMismatch: false };
function record(chatId: string, branchId: string) {
  return { chatId, branchId, totals: summary, byPurpose: { chat: summary, warm: { requestCount: 0, knownCount: 0, unknownCount: 0, knownCostUsd: "0" } }, lastReply: receipt };
}

describe("chat quota model", () => {
  test("separates tiny positive, zero and unknown display charges", () => {
    expect(formatChatQuotaCharge("0.000001", 2)).toEqual({ kind: "below-precision", value: "0.01" });
    expect(formatChatQuotaCharge("0", 2)).toEqual({ kind: "known", value: "0.00" });
    expect(formatChatQuotaCharge(null, 2)).toEqual({ kind: "unknown" });
  });
  test("isolates reads by scope, failures and stale invalidations", async () => {
    const pending: Array<(response: Response) => void> = [];
    globalThis.fetch = Object.assign(() => new Promise<Response>((resolve) => pending.push(resolve)), { preconnect: originalFetch.preconnect });
    const model = createChatQuotaModel();
    const a = model.setScope({ chatId: "a", branchId: "one", providerProfileId: "p", model: "m", route: "old" });
    const b = model.setScope({ chatId: "b", branchId: "two", providerProfileId: "p", model: "m", route: "new" });
    expect(model.getState().chat).toBeNull();
    pending[2]!(Response.json(record("b", "two")));
    pending[3]!(new Response("error", { status: 500 }));
    await b;
    expect(model.getState().chat?.lastReply?.provider).toBe("actual");
    expect(model.getState().key).toBeNull();
    pending[0]!(Response.json(record("a", "one")));
    pending[1]!(Response.json({ providerProfileId: "p" }));
    await a;
    expect(model.getState().chat?.chatId).toBe("b");
    await model.invalidate("a");
    expect(pending.length).toBe(4);
    const refreshed = model.invalidate("b");
    pending[4]!(new Response("error", { status: 500 }));
    pending[5]!(Response.json({ providerProfileId: "p" }));
    await refreshed;
    expect(model.getState().chat?.lastReply?.serviceTier).toBe("flex");
    expect(model.getState().key?.providerProfileId).toBe("p");
    const routeChange = model.setScope({ chatId: "b", branchId: "two", providerProfileId: "p", model: "m2", route: "different" });
    expect(model.getState().chat?.lastReply?.provider).toBe("actual");
    const newer = model.invalidate("b");
    pending[8]!(Response.json(record("b", "two")));
    pending[9]!(Response.json({ providerProfileId: "p" }));
    await newer;
    pending[6]!(Response.json({ ...record("b", "two"), lastReply: { ...receipt, provider: "stale" } }));
    pending[7]!(new Response("error", { status: 500 }));
    await routeChange;
    expect(model.getState().chat?.lastReply?.provider).toBe("actual");
    expect(model.getState().keyError).toBe(false);
    const branchChange = model.setScope({ chatId: "b", branchId: "three", providerProfileId: "q", model: "m2", route: "different" });
    expect(model.getState().chat).toBeNull();
    expect(model.getState().key).toBeNull();
    pending[10]!(new Response("error", { status: 500 }));
    pending[11]!(Response.json({ providerProfileId: "q" }));
    await branchChange;
    expect(model.getState().chatError).toBe(true);
    expect(model.getState().key?.providerProfileId).toBe("q");
  });
});
