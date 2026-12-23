/**
 * The open block re-reads its state when its profile is saved (the Warm now acceptance batch):
 * a host of the block — the mobile Model sheet, the desktop Quota popover — stays mounted while
 * the user saves the provider profile under it, and a save that moves none of the chat quota
 * scope's five parts (chat, branch, profile, model, route) re-reads nothing by itself, so the
 * block kept the pre-save answer (the key sentence) until the host was closed and opened again.
 * Boundary: `ChatQuotaDetailsForProfile` directly — the exact block both hosts mount — over the
 * shared `chatQuotaModel` and the provider data store. Pinned here: a save hands out a NEW
 * profile record (the store replaces its whole `profiles` array), exactly one new chat quota
 * read follows the save, and the server's fresh answer replaces the stale one; a mount alone
 * issues no extra read beyond `useChatQuotaModel`'s own. Render path: parked fetch promises, no
 * timers, no network.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { PROVIDER_QUOTA_KIND, brandId, type ChatId } from "@vibe-tavern/domain";
import type { ChatOpenRouterManualWarmIntent } from "@vibe-tavern/api-contracts";
import type { ProviderProfileRecord } from "../../api/types.js";
import { testFetch } from "@vibe-tavern/test-fetch";
import { wireBranch, wireChat, wireProviderProfile } from "../../../test/wire-fixtures.js";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";

useDomEnv();
installI18nContextSeam({});

const { act, cleanup, render } = await import("@testing-library/react");
const { TooltipProvider } = await import("../shared/Tooltip.js");
const { ChatQuotaDetailsForProfile } = await import("./chat-quota-details.js");
const { i18next } = await import("../../i18n/i18n.js");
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
const originalLanguage = i18next.language;

function restore() {
  cleanup();
  chatQuotaModel.clear();
  globalThis.fetch = originalFetch;
  useQuotaStore.setState(quotaState, true);
  useChatStore.setState(chatState, true);
  useSnapshotStore.setState(snapshotState, true);
  useProviderDataStore.setState(providerState, true);
}
beforeEach(restore);
afterAll(async () => {
  restore();
  if (i18next.isInitialized) await i18next.changeLanguage(originalLanguage || "en");
});

const config = { kind: PROVIDER_QUOTA_KIND.windowed, displayEnabled: true, lowQuotaEnabled: false, lowQuotaRemainingPercent: 10, resetNotifyEnabled: false, pollIntervalMinutes: 5 } as const;
const capability = { providerProfileId: "p", kind: PROVIDER_QUOTA_KIND.windowed, capabilityId: "openrouter", capabilityVersion: 1, pollIntervalMs: 300000, reason: null } as const;
const snapshotRecord = { kind: PROVIDER_QUOTA_KIND.windowed, providerProfileId: "p", capabilityId: "openrouter", capabilityVersion: 1, observedAt: "2026-01-01T00:00:00.000Z", windows: [] } as const;
const totals = { requestCount: 0, knownCount: 0, unknownCount: 0, knownCostUsd: "0" };

const intent: ChatOpenRouterManualWarmIntent = { actionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", requestId: "m1", branchId: "b1", profileId: "p", model: "model", route: "anthropic" };

/** The profile as it is before the save: a valid official OpenRouter route whose API key is
 * not stored yet — the server answers the warm with `unsupported-profile`. */
function profileWithoutKey(): ProviderProfileRecord {
  return wireProviderProfile({
    id: "p",
    providerPreset: "openrouter",
    defaultModel: "model",
    endpoint: "https://openrouter.ai/api/v1",
    openRouterModelPreferences: { model: { routeTag: "anthropic", warmingEnabled: false } },
    hasStoredApiKey: false,
  });
}

function chatRecord(manualWarm: Record<string, unknown>) {
  return { chatId: "chat-1", branchId: "b1", totals, manualWarm };
}

test("a profile save under the open block re-reads the chat quota once and shows the fresh state", async () => {
  const profile = profileWithoutKey();
  useChatStore.setState({ activeChatId: brandId<ChatId>("chat-1") });
  useSnapshotStore.setState({ activeChat: wireChat(), activeBranch: wireBranch() });
  useProviderDataStore.getState().setProfiles([profile]);
  useQuotaStore.setState({ entries: { p: { status: "success", capability, config, snapshot: snapshotRecord, lastError: null, loadError: null, updatedAt: null } } });
  const chatGets: Array<(response: Response) => void> = [];
  globalThis.fetch = testFetch((input) => {
    const path = String(input);
    if (path.includes("/chats/") && path.includes("/quota")) {
      const get = Promise.withResolvers<Response>();
      chatGets.push(get.resolve);
      return get.promise;
    }
    if (path.includes("quota-capability")) return Promise.resolve(Response.json(capability));
    if (path.includes("/providers/")) return Promise.resolve(Response.json({ providerProfileId: "p", config, snapshot: snapshotRecord, lastError: null }));
    return Promise.resolve(Response.json({}));
  });
  const view = render(<TooltipProvider><ChatQuotaDetailsForProfile providerProfileId="p" /></TooltipProvider>);
  // The mount alone issues exactly one chat quota read — `useChatQuotaModel`'s own — and no
  // extra one beyond it.
  expect(chatGets).toHaveLength(1);
  await act(async () => chatGets.shift()!(Response.json(chatRecord({ status: "unavailable", reason: "unsupported-profile" }))));
  expect(chatGets).toHaveLength(0);
  expect(view.getByText("quota_chat_warm_unavailable_unsupported_profile")).toBeTruthy();
  expect(view.getByRole("button", { name: "quota_chat_warm_now" }).hasAttribute("disabled")).toBe(true);
  // The save hands out a NEW profile record: the store replaces its whole `profiles` array, so
  // the selector's `find` returns a different object even though every scope part is the same.
  const saved: ProviderProfileRecord = { ...profile, hasStoredApiKey: true, updatedAt: "2026-01-02T00:00:00.000Z" };
  const before = useProviderDataStore.getState().profiles.find((item) => item.id === "p");
  await act(async () => useProviderDataStore.getState().setProfiles([saved]));
  const after = useProviderDataStore.getState().profiles.find((item) => item.id === "p");
  expect(after).not.toBe(before);
  expect(after?.hasStoredApiKey).toBe(true);
  // The save moved none of the scope's five parts, so the new read is the re-read effect's —
  // exactly one new chat quota GET follows.
  expect(chatGets).toHaveLength(1);
  await act(async () => chatGets.shift()!(Response.json(chatRecord({ status: "ready", intent }))));
  // The server's fresh answer replaced the stale one: the key sentence is gone and the button
  // is live, with no further read issued by the save or the settlement.
  expect(view.queryByText("quota_chat_warm_unavailable_unsupported_profile")).toBeNull();
  expect(view.getByRole("button", { name: "quota_chat_warm_now" }).hasAttribute("disabled")).toBe(false);
  expect(chatGets).toHaveLength(0);
});
