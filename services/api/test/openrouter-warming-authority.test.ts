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

const profileSchema = z.object({ id: z.string(), openRouterModelPreferences: z.record(z.string(), z.object({
  routeTag: z.string().nullable().optional(), warmingEnabled: z.boolean().optional(),
  warmingLimitUsd: z.string().optional(), warmingLimitMinutes: z.string().optional(),
})) });

test("explicit warming intent survives stale model-scoped editor saves", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-warming-authority-"));
  const stores = await createStoreContainer(":memory:", root);
  const service = createProviderProfileService(stores.providers, stores.proxies);
  const app = await createApp({ runtime: makeRuntimeApi({ provider: new ProviderAdapter(stores, service) }) });
  const send = (method: string, path: string, body: object) => app.request(path, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const created = await send("POST", "/api/providers", {
    name: "Router", providerPreset: "openai", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture",
    openRouterModelPreferences: { model: { routeTag: "route", warmingEnabled: true, warmingLimitUsd: "0.1", warmingLimitMinutes: "10" } },
  });
  expect(created.status).toBe(200);
  const draft = profileSchema.parse(await created.json());
  expect(draft.openRouterModelPreferences.model?.warmingEnabled).toBeUndefined();
  const path = `/api/providers/${draft.id}`;
  const intent = `${path}/openrouter-warming`;
  expect((await send("PATCH", intent, { model: "model", warmingEnabled: true })).status).toBe(200);
  const stale = profileSchema.parse(await (await app.request(path)).json());
  expect(stale.openRouterModelPreferences.model?.warmingEnabled).toBe(true);
  expect((await send("PATCH", intent, { model: "model", warmingEnabled: false })).status).toBe(200);
  expect((await send("PATCH", path, { openRouterModelPreferences: { model: { ...stale.openRouterModelPreferences.model, routeTag: "other" } } })).status).toBe(200);
  const read = profileSchema.parse(await (await app.request(path)).json());
  expect(read.openRouterModelPreferences.model).toMatchObject({ routeTag: "other", warmingEnabled: false });
});
