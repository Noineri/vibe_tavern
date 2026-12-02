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
const { MobileModelSheet } = await import("./mobile-model-sheet.js");
const { PlanUsageStatus } = await import("./plan-usage-status.js");
const { TooltipProvider } = await import("../shared/Tooltip.js");
const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
const { useQuotaStore } = await import("../../stores/quota-store.js");
const originalFetch = globalThis.fetch;
const originalProviders = useProviderDataStore.getState();
const originalQuotas = useQuotaStore.getState();
function restore() {
  cleanup();
  globalThis.fetch = originalFetch;
  useProviderDataStore.setState(originalProviders);
  useQuotaStore.setState(originalQuotas);
  browser.happyDOM.setWindowSize({ width: originalWidth });
}
afterEach(restore);
afterAll(() => { restore(); browser.happyDOM.setURL(originalUrl); });

const prepare = () => {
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
    return Promise.reject(new Error(`Unexpected usage request: ${operation}`));
  });
  return { status, requests };
};

const profile = wireProviderProfile({ id: "effective_plan", defaultModel: "effective-model", authorization: {
  authKind: "chatgpt_plan", planBinding: { kind: "helper", linkId: "current_link" }, displayLabel: "Exact helper", readiness: "ready",
} });

const usageHref = "https://chatgpt.com/settings/usage";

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
