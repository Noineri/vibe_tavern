/**
 * MCE-2d pins — the learned accepted-effort cache
 * (MODEL_CAPABILITY_ORACLE_REPORT, unit 7: "durable catalog mirror and
 * learned-mapping cache").
 *
 * Boundary under test: accepted effort-value mappings learned from proven
 * provider admissions, stored SEPARATELY from catalog truth and scoped by
 * profile/model/transport/configuration/requested value/direction. The cache
 * is pure local state — it never fetches, and a model absent from provider
 * listings needs no fabricated cached-model row (no provider store is involved
 * at all). Records carry no API keys and no prompt bodies by construction:
 * only the scope identity plus the accepted native value.
 *
 * Doubles: none — the filesystem under each test's unique `vt-` mkdtemp root
 * is real; the clock is injected through the constructor option. No
 * `mock.module`, no process-global patches, no DB.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ModelEffortCache, type ModelEffortScope } from "../src/domain/providers/model-effort-cache.js";

// ─── Fixtures & helpers ────────────────────────────────────────────────────

const FIXED_ISO = "2026-11-29T12:00:00.000Z";
const FIXED_NOW = () => new Date(FIXED_ISO);

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "vt-model-effort-cache-"));
  roots.push(root);
  return root;
}

async function unwritableRoot(): Promise<string> {
  // A FILE where the data root should be: reads fail ENOTDIR (cold) and the
  // atomic persist cannot create its staging sibling.
  const root = await mkdtemp(join(tmpdir(), "vt-model-effort-cache-"));
  roots.push(root);
  const blocked = join(root, "blocked");
  await Bun.write(blocked, "this is a file, not a directory");
  return blocked;
}

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

function scope(overrides: Partial<ModelEffortScope> = {}): ModelEffortScope {
  return {
    providerProfileId: "profile-1",
    modelId: "vendor/model-a",
    transport: "openai-compat",
    configuration: "https://api.example.com|v1",
    requested: "medium",
    direction: "higher",
    ...overrides,
  };
}

// ─── Record, lookup and scope authority ────────────────────────────────────

describe("ModelEffortCache record, lookup and scope authority", () => {
  test("starts cold with no learned mappings", async () => {
    const cache = await ModelEffortCache.create({ dataDir: await freshRoot(), now: FIXED_NOW });
    expect(cache.lookup(scope())).toBeNull();
    expect(cache.size()).toBe(0);
  });

  test("records and looks up an exact scope, rejecting every divergent scope", async () => {
    const cache = await ModelEffortCache.create({ dataDir: await freshRoot(), now: FIXED_NOW });

    const mapping = await cache.record(scope(), "high");

    expect(mapping).toEqual({ ...scope(), accepted: "high", learnedAt: FIXED_ISO });
    expect(cache.lookup(scope())).toEqual(mapping);
    expect(cache.size()).toBe(1);

    // Every single scope field is authority: a different direction, requested
    // value, configuration, transport, model or profile must not reuse the
    // learned mapping.
    expect(cache.lookup(scope({ direction: "lower" }))).toBeNull();
    expect(cache.lookup(scope({ requested: "high" }))).toBeNull();
    expect(cache.lookup(scope({ configuration: "https://api.example.com|v2" }))).toBeNull();
    expect(cache.lookup(scope({ transport: "responses" }))).toBeNull();
    expect(cache.lookup(scope({ modelId: "vendor/model-b" }))).toBeNull();
    expect(cache.lookup(scope({ providerProfileId: "profile-2" }))).toBeNull();
  });

  test("re-recording the same scope replaces the accepted value and learnedAt", async () => {
    let tick = 0;
    const cache = await ModelEffortCache.create({
      dataDir: await freshRoot(),
      now: () => new Date(Date.parse(FIXED_ISO) + tick),
    });

    await cache.record(scope(), "high");
    tick += 1000;
    const updated = await cache.record(scope(), "max");

    expect(updated.accepted).toBe("max");
    expect(updated.learnedAt).toBe(new Date(Date.parse(FIXED_ISO) + 1000).toISOString());
    expect(cache.lookup(scope())?.accepted).toBe("max");
    expect(cache.size()).toBe(1);
  });

  test("learns a model that has no provider-list row at all", async () => {
    const cache = await ModelEffortCache.create({ dataDir: await freshRoot(), now: FIXED_NOW });
    const ghost = scope({ modelId: "ghost/never-listed-anywhere" });

    const mapping = await cache.record(ghost, "xhigh");

    expect(cache.lookup(ghost)).toEqual(mapping);
    expect(mapping.modelId).toBe("ghost/never-listed-anywhere");
  });
});

// ─── Persistence ───────────────────────────────────────────────────────────

describe("ModelEffortCache persistence", () => {
  test("persists mappings across restarts", async () => {
    const root = await freshRoot();
    const first = await ModelEffortCache.create({ dataDir: root, now: FIXED_NOW });
    await first.record(scope(), "high");
    await first.record(scope({ direction: "lower" }), "low");

    const second = await ModelEffortCache.create({ dataDir: root, now: FIXED_NOW });

    expect(second.lookup(scope())?.accepted).toBe("high");
    expect(second.lookup(scope({ direction: "lower" }))?.accepted).toBe("low");
    expect(second.size()).toBe(2);
  });

  test("treats a corrupt file as cold and skips only invalid rows from a mixed file", async () => {
    const corrupt = await freshRoot();
    await Bun.write(join(corrupt, "model-effort-cache.json"), "{ broken json");

    const mixed = await freshRoot();
    // Untrusted rows are plain records — the invalid ones deliberately carry
    // domain-illegal values only a hand-edited file could contain.
    const rows: Array<Record<string, unknown>> = [
      { ...scope(), accepted: "high", learnedAt: FIXED_ISO },
      { ...scope({ providerProfileId: "profile-2" }), accepted: "auto", learnedAt: FIXED_ISO }, // accepted may be any native token
      { ...scope({ providerProfileId: "profile-3" }), learnedAt: FIXED_ISO },                   // missing accepted
      { ...scope({ providerProfileId: "profile-4" }), accepted: "high", learnedAt: FIXED_ISO, requested: "auto" },
      { ...scope({ providerProfileId: "profile-5" }), accepted: "high", learnedAt: FIXED_ISO, direction: "up" },
    ];
    await Bun.write(join(mixed, "model-effort-cache.json"), JSON.stringify({ schemaVersion: 1, mappings: rows }));

    const cold = await ModelEffortCache.create({ dataDir: corrupt, now: FIXED_NOW });
    expect(cold.size()).toBe(0);

    const salvaged = await ModelEffortCache.create({ dataDir: mixed, now: FIXED_NOW });
    expect(salvaged.size()).toBe(2);
    expect(salvaged.lookup(scope())?.accepted).toBe("high");
    expect(salvaged.lookup(scope({ providerProfileId: "profile-2" }))?.accepted).toBe("auto");
    expect(salvaged.lookup(scope({ providerProfileId: "profile-3" }))).toBeNull();
    expect(salvaged.lookup(scope({ providerProfileId: "profile-4" }))).toBeNull();
    expect(salvaged.lookup(scope({ providerProfileId: "profile-5" }))).toBeNull();
  });

  test("keeps the learned mapping in memory when persistence fails", async () => {
    const cache = await ModelEffortCache.create({ dataDir: await unwritableRoot(), now: FIXED_NOW });

    await expect(cache.record(scope(), "high")).rejects.toThrow();
    expect(cache.lookup(scope())?.accepted).toBe("high");
    expect(cache.size()).toBe(1);
  });
});

// ─── Scope invalidation ────────────────────────────────────────────────────

describe("ModelEffortCache scope invalidation", () => {
  test("invalidates by profile and by profile+model, persisting the removal", async () => {
    const root = await freshRoot();
    const cache = await ModelEffortCache.create({ dataDir: root, now: FIXED_NOW });
    await cache.record(scope(), "high");
    await cache.record(scope({ modelId: "vendor/model-b" }), "low");
    await cache.record(scope({ providerProfileId: "profile-2" }), "max");
    await cache.record(scope({ providerProfileId: "profile-2", modelId: "vendor/model-b" }), "xhigh");

    expect(await cache.invalidate({ providerProfileId: "profile-1" })).toBe(2);
    expect(cache.lookup(scope())).toBeNull();
    expect(cache.lookup(scope({ modelId: "vendor/model-b" }))).toBeNull();
    expect(cache.lookup(scope({ providerProfileId: "profile-2" }))).not.toBeNull();

    expect(await cache.invalidate({ providerProfileId: "profile-2", modelId: "vendor/model-b" })).toBe(1);
    expect(cache.size()).toBe(1);

    const rehydrated = await ModelEffortCache.create({ dataDir: root, now: FIXED_NOW });
    expect(rehydrated.size()).toBe(1);
    expect(rehydrated.lookup(scope({ providerProfileId: "profile-2" }))?.accepted).toBe("max");
  });

  test("invalidates an exact scope and clears everything with an empty filter", async () => {
    const cache = await ModelEffortCache.create({ dataDir: await freshRoot(), now: FIXED_NOW });
    await cache.record(scope(), "high");
    await cache.record(scope({ direction: "lower" }), "low");

    expect(await cache.invalidate(scope())).toBe(1);
    expect(cache.lookup(scope())).toBeNull();
    expect(cache.lookup(scope({ direction: "lower" }))?.accepted).toBe("low");

    expect(await cache.invalidate({})).toBe(1);
    expect(cache.size()).toBe(0);
  });
});
