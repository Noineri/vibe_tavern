import { afterAll, beforeEach, describe, expect, test } from "bun:test";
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
