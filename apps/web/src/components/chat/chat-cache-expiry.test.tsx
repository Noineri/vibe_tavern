import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { brandId, type ChatId } from "@vibe-tavern/domain";
import type { ChatOpenRouterQuotaRecord } from "@vibe-tavern/api-contracts";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import type { CacheExpiryClock } from "../../hooks/use-cache-expiry.js";
import { wireBranch, wireChat, wireProviderProfile } from "../../../test/wire-fixtures.js";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";

useDomEnv();
installI18nContextSeam({ custom: { t: (key, opts) => opts ? `${key}:${JSON.stringify(opts)}` : key, tDynamic: (key) => key } });

// The host fires through the app toaster: observe the sonner seam the way
// other app tests do (load-time copy first, override only the surface the
// host touches) — the module mock must register before the host import.
const toastFire = mock();
const toastDismiss = mock();
const realSonner = { ...(await import("sonner")) }; // R15 load-time copy
mock.module("sonner", () => ({
  ...realSonner,
  toast: Object.assign(toastFire, realSonner.toast, { dismiss: toastDismiss }),
}));
// Mutable viewport override (the PlayMode.sidechat.test.tsx convention): the
// host keeps the phone on the top-center baseline, so the lift must verify
// against both viewports without touching matchMedia itself.
let mobileViewport = false;
const realUseMobile = { ...(await import("../../hooks/use-mobile.js")) }; // R15 load-time copy
mock.module("../../hooks/use-mobile.js", () => ({
  ...realUseMobile,
  useIsMobile: () => mobileViewport,
}));
const { useState } = await import("react");
const { render, fireEvent, waitFor, cleanup, act } = await import("@testing-library/react");
const { ChatQuotaDetails } = await import("./chat-quota-details.js");
const { ActiveChatCacheExpiryToast } = await import("./cache-expiry-toast.js");
const { TooltipProvider } = await import("../shared/Tooltip.js");
const { createCacheExpiryAdvisories, useCacheExpiryWatch } = await import("../../hooks/use-cache-expiry.js");
const { useChatStore } = await import("../../stores/chat-store.js");
const { useSnapshotStore } = await import("../../stores/snapshot-store.js");
const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
const { chatQuotaModel } = await import("../../hooks/chat-quota-model.js");

const originalFetch = globalThis.fetch;
const chatState = useChatStore.getState();
const snapshotState = useSnapshotStore.getState();
const providerState = useProviderDataStore.getState();
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const width = window.innerWidth;
function restore() {
  cleanup();
  chatQuotaModel.clear();
  toastFire.mockClear();
  toastDismiss.mockClear();
  mobileViewport = false;
  globalThis.fetch = originalFetch;
  useChatStore.setState(chatState, true);
  useSnapshotStore.setState(snapshotState, true);
  useProviderDataStore.setState(providerState, true);
  browser.happyDOM.setWindowSize({ width });
}
beforeEach(restore);
afterEach(restore);

const summary = { requestCount: 1, knownCount: 1, unknownCount: 0, knownCostUsd: "0.000001" };
const receipt = { requestId: "r", providerProfileId: "p", sentAt: "2026-01-01T00:00:00.000Z", firstResponseAt: null, generationId: null, provider: "actual", serviceTier: "flex", endpointTag: null, costUsd: "0", inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: null, pinMismatch: false };
type CacheEstimate = NonNullable<ChatOpenRouterQuotaRecord["cacheEstimate"]>;
type CacheWindow = NonNullable<ChatOpenRouterQuotaRecord["cacheWindow"]>;
function quotaRecord(chatId: string, branchId: string, cacheEstimate: ChatOpenRouterQuotaRecord["cacheEstimate"], cacheWindow: ChatOpenRouterQuotaRecord["cacheWindow"] = undefined) {
  return { chatId, branchId, totals: summary, byPurpose: { chat: summary, warm: { requestCount: 0, knownCount: 0, unknownCount: 0, knownCostUsd: "0" } }, lastReply: receipt, cacheEstimate, cacheWindow };
}
function estimateFor(warmUntil: string, over: Partial<CacheEstimate["provenance"]> = {}): CacheEstimate {
  return {
    state: "warm",
    warmUntil,
    provenance: {
      requestId: "r", sentAt: "2026-01-01T00:00:00.000Z", providerProfileId: "p",
      branchId: "b1", model: "m", routeTag: "route", policy: "claude", ttl: "5m",
      ...over,
    },
  };
}
const selection = { providerProfileId: "p", model: "m", routeTag: "route", branchId: "b1" };
const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const isoIn = (ms: number) => new Date(NOW + ms).toISOString();
function windowFor(over: Partial<CacheWindow> = {}): CacheWindow {
  return {
    providerProfileId: "p", model: "m", routeTag: "route",
    windowMs: 300_000, hitRatePercent: 100, sampleCount: 20,
    lastHitCompletedAt: isoIn(-20_000), collecting: false,
    ...over,
  };
}

function Harness({ estimate, warn, chatId, nowMs, visible }: {
  estimate: CacheEstimate | null; warn: boolean; chatId: string; nowMs: number; visible: boolean;
}) {
  const clock: CacheExpiryClock = { now: () => nowMs, visible: () => visible };
  const [advisories] = useState(createCacheExpiryAdvisories);
  const watch = useCacheExpiryWatch({ advisories, chatId, estimate, selection, warningEnabled: warn }, clock);
  return (
    <div>
      <span data-testid="countdown">{JSON.stringify(watch.countdown)}</span>
      {watch.toastWarmUntil !== null && (
        <div data-testid="toast">
          <button type="button" data-testid="dismiss" onClick={watch.dismissToast}>dismiss</button>
        </div>
      )}
    </div>
  );
}
function mountHarness(over: Partial<{ estimate: CacheEstimate | null; warn: boolean; chatId: string; nowMs: number; visible: boolean }>) {
  useChatStore.setState({ activeChatId: brandId<ChatId>("chat-1") });
  return render(<Harness estimate={estimateFor(isoIn(45_000))} warn chatId="chat-1" nowMs={NOW} visible {...over} />);
}

describe("cache expiry timer row", () => {
  const props = { chat: quotaRecord("chat-1", "b1", null), cachedInputTokens: { input: 10, cached: 2 } };
  test("renders the honest unknown with no estimate and no warming input", () => {
    const view = render(<TooltipProvider><ChatQuotaDetails {...props} cacheEstimate={null} cacheSelection={selection} nowMs={NOW} /></TooltipProvider>);
    expect(view.getByText("quota_chat_cache_unknown")).toBeTruthy();
    expect(view.container.querySelector('[data-state="unknown"]')).toBeTruthy();
  });
  test("identity divergence renders unknown, never a countdown", () => {
    const view = render(<TooltipProvider><ChatQuotaDetails {...props} cacheEstimate={estimateFor(isoIn(45_000))} cacheSelection={{ ...selection, model: "other" }} nowMs={NOW} /></TooltipProvider>);
    expect(view.getByText("quota_chat_cache_unknown")).toBeTruthy();
    expect(view.queryByText(/quota_chat_cache_seconds/)).toBeNull();
  });
  test("expired renders the could-have-expired state", () => {
    const view = render(<TooltipProvider><ChatQuotaDetails {...props} cacheEstimate={estimateFor(isoIn(-1_000))} cacheSelection={selection} nowMs={NOW} /></TooltipProvider>);
    expect(view.getByText("quota_chat_cache_expired")).toBeTruthy();
  });
  test("seconds and minutes countdowns round up like the mockup", () => {
    const seconds = render(<TooltipProvider><ChatQuotaDetails {...props} cacheEstimate={estimateFor(isoIn(45_000))} cacheSelection={selection} nowMs={NOW} /></TooltipProvider>);
    expect(seconds.getByText('quota_chat_cache_seconds:{"count":45}')).toBeTruthy();
    expect(seconds.container.querySelector('[data-state="soon"]')).toBeTruthy();
    cleanup();
    const minutes = render(<TooltipProvider><ChatQuotaDetails {...props} cacheEstimate={estimateFor(isoIn(178_000))} cacheSelection={selection} nowMs={NOW} /></TooltipProvider>);
    expect(minutes.getByText('quota_chat_cache_minutes:{"count":3}')).toBeTruthy();
    expect(minutes.container.querySelector('[data-state="running"]')).toBeTruthy();
  });
});

// The learned cache window (implicit-cache report step 5): the same row, the same value
// strings, the selection check as the estimate's sibling — and never a could-have-expired
// verdict, never an advisory.
describe("learned cache window row", () => {
  const props = { chat: quotaRecord("chat-1", "b1", null), cachedInputTokens: { input: 10, cached: 2 } };
  /** Opens the row label's tooltip the way the Radix trigger does and reads its content. */
  async function tooltipOf(view: { getByText: (text: string) => HTMLElement; findByRole: (role: string) => Promise<HTMLElement> }) {
    fireEvent.pointerMove(view.getByText("quota_chat_cache_time"), { pointerType: "mouse" });
    return (await view.findByRole("tooltip")).textContent;
  }

  test("a learned window counts down in the existing row with the learned tooltip", async () => {
    // The window runs from the latest hit's completion: NOW-20s + 300s leaves 280s → 5 minutes.
    const view = render(<TooltipProvider><ChatQuotaDetails {...props} cacheWindow={windowFor()} cacheSelection={selection} nowMs={NOW} /></TooltipProvider>);
    expect(view.getByText('quota_chat_cache_minutes:{"count":5}')).toBeTruthy();
    expect(view.container.querySelector('[data-state="running"]')).toBeTruthy();
    expect(await tooltipOf(view)).toBe('quota_chat_cache_hint_learned:{"count":20,"percent":100}');
  });

  test("past the learned window the value is Unknown, never May have expired", async () => {
    // NOW-90s + 60s is 30 s in the past: the clock alone cannot prove an expiry.
    const view = render(<TooltipProvider><ChatQuotaDetails {...props} cacheWindow={windowFor({ windowMs: 60_000, lastHitCompletedAt: isoIn(-90_000) })} cacheSelection={selection} nowMs={NOW} /></TooltipProvider>);
    expect(view.getByText("quota_chat_cache_unknown")).toBeTruthy();
    expect(view.container.querySelector('[data-state="unknown"]')).toBeTruthy();
    expect(view.queryByText("quota_chat_cache_expired")).toBeNull();
    expect(await tooltipOf(view)).toBe('quota_chat_cache_hint_learned:{"count":20,"percent":100}');
  });

  test("a collecting window shows the compact Unknown with the learning tooltip", async () => {
    const view = render(<TooltipProvider><ChatQuotaDetails {...props} cacheWindow={windowFor({ collecting: true, windowMs: 0, hitRatePercent: 0, sampleCount: 7 })} cacheSelection={selection} nowMs={NOW} /></TooltipProvider>);
    expect(view.getByText("quota_chat_cache_unknown")).toBeTruthy();
    expect(view.container.querySelector('[data-state="running"]')).toBeNull();
    expect(await tooltipOf(view)).toBe('quota_chat_cache_hint_learning:{"count":7}');
  });

  test("a collecting window with a zero count — learning begun, nothing to count — shows Unknown and the learning tooltip with 0", async () => {
    const view = render(<TooltipProvider><ChatQuotaDetails {...props} cacheWindow={windowFor({ collecting: true, windowMs: 0, hitRatePercent: 0, sampleCount: 0 })} cacheSelection={selection} nowMs={NOW} /></TooltipProvider>);
    expect(view.getByText("quota_chat_cache_unknown")).toBeTruthy();
    expect(view.container.querySelector('[data-state="running"]')).toBeNull();
    expect(await tooltipOf(view)).toBe('quota_chat_cache_hint_learning:{"count":0}');
  });

  test("a supported window whose latest request reported no hit stays Unknown with the learned tooltip", async () => {
    const view = render(<TooltipProvider><ChatQuotaDetails {...props} cacheWindow={windowFor({ lastHitCompletedAt: null })} cacheSelection={selection} nowMs={NOW} /></TooltipProvider>);
    expect(view.getByText("quota_chat_cache_unknown")).toBeTruthy();
    expect(await tooltipOf(view)).toBe('quota_chat_cache_hint_learned:{"count":20,"percent":100}');
  });

  test("a window for another selection is no window: Unknown with today's tooltip", async () => {
    const view = render(<TooltipProvider><ChatQuotaDetails {...props} cacheWindow={windowFor({ model: "other" })} cacheSelection={selection} nowMs={NOW} /></TooltipProvider>);
    expect(view.getByText("quota_chat_cache_unknown")).toBeTruthy();
    expect(await tooltipOf(view)).toBe("quota_chat_cache_hint");
  });

  test("the evidence-backed estimate shows alone when both exist", async () => {
    const view = render(<TooltipProvider><ChatQuotaDetails {...props} cacheEstimate={estimateFor(isoIn(45_000))} cacheWindow={windowFor()} cacheSelection={selection} nowMs={NOW} /></TooltipProvider>);
    expect(view.getByText('quota_chat_cache_seconds:{"count":45}')).toBeTruthy();
    expect(view.container.querySelector('[data-state="soon"]')).toBeTruthy();
    expect(await tooltipOf(view)).toBe("quota_chat_cache_hint");
  });

  test("the window's route check reads an unpinned request and an unpinned preference as the same no pin", async () => {
    const unpinned = render(<TooltipProvider><ChatQuotaDetails {...props} cacheWindow={windowFor({ routeTag: null })} cacheSelection={{ ...selection, routeTag: "" }} nowMs={NOW} /></TooltipProvider>);
    expect(unpinned.getByText('quota_chat_cache_minutes:{"count":5}')).toBeTruthy();
    cleanup();
    const pinned = render(<TooltipProvider><ChatQuotaDetails {...props} cacheWindow={windowFor({ routeTag: "other/pin" })} cacheSelection={{ ...selection, routeTag: "" }} nowMs={NOW} /></TooltipProvider>);
    expect(pinned.getByText("quota_chat_cache_unknown")).toBeTruthy();
    cleanup();
    // A changed route retires the field for the selection: the window the observations pinned
    // no longer answers for the route the preference names now.
    const rerouted = render(<TooltipProvider><ChatQuotaDetails {...props} cacheWindow={windowFor({ routeTag: "route" })} cacheSelection={{ ...selection, routeTag: "other/pin" }} nowMs={NOW} /></TooltipProvider>);
    expect(rerouted.getByText("quota_chat_cache_unknown")).toBeTruthy();
  });
});

describe("cache expiry advisory toast", () => {
  test("warning off, unknown, and expired estimates never toast", () => {
    const off = mountHarness({ warn: false });
    expect(off.queryByTestId("toast")).toBeNull();
    cleanup();
    const unknown = mountHarness({ estimate: null });
    expect(unknown.queryByTestId("toast")).toBeNull();
    cleanup();
    const expired = mountHarness({ estimate: estimateFor(isoIn(-1_000)) });
    expect(expired.queryByTestId("toast")).toBeNull();
  });
  test("fires once per window and again for a refreshed window", () => {
    const view = mountHarness({});
    expect(view.getByTestId("toast")).toBeTruthy();
    view.rerender(<Harness estimate={estimateFor(isoIn(45_000))} warn chatId="chat-1" nowMs={NOW} visible />);
    expect(view.getAllByTestId("toast").length).toBe(1);
    cleanup();
    const refreshed = mountHarness({ estimate: estimateFor(isoIn(50_000)) });
    expect(refreshed.getByTestId("toast")).toBeTruthy();
  });
  test("close dismisses for that window only", () => {
    const view = mountHarness({});
    fireEvent.click(view.getByTestId("dismiss"));
    expect(view.queryByTestId("toast")).toBeNull();
    view.rerender(<Harness estimate={estimateFor(isoIn(45_000))} warn chatId="chat-1" nowMs={NOW} visible />);
    expect(view.queryByTestId("toast")).toBeNull();
    cleanup();
    const refreshed = mountHarness({ estimate: estimateFor(isoIn(50_000)) });
    expect(refreshed.getByTestId("toast")).toBeTruthy();
  });
  test("an estimate for a chat the user left never toasts", () => {
    const view = mountHarness({ chatId: "chat-2" });
    expect(view.queryByTestId("toast")).toBeNull();
  });
  test("a hidden tab waits instead of queueing", () => {
    const view = mountHarness({ visible: false });
    expect(view.queryByTestId("toast")).toBeNull();
    view.rerender(<Harness estimate={estimateFor(isoIn(45_000))} warn chatId="chat-1" nowMs={NOW} visible />);
    expect(view.getByTestId("toast")).toBeTruthy();
  });
  /** Mounts the host against a stubbed quota fetch resolving one estimate window. */
  function mountHost(warn: boolean, warmUntil: string, advisories = createCacheExpiryAdvisories(), composerHeight = 0) {
    const requested: string[] = [];
    useChatStore.setState({ activeChatId: brandId<ChatId>("chat-1") });
    useSnapshotStore.setState({ activeChat: wireChat(), activeBranch: wireBranch() });
    useProviderDataStore.getState().setProfiles([wireProviderProfile({
      id: "p", isActive: true, providerPreset: "openrouter", defaultModel: "m",
      openRouterModelPreferences: { m: { routeTag: "route", expiryWarningEnabled: warn } },
    })]);
    globalThis.fetch = testFetch((input) => {
      requested.push(String(input));
      if (String(input).includes("/chats/")) return Promise.resolve(Response.json(quotaRecord("chat-1", "b1", estimateFor(warmUntil))));
      return Promise.resolve(Response.json({ providerProfileId: "p" }));
    });
    return { view: render(<ActiveChatCacheExpiryToast advisories={advisories} composerHeight={composerHeight} />), requested, advisories };
  }
  interface FiredToastOptions {
    id: unknown; duration: unknown; dismissible: unknown;
    closeButton: unknown; onDismiss: unknown; style: unknown;
  }
  function firedOptions(callIndex: number): FiredToastOptions {
    return toastFire.mock.calls[callIndex]?.[1] as FiredToastOptions;
  }
  test("the active-chat host fires the advisory through the app toaster with no provider I/O", async () => {
    const warm = new Date(Date.now() + 45_000).toISOString();
    const { requested } = mountHost(true, warm);
    await waitFor(() => expect(toastFire).toHaveBeenCalledTimes(1));
    expect(toastFire.mock.calls[0]?.[0]).toBe("quota_chat_cache_toast");
    const options = firedOptions(0);
    expect(options.id).toEqual(expect.stringContaining(warm));
    expect(options.duration).toBe(Infinity);
    expect(options.dismissible).toBe(true);
    expect(options.closeButton).toBe(true);
    expect(typeof options.onDismiss).toBe("function");
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.some((url) => url.includes("openrouter.ai"))).toBe(false);
    expect(requested.every((url) => url.includes("/quota"))).toBe(true);
  });
  test("same-window rerenders do not stack duplicate toasts", async () => {
    const warm = new Date(Date.now() + 45_000).toISOString();
    const { view, advisories } = mountHost(true, warm);
    await waitFor(() => expect(toastFire).toHaveBeenCalledTimes(1));
    view.rerender(<ActiveChatCacheExpiryToast advisories={advisories} />);
    view.rerender(<ActiveChatCacheExpiryToast advisories={advisories} />);
    expect(toastFire).toHaveBeenCalledTimes(1);
  });
  test("returning to the same window does not reissue the advisory", async () => {
    const warm = new Date(Date.now() + 45_000).toISOString();
    const { view, advisories } = mountHost(true, warm);
    await waitFor(() => expect(toastFire).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => { mountHost(true, warm, advisories); });
    expect(toastFire).toHaveBeenCalledTimes(1);
  });
  test("unmount dismisses the open toast", async () => {
    const warm = new Date(Date.now() + 45_000).toISOString();
    const { view } = mountHost(true, warm);
    await waitFor(() => expect(toastFire).toHaveBeenCalledTimes(1));
    view.unmount();
    expect(toastDismiss).toHaveBeenCalledWith(firedOptions(0).id);
  });
  test("a refreshed window fires under its own id and dismisses the old toast", async () => {
    const first = new Date(Date.now() + 45_000).toISOString();
    const { advisories } = mountHost(true, first);
    await waitFor(() => expect(toastFire).toHaveBeenCalledTimes(1));
    cleanup();
    expect(toastDismiss).toHaveBeenCalledWith(firedOptions(0).id);
    // The model can replay the old estimate while the refetch is in flight.
    // Only the genuinely refreshed deadline should issue a new toast.
    const second = new Date(Date.now() + 50_000).toISOString();
    mountHost(true, second, advisories);
    await waitFor(() => expect(toastFire).toHaveBeenCalledTimes(2));
    expect(firedOptions(1).id).toEqual(expect.stringContaining(second));
  });
  test("warning off never fires", async () => {
    const warm = new Date(Date.now() + 45_000).toISOString();
    const { view, advisories } = mountHost(false, warm);
    // The model still resolves the estimate — the gate below is the warning
    // preference, so a resolved estimate with no toast pins that gate.
    await waitFor(() => expect(chatQuotaModel.getState().chat).not.toBeNull());
    view.rerender(<ActiveChatCacheExpiryToast advisories={advisories} />);
    expect(toastFire).not.toHaveBeenCalled();
  });
  test("a learned cache window never fires the advisory — the watch reads the estimate alone", async () => {
    // The window sits INSIDE the advisory budget (30 s of it left), so a watch that read the
    // window would fire; the host carries no estimate at all.
    useChatStore.setState({ activeChatId: brandId<ChatId>("chat-1") });
    useSnapshotStore.setState({ activeChat: wireChat(), activeBranch: wireBranch() });
    useProviderDataStore.getState().setProfiles([wireProviderProfile({
      id: "p", isActive: true, providerPreset: "openrouter", defaultModel: "m",
      openRouterModelPreferences: { m: { routeTag: "route", expiryWarningEnabled: true } },
    })]);
    globalThis.fetch = testFetch((input) => {
      if (String(input).includes("/chats/")) {
        return Promise.resolve(Response.json(quotaRecord("chat-1", "b1", null, windowFor({ windowMs: 60_000, lastHitCompletedAt: new Date(Date.now() - 30_000).toISOString() }))));
      }
      return Promise.resolve(Response.json({ providerProfileId: "p" }));
    });
    const view = render(<ActiveChatCacheExpiryToast />);
    await waitFor(() => expect(chatQuotaModel.getState().chat).not.toBeNull());
    view.rerender(<ActiveChatCacheExpiryToast />);
    expect(toastFire).not.toHaveBeenCalled();
    view.unmount();
  });
  test("ORR-67: desktop advisory carries the measured composer lift under the same id", async () => {
    const warm = new Date(Date.now() + 45_000).toISOString();
    const { view, advisories } = mountHost(true, warm);
    await waitFor(() => expect(toastFire).toHaveBeenCalledTimes(1));
    expect(firedOptions(0).style).toEqual({ marginBottom: 0 });
    view.rerender(<ActiveChatCacheExpiryToast advisories={advisories} composerHeight={120} />);
    await waitFor(() => expect(toastFire).toHaveBeenCalledTimes(2));
    expect(firedOptions(1).id).toBe(firedOptions(0).id);
    expect(firedOptions(1).style).toEqual({ marginBottom: 120 });
  });
  test("ORR-67: composer growth re-lifts and shrinkage releases, never reissuing", async () => {
    const warm = new Date(Date.now() + 45_000).toISOString();
    const { view, advisories } = mountHost(true, warm, createCacheExpiryAdvisories(), 120);
    await waitFor(() => expect(toastFire).toHaveBeenCalledTimes(1));
    expect(firedOptions(0).style).toEqual({ marginBottom: 120 });
    view.rerender(<ActiveChatCacheExpiryToast advisories={advisories} composerHeight={200} />);
    await waitFor(() => expect(toastFire).toHaveBeenCalledTimes(2));
    expect(firedOptions(1).id).toBe(firedOptions(0).id);
    expect(firedOptions(1).style).toEqual({ marginBottom: 200 });
    view.rerender(<ActiveChatCacheExpiryToast advisories={advisories} composerHeight={0} />);
    await waitFor(() => expect(toastFire).toHaveBeenCalledTimes(3));
    expect(firedOptions(2).id).toBe(firedOptions(0).id);
    expect(firedOptions(2).style).toEqual({ marginBottom: 0 });
  });
  test("ORR-67: mobile keeps the top-center baseline with no lift", async () => {
    mobileViewport = true;
    const warm = new Date(Date.now() + 45_000).toISOString();
    mountHost(true, warm, createCacheExpiryAdvisories(), 200);
    await waitFor(() => expect(toastFire).toHaveBeenCalledTimes(1));
    expect(firedOptions(0).style).toEqual({ marginBottom: 0 });
  });
});
