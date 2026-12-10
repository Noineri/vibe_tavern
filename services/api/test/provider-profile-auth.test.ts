import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { clientProviderAuthorizationSchema } from "@vibe-tavern/api-contracts";
import { createStoreContainer, ProviderOAuthStore } from "@vibe-tavern/db";
import { CHATGPT_PLAN_ENDPOINT } from "@vibe-tavern/domain";
import { ProviderAdapter } from "../src/api/adapters/provider-adapter.js";
import { createProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { resolveModel } from "../src/infrastructure/ai/provider-executor-utils.js";
import { createApp } from "../src/server/app-factory.js";
import { guardModelDiscovery } from "./model-discovery-guard.js";
import { makeRuntimeApi } from "./routes-test-builders.js";

const OPENAI = { name: "OpenAI", providerPreset: "openai", endpoint: CHATGPT_PLAN_ENDPOINT };
const LOCAL = { authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: "reg_1" } } as const;
const HELPER = { authKind: "chatgpt_plan", planBinding: { kind: "helper", linkId: "link_1" } } as const;
const KEY = { authKind: "api_key" } as const;
const profileResponse = z.object({ id: z.string(), authorization: clientProviderAuthorizationSchema });
const ACCOUNT = {
  id: "reg_1", displayLabel: "Private account", email: "same@example.test",
  clientId: "internal-client-do-not-serialize", subject: "internal-subject-do-not-serialize", issuer: "https://issuer.example.test",
};

guardModelDiscovery("api.openai.com");

async function makeApp() {
  const root = await mkdtemp(join(tmpdir(), "vt-provider-auth-service-"));
  const stores = await createStoreContainer(":memory:", root);
  const oauth = new ProviderOAuthStore(stores.db);
  const service = createProviderProfileService(stores.providers, stores.proxies, undefined, oauth);
  const app = await createApp({ runtime: makeRuntimeApi({ provider: new ProviderAdapter(stores, service) }) });
  const send = (method: "POST" | "PATCH", path: string, body: object) => app.request(path, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return { app, oauth, providers: stores.providers, send, service };
}

describe("provider profile authorization authority", () => {
  test("preserves the API-key save, patch, and explicit activation path", async () => {
    const { app, send, providers, service } = await makeApp();
    const saved = await send("POST", "/api/providers", { ...OPENAI, apiKey: "  legacy-fake-key  " });
    expect(saved.status).toBe(200);
    const dto = await saved.json();
    expect(dto).toMatchObject({ authorization: KEY, hasStoredApiKey: true, coauthorTransport: "chat_completions", isActive: false });
    expect(dto).not.toHaveProperty("apiKey");
    expect(dto).not.toHaveProperty("openRouterModelPreferences");
    const roundTrip = await service.saveProviderProfile({ name: "Round trip", providerPreset: "openai", endpoint: CHATGPT_PLAN_ENDPOINT });
    expect((await service.saveProviderProfile({ ...roundTrip, visionModel: "fallback" })).visionModel).toBe("fallback");
    const { id } = profileResponse.parse(dto);
    const path = `/api/providers/${id}`;
    expect((await send("PATCH", path, { apiKey: "", defaultModel: "selected" })).status).toBe(200);
    expect((await send("POST", "/api/providers", { ...OPENAI, id, name: "Renamed" })).status).toBe(200);
    expect(await providers.getById(id)).toMatchObject({ apiKey: "legacy-fake-key", defaultModel: "selected", name: "Renamed" });
    expect((await app.request(`${path}/activate`, { method: "POST" })).status).toBe(200);
    expect((await providers.getActive())?.id).toBe(id);
  });

  test("rejects incompatible plan credentials, endpoint, preset, mode, and co-author transport before storing anything", async () => {
    const { send, providers, oauth, service } = await makeApp();
    await oauth.saveRegistration(ACCOUNT);
    for (const override of [
      { providerPreset: "openrouter" }, { providerPreset: "OpenAI" },
      { endpoint: "https://outside.example.test/v1" }, { endpoint: `${CHATGPT_PLAN_ENDPOINT}/` },
      { generationMode: "completion" }, { coauthorTransport: "chat_completions" }, { apiKey: "synthetic-key" },
    ]) {
      expect((await send("POST", "/api/providers", { ...OPENAI, authorization: LOCAL, ...override })).status).toBe(400);
    }
    const extra = { ...LOCAL, refreshToken: "do-not-store-this" };
    await expect(service.saveProviderProfile({ ...OPENAI, authorization: extra })).rejects.toMatchObject({ kind: "Validation" });
    expect(await providers.listAll()).toEqual([]);
  });

  test("saves a known local binding but metadata alone cannot activate it, discover models, or invoke the legacy SDK", async () => {
    const { app, send, providers, oauth } = await makeApp();
    const legacy = await providers.create({ ...OPENAI, apiKey: "legacy-fake-key" });
    await providers.activate(legacy.id);
    await oauth.saveRegistration(ACCOUNT);
    const result = await send("POST", "/api/providers", { ...OPENAI, authorization: LOCAL, defaultModel: "chosen" });
    expect(result.status).toBe(200);
    const dto = await result.json();
    expect(dto).toMatchObject({
      endpoint: CHATGPT_PLAN_ENDPOINT, generationMode: "chat", coauthorTransport: "responses",
      hasStoredApiKey: false, defaultModel: "chosen", isActive: false,
    });
    const { id, authorization } = profileResponse.parse(dto);
    expect(authorization).toEqual({
      ...LOCAL, displayLabel: ACCOUNT.displayLabel, email: ACCOUNT.email, readiness: "needs_sign_in",
    });
    expect(JSON.stringify(dto)).not.toContain("do-not-serialize");
    const path = `/api/providers/${id}`;
    expect(await (await app.request(path)).json()).toEqual(dto);
    expect((await app.request(`${path}/activate`, { method: "POST" })).status).toBe(400);
    expect((await app.request(`${path}/models`, { method: "POST" })).status).toBe(400);
    expect(() => resolveModel({ ...OPENAI, apiKey: null, authorization: LOCAL }, "chosen")).toThrow("ChatGPT plan execution is not available");
    expect((await providers.getActive())?.id).toBe(legacy.id);
  });

  test("keeps a detached profile editable without replacing its reference; never binds to a missing or revoked identity", async () => {
    const { send, app, oauth, providers } = await makeApp();
    const detached = await providers.create({ ...OPENAI, authorization: HELPER, coauthorTransport: "responses", defaultModel: "kept" });
    const path = `/api/providers/${detached.id}`;
    await oauth.saveRegistration({ ...ACCOUNT, id: "reg_other", clientId: "issued_other_client" });
    expect((await send("PATCH", path, { authorization: LOCAL })).status).toBe(400);
    expect((await send("PATCH", path, { endpoint: "https://outside.example.test/v1" })).status).toBe(400);
    expect((await send("PATCH", path, { apiKey: "do-not-accept" })).status).toBe(400);
    const renamed = await send("PATCH", path, { name: "Restored" });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({
      name: "Restored", defaultModel: "kept", authorization: { ...HELPER, readiness: "helper_offline", displayLabel: null },
    });
    await oauth.saveRegistration(ACCOUNT);
    await oauth.markRegistrationSignedOut(ACCOUNT.id);
    expect((await send("PATCH", path, { authorization: LOCAL })).status).toBe(400);
    await oauth.saveLink({ id: "link_outbound", alias: "Outbound VT", remoteInstanceId: "other_instance", localAccountId: ACCOUNT.id });
    const outbound = { ...HELPER, planBinding: { ...HELPER.planBinding, linkId: "link_outbound" } };
    expect((await send("POST", "/api/providers", { ...OPENAI, authorization: outbound })).status).toBe(400);
    await oauth.saveLink({ id: "link_1", alias: "Private VT", remoteInstanceId: "owner_instance", localAccountId: null });
    const knownLink = await send("POST", "/api/providers", { ...OPENAI, authorization: HELPER });
    expect(knownLink.status).toBe(200);
    expect(await knownLink.json()).toMatchObject({ authorization: { ...HELPER, readiness: "helper_offline", displayLabel: "Private VT" } });
    await oauth.revokeLink("link_1");
    expect((await send("POST", "/api/providers", { ...OPENAI, authorization: HELPER })).status).toBe(400);
    expect(await (await app.request(path)).json()).toMatchObject({ authorization: { ...HELPER, readiness: "helper_revoked", displayLabel: "Private VT" } });
  });

  test("persists independent OpenRouter model edits through draft and saved routes without exposing key revision", async () => {
    const { app, send, providers, service } = await makeApp();
    const draft = await send("POST", "/api/providers", {
      name: "Router", providerPreset: "openai", endpoint: "https://openrouter.ai/api/v1",
      apiKey: "private-key", bindPerModel: false,
      openRouterModelPreferences: { a: { routeTag: "first" } },
    });
    expect(draft.status).toBe(200);
    const dto = z.record(z.string(), z.unknown()).parse(await draft.json());
    expect(dto.openRouterModelPreferences).toEqual({ a: { routeTag: "first" } });
    expect(dto).not.toHaveProperty("keyRevision");
    const id = profileResponse.parse(dto).id;
    const before = await providers.getById(id);
    const path = `/api/providers/${id}`;
    for (const [patch, expected] of [
      [{ b: { expiryWarningEnabled: true } }, { a: { routeTag: "first" }, b: { expiryWarningEnabled: true } }],
      [{ a: {} }, { a: {}, b: { expiryWarningEnabled: true } }],
    ] as const) {
      const response = await send("PATCH", path, { openRouterModelPreferences: patch });
      expect(response.status).toBe(200);
      expect(z.record(z.string(), z.unknown()).parse(await response.json()).openRouterModelPreferences).toEqual(expected);
    }
    expect((await send("POST", "/api/providers", { id, name: "Renamed", providerPreset: "openai", endpoint: "https://openrouter.ai/api/v1", openRouterModelPreferences: { a: { routeTag: "last" } } })).status).toBe(200);
    expect((await send("PATCH", path, { temperature: 0.8 })).status).toBe(200);
    const stored = await providers.getById(id);
    expect(stored).toMatchObject({ apiKey: "private-key", keyRevision: before?.keyRevision, bindPerModel: false, openRouterModelPreferences: { a: { routeTag: "last" }, b: { expiryWarningEnabled: true } } });
    const read = z.record(z.string(), z.unknown()).parse(await (await app.request(path)).json());
    expect(read.openRouterModelPreferences).toEqual(stored?.openRouterModelPreferences);
    expect(read).not.toHaveProperty("keyRevision");
    expect((await send("PATCH", path, { openRouterModelPreferences: { a: { unknown: true } } })).status).toBe(400);
    await expect(service.updateProviderProfile(id, { openRouterModelPreferences: { a: { warmingEnabled: true } } })).rejects.toMatchObject({ kind: "Validation" });
    for (const override of [
      { endpoint: "https://example.test/api/v1" }, { endpoint: "http://openrouter.ai/api/v1" },
      { endpoint: "https://openrouter.ai/other" }, { providerPreset: "anthropic" }, { generationMode: "completion" },
    ]) {
      expect((await send("PATCH", path, { ...override, openRouterModelPreferences: { a: {} } })).status).toBe(400);
    }
    expect((await providers.getById(id))?.openRouterModelPreferences).toEqual(stored?.openRouterModelPreferences);
  });

  test("serializes the route change with a concurrent endpoint patch", async () => {
    const { service, oauth, providers } = await makeApp();
    await oauth.saveRegistration(ACCOUNT);
    const existing = await providers.create({ ...OPENAI, apiKey: "dormant-fake-key" });
    const change = service.updateProviderProfile(existing.id, { authorization: LOCAL });
    const stalePatch = service.updateProviderProfile(existing.id, { endpoint: "https://outside.example.test/v1" });
    const results = await Promise.allSettled([change, stalePatch]);
    expect(results).toMatchObject([{ status: "fulfilled" }, { status: "rejected", reason: { kind: "Validation" } }]);
    expect(await providers.getById(existing.id)).toMatchObject({
      authorization: LOCAL, endpoint: CHATGPT_PLAN_ENDPOINT, apiKey: null,
    });
    await service.updateProviderProfile(existing.id, { authorization: KEY });
    expect((await providers.getById(existing.id))?.apiKey).toBe("dormant-fake-key");
  });
});
