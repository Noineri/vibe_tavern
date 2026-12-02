import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = window.location.href;
browser.happyDOM.setURL("http://localhost");
const { cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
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

const account = { accountId: "fixture_account", email: "owner@example.test", displayLabel: "Personal", readiness: "ready" as const, welcomeAcknowledged: false, backgroundConsent: false };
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

test("confirms sign-out for the selected account and reports unconfirmed provider revocation", async () => {
  let readiness: "ready" | "needs_sign_in" = "ready";
  const writes: string[] = [];
  const peer = { ...account, accountId: "other_account", displayLabel: "Independent account" };
  globalThis.fetch = testFetch((input, init) => {
    const request = input instanceof Request ? input : undefined;
    const path = new URL(request?.url ?? String(input)).pathname;
    const method = init?.method ?? request?.method ?? "GET";
    if (method === "GET" && path.endsWith("/status")) return Response.json({ ...overview(true), accounts: [peer,
      { ...account, readiness, signOutImpact: { profiles: 2, links: 1 } },
    ] });
    if (method === "POST" && path.endsWith(`/accounts/${account.accountId}/sign-out`)) {
      writes.push(path);
      readiness = "needs_sign_in";
      return Response.json({ status: "signed_out", revocation: "unconfirmed" });
    }
    throw new Error(`Unexpected provider request: ${method} ${path}`);
  });
  const view = render(<ProviderOAuthConnection {...common} authKind="chatgpt_plan" binding={{ kind: "local", accountId: account.accountId }} />);
  const signOut = await view.findByRole("button", { name: "provider_plan_sign_out" });
  fireEvent.click(signOut);
  const dialog = await view.findByRole("dialog");
  expect(within(dialog).getByText("provider_plan_affected_profiles").nextElementSibling?.textContent).toBe("2");
  expect(within(dialog).getByText("provider_plan_affected_links").nextElementSibling?.textContent).toBe("1");
  fireEvent.click(within(dialog).getByRole("button", { name: "cancel" }));
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
  expect(writes).toEqual([]);
  fireEvent.click(signOut);
  fireEvent.click(within(await view.findByRole("dialog")).getByRole("button", { name: "provider_plan_sign_out_confirm" }));
  expect(await view.findByText("provider_plan_sign_out_unconfirmed")).toBeDefined();
  expect(view.getByRole("link", { name: "provider_plan_manage_usage" }).getAttribute("href")).toBe("https://chatgpt.com/settings/usage");
  expect(writes).toEqual([`/api/providers/oauth/openai/accounts/${account.accountId}/sign-out`]);
  expect(useProviderDataStore.getState().oauthStatus?.accounts[0]).toEqual(peer);
});

test("background permission writes the exact binding and displays a denial without enabling it", async () => {
  let accepted = false;
  let enabled = false;
  const writes: unknown[] = [];
  const binding = { kind: "local", accountId: account.accountId } as const;
  globalThis.fetch = testFetch(async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const path = new URL(request?.url ?? String(input)).pathname;
    const method = init?.method ?? request?.method ?? "GET";
    if (method === "GET" && path.endsWith("/status")) return Response.json({ ...overview(true), accounts: [{ ...account, backgroundConsent: enabled }] });
    if (method === "POST" && path.endsWith("/background-consent")) {
      writes.push(JSON.parse(request ? await request.clone().text() : String(init?.body)));
      if (!accepted) return Response.json({ error: { kind: "Conflict", message: "Fixture denied" } }, { status: 409 });
      enabled = true;
      return Response.json({ planBinding: binding, allowed: true });
    }
    throw new Error(`Unexpected provider request: ${method} ${path}`);
  });
  const view = render(<ProviderOAuthConnection {...common} authKind="chatgpt_plan" binding={binding} />);
  const toggle = await view.findByRole("switch", { name: "provider_plan_background_consent" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(toggle);
  expect(await view.findByText("provider_plan_account_action_failed")).toBeDefined();
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  accepted = true;
  await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  expect(writes).toEqual([{ planBinding: binding, allowed: true }, { planBinding: binding, allowed: true }]);
});
