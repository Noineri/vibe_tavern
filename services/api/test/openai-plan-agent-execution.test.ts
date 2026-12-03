/**
 * SO-33 end-to-end pins: the agent hosts — Sidechat (`experience-copilot`)
 * and Co-Author (`script-agent`) — consume the SAME `buildAgentProviderDeps`
 * resolution seams and run the SAME generic `streamAgentTurn` loop, so the
 * agent dep layer is the one seam this file drives. A plan-bound EFFECTIVE
 * profile (the profile the turn itself resolved, never the RP active one)
 * executes through the SO-31/SO-32 plan Responses route with the network
 * doubled at the transport; cancel custody stays the turn's own; the trace
 * rides the same transport and records the actual plan request.
 *
 * fork #2 of services/api/test/openai-plan-executors.test.ts (itself fork #1
 * of openai-plan-model-wrapper.test.ts) — the recording/gated/parked fetch,
 * invocation, and SSE fixture doubles. Named deviations: profiles are
 * persisted through the REAL provider store (the production seams read them);
 * the token supplier routes per binding account (the wrong-profile guard);
 * the streaming-only chat-completions double drops the executor's
 * non-streaming branch (the agent loop always streams). A third occurrence
 * must unify.
 * forks: 1 — services/api/test/openai-plan-assistant-execution.test.ts
 * (SO-34: the assistant/editor/regex/structured/describe seams over the
 * production createAiAssistantDeps).
 *
 * Testing L1:
 * 1. Paths — repo-relative workspace imports; filesystem use is per-test
 *    `mkdtemp(join(tmpdir(), "vt-plan-agent-…"))` store/trace roots; no
 *    absolute or out-of-repo literals.
 * 2. Restores — the transport spy in beforeEach/afterEach/afterAll (the
 *    attachment-media pattern), the plan-invocation composition seam
 *    (snapshot at load, restored in afterEach and afterAll), and
 *    `VT_AGENT_TRACE_DIR` (snapshot, restored in afterEach and afterAll, with
 *    the trace roots removed afterAll). No env or i18n mutation otherwise.
 * 3. Determinism — zero sleeps; waits are parked deferred promises (the gated
 *    fetch resolves `called` when the request arrives and `abortObserved`
 *    when the composed transport saw the abort) and generator event pulls
 *    (the abort mid-drain is observed at the loop's own per-chunk check).
 * 4. Platform — roots come from `node:os tmpdir()`; URL checks are exact
 *    string equality against the pinned endpoint constant.
 * 5. Shared worker pool — every test ARRANGES its own seam state explicitly
 *    (installed invocation or cleared) so file order in the shared api
 *    process cannot change outcomes; per-test unique tmp roots.
 * 6. Stable state — every assertion reads a settled outcome (awaited drains,
 *    awaited rejections, captured requests after settle, flushed trace files).
 * 7. Setup cost — the per-test store rides the `createStoreContainer
 *    (":memory:", root)` template (sub-millisecond); SSE fixtures are
 *    in-memory Response bodies; no listeners of our own.
 */

import { afterAll, afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHATGPT_PLAN_ENDPOINT,
  COAUTHOR_TRANSPORT,
  GENERATION_MODE,
  PROVIDER_AUTH_KIND,
  PROVIDER_PLAN_BINDING_KIND,
} from "@vibe-tavern/domain";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { createOpenAiPlanInvocation, type OpenAiPlanInvocation } from "../src/domain/providers/siwc/openai-plan-invocation.js";
import * as transport from "../src/domain/providers/provider-fetch-factory.js";
import type { ProviderFetch } from "../src/domain/providers/provider-fetch-factory.js";
import { getActiveOpenAiPlanInvocation, setActiveOpenAiPlanInvocation } from "../src/infrastructure/ai/provider-execution-types.js";
import { buildAgentProviderDeps } from "../src/api/adapters/experience-copilot-provider-deps.js";
import { resolveBuiltinCopilotProfile } from "../src/domain/interactive/copilot/experience-copilot-module.js";
import type { CompletedAgentTurn } from "../src/domain/agent/agent-own-model.js";
import {
  streamAgentTurn,
  type AgentStreamDeps,
  type AgentStreamEvent,
  type AgentStreamSeams,
} from "../src/domain/agent/agent-stream.js";

// ─── Fixtures (fork #2 of openai-plan-executors.test.ts) ────────────────────

const ACCOUNT_ID = "acct_plan_1";
const PLAN_MODEL = "gpt-5.2";
const SYSTEM_TEXT = "You are the tavern's sidechat keeper.";
const USER_TEXT = "Continue the scene briefly.";

/** A plan-bound profile persisted through the REAL store so the turn resolves
 *  it through the production seams (`getEffectiveProviderProfile` → the row's
 *  non-secret `authorization`). */
async function savePlanProfile(stores: StoreContainer, over: { accountId: string; name?: string }) {
  return stores.providers.create({
    name: over.name ?? `Plan ${over.accountId}`,
    providerPreset: "openai",
    endpoint: CHATGPT_PLAN_ENDPOINT,
    coauthorTransport: COAUTHOR_TRANSPORT.responses,
    generationMode: GENERATION_MODE.chat,
    apiKey: null,
    proxyMode: "direct",
    defaultModel: PLAN_MODEL,
    authorization: {
      authKind: PROVIDER_AUTH_KIND.chatgptPlan,
      planBinding: { kind: PROVIDER_PLAN_BINDING_KIND.local, accountId: over.accountId },
    },
  });
}

/** One plan invocation whose token supplier routes per binding account — the
 *  wrong-profile guard reads the account off the wire token. */
function makeRoutedInvocation(): { invocation: OpenAiPlanInvocation; requestedAccounts: string[] } {
  const requestedAccounts: string[] = [];
  const invocation = createOpenAiPlanInvocation({
    getAccessToken: async (accountId) => {
      requestedAccounts.push(accountId);
      return { ok: true, accessToken: `vt-token-for-${accountId}` };
    },
  });
  return { invocation, requestedAccounts };
}

const RESPONSE_CREATED = { type: "response.created", response: { id: "resp_test", created_at: 1, model: PLAN_MODEL } };

// The message item lifecycle the SDK's full streamText pipeline requires
// (`text-start` is emitted only from the message item-added branch).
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

function sseResponse(events: unknown[]): Response {
  const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A captured outgoing request as the plan transport received it. */
interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly bodyText: string | null;
}

function parseCapturedBody(request: CapturedRequest): Record<string, unknown> {
  if (typeof request.bodyText !== "string") throw new Error("the captured request carried no string JSON body");
  const parsed: unknown = JSON.parse(request.bodyText);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("the captured request body is not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/** Recording base fetch double — the same cast-free `typeof fetch` derivation
 *  as the composition root's globalFetchSeam (Bun's fetch type carries
 *  `preconnect`). */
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

/** Parked base fetch for the mid-flight cancel test: resolves `called` when
 *  the request arrives, resolves `abortObserved` when the transport's abort
 *  signal fires, and only then rejects the request. */
function makeGatedFetch(): {
  fetch: ProviderFetch;
  called: Promise<void>;
  abortObserved: Promise<void>;
} {
  let releaseCalled: (() => void) | undefined;
  let releaseAbort: (() => void) | undefined;
  const called = new Promise<void>((resolve) => { releaseCalled = resolve; });
  const abortObserved = new Promise<void>((resolve) => { releaseAbort = resolve; });
  const sealed: ProviderFetch = Object.assign(
    (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      new Promise<Response>((_resolve, reject) => {
        releaseCalled?.();
        init?.signal?.addEventListener("abort", () => { releaseAbort?.(); reject(new DOMException("This operation was aborted", "AbortError")); }, { once: true });
      }),
    { preconnect: globalThis.fetch.preconnect },
  );
  return { fetch: sealed, called, abortObserved };
}

/** A base fetch whose SSE body emits the fixture events then parks forever —
 *  the abort mid-drain test drives the loop's own per-chunk abort check. */
function makeParkedBodyFetch(events: unknown[]): ProviderFetch {
  const sealed: ProviderFetch = Object.assign(
    (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          // Deliberately never closes: the turn aborts mid-drain, and the
          // abandoned SDK stream is cancelled through its return().
        },
      });
      return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  return sealed;
}

// ─── The turn harness: REAL provider deps + the generic loop ─────────────────

/** The kind-agnostic seams both hosts inject; the assembled prompt carries a
 *  system + user message (the agent prompt shape) with no attachments. */
const SEAMS: AgentStreamSeams = {
  logChannelPrefix: "test.plan-agent",
  threadLabel: "Thread",
  limits: { contextBudgetTokens: 100_000, responseReserveTokens: 4_000, toolLoopCeiling: 20 },
  loadContext: async () => null,
  resolveProfile: async () => ({}),
  buildTools: () => ({}),
  assemble: async () => ({
    systemMessage: SYSTEM_TEXT,
    messages: [
      { role: "system", content: SYSTEM_TEXT },
      { role: "user", content: USER_TEXT },
    ],
    tokenAccounting: { system: 1, digest: 0, history: 1, attached: 0, total: 2 },
  }),
};

/** One turn through `streamAgentTurn` with the PRODUCTION `buildAgentProviderDeps`
 *  seams over a real store and a recording thread-store double (the rows both
 *  hosts persist). Returns the generator so a test can drive it pull-by-pull
 *  (`drainAll`) or abort mid-drain. */
function buildTurn(stores: StoreContainer, request: { providerProfileId: string }, signal?: AbortSignal) {
  const rows: Array<Record<string, unknown>> = [];
  const completedTurns: Array<CompletedAgentTurn | undefined> = [];
  const providerDeps = buildAgentProviderDeps({ stores });
  const deps: AgentStreamDeps = {
    ...providerDeps,
    autoCompact: async (_threadId, completed) => { completedTurns.push(completed); },
    store: {
      getById: async () => ({ id: "thread", scriptId: null, contextLinks: [] }),
      listMessages: async () => [],
      appendMessage: async (_threadId, input) => {
        const row = { id: `row-${rows.length}`, ...input };
        rows.push(row);
        return row;
      },
      setToolResultOutput: async () => undefined,
      updateContextMetrics: async () => undefined,
    },
  };
  const turn = streamAgentTurn(
    { threadId: "thread", content: USER_TEXT, providerProfileId: request.providerProfileId },
    deps,
    {
      ...SEAMS,
      resolveProfile: async () => resolveBuiltinCopilotProfile(),
      resolveOwnModel: providerDeps.getAgentOwnModel,
      readStoredKindModel: providerDeps.readStoredKindModel,
    },
    signal,
  );
  const drainAll = async (): Promise<AgentStreamEvent[]> => {
    const events: AgentStreamEvent[] = [];
    for await (const event of turn) events.push(event);
    return events;
  };
  return { turn, rows, drainAll, completedTurns };
}

// ─── Restores (shared api process hygiene) ───────────────────────────────────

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

const seamSnapshot = getActiveOpenAiPlanInvocation();
afterEach(() => setActiveOpenAiPlanInvocation(seamSnapshot));
afterAll(() => setActiveOpenAiPlanInvocation(seamSnapshot));

const originalTraceDir = process.env.VT_AGENT_TRACE_DIR;
const traceRoots: string[] = [];
function restoreTraceEnv(): void {
  if (originalTraceDir === undefined) delete process.env.VT_AGENT_TRACE_DIR;
  else process.env.VT_AGENT_TRACE_DIR = originalTraceDir;
}
afterEach(restoreTraceEnv);
afterAll(async () => {
  restoreTraceEnv();
  await Promise.all(traceRoots.map((root) => rm(root, { recursive: true, force: true })));
});

// ─── The plan route through the shared agent deps ────────────────────────────

it("an agent turn runs its plan-bound effective profile through the pinned Responses route and persists the coherent turn", async () => {
  const stores = await createStoreContainer(":memory:", await mkdtemp(join(tmpdir(), "vt-plan-agent-store-")));
  const profile = await savePlanProfile(stores, { accountId: ACCOUNT_ID });
  const { fetch, requests } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Planned."), RESPONSE_COMPLETED]));
  const { invocation, requestedAccounts } = makeRoutedInvocation();
  resolveTransportWith(fetch);
  setActiveOpenAiPlanInvocation(invocation);

  const { rows, drainAll, completedTurns } = buildTurn(stores, { providerProfileId: profile.id });
  const events = await drainAll();

  expect(requestedAccounts).toEqual([ACCOUNT_ID]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
  expect(requests[0]?.method).toBe("POST");
  expect(requests[0]?.headers.get("authorization")).toBe(`Bearer vt-token-for-${ACCOUNT_ID}`);
  const body = parseCapturedBody(requests[0]!);
  // The exact minimal wire body — the agent loop adds no sampler fields and
  // the plan wrapper strips the ones the route forbids.
  expect(Object.keys(body).sort()).toEqual(["include", "input", "model", "store", "stream"]);
  expect(body.model).toBe(PLAN_MODEL);
  expect(body.store).toBe(false);
  expect(body.stream).toBe(true);
  expect(body.input).toEqual([
    { role: "developer", content: SYSTEM_TEXT },
    { role: "user", content: [{ type: "input_text", text: USER_TEXT }] },
  ]);
  expect(events.map((event) => event.event)).toEqual(["user-message-saved", "text-delta", "finish"]);
  expect(completedTurns).toEqual([{ providerProfileId: profile.id, model: PLAN_MODEL,
    plan: { binding: { kind: "local", accountId: ACCOUNT_ID }, stillSelected: null } }]);
  expect(rows.filter((row) => row.role === "user")).toHaveLength(1);
  const assistantRows = rows.filter((row) => row.role === "assistant");
  expect(assistantRows).toHaveLength(1);
  expect(assistantRows[0]?.content).toBe("Planned.");
});

it("a completed turn carries its exact saved choice and rejects that choice after it is cleared", async () => {
  const stores = await createStoreContainer(":memory:", await mkdtemp(join(tmpdir(), "vt-plan-agent-store-")));
  const profile = await savePlanProfile(stores, { accountId: ACCOUNT_ID });
  const agent = await resolveBuiltinCopilotProfile();
  await stores.agentKindSettings.patch(agent.agentKind, { providerProfileId: profile.id, modelName: PLAN_MODEL });
  const { fetch } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Planned."), RESPONSE_COMPLETED]));
  resolveTransportWith(fetch);
  setActiveOpenAiPlanInvocation(makeRoutedInvocation().invocation);

  const { completedTurns, drainAll } = buildTurn(stores, { providerProfileId: profile.id });
  await drainAll();
  expect(completedTurns).toHaveLength(1);
  const completed = completedTurns[0];
  expect(completed).toMatchObject({ providerProfileId: profile.id, model: PLAN_MODEL,
    plan: { binding: { kind: "local", accountId: ACCOUNT_ID } } });
  expect(await completed?.plan?.stillSelected?.()).toBe(true);
  await stores.agentKindSettings.patch(agent.agentKind, { providerProfileId: null });
  expect(await completed?.plan?.stillSelected?.()).toBe(false);
});

it("each host turn materializes ITS effective profile's binding account, never another plan account or the active key", async () => {
  const stores = await createStoreContainer(":memory:", await mkdtemp(join(tmpdir(), "vt-plan-agent-store-")));
  const sidechat = await savePlanProfile(stores, { accountId: "acct_sidechat", name: "Sidechat binding" });
  const coauthor = await savePlanProfile(stores, { accountId: "acct_coauthor", name: "Co-Author binding" });
  // The RP-side default: an API-key profile marked active. The loop never
  // consults it — its endpoint and key must never see a request.
  await stores.providers.create({
    name: "RP active key",
    providerPreset: "openai_compat",
    endpoint: "https://rp-default.invalid/v1",
    apiKey: "sk-rp-decoy",
    defaultModel: "rp-model",
    proxyMode: "direct",
  });
  const { invocation, requestedAccounts } = makeRoutedInvocation();
  setActiveOpenAiPlanInvocation(invocation);

  for (const [profile, accountId] of [[sidechat, "acct_sidechat"], [coauthor, "acct_coauthor"]] as const) {
    const { fetch, requests } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Ok."), RESPONSE_COMPLETED]));
    resolveTransportWith(fetch);
    const { drainAll } = buildTurn(stores, { providerProfileId: profile.id });
    const events = await drainAll();

    expect(requestedAccounts).toEqual(accountId === "acct_sidechat" ? ["acct_sidechat"] : ["acct_sidechat", "acct_coauthor"]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
    expect(requests[0]?.headers.get("authorization")).toBe(`Bearer vt-token-for-${accountId}`);
    expect(requests[0]?.bodyText).not.toContain("sk-rp-decoy");
    expect(events.at(-1)?.event).toBe("finish");
  }
});

it("the turn's own abort signal reaches the plan transport mid-flight and ends the turn as an abort with no assistant rows", async () => {
  const stores = await createStoreContainer(":memory:", await mkdtemp(join(tmpdir(), "vt-plan-agent-store-")));
  const profile = await savePlanProfile(stores, { accountId: ACCOUNT_ID });
  const gated = makeGatedFetch();
  const { invocation, requestedAccounts } = makeRoutedInvocation();
  resolveTransportWith(gated.fetch);
  setActiveOpenAiPlanInvocation(invocation);
  const controller = new AbortController();

  const { rows, drainAll, completedTurns } = buildTurn(stores, { providerProfileId: profile.id }, controller.signal);
  const drained = drainAll();
  // The race keeps the red state honest: when the dep cannot resolve the plan
  // model at all, the drain rejects with the typed transport error instead of
  // parking forever on `called`.
  await Promise.race([gated.called, drained]);
  controller.abort();
  await gated.abortObserved;
  const events = await drained;

  expect(requestedAccounts).toEqual([ACCOUNT_ID]);
  expect(events.at(-1)?.event).toBe("abort");
  expect(JSON.parse(events.at(-1)?.data ?? "{}")).toEqual({ partialLength: 0 });
  expect(rows.filter((row) => row.role === "assistant")).toHaveLength(0);
  expect(rows.filter((row) => row.role === "user")).toHaveLength(1);
  expect(completedTurns).toHaveLength(0);
});

it("an abort mid-drain persists the coherent partial turn and the trace records the actual plan request", async () => {
  const traceDir = await mkdtemp(join(tmpdir(), "vt-plan-agent-trace-"));
  traceRoots.push(traceDir);
  process.env.VT_AGENT_TRACE_DIR = traceDir;
  const stores = await createStoreContainer(":memory:", await mkdtemp(join(tmpdir(), "vt-plan-agent-store-")));
  const profile = await savePlanProfile(stores, { accountId: ACCOUNT_ID });
  resolveTransportWith(makeParkedBodyFetch([RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Partial."), RESPONSE_COMPLETED]));
  const { invocation } = makeRoutedInvocation();
  setActiveOpenAiPlanInvocation(invocation);
  const controller = new AbortController();

  const { turn, rows } = buildTurn(stores, { providerProfileId: profile.id }, controller.signal);
  const events: AgentStreamEvent[] = [];
  let aborted = false;
  for await (const event of turn) {
    events.push(event);
    if (event.event === "text-delta" && !aborted) {
      controller.abort();
      aborted = true;
    }
  }

  // The loop's own per-chunk abort check ends the turn coherently: the
  // consumed partial text is the only assistant segment persisted, and the
  // abort event names its length.
  expect(events.map((event) => event.event)).toEqual(["user-message-saved", "text-delta", "abort"]);
  expect(JSON.parse(events.at(-1)?.data ?? "{}")).toEqual({ partialLength: "Partial.".length });
  const assistantRows = rows.filter((row) => row.role === "assistant");
  expect(assistantRows).toHaveLength(1);
  expect(assistantRows[0]?.content).toBe("Partial.");

  // The trace rode the same transport: the pinned plan URL with the sanitized
  // body (what actually went out), the response, and the persisted rows.
  const files = await readdir(traceDir);
  expect(files).toHaveLength(1);
  const traceLines = (await readFile(join(traceDir, files[0]!), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { event: string; data: Record<string, unknown> });
  const httpRequest = traceLines.find((line) => line.event === "http.request");
  expect(httpRequest?.data.url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
  expect(httpRequest?.data.bodyCaptured).toBe(true);
  const tracedBody = String(httpRequest?.data.body);
  expect(tracedBody).toContain('"store":false');
  expect(tracedBody).toContain('"stream":true');
  expect(tracedBody).toContain('"developer"');
  expect(tracedBody).not.toContain("vt-token-for-");
  expect(traceLines.some((line) => line.event === "http.response")).toBe(true);
  // The trace's persisted.row wrapper covers the turn-persist walk: the
  // partial assistant segment. (The loop's input row rides deps.store
  // directly — its custody is pinned on the rows double above.)
  const persistedRows = traceLines.filter((line) => line.event === "persisted.row");
  expect(persistedRows).toHaveLength(1);
  expect(persistedRows[0]?.data.row).toMatchObject({ role: "assistant", content: "Partial." });
});

// ─── Preserved custody: fail-closed plan and ordinary API-key paths ──────────

it("a plan-bound profile with no invocation anywhere fails closed before any outbound request, keeping the persisted input row", async () => {
  const stores = await createStoreContainer(":memory:", await mkdtemp(join(tmpdir(), "vt-plan-agent-store-")));
  const profile = await savePlanProfile(stores, { accountId: ACCOUNT_ID });
  const { fetch, requests } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, RESPONSE_COMPLETED]));
  resolveTransportWith(fetch);
  setActiveOpenAiPlanInvocation(undefined);

  const { rows, drainAll } = buildTurn(stores, { providerProfileId: profile.id });
  await expect(drainAll()).rejects.toThrow("ChatGPT plan execution is not available");
  expect(requests).toHaveLength(0);
  // Turn-input custody: the user row was persisted before the model resolved.
  expect(rows.map((row) => row.role)).toEqual(["user"]);
});

it("an API-key profile keeps today's protocol path through the same agent deps and is never hijacked by an installed plan seam", async () => {
  const stores = await createStoreContainer(":memory:", await mkdtemp(join(tmpdir(), "vt-plan-agent-store-")));
  const keyProfile = await stores.providers.create({
    name: "Key profile",
    providerPreset: "openai_compat",
    endpoint: "https://agent-key.invalid/v1",
    apiKey: "sk-agent-key",
    defaultModel: "model",
    proxyMode: "direct",
  });
  const requests: Array<{ url: string; headers: Headers; body: { model?: string; messages?: unknown[] } }> = [];
  const chatFetch: ProviderFetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const requestInit: RequestInit = init ?? {};
      const body = JSON.parse(typeof requestInit.body === "string" ? requestInit.body : "{}") as { model?: string; messages?: unknown[] };
      requests.push({ url, headers: new Headers(requestInit.headers), body });
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ id: "chunk", created: 1, model: body.model, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      return Promise.resolve(new Response(
        chunk({ role: "assistant", content: "Reply" }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      ));
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  resolveTransportWith(chatFetch);
  const { invocation, requestedAccounts } = makeRoutedInvocation();
  setActiveOpenAiPlanInvocation(invocation);

  const { rows, drainAll } = buildTurn(stores, { providerProfileId: keyProfile.id });
  const drained = await drainAll();

  expect(requestedAccounts).toEqual([]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url.startsWith("https://agent-key.invalid/v1")).toBe(true);
  expect(requests[0]?.headers.get("authorization")).toBe("Bearer sk-agent-key");
  // The ordinary chat-completions shape: system role preserved in place.
  expect(requests[0]?.body.messages?.[0]).toMatchObject({ role: "system", content: SYSTEM_TEXT });
  expect(requests[0]?.body.messages?.[1]).toMatchObject({ role: "user", content: USER_TEXT });
  expect(drained.map((event) => event.event)).toEqual(["user-message-saved", "text-delta", "finish"]);
  expect(rows.filter((row) => row.role === "assistant")).toHaveLength(1);
});
