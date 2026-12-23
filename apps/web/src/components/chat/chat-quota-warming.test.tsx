/**
 * ORR-65 — the chat Quota warming quick toggle, shared by both hosts.
 *
 * One component (`ChatQuotaWarmingToggle`) renders inside
 * `ChatQuotaDetailsForProfile`, so the desktop Quota popover and the mobile
 * model sheet mount the same row. The pins: OFF from either host flips the
 * saved store preference through the explicit warming-intent endpoint and
 * both hosts reflect it; an enabled-but-ineligible model still turns OFF
 * while ON stays gated with a Cache-settings pointer; a failed save reports
 * honestly with the switch unmoved.
 */
import { afterAll, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { PROVIDER_QUOTA_KIND, brandId, type ChatId } from "@vibe-tavern/domain";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { wireBranch, wireChat, wireProviderProfile } from "../../../test/wire-fixtures.js";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";
import type { ProviderProfileRecord } from "../../api/types.js";
import type { ChatOpenRouterManualWarmState } from "@vibe-tavern/api-contracts";

useDomEnv();
installI18nContextSeam({ interpolateKeys: ["quota_chat_warming_duration", "quota_chat_warming_spend", "quota_chat_warming_request_cap", "openrouter_warming_enabled_hint", "quota_chat_warm_now_cost", "quota_chat_warm_now_cached", "quota_chat_warm_now_provider_error"] });

async function warmingIntentStub(profileId: string, model: string, warmingEnabled: boolean): Promise<ProviderProfileRecord> {
  const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
  const current = useProviderDataStore.getState().profiles.find((profile) => profile.id === profileId);
  if (!current) throw new Error(`Provider profile '${profileId}' was not found.`);
  return {
    ...current,
    openRouterModelPreferences: {
      ...current.openRouterModelPreferences,
      [model]: { ...current.openRouterModelPreferences?.[model], warmingEnabled },
    },
  };
}
const setWarmingIntentApi = mock(warmingIntentStub);
const realProviderApi = { ...(await import("../../api/provider-api.js")) };
mock.module("../../api/provider-api.js", () => ({
  ...realProviderApi,
  setOpenRouterWarmingIntent: setWarmingIntentApi,
}));

const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { QuotaIndicator } = await import("./QuotaIndicator.js");
const { MobileModelSheet } = await import("./mobile-model-sheet.js");
const { TooltipProvider } = await import("../shared/Tooltip.js");
const { useQuotaStore } = await import("../../stores/quota-store.js");
const { useChatStore } = await import("../../stores/chat-store.js");
const { useSnapshotStore } = await import("../../stores/snapshot-store.js");
const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
const { chatQuotaModel } = await import("../../hooks/chat-quota-model.js");

const originalFetch = globalThis.fetch;
const quotaState = useQuotaStore.getState();
const chatState = useChatStore.getState();
const snapshotState = useSnapshotStore.getState();
const providerState = useProviderDataStore.getState();
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const width = window.innerWidth;

function restore() {
  cleanup();
  chatQuotaModel.clear();
  globalThis.fetch = originalFetch;
  setWarmingIntentApi.mockReset();
  setWarmingIntentApi.mockImplementation(warmingIntentStub);
  useQuotaStore.setState(quotaState, true);
  useChatStore.setState(chatState, true);
  useSnapshotStore.setState(snapshotState, true);
  useProviderDataStore.setState(providerState, true);
  browser.happyDOM.setWindowSize({ width });
}
beforeEach(restore);
afterAll(restore);

const config = { kind: PROVIDER_QUOTA_KIND.windowed, displayEnabled: true, lowQuotaEnabled: false, lowQuotaRemainingPercent: 10, resetNotifyEnabled: false, pollIntervalMinutes: 5 } as const;
const capability = { providerProfileId: "p", kind: PROVIDER_QUOTA_KIND.windowed, capabilityId: "openrouter", capabilityVersion: 1, pollIntervalMs: 300000, reason: null } as const;
const snapshot = { kind: PROVIDER_QUOTA_KIND.windowed, providerProfileId: "p", capabilityId: "openrouter", capabilityVersion: 1, observedAt: "2026-01-01T00:00:00.000Z", windows: [] } as const;
const chat = {
  chatId: "chat-1",
  branchId: "b1",
  totals: { requestCount: 2, knownCount: 1, unknownCount: 1, knownCostUsd: "0.000001" },
};

function seedStores(profile: ProviderProfileRecord) {
  useChatStore.setState({ activeChatId: brandId<ChatId>("chat-1") });
  useSnapshotStore.setState({ activeChat: wireChat(), activeBranch: wireBranch() });
  useProviderDataStore.getState().setProfiles([profile]);
  useQuotaStore.setState({
    entries: {
      p: { status: "success", capability, config, snapshot, lastError: null, loadError: null, updatedAt: null },
    },
  });
  globalThis.fetch = testFetch((input) => {
    const path = String(input);
    if (path.includes("quota-capability")) return Promise.resolve(Response.json(capability));
    if (path.includes("/chats/")) return Promise.resolve(Response.json(chat));
    return Promise.resolve(Response.json({ providerProfileId: "p", config, snapshot, lastError: null }));
  });
}

function eligibleProfile(): ProviderProfileRecord {
  return wireProviderProfile({
    id: "p",
    providerPreset: "openrouter",
    defaultModel: "model",
    openRouterModelPreferences: {
      model: {
        routeTag: "anthropic",
        cache: { enabled: true, ttl: "5m" },
        warmingEnabled: true,
        warmingLimitUsd: "0.10",
        warmingLimitMinutes: "30",
      },
    },
  });
}

function warmingSwitch(view: ReturnType<typeof render>) {
  return view.getByRole("switch", { name: "quota_chat_warming" });
}

function renderDesktop() {
  return render(<TooltipProvider><QuotaIndicator providerProfileId="p" /></TooltipProvider>);
}

function renderMobile(profile: ProviderProfileRecord) {
  return render(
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
}

describe("ChatQuotaWarmingToggle", () => {
  test("toggle-off from desktop updates the store and the mobile host", async () => {
    const profile = eligibleProfile();
    seedStores(profile);
    const desktop = renderDesktop();
    fireEvent.click(desktop.getByRole("button"));
    const desktopSwitch = await desktop.findByRole("switch", { name: "quota_chat_warming" });
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("true");
    expect(desktop.getByText("30 min · $0.10 · Requests: up to 3")).toBeTruthy();
    fireEvent.click(desktopSwitch);
    await waitFor(() => {
      expect(useProviderDataStore.getState().profiles[0]?.openRouterModelPreferences?.model?.warmingEnabled).toBe(false);
    });
    expect(setWarmingIntentApi.mock.calls).toEqual([["p", "model", false]]);
    expect(warmingSwitch(desktop).getAttribute("aria-checked")).toBe("false");
    desktop.unmount();
    const mobile = renderMobile(profile);
    expect(warmingSwitch(mobile).getAttribute("aria-checked")).toBe("false");
  });

  test("ineligible-but-enabled model still turns off; enabling points at Cache settings", async () => {
    const profile = wireProviderProfile({
      id: "p",
      providerPreset: "openrouter",
      defaultModel: "model",
      openRouterModelPreferences: { model: { warmingEnabled: true } },
    });
    seedStores(profile);
    const desktop = renderDesktop();
    fireEvent.click(desktop.getByRole("button"));
    const desktopSwitch = await desktop.findByRole("switch", { name: "quota_chat_warming" });
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("true");
    // OFF stays operable even though the route and limits are gone.
    fireEvent.click(desktopSwitch);
    await waitFor(() => {
      expect(useProviderDataStore.getState().profiles[0]?.openRouterModelPreferences?.model?.warmingEnabled).toBe(false);
    });
    expect(setWarmingIntentApi.mock.calls).toEqual([["p", "model", false]]);
    expect(desktop.getByText("quota_chat_warming_needs_limits")).toBeTruthy();
    // With warming off and no saved limits, ON is gated: the click is a
    // no-op and the row keeps pointing at Cache settings.
    setWarmingIntentApi.mockClear();
    fireEvent.click(warmingSwitch(desktop));
    expect(setWarmingIntentApi.mock.calls).toEqual([]);
    expect(warmingSwitch(desktop).getAttribute("aria-checked")).toBe("false");
  });

  test("invalid saved attempt limit prevents the quick toggle from enabling", async () => {
    const profile = eligibleProfile();
    profile.openRouterModelPreferences!.model = { ...profile.openRouterModelPreferences!.model, warmingEnabled: false, warmingLimitAttempts: 100 };
    seedStores(profile);
    const desktop = renderDesktop();
    fireEvent.click(desktop.getByRole("button"));
    const toggle = await desktop.findByRole("switch", { name: "quota_chat_warming" });
    fireEvent.click(toggle);
    expect(setWarmingIntentApi.mock.calls).toEqual([]);
    expect(desktop.getByText("quota_chat_warming_needs_limits")).toBeTruthy();
  });

  test.each([[
    { usd: null, attempts: null }, "30 min",
  ], [
    { usd: "0.2", attempts: null }, "30 min · $0.20",
  ], [
    { usd: null, attempts: 2 }, "30 min · Requests: up to 2",
  ]] as const)("quick ON accepts canonical caps %j and shows only configured limits", async (warmingCaps, label) => {
    const profile = eligibleProfile();
    profile.openRouterModelPreferences!.model = { routeTag: "anthropic", warmingEnabled: false, warmingLimitMinutes: "30", warmingCaps };
    seedStores(profile);
    const desktop = renderDesktop();
    fireEvent.click(desktop.getByRole("button"));
    const toggle = await desktop.findByRole("switch", { name: "quota_chat_warming" });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(setWarmingIntentApi.mock.calls).toEqual([["p", "model", true]]);
    expect(desktop.getByText(label)).toBeTruthy();
  });

  test("mobile quick OFF revokes canonical warming even when the route is now unavailable", async () => {
    const profile = eligibleProfile();
    profile.openRouterModelPreferences!.model = { routeTag: null, warmingEnabled: true, warmingLimitMinutes: "30", warmingCaps: { usd: null, attempts: null } };
    seedStores(profile);
    const mobile = renderMobile(profile);
    const toggle = await mobile.findByRole("switch", { name: "quota_chat_warming" });
    expect(mobile.getByText("quota_chat_warming_needs_route")).toBeTruthy();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    expect(setWarmingIntentApi.mock.calls).toEqual([["p", "model", false]]);
  });

  test.each([
    [{ routeTag: null }, "quota_chat_warming_needs_route"],
    [{ warmingLimitMinutes: "0" }, "quota_chat_warming_needs_limits"],
  ] as const)("canonical caps cannot replace the saved route or time %j", async (patch, hint) => {
    const profile = eligibleProfile();
    profile.openRouterModelPreferences!.model = {
      routeTag: "anthropic", warmingEnabled: false, warmingLimitMinutes: "30", warmingCaps: { usd: null, attempts: null }, ...patch,
    };
    seedStores(profile);
    const desktop = renderDesktop();
    fireEvent.click(desktop.getByRole("button"));
    fireEvent.click(await desktop.findByRole("switch", { name: "quota_chat_warming" }));
    expect(setWarmingIntentApi.mock.calls).toEqual([]);
    expect(desktop.getByText(hint)).toBeTruthy();
  });

  test("ORR-68: the quota row shares the paid-warming hint", async () => {
    seedStores(eligibleProfile());
    const desktop = renderDesktop();
    fireEvent.click(desktop.getByRole("button"));
    await desktop.findByRole("switch", { name: "quota_chat_warming" });
    expect(desktop.getByText("Warming can repeat the last prompt as a paid request. A cache hit isn’t guaranteed.")).toBeTruthy();
  });

  test("a failed save reports honestly with the switch unmoved", async () => {
    seedStores(eligibleProfile());
    setWarmingIntentApi.mockRejectedValueOnce(new Error("boom"));
    const desktop = renderDesktop();
    fireEvent.click(desktop.getByRole("button"));
    const desktopSwitch = await desktop.findByRole("switch", { name: "quota_chat_warming" });
    fireEvent.click(desktopSwitch);
    await desktop.findByText("boom");
    expect(useProviderDataStore.getState().profiles[0]?.openRouterModelPreferences?.model?.warmingEnabled).toBe(true);
    expect(warmingSwitch(desktop).getAttribute("aria-checked")).toBe("true");
  });
});

const intent = { actionId: "one-use-action", requestId: "foreground-request", branchId: "b1", profileId: "p", model: "model", route: "anthropic" };

/** One-shot warming fixture shared by the receipt pins, the cancel pins, the deadline pins and the
 *  fallback-refresh pins: the start and stop POSTs park so each test scripts their answers, the
 *  chat quota GET answers immediately from a mutable server state, and `chatReads` counts the
 *  model's chat-quota reads (the free local route) without asserting on the key fetch. */
function fixture(host: "desktop" | "mobile", state?: ChatOpenRouterManualWarmState) {
  const profile = eligibleProfile();
  profile.endpoint = "https://openrouter.ai/api/v1";
  profile.openRouterModelPreferences!.model = { routeTag: "anthropic", warmingEnabled: false };
  seedStores(profile);
  const fallback = globalThis.fetch;
  const posted: unknown[] = [];
  const posts: ReturnType<typeof Promise.withResolvers<Response>>[] = [];
  const stops: ReturnType<typeof Promise.withResolvers<Response>>[] = [];
  const stopBodies: unknown[] = [];
  let chatReads = 0;
  let manualWarm = state;
  globalThis.fetch = testFetch((input, init) => {
    const path = String(input);
    if (path.endsWith("/warming-once/stop")) {
      stopBodies.push({ method: init?.method, body: JSON.parse(String(init?.body)) });
      const stop = Promise.withResolvers<Response>();
      stops.push(stop);
      return stop.promise;
    }
    if (path.endsWith("/warming-once")) {
      posted.push({ method: init?.method, body: JSON.parse(String(init?.body)) });
      const post = Promise.withResolvers<Response>();
      posts.push(post);
      return post.promise;
    }
    if (path.includes("/chats/") && path.includes("/quota")) {
      chatReads++;
      return Promise.resolve(Response.json({ ...chat, manualWarm }));
    }
    return fallback(input, init);
  });
  if (host === "mobile") browser.happyDOM.setWindowSize({ width: 360 });
  const view = host === "desktop" ? renderDesktop() : renderMobile(profile);
  if (host === "desktop") fireEvent.click(view.getByRole("button"));
  return { view, posted, posts, stops, stopBodies, chatReads: () => chatReads,
    setServerState: (next: ChatOpenRouterManualWarmState) => { manualWarm = next; },
    update: async (state: ChatOpenRouterManualWarmState) => {
      manualWarm = state;
      await act(() => chatQuotaModel.invalidate("chat-1"));
    } };
}

describe("One-shot warming in both Quota hosts", () => {

  test.each(["desktop", "mobile"] as const)("%s submits once and renders the receipt without enabling auto", async (host) => {
    const h = fixture(host, { status: "ready", intent });
    const button = await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    fireEvent.click(button);
    expect(h.posted).toEqual([{ method: "POST", body: intent }]);
    expect(h.view.getByText("quota_chat_warm_now_pending")).toBeTruthy();
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intent.actionId }, { status: 202 })));
    await h.update({ status: "pending", intent });
    expect(h.view.queryByText("quota_chat_warm_now_hit")).toBeNull();
    const nextIntent = { ...intent, actionId: "next-action" };
    await h.update({ status: "ready", intent: nextIntent, lastResult: { outcome: "hit", costUsd: "0.0009", cachedTokens: 1234 } });
    expect(h.view.getByText("quota_chat_warm_now_hit")).toBeTruthy();
    expect(h.view.getByText("Reported warming charge: $0.0009")).toBeTruthy();
    expect(warmingSwitch(h.view).getAttribute("aria-checked")).toBe("false");
    expect(setWarmingIntentApi).not.toHaveBeenCalled();
    expect(h.view.getByText("Cached tokens: 1,234")).toBeTruthy();
    expect(button.hasAttribute("disabled")).toBe(false);
    fireEvent.click(button);
    expect(h.posted).toEqual([{ method: "POST", body: intent }, { method: "POST", body: nextIntent }]);
    await act(async () => h.posts[1]!.resolve(Response.json({ actionId: nextIntent.actionId }, { status: 202 })));
    await h.update({ status: "ready", intent: { ...intent, actionId: "third-action" }, lastResult: { outcome: "miss", costUsd: "0", cachedTokens: 0 } });
    expect(h.view.getByText("Cached tokens: 0")).toBeTruthy();
    await h.update({ status: "ready", intent: { ...intent, actionId: "fourth-action" }, lastResult: { outcome: "unknown", costUsd: null, cachedTokens: null } });
    // The retired `unknown` line is gone: an answer with no statistics names that instead, and the
    // charge and cached lines keep their honest unknown words.
    expect(h.view.getByText("quota_chat_warm_now_no_statistics")).toBeTruthy();
    expect(h.view.getByText("Reported warming charge: quota_chat_unknown")).toBeTruthy();
    expect(h.view.getByText("Cached tokens: quota_chat_unknown")).toBeTruthy();
    await h.update({ status: "ready", intent: { ...intent, actionId: "fifth-action" }, lastResult: { outcome: "not-sent", costUsd: null, cachedTokens: null } });
    expect(h.view.getByText("quota_chat_warm_now_not_sent")).toBeTruthy();
    expect(h.view.queryByText(/Cached tokens:/)).toBeNull();
  });

  // Rewritten twice with the same boundary — the state the block cannot act on renders no foreign
  // receipt and leaves the button alone. With the retired `settled` status (owner ruling
  // 2026-12-18) the receipt legs moved to `ready` + `lastResult`; with ORR-108 the stale
  // selection no longer shows the one false line either: a record that names no state this scope
  // can act on renders no reason line at all.
  test("ignores a receipt for a stale selection; the receipt renders through lastResult", async () => {
    const stale: ChatOpenRouterManualWarmState = { status: "ready", intent: { ...intent, route: "different" } };
    const h = fixture("desktop", stale);
    const button = await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    // The stale record is served deterministically before the no-line assertions read the DOM.
    await h.update(stale);
    expect(h.view.queryByText("quota_chat_warm_now_new_reply")).toBeNull();
    expect(h.view.queryByRole("status")).toBeNull();
    expect(h.view.queryByText("quota_chat_warm_now_hit")).toBeNull();
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    expect(h.posted).toEqual([]);
    await h.update({ status: "ready", intent, lastResult: { outcome: "miss", costUsd: "0.003", cachedTokens: 0 } });
    expect(h.view.getByText("quota_chat_warm_now_miss")).toBeTruthy();
    await h.update({ status: "ready", intent, lastResult: { outcome: "unknown", costUsd: null, cachedTokens: null } });
    expect(h.view.getByText("quota_chat_warm_now_no_statistics")).toBeTruthy();
    expect(h.view.getByText("Reported warming charge: quota_chat_unknown")).toBeTruthy();
    expect(h.view.getByText("Cached tokens: quota_chat_unknown")).toBeTruthy();
  });
});

describe("The warm result block", () => {
  test.each([
    { name: "hit", lastResult: { outcome: "hit", costUsd: "0.0009", cachedTokens: 1234 }, result: "quota_chat_warm_now_hit", cost: "Reported warming charge: $0.0009", cached: "Cached tokens: 1,234" },
    { name: "miss with a zero against the unknown word", lastResult: { outcome: "miss", costUsd: "0", cachedTokens: 0 }, result: "quota_chat_warm_now_miss", cost: "Reported warming charge: $0.00", cached: "Cached tokens: 0" },
    { name: "the provider's own message", lastResult: { outcome: "provider-error", costUsd: "0", cachedTokens: 0, providerError: { status: 429, message: "Rate limited" } }, result: "OpenRouter error: Rate limited", cost: "Reported warming charge: $0.00", cached: "Cached tokens: 0" },
    { name: "an empty provider message lets the status stand in", lastResult: { outcome: "provider-error", costUsd: null, cachedTokens: null, providerError: { status: 503, message: "" } }, result: "OpenRouter error: 503", cost: "Reported warming charge: quota_chat_unknown", cached: "Cached tokens: quota_chat_unknown" },
    { name: "not sent", lastResult: { outcome: "not-sent", costUsd: null, cachedTokens: null }, result: "quota_chat_warm_now_not_sent", cost: null, cached: null },
    { name: "cancelled with reported statistics", lastResult: { outcome: "cancelled", costUsd: "0.0009", cachedTokens: 4500 }, result: "quota_chat_warm_now_cancelled", cost: "Reported warming charge: $0.0009", cached: "Cached tokens: 4,500" },
    { name: "cancelled without statistics", lastResult: { outcome: "cancelled", costUsd: null, cachedTokens: null }, result: "quota_chat_warm_now_cancelled", cost: "Reported warming charge: quota_chat_unknown", cached: "Cached tokens: quota_chat_unknown" },
    { name: "unconfirmed route with a reported cost", lastResult: { outcome: "unknown", costUsd: "0.0009", cachedTokens: null }, result: null, cost: "Reported warming charge: $0.0009", cached: "Cached tokens: quota_chat_unknown" },
    { name: "unconfirmed route with a positive reported cached count", lastResult: { outcome: "unknown", costUsd: null, cachedTokens: 4500 }, result: null, cost: "Reported warming charge: quota_chat_unknown", cached: "Cached tokens: 4,500" },
    { name: "no statistics at all", lastResult: { outcome: "unknown", costUsd: null, cachedTokens: null }, result: "quota_chat_warm_now_no_statistics", cost: "Reported warming charge: quota_chat_unknown", cached: "Cached tokens: quota_chat_unknown" },
  ] as const)("shows the $name outcome's own lines", async ({ lastResult, result, cost, cached }) => {
    const h = fixture("desktop", { status: "ready", intent, lastResult });
    await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    if (result === null) {
      expect(h.view.queryByText("quota_chat_warm_now_hit")).toBeNull();
      expect(h.view.queryByText("quota_chat_warm_now_miss")).toBeNull();
      expect(h.view.queryByText("quota_chat_warm_now_cancelled")).toBeNull();
      expect(h.view.queryByText("quota_chat_warm_now_no_statistics")).toBeNull();
    } else {
      expect(h.view.getByText(result)).toBeTruthy();
    }
    if (cost === null || cached === null) {
      expect(h.view.queryByText(/^Reported warming charge:/)).toBeNull();
      expect(h.view.queryByText(/^Cached tokens:/)).toBeNull();
    } else {
      expect(h.view.getByText(cost)).toBeTruthy();
      expect(h.view.getByText(cached)).toBeTruthy();
    }
  });

  test("a zero amount and an unknown amount never read the same, and the old line is gone", async () => {
    const h = fixture("desktop", { status: "ready", intent, lastResult: { outcome: "miss", costUsd: "0", cachedTokens: 0 } });
    await h.view.findByText("Reported warming charge: $0.00");
    expect(h.view.getByText("Cached tokens: 0")).toBeTruthy();
    await h.update({ status: "ready", intent: { ...intent, actionId: "second-action" }, lastResult: { outcome: "unknown", costUsd: null, cachedTokens: null } });
    expect(h.view.getByText("Reported warming charge: quota_chat_unknown")).toBeTruthy();
    expect(h.view.getByText("Cached tokens: quota_chat_unknown")).toBeTruthy();
    expect(h.view.queryByText("Reported warming charge: $0.00")).toBeNull();
    expect(h.view.queryByText("Cached tokens: 0")).toBeNull();
    expect(h.view.queryByText("quota_chat_warm_now_unknown")).toBeNull();
  });
});

describe("The waiting line's cancel", () => {
  test("before the acknowledgement a 202 stop clears the waiting state and the re-read brings the outcome", async () => {
    const h = fixture("desktop", { status: "ready", intent });
    const button = await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    expect(h.posted).toEqual([{ method: "POST", body: intent }]);
    expect(h.view.getByText("quota_chat_warm_now_pending")).toBeTruthy();
    const reads = h.chatReads();
    const cancel = h.view.getByRole("button", { name: "quota_chat_warm_now_cancel" });
    fireEvent.click(cancel);
    expect(h.stopBodies).toEqual([{ method: "POST", body: intent }]);
    // The server has long ended it not sent; the re-read the cancel triggers serves that state.
    h.setServerState({ status: "ready", intent: { ...intent, actionId: "rotated-action" }, lastResult: { outcome: "not-sent", costUsd: null, cachedTokens: null } });
    await act(async () => h.stops[0]!.resolve(Response.json({ actionId: intent.actionId, outcome: "not-sent" }, { status: 202 })));
    await waitFor(() => expect(h.view.queryByRole("button", { name: "quota_chat_warm_now_cancel" })).toBeNull());
    expect(h.view.queryByText("quota_chat_warm_now_pending")).toBeNull();
    expect(h.view.getByText("quota_chat_warm_now_not_sent")).toBeTruthy();
    expect(h.chatReads()).toBeGreaterThan(reads);
    expect(h.posted).toEqual([{ method: "POST", body: intent }]);
    // The cancelled request's hung transport finally dies: the stale error must not surface
    // against the rotated action id, and the failure line stays off.
    await act(async () => h.posts[0]!.reject(new Error("fixture: connection reset")));
    expect(h.view.queryByText("quota_chat_warm_now_failed")).toBeNull();
    expect(h.view.getByText("quota_chat_warm_now_not_sent")).toBeTruthy();
  });

  test("on a server-reported pending state the cancel ends it and asks for no confirmation", async () => {
    const h = fixture("desktop", { status: "pending", intent });
    await h.view.findByText("quota_chat_warm_now_pending");
    expect(h.posted).toEqual([]);
    const cancel = h.view.getByRole("button", { name: "quota_chat_warm_now_cancel" });
    fireEvent.click(cancel);
    expect(h.stopBodies).toEqual([{ method: "POST", body: intent }]);
    h.setServerState({ status: "ready", intent: { ...intent, actionId: "rotated-action" }, lastResult: { outcome: "cancelled", costUsd: "0.0009", cachedTokens: 4500 } });
    await act(async () => h.stops[0]!.resolve(Response.json({ actionId: intent.actionId, outcome: "cancelled" }, { status: 202 })));
    await waitFor(() => expect(h.view.getByText("quota_chat_warm_now_cancelled")).toBeTruthy());
    expect(h.view.getByText("Reported warming charge: $0.0009")).toBeTruthy();
    expect(h.view.getByText("Cached tokens: 4,500")).toBeTruthy();
    expect(h.view.queryByRole("button", { name: "quota_chat_warm_now_cancel" })).toBeNull();
    expect(h.posted).toEqual([]);
  });

  test("a 409 stop clears the waiting state too: the server already ended the request", async () => {
    const h = fixture("desktop", { status: "ready", intent });
    const button = await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intent.actionId, deadlineMs: 600_000 }, { status: 202 })));
    const cancel = await h.view.findByRole("button", { name: "quota_chat_warm_now_cancel" });
    fireEvent.click(cancel);
    h.setServerState({ status: "ready", intent: { ...intent, actionId: "rotated-action" }, lastResult: { outcome: "miss", costUsd: "0", cachedTokens: 0 } });
    await act(async () => h.stops[0]!.resolve(Response.json({ error: { kind: "Conflict", message: "No pending one-shot warming matches this intent." } }, { status: 409 })));
    await waitFor(() => expect(h.view.getByText("quota_chat_warm_now_miss")).toBeTruthy());
    expect(h.view.queryByRole("button", { name: "quota_chat_warm_now_cancel" })).toBeNull();
    expect(h.view.queryByText("quota_chat_warm_now_failed")).toBeNull();
    expect(h.posted).toEqual([{ method: "POST", body: intent }]);
  });

  test("a failed stop keeps the waiting line and the cancel, shows the failure line, and can be retried", async () => {
    const h = fixture("desktop", { status: "pending", intent });
    await h.view.findByText("quota_chat_warm_now_pending");
    const cancel = h.view.getByRole("button", { name: "quota_chat_warm_now_cancel" });
    fireEvent.click(cancel);
    await act(async () => h.stops[0]!.reject(new Error("fixture: network gone")));
    await waitFor(() => expect(h.view.getByText("quota_chat_warm_now_failed")).toBeTruthy());
    expect(h.view.getByText("quota_chat_warm_now_pending")).toBeTruthy();
    const retry = h.view.getByRole("button", { name: "quota_chat_warm_now_cancel" });
    fireEvent.click(retry);
    expect(h.stopBodies).toEqual([{ method: "POST", body: intent }, { method: "POST", body: intent }]);
    h.setServerState({ status: "ready", intent: { ...intent, actionId: "rotated-action" }, lastResult: { outcome: "cancelled", costUsd: null, cachedTokens: null } });
    await act(async () => h.stops[1]!.resolve(Response.json({ actionId: intent.actionId, outcome: "cancelled" }, { status: 202 })));
    await waitFor(() => expect(h.view.getByText("quota_chat_warm_now_cancelled")).toBeTruthy());
    expect(h.view.queryByText("quota_chat_warm_now_failed")).toBeNull();
  });

  test("one stop per action id is in flight at a time", async () => {
    const h = fixture("desktop", { status: "pending", intent });
    await h.view.findByText("quota_chat_warm_now_pending");
    const cancel = h.view.getByRole("button", { name: "quota_chat_warm_now_cancel" });
    fireEvent.click(cancel);
    fireEvent.click(cancel);
    fireEvent.click(cancel);
    expect(h.stopBodies).toEqual([{ method: "POST", body: intent }]);
    h.setServerState({ status: "ready", intent: { ...intent, actionId: "rotated-action" }, lastResult: { outcome: "not-sent", costUsd: null, cachedTokens: null } });
    await act(async () => h.stops[0]!.resolve(Response.json({ actionId: intent.actionId, outcome: "not-sent" }, { status: 202 })));
    await waitFor(() => expect(h.view.getByText("quota_chat_warm_now_not_sent")).toBeTruthy());
    // The ended action needs no further stop; nothing posts by itself.
    expect(h.stopBodies).toEqual([{ method: "POST", body: intent }]);
  });

  test("the busy line without an intent carries no cancel", async () => {
    const h = fixture("desktop", { status: "busy" });
    await h.view.findByText("quota_chat_warm_now_busy");
    expect(h.view.queryByRole("button", { name: "quota_chat_warm_now_cancel" })).toBeNull();
    const button = h.view.getByRole("button", { name: "quota_chat_warm_now" });
    expect(button.hasAttribute("disabled")).toBe(true);
  });
});

describe("The client's deadline", () => {
  test("a still-waiting acknowledged request is cancelled once at the deadline and the quota is re-read", async () => {
    const h = fixture("desktop", { status: "ready", intent });
    const button = await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    expect(h.posted).toEqual([{ method: "POST", body: intent }]);
    // The acknowledgement carries the server's own deadline; the client arms one timer for it.
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intent.actionId, deadlineMs: 50 }, { status: 202 })));
    const cancel = await h.view.findByRole("button", { name: "quota_chat_warm_now_cancel" });
    expect(cancel).toBeTruthy();
    const stopArrived = Promise.withResolvers<void>();
    const stopWatch = setInterval(() => { if (h.stopBodies.length > 0) stopArrived.resolve(); }, 10);
    try {
      await stopArrived.promise;
    } finally {
      clearInterval(stopWatch);
    }
    expect(h.stopBodies).toEqual([{ method: "POST", body: intent }]);
    h.setServerState({ status: "ready", intent: { ...intent, actionId: "rotated-action" }, lastResult: { outcome: "cancelled", costUsd: null, cachedTokens: null } });
    await act(async () => h.stops[0]!.resolve(Response.json({ actionId: intent.actionId, outcome: "cancelled" }, { status: 202 })));
    await waitFor(() => expect(h.view.getByText("quota_chat_warm_now_cancelled")).toBeTruthy());
    expect(h.posted).toEqual([{ method: "POST", body: intent }]);
  });

  test("the deadline timer clears when the block stops waiting", async () => {
    const h = fixture("desktop", { status: "ready", intent });
    const button = await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intent.actionId, deadlineMs: 60 }, { status: 202 })));
    // The settlement lands through the free re-read before the deadline: the timer must disarm.
    await h.update({ status: "ready", intent: { ...intent, actionId: "rotated-action" }, lastResult: { outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 } });
    await h.view.findByText("quota_chat_warm_now_hit");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(h.stopBodies).toEqual([]);
    expect(h.posted).toEqual([{ method: "POST", body: intent }]);
  });

  test("without an acknowledgement there is no number: no timer, the fallback refresh recovers", async () => {
    const h = fixture("desktop", { status: "ready", intent });
    const button = await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.stopBodies).toEqual([]);
    expect(h.view.getByText("quota_chat_warm_now_pending")).toBeTruthy();
    const cancel = h.view.getByRole("button", { name: "quota_chat_warm_now_cancel" });
    expect(cancel).toBeTruthy();
    // The hung transport finally dies: the honest failure line shows, the button re-arms —
    // nothing of the client's ever cancelled by itself without the acknowledged number.
    await act(async () => h.posts[0]!.reject(new Error("fixture: network gone")));
    await waitFor(() => expect(h.view.getByText("quota_chat_warm_now_failed")).toBeTruthy());
    expect(h.stopBodies).toEqual([]);
  });
});

describe("The fallback refresh", () => {
  test("while waiting the block re-reads the free local quota every 10 seconds", async () => {
    const h = fixture("desktop", { status: "ready", intent });
    const button = await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    // The fake clock is installed BEFORE the click, so the waiting interval it arms belongs to it.
    jest.useFakeTimers();
    try {
      fireEvent.click(button);
      expect(h.posted).toEqual([{ method: "POST", body: intent }]);
      const reads = h.chatReads();
      await act(async () => { jest.advanceTimersByTime(9_999); });
      expect(h.chatReads()).toBe(reads);
      await act(async () => { jest.advanceTimersByTime(1); });
      expect(h.chatReads()).toBe(reads + 1);
      await act(async () => { jest.advanceTimersByTime(10_000); });
      expect(h.chatReads()).toBe(reads + 2);
      // The hung transport finally dies so no action id stays in flight past this test.
      await act(async () => h.posts[0]!.reject(new Error("fixture: network gone")));
    } finally {
      jest.useRealTimers();
    }
  });

  test("the refresh stops when the block stops waiting or the host unmounts", async () => {
    const h = fixture("desktop", { status: "ready", intent });
    const button = await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    jest.useFakeTimers();
    try {
      fireEvent.click(button);
      await act(async () => { jest.advanceTimersByTime(10_000); });
      // The settlement lands through the model: waiting ends, the interval is gone.
      await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intent.actionId, deadlineMs: 600_000 }, { status: 202 })));
      await h.update({ status: "ready", intent: { ...intent, actionId: "rotated-action" }, lastResult: { outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 } });
      const settledReads = h.chatReads();
      await act(async () => { jest.advanceTimersByTime(30_000); });
      expect(h.chatReads()).toBe(settledReads);
      h.view.unmount();
      await act(async () => { jest.advanceTimersByTime(30_000); });
      expect(h.chatReads()).toBe(settledReads);
    } finally {
      jest.useRealTimers();
    }
  });
});
