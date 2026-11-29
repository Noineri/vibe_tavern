/**
 * MCE-2d pins — the durable public-catalog mirror
 * (MODEL_CAPABILITY_ORACLE_REPORT, unit 7: "durable catalog mirror and
 * learned-mapping cache").
 *
 * Boundary under test: ONE shared parsed OpenRouter-catalog snapshot with
 * atomic dataDir-relative persistence, last-success/status facts and
 * coalesced refreshes. Construction and cache hydration NEVER fetch; only an
 * explicitly authorized `refresh({ useProxy })` performs network I/O, routed
 * through the existing provider-fetch factory so a requested proxy without a
 * configured default FAILS CLOSED (no silent direct fallback).
 *
 * Doubles: fetch transports and the proxy lookup/factory are injected through
 * the constructor options (T1 DI seams) — the filesystem under each test's
 * unique `vt-` mkdtemp root is real, no `mock.module`, no process-global
 * patches, no DB. The catalog payload is the committed public-shape fixture
 * from MCE-1c.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PROXY_MODE } from "@vibe-tavern/domain";

import type { ProviderFetch, ProviderFetchFactory, ProxyLookup } from "../src/domain/providers/provider-fetch-factory.js";
import { findModelCatalogEntry } from "../src/domain/providers/model-catalog-parser.js";
import { MODEL_CATALOG_URL, ModelCatalogMirror } from "../src/domain/providers/model-catalog-mirror.js";

import fixture from "./fixtures/model-catalog.json";

// ─── Fixtures & helpers ────────────────────────────────────────────────────

const FIXED_ISO = "2026-11-29T12:00:00.000Z";
const FIXED_NOW = () => new Date(FIXED_ISO);

interface FetchCall {
  url: string;
  init: Parameters<ProviderFetch>[1];
}

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "vt-model-catalog-mirror-"));
  roots.push(root);
  return root;
}

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

/** Transport double recording every call and delegating to a mutable behavior. */
function makeTransport(calls: FetchCall[]): {
  transport: ProviderFetch;
  respondWith: (behavior: (call: FetchCall) => Promise<Response>) => void;
} {
  let behavior: (call: FetchCall) => Promise<Response> = () => Promise.resolve(Response.json(fixture));
  const transport: ProviderFetch = Object.assign(
    async (input: Parameters<ProviderFetch>[0], init: Parameters<ProviderFetch>[1]) => {
      const call = { url: String(input), init };
      calls.push(call);
      return behavior(call);
    },
    { preconnect() {} },
  );
  return { transport, respondWith: (next) => { behavior = next; } };
}

function makeProxyLookup(defaultId: string | null): ProxyLookup {
  return { getById: async () => null, getDefaultProxyId: async () => defaultId };
}

function makeFactory(captured: Array<{ proxyMode: string; proxyId: string | null }>, resolved: ProviderFetch | undefined): ProviderFetchFactory {
  return {
    resolveFetch: async (policy) => {
      captured.push({ proxyMode: policy.proxyMode, proxyId: policy.proxyId });
      return resolved;
    },
  };
}

const SMALL_CATALOG = { data: [{ id: "a/one" }, { id: "b/two" }, { id: "c/three" }] };

// ─── Cold start and hydration ──────────────────────────────────────────────

describe("ModelCatalogMirror cold start and hydration", () => {
  test("starts cold with no snapshot, no error and zero fetches on construction", async () => {
    const root = await freshRoot();
    const calls: FetchCall[] = [];
    const { transport } = makeTransport(calls);
    const mirror = await ModelCatalogMirror.create({ dataDir: root, proxyLookup: makeProxyLookup(null), transport, now: FIXED_NOW });

    expect(mirror.getStatus()).toEqual({ loading: false, snapshot: null, error: null });
    expect(mirror.getEntries()).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test("rehydrates a warm snapshot without any network", async () => {
    const root = await freshRoot();
    const warmCalls: FetchCall[] = [];
    const warm = makeTransport(warmCalls);
    const mirror = await ModelCatalogMirror.create({ dataDir: root, proxyLookup: makeProxyLookup(null), transport: warm.transport, now: FIXED_NOW });
    await mirror.refresh({ useProxy: false });

    // A transport that would throw if ever called proves construction + hydration fetch nothing.
    const poison: ProviderFetch = Object.assign(async () => {
      throw new Error("hydration must never fetch");
    }, { preconnect() {} });
    const rehydrated = await ModelCatalogMirror.create({ dataDir: root, proxyLookup: makeProxyLookup(null), transport: poison, now: FIXED_NOW });

    expect(rehydrated.getStatus()).toEqual({
      loading: false,
      snapshot: { lastSuccessAt: FIXED_ISO, modelCount: 5 },
      error: null,
    });
    expect(rehydrated.getEntries()).toEqual(mirror.getEntries());
    expect(rehydrated.findEntry("deepseek/deepseek-v4.1-flash-1017")?.contextLength).toBe(1048576);
  });

  test("treats a corrupt or malformed cache file as cold", async () => {
    const root = await freshRoot();
    const corrupt = await freshRoot();
    await Bun.write(join(corrupt, "model-catalog.json"), "not json at all {");
    const malformed = await freshRoot();
    await Bun.write(join(malformed, "model-catalog.json"), JSON.stringify({ schemaVersion: 2, lastSuccessAt: FIXED_ISO, payload: fixture }));

    for (const dataDir of [root, corrupt, malformed]) {
      const calls: FetchCall[] = [];
      const { transport } = makeTransport(calls);
      const mirror = await ModelCatalogMirror.create({ dataDir, proxyLookup: makeProxyLookup(null), transport, now: FIXED_NOW });
      expect(mirror.getStatus()).toEqual({ loading: false, snapshot: null, error: null });
      expect(mirror.getEntries()).toEqual([]);
      expect(calls).toHaveLength(0);
    }
  });
});

// ─── Refresh routing and authorization ─────────────────────────────────────

describe("ModelCatalogMirror refresh routing and authorization", () => {
  test("refreshes directly with a keyless GET and no authorization header", async () => {
    const root = await freshRoot();
    const calls: FetchCall[] = [];
    const { transport } = makeTransport(calls);
    const mirror = await ModelCatalogMirror.create({ dataDir: root, proxyLookup: makeProxyLookup(null), transport, now: FIXED_NOW });

    const status = await mirror.refresh({ useProxy: false });

    expect(status).toEqual({ loading: false, snapshot: { lastSuccessAt: FIXED_ISO, modelCount: 5 }, error: null });
    expect(mirror.getEntries()).toHaveLength(5);
    expect(mirror.findEntry("deepseek/deepseek-v4.1-flash-1017")?.capabilities?.reasoning).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(MODEL_CATALOG_URL);
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBeNull();
  });

  test("routes through the default proxy when requested and uses only the proxied transport", async () => {
    const root = await freshRoot();
    const directCalls: FetchCall[] = [];
    const proxiedCalls: FetchCall[] = [];
    const direct = makeTransport(directCalls);
    const proxied = makeTransport(proxiedCalls);
    const policies: Array<{ proxyMode: string; proxyId: string | null }> = [];
    const mirror = await ModelCatalogMirror.create({
      dataDir: root,
      proxyLookup: makeProxyLookup("proxy-default"),
      factory: makeFactory(policies, proxied.transport),
      transport: direct.transport,
      now: FIXED_NOW,
    });

    const status = await mirror.refresh({ useProxy: true });

    expect(status.error).toBeNull();
    expect(status.snapshot?.modelCount).toBe(5);
    expect(policies).toEqual([{ proxyMode: PROXY_MODE.proxy, proxyId: "proxy-default" }]);
    expect(proxiedCalls).toHaveLength(1);
    expect(directCalls).toHaveLength(0);
  });

  test("fails closed with no fetch when a proxy is requested but no default exists", async () => {
    const root = await freshRoot();
    const calls: FetchCall[] = [];
    const { transport } = makeTransport(calls);
    const mirror = await ModelCatalogMirror.create({ dataDir: root, proxyLookup: makeProxyLookup(null), transport, now: FIXED_NOW });

    const status = await mirror.refresh({ useProxy: true });

    expect(status).toEqual({ loading: false, snapshot: null, error: "missing-default-proxy" });
    expect(calls).toHaveLength(0);
  });

  test("fails closed when the default proxy cannot be resolved, retaining the last-good snapshot", async () => {
    const root = await freshRoot();
    const calls: FetchCall[] = [];
    const { transport } = makeTransport(calls);
    let resolveThroughProxy: () => Promise<ProviderFetch | undefined> = async () => undefined;
    const policies: Array<{ proxyMode: string; proxyId: string | null }> = [];
    const factory: ProviderFetchFactory = {
      resolveFetch: async (policy) => {
        policies.push({ proxyMode: policy.proxyMode, proxyId: policy.proxyId });
        return resolveThroughProxy();
      },
    };
    const mirror = await ModelCatalogMirror.create({
      dataDir: root, proxyLookup: makeProxyLookup("proxy-default"), factory, transport, now: FIXED_NOW,
    });
    await mirror.refresh({ useProxy: false });

    resolveThroughProxy = async () => {
      throw new Error("Selected proxy is not available.");
    };
    const status = await mirror.refresh({ useProxy: true });

    expect(status).toEqual({ loading: false, snapshot: { lastSuccessAt: FIXED_ISO, modelCount: 5 }, error: "missing-default-proxy" });
    expect(policies).toEqual([{ proxyMode: PROXY_MODE.proxy, proxyId: "proxy-default" }]);
    expect(calls).toHaveLength(1);
  });
});

// ─── Failure retention, coalescing and bounds ──────────────────────────────

describe("ModelCatalogMirror failure retention, coalescing and bounds", () => {
  test("retains the last-good snapshot across network, HTTP and invalid-catalog failures and recovers", async () => {
    const root = await freshRoot();
    const calls: FetchCall[] = [];
    const { transport, respondWith } = makeTransport(calls);
    let tick = 0;
    const clock = () => new Date(Date.parse(FIXED_ISO) + tick);
    const mirror = await ModelCatalogMirror.create({ dataDir: root, proxyLookup: makeProxyLookup(null), transport, now: clock });
    await mirror.refresh({ useProxy: false });
    tick += 1000;

    respondWith(() => Promise.reject(new Error("network down")));
    expect(await mirror.refresh({ useProxy: false })).toEqual({
      loading: false, snapshot: { lastSuccessAt: FIXED_ISO, modelCount: 5 }, error: "fetch-failed",
    });

    respondWith(() => Promise.resolve(new Response("rate limited", { status: 429 })));
    expect(await mirror.refresh({ useProxy: false })).toEqual({
      loading: false, snapshot: { lastSuccessAt: FIXED_ISO, modelCount: 5 }, error: "fetch-failed",
    });

    respondWith(() => Promise.resolve(Response.json({ data: false })));
    expect(await mirror.refresh({ useProxy: false })).toEqual({
      loading: false, snapshot: { lastSuccessAt: FIXED_ISO, modelCount: 5 }, error: "invalid-catalog",
    });

    // The last-good entries remain usable while refreshes fail.
    expect(mirror.findEntry("deepseek/deepseek-v4.1-flash-1017")).toBeDefined();

    respondWith(() => Promise.resolve(Response.json(SMALL_CATALOG)));
    expect(await mirror.refresh({ useProxy: false })).toEqual({
      loading: false, snapshot: { lastSuccessAt: new Date(Date.parse(FIXED_ISO) + 1000).toISOString(), modelCount: 3 }, error: null,
    });
  });

  test("reports cache-write-failed and keeps the previous snapshot when persistence fails", async () => {
    const root = await freshRoot();
    const calls: FetchCall[] = [];
    const { transport, respondWith } = makeTransport(calls);
    const mirror = await ModelCatalogMirror.create({ dataDir: root, proxyLookup: makeProxyLookup(null), transport, now: FIXED_NOW });
    await mirror.refresh({ useProxy: false });

    // Replace the cache file with a directory so the atomic rename cannot land.
    await rm(join(root, "model-catalog.json"));
    await mkdir(join(root, "model-catalog.json"));
    respondWith(() => Promise.resolve(Response.json(SMALL_CATALOG)));

    const status = await mirror.refresh({ useProxy: false });

    expect(status).toEqual({ loading: false, snapshot: { lastSuccessAt: FIXED_ISO, modelCount: 5 }, error: "cache-write-failed" });
    expect(mirror.getEntries()).toHaveLength(5);
  });

  test("coalesces concurrent refreshes into a single routed fetch with one shared status", async () => {
    const root = await freshRoot();
    const calls: FetchCall[] = [];
    const { transport, respondWith } = makeTransport(calls);
    const mirror = await ModelCatalogMirror.create({ dataDir: root, proxyLookup: makeProxyLookup(null), transport, now: FIXED_NOW });

    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    respondWith(() => pending);

    const first = mirror.refresh({ useProxy: false });
    const second = mirror.refresh({ useProxy: false });

    expect(mirror.getStatus().loading).toBe(true);
    release(Response.json(SMALL_CATALOG));

    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(a).toEqual({ loading: false, snapshot: { lastSuccessAt: FIXED_ISO, modelCount: 3 }, error: null });
    expect(calls).toHaveLength(1);
    expect(mirror.getStatus().loading).toBe(false);
  });

  test("bounds a hanging catalog fetch so loading cannot stick forever", async () => {
    const root = await freshRoot();
    const calls: FetchCall[] = [];
    const hanging: ProviderFetch = Object.assign(
      (input: Parameters<ProviderFetch>[0], init: Parameters<ProviderFetch>[1]) =>
        new Promise<Response>((_, reject) => {
          calls.push({ url: String(input), init });
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      { preconnect() {} },
    );
    const mirror = await ModelCatalogMirror.create({
      dataDir: root, proxyLookup: makeProxyLookup(null), transport: hanging, now: FIXED_NOW, timeoutMs: 60,
    });

    const status = await mirror.refresh({ useProxy: false });

    expect(status).toEqual({ loading: false, snapshot: null, error: "fetch-failed" });
    expect(calls).toHaveLength(1);
  });
});

// The parser already pins full matching semantics; the mirror only delegates.
test("ModelCatalogMirror delegates model lookup to the shared catalog parser rules", async () => {
  const root = await freshRoot();
  const calls: FetchCall[] = [];
  const { transport } = makeTransport(calls);
  const mirror = await ModelCatalogMirror.create({ dataDir: root, proxyLookup: makeProxyLookup(null), transport, now: FIXED_NOW });
  await mirror.refresh({ useProxy: false });

  const rows = mirror.getEntries();
  expect(mirror.findEntry("sparse", "synthetic")).toBe(findModelCatalogEntry(rows, "sparse", "synthetic"));
  expect(mirror.findEntry("ghost/model")).toBeUndefined();
});
