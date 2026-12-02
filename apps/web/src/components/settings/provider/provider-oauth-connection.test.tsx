import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = window.location.href;
browser.happyDOM.setURL("http://localhost");
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { ProviderOAuthConnection } = await import("./provider-oauth-connection.js");
const { useProviderDataStore } = await import("../../../stores/provider-data-store.js");
const originalFetch = globalThis.fetch;
const originalOpen = window.open;
const originalStore = useProviderDataStore.getState();
function restore() {
  cleanup();
  globalThis.fetch = originalFetch;
  window.open = originalOpen;
  useProviderDataStore.setState(originalStore);
}
afterEach(restore);
afterAll(() => { restore(); browser.happyDOM.setURL(originalUrl); });

const account = { accountId: "fixture_account", email: "owner@example.test", displayLabel: "Personal", readiness: "ready", welcomeAcknowledged: false, backgroundConsent: false };
const overview = (localAdmin: boolean) => ({ capabilities: { directSignIn: true, localHelper: true, headlessPairing: false }, localAdmin, accounts: [account], links: [] });

const common = { scope: "editor", onAuthKindChange: mock(() => undefined), onBindingChange: mock(() => undefined) };

test("shows an actual branded sign-in and privacy disclosure before the first provider navigation", async () => {
  const transport = mock((input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/status") && !path.includes("/login/")) return Response.json(overview(true));
    if (path.endsWith("/login")) return Response.json({ flowId: "ui_flow", launchPath: "/api/providers/oauth/openai/login/ui_flow/launch", expiresAt: new Date(Date.now() + 60_000).toISOString() });
    if (path.endsWith("/cancel")) return Response.json({ flowId: "ui_flow", status: "cancelled" });
    return Response.json({ flowId: "ui_flow", status: "waiting" });
  });
  globalThis.fetch = testFetch(transport);
  const open = mock(() => null);
  window.open = open;
  const view = render(<ProviderOAuthConnection {...common} authKind="chatgpt_plan" binding={null} />);
  const start = await view.findByRole("button", { name: "provider_plan_continue" });
  expect(start.hasAttribute("data-oai-siwc-button")).toBe(true);
  expect(view.getByText("provider_plan_disclosure")).toBeDefined();
  expect(view.getByRole("link", { name: "provider_plan_terms" }).getAttribute("href")).toContain("openai.com/policies/");
  expect(open).not.toHaveBeenCalled();
  expect(transport).toHaveBeenCalledTimes(1);
  fireEvent.click(start);
  const fallback = await view.findByRole("link", { name: "provider_plan_open_browser" });
  expect(fallback.getAttribute("rel")).toBe("noopener noreferrer");
  expect(fallback.getAttribute("href")).toEndWith("/login/ui_flow/launch");
  fireEvent.click(view.getByRole("button", { name: "cancel" }));
  expect(await view.findByText("provider_plan_cancelled")).toBeDefined();
  expect(common.onBindingChange).not.toHaveBeenCalled();
});

test("shows the exact saved account on a remote page but no direct browser launch", async () => {
  globalThis.fetch = testFetch(() => Response.json(overview(false)));
  const open = mock(() => null);
  window.open = open;
  const view = render(<ProviderOAuthConnection {...common} authKind="chatgpt_plan" binding={{ kind: "local", accountId: account.accountId }} />);
  expect(await view.findByText("provider_plan_local_only")).toBeDefined();
  expect(view.getByText("provider_plan_connected")).toBeDefined();
  expect(view.getByText(account.email)).toBeDefined();
  expect(view.queryByRole("button", { name: "provider_plan_continue" })).toBeNull();
  expect(open).not.toHaveBeenCalled();
});
