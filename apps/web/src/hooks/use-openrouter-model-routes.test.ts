import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { OpenRouterEndpointsStatusDto } from "@vibe-tavern/api-contracts";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import type { ProviderProfileRecord, ProxyRecord } from "../api/types.js";
import type { OpenRouterEndpoint } from "./use-openrouter-model-routes.js";
import {
  patchOpenRouterModelPreference,
  profileToForm,
  readOpenRouterModelPreference,
  type FormState,
} from "../components/modals/provider-profile-to-form.js";
import { computeSavePatch } from "./save-provider-patch.js";
import { useDomEnv } from "../../test/dom-env.js";
import { wireProviderProfile } from "../../test/wire-fixtures.js";

useDomEnv({ failOnNetwork: true });

const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = window.location.href;
browser.happyDOM.setURL("http://localhost");

const { act, renderHook, waitFor } = await import("@testing-library/react");
const { useProviderDataStore } = await import("../stores/provider-data-store.js");
const {
  loadProviderProfilesAction,
  lookupOpenRouterEndpointsAction,
} = await import("../stores/api-actions/provider-actions.js");
const { useOpenRouterModelRoutes } = await import("./use-openrouter-model-routes.js");

const originalFetch = globalThis.fetch;
const initialProviderData = useProviderDataStore.getState();

interface EndpointRequestLog {
  body: unknown;
  signal: AbortSignal | undefined;
}

function makeEndpoint(overrides: Partial<OpenRouterEndpoint> & Pick<OpenRouterEndpoint, "tag" | "providerName">): OpenRouterEndpoint {
  return {
    serviceTier: null,
    quantization: null,
    pricing: { prompt: "0.000001", completion: "0.000002" },
    ...overrides,
  };
}

function makeOrProfile(overrides: Partial<ProviderProfileRecord> = {}): ProviderProfileRecord {
  return wireProviderProfile({
    id: "or_profile_1",
    name: "OpenRouter",
    providerPreset: "openrouter",
    endpoint: "https://openrouter.ai/api/v1",
    hasStoredApiKey: true,
    defaultModel: "vendor/model-a",
    isActive: true,
    proxyMode: "inherit",
    proxyId: null,
    ...overrides,
  });
}

function makeProxy(overrides: Partial<ProxyRecord> = {}): ProxyRecord {
  return {
    id: "proxy_1",
    name: "Office",
    url: "http://127.0.0.1:8080",
    username: null,
    hasStoredPassword: false,
    sortOrder: 0,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function resetState(): void {
  globalThis.fetch = originalFetch;
  useProviderDataStore.setState(initialProviderData, true);
}

beforeEach(resetState);
afterAll(() => {
  resetState();
  browser.happyDOM.setURL(originalUrl);
});

describe("useOpenRouterModelRoutes", () => {
  test("drops out-of-order A -> B -> A and older same-key responses without ever showing B's prices in A", async () => {
    const profile = makeOrProfile({
      openRouterModelPreferences: {
        "vendor/model-a": { routeTag: "provider-a/flex" },
      },
    });
    useProviderDataStore.getState().setProfiles([profile]);

    const requests: Array<EndpointRequestLog & { resolver: ReturnType<typeof Promise.withResolvers<Response>> }> = [];
    globalThis.fetch = testFetch(async (input, init) => {
      const request = input instanceof Request ? input : undefined;
      const path = new URL(request?.url ?? String(input), "http://localhost").pathname;
      const method = init?.method ?? request?.method ?? "GET";
      if (path !== "/api/providers/openrouter-endpoints" || method !== "POST") {
        throw new Error(`Unexpected request: ${method} ${path}`);
      }
      const rawBody = request ? await request.clone().text() : String(init?.body ?? "{}");
      const resolver = Promise.withResolvers<Response>();
      requests.push({ body: JSON.parse(rawBody), signal: init?.signal ?? request?.signal, resolver });
      return resolver.promise;
    });

    const initialForm = profileToForm(profile);
    const { result, rerender } = renderHook(
      ({ form }: { form: FormState }) => useOpenRouterModelRoutes({ form }),
      { initialProps: { form: initialForm } },
    );

    await waitFor(() => expect(requests).toHaveLength(1));
    const reqA1 = requests[0]!;
    expect(reqA1.body).toEqual({ context: "saved", profileId: profile.id, modelId: "vendor/model-a" });
    expect(result.current.catalogStatus).toBe("pending");
    expect(result.current.routeTag).toBe("provider-a/flex");
    expect(result.current.pinState).toEqual({
      kind: "pending",
      routeTag: "provider-a/flex",
      endpoint: null,
      isStalePreview: false,
    });

    // Switch A -> B while A#1 is still in flight.
    rerender({ form: { ...initialForm, model: "vendor/model-b" } });
    await waitFor(() => expect(requests).toHaveLength(2));
    const reqB = requests[1]!;
    expect(reqA1.signal?.aborted).toBe(true);
    expect(reqB.body).toEqual({ context: "saved", profileId: profile.id, modelId: "vendor/model-b" });
    expect(result.current.routeTag).toBeNull();
    expect(result.current.pinState).toEqual({ kind: "auto" });
    expect(result.current.endpoints).toEqual([]);

    // Switch B -> A before B finishes; A#2 starts and A's saved pin is immediately restored.
    rerender({ form: { ...initialForm, model: "vendor/model-a" } });
    await waitFor(() => expect(requests).toHaveLength(3));
    const reqA2 = requests[2]!;
    expect(reqB.signal?.aborted).toBe(true);
    expect(reqA2.body).toEqual({ context: "saved", profileId: profile.id, modelId: "vendor/model-a" });
    expect(result.current.routeTag).toBe("provider-a/flex");
    expect(result.current.endpoints).toEqual([]);

    // Resolve stale A#1 and late B BEFORE A#2 — both must be ignored.
    await act(async () => {
      reqA1.resolver.resolve(Response.json({
        loading: false,
        error: null,
        snapshot: {
          lastSuccessAt: "2026-12-08T00:00:00.000Z",
          catalog: {
            modelId: "vendor/model-a",
            endpoints: [makeEndpoint({ tag: "provider-a/flex", providerName: "StaleA", serviceTier: "flex", pricing: { prompt: "0.99" } })],
          },
        },
      } satisfies OpenRouterEndpointsStatusDto));
      reqB.resolver.resolve(Response.json({
        loading: false,
        error: null,
        snapshot: {
          lastSuccessAt: "2026-12-08T00:01:00.000Z",
          catalog: {
            modelId: "vendor/model-b",
            endpoints: [makeEndpoint({ tag: "provider-b", providerName: "VendorB", pricing: { prompt: "0.00005" } })],
          },
        },
      } satisfies OpenRouterEndpointsStatusDto));
    });

    expect(result.current.catalogStatus).toBe("pending");
    expect(result.current.endpoints).toEqual([]);

    // Resolve live A#2; only A#2's prices appear.
    await act(async () => {
      reqA2.resolver.resolve(Response.json({
        loading: false,
        error: null,
        snapshot: {
          lastSuccessAt: "2026-12-08T00:02:00.000Z",
          catalog: {
            modelId: "vendor/model-a",
            endpoints: [makeEndpoint({ tag: "provider-a/flex", providerName: "FreshA", serviceTier: "flex", pricing: { prompt: "0.00000075" } })],
          },
        },
      } satisfies OpenRouterEndpointsStatusDto));
    });

    await waitFor(() => expect(result.current.catalogStatus).toBe("ready"));
    expect(result.current.endpoints.map((ep) => ep.pricing.prompt)).toEqual(["0.00000075"]);
    expect(result.current.pinState).toMatchObject({
      kind: "pinned",
      routeTag: "provider-a/flex",
      endpoint: { providerName: "FreshA", serviceTier: "flex", pricing: { prompt: "0.00000075" } },
    });

    // Even if B succeeds cleanly and populates B's own cache key, switching back to A shows A's prices and never B's.
    rerender({ form: { ...initialForm, model: "vendor/model-b" } });
    await waitFor(() => expect(requests).toHaveLength(4));
    await act(async () => {
      requests[3]!.resolver.resolve(Response.json({
        loading: false,
        error: null,
        snapshot: {
          lastSuccessAt: "2026-12-08T00:03:00.000Z",
          catalog: {
            modelId: "vendor/model-b",
            endpoints: [makeEndpoint({ tag: "provider-b", providerName: "VendorB", pricing: { prompt: "0.000099" } })],
          },
        },
      } satisfies OpenRouterEndpointsStatusDto));
    });
    await waitFor(() => expect(result.current.endpoints[0]?.pricing.prompt).toBe("0.000099"));

    rerender({ form: { ...initialForm, model: "vendor/model-a" } });
    await waitFor(() => expect(requests).toHaveLength(5));
    expect(result.current.catalogStatus).toBe("pending");
    expect(result.current.endpoints.map((ep) => ep.pricing.prompt)).toEqual(["0.00000075"]);
    expect(result.current.routeTag).toBe("provider-a/flex");
    // Drain request 5 cleanly so unmount doesn't leave an unsettled promise.
    await act(async () => {
      requests[4]!.resolver.resolve(Response.json({ loading: false, error: null, snapshot: null } satisfies OpenRouterEndpointsStatusDto));
    });
  });

  test("ignores same-key older response when manual refresh supersedes an in-flight lookup", async () => {
    const profile = makeOrProfile();
    const form = profileToForm(profile);
    const resolvers: Array<ReturnType<typeof Promise.withResolvers<OpenRouterEndpointsStatusDto>>> = [];
    const signals: Array<AbortSignal | undefined> = [];

    const controller1 = new AbortController();
    const pending1 = lookupOpenRouterEndpointsAction({
      requestKey: "same-key",
      lookup: { context: "saved", profileId: profile.id, modelId: "vendor/model-a" },
      signal: controller1.signal,
      readEndpoints: async (_lookup, signal) => {
        signals.push(signal);
        const r = Promise.withResolvers<OpenRouterEndpointsStatusDto>();
        resolvers.push(r);
        return r.promise;
      },
    });
    const controller2 = new AbortController();
    const pending2 = lookupOpenRouterEndpointsAction({
      requestKey: "same-key",
      lookup: { context: "saved", profileId: profile.id, modelId: "vendor/model-a" },
      signal: controller2.signal,
      readEndpoints: async (_lookup, signal) => {
        signals.push(signal);
        const r = Promise.withResolvers<OpenRouterEndpointsStatusDto>();
        resolvers.push(r);
        return r.promise;
      },
    });

    expect(resolvers).toHaveLength(2);
    // Resolve request 2 first (fast), then request 1 late (slow).
    resolvers[1]!.resolve({
      loading: false,
      error: null,
      snapshot: {
        lastSuccessAt: "2026-12-08T01:00:00.000Z",
        catalog: { modelId: "vendor/model-a", endpoints: [makeEndpoint({ tag: "new", providerName: "New" })] },
      },
    });
    expect((await pending2)?.snapshot?.catalog.endpoints[0]?.tag).toBe("new");

    resolvers[0]!.resolve({
      loading: false,
      error: null,
      snapshot: {
        lastSuccessAt: "2026-12-08T00:00:00.000Z",
        catalog: { modelId: "vendor/model-a", endpoints: [makeEndpoint({ tag: "old", providerName: "Old" })] },
      },
    });
    expect(await pending1).toBeNull();
    expect(useProviderDataStore.getState().openRouterEndpointsByKey["same-key"]?.snapshot?.catalog.endpoints[0]?.tag).toBe("new");
  });

  test("re-keys requests on proxyMode, proxyId, defaultProxyId, and proxy record edits, dropping stale proxy responses", async () => {
    const profile = makeOrProfile({ proxyMode: "inherit", proxyId: null });
    const proxy1 = makeProxy({ id: "proxy_1", updatedAt: "2026-12-01T00:00:00.000Z" });
    const resolvers: Array<{ body: unknown; signal: AbortSignal | undefined; resolver: ReturnType<typeof Promise.withResolvers<Response>> }> = [];

    globalThis.fetch = testFetch(async (input, init) => {
      const request = input instanceof Request ? input : undefined;
      const body = JSON.parse(request ? await request.clone().text() : String(init?.body ?? "{}"));
      const resolver = Promise.withResolvers<Response>();
      resolvers.push({ body, signal: init?.signal ?? request?.signal, resolver });
      return resolver.promise;
    });

    const form = profileToForm(profile);
    const { result, rerender } = renderHook(
      ({ proxies, defaultProxyId, currentForm }: { proxies: ProxyRecord[]; defaultProxyId: string | null; currentForm: FormState }) =>
        useOpenRouterModelRoutes({ form: currentForm, proxies, defaultProxyId }),
      { initialProps: { proxies: [proxy1], defaultProxyId: "proxy_1", currentForm: form } },
    );

    await waitFor(() => expect(resolvers).toHaveLength(1));
    const key1 = result.current.requestKey;

    // Editing the global proxy record rotates proxyRevision and drops the earlier response.
    rerender({
      proxies: [{ ...proxy1, url: "http://127.0.0.1:9090", updatedAt: "2026-12-02T00:00:00.000Z" }],
      defaultProxyId: "proxy_1",
      currentForm: form,
    });
    await waitFor(() => expect(resolvers).toHaveLength(2));
    expect(resolvers[0]!.signal?.aborted).toBe(true);
    const key2 = result.current.requestKey;
    expect(key2).not.toBe(key1);

    // Switching proxyMode to explicit direct creates a third key and aborts key2.
    rerender({
      proxies: [{ ...proxy1, url: "http://127.0.0.1:9090", updatedAt: "2026-12-02T00:00:00.000Z" }],
      defaultProxyId: "proxy_1",
      currentForm: { ...form, proxyMode: "direct" },
    });
    await waitFor(() => expect(resolvers).toHaveLength(3));
    expect(resolvers[1]!.signal?.aborted).toBe(true);
    expect(result.current.requestKey).not.toBe(key2);

    await act(async () => {
      resolvers[0]!.resolver.resolve(Response.json({
        loading: false,
        error: null,
        snapshot: { lastSuccessAt: "2026-12-08T00:00:00.000Z", catalog: { modelId: "vendor/model-a", endpoints: [makeEndpoint({ tag: "old-proxy", providerName: "OldProxy" })] } },
      }));
      resolvers[2]!.resolver.resolve(Response.json({
        loading: false,
        error: null,
        snapshot: { lastSuccessAt: "2026-12-08T00:01:00.000Z", catalog: { modelId: "vendor/model-a", endpoints: [makeEndpoint({ tag: "direct-route", providerName: "Direct" })] } },
      }));
    });
    await waitFor(() => expect(result.current.catalogStatus).toBe("ready"));
    expect(result.current.endpoints[0]?.tag).toBe("direct-route");
  });

  test("handles draft lookup, draft cancel abort, and discarding unsaved preference edits cleanly", async () => {
    const saved = makeOrProfile({
      openRouterModelPreferences: { "vendor/model-a": { routeTag: "saved-tag" } },
    });
    useProviderDataStore.getState().setProfiles([saved]);

    const calls: Array<{ body: unknown; signal: AbortSignal | undefined; resolver: ReturnType<typeof Promise.withResolvers<Response>> }> = [];
    globalThis.fetch = testFetch(async (input, init) => {
      const request = input instanceof Request ? input : undefined;
      const body = JSON.parse(request ? await request.clone().text() : String(init?.body ?? "{}"));
      const resolver = Promise.withResolvers<Response>();
      calls.push({ body, signal: init?.signal ?? request?.signal, resolver });
      return resolver.promise;
    });

    const savedForm = profileToForm(saved);
    const { result, rerender } = renderHook(
      ({ form, isDraft }: { form: FormState; isDraft: boolean }) => useOpenRouterModelRoutes({ form, isDraft }),
      { initialProps: { form: savedForm, isDraft: false } },
    );

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body).toEqual({ context: "saved", profileId: saved.id, modelId: "vendor/model-a" });
    await act(async () => {
      calls[0]!.resolver.resolve(Response.json({
        loading: false,
        error: null,
        snapshot: {
          lastSuccessAt: "2026-12-08T02:00:00.000Z",
          catalog: { modelId: "vendor/model-a", endpoints: [makeEndpoint({ tag: "saved-tag", providerName: "SavedVendor" })] },
        },
      }));
    });
    await waitFor(() => expect(result.current.pinState.kind).toBe("pinned"));

    // Enter draft edit (changed proxyMode + unsaved routeTag edit), then cancel back to saved profile.
    const editedDraftForm = patchOpenRouterModelPreference(
      { ...savedForm, proxyMode: "proxy" as const, proxyId: "proxy_draft" },
      "vendor/model-a",
      { routeTag: "draft-tag" },
    );
    rerender({ form: editedDraftForm, isDraft: true });

    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.body).toEqual({
      context: "draft",
      proxyMode: "proxy",
      proxyId: "proxy_draft",
      modelId: "vendor/model-a",
    });
    expect(result.current.isDirty).toBe(true);
    expect(result.current.routeTag).toBe("draft-tag");

    // Cancel draft while draft request is still in flight.
    const revertedForm = profileToForm(saved);
    rerender({ form: revertedForm, isDraft: false });
    expect(calls[1]!.signal?.aborted).toBe(true);
    expect(result.current.isDirty).toBe(false);
    expect(result.current.routeTag).toBe("saved-tag");

    await act(async () => {
      calls[1]!.resolver.resolve(Response.json({
        loading: false,
        error: null,
        snapshot: {
          lastSuccessAt: "2026-12-08T02:05:00.000Z",
          catalog: { modelId: "vendor/model-a", endpoints: [makeEndpoint({ tag: "draft-tag", providerName: "DraftVendor" })] },
        },
      }));
    });

    await waitFor(() => expect(calls).toHaveLength(3));
    await act(async () => {
      calls[2]!.resolver.resolve(Response.json({
        loading: false,
        error: null,
        snapshot: {
          lastSuccessAt: "2026-12-08T02:06:00.000Z",
          catalog: { modelId: "vendor/model-a", endpoints: [makeEndpoint({ tag: "saved-tag", providerName: "SavedVendor" })] },
        },
      }));
    });
    await waitFor(() => expect(result.current.pinState).toMatchObject({ kind: "pinned", routeTag: "saved-tag" }));
    expect(useProviderDataStore.getState().profiles[0]?.openRouterModelPreferences).toEqual({
      "vendor/model-a": { routeTag: "saved-tag" },
    });
  });

  test("new unsaved profile draft carries dirty model choices into initial computeSavePatch", () => {
    const newDraft = patchOpenRouterModelPreference(
      profileToForm(makeOrProfile({ id: "", openRouterModelPreferences: undefined })),
      "vendor/model-a",
      { routeTag: "google-ai-studio/flex" },
    );
    const patch = computeSavePatch(newDraft);
    expect(patch.openRouterModelPreferences).toEqual({
      "vendor/model-a": { routeTag: "google-ai-studio/flex" },
    });
  });

  test("keeps pending, offline, stale, empty, unavailable, and Auto states distinct without modifying stored settings", async () => {
    const saved = makeOrProfile({
      openRouterModelPreferences: { "vendor/model-a": { routeTag: "google-vertex" } },
    });
    useProviderDataStore.getState().setProfiles([saved]);

    let nextReply: () => Response | Promise<Response> = () => Response.json({ loading: false, error: "fetch-failed", snapshot: null } satisfies OpenRouterEndpointsStatusDto);
    let callCount = 0;
    globalThis.fetch = testFetch(async () => {
      callCount++;
      return nextReply();
    });

    const savedForm = profileToForm(saved);
    const { result, rerender } = renderHook(
      ({ form }: { form: FormState }) => useOpenRouterModelRoutes({ form }),
      { initialProps: { form: savedForm } },
    );

    // 1. Cold offline with saved pin: offline, stored settings preserved.
    await waitFor(() => expect(result.current.catalogStatus).toBe("offline"));
    expect(result.current.pinState).toEqual({
      kind: "offline",
      routeTag: "google-vertex",
      error: "fetch-failed",
      endpoint: null,
    });
    expect(useProviderDataStore.getState().profiles[0]?.openRouterModelPreferences).toEqual({
      "vendor/model-a": { routeTag: "google-vertex" },
    });

    // 2. Server-coalesced still-loading response stays pending rather than empty.
    nextReply = () => Response.json({ loading: true, error: null, snapshot: null } satisfies OpenRouterEndpointsStatusDto);
    await act(async () => { await result.current.refresh(); });
    expect(result.current.catalogStatus).toBe("pending");
    expect(result.current.pinState).toMatchObject({ kind: "pending", routeTag: "google-vertex" });

    // 3. Failed refresh with last-good snapshot -> stale (not live), preserves last-known preview.
    nextReply = () => Response.json({
      loading: false,
      error: "proxy-unavailable",
      snapshot: {
        lastSuccessAt: "2026-12-08T03:00:00.000Z",
        catalog: {
          modelId: "vendor/model-a",
          endpoints: [makeEndpoint({ tag: "google-vertex", providerName: "Google Vertex" })],
        },
      },
    } satisfies OpenRouterEndpointsStatusDto);
    await act(async () => { await result.current.refresh(); });
    expect(result.current.catalogStatus).toBe("stale");
    expect(result.current.pinState).toMatchObject({
      kind: "stale",
      routeTag: "google-vertex",
      error: "proxy-unavailable",
      reason: "unverified-catalog",
      endpoint: { providerName: "Google Vertex" },
    });

    // 4. Live ready with prefix collision -> unavailable(ambiguous-selector), stored setting still preserved.
    nextReply = () => Response.json({
      loading: false,
      error: null,
      snapshot: {
        lastSuccessAt: "2026-12-08T03:01:00.000Z",
        catalog: {
          modelId: "vendor/model-a",
          endpoints: [
            makeEndpoint({ tag: "google-vertex", providerName: "Google Vertex" }),
            makeEndpoint({ tag: "google-vertex/global", providerName: "Google Vertex Global" }),
          ],
        },
      },
    } satisfies OpenRouterEndpointsStatusDto);
    await act(async () => { await result.current.refresh(); });
    expect(result.current.catalogStatus).toBe("ready");
    expect(result.current.pinState).toMatchObject({
      kind: "unavailable",
      routeTag: "google-vertex",
      reason: "ambiguous-selector",
    });

    // 5. Live ready where saved tag disappeared -> unavailable(missing-tag), and Auto on offline/empty remains auto.
    nextReply = () => Response.json({
      loading: false,
      error: null,
      snapshot: { lastSuccessAt: "2026-12-08T03:02:00.000Z", catalog: { modelId: "vendor/model-a", endpoints: [] } },
    } satisfies OpenRouterEndpointsStatusDto);
    await act(async () => { await result.current.refresh(); });
    expect(result.current.catalogStatus).toBe("empty");
    expect(result.current.pinState).toMatchObject({
      kind: "unavailable",
      routeTag: "google-vertex",
      reason: "missing-tag",
    });

    // Auto remains explicit working choice even on empty/offline catalogs.
    const autoForm = patchOpenRouterModelPreference(savedForm, "vendor/model-a", { routeTag: null });
    rerender({ form: autoForm });
    expect(result.current.routeTag).toBeNull();
    expect(result.current.pinState).toEqual({ kind: "auto" });

    // 6. Non-OpenRouter or unroutable models fire zero lookups and mark ineligible.
    const callsBeforeIneligible = callCount;
    rerender({ form: { ...savedForm, model: "openrouter/auto" } });
    expect(result.current.catalogStatus).toBe("ineligible");
    expect(result.current.pinState).toEqual({ kind: "auto" });

    rerender({ form: patchOpenRouterModelPreference({ ...savedForm, model: "openrouter/auto" }, "openrouter/auto", { routeTag: "legacy-pin" }) });
    expect(result.current.catalogStatus).toBe("ineligible");
    expect(result.current.pinState).toMatchObject({ kind: "unavailable", routeTag: "legacy-pin", reason: "unsupported-model" });

    rerender({ form: { ...savedForm, generationMode: "completion" } });
    expect(result.current.catalogStatus).toBe("ineligible");
    expect(result.current.pinState).toMatchObject({ kind: "unavailable", routeTag: "google-vertex", reason: "unsupported-connection" });

    rerender({ form: { ...savedForm, baseUrl: "https://example.test/api/v1" } });
    expect(result.current.catalogStatus).toBe("ineligible");
    expect(result.current.pinState).toMatchObject({ kind: "unavailable", routeTag: "google-vertex", reason: "unsupported-connection" });
    expect(callCount).toBe(callsBeforeIneligible);
  });

  test("narrow save writes only the edited model, preserves other models and cachedModels across reload, and leaves store untouched on error", async () => {
    const initial = makeOrProfile({
      cachedModels: { cachedAt: "2026-12-08T00:00:00.000Z", models: [{ id: "vendor/model-a", label: "Model A" }] },
      openRouterModelPreferences: {
        "vendor/model-a": { routeTag: "provider-a/flex", cache: { enabled: true, ttl: "5m" } },
        "vendor/model-b": { routeTag: "provider-b", expiryWarningEnabled: true },
      },
    });
    useProviderDataStore.getState().setProfiles([initial]);

    const staleListGate = Promise.withResolvers<Response>();
    const patchBodies: unknown[] = [];
    let failNextSave = false;

    globalThis.fetch = testFetch(async (input, init) => {
      const request = input instanceof Request ? input : undefined;
      const path = new URL(request?.url ?? String(input), "http://localhost").pathname;
      const method = init?.method ?? request?.method ?? "GET";
      if (path === "/api/providers" && method === "GET") return staleListGate.promise;
      if (path === "/api/providers/openrouter-endpoints" && method === "POST") {
        return Response.json({ loading: false, error: null, snapshot: null } satisfies OpenRouterEndpointsStatusDto);
      }
      if (path === `/api/providers/${initial.id}` && method === "PATCH") {
        const body = JSON.parse(request ? await request.clone().text() : String(init?.body ?? "{}"));
        patchBodies.push(body);
        if (failNextSave) return Response.json({ error: "Save rejected" }, { status: 500 });
        return Response.json({
          ...initial,
          cachedModels: undefined,
          openRouterModelPreferences: {
            "vendor/model-a": { routeTag: null, cache: { enabled: true, ttl: "5m" } },
            "vendor/model-b": { routeTag: "provider-b", expiryWarningEnabled: true },
          },
        } satisfies ProviderProfileRecord);
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    // Start an older list load that will resolve AFTER our mutation.
    const staleListPromise = loadProviderProfilesAction();

    const { result } = renderHook(
      ({ form }: { form: FormState }) => useOpenRouterModelRoutes({ form, enabled: false }),
      { initialProps: { form: profileToForm(initial) } },
    );

    const saved = await act(async () => await result.current.savePreference({ routeTag: null }));
    expect(patchBodies).toEqual([
      {
        openRouterModelPreferences: {
          "vendor/model-a": { routeTag: null, cache: { enabled: true, ttl: "5m" } },
        },
      },
    ]);
    expect(saved).not.toBeNull();

    // Resolving the stale GET /api/providers after mutation must NOT revert the saved preferences.
    staleListGate.resolve(Response.json([initial]));
    await staleListPromise;

    const storedAfterSave = useProviderDataStore.getState().profiles[0]!;
    expect(storedAfterSave.cachedModels?.models[0]?.id).toBe("vendor/model-a");
    expect(storedAfterSave.openRouterModelPreferences).toEqual({
      "vendor/model-a": { routeTag: null, cache: { enabled: true, ttl: "5m" } },
      "vendor/model-b": { routeTag: "provider-b", expiryWarningEnabled: true },
    });

    // Simulating reload via profileToForm preserves model B's pin and model A's Auto + cache choice.
    const reloaded = profileToForm(storedAfterSave);
    expect(readOpenRouterModelPreference(reloaded, "vendor/model-a")).toEqual({
      routeTag: null,
      cache: { enabled: true, ttl: "5m" },
    });
    expect(readOpenRouterModelPreference(reloaded, "vendor/model-b")).toEqual({
      routeTag: "provider-b",
      expiryWarningEnabled: true,
    });
    expect(reloaded.dirtyOpenRouterModels).toEqual([]);

    // Failed save leaves stored preferences untouched.
    failNextSave = true;
    await expect(result.current.savePreference({ routeTag: "broken-tag" })).rejects.toThrow("Save rejected");
    expect(useProviderDataStore.getState().profiles[0]?.openRouterModelPreferences).toEqual(storedAfterSave.openRouterModelPreferences);
  });
});
