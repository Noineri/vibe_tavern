import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { ProviderOAuthStatus } from "@vibe-tavern/api-contracts";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { useDomEnv } from "../../../test/dom-env.js";
import { wireProviderProfile } from "../../../test/wire-fixtures.js";

useDomEnv({ failOnNetwork: true });
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = window.location.href;
const originalWidth = window.innerWidth;
browser.happyDOM.setURL("http://localhost");
const { act, cleanup, fireEvent, render, within } = await import("@testing-library/react");
const { useState } = await import("react");
const { ProviderModal } = await import("../modals/ProviderModal.js");
const { useModalStore } = await import("../../stores/modal-store.js");
const { MobileModelSheet } = await import("./mobile-model-sheet.js");
const { PlanUsageStatus } = await import("./plan-usage-status.js");
const { TooltipProvider } = await import("../shared/Tooltip.js");
const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
const { useQuotaStore } = await import("../../stores/quota-store.js");
const originalFetch = globalThis.fetch;
const originalProviders = useProviderDataStore.getState();
const originalQuotas = useQuotaStore.getState();
const originalModals = useModalStore.getState();
function restore() {
  cleanup();
  globalThis.fetch = originalFetch;
  useProviderDataStore.setState(originalProviders);
  useQuotaStore.setState(originalQuotas);
  useModalStore.setState(originalModals);
  browser.happyDOM.setWindowSize({ width: originalWidth });
}
afterEach(restore);
afterAll(() => { restore(); browser.happyDOM.setURL(originalUrl); });

const prepare = (editor = false) => {
  const requests: string[] = [];
  const status: ProviderOAuthStatus = {
    localAdmin: true,
    capabilities: { directSignIn: false, localHelper: false, headlessPairing: true },
    accounts: [{ accountId: "other", displayLabel: "Other account", email: null, readiness: "ready", backgroundConsent: false, welcomeAcknowledged: true }],
    links: [
      { linkId: "current_link", displayLabel: "Exact helper", readiness: "helper_offline", backgroundConsent: false },
      { linkId: "other_link", displayLabel: "Other helper", readiness: "ready", backgroundConsent: false },
    ],
  };
  useProviderDataStore.getState().setOAuthStatus(null);
  globalThis.fetch = testFetch((input, init) => {
    const request = input instanceof Request ? input : undefined;
    const path = new URL(request?.url ?? String(input)).pathname;
    const method = init?.method ?? request?.method ?? "GET";
    const operation = `${method} ${path}`;
    requests.push(operation);
    if (operation === "GET /api/providers/oauth/openai/status") return Promise.resolve(Response.json(status));
    if (editor && (operation === "GET /api/providers" || /^GET \/api\/(tts|stt|image-gen)\/profiles\/all$/.test(operation))) {
      return Promise.resolve(Response.json([]));
    }
    return Promise.reject(new Error(`Unexpected usage request: ${operation}`));
  });
  return { status, requests };
};

const profile = wireProviderProfile({ id: "effective_plan", name: "Exact plan profile", providerPreset: "openai", defaultModel: "effective-model", authorization: {
  authKind: "chatgpt_plan", planBinding: { kind: "helper", linkId: "current_link" }, displayLabel: "Exact helper", readiness: "ready",
} });

const usageHref = "https://chatgpt.com/settings/usage";

function RecoveryFixture({ phone }: { phone: boolean }) {
  const profiles = useProviderDataStore((state) => state.profiles);
  const [sheetOpen, setSheetOpen] = useState(true);
  return <TooltipProvider>
    {phone
      ? <MobileModelSheet open={sheetOpen} onClose={() => setSheetOpen(false)} providerProfile={profile} activeModelId={profile.defaultModel}
          favoriteModels={[]} onSelectModel={() => { throw new Error("Unexpected model selection"); }}
          context={{ permanent: 2, history: 3, inputTokens: 1, availableBudget: 12, maxTokens: 0, tokenState: "ok", permanentItems: [] }} />
      : <PlanUsageStatus profile={profile} modelId={profile.defaultModel} />}
    <ProviderModal providerProfiles={profiles} activeProviderProfileId="active_key"
      onCreateProfile={unexpectedWrite} onDuplicateProfile={unexpectedWrite} onDeleteProfile={unexpectedWrite} onActivateProfile={unexpectedWrite}
      onSaveProfile={unexpectedWrite} onTestDraft={unexpectedWrite} onTestProfile={unexpectedWrite} onTestChat={unexpectedWrite}
      onFetchModels={unexpectedWrite} onFetchModelsForProfile={unexpectedWrite} favoriteModelsByProfile={{}}
      onToggleFavoriteModel={unexpectedWrite} onRefreshProfiles={unexpectedWrite} proxies={[]} defaultProxyId={null} onSetDefaultProxy={unexpectedWrite} />
  </TooltipProvider>;
}

async function unexpectedWrite(): Promise<never> { throw new Error("Unexpected provider mutation or probe"); }

for (const width of [1280, 320]) {
  test(`recovery opens the independent profile's authorization without launching or binding anything at width ${width}`, async () => {
    browser.happyDOM.setWindowSize({ width });
    const { requests } = prepare(true);
    const active = wireProviderProfile({ id: "active_key", name: "RP key", isActive: true, authorization: { authKind: "api_key" } });
    useProviderDataStore.getState().setProfiles([active, profile]);
    const view = render(<RecoveryFixture phone={width === 320} />);
    const sourceAction = await view.findByRole("button", { name: "provider_helper_reconnect" });
    fireEvent.click(sourceAction);
    const form = await view.findByDisplayValue("Exact plan profile");
    expect(form).toBeDefined();
    expect(view.queryByDisplayValue("RP key")).toBeNull();
    expect(await view.findByRole("button", { name: "provider_helper_reconnect" })).toBeDefined();
    expect(view.queryByRole("dialog", { name: "model_label" })).toBeNull();
    expect(requests.every((request) => request.startsWith("GET "))).toBe(true);
    expect(useProviderDataStore.getState().profiles).toEqual([active, profile]);
  });
}

test("a stale recovery action cannot open a profile rebound to a different helper", async () => {
  prepare();
  useProviderDataStore.getState().setProfiles([profile]);
  const view = render(<PlanUsageStatus profile={profile} modelId={profile.defaultModel} />);
  const action = await view.findByRole("button", { name: "provider_helper_reconnect" });
  act(() => useProviderDataStore.getState().setProfiles([wireProviderProfile({ ...profile, authorization: {
    authKind: "chatgpt_plan", planBinding: { kind: "helper", linkId: "other_link" }, displayLabel: "Other helper", readiness: "ready",
  } })]));
  fireEvent.click(action);
  expect(useModalStore.getState().isProviderModalOpen).toBe(false);
});

test("the desktop status follows the selected credential and does not appear for a key or empty model", async () => {
  const { requests } = prepare();
  const local = wireProviderProfile({ id: "local_profile", defaultModel: "alpha", authorization: {
    authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: "other" }, displayLabel: "Other account", email: null, readiness: "ready",
  } });
  const view = render(<PlanUsageStatus profile={local} modelId={local.defaultModel} />);
  expect(await view.findByText("provider_plan_using")).toBeDefined();
  const link = view.getByRole("link", { name: "provider_plan_manage_usage" });
  expect(link.getAttribute("href")).toBe(usageHref);
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  view.rerender(<PlanUsageStatus profile={profile} modelId={profile.defaultModel} />);
  expect(await view.findByText("provider_plan_helper_offline")).toBeDefined();
  expect(view.queryByText("provider_plan_using")).toBeNull();
  view.rerender(<PlanUsageStatus profile={{ ...profile, authorization: { authKind: "api_key" } }} modelId={profile.defaultModel} />);
  expect(view.queryByRole("status")).toBeNull();
  view.rerender(<PlanUsageStatus profile={profile} modelId={null} />);
  expect(view.queryByRole("status")).toBeNull();
  expect(requests).toEqual(["GET /api/providers/oauth/openai/status", "GET /api/providers/oauth/openai/status"]);
});

test("RP phone model sheet reflects the exact helper, with no key quota requests and no automatic model switch", async () => {
  browser.happyDOM.setWindowSize({ width: 320 });
  const { status, requests } = prepare();
  const onSelectModel = mock(() => undefined);
  const view = render(<TooltipProvider><MobileModelSheet open onClose={() => undefined} providerProfile={profile} activeModelId={profile.defaultModel}
    favoriteModels={[]} onSelectModel={onSelectModel} context={{ permanent: 2, history: 3, inputTokens: 1, availableBudget: 12, maxTokens: 0, tokenState: "ok", permanentItems: [] }} /></TooltipProvider>);
  const sheet = within(await view.findByRole("dialog", { name: "model_label" }));
  expect(await sheet.findByText("provider_plan_helper_offline")).toBeDefined();
  expect(sheet.queryByText("provider_plan_using")).toBeNull();
  expect(sheet.queryByRole("link", { name: "provider_plan_manage_usage" })).toBeNull();
  expect(sheet.getByText("no_starred_models")).toBeDefined();
  status.links = status.links.map((link) => link.linkId === "current_link" ? { ...link, readiness: "ready" } : link);
  await act(async () => { fireEvent.click(sheet.getByRole("button", { name: "provider_plan_refresh_status" })); });
  expect(sheet.getByText("provider_plan_using")).toBeDefined();
  expect(sheet.getByRole("link", { name: "provider_plan_manage_usage" }).getAttribute("href")).toBe(usageHref);
  expect(requests).toEqual(["GET /api/providers/oauth/openai/status", "GET /api/providers/oauth/openai/status"]);
  expect(onSelectModel).not.toHaveBeenCalled();
});
