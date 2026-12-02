import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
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
const { ProviderModal } = await import("../modals/ProviderModal.js");
const { AgentTurnErrorCard } = await import("../shared/agent-shell/AgentTurnErrorCard.js");
const { useModalStore } = await import("../../stores/modal-store.js");
const { MobileModelSheet } = await import("./mobile-model-sheet.js");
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
  useProviderDataStore.setState(originalProviders, true);
  useQuotaStore.setState(originalQuotas, true);
  useModalStore.setState(originalModals, true);
  browser.happyDOM.setWindowSize({ width: originalWidth });
}
beforeEach(restore);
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
    return Promise.reject(new Error(`Unexpected plan surface request: ${operation}`));
  });
  return { status, requests };
};

const binding = { kind: "helper", linkId: "current_link" } as const;
const profile = wireProviderProfile({ id: "effective_plan", name: "Exact plan profile", providerPreset: "openai", defaultModel: "effective-model", authorization: {
  authKind: "chatgpt_plan", planBinding: binding, displayLabel: "Exact helper", readiness: "ready",
} });
const failure = { category: "plan_helper_unavailable", planTarget: { profileId: profile.id, binding } } as const;

function FailedPlanTurn() {
  return <AgentTurnErrorCard failure={failure} onRetry={() => { throw new Error("Unexpected turn replay"); }} />;
}

function RecoveryFixture() {
  const profiles = useProviderDataStore((state) => state.profiles);
  return <TooltipProvider>
    <FailedPlanTurn />
    <ProviderModal providerProfiles={profiles} activeProviderProfileId="active_key"
      onCreateProfile={unexpectedWrite} onDuplicateProfile={unexpectedWrite} onDeleteProfile={unexpectedWrite} onActivateProfile={unexpectedWrite}
      onSaveProfile={unexpectedWrite} onTestDraft={unexpectedWrite} onTestProfile={unexpectedWrite} onTestChat={unexpectedWrite}
      onFetchModels={unexpectedWrite} onFetchModelsForProfile={unexpectedWrite} favoriteModelsByProfile={{}}
      onToggleFavoriteModel={unexpectedWrite} onRefreshProfiles={unexpectedWrite} proxies={[]} defaultProxyId={null} onSetDefaultProxy={unexpectedWrite} />
  </TooltipProvider>;
}

async function unexpectedWrite(): Promise<never> { throw new Error("Unexpected provider mutation or probe"); }

for (const width of [1280, 320]) {
  test(`a failed plan turn opens the exact profile's authorization without launching or binding anything at width ${width}`, async () => {
    browser.happyDOM.setWindowSize({ width });
    const { requests } = prepare(true);
    const active = wireProviderProfile({ id: "active_key", name: "RP key", isActive: true, authorization: { authKind: "api_key" } });
    useProviderDataStore.getState().setProfiles([active, profile]);
    const view = render(<RecoveryFixture />);
    const sourceAction = await view.findByRole("button", { name: "provider_helper_reconnect" });
    fireEvent.click(sourceAction);
    const form = await view.findByDisplayValue("Exact plan profile");
    const dialog = form.closest<HTMLElement>('[role="dialog"]');
    if (!dialog) throw new Error("Expected the exact profile's editor in a dialog");
    const editor = within(dialog);
    expect(editor.queryByDisplayValue("RP key")).toBeNull();
    expect(await editor.findByRole("button", { name: "provider_helper_reconnect" })).toBeDefined();
    expect(useModalStore.getState().providerPlanRecoveryTarget).toEqual(failure.planTarget);
    expect(requests.every((request) => request.startsWith("GET "))).toBe(true);
    expect(useProviderDataStore.getState().profiles).toEqual([active, profile]);
  });
}

test("a stale recovery action cannot open a profile rebound to a different helper", async () => {
  const { requests } = prepare();
  useProviderDataStore.getState().setProfiles([profile]);
  const view = render(<FailedPlanTurn />);
  const action = await view.findByRole("button", { name: "provider_helper_reconnect" });
  act(() => useProviderDataStore.getState().setProfiles([wireProviderProfile({ ...profile, authorization: {
    authKind: "chatgpt_plan", planBinding: { kind: "helper", linkId: "other_link" }, displayLabel: "Other helper", readiness: "ready",
  } })]));
  fireEvent.click(action);
  expect(useModalStore.getState().isProviderModalOpen).toBe(false);
  expect(requests).toEqual([]);
});

test("RP phone model sheet keeps context and favorites without a persistent plan row or quota fetch", async () => {
  browser.happyDOM.setWindowSize({ width: 320 });
  const { status, requests } = prepare();
  const onSelectModel = mock(() => undefined);
  const view = render(<TooltipProvider><MobileModelSheet open onClose={() => undefined} providerProfile={profile} activeModelId={profile.defaultModel}
    favoriteModels={[]} onSelectModel={onSelectModel} context={{ permanent: 2, history: 3, inputTokens: 1, availableBudget: 12, maxTokens: 0, tokenState: "ok", permanentItems: [] }} /></TooltipProvider>);
  const sheet = within(await view.findByRole("dialog", { name: "model_label" }));
  expect(sheet.queryByText("provider_plan_helper_offline")).toBeNull();
  expect(sheet.queryByRole("button", { name: "provider_helper_reconnect" })).toBeNull();
  act(() => useProviderDataStore.getState().setOAuthStatus({
    ...status, links: status.links.map((link) => link.linkId === "current_link" ? { ...link, readiness: "ready" } : link),
  }));
  expect(sheet.queryByText("provider_plan_using")).toBeNull();
  expect(sheet.queryByRole("link", { name: "provider_plan_manage_usage" })).toBeNull();
  expect(sheet.queryByText("quota_section")).toBeNull();
  const context = sheet.getByRole("button", { name: /context_label/ });
  expect(context.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(context);
  expect(context.getAttribute("aria-expanded")).toBe("true");
  expect(sheet.getByText("no_starred_models")).toBeDefined();
  expect(requests).toEqual([]);
  expect(onSelectModel).not.toHaveBeenCalled();
});
