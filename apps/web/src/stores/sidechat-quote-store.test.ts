import { describe, expect, it } from "bun:test";
import { createSidechatQuoteStore } from "./sidechat-quote-store.js";

// L1: 1 no paths/files; 2 fresh local store per test, no globals/registry/env;
// 3 synchronous state transitions, no timers/waits; 4 no OS/order assumptions;
// 5 T0 real store/schema/formatter, no mocks; 6 terminal state and exact token
// identity, not transient React frames; 7 no DB/provider/heavy setup.
const input = (text = "Selected fragment") => ({ text, label: "Original speaker / RP / variant 2",
  source: { kind: "rp" as const, chatId: "chat", branchId: "branch", messageId: "source", variantId: "variant-2" } });
function harness(threadId: string | null = "thread") {
  const store = createSidechatQuoteStore(); const scope = store.getState().activate("owner", threadId);
  return { store, scope, state: store.getState, stage: (text?: string, typed = "") => store.getState().stage(scope, input(text), typed) };
}
function dispatch(h: ReturnType<typeof harness>, typed = "Question") {
  const result = h.state().beginDispatch(h.scope, typed);
  if (!result.ok) throw new Error(`Fixture dispatch refused: ${result.reason}`);
  return result.dispatch;
}
it("stages frozen duplicates in insertion order and removes one exact quote without source lookups", () => {
  const h = harness(); const mutable = input();
  const first = h.state().stage(h.scope, mutable, "draft"); const second = h.stage();
  expect(first.ok).toBe(true); expect(second.ok).toBe(true);
  mutable.text = "edited"; mutable.label = "renamed"; mutable.source.variantId = "swiped";
  expect(h.state().quotes).toHaveLength(2);
  expect(h.state().quotes[0]?.text).toBe("Selected fragment");
  expect(h.state().quotes[0]?.label).toBe("Original speaker / RP / variant 2");
  expect(h.state().quotes[0]?.source).toEqual(input().source);
  expect(h.state().quotes[0]?.id).not.toBe(h.state().quotes[1]?.id);
  expect(h.state().remove(h.scope, h.state().quotes[0]!.id)).toBe(true);
  expect(h.state().quotes).toHaveLength(1); expect(h.state().remove(h.scope, "missing")).toBe(false);
});
it.each(["", "  \n\t"])("refuses empty selection %j without fallback or state mutation", (text) => {
  const h = harness(); const previous = h.state().quotes;
  expect(h.stage(text)).toEqual({ ok: false, reason: "empty" }); expect(h.state().quotes).toBe(previous);
});
it("validates aggregate wire budget at staging and at dispatch without truncation or losing existing data", () => {
  const h = harness(); h.stage("Kept"); const previous = h.state().quotes;
  expect(h.stage("<".repeat(10_000))).toEqual({ ok: false, reason: "too-long" });
  expect(h.stage("next", "x".repeat(50_000))).toEqual({ ok: false, reason: "too-long" });
  expect(h.state().beginDispatch(h.scope, "x".repeat(50_000))).toEqual({ ok: false, reason: "too-long" });
  expect(h.state().quotes).toBe(previous); expect(h.state().delivery).toBeNull();
  expect(h.state().beginDispatch(h.scope, "short").ok).toBe(true);
});
it("quote-only dispatch freezes content and exact IDs under a synchronous single-flight guard", () => {
  const h = harness(); h.stage(); const d = dispatch(h, "");
  expect(d.content.startsWith("> ")).toBe(true); expect(d.quoteIds).toEqual(h.state().quotes.map(q => q.id));
  expect(Object.isFrozen(d)).toBe(true); expect(Object.isFrozen(d.quoteIds)).toBe(true);
  expect(h.state().beginDispatch(h.scope, "second")).toEqual({ ok: false, reason: "busy" });
  expect(h.state().delivery).toEqual({ status: "sending", dispatch: d });
  expect(h.state().quotes).toHaveLength(1);
});
it("confirmed saved-row identity consumes only the dispatched batch, not selections added after dispatch", () => {
  const h = harness(); h.stage("first"); h.stage("second"); const d = dispatch(h);
  h.stage("newer"); expect(d.quoteIds).toHaveLength(2); expect(d.content).not.toContain("newer");
  expect(h.state().confirmSaved(d, "persisted-user-row")).toBe(true);
  expect(h.state().quotes.map(q => q.text)).toEqual(["newer"]); expect(h.state().delivery).toBeNull();
  expect(h.state().confirmSaved(d, "persisted-user-row")).toBe(false);
  const next = dispatch(h); expect(next.id).not.toBe(d.id);
  expect(h.state().confirmSaved(d, "persisted-user-row")).toBe(false);
  expect(h.state().delivery?.dispatch).toBe(next);
});
it("rejects missing save identity and copied/foreign dispatch references", () => {
  const h = harness(); h.stage(); const d = dispatch(h);
  expect(h.state().confirmSaved(d, "")).toBe(false);
  expect(h.state().confirmSaved({ ...d }, "row")).toBe(false);
  expect(h.state().markUnknown({ ...d })).toBe(false);
  expect(h.state().refuse({ ...d })).toBe(false);
  expect(h.state().quotes).toHaveLength(1); expect(h.state().delivery?.dispatch).toBe(d);
});
it("pre-save refusal keeps the batch, whereas later provider failure/Stop cannot restore confirmed quotes", () => {
  const h = harness(); h.stage(); const first = dispatch(h);
  expect(h.state().refuse(first)).toBe(true); expect(h.state().quotes).toHaveLength(1);
  const second = dispatch(h); expect(h.state().confirmSaved(second, "saved")).toBe(true);
  expect(h.state().refuse(second)).toBe(false); expect(h.state().markUnknown(second)).toBe(false);
  expect(h.state().quotes).toHaveLength(0); expect(h.state().delivery).toBeNull();
});
it("unknown delivery is explicit, retains its batch and refuses another POST until resolved", () => {
  const h = harness(); h.stage(); const d = dispatch(h);
  expect(h.state().markUnknown(d)).toBe(true);
  expect(h.state().delivery).toEqual({ status: "unconfirmed", dispatch: d });
  expect(h.state().beginDispatch(h.scope, "retry")).toEqual({ ok: false, reason: "unconfirmed" });
  expect(h.state().refuse(d)).toBe(false); // A disconnect is not proof of a pre-save refusal.
  h.stage("next draft");
  expect(h.state().confirmSaved(d, "late-replayed-user-row")).toBe(true);
  expect(h.state().quotes.map(q => q.text)).toEqual(["next draft"]);
});
it("removal during dispatch is idempotent and cannot clear newer quotes on a late receipt", () => {
  const h = harness(); h.stage(); const d = dispatch(h); h.state().remove(h.scope, d.quoteIds[0]!);
  h.stage("new"); expect(h.state().confirmSaved(d, "saved")).toBe(true);
  expect(h.state().quotes.map(q => q.text)).toEqual(["new"]);
});
it("only an unresolved SAME owner intent binds once to its actual session, retaining captured text", () => {
  const h = harness(null); h.stage("unresolved"); const quote = h.state().quotes[0];
  expect(h.state().beginDispatch(h.scope, "question")).toEqual({ ok: false, reason: "waiting" });
  const resolved = h.state().activate("owner", "actual-thread");
  expect(resolved.generation).toBe(h.scope.generation); expect(resolved.threadId).toBe("actual-thread");
  expect(h.state().quotes[0]).toBe(quote); expect(h.state().stage(h.scope, input())).toEqual({ ok: false, reason: "scope" });
  expect(h.state().activate("owner", "actual-thread")).toBe(resolved);
  h.state().activate("owner", "other-thread"); expect(h.state().quotes).toHaveLength(0);
});
it("actual owner/thread A-B-A invalidates old append/remove/dispatch/receipt/clear tokens", () => {
  const h = harness(); h.stage(); const d = dispatch(h); const old = h.scope;
  const b = h.state().activate("other", "thread"); expect(h.state().quotes).toHaveLength(0);
  const a = h.state().activate("owner", "thread"); expect(a.generation).toBeGreaterThan(b.generation);
  h.state().stage(a, input("new owner draft"));
  expect(h.state().stage(old, input())).toEqual({ ok: false, reason: "scope" });
  expect(h.state().remove(old, h.state().quotes[0]!.id)).toBe(false);
  expect(h.state().beginDispatch(old, "old")).toEqual({ ok: false, reason: "scope" });
  expect(h.state().clear(old)).toBe(false); expect(h.state().confirmSaved(d, "old row")).toBe(false);
  expect(h.state().markUnknown(d)).toBe(false); expect(h.state().refuse(d)).toBe(false);
  expect(h.state().quotes.map(q => q.text)).toEqual(["new owner draft"]);
});
it("a resolved-to-unresolved transition is a real reset, not an opportunity to retarget old quotes", () => {
  const h = harness(); h.stage(); const unresolved = h.state().activate("owner", null);
  expect(unresolved.generation).toBeGreaterThan(h.scope.generation); expect(h.state().quotes).toHaveLength(0);
});
it("new selections budget only the next batch while the previous batch is sending or unconfirmed", () => {
  for (const unknown of [false, true]) {
    const h = harness(); expect(h.stage("a".repeat(30_000)).ok).toBe(true);
    const first = h.state().quotes[0]!; const sent = dispatch(h, "");
    if (unknown) h.state().markUnknown(sent);
    expect(h.stage("b".repeat(30_000)).ok).toBe(true);
    const next = h.state().quotes[1]!; const before = h.state().quotes;
    expect(h.state().quotes).toEqual([first, next]);
    expect(sent.quoteIds).toEqual([first.id]); expect(sent.content).not.toContain("b".repeat(100));
    expect(h.stage("c".repeat(30_000))).toEqual({ ok: false, reason: "too-long" });
    expect(h.state().quotes).toBe(before);
    expect(h.state().confirmSaved(sent, "actual-saved-row")).toBe(true);
    expect(h.state().quotes).toEqual([next]);
    expect(dispatch(h, "").quoteIds).toEqual([next.id]);
  }
});
it("a proven refusal retains both large batches and refuses an oversized retry without truncation", () => {
  const h = harness(); h.stage("a".repeat(30_000)); const sent = dispatch(h, "");
  expect(h.stage("b".repeat(30_000)).ok).toBe(true);
  const before = h.state().quotes;
  expect(h.state().refuse(sent)).toBe(true);
  expect(h.state().quotes).toBe(before);
  expect(h.state().beginDispatch(h.scope, "")).toEqual({ ok: false, reason: "too-long" });
  expect(h.state().quotes).toBe(before); expect(h.state().delivery).toBeNull();
  expect(h.state().remove(h.scope, sent.quoteIds[0]!)).toBe(true);
  expect(dispatch(h, "").quoteIds).toEqual([before[1]!.id]);
});
it("same-session activation retains state across breakpoint/panel/search remounts; reload starts empty", () => {
  const h = harness(); h.stage(); const quotes = h.state().quotes;
  for (let i = 0; i < 4; i++) expect(h.state().activate("owner", "thread")).toBe(h.scope);
  expect(h.state().quotes).toBe(quotes);
  expect(createSidechatQuoteStore().getState().quotes).toHaveLength(0);
  expect(h.state().clear(h.scope)).toBe(true); expect(h.state().scope).toBeNull();
  const newScope = h.state().activate("owner", "thread"); expect(newScope.generation).toBeGreaterThan(h.scope.generation);
});
