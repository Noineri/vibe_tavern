import { expect, it } from "bun:test";
import { Hono } from "hono";
import { generateText } from "ai";
import { CHATGPT_PLAN_ENDPOINT } from "@vibe-tavern/domain";
import { createMobileAuthMiddleware } from "../src/domain/mobile-access/mobile-auth.js";
import { createOpenAiPlanInvocation } from "../src/domain/providers/siwc/openai-plan-invocation.js";
import { createOpenAiPlanCatalog } from "../src/domain/providers/siwc/openai-plan-models.js";
import { createSiwcHelperPlanModel } from "../src/infrastructure/ai/helper-plan-model.js";
import { testFetch } from "./test-fetch-seam.js";

it("requires current header authorization or a direct localhost peer only for plan operations", async () => {
  let bearer = "mobile_fixture_id";
  const binding = { kind: "local", accountId: "fixture" } as const;
  const remote = "192.0.2.10";
  const traffic: string[] = [];
  const fetch = testFetch((url) => { traffic.push(String(url)); return Response.json({ models: [] }); });
  const getAccessToken = async () => ({ ok: true as const, accessToken: "synthetic_plan_grant" });
  const listAccounts = async () => [{ ...binding, email: null, displayLabel: "Fixture", readiness: "ready" as const, backgroundConsent: false, welcomeAcknowledged: false }];
  const invocation = createOpenAiPlanInvocation({ getAccessToken });
  const catalog = createOpenAiPlanCatalog({ getAccessToken, listAccounts, baseFetch: fetch });
  const helper = createSiwcHelperPlanModel("gpt-5.2", "link_fixture", (_link, _body, _emit, fail) => {
    traffic.push("helper_dispatch");
    fail("helper_unavailable");
    return () => undefined;
  });
  const app = new Hono<{ Bindings: { remoteIp: string }; Variables: { remoteIp: string } }>();
  app.use("*", async (c, next) => { c.set("remoteIp", c.env.remoteIp); await next(); });
  app.use("*", createMobileAuthMiddleware({ token: () => bearer, enforceWhenTokenMissing: true }));
  app.onError((error, c) => {
    if ("kind" in error && error.kind === "Unauthorized") return c.json({ reason: error.message }, 401);
    return c.json({ reason: error.message }, 502);
  });
  app.get("/api/key", (c) => c.text("ordinary key request"));
  app.get("/api/catalog", async (c) => c.json(await catalog.listModels(binding)));
  app.get("/api/plan", async (c) => invocation.transportFetch(binding.accountId, fetch)(`${CHATGPT_PLAN_ENDPOINT}/responses`, {
    method: "POST", body: JSON.stringify({ model: "gpt-5.2", input: [] }),
  }));
  app.get("/api/helper", async (c) => {
    await generateText({ model: helper, prompt: "Hello" });
    return c.text("unexpected");
  });
  app.get("/api/rotate", async () => {
    bearer = "new_fixture_id";
    return invocation.transportFetch(binding.accountId, fetch)(`${CHATGPT_PLAN_ENDPOINT}/responses`, {
      method: "POST", body: JSON.stringify({ model: "gpt-5.2", input: [] }),
    });
  });
  const req = async (path: string, ip = remote, headers?: Record<string, string>) =>
    app.request(`http://127.0.0.1${path}`, { headers }, { remoteIp: ip });
  expect((await req(`/api/key?token=${bearer}`)).status).toBe(200);
  for (const path of ["/api/catalog", "/api/plan", "/api/helper"]) {
    expect((await req(`${path}?token=${bearer}`)).status).toBe(401);
  }
  expect((await req("/api/plan", "127.0.0.1", { "Forwarded": "for=127.0.0.1" })).status).toBe(401);
  expect(traffic).toEqual([]);
  expect((await req("/api/catalog", remote, { Authorization: `Bearer ${bearer}` })).status).toBe(200);
  expect((await req("/api/plan", "127.0.0.1")).status).toBe(200);
  expect(traffic).toEqual([`${CHATGPT_PLAN_ENDPOINT}/models`, `${CHATGPT_PLAN_ENDPOINT}/responses`]);

  expect((await req("/api/rotate", remote, { Authorization: `Bearer ${bearer}` })).status).toBe(401);
  expect(traffic).toHaveLength(2);
});
