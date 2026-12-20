import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { ChatOpenRouterQuotaRecord } from "@vibe-tavern/api-contracts";
import { PROVIDER_QUOTA_KIND, brandId, type ChatId } from "@vibe-tavern/domain";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { wireBranch, wireChat, wireProviderProfile } from "../../../test/wire-fixtures.js";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";

useDomEnv();
installI18nContextSeam({ custom: { t: (key, opts) => opts ? `${key}:${JSON.stringify(opts)}` : key, tDynamic: (key) => key } });
const { render, fireEvent, cleanup } = await import("@testing-library/react");
const { ChatQuotaDetails } = await import("./chat-quota-details.js");
const { QuotaIndicator } = await import("./QuotaIndicator.js");
const { MobileModelSheet } = await import("./mobile-model-sheet.js");
const { TooltipProvider } = await import("../shared/Tooltip.js");
const { LocaleProvider } = await import("../../i18n/context.js");
const { i18next, initI18n, RESOURCES } = await import("../../i18n/i18n.js");
const { useQuotaStore } = await import("../../stores/quota-store.js");
const { useChatStore } = await import("../../stores/chat-store.js");
const { useSnapshotStore } = await import("../../stores/snapshot-store.js");
const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
const { chatQuotaModel, formatChatQuotaCharge } = await import("../../hooks/chat-quota-model.js");
const originalFetch = globalThis.fetch;
const quotaState = useQuotaStore.getState();
const chatState = useChatStore.getState();
const snapshotState = useSnapshotStore.getState();
const providerState = useProviderDataStore.getState();
const originalLanguage = i18next.language;
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const width = window.innerWidth;
type CacheWindow = NonNullable<ChatOpenRouterQuotaRecord["cacheWindow"]>;
function restore() {
  cleanup();
  chatQuotaModel.clear();
  globalThis.fetch = originalFetch;
  useQuotaStore.setState(quotaState, true);
  useChatStore.setState(chatState, true);
  useSnapshotStore.setState(snapshotState, true);
  useProviderDataStore.setState(providerState, true);
  browser.happyDOM.setWindowSize({ width });
}
beforeEach(restore);
afterAll(async () => { restore(); if (i18next.isInitialized) await i18next.changeLanguage(originalLanguage || "en"); });

const summary = { requestCount: 2, knownCount: 1, unknownCount: 1, knownCostUsd: "0.000001" };
const chat = {
  chatId: "chat", branchId: "branch", totals: summary,
  byPurpose: { chat: summary, warm: { requestCount: 0, knownCount: 0, unknownCount: 0, knownCostUsd: "0" } },
  lastReply: { requestId: "r", providerProfileId: "p", sentAt: "2026-01-01T00:00:00.000Z", firstResponseAt: null, generationId: null, provider: "actual", serviceTier: "flex", endpointTag: null, costUsd: "0", inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: null, pinMismatch: false },
};

describe("ChatQuotaDetails", () => {
  test("uses the approved two-to-four digit display convention", () => {
    expect(formatChatQuotaCharge("0.82")).toEqual({ kind: "known", value: "0.82" });
    expect(formatChatQuotaCharge("0.0138")).toEqual({ kind: "known", value: "0.0138" });
    expect(formatChatQuotaCharge("0")).toEqual({ kind: "known", value: "0.00" });
    expect(formatChatQuotaCharge("0.000001")).toEqual({ kind: "below-precision", value: "0.0001" });
  });
  test("preserves partial totals, tiny charges, zero and actual route", () => {
    const view = render(<TooltipProvider><ChatQuotaDetails chat={chat} cachedInputTokens={{ input: 10, cached: 2 }} /></TooltipProvider>);
    expect(view.getByText("<$0.0001")).toBeTruthy();
    expect(view.getByText("$0.00")).toBeTruthy();
    expect(view.getByText('quota_chat_unknown_count:{"count":1}')).toBeTruthy();
    expect(view.getByText("actual")).toBeTruthy();
    expect(view.getByText("flex")).toBeTruthy();
  });
  test("does not invent missing charges or cache counts", () => {
    const view = render(<TooltipProvider><ChatQuotaDetails chat={null} cachedInputTokens={null} /></TooltipProvider>);
    expect(view.getAllByText("quota_chat_unknown").length).toBeGreaterThan(0);
  });
  test("a failed refresh is marked: the stale line sits above the figures and never fakes currency", () => {
    const view = render(<TooltipProvider><ChatQuotaDetails chat={chat} cachedInputTokens={{ input: 10, cached: 2 }} stale /></TooltipProvider>);
    const marker = view.getByText("quota_chat_stale");
    // The marker is the details block's FIRST line, above every figure row (owner ruling 2026-12-18).
    const container = marker.parentElement;
    expect(container?.firstElementChild).toBe(marker);
    // The figures still render under it — the last known ones, not blanks.
    expect(view.getByText("actual")).toBeTruthy();
    expect(view.getByText("<$0.0001")).toBeTruthy();
  });
  test("a healthy refresh shows no stale marker", () => {
    const view = render(<TooltipProvider><ChatQuotaDetails chat={chat} cachedInputTokens={{ input: 10, cached: 2 }} /></TooltipProvider>);
    expect(view.queryByText("quota_chat_stale")).toBeNull();
  });
  test("cache time label carries no native title attribute", () => {
    const view = render(<TooltipProvider><ChatQuotaDetails chat={null} cachedInputTokens={null} /></TooltipProvider>);
    const label = view.getByText("quota_chat_cache_time");
    expect(label.getAttribute("title")).toBeNull();
    expect(label.textContent).toBe("quota_chat_cache_time");
  });
});

const config = { kind: PROVIDER_QUOTA_KIND.windowed, displayEnabled: true, lowQuotaEnabled: false, lowQuotaRemainingPercent: 10, resetNotifyEnabled: false, pollIntervalMinutes: 5 } as const;
const capability = { providerProfileId: "p", kind: PROVIDER_QUOTA_KIND.windowed, capabilityId: "openrouter", capabilityVersion: 1, pollIntervalMs: 300000, reason: null } as const;
const snapshot = { kind: PROVIDER_QUOTA_KIND.windowed, providerProfileId: "p", capabilityId: "openrouter", capabilityVersion: 1, observedAt: "2026-01-01T00:00:00.000Z", windows: [] } as const;
const profile = wireProviderProfile({ id: "p", providerPreset: "openrouter", defaultModel: "model" });

for (const locale of ["en", "ru"] as const) {
  for (const viewport of [360, 390]) {
    test(`both hosts share chat facts in ${locale} at ${viewport}px`, async () => {
      browser.happyDOM.setWindowSize({ width: viewport });
      initI18n(locale);
      await i18next.changeLanguage(locale);
      useChatStore.setState({ activeChatId: brandId<ChatId>("chat-1") });
      useSnapshotStore.setState({ activeChat: wireChat(), activeBranch: wireBranch() });
      useProviderDataStore.getState().setProfiles([profile]);
      useQuotaStore.setState({ entries: { p: { status: "success", capability, config, snapshot, lastError: null, loadError: null, updatedAt: null } } });
      globalThis.fetch = testFetch((input) => {
        const path = String(input);
        if (path.includes("quota-capability")) return Promise.resolve(Response.json(capability));
        if (path.includes("/chats/")) return Promise.resolve(Response.json({ ...chat, chatId: "chat-1", branchId: "b1" }));
        return Promise.resolve(Response.json({ providerProfileId: "p", config, snapshot, lastError: null }));
      });
      const wrap = (child: React.ReactNode) => <LocaleProvider initialLocale={locale}><TooltipProvider>{child}</TooltipProvider></LocaleProvider>;
      const desktop = render(wrap(<QuotaIndicator providerProfileId="p" />));
      fireEvent.click(desktop.getByRole("button"));
      const actual = await desktop.findByText("actual");
      const desktopText = actual.parentElement?.parentElement?.textContent;
      expect(desktopText).toBeTruthy();
      desktop.unmount();
      const mobile = render(wrap(<MobileModelSheet open onClose={() => undefined} providerProfile={profile} activeModelId="model" favoriteModels={[]} onSelectModel={() => undefined} context={{ permanent: 0, history: 0, inputTokens: 0, maxTokens: 0, availableBudget: 0, tokenState: "ok", permanentItems: [] }} />));
      const mobileActual = await mobile.findByText("actual");
      expect(mobileActual.parentElement?.parentElement?.textContent).toBe(desktopText);
      expect(desktopText).toContain(RESOURCES[locale].translation.quota_chat_total);
      expect(desktopText).toContain(locale === "ru" ? "<$0,0001" : "<$0.0001");
    });
  }
}

// The learned cache window (implicit-cache report step 5) in the same "Cache lifetime" row of
// both hosts, with strings read from the locale resources and rendered through real i18next.

const windowProfile = wireProviderProfile({
  id: "p", providerPreset: "openrouter", defaultModel: "model",
  openRouterModelPreferences: { model: { routeTag: "route" } },
});
function learnedWindow(over: Partial<CacheWindow> = {}): CacheWindow {
  return {
    providerProfileId: "p", model: "model", routeTag: "route",
    windowMs: 300_000, hitRatePercent: 90, sampleCount: 20,
    lastHitCompletedAt: new Date(Date.now() - 20_000).toISOString(), collecting: false,
    ...over,
  };
}
const estimateProvenance = { requestId: "r", sentAt: "2026-01-01T00:00:00.000Z", providerProfileId: "p", branchId: "b1", model: "model", routeTag: "route", policy: "claude" as const, ttl: "5m" as const };

async function mountBothHosts(locale: "en" | "ru", viewport: number, record: Record<string, unknown>) {
  browser.happyDOM.setWindowSize({ width: viewport });
  initI18n(locale);
  await i18next.changeLanguage(locale);
  useChatStore.setState({ activeChatId: brandId<ChatId>("chat-1") });
  useSnapshotStore.setState({ activeChat: wireChat(), activeBranch: wireBranch() });
  useProviderDataStore.getState().setProfiles([windowProfile]);
  useQuotaStore.setState({ entries: { p: { status: "success", capability, config, snapshot, lastError: null, loadError: null, updatedAt: null } } });
  globalThis.fetch = testFetch((input) => {
    const path = String(input);
    if (path.includes("quota-capability")) return Promise.resolve(Response.json(capability));
    if (path.includes("/chats/")) return Promise.resolve(Response.json({ ...chat, chatId: "chat-1", branchId: "b1", ...record }));
    return Promise.resolve(Response.json({ providerProfileId: "p", config, snapshot, lastError: null }));
  });
  const wrap = (child: React.ReactNode) => <LocaleProvider initialLocale={locale}><TooltipProvider>{child}</TooltipProvider></LocaleProvider>;
  const desktop = render(wrap(<QuotaIndicator providerProfileId="p" />));
  fireEvent.click(desktop.getByRole("button"));
  await desktop.findByText("actual");
  const mobile = render(wrap(<MobileModelSheet open onClose={() => undefined} providerProfile={windowProfile} activeModelId="model" favoriteModels={[]} onSelectModel={() => undefined} context={{ permanent: 0, history: 0, inputTokens: 0, maxTokens: 0, availableBudget: 0, tokenState: "ok", permanentItems: [] }} />));
  await mobile.findByText("actual");
  return { desktop, mobile };
}

/** Opens the "Cache lifetime" label's tooltip and reads its rendered content (the arrow adds no text). */
async function openTooltip(host: { getByText: (text: string) => HTMLElement; findByRole: (role: string) => Promise<HTMLElement> }, labelText: string): Promise<string | null> {
  fireEvent.pointerMove(host.getByText(labelText), { pointerType: "mouse" });
  return (await host.findByRole("tooltip")).textContent;
}

for (const locale of ["en", "ru"] as const) {
  for (const viewport of [360, 390]) {
    test(`learned window in the existing row on both hosts in ${locale} at ${viewport}px`, async () => {
      const { desktop, mobile } = await mountBothHosts(locale, viewport, { cacheWindow: learnedWindow() });
      const label = RESOURCES[locale].translation.quota_chat_cache_time;
      const desktopValue = desktop.getByText(label).nextElementSibling;
      expect(desktopValue?.textContent).toBe(i18next.t("quota_chat_cache_minutes", { count: 5 }));
      expect(desktopValue?.getAttribute("data-state")).toBe("running");
      const mobileValue = mobile.getByText(label).nextElementSibling;
      expect(mobileValue?.textContent).toBe(i18next.t("quota_chat_cache_minutes", { count: 5 }));
      // The tooltip names what the figure rests on — count and pooled rate, whole.
      const desktopTooltip = await openTooltip(desktop, label);
      expect(desktopTooltip).toBe(i18next.t("quota_chat_cache_hint_learned", { count: 20, percent: 90 }));
      const mobileTooltip = await openTooltip(mobile, label);
      expect(mobileTooltip).toBe(i18next.t("quota_chat_cache_hint_learned", { count: 20, percent: 90 }));
    });
    test(`past the learned window both hosts show Unknown, never May have expired, in ${locale} at ${viewport}px`, async () => {
      const { desktop, mobile } = await mountBothHosts(locale, viewport, {
        cacheWindow: learnedWindow({ windowMs: 60_000, lastHitCompletedAt: new Date(Date.now() - 90_000).toISOString() }),
      });
      const label = RESOURCES[locale].translation.quota_chat_cache_time;
      const desktopValue = desktop.getByText(label).nextElementSibling;
      expect(desktopValue?.textContent).toBe(RESOURCES[locale].translation.quota_chat_cache_unknown);
      expect(desktopValue?.getAttribute("data-state")).toBe("unknown");
      expect(desktopValue?.textContent).not.toBe(RESOURCES[locale].translation.quota_chat_cache_expired);
      const mobileValue = mobile.getByText(label).nextElementSibling;
      expect(mobileValue?.textContent).toBe(RESOURCES[locale].translation.quota_chat_cache_unknown);
    });
    test(`a collecting window shows Unknown with the learning tooltip on both hosts in ${locale} at ${viewport}px`, async () => {
      const { desktop, mobile } = await mountBothHosts(locale, viewport, {
        cacheWindow: learnedWindow({ collecting: true, windowMs: 0, hitRatePercent: 0, sampleCount: 7 }),
      });
      const label = RESOURCES[locale].translation.quota_chat_cache_time;
      const desktopValue = desktop.getByText(label).nextElementSibling;
      expect(desktopValue?.textContent).toBe(RESOURCES[locale].translation.quota_chat_cache_unknown);
      const desktopTooltip = await openTooltip(desktop, label);
      expect(desktopTooltip).toBe(i18next.t("quota_chat_cache_hint_learning", { count: 7 }));
      const mobileValue = mobile.getByText(label).nextElementSibling;
      expect(mobileValue?.textContent).toBe(RESOURCES[locale].translation.quota_chat_cache_unknown);
      const mobileTooltip = await openTooltip(mobile, label);
      expect(mobileTooltip).toBe(i18next.t("quota_chat_cache_hint_learning", { count: 7 }));
    });
    test(`the evidence-backed estimate shows alone when both exist on both hosts in ${locale} at ${viewport}px`, async () => {
      const { desktop, mobile } = await mountBothHosts(locale, viewport, {
        cacheEstimate: { state: "warm", warmUntil: new Date(Date.now() + 178_000).toISOString(), provenance: estimateProvenance },
        cacheWindow: learnedWindow(),
      });
      const label = RESOURCES[locale].translation.quota_chat_cache_time;
      const desktopValue = desktop.getByText(label).nextElementSibling;
      expect(desktopValue?.textContent).toBe(i18next.t("quota_chat_cache_minutes", { count: 3 }));
      expect(desktopValue?.getAttribute("data-state")).toBe("running");
      const desktopTooltip = await openTooltip(desktop, label);
      expect(desktopTooltip).toBe(RESOURCES[locale].translation.quota_chat_cache_hint);
      const mobileValue = mobile.getByText(label).nextElementSibling;
      expect(mobileValue?.textContent).toBe(i18next.t("quota_chat_cache_minutes", { count: 3 }));
    });
  }
}

// The owner reads the Russian: both new tooltip strings render whole at the narrowest viewport,
// and the tooltip's own chrome wraps instead of truncating (AD-022 — authored copy is never cut).
describe("russian layout pin for the learned tooltips", () => {
  test("both new tooltips render their full Russian strings, untruncated, at 360px", async () => {
    const label = RESOURCES.ru.translation.quota_chat_cache_time;
    const collecting = await mountBothHosts("ru", 360, {
      cacheWindow: learnedWindow({ collecting: true, windowMs: 0, hitRatePercent: 0, sampleCount: 7 }),
    });
    const learning = await openTooltip(collecting.desktop, label);
    expect(learning).toBe(i18next.t("quota_chat_cache_hint_learning", { count: 7 }));
    const learningElement = await collecting.desktop.findByRole("tooltip");
    expect(learningElement.className).toContain("whitespace-normal");
    expect(learningElement.className).not.toContain("truncate");
    expect(learningElement.className).not.toContain("text-ellipsis");
    collecting.desktop.unmount();
    collecting.mobile.unmount();
    // The supported window's tooltip: the learned string, same chrome.
    const supported = await mountBothHosts("ru", 360, { cacheWindow: learnedWindow() });
    const learned = await openTooltip(supported.desktop, label);
    expect(learned).toBe(i18next.t("quota_chat_cache_hint_learned", { count: 20, percent: 90 }));
    const learnedElement = await supported.desktop.findByRole("tooltip");
    expect(learnedElement.className).toContain("whitespace-normal");
    expect(learnedElement.className).not.toContain("truncate");
  });
});
