/**
 * ORR-64 — limit-only saves must not reset a warm episode.
 *
 * The ORR-63 revoke hook (`revokeWarming`) fires on every profile update.
 * This file pins the narrowed trigger: a limit-only or cosmetic save keeps
 * the episode (no revoke), while a route-tag change, a cache change, or a
 * warming flip still revokes.
 */
import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createStoreContainer } from "@vibe-tavern/db";
import { ProviderAdapter } from "../src/api/adapters/provider-adapter.js";
import { createProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { createApp } from "../src/server/app-factory.js";
import { makeRuntimeApi } from "./routes-test-builders.js";

const profileSchema = z.object({ id: z.string() });

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "vt-warming-cap-keep-"));
  const stores = await createStoreContainer(":memory:", root);
  const revoked: Array<{ profileId: string; model: string }> = [];
  const service = createProviderProfileService(
    stores.providers,
    stores.proxies,
    undefined,
    undefined,
    (profileId, model) => { revoked.push({ profileId, model }); },
  );
  const app = await createApp({ runtime: makeRuntimeApi({ provider: new ProviderAdapter(stores, service) }) });
  const send = (method: string, path: string, body: object) => app.request(path, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const created = await send("POST", "/api/providers", {
    name: "Router",
    providerPreset: "openrouter",
    endpoint: "https://openrouter.ai/api/v1",
    apiKey: "fixture",
    defaultModel: "model",
    openRouterModelPreferences: {
      model: { routeTag: "route", warmingEnabled: true, warmingLimitUsd: "0.10", warmingLimitMinutes: "30" },
    },
  });
  expect(created.status).toBe(200);
  const profile = profileSchema.parse(await created.json());
  const path = `/api/providers/${profile.id}`;
  return { path, send, revoked, read: () => stores.providers.getById(profile.id) };
}

test("a limit-only save keeps the warm episode alive", async () => {
  const { path, send, revoked } = await setup();
  const response = await send("PATCH", path, {
    openRouterModelPreferences: {
      model: { routeTag: "route", warmingEnabled: true, warmingLimitUsd: "0.25", warmingLimitMinutes: "45" },
    },
  });
  expect(response.status).toBe(200);
  expect(revoked).toEqual([]);
});

test("a cosmetic save keeps the warm episode alive", async () => {
  const { path, send, revoked } = await setup();
  const response = await send("PATCH", path, { name: "Renamed router" });
  expect(response.status).toBe(200);
  expect(revoked).toEqual([]);
});

test("a route-tag change revokes the episode", async () => {
  const { path, send, revoked } = await setup();
  const response = await send("PATCH", path, {
    openRouterModelPreferences: {
      model: { routeTag: "other", warmingEnabled: true, warmingLimitUsd: "0.10", warmingLimitMinutes: "30" },
    },
  });
  expect(response.status).toBe(200);
  expect(revoked).toEqual([{ profileId: path.split("/").at(-1)!, model: "model" }]);
});

test("a cache-settings change revokes the episode", async () => {
  const { path, send, revoked } = await setup();
  const response = await send("PATCH", path, {
    openRouterModelPreferences: {
      model: {
        routeTag: "route",
        cache: { enabled: true, ttl: "5m" },
        warmingEnabled: true,
        warmingLimitUsd: "0.10",
        warmingLimitMinutes: "30",
      },
    },
  });
  expect(response.status).toBe(200);
  expect(revoked).toHaveLength(1);
  expect(revoked[0]?.model).toBe("model");
});

test("an explicit warming OFF intent still revokes", async () => {
  const { path, send, revoked } = await setup();
  const response = await send("PATCH", `${path}/openrouter-warming`, { model: "model", warmingEnabled: false });
  expect(response.status).toBe(200);
  expect(revoked).toHaveLength(1);
  expect(revoked[0]?.model).toBe("model");
});

test("cadence and cap patches keep other saved fields, models and explicit OFF intent", async () => {
  const { path, send, revoked, read } = await setup();
  const intent = (warmingEnabled: boolean) => send("PATCH", `${path}/openrouter-warming`, { model: "model", warmingEnabled });
  const patch = (openRouterModelPreferences: object) => send("PATCH", path, { openRouterModelPreferences });
  expect((await intent(true)).status).toBe(200);
  revoked.length = 0;
  expect((await patch({ model: { warmingIntervalSeconds: 420 }, other: { routeTag: "other" } })).status).toBe(200);
  expect((await read())?.openRouterModelPreferences?.model).toMatchObject({ routeTag: "route", warmingEnabled: true, warmingLimitUsd: "0.10", warmingLimitMinutes: "30", warmingIntervalSeconds: 420 });
  expect(revoked.map(({ model }) => model)).toEqual(["other"]);
  expect((await patch({ model: { warmingCaps: { usd: "0.4", attempts: 8 } } })).status).toBe(200);
  expect((await intent(false)).status).toBe(200);
  expect((await patch({ model: { warmingEnabled: true, warmingLimitMinutes: "30", warmingCaps: { usd: null, attempts: 8 } } })).status).toBe(200);
  const saved = (await read())?.openRouterModelPreferences;
  expect(saved?.model).toMatchObject({ routeTag: "route", warmingEnabled: false, warmingLimitMinutes: "30", warmingIntervalSeconds: 420, warmingCaps: { usd: null, attempts: 8 } });
  expect(saved?.other?.routeTag).toBe("other");
  expect((await intent(true)).status).toBe(200);
  expect((await read())?.openRouterModelPreferences?.model?.warmingEnabled).toBe(true);
});
