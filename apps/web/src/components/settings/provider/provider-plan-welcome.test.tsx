import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { ProviderOAuthAccountSummary, ProviderOAuthFlowStatus, ProviderOAuthStatus } from "@vibe-tavern/api-contracts";
import type { ProviderPlanBinding } from "@vibe-tavern/domain";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = browser.location.href;
const originalWidth = browser.innerWidth;
browser.happyDOM.setURL("http://localhost");
const { act, cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
const { useState } = await import("react");
const { ProviderOAuthConnection } = await import("./provider-oauth-connection.js");
const { useProviderDataStore } = await import("../../../stores/provider-data-store.js");
const originalFetch = globalThis.fetch;
const originalOpen = window.open;
const originalStore = useProviderDataStore.getState();

function restore() {
  cleanup();
  globalThis.fetch = originalFetch;
  window.open = originalOpen;
  browser.happyDOM.setWindowSize({ width: originalWidth });
  useProviderDataStore.setState(originalStore);
}
beforeEach(restore);
afterEach(restore);
afterAll(() => { restore(); browser.happyDOM.setURL(originalUrl); });

const root = "/api/providers/oauth/openai";
const flowId = "welcome_fixture";
const newAccount = { accountId: "new_account", email: null, displayLabel: "New account", readiness: "ready", backgroundConsent: false, welcomeAcknowledged: false } as const;
const peer = { ...newAccount, accountId: "another_account", displayLabel: "Separate account" };
const localBinding = { kind: "local", accountId: newAccount.accountId } as const;
const welcomeName = { name: "provider_plan_welcome_title" };

function fixture(options: {
  accounts?: ProviderOAuthAccountSummary[];
  readiness?: "permission_required" | "ready";
  cancelAfterCommit?: boolean;
  failAcknowledgmentOnce?: boolean;
  helper?: ProviderOAuthStatus["links"][number];
} = {}) {
  let accounts = options.accounts ?? [peer];
  const writes: { path: string; body: unknown }[] = [];
  const pollStarted = Promise.withResolvers<void>();
  const parkedPoll = Promise.withResolvers<Response>();
  const opened = mock(() => null);
  window.open = opened;
  const finish = () => {
    const current = accounts.find((account) => account.accountId === newAccount.accountId) ?? newAccount;
    const account = { ...current, readiness: options.readiness ?? "ready" };
    accounts = [...accounts.filter((row) => row.accountId !== account.accountId), account];
    return Response.json({ flowId, status: "signed_in", account } satisfies ProviderOAuthFlowStatus);
  };
  globalThis.fetch = testFetch(async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const path = new URL(request?.url ?? String(input)).pathname;
    const method = init?.method ?? request?.method ?? "GET";
    if (method === "GET" && path === `${root}/status`) {
      return Response.json({ localAdmin: true, accounts, links: options.helper ? [options.helper] : [],
        capabilities: { directSignIn: !options.helper, localHelper: !options.helper, headlessPairing: !!options.helper },
      } satisfies ProviderOAuthStatus);
    }
    if (method === "GET" && path === `${root}/login/${flowId}/status`) {
      pollStarted.resolve();
      return options.cancelAfterCommit ? parkedPoll.promise : finish();
    }
    if (method === "POST") {
      writes.push({ path, body: JSON.parse(request ? await request.clone().text() : String(init?.body)) });
      if (path === `${root}/login`) return Response.json({ flowId, launchPath: `${root}/login/${flowId}/launch`, expiresAt: new Date(Date.now() + 60_000).toISOString() });
      if (path === `${root}/login/${flowId}/cancel`) return finish();
      if (path === `${root}/accounts/${newAccount.accountId}/acknowledge-welcome`) {
        if (options.failAcknowledgmentOnce && writes.filter((write) => write.path === path).length === 1) {
          return Response.json({ error: { kind: "Conflict", message: "Fixture denied acknowledgment" } }, { status: 409 });
        }
        accounts = accounts.map((row) => row.accountId === newAccount.accountId ? { ...row, welcomeAcknowledged: true } : row);
        return Response.json({ acknowledged: true });
      }
    }
    throw new Error(`Unexpected welcome request: ${method} ${path}`);
  });
  return { writes, opened, pollStarted: pollStarted.promise, releasePoll: () => parkedPoll.resolve(finish()) };
}

function Editor({ scope, initialBinding = null }: { scope: string; initialBinding?: ProviderPlanBinding | null }) {
  const [binding, setBinding] = useState(initialBinding);
  return <ProviderOAuthConnection scope={scope} authKind="chatgpt_plan" binding={binding}
    onAuthKindChange={() => undefined} onBindingChange={setBinding} />;
}

for (const width of [1280, 320]) {
  test(`only the initiating editor welcomes a new ready account and acknowledges it explicitly at ${width}px`, async () => {
    browser.happyDOM.setWindowSize({ width });
    const server = fixture({ failAcknowledgmentOnce: width === 1280 });
    const view = render(<><Editor scope="initiator" /><Editor scope="observer" initialBinding={{ kind: "local", accountId: peer.accountId }} /></>);
    const [start] = await view.findAllByRole("button", { name: "provider_plan_continue" });
    expect(view.queryByRole("dialog", welcomeName)).toBeNull();
    fireEvent.click(start!);
    const dialog = await view.findByRole("dialog", welcomeName);
    expect(within(dialog).getByRole("link", { name: "provider_plan_manage_usage" }).getAttribute("href")).toBe("https://chatgpt.com/settings/usage");
    expect(server.writes).toEqual([{ path: `${root}/login`, body: {} }]);
    const gotIt = within(dialog).getByRole("button", { name: "provider_plan_welcome_acknowledge" });
    fireEvent.click(gotIt);
    if (width === 1280) {
      expect((await within(dialog).findByRole("alert")).textContent).toBe("provider_plan_welcome_failed");
      fireEvent.click(gotIt);
    }
    await waitFor(() => expect(view.queryByRole("dialog", welcomeName)).toBeNull());
    await waitFor(() => expect(useProviderDataStore.getState().oauthStatus?.accounts).toEqual([peer, { ...newAccount, welcomeAcknowledged: true }]));
    const ack = { path: `${root}/accounts/${newAccount.accountId}/acknowledge-welcome`, body: {} };
    expect(server.writes.slice(1)).toEqual(width === 1280 ? [ack, ack] : [ack]);
    expect(server.opened).toHaveBeenCalledTimes(1);
  });
}

test("Escape dismisses the welcome, returns focus, and records no acknowledgment", async () => {
  browser.happyDOM.setWindowSize({ width: 1280 });
  const server = fixture();
  const view = render(<Editor scope="dismiss" />);
  const start = await view.findByRole("button", { name: "provider_plan_continue" });
  fireEvent.click(start);
  await view.findByRole("dialog", welcomeName);
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(view.queryByRole("dialog", welcomeName)).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(start));
  expect(server.writes).toEqual([{ path: `${root}/login`, body: {} }]);
});

for (const welcomeAcknowledged of [false, true]) {
  test(`opening an existing account and signing in again does not show welcome (acknowledged: ${welcomeAcknowledged})`, async () => {
    const server = fixture({ accounts: [{ ...newAccount, welcomeAcknowledged }] });
    const view = render(<Editor scope="existing" initialBinding={localBinding} />);
    const signIn = await view.findByRole("button", { name: "provider_plan_sign_in_again" });
    expect(view.queryByRole("dialog", welcomeName)).toBeNull();
    fireEvent.click(signIn);
    await waitFor(() => expect(view.getAllByText("provider_plan_connected")).toHaveLength(2));
    expect(view.queryByRole("dialog", welcomeName)).toBeNull();
    expect(server.writes).toEqual([{ path: `${root}/login`, body: { accountId: newAccount.accountId } }]);
  });
}

test("identity-only sign-in and a committed result returned by Cancel do not show welcome", async () => {
  const identity = fixture({ readiness: "permission_required" });
  const view = render(<Editor scope="identity-only" />);
  fireEvent.click(await view.findByRole("button", { name: "provider_plan_continue" }));
  await view.findByRole("button", { name: "provider_plan_enable" });
  expect(view.queryByRole("dialog", welcomeName)).toBeNull();
  expect(identity.writes).toEqual([{ path: `${root}/login`, body: {} }]);
  view.unmount();

  const cancelled = fixture({ cancelAfterCommit: true });
  const next = render(<Editor scope="cancelled" />);
  const start = await next.findByRole("button", { name: "provider_plan_continue" });
  await act(async () => {
    fireEvent.click(start);
    await cancelled.pollStarted;
  });
  fireEvent.click(next.getByRole("button", { name: "cancel" }));
  await next.findByText("provider_plan_connected");
  await act(async () => { cancelled.releasePoll(); });
  expect(next.queryByRole("dialog", welcomeName)).toBeNull();
  expect(cancelled.writes).toEqual([{ path: `${root}/login`, body: {} }, { path: `${root}/login/${flowId}/cancel`, body: {} }]);
});

test("a connected helper does not show the local sign-in welcome", async () => {
  const server = fixture({ helper: { linkId: "ready_helper", displayLabel: "Ready helper", readiness: "ready", backgroundConsent: false } });
  const view = render(<Editor scope="helper" initialBinding={{ kind: "helper", linkId: "ready_helper" }} />);
  await view.findByRole("button", { name: "provider_helper_manage" });
  expect(view.queryByRole("dialog", welcomeName)).toBeNull();
  expect(server.writes).toEqual([]);
  expect(server.opened).not.toHaveBeenCalled();
});
