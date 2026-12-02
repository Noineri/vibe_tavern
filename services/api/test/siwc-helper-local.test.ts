import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHATGPT_PLAN_ENDPOINT, SIWC_DIRECT_SCOPE } from "@vibe-tavern/domain";
import { SIWC_ISSUER } from "../src/domain/providers/siwc/oidc-discovery.js";
import { createStoreContainer, ProviderOAuthStore } from "@vibe-tavern/db";
import { createProviderOAuthAdapter } from "../src/api/adapters/provider-oauth-adapter.js";
import { ProviderAdapter } from "../src/api/adapters/provider-adapter.js";
import { createProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { startSiwcHeadlessRuntime } from "../src/domain/providers/siwc/helper-headless-runtime.js";
import { type ProviderOAuthCredentialRecord, type ProviderOAuthVault } from "../src/domain/providers/siwc/provider-oauth-vault.js";
import { getActiveOpenAiPlanCatalog, setActiveOpenAiPlanCatalog } from "../src/domain/providers/siwc/openai-plan-models.js";
import { getActiveOpenAiPlanInvocation, setActiveOpenAiPlanInvocation } from "../src/infrastructure/ai/provider-execution-types.js";
import { testFetch } from "./test-fetch-seam.js";

const ACCOUNT = "registration_work";
const OTHER_ACCOUNT = "registration_personal";
const OWNER = "owner_browser";
const disposals: (() => void | Promise<void>)[] = [];

async function disposeFixtures() {
  for (const dispose of disposals.splice(0).reverse()) await dispose();
}
afterEach(disposeFixtures);
afterAll(disposeFixtures);

async function setup(provider?: (url: string, init?: RequestInit) => Response) {
  const priorInvocation = getActiveOpenAiPlanInvocation();
  const priorCatalog = getActiveOpenAiPlanCatalog();
  disposals.push(() => { setActiveOpenAiPlanInvocation(priorInvocation); setActiveOpenAiPlanCatalog(priorCatalog); });
  const localDir = await mkdtemp(join(tmpdir(), "vt-siwc-local-"));
  const remoteDir = await mkdtemp(join(tmpdir(), "vt-siwc-remote-"));
  const localData = await createStoreContainer(":memory:", localDir);
  const remoteData = await createStoreContainer(":memory:", remoteDir);
  const localRows = new ProviderOAuthStore(localData.db);
  const remoteRows = new ProviderOAuthStore(remoteData.db);
  const headlessRuntime = async () => {
    const helper = await startSiwcHeadlessRuntime({ dataDir: remoteDir, port: 0, oauth: remoteRows, displayLabel: "Remote Fixture" });
    disposals.push(helper.close);
    return helper;
  };
  const credentials = new Map<string, ProviderOAuthCredentialRecord>();
  const vault: ProviderOAuthVault = {
    getHostId: async () => { throw new Error("Helper must not request the OAuth host identity"); },
    read: async (id) => credentials.get(id) ?? null,
    save: async (item) => { credentials.set(item.registrationId, item); },
    remove: async (id) => { credentials.delete(id); },
  };
  for (const id of [ACCOUNT, OTHER_ACCOUNT]) {
    const record = {
      registrationId: id, subject: `subject_${id}`, issuer: SIWC_ISSUER, clientId: `client_${id}`,
      accessToken: `synthetic_access_${id}`, refreshToken: null, idToken: `synthetic_identity_${id}`,
      expiresAt: "2099-01-01T00:00:00.000Z", scopes: [SIWC_DIRECT_SCOPE],
    };
    await vault.save(record);
    await localRows.saveRegistration({ id, issuer: record.issuer, clientId: record.clientId,
      subject: record.subject, displayLabel: "Same label", email: "same@example.invalid" });
  }
  const calls: string[] = [];
  const localRuntime = () => {
    const api = createProviderOAuthAdapter({ stores: localData, dataDir: localDir, vault, fetch: testFetch((request, init) => {
      calls.push(String(request));
      return provider?.(String(request), init) ?? new Response(null, { status: 500 });
    }) });
    disposals.push(api.dispose);
    if (!api.helperLocal) throw new Error("Missing sign-in device helper API");
    return { api, local: api.helperLocal };
  };
  const appHeadless = async () => {
    const headless = await headlessRuntime();
    const api = createProviderOAuthAdapter({ stores: remoteData, dataDir: remoteDir, headless });
    disposals.push(api.dispose);
    const profiles = createProviderProfileService(remoteData.providers, remoteData.proxies, undefined, remoteRows);
    return { api, headless, profiles, providers: new ProviderAdapter(remoteData, profiles) };
  };
  return { localRows, remoteRows, credentials, calls, localRuntime, headlessRuntime, appHeadless };
}

function approve(instanceId: string, accountId = ACCOUNT) {
  return { instanceId, accountId, allowPromptTransfer: true as const };
}

describe("the helper on the sign-in device", () => {
  it("does not persist a pair before the same owner approves the exact account and remote instance", async () => {
    const f = await setup();
    const headless = await f.headlessRuntime();
    const { api, local } = f.localRuntime();
    const issued = await headless.issuePairing();
    const offer = await local.connect(OWNER, { accountId: ACCOUNT, code: issued.code, forwardPort: headless.port });
    expect(offer).toMatchObject({ instanceId: issued.instanceId, linkId: issued.linkId, displayLabel: "Remote Fixture" });
    expect(await f.localRows.listLinks()).toEqual([]);
    expect(await f.remoteRows.listLinks()).toEqual([]);
    await expect(local.approve("other_browser", offer.attemptId, approve(offer.instanceId))).rejects.toMatchObject({ kind: "NotFound" });
    await expect(local.approve(OWNER, offer.attemptId, approve(offer.instanceId, OTHER_ACCOUNT))).rejects.toMatchObject({ kind: "Conflict" });
    await expect(local.approve(OWNER, offer.attemptId, approve("other_server"))).rejects.toMatchObject({ kind: "Conflict" });
    expect(await f.remoteRows.listLinks()).toEqual([]);
    expect(await local.approve(OWNER, offer.attemptId, approve(offer.instanceId))).toEqual({ linkId: issued.linkId, connected: true });
    expect(await f.localRows.getLink(issued.linkId)).toMatchObject({ localAccountId: ACCOUNT, remoteInstanceId: issued.instanceId });
    expect((await api.status()).links[0]?.readiness).toBe("ready");
    expect((await f.remoteRows.getLink(issued.linkId))?.localAccountId).toBeNull();
    expect(f.calls).toEqual([]);
  });

  it("requires fresh enrollment after restart, rejects another saved account, and tears down on sign-out", async () => {
    const f = await setup();
    const first = await f.headlessRuntime();
    const left = f.localRuntime();
    const issued = await first.issuePairing();
    const offer = await left.local.connect(OWNER, { accountId: ACCOUNT, code: issued.code, forwardPort: first.port });
    await left.local.approve(OWNER, offer.attemptId, approve(offer.instanceId));
    expect((await first.listLinks())[0]?.readiness).toBe("ready");
    await left.api.dispose();
    await first.close();
    const right = f.localRuntime();
    const second = await f.headlessRuntime();
    expect((await second.listLinks())[0]?.readiness).toBe("helper_offline");
    expect((await right.api.status()).links[0]?.readiness).toBe("helper_offline");
    const reconnect = await second.issuePairing(issued.linkId);
    expect(reconnect.instanceId).toBe(issued.instanceId);
    const input = { accountId: ACCOUNT, code: reconnect.code, forwardPort: second.port, linkId: issued.linkId };
    await expect(right.local.connect(OWNER, { ...input, accountId: OTHER_ACCOUNT })).rejects.toMatchObject({ kind: "Conflict" });
    const offeredAgain = await right.local.connect(OWNER, input);
    expect(await right.local.approve(OWNER, offeredAgain.attemptId, approve(offeredAgain.instanceId))).toEqual({ linkId: issued.linkId, connected: true });
    expect((await second.listLinks())[0]?.readiness).toBe("ready");
    expect(await right.api.signOut(ACCOUNT)).toEqual({ status: "signed_out", revocation: "unconfirmed" });
    expect((await right.api.status()).links[0]?.readiness).toBe("helper_offline");
    await expect(right.local.connect(OWNER, input)).rejects.toMatchObject({ kind: "Conflict" });
    expect(f.credentials.has(OTHER_ACCOUNT)).toBe(true);
    expect(f.credentials.has(ACCOUNT)).toBe(false);
    expect(f.calls).toEqual([]);
  });

  it("uses the approved binding for saved profile activation, model discovery and test chat", async () => {
    const model = "gpt-5.2";
    const f = await setup((url, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer synthetic_access_${ACCOUNT}`);
      if (url === `${CHATGPT_PLAN_ENDPOINT}/models`) return Response.json({ models: [{ slug: model, display_name: "Plan model", visibility: "list" }] });
      expect(url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
      const frames = [
        { type: "response.created", response: { id: "resp_1", model, created_at: 123 } },
        { type: "response.output_item.added", output_index: 0, item: { id: "msg_1", type: "message" } },
        { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", delta: "Via helper" },
        { type: "response.completed", response: {} },
      ];
      return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    });
    const { local } = f.localRuntime();
    const { headless, profiles, providers } = await f.appHeadless();
    const issued = await headless.issuePairing();
    const offer = await local.connect(OWNER, { accountId: ACCOUNT, code: issued.code, forwardPort: headless.port });
    await local.approve(OWNER, offer.attemptId, approve(offer.instanceId));
    const profile = await profiles.saveProviderProfile({ name: "Helper", providerPreset: "openai", defaultModel: model,
      authorization: { authKind: "chatgpt_plan", planBinding: { kind: "helper", linkId: issued.linkId } } });
    expect(f.calls).toEqual([]);
    expect((await profiles.activateProviderProfile(profile.id)).id).toBe(profile.id);
    expect((await providers.fetchProviderModels(profile.id)).models.map((option) => option.id)).toEqual([model]);
    expect(await providers.testProviderChatByProfile(profile.id, model)).toEqual({ success: true, reply: "Via helper" });
    expect(f.calls).toEqual([`${CHATGPT_PLAN_ENDPOINT}/models`, `${CHATGPT_PLAN_ENDPOINT}/responses`]);
    await headless.revokeLink(issued.linkId);
    await expect(providers.testProviderChatByProfile(profile.id, model)).rejects.toMatchObject({ details: { reason: "helper_not_ready" } });
    expect(f.calls).toHaveLength(2);
  });

  it("a cancelled offer never authorizes the socket or persists a registration link", async () => {
    const f = await setup();
    const headless = await f.headlessRuntime();
    const { local } = f.localRuntime();
    const issued = await headless.issuePairing();
    const request = { accountId: ACCOUNT, code: issued.code, forwardPort: headless.port };
    const offer = await local.connect(OWNER, request);
    await local.cancel(OWNER, offer.attemptId);
    await expect(local.approve(OWNER, offer.attemptId, approve(offer.instanceId))).rejects.toMatchObject({ kind: "NotFound" });
    await expect(local.connect(OWNER, request)).rejects.toMatchObject({ kind: "Conflict" });
    expect(await headless.listLinks()).toEqual([]);
    expect(await f.localRows.listLinks()).toEqual([]);
    expect(await f.remoteRows.listLinks()).toEqual([]);
  });
});
