/**
 * ORR-109 — the warm goes where Auto routes it. A manual warm is an ordinary
 * request under OpenRouter Auto too, so the Quota page never demands a pinned
 * route for it: under Auto (both absence shapes — a null routeTag and no
 * preference object at all) a ready state enables the Warm-now button and the
 * click posts the intent whose route is the empty string; the warm block shows
 * no route line; the automatic warming's toggle keeps its own route sentence;
 * a pinned route behaves exactly as before.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { PROVIDER_QUOTA_KIND, brandId, type ChatId } from "@vibe-tavern/domain";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { wireBranch, wireChat, wireProviderProfile } from "../../../test/wire-fixtures.js";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";
import type { ProviderProfileRecord } from "../../api/types.js";
import type { ChatOpenRouterManualWarmIntent, ChatOpenRouterManualWarmState } from "@vibe-tavern/api-contracts";

useDomEnv();
installI18nContextSeam();

const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { QuotaIndicator } = await import("./QuotaIndicator.js");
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
}

/** The empty route is Auto (ORR-109): the server mints the intent with `route: ""`. */
function autoIntent(actionId: string): ChatOpenRouterManualWarmIntent {
  return { actionId, requestId: "foreground-request", branchId: "b1", profileId: "p", model: "model", route: "" };
}

function fixture(preferences: ProviderProfileRecord["openRouterModelPreferences"], state: ChatOpenRouterManualWarmState) {
  const profile = wireProviderProfile({ id: "p", providerPreset: "openrouter", defaultModel: "model",
    openRouterModelPreferences: preferences });
  profile.endpoint = "https://openrouter.ai/api/v1";
  seedStores(profile);
  const posted: unknown[] = [];
  const posts: ReturnType<typeof Promise.withResolvers<Response>>[] = [];
  let manualWarm = state;
  globalThis.fetch = testFetch((input, init) => {
    const path = String(input);
    if (path.includes("quota-capability")) return Promise.resolve(Response.json(capability));
    if (path.endsWith("/warming-once")) {
      posted.push({ method: init?.method, body: JSON.parse(String(init?.body)) });
      const post = Promise.withResolvers<Response>();
      posts.push(post);
      return post.promise;
    }
    if (path.includes("/chats/") && path.includes("/quota")) return Promise.resolve(Response.json({ ...chat, manualWarm }));
    return Promise.resolve(Response.json({ providerProfileId: "p", config, snapshot, lastError: null }));
  });
  const view = render(<TooltipProvider><QuotaIndicator providerProfileId="p" /></TooltipProvider>);
  fireEvent.click(view.getByRole("button"));
  return { view, posted, posts,
    update: async (next: ChatOpenRouterManualWarmState) => {
      manualWarm = next;
      await act(() => chatQuotaModel.invalidate("chat-1"));
    } };
}

describe("The warm button under Auto", () => {
  test.each([
    { name: "a null routeTag", preferences: { model: { routeTag: null } } },
    { name: "no preference object", preferences: undefined },
  ] as const)("a ready state enables the button and the click posts the empty route: $name", async ({ preferences }) => {
    const intent = autoIntent(`auto-${preferences === undefined ? "no-shape" : "null-tag"}`);
    const h = fixture(preferences, { status: "ready", intent });
    const button = await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    // The warm block carries no route line: the empty route is not a missing one.
    expect(h.view.queryByText("quota_chat_warming_needs_route")).toBeNull();
    fireEvent.click(button);
    expect(h.posted).toEqual([{ method: "POST", body: intent }]);
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intent.actionId }, { status: 202 })));
  });

  test("the automatic warming's toggle keeps its own route sentence beside an enabled Auto warm", async () => {
    const intent = autoIntent("auto-with-toggle");
    const h = fixture({ model: { routeTag: null, warmingEnabled: true, warmingLimitMinutes: "30", warmingCaps: { usd: null, attempts: null } } },
      { status: "ready", intent });
    const button = await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    // The sentence lives on the automatic warming's toggle alone — the manual warm stays enabled
    // under Auto in the same document.
    expect(h.view.getByText("quota_chat_warming_needs_route")).toBeTruthy();
    fireEvent.click(button);
    expect(h.posted).toEqual([{ method: "POST", body: intent }]);
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intent.actionId }, { status: 202 })));
  });

  test("a pinned route behaves as before: the click posts the pinned tag", async () => {
    const intent: ChatOpenRouterManualWarmIntent = { actionId: "pinned-action", requestId: "foreground-request", branchId: "b1",
      profileId: "p", model: "model", route: "anthropic" };
    const h = fixture({ model: { routeTag: "anthropic" } }, { status: "ready", intent });
    const button = await h.view.findByRole("button", { name: "quota_chat_warm_now" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    expect(h.view.queryByText("quota_chat_warming_needs_route")).toBeNull();
    fireEvent.click(button);
    expect(h.posted).toEqual([{ method: "POST", body: intent }]);
    await act(async () => h.posts[0]!.resolve(Response.json({ actionId: intent.actionId }, { status: 202 })));
  });
});
