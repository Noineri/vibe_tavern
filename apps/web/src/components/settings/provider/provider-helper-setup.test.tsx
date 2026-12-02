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
const { act, cleanup, fireEvent, render, within } = await import("@testing-library/react");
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

test("headless phone shows only safe status remotely and reconnects or revokes the selected link locally", async () => {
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
  const remote = render(<ProviderOAuthConnection {...base} binding={helperBinding} onBindingChange={onBindingChange} />);
  expect(await remote.findByText("provider_plan_helper_offline")).toBeDefined();
  expect(remote.queryByRole("button", { name: "provider_helper_reconnect" })).toBeNull();
  expect(remote.queryByRole("button", { name: "provider_plan_continue" })).toBeNull();
  expect(writes).toEqual([]);
  remote.unmount();

  localAdmin = true;
  const view = render(<ProviderOAuthConnection {...base} binding={helperBinding} onBindingChange={onBindingChange} />);
  fireEvent.click(await view.findByRole("button", { name: "provider_helper_reconnect" }));
  const sheet = within(await view.findByRole("dialog", { name: "provider_helper_reconnect" }));
  fireEvent.click(sheet.getByRole("button", { name: "provider_helper_issue_code" }));
  expect(await sheet.findByText("provider_helper_expired")).toBeDefined();
  expect(sheet.queryByText(code)).toBeNull();
  expired = false;
  fireEvent.click(sheet.getByRole("button", { name: "provider_helper_issue_code" }));
  expect(await sheet.findByText(code)).toBeDefined();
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

test("local desktop helper requires approval of the exact account and offered instance", async () => {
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
  const view = render(<ProviderOAuthConnection {...base} binding={localBinding} onBindingChange={onBindingChange} />);
  fireEvent.click(await view.findByRole("button", { name: "provider_helper_link_server" }));
  const dialog = within(await view.findByRole("dialog", { name: "provider_helper_link_server" }));
  fireEvent.change(dialog.getByLabelText("provider_helper_code"), { target: { value: code } });
  fireEvent.change(dialog.getByLabelText("provider_helper_forward_port"), { target: { value: "23457" } });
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
