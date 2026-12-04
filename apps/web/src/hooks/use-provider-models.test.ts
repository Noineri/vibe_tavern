import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import { useDomEnv } from "../../test/dom-env.js";
import { wireProviderProfile } from "../../test/wire-fixtures.js";

useDomEnv();

const { act, renderHook, waitFor } = await import("@testing-library/react");
const { useProviderDataStore } = await import("../stores/provider-data-store.js");
const { useProviderModels } = await import("./use-provider-models.js");
const originalFetch = globalThis.fetch;
const initialProviders = useProviderDataStore.getState();
const profile = wireProviderProfile({ id: "profile" });
const cachedProfile = { ...profile, cachedModels: { models: [{ id: "cached", label: "Cached" }], cachedAt: "2026-01-01" } };
const requested: string[] = [];
let reply: () => Response | Promise<Response>;

beforeEach(() => {
  globalThis.fetch = originalFetch;
  requested.length = 0;
  useProviderDataStore.setState({ profiles: [cachedProfile], oauthStatus: null });
  reply = () => Response.json({ models: [{ id: "live", label: "Live", pricing: { input: 1, output: 2 } }] });
  globalThis.fetch = testFetch(async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input), "http://localhost").pathname;
    const id = /\/api\/providers\/([^/]+)\/models$/.exec(path)?.[1];
    if (!id || (init?.method ?? (input instanceof Request ? input.method : "GET")) !== "POST") {
      throw new Error(`Unexpected fetch: ${path}`);
    }
    requested.push(id);
    return reply();
  });
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  useProviderDataStore.setState(initialProviders, true);
});

describe("useProviderModels", () => {
  test("uses cache first, then shares an explicit refresh without losing its display metadata", async () => {
    const { result } = renderHook(() => useProviderModels(profile.id));
    expect(result.current.models.map(({ id }) => id)).toEqual(["cached"]);
    expect(requested).toEqual([]);

    await act(async () => { await result.current.refresh(); });
    expect(result.current.models).toEqual([{ id: "live", label: "Live", pricing: { input: 1, output: 2 }, toolSupport: "unknown" }]);
    expect(useProviderDataStore.getState().profiles[0]?.cachedModels?.models).toEqual([{ id: "live", label: "Live" }]);
    expect(requested).toEqual([profile.id]);
  });

  test("coalesces simultaneous cold consumers and settles even an empty catalog", async () => {
    useProviderDataStore.setState({ profiles: [profile] });
    const pending = Promise.withResolvers<void>();
    reply = async () => {
      await pending.promise;
      return Response.json({ models: [] });
    };
    const first = renderHook(() => useProviderModels(profile.id));
    const second = renderHook(() => useProviderModels(profile.id));
    try {
      expect(first.result.current.loading).toBe(true);
      expect(second.result.current.loading).toBe(true);
      expect(requested).toEqual([profile.id]);
    } finally {
      await act(async () => { pending.resolve(); });
    }
    await waitFor(() => expect(second.result.current.loading).toBe(false));
    act(() => useProviderDataStore.setState((state) => ({ profiles: [...state.profiles] })));
    expect(first.result.current.models).toEqual([]);
    expect(first.result.current.loading).toBe(false);
    expect(useProviderDataStore.getState().profiles[0]?.cachedModels?.models).toEqual([]);
    expect(requested).toEqual([profile.id]);
  });

  test("settles a cold failure without retrying on profile projection churn", async () => {
    useProviderDataStore.setState({ profiles: [profile] });
    reply = () => Response.json({ error: "Unavailable" }, { status: 502 });
    const { result } = renderHook(() => useProviderModels(profile.id));
    await waitFor(() => expect(result.current.error).toBe("Unavailable"));
    act(() => useProviderDataStore.setState({ profiles: [{ ...profile, name: "Renamed" }] }));
    expect(result.current.loading).toBe(false);
    expect(result.current.models).toEqual([]);
    expect(requested).toEqual([profile.id]);
  });

  test("keeps the current profile's catalog when a previous profile's discovery finishes late", async () => {
    const other = { ...cachedProfile, id: "other" };
    useProviderDataStore.setState({ profiles: [profile, other] });
    const pending = Promise.withResolvers<void>();
    const success = reply;
    reply = async () => { await pending.promise; return success(); };
    const { result, rerender } = renderHook(({ id }) => useProviderModels(id), { initialProps: { id: profile.id } });
    try {
      expect(requested).toEqual([profile.id]);
      rerender({ id: other.id });
      expect(result.current.models.map(({ id }) => id)).toEqual(["cached"]);
      expect(result.current.loading).toBe(false);
    } finally {
      await act(async () => { pending.resolve(); });
    }
    await waitFor(() => expect(useProviderDataStore.getState().profiles[0]?.cachedModels?.models[0]?.id).toBe("live"));
    expect(result.current.models.map(({ id }) => id)).toEqual(["cached"]);
    expect(requested).toEqual([profile.id]);
  });

  test("never discovers plan models automatically, even after the exact account becomes ready", async () => {
    const account = { accountId: "plan-account", displayLabel: "Plan", email: null, readiness: "ready" as const };
    useProviderDataStore.setState({ profiles: [{
      ...profile,
      authorization: { authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: account.accountId }, displayLabel: account.displayLabel, email: null, readiness: "ready" },
    }] });
    const { result } = renderHook(() => useProviderModels(profile.id));
    await act(async () => { await result.current.refresh(); });
    expect(requested).toEqual([]);
    act(() => useProviderDataStore.getState().setOAuthStatus({
      capabilities: { directSignIn: true, localHelper: false, headlessPairing: false }, links: [],
      accounts: [{ ...account, backgroundConsent: false, welcomeAcknowledged: true }],
    }));
    expect(requested).toEqual([]);
    await act(async () => { await result.current.refresh(); });
    expect(result.current.models.map(({ id }) => id)).toEqual(["live"]);
    expect(requested).toEqual([profile.id]);
  });
});
