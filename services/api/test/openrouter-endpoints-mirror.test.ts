import { afterAll, expect, test } from "bun:test";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";

const roots: string[] = [];
afterAll(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });
const payload = { data: { id: "a/b", endpoints: [{ tag: "provider/global", provider_name: "Provider", service_tier: null, pricing: { prompt: "0.0000000416666666666667" } }] } };
const IS_WINDOWS = process.platform === "win32";

/** Open a read handle on the cache file and release it from a timer `afterMs`
 * in — the deterministic stand-in for the Windows transient hold class (an
 * AV/indexer handle, or Bun.write's own not-yet-gone handle on a file it just
 * replaced): a bare rename over it fails with EPERM (control pinned in
 * packages/db/test/file-store-atomic-write.test.ts). The release timer and
 * the write's retries ride the same event loop, so the ordering holds under
 * load; the caller's finally releases an unreleased handle. */
function holdCacheOpen(path: string, afterMs: number): { release: () => void } {
  const handle = openSync(path, "r");
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    closeSync(handle);
  };
  setTimeout(release, afterMs);
  return { release };
}

/** The ds-8 gate flake (B2.4, 2026-12-26): under full-suite load the cache
 * write hit the transient Windows hold once, the refresh answered
 * "cache-write-failed", and the pin path refused a VERIFIED catalog as
 * "OpenRouter pin unavailable". These pins hold that failure window open
 * deterministically — Windows-only, the smallest honest scope (the hold
 * semantics do not exist on Linux). */
test.skipIf(!IS_WINDOWS)("a refresh whose cache target is held open briefly still persists the new catalog", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-openrouter-endpoints-")); roots.push(root);
  const clock = () => new Date("2026-12-07T00:00:00.000Z");
  const mirror = new OpenRouterEndpointsMirror(root, clock);
  expect((await mirror.refresh("a/b", async () => payload)).error).toBeNull();
  const [name] = await readdir(join(root, "openrouter-endpoints"));
  const changed = { data: { id: "a/b", endpoints: [{ tag: "provider/changed", provider_name: "Provider", service_tier: null, pricing: { prompt: "0.0000000416666666666667" } }] } };
  // Released at 5 ms — the atomic write's second attempt (30 ms) absorbs
  // exactly the hold a just-written file's own lingering handle produces.
  const { release } = holdCacheOpen(join(root, "openrouter-endpoints", name), 5);
  try {
    const second = await mirror.refresh("a/b", async () => changed);
    expect(second.error).toBeNull();
    expect(second.snapshot?.catalog.endpoints[0]?.tag).toBe("provider/changed");
    // The replacing rename landed on disk: a fresh mirror over the same root
    // hydrates the NEW catalog, never the pre-hold bytes.
    expect((await new OpenRouterEndpointsMirror(root, clock).getStatus("a/b")).snapshot?.catalog.endpoints[0]?.tag).toBe("provider/changed");
  } finally {
    release();
  }
});

test.skipIf(!IS_WINDOWS)("a cache target held past the whole retry budget fails as cache-write-failed with the previous snapshot kept", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-openrouter-endpoints-")); roots.push(root);
  const clock = () => new Date("2026-12-07T00:00:00.000Z");
  const mirror = new OpenRouterEndpointsMirror(root, clock);
  const first = await mirror.refresh("a/b", async () => payload);
  const [name] = await readdir(join(root, "openrouter-endpoints"));
  // Released at 150 ms — past the retry's whole 0/30/90 ms budget: a
  // permanently held path still fails, at once (the third attempt, ~90 ms),
  // never a hang — and the failure keeps the last good snapshot.
  const { release } = holdCacheOpen(join(root, "openrouter-endpoints", name), 150);
  try {
    const second = await mirror.refresh("a/b", async () => payload);
    expect(second.error).toBe("cache-write-failed");
    expect(second.snapshot).toEqual(first.snapshot);
  } finally {
    release();
  }
});

test("cache-first hydration, single flight and offline retention are per model", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-openrouter-endpoints-")); roots.push(root);
  const mirror = new OpenRouterEndpointsMirror(root, () => new Date("2026-12-07T00:00:00.000Z"));
  expect((await mirror.getStatus("a/b")).snapshot).toBeNull();
  let calls = 0;
  let release!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => { release = resolve; });
  const fetchPayload = () => { calls++; return pending; };
  const first = mirror.refresh("a/b", fetchPayload);
  const second = mirror.refresh("a/b", fetchPayload);
  await Promise.resolve();
  expect((await mirror.getStatus("a/b")).loading).toBe(true);
  release(payload);
  const [one, two] = await Promise.all([first, second]);
  expect(one).toEqual(two);
  expect(calls).toBe(1);
  expect(one.snapshot?.catalog.endpoints[0]?.pricing.prompt).toBe("0.0000000416666666666667");
  const failed = await mirror.refresh("a/b", async () => { throw new Error("offline"); });
  expect(failed.error).toBe("fetch-failed");
  expect(failed.snapshot).toEqual(one.snapshot);
  const restored = new OpenRouterEndpointsMirror(root);
  expect((await restored.getStatus("a/b")).snapshot).toEqual(one.snapshot);
  expect((await restored.getStatus("a/c")).snapshot).toBeNull();
  expect((await restored.refresh("a/b", async () => ({ data: { id: "a/c", endpoints: [] } }))).error).toBe("invalid-catalog");
  expect((await restored.getStatus("a/b")).snapshot).toEqual(one.snapshot);
});
