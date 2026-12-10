/**
 * use-input-area — the send button's provider gate (owner ruling 2026-12-09).
 *
 * Regression: the background connection probe
 * (probeHydratedProviderProfile in use-provider-profiles) poisons
 * connection.status to "error" on any transient failure, and the send button
 * used to gate on that status — dying "through time" as the async probe
 * landed, blocking sends until a manual model-list refresh reset the status.
 * Owner ruling: the probe is diagnostic (the TopBar provider dot carries its
 * state); the button is never disabled by it. The button needs a send TARGET
 * only — an active profile with a default model; without one handleSend's
 * backstop toasts the localized no-provider message (pinned in
 * use-chat-controller.test.ts).
 *
 * The probe failure is driven through the REAL flow here: the hook mounts,
 * hydration fires the profile probe, the fake transport fails it, the status
 * flips to "error" — and canSend must stay true.
 */
import { afterAll, afterEach, expect, test } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { useDomEnv } from "../../../test/dom-env.js";
import { wireProviderProfile } from "../../../test/wire-fixtures.js";

useDomEnv();
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = window.location.href;
browser.happyDOM.setURL("http://localhost");
const { cleanup, renderHook, waitFor } = await import("@testing-library/react");
const { useInputArea } = await import("./use-input-area.js");
const { useProviderStore } = await import("../../stores/provider-store.js");
const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
const { useChatStore } = await import("../../stores/chat-store.js");

const originalFetch = globalThis.fetch;
const originalConnection = useProviderStore.getState();
const originalData = useProviderDataStore.getState();
const originalChat = useChatStore.getState();

const profile = wireProviderProfile({
  id: "prov",
  name: "Probe target",
  isActive: true,
  defaultModel: "model-x",
  providerPreset: "openrouter",
  hasStoredApiKey: true,
});

/** Serves the mount-time reads; the probe's POST answers with a failure. */
function installFetchMock() {
  globalThis.fetch = testFetch(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/providers") return Response.json([profile]);
    if (url.pathname === "/api/providers/prov/test") {
      return Response.json({ success: false, error: "connection probe failed" });
    }
    return Response.json([]);
  });
}

function restore() {
  cleanup();
  globalThis.fetch = originalFetch;
  useProviderStore.setState(originalConnection);
  useProviderDataStore.setState(originalData);
  useChatStore.setState(originalChat);
}
afterEach(restore);
afterAll(() => {
  restore();
  browser.happyDOM.setURL(originalUrl);
});

test("a failed connection probe never disables the send button", async () => {
  useProviderDataStore.setState({ profiles: [profile] });
  useChatStore.setState({ draft: "hello" });
  installFetchMock();

  const { result } = renderHook(() => useInputArea());

  // Drive the real probe flow to its failure: hydration fires the probe, the
  // fake transport fails it, the global connection status flips to "error".
  await waitFor(() => {
    expect(useProviderStore.getState().connection.status).toBe("error");
  });

  // The ruling's contract: the probe status must not reach canSend, and the
  // target fact stays true (an active profile with a default model).
  expect(result.current.canSend).toBe(true);
  expect(result.current.hasSendTarget).toBe(true);
});

test("without a send target the button stays enabled and the target flag is false", () => {
  useProviderDataStore.setState({ profiles: [] });
  useChatStore.setState({ draft: "hello" });
  installFetchMock();

  const { result } = renderHook(() => useInputArea());

  // Owner ruling: no provider at all still leaves the button enabled — the
  // click is refused by handleSend's localized no-provider backstop instead.
  expect(result.current.canSend).toBe(true);
  expect(result.current.hasSendTarget).toBe(false);
});
