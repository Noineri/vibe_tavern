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
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { PROVIDER_QUOTA_KIND, brandId, type ChatId } from "@vibe-tavern/domain";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { wireBranch, wireChat, wireProviderProfile } from "../../../test/wire-fixtures.js";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";
import type { ProviderProfileRecord } from "../../api/types.js";
import type { ChatOpenRouterManualWarmState } from "@vibe-tavern/api-contracts";

useDomEnv();
installI18nContextSeam({ interpolateKeys: ["quota_chat_warming_duration", "quota_chat_warming_spend", "quota_chat_warming_request_cap", "openrouter_warming_enabled_hint", "quota_chat_warm_now_cost", "quota_chat_warm_now_cached"] });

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

describe("One-shot warming in both Quota hosts", () => {
  const intent = { actionId: "one-use-action", requestId: "foreground-request", branchId: "b1", profileId: "p", model: "model", route: "anthropic" };

  function fixture(host: "desktop" | "mobile", state?: ChatOpenRouterManualWarmState) {
    const profile = eligibleProfile();
    profile.endpoint = "https://openrouter.ai/api/v1";
    profile.openRouterModelPreferences!.model = { routeTag: "anthropic", warmingEnabled: false };
    seedStores(profile);
    const fallback = globalThis.fetch;
    const posted: unknown[] = [];
    const posts: ReturnType<typeof Promise.withResolvers<Response>>[] = [];
    let manualWarm = state;
    globalThis.fetch = testFetch((input, init) => {
      const path = String(input);
      if (path.endsWith("/warming-once")) {
        posted.push({ method: init?.method, body: JSON.parse(String(init?.body)) });
        const post = Promise.withResolvers<Response>();
        posts.push(post);
        return post.promise;
      }
      if (path.includes("/chats/") && path.includes("/quota")) return Promise.resolve(Response.json({ ...chat, manualWarm }));
      return fallback(input, init);
    });
    if (host === "mobile") browser.happyDOM.setWindowSize({ width: 360 });
    const view = host === "desktop" ? renderDesktop() : renderMobile(profile);
    if (host === "desktop") fireEvent.click(view.getByRole("button"));
    return { view, posted, posts, update: async (state: ChatOpenRouterManualWarmState) => {
      manualWarm = state;
      await act(() => chatQuotaModel.invalidate("chat-1"));
    } };
  }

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
    expect(h.view.getByText("Cached tokens: quota_chat_unknown")).toBeTruthy();
    await h.update({ status: "ready", intent: { ...intent, actionId: "fifth-action" }, lastResult: { outcome: "not-sent", costUsd: null, cachedTokens: null } });
    expect(h.view.getByText("quota_chat_warm_now_not_sent")).toBeTruthy();
    expect(h.view.queryByText(/Cached tokens:/)).toBeNull();
  });

  // Rewritten with the retired `settled` status (owner ruling 2026-12-18): the state after a warm is
  // `ready` + `lastResult`, so the stale-selection pins run on ready offers and the receipt legs
  // render through lastResult — the same boundary the old fixture pinned.
  test("ignores a receipt for a stale selection; the receipt renders through lastResult", async () => {
    const h = fixture("desktop", { status: "ready", intent: { ...intent, route: "different" } });
    const button = await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    expect(await h.view.findByText("quota_chat_warm_now_new_reply")).toBeTruthy();
    expect(h.view.queryByText("quota_chat_warm_now_hit")).toBeNull();
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    expect(h.posted).toEqual([]);
    await h.update({ status: "ready", intent, lastResult: { outcome: "miss", costUsd: "0.003", cachedTokens: 0 } });
    expect(h.view.getByText("quota_chat_warm_now_miss")).toBeTruthy();
    await h.update({ status: "ready", intent, lastResult: { outcome: "unknown", costUsd: null, cachedTokens: null } });
    expect(h.view.getByText("quota_chat_warm_now_unknown")).toBeTruthy();
    expect(h.view.getByText("Reported warming charge: quota_chat_unknown")).toBeTruthy();
  });
});
