/**
 * L1: 1 relative imports; 2 fetch/all seeded stores and live reader cleanups
 * and the one written localStorage key restored afterEach/afterAll, no registry
 * resets/real i18n initialization;
 * 3 resolved real UI and synchronous ownership transitions, no sleeps;
 * 4 URLs parsed independently of OS; 5 shared real shell harness, no narrowed
 * module doubles; 6 stable input/store identities and explicit network counts;
 * 7 no DB/build/filesystem/generation, cached capability-bearing model.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { AgentThreadOwner } from "@vibe-tavern/domain";
import { brandId, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import { testFetch } from "@vibe-tavern/test-fetch";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import { chatThread, flushSessionLoad, jsonResponse, resetShellStores, seedShellStores, shellRouter } from "../../../../test/agent-shell-harness.js";
import { agentFeedPageFromMessages } from "../../../../test/agent-feed-page.js";
import { wireBranch, wireChat, wireProviderProfile } from "../../../../test/wire-fixtures.js";
import { AgentShell } from "../../shared/agent-shell/AgentShell.js";
import { TooltipProvider } from "../../shared/Tooltip.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { useBootstrapStore } from "../../../stores/api-actions/bootstrap-actions.js";
import { useProviderDataStore } from "../../../stores/provider-data-store.js";
import { useAgentTurnStore } from "../../../stores/agent-turn-store.js";
import { useAgentReviewRoundStore } from "../../../stores/agent-review-store.js";
import { useSidechatQuoteStore } from "../../../stores/sidechat-quote-store.js";
import { SIDECHAT_OPEN_KEY_PREFIX, useSidechatOpenStore } from "../../../stores/sidechat-open-store.js";
import { useSidechatMobileStore } from "../../../stores/sidechat-mobile-store.js";
import { useSidechatVariantAttachmentsStore } from "../../../stores/sidechat-variant-attachments-store.js";
import { useChatStore } from "../../../stores/chat-store.js";
import { useNavigationStore } from "../../../stores/navigation-store.js";
import { agentOwnerKey } from "../../../lib/agent-host-registry.js";
import { captureSidechatQuoteDestination, registerSidechatComposerDraft, routeSidechatSelectionQuote } from "../../../lib/agent-host-navigation.js";
import type { SidechatQuoteInput } from "../../../lib/sidechat-quote.js";
import "./sidechat-host.js";

useDomEnv();
installI18nContextSeam();
const originals = { snapshot: useSnapshotStore.getState(), bootstrap: useBootstrapStore.getState(),
  providers: useProviderDataStore.getState(), turns: useAgentTurnStore.getState(), reviews: useAgentReviewRoundStore.getState(),
  quotes: useSidechatQuoteStore.getState(), open: useSidechatOpenStore.getState(), mobile: useSidechatMobileStore.getState(),
  variants: useSidechatVariantAttachmentsStore.getState(), chat: useChatStore.getState(), navigation: useNavigationStore.getState() };
const realFetch = globalThis.fetch;
const disposers: Array<() => void> = [];
function restore() {
  globalThis.fetch = realFetch;
  for (const dispose of disposers.splice(0)) dispose();
  useSnapshotStore.setState(originals.snapshot, true); useBootstrapStore.setState(originals.bootstrap, true);
  useProviderDataStore.setState(originals.providers, true); useAgentTurnStore.setState(originals.turns, true);
  useAgentReviewRoundStore.setState(originals.reviews, true); useSidechatOpenStore.setState(originals.open, true);
  useSidechatMobileStore.setState(originals.mobile, true); useSidechatVariantAttachmentsStore.setState(originals.variants, true);
  useChatStore.setState(originals.chat, true); useNavigationStore.setState(originals.navigation, true);
  useSidechatQuoteStore.setState(originals.quotes, true);
  if (originalOpenValue === null) localStorage.removeItem(openKey);
  else localStorage.setItem(openKey, originalOpenValue);
}
const owner: AgentThreadOwner = { kind: "chat", chatId: "chat-1", branchId: "branch-1", agentKind: "sidechat-ooc" };
const key = agentOwnerKey(owner);
const chat = wireChat({ id: brandId<ChatId>("chat-1"), mode: "rp" });
const branch = wireBranch({ id: brandId<ChatBranchId>("branch-1"), chatId: chat.id });
const openKey = `${SIDECHAT_OPEN_KEY_PREFIX}${chat.id}`;
const originalOpenValue = localStorage.getItem(openKey);
const quote: SidechatQuoteInput = { text: " Exact selected text ", label: "Speaker · variant 2",
  source: { kind: "rp", chatId: chat.id, branchId: branch.id, messageId: "m1", variantId: "v2" } };
let requests: string[] = [];
const state = { activeThread: chatThread({ id: "t1" }), sessions: [chatThread({ id: "t1" })], newSession: chatThread({ id: "new" }), messages: [] };
const router = shellRouter({ agentChats: state, custom: ({ path, method }) => {
  requests.push(`${method} ${path}`);
  if (path.endsWith("/agent-runs")) return jsonResponse([]);
  const id = /\/api\/agent\/threads\/([^/]+)\/feed$/.exec(path)?.[1];
  return id ? jsonResponse(agentFeedPageFromMessages(id, [])) : null;
} });
let render: typeof import("@testing-library/react").render;
let act: typeof import("@testing-library/react").act;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let cleanup: typeof import("@testing-library/react").cleanup;
beforeAll(async () => { ({ render, act, fireEvent, cleanup } = await import("@testing-library/react")); });
beforeEach(() => {
  restore(); resetShellStores(); useSidechatQuoteStore.setState({ scope: null, quotes: [], delivery: null });
  useSidechatOpenStore.setState({ openByChat: {} }); useSidechatMobileStore.getState().setTab("chat");
  useSidechatVariantAttachmentsStore.setState({ pendingByChatBranch: {} });
  useChatStore.getState().setActiveChatId(chat.id);
  seedShellStores({ activeChat: chat, activeBranch: branch, profiles: [wireProviderProfile({ id: "p1", isActive: true,
    defaultModel: "m1", cachedModels: { models: [{ id: "m1", label: "Model One", capabilities: { tools: true } }], cachedAt: "2026-01-01" } })],
    agentKinds: { "sidechat-ooc": { agentKind: "sidechat-ooc", providerProfileId: null, modelName: null, defaultProfileId: null,
      updatedAt: "", servesChatModes: ["rp"], autoCompactDefault: true } } });
  requests = []; globalThis.fetch = testFetch(router);
});
afterEach(() => { cleanup(); restore(); });
afterAll(restore);
const drain = () => act(async () => { await flushSessionLoad(); });
function capture() {
  const destination = captureSidechatQuoteDestination();
  if (destination === null) throw new Error("Current RP owner must be quotable");
  return destination;
}
function showShell(mobile: boolean) {
  return render(<TooltipProvider><AgentShell kind="sidechat-ooc" owner={owner} isMobile={mobile} /></TooltipProvider>);
}

describe("frozen selection routing", () => {
  it("captures without writes, then stages a frozen pending intent before opening either pane", async () => {
    const destination = capture();
    expect(useSidechatQuoteStore.getState().scope).toBeNull(); expect(requests).toEqual([]);
    const mutable = { ...quote, source: { ...quote.source } };
    const operation = routeSidechatSelectionQuote(destination, mutable);
    expect(useSidechatQuoteStore.getState().quotes[0]?.text).toBe(quote.text);
    expect(useSidechatQuoteStore.getState().scope?.threadId).toBeNull();
    expect(await operation).toMatchObject({ ok: true });
    mutable.text = "Changed source"; mutable.label = "Renamed source";
    if (mutable.source.kind === "rp") mutable.source.variantId = "different-variant";
    expect(useSidechatQuoteStore.getState().quotes[0]?.source).toEqual(quote.source);
    expect(useSidechatQuoteStore.getState().quotes[0]?.text).toBe(quote.text);
    expect(useSidechatQuoteStore.getState().quotes[0]?.label).toBe(quote.label);
    expect(useSidechatOpenStore.getState().openByChat[chat.id]).toBe(true);
    expect(useSidechatMobileStore.getState().tab).toBe("sidechat");
    expect(useSidechatVariantAttachmentsStore.getState().pendingByChatBranch).toEqual({}); expect(requests).toEqual([]);
  });
  for (const mobile of [false, true]) it(`uses the actual current composer draft, without replacing its node or typed text (${mobile})`, async () => {
    const view = showShell(mobile); await drain();
    const input = view.getByTestId("copilot-chat-input");
    if (!(input instanceof HTMLTextAreaElement)) throw new Error("Expected the real composer textarea");
    fireEvent.change(input, { target: { value: "Unsent typed draft" } });
    const before = [...requests]; const destination = capture();
    expect(await routeSidechatSelectionQuote(destination, quote)).toMatchObject({ ok: true });
    expect(view.getByTestId("copilot-chat-input")).toBe(input); expect(input.value).toBe("Unsent typed draft");
    expect(useSidechatQuoteStore.getState().scope?.threadId).toBe("t1");
    expect(useSidechatQuoteStore.getState().quotes[0]?.text).toBe(quote.text);
    expect(requests).toEqual(before);
    expect(useSidechatVariantAttachmentsStore.getState().pendingByChatBranch).toEqual({});
  });
  for (const mobile of [false, true]) it(`refuses aggregate overflow against the current real typed value and preserves prior state (${mobile})`, async () => {
    const view = showShell(mobile); await drain();
    const input = view.getByTestId("copilot-chat-input");
    if (!(input instanceof HTMLTextAreaElement)) throw new Error("Expected the real composer textarea");
    fireEvent.change(input, { target: { value: "d".repeat(50_000) } });
    const store = useSidechatQuoteStore.getState();
    if (store.scope === null) throw new Error("Real shell must resolve the destination");
    expect(store.stage(store.scope, { ...quote, text: "Earlier quote" }).ok).toBe(true);
    const before = useSidechatQuoteStore.getState().quotes;
    expect(await routeSidechatSelectionQuote(capture(), quote)).toEqual({ ok: false, reason: "too-long" });
    expect(useSidechatQuoteStore.getState().quotes).toBe(before); expect(input.value.length).toBe(50_000);
    fireEvent.change(input, { target: { value: "Short draft" } });
    expect(await routeSidechatSelectionQuote(capture(), quote)).toMatchObject({ ok: true });
    expect(input.value).toBe("Short draft");
  });
  it("rejects obsolete owner/session A-B-A and foreign source identities without opening or writing", async () => {
    const staleOwner = capture();
    useSnapshotStore.setState({ activeBranch: wireBranch({ id: brandId<ChatBranchId>("branch-2"), chatId: chat.id }) });
    useSnapshotStore.setState({ activeBranch: branch });
    expect(await routeSidechatSelectionQuote(staleOwner, quote)).toEqual({ ok: false, reason: "scope" });
    const scope = useSidechatQuoteStore.getState().activate(key, "t1"); const staleSession = capture();
    useSidechatQuoteStore.getState().activate(key, "t2"); useSidechatQuoteStore.getState().activate(key, "t1");
    expect(await routeSidechatSelectionQuote(staleSession, quote)).toEqual({ ok: false, reason: "scope" });
    expect(useSidechatQuoteStore.getState().scope).not.toBe(scope);
    expect(await routeSidechatSelectionQuote(capture(), { ...quote, source: { kind: "sidechat", threadId: "other", messageId: "saved" } })).toEqual({ ok: false, reason: "scope" });
    expect(await routeSidechatSelectionQuote(capture(), { ...quote, source: { kind: "rp", chatId: "other", branchId: branch.id, messageId: "m", variantId: "v" } })).toEqual({ ok: false, reason: "scope" });
    expect(useSidechatQuoteStore.getState().quotes).toEqual([]); expect(requests).toEqual([]);
    expect(useSidechatOpenStore.getState().openByChat[chat.id]).not.toBe(true);
  });
  it("uses only the exact current reader; an old cleanup cannot unregister its successor", async () => {
    const scope = useSidechatQuoteStore.getState().activate(key, "t1");
    const releaseOld = registerSidechatComposerDraft(owner, "t1", () => "d".repeat(50_000)); disposers.push(releaseOld);
    disposers.push(registerSidechatComposerDraft(owner, "t1", () => "Current draft")); releaseOld();
    expect(await routeSidechatSelectionQuote(capture(), quote)).toMatchObject({ ok: true });
    useSidechatQuoteStore.getState().activate(key, "t2");
    disposers.push(registerSidechatComposerDraft(owner, "t1", () => { throw new Error("Foreign reader accessed"); }));
    expect(await routeSidechatSelectionQuote(capture(), quote)).toMatchObject({ ok: true });
    expect(useSidechatQuoteStore.getState().scope).not.toBe(scope); expect(requests).toEqual([]);
  });
  it("releases the real composer reader on unmount instead of caching its old typed value", async () => {
    const view = showShell(false); await drain();
    const input = view.getByTestId("copilot-chat-input");
    fireEvent.change(input, { target: { value: "d".repeat(50_000) } }); view.unmount();
    expect(await routeSidechatSelectionQuote(capture(), quote)).toMatchObject({ ok: true });
    expect(useSidechatQuoteStore.getState().quotes[0]?.text).toBe(quote.text);
  });
  it("refuses a pre-resolution callback, then accepts only the actual persisted sidechat source", async () => {
    const unresolved = capture(); useSidechatQuoteStore.getState().activate(key, "t1");
    expect(await routeSidechatSelectionQuote(unresolved, quote)).toEqual({ ok: false, reason: "scope" });
    const saved: SidechatQuoteInput = { text: "Saved body selection", label: "Assistant",
      source: { kind: "sidechat", threadId: "t1", messageId: "saved-message" } };
    expect(await routeSidechatSelectionQuote(capture(), saved)).toMatchObject({ ok: true });
    expect(useSidechatQuoteStore.getState().quotes[0]?.source).toEqual(saved.source); expect(requests).toEqual([]);
  });
  it("preserves existing full-variant attachments and rejects blank or escaped-size overflow without opening", async () => {
    useSidechatQuoteStore.getState().activate(key, "t1");
    useSidechatVariantAttachmentsStore.getState().attachVariants(chat.id, branch.id,
      [{ messageId: "existing", variantId: "variant", variantNumber: 1, selected: true }]);
    const attachments = useSidechatVariantAttachmentsStore.getState().pendingByChatBranch;
    expect(await routeSidechatSelectionQuote(capture(), { ...quote, text: "  " })).toEqual({ ok: false, reason: "empty" });
    expect(await routeSidechatSelectionQuote(capture(), { ...quote, text: "<".repeat(10_000) })).toEqual({ ok: false, reason: "too-long" });
    expect(useSidechatOpenStore.getState().openByChat[chat.id]).not.toBe(true);
    const rpDraft = useChatStore.getState();
    expect(await routeSidechatSelectionQuote(capture(), quote)).toMatchObject({ ok: true });
    expect(useSidechatVariantAttachmentsStore.getState().pendingByChatBranch).toBe(attachments);
    expect(useChatStore.getState()).toBe(rpDraft); expect(requests).toEqual([]);
  });
  it("refuses unavailable/mismatched canonical owners and never manufactures a session", () => {
    useChatStore.getState().setActiveChatId(null); expect(captureSidechatQuoteDestination()).toBeNull();
    useChatStore.getState().setActiveChatId(chat.id);
    useSnapshotStore.setState({ activeChat: null, activeBranch: null }); expect(captureSidechatQuoteDestination()).toBeNull();
    expect(requests).toEqual([]);
  });
});
