import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StoreContainer } from "@vibe-tavern/db";
import { openRouterEndpointsStatusSchema } from "@vibe-tavern/api-contracts";
import { ProviderAdapter } from "../src/api/adapters/provider-adapter.js";
import { createProviderRoutes } from "../src/api/routes/provider.js";
import type { ProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { getProviderFetchFactory, setProviderFetchFactory, type ProviderFetch } from "../src/domain/providers/provider-fetch-factory.js";
import { strictTestDouble } from "./strict-test-double.js";
import { makeProxyRow } from "./provider-boundary-test-builders.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";

const originalFactory = getProviderFetchFactory();
const originalFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = originalFetch; setProviderFetchFactory(originalFactory); });
afterAll(() => { globalThis.fetch = originalFetch; setProviderFetchFactory(originalFactory); });

describe("OpenRouter endpoint discovery route", () => {
  test("is keyless, bounded and cache-first, rejects injection and proxy failures", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-openrouter-route-"));
    let now = 10_000;
    let calls = 0;
    let fail = false;
    let captured: { url: string; init?: RequestInit } | undefined;
    const transport = (async (input: string | URL | Request, init?: RequestInit) => {
      calls++;
      captured = { url: String(input), init };
      if (fail) throw new Error("offline");
      return Response.json({ data: { id: "vendor/model-1.2", endpoints: [{ tag: "vendor", provider_name: "Vendor", pricing: { prompt: "0.000001" } }] } });
    }) as ProviderFetch;
    transport.preconnect = () => {};
    setProviderFetchFactory({ resolveFetch: async (policy) => {
      if (policy.proxyMode === "proxy") throw new Error("missing proxy");
      return transport;
    } });
    const stores = strictTestDouble<StoreContainer>({ providers: { getById: async () => makeProviderProfileRow({ proxyMode: "direct", proxyId: null }) }, proxies: {} }, "endpoint lookup stores");
    const mirror = new OpenRouterEndpointsMirror(root, () => new Date(now));
    const adapter = new ProviderAdapter(stores, {} as ProviderProfileService, mirror, () => now);
    const app = createProviderRoutes(adapter);
    const post = (body: object) => app.request("/api/providers/openrouter-endpoints", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect(calls).toBe(0);
    for (const modelId of ["../model", "vendor/..", "vendor/", "/model", "a/b/c", "vendor/%2e%2e"]) {
      expect((await post({ context: "draft", modelId })).status).toBe(400);
    }
    expect((await post({ context: "draft", modelId: "vendor/model-1.2", apiKey: "secret" })).status).toBe(400);
    expect(calls).toBe(0);
    const first = await post({ context: "saved", profileId: "p", modelId: "vendor/model-1.2" });
    const status = openRouterEndpointsStatusSchema.parse(await first.json());
    expect(status.snapshot?.catalog.endpoints[0]?.pricing.prompt).toBe("0.000001");
    expect(captured?.url).toBe("https://openrouter.ai/api/v1/models/vendor/model-1.2/endpoints");
    expect(captured?.init?.redirect).toBe("error");
    expect(new Headers(captured?.init?.headers).has("Authorization")).toBe(false);
    await post({ context: "saved", profileId: "p", modelId: "vendor/model-1.2" });
    expect(calls).toBe(1);
    now += 2_001;
    fail = true;
    const offline = openRouterEndpointsStatusSchema.parse(await (await post({ context: "saved", profileId: "p", modelId: "vendor/model-1.2" })).json());
    expect(offline.error).toBe("fetch-failed");
    expect(offline.snapshot).toEqual(status.snapshot);
    const proxy = openRouterEndpointsStatusSchema.parse(await (await post({ context: "draft", proxyMode: "proxy", proxyId: "missing", modelId: "vendor/model-1.2" })).json());
    expect(proxy.error).toBe("proxy-unavailable");
    expect(calls).toBe(2);
  });
});


test("configured proxy is used and an unresolved proxy never falls back to direct", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-openrouter-proxy-"));
  let proxyCalls = 0;
  let directCalls = 0;
  const direct = (async (_input: string | URL | Request, _init?: RequestInit) => { directCalls++; return new Response(null, { status: 500 }); }) as ProviderFetch;
  direct.preconnect = () => {};
  globalThis.fetch = direct;
  const proxied = (async (_input: string | URL | Request, _init?: RequestInit) => {
    proxyCalls++;
    return Response.json({ data: { id: "vendor/model", endpoints: [] } });
  }) as ProviderFetch;
  proxied.preconnect = () => {};
  setProviderFetchFactory({ resolveFetch: async (policy) => {
    if (policy.proxyMode === "proxy" && policy.proxyId === "selected") return proxied;
    throw new Error("unresolved proxy");
  } });
  const stores = strictTestDouble<StoreContainer>({ proxies: { getById: async (id) => id === "selected" ? makeProxyRow({ id }) : null } }, "proxy lookup stores");
  const adapter = new ProviderAdapter(stores, {} as ProviderProfileService, new OpenRouterEndpointsMirror(root));
  const app = createProviderRoutes(adapter);
  const post = (proxyId: string) => app.request("/api/providers/openrouter-endpoints", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ context: "draft", modelId: "vendor/model", proxyMode: "proxy", proxyId }) });
  const ok = openRouterEndpointsStatusSchema.parse(await (await post("selected")).json());
  expect(ok.snapshot?.catalog.modelId).toBe("vendor/model");
  const missing = openRouterEndpointsStatusSchema.parse(await (await post("missing")).json());
  expect(missing.error).toBe("proxy-unavailable");
  expect(missing.snapshot).toEqual(ok.snapshot);
  expect(proxyCalls).toBe(1);
  expect(directCalls).toBe(0);
});

test("concurrent picker requests share one flight and refuse redirects", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-openrouter-flight-"));
  let calls = 0;
  let release: (response: Response) => void = () => { throw new Error("Transport not started"); };
  let started: () => void = () => { throw new Error("Start signal not initialized"); };
  const transportStarted = new Promise<void>((resolve) => { started = resolve; });
  const transport = ((_: string | URL | Request, init?: RequestInit) => {
    calls++;
    expect(init?.redirect).toBe("error");
    return new Promise<Response>((resolve) => { release = resolve; started(); });
  }) as ProviderFetch;
  transport.preconnect = () => {};
  let resolutions = 0;
  let secondResolved: () => void = () => { throw new Error("Second resolution not initialized"); };
  const secondResolution = new Promise<void>((resolve) => { secondResolved = resolve; });
  setProviderFetchFactory({ resolveFetch: async () => { resolutions++; if (resolutions === 3) secondResolved(); return transport; } });
  const stores = strictTestDouble<StoreContainer>({ proxies: {} }, "single flight stores");
  let now = 10_000;
  const app = createProviderRoutes(new ProviderAdapter(stores, {} as ProviderProfileService, new OpenRouterEndpointsMirror(root), () => now));
  const post = () => app.request("/api/providers/openrouter-endpoints", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ context: "draft", modelId: "vendor/model" }) });
  const first = post();
  await transportStarted;
  const pending = openRouterEndpointsStatusSchema.parse(await (await post()).json());
  expect(pending.loading).toBe(true);
  expect(calls).toBe(1);
  now += 2_001;
  const afterDedupe = post();
  await secondResolution;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(calls).toBe(1);
  release(new Response(null, { status: 302, headers: { location: "https://attacker.example/" } }));
  const result = openRouterEndpointsStatusSchema.parse(await (await first).json());
  expect(openRouterEndpointsStatusSchema.parse(await (await afterDedupe).json()).error).toBe("fetch-failed");
  expect(result.error).toBe("fetch-failed");
  expect(result.snapshot).toBeNull();
  expect(calls).toBe(1);
});
