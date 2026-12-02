/**
 * SO-35 pins: the authorized ChatGPT-plan model catalog and the provider test
 * call through the actual selected route, with the network doubled at the
 * transport.
 *
 * What is pinned, per the plan unit's self-check:
 * 1. The mixed-visibility `models[]` parser fixture — the documented
 *    authenticated catalog shape (`slug`, `display_name`, `visibility ==
 *    "list"`) in server order; the API-key `data[]` surface is NOT a plan
 *    catalog and its parser stays untouched.
 * 2. The pre-request refusals — an unopened (no saved registration /
 *    signed-out) or identity-only (no granted `chatgpt.tokens.use.direct`)
 *    binding, and a helper binding before the wave-4 helper, refuse with the
 *    typed state and perform ZERO requests and ZERO token resolutions; a
 *    profile with no composed transport fails closed like SO-14 pinned.
 * 3. The wire assertions — the listing is exactly one GET of the pinned
 *    `/models` endpoint with the materialized Bearer token (tracked by the
 *    account cancel registry), and the provider test chat rides the pinned
 *    `/responses` POST of the selected route.
 * 4. The cache/favorites boundary — discovery writes the existing saved model
 *    cache through the existing enrichment merge and never picks a model,
 *    writes `defaultModel`, or touches favorites; readiness is never inferred
 *    from `hasStoredApiKey` (the API-key characterization keeps today's
 *    protocol path).
 *
 * fork #2 of services/api/test/openai-plan-model-wrapper.test.ts — the
 * recording fetch, cancel-registry, and SSE fixture doubles (count header
 * there; a third occurrence must unify), reaching this file through fork #1
 * (openai-plan-executors.test.ts).
 *
 * Testing L1:
 * 1. Paths — repo-relative workspace imports; the only filesystem use is the
 *    composition tests' `mkdtemp(join(tmpdir(), "vt-plan-catalog-"))` content
 *    root; no absolute or out-of-repo literals.
 * 2. Restores — the module-level state this file touches is restored: the
 *    transport spy and BOTH composition seams (plan invocation and plan
 *    catalog) are snapshotted at load and restored in afterEach/afterAll; the
 *    composition adapter disposes its own installs. No env or i18n mutation.
 * 3. Determinism — zero sleeps; waits are awaited results, awaited
 *    rejections, or requests captured after settle.
 * 4. Platform — the composition root comes from `node:os tmpdir()`; URL
 *    checks are exact string equality against the pinned endpoint constant.
 * 5. Shared worker pool — every test ARRANGES its own seam state explicitly
 *    (installed catalog/invocation or cleared), so file order in the shared
 *    api process cannot change outcomes; per-test unique tmp roots.
 * 6. Stable state — every assertion reads a settled outcome.
 * 7. Setup cost — no DB except the saved-profile tests' `createDb(":memory:")`
 *    and the composition tests' `createStoreContainer(":memory:", root)`
 *    (template-backed, sub-millisecond); SSE fixtures are in-memory Response
 *    bodies; `guardModelDiscovery("api.openai.com")` pins the zero-network
 *    guarantee at file scope.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ProviderOAuthAccountSummary } from "@vibe-tavern/api-contracts";
import { ProviderOAuthStore, ProviderStore, ProxyStore, QuotaStore, createDb, createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import {
  CHATGPT_PLAN_ENDPOINT,
  COAUTHOR_TRANSPORT,
  EventBus,
  GENERATION_MODE,
  MODEL_FAVORITE_SCOPE,
  PROVIDER_AUTH_KIND,
  PROVIDER_PLAN_BINDING_KIND,
  SIWC_DIRECT_SCOPE,
  type ProviderPlanBinding,
  type StoredProviderProfileRecord,
  type StoredProviderProfileWithAuthorization,
} from "@vibe-tavern/domain";
import { ProviderAdapter } from "../src/api/adapters/provider-adapter.js";
import { createProviderOAuthAdapter } from "../src/api/adapters/provider-oauth-adapter.js";
import { createProviderRoutes } from "../src/api/routes/provider.js";
import { QuotaService } from "../src/domain/quota/quota-service.js";
import { createProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { ProviderOrchestrator } from "../src/domain/providers/provider-orchestrator.js";
import * as transport from "../src/domain/providers/provider-fetch-factory.js";
import type { ProviderFetch } from "../src/domain/providers/provider-fetch-factory.js";
import {
  createOpenAiPlanCatalog,
  getActiveOpenAiPlanCatalog,
  listSavedProfilePlanModels,
  parseOpenAiPlanModelsResponse,
  requireReadyPlanBinding,
  setActiveOpenAiPlanCatalog,
} from "../src/domain/providers/siwc/openai-plan-models.js";
import { createOpenAiPlanInvocation } from "../src/domain/providers/siwc/openai-plan-invocation.js";
import type { OpenAiPlanTokenOutcome } from "../src/domain/providers/siwc/openai-plan-tokens.js";
import type { AccountPlanCallRegistry } from "../src/domain/providers/siwc/provider-oauth-account-service.js";
import type { ProviderOAuthCredentialRecord, ProviderOAuthVault } from "../src/domain/providers/siwc/provider-oauth-vault.js";
import { getActiveOpenAiPlanInvocation, setActiveOpenAiPlanInvocation } from "../src/infrastructure/ai/provider-execution-types.js";
import { isDomainError, type DomainError } from "../src/shared/errors.js";
import { guardModelDiscovery } from "./model-discovery-guard.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";
import { strictTestDouble } from "./strict-test-double.js";

guardModelDiscovery("api.openai.com");

// ─── Fixtures (fork #2 of openai-plan-model-wrapper.test.ts) ────────────────

const ACCOUNT_ID = "acct_catalog_1";
const SYNTHETIC_TOKEN = "vt-synthetic-catalog-token";
const PLAN_MODEL = "gpt-5.2";
const LOCAL_BINDING: ProviderPlanBinding = { kind: PROVIDER_PLAN_BINDING_KIND.local, accountId: ACCOUNT_ID };
const HELPER_BINDING: ProviderPlanBinding = { kind: PROVIDER_PLAN_BINDING_KIND.helper, linkId: "link_catalog_1" };

const READY_FACT: ProviderOAuthAccountSummary = {
  accountId: ACCOUNT_ID,
  displayLabel: "Private account",
  email: "owner@example.test",
  readiness: "ready",
  backgroundConsent: false,
  welcomeAcknowledged: true,
};

const factWith = (readiness: ProviderOAuthAccountSummary["readiness"]): ProviderOAuthAccountSummary => ({ ...READY_FACT, readiness });

/** A saved plan profile exactly as SO-14's route locks it. */
function makePlanProfile(): StoredProviderProfileWithAuthorization {
  return {
    ...makeProviderProfileRow({
      providerPreset: "openai",
      endpoint: CHATGPT_PLAN_ENDPOINT,
      coauthorTransport: COAUTHOR_TRANSPORT.responses,
      generationMode: GENERATION_MODE.chat,
      apiKey: null,
      proxyMode: "direct",
    }),
    authorization: { authKind: PROVIDER_AUTH_KIND.chatgptPlan, planBinding: LOCAL_BINDING },
  };
}

/** The documented authenticated catalog shape, mixed visibility, in server
 * order: two list-visible models around non-list and malformed entries. */
const MIXED_VISIBILITY_BODY = {
  models: [
    { slug: "gpt-5.2", display_name: "GPT-5.2", visibility: "list" },
    { slug: "gpt-5.2-thinking", display_name: "GPT-5.2 Thinking", visibility: "hidden" },
    { slug: "o4-mini", display_name: "o4-mini", visibility: "list" },
    "not-an-object",
    { display_name: "No slug", visibility: "list" },
    { slug: "internal-experimental", display_name: "Experimental", visibility: "unlisted" },
  ],
};

/** A captured outgoing request as the doubled transport received it. */
interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly bodyText: string | null;
}

function makeRecordingFetch(respond: (request: { url: string; init: RequestInit }) => Response): {
  fetch: ProviderFetch;
  requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];
  const sealed: ProviderFetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const requestInit: RequestInit = init ?? {};
      requests.push({
        url,
        method: requestInit.method ?? "GET",
        headers: new Headers(requestInit.headers),
        bodyText: typeof requestInit.body === "string" ? requestInit.body : null,
      });
      return Promise.resolve(respond({ url, init: requestInit }));
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  return { fetch: sealed, requests };
}

interface RecordingRegistry extends AccountPlanCallRegistry {
  readonly trackedAccountIds: string[];
  disposedCount(): number;
}

function makeRecordingRegistry(): RecordingRegistry {
  const trackedAccountIds: string[] = [];
  const aborters = new Set<() => void>();
  let disposed = 0;
  const registry: RecordingRegistry = {
    trackedAccountIds,
    disposedCount: () => disposed,
    track: (accountId, onAbort) => {
      trackedAccountIds.push(accountId);
      aborters.add(onAbort);
      return { dispose: () => { disposed += 1; aborters.delete(onAbort); } };
    },
    abortAllFor: (accountId) => {
      if (!trackedAccountIds.includes(accountId)) return 0;
      let count = 0;
      for (const onAbort of [...aborters]) {
        count += 1;
        onAbort();
      }
      return count;
    },
  };
  return registry;
}

/** A catalog over doubles: recorded account facts, a recorded token supplier
 *  with a fixed outcome queue, and the given transport + registry. */
function makeCatalog(input: {
  accounts?: readonly ProviderOAuthAccountSummary[];
  tokens?: OpenAiPlanTokenOutcome[];
  registry?: AccountPlanCallRegistry;
  fetch: ProviderFetch;
}) {
  const tokenAccountIds: string[] = [];
  const queue = input.tokens ?? [{ ok: true, accessToken: SYNTHETIC_TOKEN }];
  const catalog = createOpenAiPlanCatalog({
    listAccounts: async () => input.accounts ?? [READY_FACT],
    getAccessToken: async (accountId) => {
      tokenAccountIds.push(accountId);
      return queue.length > 1 ? queue.shift() as OpenAiPlanTokenOutcome : queue[0] as OpenAiPlanTokenOutcome;
    },
    baseFetch: input.fetch,
    ...(input.registry !== undefined ? { calls: input.registry } : {}),
  });
  return { catalog, tokenAccountIds };
}

const catalogResponse = (body: unknown, status = 200): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Await an operation expected to REJECT with a DomainError refusal, narrowed
 *  by the real guard (never a cast). */
async function refusalOf(operation: Promise<unknown>): Promise<DomainError> {
  const error = await operation.then(() => null, (err: unknown) => err);
  if (!isDomainError(error)) throw new Error(`expected a DomainError refusal, got: ${String(error)}`);
  return error;
}

// The message item lifecycle the SDK's full generateText pipeline requires
// (fork #1's SSE fixture): created → message item → deltas → completed.
const RESPONSE_CREATED = { type: "response.created", response: { id: "resp_catalog", created_at: 1, model: PLAN_MODEL } };
const OUTPUT_ITEM_ADDED = {
  type: "response.output_item.added",
  output_index: 0,
  item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
};
const textDelta = (delta: string): unknown => ({ type: "response.output_text.delta", item_id: "msg_1", delta });
const RESPONSE_COMPLETED = {
  type: "response.completed",
  response: { usage: { input_tokens: 3, output_tokens: 5, total_tokens: 8 } },
};
const sseResponse = (events: unknown[]): Response =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

/** Install a spy on the provider transport seam so the catalog and the test
 *  call resolve the given fetch (the composition root's proxy boundary). */
let fetchSpy: ReturnType<typeof spyOn> | undefined;
function resolveTransportWith(fetch: ProviderFetch): void {
  fetchSpy?.mockRestore();
  fetchSpy = spyOn(transport, "resolveProviderFetchForProfile").mockResolvedValue(fetch);
}
function restoreTransport(): void {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
}
beforeEach(restoreTransport);
afterEach(restoreTransport);
afterAll(restoreTransport);

// The composition seams: snapshot at load, restored after every test and
// after the file — the shared api test process never inherits a stale install
// (the openai-plan-executors.test.ts pattern, extended to the catalog seam).
const invocationSeamSnapshot = getActiveOpenAiPlanInvocation();
const catalogSeamSnapshot = getActiveOpenAiPlanCatalog();
afterEach(() => {
  setActiveOpenAiPlanInvocation(invocationSeamSnapshot);
  setActiveOpenAiPlanCatalog(catalogSeamSnapshot);
});
afterAll(() => {
  setActiveOpenAiPlanInvocation(invocationSeamSnapshot);
  setActiveOpenAiPlanCatalog(catalogSeamSnapshot);
});

async function makeProviderWorld() {
  const db = await createDb(":memory:");
  const providers = new ProviderStore(db);
  const oauth = new ProviderOAuthStore(db);
  const events = new EventBus();
  const service = createProviderProfileService(providers, new ProxyStore(db), events, oauth);
  const adapter = new ProviderAdapter(strictTestDouble<StoreContainer>({ providers }, "ProviderAdapter stores (plan catalog)"), service);
  return { providers, service, adapter, events, oauth, quota: new QuotaStore(db) };
}

/** A saved plan profile in a real :memory: store with the real service, the
 *  real orchestrator, and the real adapter over it. */
async function makePlanWorld(profileOver: Partial<StoredProviderProfileRecord> = {}) {
  const world = await makeProviderWorld();
  const profile = await world.providers.create({
    name: "Plan profile",
    providerPreset: "openai",
    endpoint: CHATGPT_PLAN_ENDPOINT,
    coauthorTransport: COAUTHOR_TRANSPORT.responses,
    generationMode: GENERATION_MODE.chat,
    apiKey: null,
    proxyMode: "direct",
    ...profileOver,
    authorization: { authKind: PROVIDER_AUTH_KIND.chatgptPlan, planBinding: LOCAL_BINDING },
  });
  return { ...world, orchestrator: new ProviderOrchestrator(world.service), profileId: profile.id };
}

/** Build the double catalog AND install it on the process seam. */
function installCatalog(fetch: ProviderFetch, accounts?: readonly ProviderOAuthAccountSummary[], tokens?: OpenAiPlanTokenOutcome[]): ReturnType<typeof makeCatalog> {
  const made = makeCatalog({ fetch, accounts, tokens, registry: makeRecordingRegistry() });
  setActiveOpenAiPlanCatalog(made.catalog);
  return made;
}

// ─── 1. The mixed-visibility parser fixture ──────────────────────────────────

describe("parseOpenAiPlanModelsResponse (the documented authenticated catalog shape)", () => {
  it("keeps only visibility==list entries in server order, mapping slug→id and display_name→label", () => {
    const parsed = parseOpenAiPlanModelsResponse(MIXED_VISIBILITY_BODY);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.models).toEqual([
      { id: "gpt-5.2", label: "GPT-5.2" },
      { id: "o4-mini", label: "o4-mini" },
    ]);
  });

  it("the API-key data[] surface is not a plan catalog — the parser refuses the wrong shape", () => {
    expect(parseOpenAiPlanModelsResponse({ data: [{ id: "gpt-5.2" }] })).toEqual({ ok: false });
    expect(parseOpenAiPlanModelsResponse(null)).toEqual({ ok: false });
    expect(parseOpenAiPlanModelsResponse({})).toEqual({ ok: false });
  });

  it("a missing display_name falls back to the slug", () => {
    const parsed = parseOpenAiPlanModelsResponse({ models: [{ slug: "gpt-5.2", visibility: "list" }] });
    expect(parsed).toEqual({ ok: true, models: [{ id: "gpt-5.2", label: "gpt-5.2" }] });
  });
});

// ─── 2. The pre-request refusals (zero requests, zero token resolutions) ─────

describe("the catalog refuses not-authorized bindings before any request", () => {
  it("a helper binding is refused helper_not_ready until the wave-4 helper transport", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse(MIXED_VISIBILITY_BODY));
    const registry = makeRecordingRegistry();
    const { catalog, tokenAccountIds } = makeCatalog({ fetch, registry });
    const outcome = await catalog.listModels(HELPER_BINDING);
    expect(outcome).toEqual({ ok: false, reason: "helper_not_ready" });
    expect(requests).toEqual([]);
    expect(tokenAccountIds).toEqual([]);
    expect(registry.trackedAccountIds).toEqual([]);
  });

  it("an unopened binding (no saved registration fact) is refused needs_sign_in with zero requests", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse(MIXED_VISIBILITY_BODY));
    const { catalog, tokenAccountIds } = makeCatalog({ accounts: [], fetch });
    const outcome = await catalog.listModels(LOCAL_BINDING);
    expect(outcome).toEqual({ ok: false, reason: "needs_sign_in" });
    expect(requests).toEqual([]);
    expect(tokenAccountIds).toEqual([]);
  });

  it("an identity-only registration (the direct plan scope never granted) is refused permission_required with zero requests", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse(MIXED_VISIBILITY_BODY));
    const { catalog, tokenAccountIds } = makeCatalog({ accounts: [factWith("permission_required")], fetch });
    const outcome = await catalog.listModels(LOCAL_BINDING);
    expect(outcome).toEqual({ ok: false, reason: "permission_required" });
    expect(requests).toEqual([]);
    expect(tokenAccountIds).toEqual([]);
  });

  it("a signed-out registration reads needs_sign_in from the saved-account facts and is refused", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse(MIXED_VISIBILITY_BODY));
    const { catalog, tokenAccountIds } = makeCatalog({ accounts: [factWith("needs_sign_in")], fetch });
    const outcome = await catalog.listModels(LOCAL_BINDING);
    expect(outcome).toEqual({ ok: false, reason: "needs_sign_in" });
    expect(requests).toEqual([]);
    expect(tokenAccountIds).toEqual([]);
  });

  it("no composed catalog fails closed like SO-14 pinned — typed not_ready, zero requests", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse(MIXED_VISIBILITY_BODY));
    resolveTransportWith(fetch);
    setActiveOpenAiPlanCatalog(undefined);
    const probeError = await refusalOf(requireReadyPlanBinding(LOCAL_BINDING, getActiveOpenAiPlanCatalog()));
    expect(probeError.kind).toBe("Validation");
    expect(probeError.details).toMatchObject({ reason: "not_ready" });
    const modelsError = await refusalOf(listSavedProfilePlanModels(makePlanProfile(), getActiveOpenAiPlanCatalog(), fetch));
    expect(modelsError.details).toMatchObject({ reason: "not_ready" });
    expect(requests).toEqual([]);
  });
});

// ─── 3. Wire assertions at the doubled transport ─────────────────────────────

describe("the authorized catalog wire", () => {
  it("a ready account lists exactly one GET of the pinned /models endpoint with the materialized Bearer token", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse(MIXED_VISIBILITY_BODY));
    const registry = makeRecordingRegistry();
    const { catalog } = makeCatalog({ fetch, registry });
    const outcome = await catalog.listModels(LOCAL_BINDING);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.models).toEqual([
      { id: "gpt-5.2", label: "GPT-5.2" },
      { id: "o4-mini", label: "o4-mini" },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(`${CHATGPT_PLAN_ENDPOINT}/models`);
    expect(requests[0].method).toBe("GET");
    expect(requests[0].headers.get("authorization")).toBe(`Bearer ${SYNTHETIC_TOKEN}`);
    expect(registry.trackedAccountIds).toEqual([ACCOUNT_ID]);
    expect(registry.disposedCount()).toBe(1);
  });

  it("a token refusal after a ready gate performs zero HTTP requests and carries the token outcome reason", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse(MIXED_VISIBILITY_BODY));
    const { catalog, tokenAccountIds } = makeCatalog({ fetch, tokens: [{ ok: false, reason: "needs_sign_in" }] });
    const outcome = await catalog.listModels(LOCAL_BINDING);
    expect(outcome).toEqual({ ok: false, reason: "needs_sign_in" });
    expect(tokenAccountIds).toEqual([ACCOUNT_ID]);
    expect(requests).toEqual([]);
  });

  it("a non-OK catalog response is a credential-free provider_error", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse({ detail: "synthetic outage" }, 503));
    const { catalog } = makeCatalog({ fetch });
    const outcome = await catalog.listModels(LOCAL_BINDING);
    expect(outcome).toEqual({ ok: false, reason: "provider_error" });
    expect(requests).toHaveLength(1);
  });

  it("a 200 body the parser cannot bring onto the catalog shape is a provider_error", async () => {
    const { fetch } = makeRecordingFetch(() => catalogResponse({ data: [{ id: "gpt-5.2" }] }));
    const { catalog } = makeCatalog({ fetch });
    const outcome = await catalog.listModels(LOCAL_BINDING);
    expect(outcome).toEqual({ ok: false, reason: "provider_error" });
  });

  it("a transport network failure is transient", async () => {
    const failing: ProviderFetch = Object.assign(
      () => Promise.reject(new Error("synthetic network failure")),
      { preconnect: globalThis.fetch.preconnect },
    );
    const { catalog } = makeCatalog({ fetch: failing });
    const outcome = await catalog.listModels(LOCAL_BINDING);
    expect(outcome).toEqual({ ok: false, reason: "transient" });
  });
});

// ─── 4. Saved-profile discovery through the real orchestrator and adapter ────

describe("saved-profile discovery through the real seams", () => {
  it("the orchestrator refresh maps the authorized catalog into the existing cache and never picks a model", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse(MIXED_VISIBILITY_BODY));
    resolveTransportWith(fetch);
    const { service, orchestrator, providers, profileId } = await makePlanWorld({ defaultModel: "gpt-5.2" });
    await service.addFavoriteProviderModel(profileId, { modelId: "o4-mini", label: "o4-mini", scope: MODEL_FAVORITE_SCOPE.rp });
    installCatalog(fetch);

    const stored = await providers.getById(profileId);
    if (stored === null) throw new Error("the fixture profile must be stored");
    const models = await orchestrator.refreshProfileModels(stored);

    expect(models.map((model) => ({ id: model.id, label: model.label }))).toEqual([
      { id: "gpt-5.2", label: "GPT-5.2" },
      { id: "o4-mini", label: "o4-mini" },
    ]);
    const cached = await service.getCachedProviderModels(profileId);
    expect(cached?.models.map((model) => ({ id: model.id, label: model.label }))).toEqual([
      { id: "gpt-5.2", label: "GPT-5.2" },
      { id: "o4-mini", label: "o4-mini" },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(`${CHATGPT_PLAN_ENDPOINT}/models`);
    // Cache/favorites unchanged in the seams that own them: the profile's
    // explicit model selection is untouched and the favorite survives.
    expect((await providers.getById(profileId))?.defaultModel).toBe("gpt-5.2");
    expect(await service.listFavoriteProviderModels(profileId, MODEL_FAVORITE_SCOPE.rp)).toMatchObject([{ modelId: "o4-mini" }]);
  });

  it("an identity-only profile's discovery is refused with the typed state and the existing cache is left unchanged", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse(MIXED_VISIBILITY_BODY));
    resolveTransportWith(fetch);
    const { service, orchestrator, providers, profileId } = await makePlanWorld();
    await service.setCachedProviderModels(profileId, [{ id: "kept-model", label: "Kept" }]);
    installCatalog(fetch, [factWith("permission_required")]);

    const stored = await providers.getById(profileId);
    if (stored === null) throw new Error("the fixture profile must be stored");
    const error = await refusalOf(orchestrator.refreshProfileModels(stored));
    expect(error.kind).toBe("Validation");
    expect(error.details).toMatchObject({ reason: "permission_required" });
    const cached = await service.getCachedProviderModels(profileId);
    expect(cached?.models.map((model) => model.id)).toEqual(["kept-model"]);
    expect(requests).toEqual([]);
  });

  it("the adapter's fetch returns the enriched catalog projection and persists the same cache", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse(MIXED_VISIBILITY_BODY));
    resolveTransportWith(fetch);
    const { service, adapter, profileId } = await makePlanWorld();
    installCatalog(fetch);

    const result = await adapter.fetchProviderModels(profileId);
    expect(result.models.map((model) => ({ id: model.id, label: model.label }))).toEqual([
      { id: "gpt-5.2", label: "GPT-5.2" },
      { id: "o4-mini", label: "o4-mini" },
    ]);
    const cached = await service.getCachedProviderModels(profileId);
    expect(cached?.models.map((model) => model.id)).toEqual(["gpt-5.2", "o4-mini"]);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(`${CHATGPT_PLAN_ENDPOINT}/models`);
  });

  it("an API-key profile keeps today's protocol discovery and never consults the plan catalog", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse({ data: [{ id: "key-model" }] }));
    resolveTransportWith(fetch);
    const db = await createDb(":memory:");
    const providers = new ProviderStore(db);
    const service = createProviderProfileService(providers, new ProxyStore(db));
    const profile = await providers.create({
      name: "Key profile",
      providerPreset: "openai",
      endpoint: "https://api-key-endpoint.example.test/v1",
      apiKey: "sk-fixture-key",
      authorization: { authKind: PROVIDER_AUTH_KIND.apiKey },
    });
    const adapter = new ProviderAdapter(strictTestDouble<StoreContainer>({ providers }, "ProviderAdapter stores (key characterization)"), service);
    // Empty account facts AND an empty token queue: a wrongly consulted plan
    // catalog would refuse (needs_sign_in) and fail the discovery loudly.
    const { tokenAccountIds } = installCatalog(fetch, [], []);

    const result = await adapter.fetchProviderModels(profile.id);
    expect(result.models.map((model) => model.id)).toEqual(["key-model"]);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://api-key-endpoint.example.test/v1/models");
    expect(tokenAccountIds).toEqual([]);
  });
});

// ─── 5. The provider test call through the actual selected route ─────────────

describe("the provider test call on a saved plan profile", () => {
  it("an identity-only profile is refused with the typed state before any request", async () => {
    const { fetch, requests } = makeRecordingFetch(() => sseResponse([]));
    resolveTransportWith(fetch);
    const { adapter, profileId } = await makePlanWorld();
    installCatalog(fetch, [factWith("permission_required")]);
    setActiveOpenAiPlanInvocation(undefined);

    const error = await refusalOf(adapter.testProviderChatByProfile(profileId, PLAN_MODEL, COAUTHOR_TRANSPORT.responses));
    expect(error.kind).toBe("Validation");
    expect(error.details).toMatchObject({ reason: "permission_required" });
    expect(requests).toEqual([]);
  });

  it("saves a plan profile and model with quota running, then returns its Test: Hi reply through pinned Responses", async () => {
    const { fetch, requests } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Plan hello."), RESPONSE_COMPLETED]));
    resolveTransportWith(fetch);
    const { adapter, service, events, oauth, quota } = await makeProviderWorld();
    await oauth.saveRegistration({
      id: ACCOUNT_ID, issuer: "https://issuer.example.test", subject: "catalog_test_subject",
      clientId: "catalog_test_client", displayLabel: READY_FACT.displayLabel, email: READY_FACT.email,
    });
    installCatalog(fetch);
    // The test call constructs the model through resolveModel, which reads
    // the SO-31 invocation seam; install a real invocation over the same
    // synthetic token supplier.
    setActiveOpenAiPlanInvocation(createOpenAiPlanInvocation({
      getAccessToken: async () => ({ ok: true, accessToken: SYNTHETIC_TOKEN }),
    }));

    const app = createProviderRoutes(adapter);
    const quotaService = new QuotaService({ quota, profiles: service, events });
    const send = (method: "POST" | "PATCH", path: string, body: object) => app.request(path, {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    try {
      await quotaService.start();
      const created = await send("POST", "/api/providers", {
        name: "Plan profile", providerPreset: "openai", endpoint: CHATGPT_PLAN_ENDPOINT,
        authorization: { authKind: PROVIDER_AUTH_KIND.chatgptPlan, planBinding: LOCAL_BINDING },
      });
      expect(created.status).toBe(200);
      const { id } = z.object({ id: z.string().min(1) }).parse(await created.json());
      const path = `/api/providers/${id}`;

      const saved = await send("PATCH", path, { defaultModel: PLAN_MODEL });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ defaultModel: PLAN_MODEL, hasStoredApiKey: false });

      const tested = await send("POST", `${path}/test-chat`, { model: PLAN_MODEL });
      expect(tested.status).toBe(200);
      expect(await tested.json()).toEqual({ success: true, reply: "Plan hello." });
      expect(quotaService.pendingTimerCount).toBe(0);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
      expect(requests[0].method).toBe("POST");
      expect(requests[0].headers.get("authorization")).toBe(`Bearer ${SYNTHETIC_TOKEN}`);
      expect(JSON.parse(requests[0].bodyText ?? "null")).toMatchObject({ model: PLAN_MODEL, store: false, stream: true });
    } finally {
      quotaService.stop();
    }
  });

  it("the saved-profile connection probe refuses a not-ready binding with the typed state, zero requests", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse(MIXED_VISIBILITY_BODY));
    resolveTransportWith(fetch);
    const { adapter, profileId } = await makePlanWorld();
    installCatalog(fetch, [factWith("needs_sign_in")]);

    const error = await refusalOf(adapter.testProviderProfile(profileId));
    expect(error.kind).toBe("Validation");
    expect(error.details).toMatchObject({ reason: "needs_sign_in" });
    expect(requests).toEqual([]);
  });

  it("the saved-profile connection probe of a ready binding runs through the authorized listing, not an anonymous request", async () => {
    const { fetch, requests } = makeRecordingFetch(() => catalogResponse(MIXED_VISIBILITY_BODY));
    resolveTransportWith(fetch);
    const { adapter, profileId } = await makePlanWorld();
    installCatalog(fetch);

    const probe = await adapter.testProviderProfile(profileId);
    expect(probe).toMatchObject({ success: true, modelCount: 2 });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(`${CHATGPT_PLAN_ENDPOINT}/models`);
    expect(requests[0].headers.get("authorization")).toBe(`Bearer ${SYNTHETIC_TOKEN}`);
  });
});

// ─── 6. The runtime composition installs (and disposes) the catalog ──────────

describe("the SO-24 composition installs the catalog next to the invocation", () => {
  function makeVaultDouble(credential: ProviderOAuthCredentialRecord | null): ProviderOAuthVault {
    return {
      getHostId: async () => "urn:uuid:0d0d9c29-8e4b-4c1a-9f8e-3f5d1a2b3c4d",
      read: async (registrationId) => (registrationId === ACCOUNT_ID ? credential : null),
      save: async () => {},
      remove: async () => {},
    };
  }

  function zeroTrafficFetch(): typeof fetch {
    return Object.assign(
      (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        void init;
        void input;
        return Promise.reject(new Error("the composition fixture must make zero OpenAI traffic outside the doubled transport"));
      },
      { preconnect: globalThis.fetch.preconnect },
    );
  }

  async function saveRegistration(oauth: ProviderOAuthStore): Promise<void> {
    await oauth.saveRegistration({
      id: ACCOUNT_ID,
      issuer: "https://auth.openai.com",
      subject: "user_fixture",
      clientId: "oaiapp_fixture_client",
      email: "owner@example.test",
      displayLabel: "Private account",
    });
  }

  it("a composed adapter serves discovery from the vault-backed account facts and disposes its own install", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-plan-catalog-"));
    const container = await createStoreContainer(":memory:", root);
    const credential: ProviderOAuthCredentialRecord = {
      registrationId: ACCOUNT_ID,
      issuer: "https://auth.openai.com",
      subject: "user_fixture",
      clientId: "oaiapp_fixture_client",
      accessToken: "vt-vault-catalog-token",
      refreshToken: "vt-vault-refresh-token",
      idToken: "vt-vault-id-token",
      expiresAt: "2036-01-01T00:00:00.000Z",
      scopes: ["openid", "profile", "email", "offline_access", "resource.invoke", SIWC_DIRECT_SCOPE],
    };
    await saveRegistration(new ProviderOAuthStore(container.db));

    const adapter = createProviderOAuthAdapter({ stores: container, dataDir: root, vault: makeVaultDouble(credential), fetch: zeroTrafficFetch() });
    try {
      expect(getActiveOpenAiPlanCatalog()).toBeDefined();
      expect(getActiveOpenAiPlanInvocation()).toBeDefined();

      // Discovery through the composed catalog: the vault token materializes
      // at the doubled transport's Bearer header — never the ambient fetch.
      const { fetch, requests } = makeRecordingFetch(() => catalogResponse(MIXED_VISIBILITY_BODY));
      const catalog = getActiveOpenAiPlanCatalog();
      if (catalog === undefined) throw new Error("the composition must install the catalog seam");
      const outcome = await catalog.listModels(LOCAL_BINDING, fetch);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.models.map((model) => model.id)).toEqual(["gpt-5.2", "o4-mini"]);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe(`${CHATGPT_PLAN_ENDPOINT}/models`);
      expect(requests[0].headers.get("authorization")).toBe("Bearer vt-vault-catalog-token");
    } finally {
      await adapter.dispose();
    }
    // Lifecycle symmetry is itself a pin: disposing the adapter uninstalls its
    // OWN installs from the process seams (the executors flagship pattern).
    expect(getActiveOpenAiPlanCatalog()).toBeUndefined();
  });

  it("a composed adapter without the granted direct scope refuses discovery before any request", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-plan-catalog-"));
    const container = await createStoreContainer(":memory:", root);
    const identityOnly: ProviderOAuthCredentialRecord = {
      registrationId: ACCOUNT_ID,
      issuer: "https://auth.openai.com",
      subject: "user_fixture",
      clientId: "oaiapp_fixture_client",
      accessToken: "vt-vault-identity-token",
      refreshToken: null,
      idToken: "vt-vault-id-token",
      expiresAt: "2036-01-01T00:00:00.000Z",
      scopes: ["openid", "profile", "email", "offline_access", "resource.invoke"],
    };
    await saveRegistration(new ProviderOAuthStore(container.db));
    const zeroTraffic = zeroTrafficFetch();

    const adapter = createProviderOAuthAdapter({ stores: container, dataDir: root, vault: makeVaultDouble(identityOnly), fetch: zeroTraffic });
    try {
      const catalog = getActiveOpenAiPlanCatalog();
      if (catalog === undefined) throw new Error("the composition must install the catalog seam");
      const outcome = await catalog.listModels(LOCAL_BINDING, zeroTraffic);
      expect(outcome).toEqual({ ok: false, reason: "permission_required" });
    } finally {
      await adapter.dispose();
    }
  });
});
