import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";

const roots: string[] = [];
afterAll(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });
const payload = { data: { id: "a/b", endpoints: [{ tag: "provider/global", provider_name: "Provider", service_tier: null, pricing: { prompt: "0.0000000416666666666667" } }] } };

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
