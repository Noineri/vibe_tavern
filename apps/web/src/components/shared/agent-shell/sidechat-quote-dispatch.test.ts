/** L1: 1 relative imports, selected URL is literal fixture text, not a path; 2 all five seeded stores,
 * fetch, subscriptions and translation spy restored, no registry reset/i18n init;
 * 3 synchronous resolved transitions, no sleeps; 4 no OS/order assumptions;
 * 5 real host, authority, store, formatter and ticket, only network/i18next edges;
 * 6 actual immutable batches/current-state identities; 7 no DB, filesystem,
 * model discovery, provider generation or expensive setup. */
import { afterAll, afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { brandId, type AgentThreadOwner, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import { testFetch } from "@vibe-tavern/test-fetch";
import { useDomEnv } from "../../../../test/dom-env.js";
import { seedShellStores } from "../../../../test/agent-shell-harness.js";
import { wireBranch, wireChat } from "../../../../test/wire-fixtures.js";
import { getAgentHost, agentOwnerKey, type AgentHostContext, type AgentComposerContentAdapter } from "../../../lib/agent-host-registry.js";
import { formatSidechatQuotes } from "../../../lib/sidechat-quote.js";
import { useSidechatQuoteStore } from "../../../stores/sidechat-quote-store.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { useChatStore } from "../../../stores/chat-store.js";
import { useBootstrapStore } from "../../../stores/api-actions/bootstrap-actions.js";
import { useProviderDataStore } from "../../../stores/provider-data-store.js";
import "../../chat/sidechat/sidechat-host.js";

useDomEnv();
const { i18next } = await import("../../../i18n/i18n.js");
// Same generic key-echo edge as the controller fixture; never initialize i18n.
const translate = spyOn(i18next, "t").mockImplementation(((key: string) => key) as typeof i18next.t);
const original = { quotes: useSidechatQuoteStore.getState(), snapshot: useSnapshotStore.getState(),
  chat: useChatStore.getState(), bootstrap: useBootstrapStore.getState(), providers: useProviderDataStore.getState(), fetch: globalThis.fetch };
const disposers: Array<() => void> = [];
let networkCalls = 0;
const host = getAgentHost("sidechat-ooc");
const lifecycle = host.sessionLifecycle;
if (lifecycle === undefined) throw new Error("Real sidechat session authority is required");
const owner: AgentThreadOwner = { kind: "chat", chatId: "chat-a", branchId: "branch-a", agentKind: "sidechat-ooc" };
function showOwner(id: string) {
  const chat = wireChat({ id: brandId<ChatId>(`chat-${id}`), mode: "rp" });
  const branch = wireBranch({ id: brandId<ChatBranchId>(`branch-${id}`), chatId: chat.id });
  useChatStore.getState().setActiveChatId(chat.id);
  useSnapshotStore.setState({ activeChat: chat, activeBranch: branch });
}
function restore() {
  for (const dispose of disposers.splice(0)) dispose();
  globalThis.fetch = original.fetch;
  useSnapshotStore.setState(original.snapshot, true); useChatStore.setState(original.chat, true);
  useBootstrapStore.setState(original.bootstrap, true); useProviderDataStore.setState(original.providers, true);
  useSidechatQuoteStore.setState(original.quotes, true);
}
beforeEach(() => {
  restore(); networkCalls = 0;
  globalThis.fetch = testFetch(async (input) => { networkCalls++; throw new Error(`Unexpected network: ${String(input)}`); });
  seedShellStores({ agentKinds: { "sidechat-ooc": { agentKind: "sidechat-ooc", providerProfileId: null, modelName: null,
    defaultProfileId: null, updatedAt: "", servesChatModes: ["rp"], autoCompactDefault: true } } });
  showOwner("a"); useSidechatQuoteStore.setState({ scope: null, quotes: [], delivery: null });
  lifecycle.onOwner(owner); lifecycle.onResolved(owner, "t1");
});
afterEach(() => { try { expect(networkCalls).toBe(0); } finally { restore(); } });
afterAll(() => { restore(); translate.mockRestore(); });
function context(threadId: string | null = "t1"): AgentHostContext {
  return { owner, threadId, isSending: false, bridge: { session: null, setInputPrefill: () => { throw new Error("Quote preflight must not replace composer prefill"); } } };
}
function adapter(ctx = context()) {
  const value = host.composerContent?.(ctx);
  if (value === undefined) throw new Error("Real optional sidechat content adapter is required");
  return value;
}
function scope() {
  const current = useSidechatQuoteStore.getState().scope;
  if (current === null) throw new Error("Fixture requires the actual resolved scope");
  return current;
}
function input(text = "  **literal** <tag> [link](https://invalid.example) ![image](x)\n\t😀  ") {
  return { text, label: "Original speaker · variant 2", source: { kind: "rp" as const,
    chatId: "chat-a", branchId: "branch-a", messageId: "rp-row", variantId: "variant-7" } };
}
function stage(text?: string) {
  const result = useSidechatQuoteStore.getState().stage(scope(), input(text));
  if (!result.ok) throw new Error(`Fixture stage refused: ${result.reason}`);
  return result.quote;
}
function prepare(a: AgentComposerContentAdapter, text = "", onSubmitted?: () => void, onSaved?: (messageId: string) => void) {
  const result = a.prepare(text, false, { onSubmitted, onSaved });
  if (!result.ok || result.dispatch === null) throw new Error("Expected a real frozen quote ticket");
  return { ...result, dispatch: result.dispatch };
}

it("inspection is read-only and derives the same safe content as the real formatter", () => {
  const quote = stage(); const a = adapter(); const before = useSidechatQuoteStore.getState();
  const typed = "  Exact question\n\n  ";
  expect(a.getSnapshot()).toBe(before); expect(a.getSnapshot()).toBe(before);
  expect(a.inspect(typed, false)).toEqual({ ok: true, content: formatSidechatQuotes([quote], typed) });
  expect(useSidechatQuoteStore.getState()).toBe(before);
  expect(useSidechatQuoteStore.getState().delivery).toBeNull();
});
it("quote-only preparation freezes one batch; submission/receipt, not assistant finish, consume it", () => {
  const quote = stage(); const a = adapter(); let submitted = 0;
  const prepared = prepare(a, "", () => { submitted++; });
  const batch = useSidechatQuoteStore.getState().delivery?.dispatch;
  expect(batch?.quoteIds).toEqual([quote.id]); expect(batch?.content).toBe(prepared.content);
  expect(prepared.dispatch.content).toBe(formatSidechatQuotes([quote], ""));
  expect(submitted).toBe(0); expect(prepared.dispatch.claim()).toBe(true);
  expect(prepared.dispatch.submit()).toBe(true); expect(submitted).toBe(1);
  const newer = stage("New next-message quote");
  expect(prepared.dispatch.content).not.toContain("New next-message quote");
  const remounted = adapter(); expect(remounted.inspect("next", false)).toMatchObject({ ok: false, reason: "busy" });
  prepared.dispatch.saved("  ");
  expect(useSidechatQuoteStore.getState().quotes).toEqual([quote, newer]);
  prepared.dispatch.saved("actual-own-row");
  expect(useSidechatQuoteStore.getState().quotes).toEqual([newer]);
  expect(useSidechatQuoteStore.getState().delivery).toBeNull();
  const saved = useSidechatQuoteStore.getState();
  prepared.dispatch.saved("duplicate-row"); prepared.dispatch.settle(true);
  expect(useSidechatQuoteStore.getState()).toBe(saved);
});
it("refusal before POST and an explicit later request refusal retain the exact snapshots", () => {
  stage(); const a = adapter(); const quotes = useSidechatQuoteStore.getState().quotes;
  const first = prepare(a); first.dispatch.claim(); first.dispatch.settle(false);
  expect(useSidechatQuoteStore.getState().quotes).toBe(quotes);
  expect(useSidechatQuoteStore.getState().delivery).toBeNull();
  const second = prepare(a); second.dispatch.claim(); second.dispatch.submit(); second.dispatch.refuse();
  second.dispatch.saved("winner-row");
  expect(useSidechatQuoteStore.getState().quotes).toBe(quotes);
  expect(useSidechatQuoteStore.getState().delivery).toBeNull();
});
it("unknown delivery stays locked even after local removal; only its late own receipt confirms", () => {
  const quote = stage(); const a = adapter(); const { dispatch } = prepare(a);
  dispatch.claim(); dispatch.submit(); dispatch.settle(true); dispatch.refuse();
  expect(a.inspect("retry", false)).toMatchObject({ ok: false, reason: "unconfirmed" });
  useSidechatQuoteStore.getState().remove(scope(), quote.id);
  const before = useSidechatQuoteStore.getState();
  expect(a.prepare("ordinary text must not bypass the lock", true)).toMatchObject({ ok: false, reason: "unconfirmed" });
  expect(useSidechatQuoteStore.getState()).toBe(before);
  dispatch.saved("late-owned-row");
  expect(useSidechatQuoteStore.getState().delivery).toBeNull();
  expect(a.prepare("  ordinary  ", false)).toEqual({ ok: true, content: "ordinary", dispatch: null });
});
it("aggregate validation includes frozen labels/escaping/separators and exact typed text", () => {
  const quote = stage(); const a = adapter(); const quotes = useSidechatQuoteStore.getState().quotes;
  const base = formatSidechatQuotes([quote], "");
  const exact = "x".repeat(50_000 - [...base].length - 2);
  expect(base).toContain("&#");
  const view = a.inspect(exact, false);
  expect(view.ok).toBe(true);
  if (view.ok) { expect([...view.content].length).toBe(50_000); expect(view.content.length).toBe(50_001); }
  expect(a.inspect(`${exact}x`, false)).toMatchObject({ ok: false, reason: "too-long", message: "sidechat_quote_too_long" });
  expect(a.prepare(`${exact}x`, true)).toMatchObject({ ok: false, reason: "too-long" });
  expect(useSidechatQuoteStore.getState().quotes).toBe(quotes);
  expect(useSidechatQuoteStore.getState().delivery).toBeNull();
  expect([...prepare(a, exact).content].length).toBe(50_000);
});
it("without quotes the legacy trimming/file-only rules add no dispatch or quote-store writes", () => {
  const a = adapter(); const before = useSidechatQuoteStore.getState(); let submitted = 0;
  expect(a.inspect("  ordinary\n  ", false)).toEqual({ ok: true, content: "ordinary" });
  expect(a.prepare("  ordinary\n  ", false, { onSubmitted: () => { submitted++; } })).toEqual({ ok: true, content: "ordinary", dispatch: null });
  expect(a.inspect(" \n ", false)).toMatchObject({ ok: false, reason: "empty", message: null });
  expect(a.prepare(" \n ", true)).toEqual({ ok: true, content: "", dispatch: null });
  expect(submitted).toBe(0); expect(useSidechatQuoteStore.getState()).toBe(before);
});
it("an unresolved actual session waits without activation/creation or losing quotes", () => {
  lifecycle.onResolved(owner, null); const quote = stage(); const a = adapter(context(null));
  const before = useSidechatQuoteStore.getState();
  expect(a.inspect("question", false)).toMatchObject({ ok: false, reason: "waiting", message: "sidechat_quote_waiting_session" });
  expect(a.prepare("question", false)).toMatchObject({ ok: false, reason: "waiting" });
  expect(useSidechatQuoteStore.getState()).toBe(before);
  lifecycle.onResolved(owner, "actual-session");
  expect(useSidechatQuoteStore.getState().quotes[0]).toBe(quote);
  expect(prepare(adapter(context("actual-session"))).dispatch.content).toBe(formatSidechatQuotes([quote], ""));
});
it("a foreign thread, active-chat mismatch or non-served owner cannot retarget the quote", () => {
  stage(); const a = adapter(); const before = useSidechatQuoteStore.getState();
  expect(adapter(context("other-session")).prepare("old", false)).toMatchObject({ ok: false, reason: "scope" });
  const foreign = wireChat({ id: brandId<ChatId>("different-active-chat") });
  useChatStore.getState().setActiveChatId(foreign.id);
  expect(a.prepare("old", false)).toMatchObject({ ok: false, reason: "scope" });
  showOwner("a");
  const data = useBootstrapStore.getState().data;
  if (!data) throw new Error("Seeded bootstrap required");
  const settings = data.agentKindSettings["sidechat-ooc"];
  if (!settings) throw new Error("Seeded sidechat settings required");
  useBootstrapStore.setState({ data: { ...data, agentKindSettings: { ...data.agentKindSettings, "sidechat-ooc": { ...settings, servesChatModes: [] } } } });
  expect(a.prepare("old", false)).toMatchObject({ ok: false, reason: "scope" });
  expect(useSidechatQuoteStore.getState()).toBe(before);
});
for (const transition of ["owner", "session"] as const) it(`${transition} A-B-A makes the old saved/refusal/unknown callbacks inert`, () => {
  stage(); const a = adapter(); const { dispatch } = prepare(a); dispatch.claim(); dispatch.submit();
  const oldScope = scope();
  if (transition === "owner") { showOwner("b"); showOwner("a"); lifecycle.onOwner(owner); }
  else lifecycle.onResolved(owner, "other-session");
  lifecycle.onResolved(owner, "t1"); const newer = stage("New generation");
  expect(scope()).not.toBe(oldScope); expect(scope().ownerKey).toBe(agentOwnerKey(owner));
  const before = useSidechatQuoteStore.getState();
  dispatch.saved("old-row"); dispatch.refuse(); dispatch.settle(true);
  expect(useSidechatQuoteStore.getState()).toBe(before);
  expect(useSidechatQuoteStore.getState().quotes).toEqual([newer]);
});
it("the dispatch does not retain mutable host context/source data or a second typed draft", () => {
  const ctx = context(); const a = adapter(ctx); const mutable = input("Frozen passage");
  const result = useSidechatQuoteStore.getState().stage(scope(), mutable);
  expect(result.ok).toBe(true);
  mutable.text = "Changed source"; mutable.label = "Renamed"; mutable.source.variantId = "swiped";
  const prepared = prepare(a, "  typed exactly  ");
  ctx.threadId = "retargeted"; ctx.owner = { kind: "script", scriptId: "unrelated" };
  expect(prepared.dispatch.claim()).toBe(true); expect(prepared.dispatch.submit()).toBe(true);
  expect(prepared.content).toContain("Frozen&#32;passage"); expect(prepared.content).not.toContain("Changed&#32;source");
  expect(prepared.content.endsWith("  typed exactly  ")).toBe(true);
  prepared.dispatch.saved("actual-original-row");
  expect(useSidechatQuoteStore.getState().quotes).toHaveLength(0);
});
it("a synchronous owner A-B-A during store notification cannot publish an obsolete ticket", () => {
  stage("Original"); let changed = false;
  disposers.push(useSidechatQuoteStore.subscribe((state) => {
    if (state.delivery === null || changed) return;
    changed = true; showOwner("b"); showOwner("a"); lifecycle.onOwner(owner); lifecycle.onResolved(owner, "t1"); stage("New generation");
  }));
  expect(adapter().prepare("old", false)).toMatchObject({ ok: false, reason: "scope" });
  expect(useSidechatQuoteStore.getState().delivery).toBeNull();
  expect(useSidechatQuoteStore.getState().quotes.map(q => q.text)).toEqual(["New generation"]);
});
it("only an actual saved batch invokes the frozen consumer clearing callback", () => {
  stage(); const a = adapter(); const events: string[] = [];
  const callbacks = { onSubmitted: () => { events.push("attempted"); }, onSaved: (id: string) => { events.push(id); } };
  const result = a.prepare("Question", false, callbacks);
  if (!result.ok || !result.dispatch) throw new Error("Expected a real ticket");
  callbacks.onSaved = () => { events.push("retargeted callback"); };
  result.dispatch.claim(); result.dispatch.submit();
  expect(events).toEqual(["attempted"]);
  result.dispatch.settle(true); expect(events).toEqual(["attempted"]);
  result.dispatch.saved("  "); expect(events).toEqual(["attempted"]);
  result.dispatch.saved(" exact-own-row ");
  expect(events).toEqual(["attempted", " exact-own-row "]);
  result.dispatch.refuse(); result.dispatch.saved("duplicate");
  expect(events).toEqual(["attempted", " exact-own-row "]);
});
it("a same-scope replacement batch cannot lend its lock to an obsolete ticket", () => {
  stage("Original"); let changed = false;
  disposers.push(useSidechatQuoteStore.subscribe((state) => {
    if (state.delivery === null || changed) return;
    changed = true; state.refuse(state.delivery.dispatch); stage("New pending");
    expect(useSidechatQuoteStore.getState().beginDispatch(scope(), "Replacement").ok).toBe(true);
  }));
  expect(adapter().prepare("old", false)).toMatchObject({ ok: false, reason: "scope" });
  expect(useSidechatQuoteStore.getState().delivery?.dispatch.content.endsWith("Replacement")).toBe(true);
});
it("subscriptions expose the canonical stable snapshot and cleanup cannot keep observing", () => {
  const a = adapter(); let notifications = 0;
  const dispose = a.subscribe(() => { notifications++; }); disposers.push(dispose);
  const before = a.getSnapshot(); const quote = stage();
  expect(notifications).toBe(1); expect(a.getSnapshot()).toBe(useSidechatQuoteStore.getState());
  expect(a.getSnapshot()).not.toBe(before);
  a.inspect("question", false); expect(notifications).toBe(1);
  dispose(); useSidechatQuoteStore.getState().remove(scope(), quote.id);
  expect(notifications).toBe(1);
});
it("a next-message quote has its own budget while the previous large ticket is immutable", () => {
  const first = stage("a".repeat(30_000)); const a = adapter(); const prepared = prepare(a);
  prepared.dispatch.claim(); prepared.dispatch.submit();
  const newer = stage("b".repeat(30_000));
  expect(prepared.content).toBe(formatSidechatQuotes([first], ""));
  prepared.dispatch.saved("first-durable-row");
  expect(useSidechatQuoteStore.getState().quotes).toEqual([newer]);
  expect(prepare(a).content).toBe(formatSidechatQuotes([newer], ""));
});
