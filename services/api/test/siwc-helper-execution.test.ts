import { afterEach, expect, it } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHATGPT_PLAN_ENDPOINT } from "@vibe-tavern/domain";
import { createStoreContainer, ProviderOAuthStore } from "@vibe-tavern/db";
import { generateText, streamText, tool } from "ai";
import { z } from "zod";
import { createSiwcLocalHelper } from "../src/domain/providers/siwc/helper-local-runtime.js";
import { startSiwcHeadlessRuntime } from "../src/domain/providers/siwc/helper-headless-runtime.js";
import { createOpenAiPlanInvocation } from "../src/domain/providers/siwc/openai-plan-invocation.js";
import { createOpenAiPlanCatalog } from "../src/domain/providers/siwc/openai-plan-models.js";
import { createSiwcHelperProviderOperations } from "../src/domain/providers/siwc/helper-provider-events.js";
import { createAccountPlanCallRegistry } from "../src/domain/providers/siwc/provider-oauth-account-service.js";
import { createSiwcHelperPlanModel } from "../src/infrastructure/ai/helper-plan-model.js";
import { testFetch } from "./test-fetch-seam.js";

const accountId = "test_registration";
const marker = "synthetic_bearer_only_in_local_fetch";
const model = "gpt-5.2";
const disposals: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose();
});

const completed = { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18 } } };
function eventStream(items: object[]): Response {
  return new Response(items.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

it("routes catalog and streamed Responses through the exact approved device and keeps tools on the server", async () => {
  const headlessDir = await mkdtemp(join(tmpdir(), "vt-siwc-helper-host-"));
  const localDir = await mkdtemp(join(tmpdir(), "vt-siwc-helper-device-"));
  const remote = await createStoreContainer(":memory:", headlessDir);
  const device = await createStoreContainer(":memory:", localDir);
  const remoteOauth = new ProviderOAuthStore(remote.db);
  const headless = await startSiwcHeadlessRuntime({ dataDir: headlessDir, port: 0, oauth: remoteOauth });
  disposals.push(headless.close);
  const requests: { url: string; header: string | null; body: string }[] = [];
  const fetch = testFetch((request, init) => {
    const url = String(request);
    requests.push({ url, header: new Headers(init?.headers).get("authorization"), body: String(init?.body ?? "") });
    if (url === `${CHATGPT_PLAN_ENDPOINT}/models`) return Response.json({ models: [{ slug: model, display_name: "Plan Model", visibility: "list" }] });
    if (url !== `${CHATGPT_PLAN_ENDPOINT}/responses`) throw new Error("Unexpected destination");
    const call = { type: "function_call", id: "fc_1", name: "roll", call_id: "call_1", arguments: "{}", status: "completed" };
    return eventStream([
      { type: "response.created", response: { id: "resp_1", model, created_at: 123, authorization: marker } },
      { type: "response.output_item.added", output_index: 0, item: { id: "msg_1", type: "message" } },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: "Hello" },
      { type: "response.output_item.done", output_index: 0, item: { id: "msg_1", type: "message", content: [] } },
      { type: "response.output_item.added", output_index: 1, item: call },
      { type: "response.output_item.done", output_index: 1, item: call },
      completed,
    ]);
  });
  const listAccounts = async () => [{ accountId, email: null, displayLabel: "Fixture", readiness: "ready" as const, backgroundConsent: false, welcomeAcknowledged: false }];
  const getAccessToken = async (id: string) => {
    expect(id).toBe(accountId);
    return { ok: true as const, accessToken: marker };
  };
  const calls = createAccountPlanCallRegistry();
  const operations = createSiwcHelperProviderOperations({
    invocation: createOpenAiPlanInvocation({ getAccessToken, calls }),
    catalog: createOpenAiPlanCatalog({ getAccessToken, listAccounts, calls, baseFetch: fetch }), fetch,
  });
  const local = createSiwcLocalHelper({ dataDir: localDir, oauth: new ProviderOAuthStore(device.db), listAccounts, calls,
    runAccountExclusive: (_id, action) => action(), operations });
  disposals.push(local.close);
  const pairing = await headless.issuePairing();
  const offer = await local.connect("editor", { code: pairing.code, accountId, forwardPort: headless.port });
  const binding = { kind: "helper" as const, linkId: offer.linkId };
  expect(await headless.catalog.listModels(binding)).toEqual({ ok: false, reason: "helper_not_ready" });
  expect(requests).toEqual([]);
  await local.approve("editor", offer.attemptId, { accountId, instanceId: offer.instanceId, allowPromptTransfer: true });
  expect(await headless.catalog.listModels(binding)).toEqual({ ok: true, models: [{ id: model, label: "Plan Model" }] });
  expect(await headless.catalog.checkBinding({ ...binding, linkId: "other_link" })).toEqual({ ready: false, reason: "helper_not_ready" });

  let toolRuns = 0;
  const linkedModel = createSiwcHelperPlanModel(model, offer.linkId, headless.generate);
  const tools = { roll: tool({ description: "Roll a die", inputSchema: z.object({}), execute: async () => ++toolRuns }) };
  const output = streamText({ model: linkedModel, prompt: "Fixture prompt", tools });
  const wire = JSON.stringify(await Array.fromAsync(output.fullStream));
  expect(await output.text).toBe("Hello");
  expect(wire).not.toContain(marker);
  expect(await output.toolResults).toEqual([expect.objectContaining({ toolName: "roll", output: 1 })]);
  expect((await generateText({ model: linkedModel, prompt: "Fixture test", tools })).text).toBe("Hello");
  expect(toolRuns).toBe(2);
  expect(requests.map((r) => r.url)).toEqual([`${CHATGPT_PLAN_ENDPOINT}/models`, `${CHATGPT_PLAN_ENDPOINT}/responses`, `${CHATGPT_PLAN_ENDPOINT}/responses`]);
  for (const r of requests) {
    expect(r.header).toBe(`Bearer ${marker}`);
    expect(r.body).not.toContain(marker);
  }
  expect(JSON.parse(requests[1]?.body ?? "{}")).toMatchObject({ model, store: false, stream: true, tools: [{ name: "roll", type: "function" }] });
  expect(JSON.stringify(await remoteOauth.listLinks())).not.toContain(marker);
  expect(await remoteOauth.listRegistrations()).toEqual([]);
  expect(await readdir(headlessDir)).not.toContain("local-provider-auth");
});
