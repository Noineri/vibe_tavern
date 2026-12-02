import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { useDomEnv } from "../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = window.location.href;
browser.happyDOM.setURL("http://localhost");
const { act, renderHook } = await import("@testing-library/react");
const { useProviderOAuth } = await import("./use-provider-oauth.js");
const { useProviderDataStore } = await import("../stores/provider-data-store.js");
const originalFetch = globalThis.fetch;
const originalOpen = window.open;
const originalData = useProviderDataStore.getState();
const launchPath = "/api/providers/oauth/openai/login/flow_fixture/launch";
const account = { accountId: "account_fixture", email: null, displayLabel: "Fixture", readiness: "ready", backgroundConsent: false, welcomeAcknowledged: false };
const login = () => Response.json({ flowId: "flow_fixture", launchPath, expiresAt: new Date(Date.now() + 60_000).toISOString() });
const cancelled = () => Response.json({ flowId: "flow_fixture", status: "cancelled" });

function restore() {
  globalThis.fetch = originalFetch;
  window.open = originalOpen;
  useProviderDataStore.setState(originalData);
}
beforeEach(restore);
afterEach(restore);
afterAll(() => { restore(); browser.happyDOM.setURL(originalUrl); });

test("retains the opener-isolated launch fallback and cancels once after duplicate clicks", async () => {
  const opened = mock((_url?: string | URL, _target?: string, _features?: string) => null);
  window.open = opened;
  const begin = Promise.withResolvers<Response>();
  const polled = Promise.withResolvers<AbortSignal | undefined>();
  const requests: string[] = [];
  globalThis.fetch = testFetch((input, init) => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    if (path.endsWith("/login")) return begin.promise;
    if (path.endsWith("/status")) {
      const signal = init?.signal ?? undefined;
      polled.resolve(signal);
      return new Promise<Response>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    if (path.endsWith("/cancel")) return cancelled();
    throw new Error(`Unexpected fixture path: ${path}`);
  });
  const selected = mock(() => undefined);
  const { result } = renderHook(() => useProviderOAuth("editor/profile-1", selected));
  await act(async () => {
    const start = result.current.start();
    await result.current.start();
    begin.resolve(login());
    await start;
  });
  expect(await polled.promise).toBeDefined();
  expect(result.current.state).toMatchObject({ kind: "waiting", launchUrl: `http://localhost${launchPath}` });
  expect(opened.mock.calls).toEqual([[`http://localhost${launchPath}`, "_blank", "noopener,noreferrer"]]);
  await act(async () => { await result.current.cancel(); });
  expect((await polled.promise)?.aborted).toBe(true);
  expect(result.current.state).toMatchObject({ kind: "terminal", result: { status: "cancelled" } });
  expect(requests).toEqual([
    "/api/providers/oauth/openai/login", "/api/providers/oauth/openai/login/flow_fixture/status", "/api/providers/oauth/openai/login/flow_fixture/cancel",
  ]);
  expect(selected).not.toHaveBeenCalled();
});

test("a late allocation is cancelled and cannot open a browser or bind a different draft", async () => {
  const begin = Promise.withResolvers<Response>();
  const transport = mock((input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/login")) return begin.promise;
    if (path.endsWith("/cancel")) return cancelled();
    throw new Error(`Unexpected fixture path: ${path}`);
  });
  globalThis.fetch = testFetch(transport);
  const opened = mock(() => null);
  window.open = opened;
  const selected = mock(() => undefined);
  const { result, rerender, unmount } = renderHook((scope: string) => useProviderOAuth(scope, selected), { initialProps: "draft/1" });
  let first: Promise<void> | undefined;
  act(() => { first = result.current.start(); });
  rerender("draft/2");
  await act(async () => { begin.resolve(login()); await first; });
  expect(opened).not.toHaveBeenCalled();
  expect(selected).not.toHaveBeenCalled();
  expect(result.current.state).toEqual({ kind: "idle" });
  expect(transport.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
    "/api/providers/oauth/openai/login", "/api/providers/oauth/openai/login/flow_fixture/cancel",
  ]);
  unmount();
});

test("a terminal account read that ignores abort cannot cross an editor unmount", async () => {
  const pressed = Promise.withResolvers<Response>();
  const read = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  globalThis.fetch = testFetch((input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/login")) return login();
    if (path.endsWith("/status")) { read.resolve(); return pressed.promise; }
    if (path.endsWith("/cancel")) { closed.resolve(); return cancelled(); }
    throw new Error(`Unexpected fixture path: ${path}`);
  });
  window.open = mock(() => null);
  const selected = mock(() => undefined);
  const { result, unmount } = renderHook(() => useProviderOAuth("editor", selected));
  await act(async () => { await result.current.start(); });
  await read.promise;
  unmount();
  await closed.promise;
  await act(async () => { pressed.resolve(Response.json({ flowId: "flow_fixture", status: "signed_in", account })); });
  expect(selected).not.toHaveBeenCalled();
});
