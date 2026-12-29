/**
 * C1 pins — "Acknowledgement and UI recovery" of the manual Warm-now action
 * (OPENROUTER_MANUAL_WARM_EDGE_CASES_REPORT, finding C1; the archived untracked probe
 * vibe_tavern_plan/reference/openrouter-warm-research/C1/ brought into the live suite for the
 * warm-batch step-11 unit, adapted to the `ready` + `lastResult` contract). Boundary: the same two
 * Quota hosts and the shared chatQuotaModel as chat-quota-warming.test.tsx.
 *
 * Rows pinned: C1.1 dropped 202 ack, C1.2 failed refresh (rewritten: the stale marker shows and
 * the block stays honest), C1.3 dropped settlement event (rewritten: the block recovers BY ITSELF
 * within the fallback interval, no paid retry, no panel reopen), C1.4 SSE reconnect,
 * C1.5 sheet/popover reopen, C1.6 chat switch and back, C1.7 stale GETs out of order,
 * C1.8 cross-host convergence, C1.9 stuck-busy sweeps, C1.10 narrow RU layout (with the waiting
 * row's wrap pin), C1.11 one-sentence purpose copy, C1.12 zero vs unknown amounts.
 * Unpaid invariant: `postBodies.length` counts deliberate clicks only.
 */
import { afterAll, beforeEach, describe, expect, jest, test } from "bun:test";
import { PROVIDER_QUOTA_KIND, brandId, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import type { ChatOpenRouterManualWarmIntent, ChatOpenRouterManualWarmState } from "@vibe-tavern/api-contracts";
import type { ReactNode } from "react";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { wireBranch, wireChat, wireProviderProfile } from "../../../test/wire-fixtures.js";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";
import { TestEventSource } from "../../../test/event-source-seam.js";
import type { ProviderProfileRecord } from "../../api/types.js";

useDomEnv();
installI18nContextSeam({ interpolateKeys: ["quota_chat_warm_now_cost", "quota_chat_warm_now_cached"] });

const { act, cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
const { QuotaIndicator } = await import("./QuotaIndicator.js");
const { MobileModelSheet } = await import("./mobile-model-sheet.js");
const { TooltipProvider } = await import("../shared/Tooltip.js");
const { LocaleProvider } = await import("../../i18n/context.js");
const { i18next, initI18n, RESOURCES } = await import("../../i18n/i18n.js");
const { useQuotaStore } = await import("../../stores/quota-store.js");
const { useChatStore } = await import("../../stores/chat-store.js");
const { useSnapshotStore } = await import("../../stores/snapshot-store.js");
const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
const { chatQuotaModel } = await import("../../hooks/chat-quota-model.js");
import { notificationStreamClient } from "../../lib/notification-stream-client.js";
const { useChatEvents } = await import("../../hooks/use-chat-events.js");

const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;
const quotaState = useQuotaStore.getState();
const chatState = useChatStore.getState();
const snapshotState = useSnapshotStore.getState();
const providerState = useProviderDataStore.getState();
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const width = window.innerWidth;
const originalLanguage = i18next.language;

function restore() {
  cleanup();
  chatQuotaModel.clear();
  globalThis.fetch = originalFetch;
  notificationStreamClient.resetForTests();
  globalThis.EventSource = originalEventSource;
  useQuotaStore.setState(quotaState, true);
  useChatStore.setState(chatState, true);
  useSnapshotStore.setState(snapshotState, true);
  useProviderDataStore.setState(providerState, true);
  browser.happyDOM.setWindowSize({ width });
}
beforeEach(restore);
afterAll(async () => {
  restore();
  if (i18next.isInitialized) await i18next.changeLanguage(originalLanguage || "en");
});

const config = { kind: PROVIDER_QUOTA_KIND.windowed, displayEnabled: true, lowQuotaEnabled: false, lowQuotaRemainingPercent: 10, resetNotifyEnabled: false, pollIntervalMinutes: 5 } as const;
const capability = { providerProfileId: "p", kind: PROVIDER_QUOTA_KIND.windowed, capabilityId: "openrouter", capabilityVersion: 1, pollIntervalMs: 300000, reason: null } as const;
const snapshotRecord = { kind: PROVIDER_QUOTA_KIND.windowed, providerProfileId: "p", capabilityId: "openrouter", capabilityVersion: 1, observedAt: "2026-01-01T00:00:00.000Z", windows: [] } as const;
const totals = { requestCount: 2, knownCount: 1, unknownCount: 1, knownCostUsd: "0.000001" };

const intentA: ChatOpenRouterManualWarmIntent = { actionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", requestId: "foreground-request", branchId: "b1", profileId: "p", model: "model", route: "anthropic" };
const intentB: ChatOpenRouterManualWarmIntent = { ...intentA, actionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" };

function chatRecord(chatId: string, branchId: string, manualWarm?: ChatOpenRouterManualWarmState) {
  return { chatId, branchId, totals, manualWarm };
}
const ready = (intent: ChatOpenRouterManualWarmIntent, lastResult?: { outcome: "hit" | "miss" | "unknown" | "provider-error" | "not-sent" | "cancelled"; costUsd: string | null; cachedTokens: number | null; providerError?: { status: number; message: string } }) =>
  ({ status: "ready", intent, ...(lastResult ? { lastResult } : {}) }) as ChatOpenRouterManualWarmState;
const pendingState = (intent: ChatOpenRouterManualWarmIntent) => ({ status: "pending", intent }) as ChatOpenRouterManualWarmState;

function officialProfile(): ProviderProfileRecord {
  return wireProviderProfile({
    id: "p",
    providerPreset: "openrouter",
    defaultModel: "model",
    endpoint: "https://openrouter.ai/api/v1",
    openRouterModelPreferences: { model: { routeTag: "anthropic", warmingEnabled: false } },
  });
}

function seedStores(profile: ProviderProfileRecord) {
  useChatStore.setState({ activeChatId: brandId<ChatId>("chat-1") });
  useSnapshotStore.setState({ activeChat: wireChat(), activeBranch: wireBranch() });
  useProviderDataStore.getState().setProfiles([profile]);
  useQuotaStore.setState({
    entries: { p: { status: "success", capability, config, snapshot: snapshotRecord, lastError: null, loadError: null, updatedAt: null } },
  });
}

type PostEntry = ReturnType<typeof Promise.withResolvers<Response>>;
type GetEntry = (response: Response) => void;

interface Fixture {
  view: ReturnType<typeof render>;
  posts: PostEntry[];
  postBodies: unknown[];
  chatGets: GetEntry[];
  update(next: ChatOpenRouterManualWarmState | undefined): Promise<void>;
  resolveNextGet(next: ChatOpenRouterManualWarmState | undefined, chatId?: string, branchId?: string): void;
}

function makeFixture(host: "desktop" | "mobile", initialManualWarm?: ChatOpenRouterManualWarmState, chatId = "chat-1", branchId = "b1", wrap?: (children: ReactNode) => ReactNode): Fixture {
  const profile = officialProfile();
  seedStores(profile);
  const posts: PostEntry[] = [];
  const postBodies: unknown[] = [];
  const chatGets: GetEntry[] = [];
  let servedChatId = chatId;
  let servedBranchId = branchId;
  globalThis.fetch = testFetch((input, init) => {
    const path = String(input);
    if (path.endsWith("/api/events/watches")) {
      const body = JSON.parse(String(init?.body)) as { connectionId: string; revision: number; chatIds: string[] };
      return Promise.resolve(Response.json({
        v: 1,
        connectionId: body.connectionId,
        revision: body.revision,
        chatIds: body.chatIds,
        summaries: { watermark: 0, active: [] },
      }));
    }
    if (path.endsWith("/warming-once") || path.endsWith("/warming-once/stop")) {
      postBodies.push(JSON.parse(String(init?.body)));
      const post = Promise.withResolvers<Response>();
      posts.push(post);
      return post.promise;
    }
    if (path.includes("/chats/") && path.includes("/quota")) {
      const get = Promise.withResolvers<Response>();
      chatGets.push(get.resolve);
      return get.promise;
    }
    if (path.includes("quota-capability")) return Promise.resolve(Response.json(capability));
    if (path.includes("/providers/")) return Promise.resolve(Response.json({ providerProfileId: "p", config, snapshot: snapshotRecord, lastError: null }));
    return Promise.resolve(Response.json({}));
  });
  const resolveNextGet: Fixture["resolveNextGet"] = (next, id, branch) => {
    if (id !== undefined) servedChatId = id;
    if (branch !== undefined) servedBranchId = branch;
    const get = chatGets.shift();
    if (!get) throw new Error("probe fixture: no parked chat GET to resolve");
    get(Response.json(chatRecord(servedChatId, servedBranchId, next)));
  };
  if (host === "mobile") browser.happyDOM.setWindowSize({ width: 360 });
  const mount = (children: ReactNode) => (wrap ? wrap(children) : children);
  const view = host === "desktop"
    ? render(mount(<TooltipProvider><QuotaIndicator providerProfileId="p" /></TooltipProvider>))
    : render(mount(
      <TooltipProvider>
        <MobileModelSheet
          open
          onClose={() => undefined}
          providerProfile={profile}
          activeModelId="model"
          favoriteModels={[]}
          onSelectModel={() => undefined}
          context={{ permanent: 0, history: 0, inputTokens: 0, maxTokens: 0, availableBudget: 0, tokenState: "ok", permanentItems: [] }}
        />
      </TooltipProvider>,
    ));
  if (host === "desktop") fireEvent.click(view.getByRole("button"));
  return {
    view,
    posts,
    postBodies,
    chatGets,
    update: async (next) => {
      await act(async () => {
        const refreshing = chatQuotaModel.invalidate(chatId);
        resolveNextGet(next);
        await refreshing;
      });
    },
    resolveNextGet,
  };
}

async function openReady(fixture: Fixture): Promise<HTMLElement> {
  await act(async () => fixture.resolveNextGet(ready(intentA)));
  return await waitFor(() => {
    const button = fixture.view.getByRole("button", { name: "quota_chat_warm_now" });
    expect(button.hasAttribute("disabled")).toBe(false);
    return button;
  });
}

function warmBlock(button: HTMLElement): HTMLElement {
  const block = button.parentElement;
  if (!block) throw new Error("probe: warm-now button has no parent block");
  return block;
}

/** The app-shell harness that mounts the per-chat SSE subscription. */
function ChatEventsHarness({ chatId }: { chatId: string }) {
  useChatEvents(chatId);
  return null;
}

describe("C1 warm now — acknowledgement and UI recovery", () => {
  test("C1.1 dropped 202 ack: the settlement still recovers the button, no second POST", async () => {
    const h = makeFixture("desktop", ready(intentA));
    const button = await openReady(h);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(h.postBodies).toEqual([intentA]);
    // Ack is lost in transit: the POST never settles (parked forever so far).
    expect(h.view.getByText("quota_chat_warm_now_pending")).toBeTruthy();
    expect(button.hasAttribute("disabled")).toBe(true);
    // The server completed the warm; the settlement refresh lands without any ack.
    await h.update(ready(intentB, { outcome: "hit", costUsd: "0.0009", cachedTokens: 1234 }));
    expect(h.view.getByText("quota_chat_warm_now_hit")).toBeTruthy();
    expect(h.view.queryByText("quota_chat_warm_now_pending")).toBeNull();
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(h.postBodies).toEqual([intentA]);
    // The hung transport finally dies — the stale error must not surface
    // against the NEW action id, and the button must stay available.
    await act(async () => h.posts[0]!.reject(new Error("fixture: connection reset")));
    expect(h.view.queryByText("quota_chat_warm_now_failed")).toBeNull();
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(h.postBodies).toEqual([intentA]);
  });

  // Rewritten (owner ruling 2026-12-18): a failed refresh no longer passes stale figures off as
  // current — the Quota details show the stale marker above the last known figures while the
  // block stays honest, and a later successful refresh clears the marker.
  test("C1.2 failed refresh: the stale marker shows, the prior projection is kept honestly", async () => {
    const h = makeFixture("desktop", ready(intentA));
    const button = await openReady(h);
    fireEvent.click(button);
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intentA.actionId }, { status: 202 })));
    // The refresh the acknowledgement itself triggered fails: the GET 500s.
    await act(async () => {
      const failedGet = h.chatGets.shift()!;
      failedGet(new Response("error", { status: 500 }));
    });
    // The prior projection is kept (fetch-failure rule) and chatError is honest.
    expect(chatQuotaModel.getState().chatError).toBe(true);
    expect(chatQuotaModel.getState().chat?.manualWarm).toEqual(ready(intentA));
    // The marker line shows above the figures — on the same host that mounts the details.
    expect(h.view.getByText("quota_chat_stale")).toBeTruthy();
    // The request is genuinely in flight server-side: waiting stays the truth, with its cancel.
    expect(h.view.getByText("quota_chat_warm_now_pending")).toBeTruthy();
    expect(h.view.getByRole("button", { name: "quota_chat_warm_now_cancel" })).toBeTruthy();
    expect(h.postBodies).toEqual([intentA]);
    // A later successful refresh (settlement) converges both hosts' model and clears the marker.
    await h.update(ready(intentB, { outcome: "miss", costUsd: "0", cachedTokens: 0 }));
    expect(chatQuotaModel.getState().chatError).toBe(false);
    expect(h.view.queryByText("quota_chat_stale")).toBeNull();
    expect(h.view.getByText("quota_chat_warm_now_miss")).toBeTruthy();
    expect(h.view.queryByText("quota_chat_warm_now_pending")).toBeNull();
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(h.postBodies).toEqual([intentA]);
  });

  // Rewritten (owner ruling 2026-12-18): when the completion event is lost while the connection
  // stays alive, the state recovers AUTOMATICALLY through the free local quota refresh — the
  // waiting block re-reads every 10 s — and closing/reopening the panel is never required.
  test("C1.3 dropped settlement event: the block recovers by itself within the fallback interval", async () => {
    const h = makeFixture("desktop", ready(intentA));
    const button = await openReady(h);
    // The fake clock is installed BEFORE the click, so the waiting interval it arms belongs to it.
    jest.useFakeTimers();
    try {
      fireEvent.click(button);
      await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intentA.actionId }, { status: 202 })));
      // The acknowledgement refresh sees the server still dispatching.
      await act(async () => h.resolveNextGet(pendingState(intentA)));
      expect(h.view.getByText("quota_chat_warm_now_pending")).toBeTruthy();
      expect(h.chatGets.length).toBe(0);
      // The server settles now, but the settlement event is dropped and the connection stays
      // open. Nothing else fires: no paid retry, no panel reopen — the fallback interval does it.
      await act(async () => { jest.advanceTimersByTime(9_999); });
      expect(h.chatGets.length).toBe(0);
      await act(async () => { jest.advanceTimersByTime(1); });
      expect(h.chatGets.length).toBe(1);
      await act(async () => h.resolveNextGet(ready(intentB, { outcome: "hit", costUsd: "0.0009", cachedTokens: 1234 })));
      expect(h.view.getByText("quota_chat_warm_now_hit")).toBeTruthy();
      expect(h.view.queryByText("quota_chat_warm_now_pending")).toBeNull();
      expect(button.hasAttribute("disabled")).toBe(false);
      expect(h.postBodies).toEqual([intentA]);
      // Recovered: the waiting interval is gone, the block polls no more (the recovery GET itself
      // was already consumed by resolveNextGet above).
      const getsAfterRecovery = h.chatGets.length;
      await act(async () => { jest.advanceTimersByTime(30_000); });
      expect(h.chatGets.length).toBe(getsAfterRecovery);
    } finally {
      jest.useRealTimers();
    }
  });

  test("C1.4 SSE reconnect: the re-handshake ready event invalidates and converges", async () => {
    notificationStreamClient.resetForTests();
    globalThis.EventSource = TestEventSource;
    const h = makeFixture("desktop", ready(intentA));
    const events = render(<ChatEventsHarness chatId="chat-1" />);
    const button = await openReady(h);
    const source = TestEventSource.instances.filter((item) => item.url.includes("/api/events")).at(-1);
    if (!source) throw new Error("probe: the unified EventSource was not opened");
    fireEvent.click(button);
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intentA.actionId }, { status: 202 })));
    await act(async () => h.resolveNextGet(pendingState(intentA)));
    expect(h.view.getByText("quota_chat_warm_now_pending")).toBeTruthy();
    // A dead connection: EventSource reconnects transparently, the server
    // re-handshakes with a fresh `ready` event on the unified connection and
    // watch ack invalidates the acknowledged chat's quota model.
    source.fire("error");
    expect(h.view.getByText("quota_chat_warm_now_pending")).toBeTruthy();
    const getsBefore = h.chatGets.length;
    await act(async () => {
      source.emit("ready", { v: 1, type: "ready", connectionId: "conn-reconnect" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.chatGets.length).toBe(getsBefore + 1);
    await act(async () => h.resolveNextGet(ready(intentB, { outcome: "hit", costUsd: "0.0009", cachedTokens: 1234 })));
    expect(h.view.getByText("quota_chat_warm_now_hit")).toBeTruthy();
    expect(h.view.queryByText("quota_chat_warm_now_pending")).toBeNull();
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(h.postBodies).toEqual([intentA]);
    events.unmount();
  });

  test("C1.5 mobile sheet close and reopen re-reads the quota and converges", async () => {
    const profile = officialProfile();
    const h = makeFixture("mobile", ready(intentA));
    const button = await openReady(h);
    fireEvent.click(button);
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intentA.actionId }, { status: 202 })));
    await act(async () => h.resolveNextGet(pendingState(intentA)));
    expect(h.view.getByText("quota_chat_warm_now_pending")).toBeTruthy();
    // Close the sheet: happy-dom keeps a Base UI drawer's subtree mounted
    // through open={false} (no animation frames), so the faithful model of
    // the real close/reopen lifecycle is unmount + fresh mount — the real
    // app unmounts the sheet body on close ("the quota fetch runs on open
    // only", mobile-model-sheet.tsx).
    h.view.unmount();
    const reopenedView = render(
      <TooltipProvider>
        <MobileModelSheet
          open
          onClose={() => undefined}
          providerProfile={profile}
          activeModelId="model"
          favoriteModels={[]}
          onSelectModel={() => undefined}
          context={{ permanent: 0, history: 0, inputTokens: 0, maxTokens: 0, availableBudget: 0, tokenState: "ok", permanentItems: [] }}
        />
      </TooltipProvider>,
    );
    // Reopen: a fresh mount re-reads the quota (setScope effect) — the server
    // has long finished, so the reopen shows the receipt without a paid retry.
    expect(h.chatGets.length).toBe(1);
    await act(async () => h.resolveNextGet(ready(intentB, { outcome: "hit", costUsd: "0.0009", cachedTokens: 1234 })));
    expect(reopenedView.getByText("quota_chat_warm_now_hit")).toBeTruthy();
    expect(reopenedView.queryByText("quota_chat_warm_now_pending")).toBeNull();
    const reopened = reopenedView.getByRole("button", { name: "quota_chat_warm_now" });
    expect(reopened.hasAttribute("disabled")).toBe(false);
    expect(h.postBodies).toEqual([intentA]);
  });

  test("C1.5 desktop popover close and reopen re-reads the quota and converges", async () => {
    const h = makeFixture("desktop", ready(intentA));
    const button = await openReady(h);
    fireEvent.click(button);
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intentA.actionId }, { status: 202 })));
    await act(async () => h.resolveNextGet(pendingState(intentA)));
    expect(h.view.getByText("quota_chat_warm_now_pending")).toBeTruthy();
    // Close the popover (trigger toggles): the portal content unmounts.
    fireEvent.click(h.view.getByRole("button", { name: "quota_indicator_tooltip" }));
    expect(h.view.queryByRole("button", { name: "quota_chat_warm_now" })).toBeNull();
    // Reopen: fresh ChatQuotaDetailsForProfile mount re-reads the quota.
    fireEvent.click(h.view.getByRole("button", { name: "quota_indicator_tooltip" }));
    expect(h.chatGets.length).toBe(1);
    await act(async () => h.resolveNextGet(ready(intentB, { outcome: "hit", costUsd: "0.0009", cachedTokens: 1234 })));
    expect(h.view.getByText("quota_chat_warm_now_hit")).toBeTruthy();
    expect(h.view.queryByText("quota_chat_warm_now_pending")).toBeNull();
    const reopened = h.view.getByRole("button", { name: "quota_chat_warm_now" });
    expect(reopened.hasAttribute("disabled")).toBe(false);
    expect(h.postBodies).toEqual([intentA]);
  });

  test("C1.6 chat switch and back: no cross-chat pending; the return restores server state", async () => {
    const h = makeFixture("desktop", ready(intentA));
    const button = await openReady(h);
    fireEvent.click(button);
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intentA.actionId }, { status: 202 })));
    await act(async () => h.resolveNextGet(pendingState(intentA)));
    expect(h.view.getByText("quota_chat_warm_now_pending")).toBeTruthy();
    // Switch to another chat while the warm request is settled server-side
    // but the client projection still says pending.
    await act(async () => {
      useChatStore.setState({ activeChatId: brandId<ChatId>("chat-2") });
      useSnapshotStore.setState({ activeChat: wireChat({ id: brandId<ChatId>("chat-2") }), activeBranch: wireBranch({ id: brandId<ChatBranchId>("b2"), chatId: brandId<ChatId>("chat-2") }) });
    });
    await act(async () => h.resolveNextGet(undefined, "chat-2", "b2"));
    // The scope change remounts the button (key): no pending leaks across, and chat-2's record,
    // naming no warm state, renders no reason line at all (ORR-108; rewritten from pinning the
    // one false line for the empty warm state — the same boundary, the new answer).
    const other = h.view.getByRole("button", { name: "quota_chat_warm_now" });
    expect(other.hasAttribute("disabled")).toBe(true);
    expect(h.view.queryByText("quota_chat_warm_now_pending")).toBeNull();
    expect(h.view.queryByText("quota_chat_warm_now_new_reply")).toBeNull();
    expect(h.view.queryByRole("status")).toBeNull();
    // The late 202-driven finally invalidate targets chat-1 only: no refresh
    // fires for the wrong chat, and chat-2 never posts.
    expect(h.chatGets.length).toBe(0);
    expect(h.postBodies).toEqual([intentA]);
    // Switch back: a fresh read restores chat-1's server state.
    await act(async () => {
      useChatStore.setState({ activeChatId: brandId<ChatId>("chat-1") });
      useSnapshotStore.setState({ activeChat: wireChat(), activeBranch: wireBranch() });
    });
    await act(async () => h.resolveNextGet(ready(intentB, { outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 }), "chat-1", "b1"));
    expect(h.view.getByText("quota_chat_warm_now_hit")).toBeTruthy();
    expect(h.view.queryByText("quota_chat_warm_now_pending")).toBeNull();
    const returned = h.view.getByRole("button", { name: "quota_chat_warm_now" });
    // The settled action rotates its id: the fresh offer is clickable again.
    expect(returned.hasAttribute("disabled")).toBe(false);
    expect(h.postBodies).toEqual([intentA]);
  });

  test("C1.7 stale GET responses arrive out of order: the generation counter drops the stale warm state", async () => {
    const h = makeFixture("desktop", ready(intentA));
    const button = await openReady(h);
    fireEvent.click(button);
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intentA.actionId }, { status: 202 })));
    // Refresh G1 — the acknowledgement's own finally-triggered refresh — parks unanswered.
    expect(h.chatGets.length).toBe(1);
    // The settlement event lands before G1's response: refresh G2 parks too.
    await act(async () => {
      void chatQuotaModel.invalidate("chat-1");
    });
    expect(h.chatGets.length).toBe(2);
    // G2 (newer) resolves first with the settled state.
    await act(async () => {
      const staleGet = h.chatGets.pop()!;
      staleGet(Response.json(chatRecord("chat-1", "b1", ready(intentB, { outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 }))));
    });
    expect(h.view.getByText("quota_chat_warm_now_hit")).toBeTruthy();
    expect(h.view.queryByText("quota_chat_warm_now_pending")).toBeNull();
    // G1 (older) resolves LAST carrying the stale `pending` projection.
    await act(async () => {
      const staleGet = h.chatGets.shift()!;
      staleGet(Response.json(chatRecord("chat-1", "b1", pendingState(intentA))));
    });
    // The stale response is dropped: no regression to pending, no second POST.
    expect(chatQuotaModel.getState().chat?.manualWarm).toEqual(ready(intentB, { outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 }));
    expect(h.view.getByText("quota_chat_warm_now_hit")).toBeTruthy();
    expect(h.view.queryByText("quota_chat_warm_now_pending")).toBeNull();
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(h.postBodies).toEqual([intentA]);
  });

  test("C1.8 both hosts converge on one sequence without a second POST", async () => {
    const profile = officialProfile();
    const settledReceipt = ready(intentB, { outcome: "hit", costUsd: "0.0009", cachedTokens: 1234 });
    const h = makeFixture("desktop", ready(intentA));
    const button = await openReady(h);
    fireEvent.click(button);
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intentA.actionId }, { status: 202 })));
    // The acknowledgement's own refresh sees the server still dispatching.
    await act(async () => h.resolveNextGet(pendingState(intentA)));
    await h.update(settledReceipt);
    const receipt = ["quota_chat_warm_now_hit", "Reported warming charge: $0.0009", "Cached tokens: 1,234"];
    for (const line of receipt) expect(h.view.getByText(line)).toBeTruthy();
    // Mount the mobile host on the same shared model: same state, no POST.
    h.view.unmount();
    browser.happyDOM.setWindowSize({ width: 360 });
    const mobile = render(
      <TooltipProvider>
        <MobileModelSheet
          open
          onClose={() => undefined}
          providerProfile={profile}
          activeModelId="model"
          favoriteModels={[]}
          onSelectModel={() => undefined}
          context={{ permanent: 0, history: 0, inputTokens: 0, maxTokens: 0, availableBudget: 0, tokenState: "ok", permanentItems: [] }}
        />
      </TooltipProvider>,
    );
    // The mobile mount re-reads the quota (setScope refresh parks one GET).
    await act(async () => h.resolveNextGet(settledReceipt));
    for (const line of receipt) expect(mobile.getByText(line)).toBeTruthy();
    const mobileButton = mobile.getByRole("button", { name: "quota_chat_warm_now" });
    expect(mobileButton.hasAttribute("disabled")).toBe(false);
    // And back to desktop: the same convergence, still one paid POST total.
    mobile.unmount();
    browser.happyDOM.setWindowSize({ width });
    const desktop = render(<TooltipProvider><QuotaIndicator providerProfileId="p" /></TooltipProvider>);
    fireEvent.click(desktop.getByRole("button"));
    await act(async () => h.resolveNextGet(settledReceipt));
    for (const line of receipt) expect(desktop.getByText(line)).toBeTruthy();
    expect(h.postBodies).toEqual([intentA]);
  });

  test.each([
    ["rejected POST: available and honest until the settlement lands"],
    ["202 with a foreign actionId: reported as a failure, recovered by settlement"],
  ] as const)("C1.9 %s", async (kind) => {
    const h = makeFixture("desktop", ready(intentA));
    const button = await openReady(h);
    fireEvent.click(button);
    if (kind === "rejected POST: available and honest until the settlement lands") {
      await act(async () => h.posts[0]!.reject(new Error("fixture: network gone")));
      await act(async () => h.resolveNextGet(ready(intentA)));
    } else {
      await act(async () => h.posts[0]!.resolve(Response.json({ actionId: "ffffffff-ffff-4fff-8fff-ffffffffffff" }, { status: 202 })));
      await act(async () => h.resolveNextGet(ready(intentA)));
    }
    // Either way the failure is visible and the button is NOT stuck busy:
    // the same intent stays offered (the server's single-use claim makes a
    // stale replay harmless), and no automatic resend happens.
    expect(h.view.getByText("quota_chat_warm_now_failed")).toBeTruthy();
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(h.postBodies.length).toBe(1);
    // A second POST only happens on an explicit user click; the server may
    // answer 409 for the consumed id — the client reports it and stays sane.
    fireEvent.click(button);
    expect(h.postBodies.length).toBe(2);
    if (kind === "rejected POST: available and honest until the settlement lands") {
      await act(async () => h.posts[1]!.resolve(Response.json({ error: "stale action id" }, { status: 409 })));
      await act(async () => h.resolveNextGet(ready(intentA)));
      expect(h.view.getByText("quota_chat_warm_now_failed")).toBeTruthy();
      expect(button.hasAttribute("disabled")).toBe(false);
    } else {
      await act(async () => h.posts[1]!.resolve(Response.json({ actionId: "ffffffff-ffff-4fff-8fff-ffffffffffff" }, { status: 202 })));
      // Drain the refresh this second acknowledgement parked.
      await act(async () => h.resolveNextGet(ready(intentA)));
    }
    // The settlement converges the UI; the failed line clears; no auto POSTs.
    await h.update(ready(intentB, { outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 }));
    expect(h.view.queryByText("quota_chat_warm_now_pending")).toBeNull();
    expect(h.postBodies.length).toBe(2);
    expect(h.view.getByText("quota_chat_warm_now_hit")).toBeTruthy();
    expect(h.view.queryByText("quota_chat_warm_now_failed")).toBeNull();
  });

  test("C1.9 dropped-ack and dropped-refresh sequences never end stuck busy", async () => {
    // Ack dropped, a parallel refresh dropped, then one settlement refresh: recovered.
    const h = makeFixture("desktop", ready(intentA));
    const button = await openReady(h);
    fireEvent.click(button);
    // The ack never arrives; a parallel quota refresh fails too.
    await act(async () => {
      const refreshing = chatQuotaModel.invalidate("chat-1");
      h.chatGets.shift()!(new Response("error", { status: 500 }));
      await refreshing;
    });
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(h.view.getByText("quota_chat_warm_now_pending")).toBeTruthy();
    await h.update(ready(intentB, { outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 }));
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(h.view.getByText("quota_chat_warm_now_hit")).toBeTruthy();
    expect(h.postBodies).toEqual([intentA]);
    // The hung transport finally dies after the settlement: the stale error
    // must not surface against the new action id.
    await act(async () => h.posts[0]!.reject(new Error("fixture: connection reset")));
    expect(h.view.queryByText("quota_chat_warm_now_failed")).toBeNull();
    expect(h.view.getByText("quota_chat_warm_now_hit")).toBeTruthy();
  });

  test("C1.10+C1.11+C1.12 narrow RU layout: wrap classes, one-sentence copy, zero vs unknown, the waiting row wraps", async () => {
    browser.happyDOM.setWindowSize({ width: 360 });
    initI18n("ru");
    await i18next.changeLanguage("ru");
    const h = makeFixture("mobile", ready(intentA, { outcome: "hit", costUsd: "0", cachedTokens: 0 }), "chat-1", "b1",
      (children) => <LocaleProvider initialLocale="ru">{children}</LocaleProvider>);
    await act(async () => h.resolveNextGet(ready(intentA, { outcome: "hit", costUsd: "0", cachedTokens: 0 })));
    const button = await waitFor(() => {
      const el = h.view.getByRole("button", { name: RESOURCES.ru.translation.quota_chat_warm_now });
      expect(el.hasAttribute("disabled")).toBe(false);
      return el;
    });
    const block = warmBlock(button);
    // C1.11 — the purpose copy is exactly the one-sentence RU template under
    // the button, never truncated.
    const hint = h.view.getByText(RESOURCES.ru.translation.quota_chat_warm_now_paid);
    expect(hint.textContent).toBe(RESOURCES.ru.translation.quota_chat_warm_now_paid);
    expect(hint.textContent!.includes("…")).toBe(false);
    // C1.12 — a zero amount and an unknown amount render differently (the RU
    // expectations compose the locale table's own templates — the code
    // repository stays Cyrillic-free outside the locale file).
    const ruCost = (cost: string) => RESOURCES.ru.translation.quota_chat_warm_now_cost.replace("{cost}", cost);
    const ruCached = (value: string) => RESOURCES.ru.translation.quota_chat_warm_now_cached.replace("{value}", value);
    expect(h.view.getByText(ruCost("$0,00"))).toBeTruthy();
    expect(h.view.getByText(ruCached("0"))).toBeTruthy();
    await h.update(ready(intentB, { outcome: "unknown", costUsd: null, cachedTokens: null }));
    // An answer with no statistics names that instead of a result line; the
    // charge and cached lines keep their unknown words.
    expect(h.view.getByText(RESOURCES.ru.translation.quota_chat_warm_now_no_statistics)).toBeTruthy();
    expect(h.view.getByText(ruCost(RESOURCES.ru.translation.quota_chat_unknown))).toBeTruthy();
    expect(h.view.getByText(ruCached(RESOURCES.ru.translation.quota_chat_unknown))).toBeTruthy();
    expect(h.view.queryByText(ruCost("$0,00"))).toBeNull();
    // The waiting row: the text and the cancel sit in one wrapping row; the
    // cancel is the same shape and classes as the Warm-now button and asks for
    // no confirmation (the supervisor's acceptance reading, 2026-12-18 batch
    // report) — the owner ruled the cancel itself (2026-12-18). The current
    // offer is the rotated intentB (the update above); one click is one paid request.
    fireEvent.click(button);
    fireEvent.click(button);
    expect(h.postBodies).toEqual([intentB]);
    // The sheet carries other cancel-labelled buttons; the query stays inside the warm block.
    const cancel = within(block).getByRole("button", { name: RESOURCES.ru.translation.quota_chat_warm_now_cancel });
    expect(cancel.textContent).toBe(RESOURCES.ru.translation.quota_chat_warm_now_cancel);
    const row = cancel.parentElement;
    expect(row?.className.includes("flex-wrap")).toBe(true);
    expect(row?.className.includes("min-w-0")).toBe(true);
    const rowText = row?.firstElementChild;
    expect(rowText?.textContent).toBe(RESOURCES.ru.translation.quota_chat_warm_now_pending);
    expect(rowText?.className.includes("break-words")).toBe(true);
    expect(rowText?.className.includes("min-w-0")).toBe(true);
    expect(cancel.className).toBe(button.className.replace(" disabled:cursor-default disabled:opacity-50", ""));
    // C1.10 — no truncation anywhere in the warm block, cancel row included;
    // the wrap escape hatches exist: max-w-full on the buttons, break-words on
    // the copy lines, min-w-0 flex-col container, flex-wrap on the row.
    // (happy-dom cannot measure real text layout; the paper budget: 360px
    // sheet card = 308px text column, RU button label ≈ 15 chars — at the max
    // UI font 20px (17px rendered) ≈ 180px < 308px; the longest RU status line
    // (~94 chars at the default 14px ≈ 660px) wraps to ~3 lines via
    // break-words, and the waiting row wraps the RU cancel button below the
    // wrapped text at the 248 px popover width.)
    const inBlock = block.querySelectorAll("*");
    for (const el of inBlock) expect((el.getAttribute("class") ?? "").includes("truncate")).toBe(false);
    expect(block.className.includes("min-w-0")).toBe(true);
    expect(block.className.includes("flex-col")).toBe(true);
    expect(button.className.includes("max-w-full")).toBe(true);
    expect(button.className.includes("whitespace-nowrap")).toBe(false);
    expect(hint.className.includes("break-words")).toBe(true);
    const status = block.querySelector("[role='status']");
    if (!status) throw new Error("probe: no status line in the warm block");
    expect(status.className.includes("break-words")).toBe(true);
  });

  test("C1.11+C1.12 EN copy: one sentence, zero vs unknown charge lines, no statistics named", async () => {
    const h = makeFixture("desktop", ready(intentA, { outcome: "miss", costUsd: "0", cachedTokens: 0 }));
    await act(async () => h.resolveNextGet(ready(intentA, { outcome: "miss", costUsd: "0", cachedTokens: 0 })));
    await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    const enPaid = RESOURCES.en.translation.quota_chat_warm_now_paid;
    // Exactly one sentence: a single terminator, no ellipsis/truncation mark.
    expect(enPaid.split(/[.!?]/).filter((part) => part.trim().length > 0).length).toBe(1);
    expect(enPaid.includes("…")).toBe(false);
    expect(h.view.getByText("Reported warming charge: $0.00")).toBeTruthy();
    expect(h.view.getByText("Cached tokens: 0")).toBeTruthy();
    await h.update(ready(intentB, { outcome: "unknown", costUsd: null, cachedTokens: null }));
    expect(h.view.getByText("quota_chat_warm_now_no_statistics")).toBeTruthy();
    expect(h.view.getByText("Reported warming charge: quota_chat_unknown")).toBeTruthy();
    expect(h.view.getByText("Cached tokens: quota_chat_unknown")).toBeTruthy();
    expect(h.view.queryByText("Reported warming charge: $0.00")).toBeNull();
  });
});
