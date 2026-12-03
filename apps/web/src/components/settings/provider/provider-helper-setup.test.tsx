import { afterAll, afterEach, expect, test, mock } from "bun:test";
import type { ProviderOAuthStatus, SiwcHeadlessPairing } from "@vibe-tavern/api-contracts";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = window.location.href;
const originalWidth = window.innerWidth;
browser.happyDOM.setURL("http://localhost");
const { act, cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
const { ProviderOAuthConnection } = await import("./provider-oauth-connection.js");
const { useProviderDataStore } = await import("../../../stores/provider-data-store.js");
const originalFetch = globalThis.fetch;
const originalOpen = window.open;
const originalData = useProviderDataStore.getState();
function restore() {
  cleanup();
  globalThis.fetch = originalFetch;
  window.open = originalOpen;
  browser.happyDOM.setWindowSize({ width: originalWidth });
  useProviderDataStore.setState(originalData);
}
afterEach(restore);
afterAll(() => { restore(); browser.happyDOM.setURL(originalUrl); });

const linkId = "exact_link";
const accountId = "exact_account";
const instanceId = "exact_server_instance";
const code = "a1eeeeee-8ddd-42df-8aaa-a62312332142";
const peer = { linkId: "other_link", displayLabel: "Other helper", readiness: "ready" as const, backgroundConsent: false };
const account = { accountId, displayLabel: "Local account", email: null, readiness: "ready" as const, welcomeAcknowledged: false, backgroundConsent: false };
const base = { scope: "helper_editor", authKind: "chatgpt_plan" as const, onAuthKindChange: () => undefined };
const localBinding = { kind: "local", accountId } as const;
const helperBinding = { kind: "helper", linkId } as const;

function wire(status: () => ProviderOAuthStatus, mutation: (path: string, body: unknown) => Response) {
  const writes: Array<{ path: string; body: unknown }> = [];
  const open = mock(() => null);
  window.open = open;
  globalThis.fetch = testFetch(async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request?.url ?? String(input));
    const method = init?.method ?? request?.method ?? "GET";
    const suffix = url.pathname.replace(/^\/api\/providers\/oauth\/openai/, "");
    if (method === "GET" && suffix === "/status") return Response.json(status());
    if (method !== "POST" || url.search) throw new Error(`Unexpected helper request: ${method} ${url.pathname}`);
    const body: unknown = JSON.parse(request ? await request.clone().text() : String(init?.body));
    writes.push({ path: suffix, body });
    return mutation(suffix, body);
  });
  return { writes, open };
}

test.each([false, true])("headless phone preserves exact reconnect and revoke (Settings: %s)", async (settingsAppearance) => {
  browser.happyDOM.setWindowSize({ width: 320 });
  let localAdmin = false;
  let readiness: "helper_offline" | "ready" | "helper_revoked" = "helper_offline";
  let expired = true;
  const { writes, open } = wire(() => ({ localAdmin, capabilities: { directSignIn: false, localHelper: false, headlessPairing: true },
    accounts: [], links: [peer, { linkId, displayLabel: "My specific helper", readiness, backgroundConsent: false }] }), (path) => {
    if (path === `/helper/links/${linkId}/revoke`) {
      readiness = "helper_revoked";
      return Response.json({ revoked: true });
    }
    if (path !== "/helper/pairing") throw new Error(`Unexpected headless write: ${path}`);
    return Response.json({ linkId, code, expiresAt: Date.now() + (expired ? -1 : 60_000), helperPort: 23456, instanceId, displayLabel: "Testing server" } satisfies SiwcHeadlessPairing);
  });
  const onBindingChange = mock(() => undefined);
  const remote = render(<ProviderOAuthConnection {...base} settingsAppearance={settingsAppearance} binding={helperBinding} onBindingChange={onBindingChange} />);
  expect(await remote.findByText("provider_plan_helper_offline")).toBeDefined();
  expect(remote.queryByRole("button", { name: "provider_helper_reconnect" })).toBeNull();
  expect(remote.queryByRole("button", { name: "provider_helper_hosted_setup" })).toBeNull();
  expect(remote.queryByRole("button", { name: "provider_plan_continue" })).toBeNull();
  expect(writes).toEqual([]);
  remote.unmount();

  localAdmin = true;
  const view = render(<ProviderOAuthConnection {...base} settingsAppearance={settingsAppearance} binding={helperBinding} onBindingChange={onBindingChange} />);
  const openHelper = await view.findByRole("button", { name: "provider_helper_reconnect" });
  if (settingsAppearance) expect(openHelper.getAttribute("aria-expanded")).toBe("false");
  expect(view.queryByRole("button", { name: "provider_helper_issue_code" })).toBeNull();
  fireEvent.click(openHelper);
  const sheet = within(await view.findByRole(settingsAppearance ? "region" : "dialog", { name: "provider_helper_reconnect" }));
  expect(writes).toEqual([]);
  fireEvent.click(sheet.getByRole("button", { name: "provider_helper_issue_code" }));
  expect(await sheet.findByText("provider_helper_expired")).toBeDefined();
  expect(sheet.queryByText(code)).toBeNull();
  expired = false;
  fireEvent.click(sheet.getByRole("button", { name: "provider_helper_issue_code" }));
  expect(await sheet.findByText(code)).toBeDefined();
  expect(sheet.getByText("ssh -N -L 127.0.0.1:LOCAL_PORT:127.0.0.1:23456 USER@SSH_HOST")).toBeDefined();
  expect(writes).toEqual([{ path: "/helper/pairing", body: { linkId } }, { path: "/helper/pairing", body: { linkId } }]);
  readiness = "ready";
  await act(async () => { fireEvent.click(sheet.getByRole("button", { name: "provider_plan_refresh_status" })); });
  expect(await sheet.findByText("provider_plan_connected")).toBeDefined();
  expect(sheet.queryByText(code)).toBeNull();
  fireEvent.click(sheet.getByRole("button", { name: "provider_helper_disconnect" }));
  expect(writes).toHaveLength(2);
  fireEvent.click(sheet.getByRole("button", { name: "provider_helper_disconnect_confirm" }));
  expect(await sheet.findByText("provider_plan_helper_revoked")).toBeDefined();
  expect(writes[2]).toEqual({ path: `/helper/links/${linkId}/revoke`, body: {} });
  expect(useProviderDataStore.getState().oauthStatus?.links[0]).toEqual(peer);
  expect(onBindingChange).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

test.each([false, true])("local desktop helper requires exact prompt-transfer approval (Settings: %s)", async (settingsAppearance) => {
  browser.happyDOM.setWindowSize({ width: 1280 });
  let ready = false;
  const { writes, open } = wire(() => ({ localAdmin: true, capabilities: { directSignIn: true, localHelper: true, headlessPairing: false },
    accounts: [account], links: ready ? [{ linkId, displayLabel: "Private server", readiness: "ready", backgroundConsent: false }] : [] }), (path) => {
    if (path === "/helper/connect") return Response.json({ attemptId: "exact_attempt", linkId, instanceId, displayLabel: "Private server", expiresAt: Date.now() + 60_000 });
    if (path === "/helper/attempts/exact_attempt/approve") {
      ready = true;
      return Response.json({ linkId, connected: true });
    }
    throw new Error(`Unexpected local write: ${path}`);
  });
  const onBindingChange = mock(() => undefined);
  const view = render(<ProviderOAuthConnection {...base} settingsAppearance={settingsAppearance} binding={localBinding} onBindingChange={onBindingChange} />);
  const label = settingsAppearance ? "provider_helper_hosted_title" : "provider_helper_link_server";
  const opener = await view.findByRole("button", { name: label });
  if (settingsAppearance) expect(opener.getAttribute("aria-expanded")).toBe("false");
  expect(view.queryByLabelText("provider_helper_code")).toBeNull();
  fireEvent.click(opener);
  const dialog = within(await view.findByRole(settingsAppearance ? "region" : "dialog", { name: label }));
  const codeField = dialog.getByLabelText("provider_helper_code");
  const portField = dialog.getByLabelText(settingsAppearance ? "provider_helper_tunnel_port" : "provider_helper_forward_port");
  if (settingsAppearance) {
    const address = dialog.getByText("http://127.0.0.1:17887");
    expect(address.compareDocumentPosition(codeField) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(portField.getAttribute("placeholder")).toBe("17889");
    expect(dialog.getByText("ssh -N -L 127.0.0.1:17887:127.0.0.1:VT_WEB_PORT USER@SSH_HOST")).toBeDefined();
  }
  expect(writes).toEqual([]);
  fireEvent.change(codeField, { target: { value: code } });
  fireEvent.change(portField, { target: { value: "23457" } });
  fireEvent.click(dialog.getByRole("button", { name: "provider_helper_review" }));
  expect(await dialog.findByText(instanceId)).toBeDefined();
  const approve = dialog.getByRole("button", { name: "provider_helper_approve" });
  expect(approve.hasAttribute("disabled")).toBe(true);
  expect(writes).toEqual([{ path: "/helper/connect", body: { accountId, code, forwardPort: 23457 } }]);
  fireEvent.click(dialog.getByRole("switch", { name: "provider_helper_allow_transfer" }));
  fireEvent.click(approve);
  expect(await dialog.findByText("provider_plan_connected")).toBeDefined();
  expect(writes[1]).toEqual({ path: "/helper/attempts/exact_attempt/approve", body: { accountId, instanceId, allowPromptTransfer: true } });
  expect(onBindingChange).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

test.each(["cancel", "collapse", "change profile", "lose admin"] as const)("%s disposes only the pending Settings offer", async (exit) => {
  browser.happyDOM.setWindowSize({ width: 320 });
  let localAdmin = true;
  const { writes, open } = wire(() => ({ localAdmin, capabilities: { directSignIn: true, localHelper: true, headlessPairing: false },
    accounts: [account], links: [] }), (path) => {
    if (path === "/helper/connect") return Response.json({ attemptId: "exact_attempt", linkId, instanceId, displayLabel: "Private server", expiresAt: Date.now() + 60_000 });
    if (path === "/helper/attempts/exact_attempt/cancel") return Response.json({ cancelled: true });
    throw new Error(`Unexpected local write: ${path}`);
  });
  const onBindingChange = mock(() => undefined);
  const props = { ...base, settingsAppearance: true, binding: localBinding, onBindingChange };
  const view = render(<ProviderOAuthConnection {...props} />);
  const name = "provider_helper_hosted_title";
  const opener = await view.findByRole("button", { name });
  fireEvent.click(opener);
  const panel = within(await view.findByRole("region", { name }));
  fireEvent.change(panel.getByLabelText("provider_helper_code"), { target: { value: code } });
  fireEvent.change(panel.getByLabelText("provider_helper_tunnel_port"), { target: { value: "23457" } });
  fireEvent.click(panel.getByRole("button", { name: "provider_helper_review" }));
  const cancel = await panel.findByRole("button", { name: "cancel" });
  if (exit === "cancel") {
    cancel.focus();
    fireEvent.click(cancel);
  } else if (exit === "collapse") {
    fireEvent.click(opener);
  } else if (exit === "change profile") {
    view.rerender(<ProviderOAuthConnection {...props} scope="different_profile" />);
  } else {
    localAdmin = false;
    fireEvent.click(panel.getByRole("button", { name: "provider_plan_refresh_status" }));
  }
  await waitFor(() => expect(writes).toEqual([
    { path: "/helper/connect", body: { accountId, code, forwardPort: 23457 } },
    { path: "/helper/attempts/exact_attempt/cancel", body: {} },
  ]));
  expect(view.queryByRole("region", { name })).toBeNull();
  expect(view.queryByText(instanceId)).toBeNull();
  if (exit === "lose admin") {
    expect(view.queryByRole("button", { name })).toBeNull();
    expect(view.getByText("provider_plan_client_connected")).toBeDefined();
  } else {
    const trigger = view.getByRole("button", { name });
    if (exit === "cancel") await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    expect(view.getByRole("textbox", { name: "provider_helper_code" })).toHaveProperty("value", "");
    expect(view.getByRole("textbox", { name: "provider_helper_tunnel_port" })).toHaveProperty("value", "");
  }
  expect(view.queryByRole("button", { name: "provider_helper_approve" })).toBeNull();
  expect(writes).toHaveLength(2);
  expect(onBindingChange).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

test("headless Settings selects the newly approved helper only on explicit use", async () => {
  let ready = false;
  const { writes, open } = wire(() => ({ localAdmin: true, capabilities: { directSignIn: false, localHelper: false, headlessPairing: true },
    accounts: [], links: ready ? [peer, { linkId, displayLabel: "Approved helper", readiness: "ready", backgroundConsent: false }] : [peer] }), (path) => {
    if (path !== "/helper/pairing") throw new Error(`Unexpected headless write: ${path}`);
    return Response.json({ linkId, code, expiresAt: Date.now() + 60_000, helperPort: 23456, instanceId, displayLabel: "Testing server" } satisfies SiwcHeadlessPairing);
  });
  const onBindingChange = mock(() => undefined);
  const view = render(<ProviderOAuthConnection {...base} settingsAppearance binding={null} onBindingChange={onBindingChange} />);
  const name = "provider_helper_hosted_setup";
  const opener = await view.findByRole("button", { name });
  expect(view.getByText("provider_helper_not_connected")).toBeDefined();
  fireEvent.click(opener);
  const panel = within(await view.findByRole("region", { name }));
  expect(writes).toEqual([]);
  fireEvent.click(panel.getByRole("button", { name: "provider_helper_issue_code" }));
  expect(await panel.findByText(instanceId)).toBeDefined();
  expect(panel.queryByRole("button", { name: "provider_helper_use_link" })).toBeNull();
  ready = true;
  fireEvent.click(panel.getByRole("button", { name: "provider_plan_refresh_status" }));
  const useHelper = await panel.findByRole("button", { name: "provider_helper_use_link" });
  expect(panel.queryByText(code)).toBeNull();
  expect(onBindingChange).not.toHaveBeenCalled();
  fireEvent.click(useHelper);
  expect(onBindingChange).toHaveBeenCalledTimes(1);
  expect(onBindingChange).toHaveBeenCalledWith(helperBinding);
  expect(writes).toEqual([{ path: "/helper/pairing", body: {} }]);
  expect(opener.getAttribute("aria-expanded")).toBe("false");
  expect(open).not.toHaveBeenCalled();
});
