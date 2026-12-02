/**
 * SO-32 end-to-end pins: the RP/ordinary provider executors run the selected
 * ChatGPT-plan binding through the SO-31 Responses seam, with the network
 * doubled at the transport.
 *
 * Both real executors (`streamProviderExecutor`, `nonstreamingProviderExecute`)
 * run against the real @ai-sdk/openai stack; the only doubles are the provider
 * transport fetch (recorded/parked), the token supplier, the account cancel
 * registry, and the credential vault. Every plan-path assertion reads the
 * ACTUAL outgoing request or the terminal event — never a hand-rolled success
 * substitute. API-key behavior is characterized unchanged on both paths, and
 * a plan profile with no usable authorization fails with the typed error
 * before any outbound request — never on an API key.
 *
 * fork #1 of services/api/test/openai-plan-model-wrapper.test.ts — the
 * recording/gated fetch, cancel-registry, invocation, and SSE fixture doubles
 * (count header there; a third occurrence must unify).
 * forks: 1 — services/api/test/openai-plan-agent-execution.test.ts (SO-33's
 * agent-turn doubles; store-persisted profiles, per-account token routing).
 *
 * Testing L1:
 * 1. Paths — repo-relative workspace imports; the only filesystem use is the
 *    composition test's `mkdtemp(join(tmpdir(), "vt-plan-exec-"))` content
 *    root; no absolute or out-of-repo literals.
 * 2. Restores — the module-level state this file touches is restored: the
 *    transport spy in beforeEach/afterEach/afterAll (the attachment-media
 *    pattern) and the plan-invocation composition seam (snapshot at load,
 *    restored in afterEach and afterAll). No env or i18n mutation.
 * 3. Determinism — zero sleeps; waits are parked deferred promises (the gated
 *    fetch resolves `called` when the request arrives, rejects when the fetch
 *    abort signal fires, and resolves `abortObserved` when the transport saw
 *    the abort).
 * 4. Platform — the composition root comes from `node:os tmpdir()`; URL checks
 *    are exact string equality against the pinned endpoint constant.
 * 5. Shared worker pool — every test ARRANGES its own seam state explicitly
 *    (installed invocation or cleared), so file order in the shared api
 *    process cannot change outcomes; per-test unique tmp roots.
 * 6. Stable state — every assertion reads a settled outcome (awaited results,
 *    awaited rejections, captured requests after settle, finish promises).
 * 7. Setup cost — no DB except the composition test's `createStoreContainer
 *    (":memory:", root)` (template-backed, sub-millisecond); SSE fixtures are
 *    in-memory Response bodies; no listeners of our own (the composition
 *    adapter's flow listeners close through its `dispose()`).
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHATGPT_PLAN_ENDPOINT,
  COAUTHOR_TRANSPORT,
  GENERATION_MODE,
  PROVIDER_AUTH_KIND,
  PROVIDER_PLAN_BINDING_KIND,
  type StoredProviderProfileRecord,
} from "@vibe-tavern/domain";
import { createStoreContainer, ProviderOAuthStore } from "@vibe-tavern/db";
import { OpenAiPlanInvocationError, createOpenAiPlanInvocation } from "../src/domain/providers/siwc/openai-plan-invocation.js";
import type { OpenAiPlanTokenOutcome } from "../src/domain/providers/siwc/openai-plan-tokens.js";
import type { AccountPlanCallRegistry } from "../src/domain/providers/siwc/provider-oauth-account-service.js";
import type { ProviderOAuthCredentialRecord, ProviderOAuthVault } from "../src/domain/providers/siwc/provider-oauth-vault.js";
import * as transport from "../src/domain/providers/provider-fetch-factory.js";
import type { ProviderFetch } from "../src/domain/providers/provider-fetch-factory.js";
import { createProviderOAuthAdapter } from "../src/api/adapters/provider-oauth-adapter.js";
import { getActiveOpenAiPlanInvocation, setActiveOpenAiPlanInvocation, ProviderExecutionError } from "../src/infrastructure/ai/provider-execution-types.js";
import type { ProviderExecutionInput } from "../src/infrastructure/ai/provider-execution-types.js";
import { nonstreamingProviderExecute } from "../src/infrastructure/ai/nonstreaming-provider-executor.js";
import { streamProviderExecutor } from "../src/infrastructure/ai/stream-provider-executor.js";
import { buildOneShotPrompt } from "../src/infrastructure/ai/one-shot-prompt.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";

// ─── Fixtures (fork #1 of openai-plan-model-wrapper.test.ts) ────────────────

const ACCOUNT_ID = "acct_plan_1";
const SYNTHETIC_TOKEN = "vt-synthetic-plan-token";
const PLAN_MODEL = "gpt-5.2";
const DECOY_KEY = "sk-decoy-never-used";

/** A saved plan profile exactly as SO-14's route locks it: OpenAI preset,
 * pinned endpoint, chat mode, Responses transport, no API key. */
function makePlanProfile(over: Partial<StoredProviderProfileRecord> = {}) {
  return {
    ...makeProviderProfileRow({
      providerPreset: "openai",
      endpoint: CHATGPT_PLAN_ENDPOINT,
      coauthorTransport: COAUTHOR_TRANSPORT.responses,
      generationMode: GENERATION_MODE.chat,
      apiKey: null,
      proxyMode: "direct",
      ...over,
    }),
    authorization: { authKind: PROVIDER_AUTH_KIND.chatgptPlan, planBinding: { kind: PROVIDER_PLAN_BINDING_KIND.local, accountId: ACCOUNT_ID } },
  };
}

const LOCAL_PROFILE = makePlanProfile();

function planPrompt() {
  return buildOneShotPrompt("You are a tavern keeper.", "Say hello.");
}

function sseResponse(events: unknown[]): Response {
  const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const RESPONSE_CREATED = { type: "response.created", response: { id: "resp_test", created_at: 1, model: PLAN_MODEL } };

// The message item lifecycle the SDK's full streamText pipeline requires: a
// `response.output_item.added` (item.type "message") is what makes the
// Responses chunker emit the `text-start` the delta appends to (SO-31's raw
// doStream fixtures skip it; the executor-level pipeline does not).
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
 * as the composition root's globalFetchSeam (Bun's fetch type carries
 * `preconnect`). */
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

/** Parked base fetch for the mid-flight cancel tests: resolves `called` when
 * the request arrives, resolves `abortObserved` when the transport's abort
 * signal fires (the run-owned signal or an account-registry abort), and only
 * then rejects the request. */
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

interface RecordingRegistry extends AccountPlanCallRegistry {
  readonly trackedAccountIds: string[];
  disposedCount(): number;
  abortAll(): number;
}

function makeRecordingRegistry(): RecordingRegistry {
  const trackedAccountIds: string[] = [];
  const aborters = new Set<() => void>();
  let disposed = 0;
  const registry: RecordingRegistry = {
    trackedAccountIds,
    disposedCount: () => disposed,
    abortAll: () => {
      let count = 0;
      for (const onAbort of [...aborters]) {
        count += 1;
        onAbort();
      }
      return count;
    },
    track: (accountId, onAbort) => {
      trackedAccountIds.push(accountId);
      aborters.add(onAbort);
      return { dispose: () => { disposed += 1; aborters.delete(onAbort); } };
    },
    abortAllFor: (accountId) => {
      if (!trackedAccountIds.includes(accountId)) return 0;
      return registry.abortAll();
    },
  };
  return registry;
}

function makeInvocation(input: {
  tokens?: OpenAiPlanTokenOutcome[];
  registry?: AccountPlanCallRegistry;
}): { invocation: ReturnType<typeof createOpenAiPlanInvocation>; requestedTokens: string[] } {
  const queue = input.tokens ?? [{ ok: true, accessToken: SYNTHETIC_TOKEN }];
  const requestedTokens: string[] = [];
  return {
    invocation: createOpenAiPlanInvocation({
      getAccessToken: async (accountId) => {
        requestedTokens.push(accountId);
        return queue.length > 1 ? (queue.shift() as OpenAiPlanTokenOutcome) : (queue[0] as OpenAiPlanTokenOutcome);
      },
      ...(input.registry !== undefined ? { calls: input.registry } : {}),
    }),
    requestedTokens,
  };
}

/** Install a spy on the executor transport seam so both executors resolve the
 * given fetch (the same boundary attachment-media.test.ts characterizes). */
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

// The plan-invocation composition seam: snapshot at load, restored after every
// test and after the file, so a sibling file's installed adapter can never
// change this file's outcomes (and ours never leak into theirs).
const seamSnapshot = getActiveOpenAiPlanInvocation();
afterEach(() => setActiveOpenAiPlanInvocation(seamSnapshot));
afterAll(() => setActiveOpenAiPlanInvocation(seamSnapshot));

/** The execution input both executors consume for one plan turn. */
function planInput(over: Partial<ProviderExecutionInput> = {}): ProviderExecutionInput {
  return {
    profile: LOCAL_PROFILE,
    model: PLAN_MODEL,
    transport: COAUTHOR_TRANSPORT.responses,
    prompt: planPrompt(),
    ...over,
  };
}

// ─── Plan end-to-end through both real executors ────────────────────────────

for (const stream of [false, true]) {
  async function run(input: ProviderExecutionInput) {
    if (!stream) {
      const generation = await nonstreamingProviderExecute(input);
      return { text: generation.text, deltas: undefined as string[] | undefined, finished: undefined, generation };
    }
    const result = await streamProviderExecutor(input);
    const deltas: string[] = [];
    for await (const chunk of result.stream) {
      if (chunk.type === "text-delta") deltas.push(chunk.delta);
    }
    return { text: await result.text, deltas: deltas as string[] | undefined, finished: await result.finished, generation: undefined };
  }

  describe(`plan end-to-end through the ${stream ? "streaming" : "non-streaming"} executor`, () => {
    it("runs the selected binding on the pinned Responses route: supplier bearer, sanitized body, completed terminal", async () => {
      const { fetch, requests } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Hello."), RESPONSE_COMPLETED]));
      const registry = makeRecordingRegistry();
      const { invocation, requestedTokens } = makeInvocation({ registry });
      resolveTransportWith(fetch);
      setActiveOpenAiPlanInvocation(undefined);

      const outcome = await run(planInput({ plan: invocation }));

      expect(requestedTokens).toEqual([ACCOUNT_ID]);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
      expect(requests[0].method).toBe("POST");
      expect(requests[0].headers.get("authorization")).toBe(`Bearer ${SYNTHETIC_TOKEN}`);
      const body = parseCapturedBody(requests[0]);
      // The exact minimal wire body — the executor's sampler spread for the
      // Responses route is max-output-tokens only, and the plan wrapper strips
      // it before the SDK sends anything.
      expect(Object.keys(body).sort()).toEqual(["include", "input", "model", "store", "stream"]);
      expect(body.model).toBe(PLAN_MODEL);
      expect(body.store).toBe(false);
      expect(body.stream).toBe(true);
      expect(body.input).toEqual([
        { role: "developer", content: "You are a tavern keeper." },
        { role: "user", content: [{ type: "input_text", text: "Say hello." }] },
      ]);
      expect(outcome.text).toBe("Hello.");
      expect(registry.trackedAccountIds).toEqual([ACCOUNT_ID]);
      expect(registry.disposedCount()).toBe(1);
      if (stream) {
        expect(outcome.deltas).toEqual(["Hello."]);
        expect(outcome.finished?.finishReason).toBe("stop");
      } else {
        expect(outcome.generation?.usage).toEqual({ inputTokens: 3, outputTokens: 5, totalTokens: 8 });
        expect(outcome.generation?.sentConfig?.messageCount).toBe(2);
      }
    });

    it("no key fallback: a stale profile key never reaches the plan wire", async () => {
      const { fetch, requests } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Ok."), RESPONSE_COMPLETED]));
      const { invocation } = makeInvocation({});
      resolveTransportWith(fetch);
      setActiveOpenAiPlanInvocation(undefined);
      const profile = makePlanProfile({ apiKey: DECOY_KEY });

      const outcome = await run(planInput({ profile, plan: invocation }));

      expect(requests).toHaveLength(1);
      expect(requests[0].headers.get("authorization")).toBe(`Bearer ${SYNTHETIC_TOKEN}`);
      expect(requests[0].bodyText).not.toContain(DECOY_KEY);
      expect(outcome.text).toBe("Ok.");
    });

    it("a supplier failure fails the call before any outbound request with the typed cause", async () => {
      const { fetch, requests } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, RESPONSE_COMPLETED]));
      const { invocation } = makeInvocation({ tokens: [{ ok: false, reason: "needs_sign_in" }] });
      resolveTransportWith(fetch);
      setActiveOpenAiPlanInvocation(undefined);

      let failure: unknown;
      if (stream) {
        const result = await streamProviderExecutor(planInput({ plan: invocation }));
        try {
          for await (const _chunk of result.stream) { /* the failure surfaces while pumping */ }
        } catch (error) {
          failure = error;
        }
        expect(await result.text).toBe("");
      } else {
        try {
          await nonstreamingProviderExecute(planInput({ plan: invocation }));
        } catch (error) {
          failure = error;
        }
      }

      expect(failure).toBeDefined();
      expect(requests).toHaveLength(0);
      if (!stream) {
        const cause = (failure as ProviderExecutionError).cause;
        expect(cause).toBeInstanceOf(OpenAiPlanInvocationError);
        expect((cause as OpenAiPlanInvocationError).reason).toBe("needs_sign_in");
      } else {
        expect((failure as { kind?: string }).kind).toBe("Provider");
      }
    });
  });
}

// ─── The run-owned cancel signal and the account cancel registry ────────────

for (const stream of [false, true]) {
  it(`a run abort mid-flight reaches the plan transport and ends the run (${stream ? "streaming" : "non-streaming"})`, async () => {
    const { fetch, called, abortObserved } = makeGatedFetch();
    const { invocation } = makeInvocation({});
    resolveTransportWith(fetch);
    setActiveOpenAiPlanInvocation(undefined);
    const controller = new AbortController();

    if (stream) {
      const result = await streamProviderExecutor(planInput({ plan: invocation, signal: controller.signal }));
      await called;
      controller.abort();
      await abortObserved;
      try {
        for await (const _chunk of result.stream) { /* the abort surfaces while pumping */ }
      } catch { /* the drain's termination shape is the SDK's; the settled facts below are the pin */ }
      expect(await result.finished).toMatchObject({ finishReason: "cancelled" });
      expect(await result.text).toBe("");
    } else {
      const pending = nonstreamingProviderExecute(planInput({ plan: invocation, signal: controller.signal }));
      await called;
      controller.abort();
      await abortObserved;
      await expect(pending).rejects.toMatchObject({ kind: "Cancelled" });
    }
  });
}

it("a sign-out abort through the calls registry ends an in-flight non-streaming call and disposes the registration", async () => {
  const { fetch, called } = makeGatedFetch();
  const registry = makeRecordingRegistry();
  const { invocation } = makeInvocation({ registry });
  resolveTransportWith(fetch);
  setActiveOpenAiPlanInvocation(undefined);

  const pending = nonstreamingProviderExecute(planInput({ plan: invocation }));
  await called;
  expect(registry.abortAll()).toBe(1);
  await expect(pending).rejects.toBeInstanceOf(ProviderExecutionError);
  expect(registry.disposedCount()).toBe(1);
});

// ─── Seam custody at the executor boundary ──────────────────────────────────

for (const stream of [false, true]) {
  it(`no invocation anywhere stays fail-closed with zero requests (${stream ? "streaming" : "non-streaming"})`, async () => {
    const { fetch, requests } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, RESPONSE_COMPLETED]));
    resolveTransportWith(fetch);
    setActiveOpenAiPlanInvocation(undefined);

    let failure: unknown;
    if (stream) {
      // resolveModel throws during executor SETUP (before any stream exists),
      // so the executor call itself rejects with the wrapped failure.
      try {
        const result = await streamProviderExecutor(planInput());
        for await (const _chunk of result.stream) { /* unreachable when setup fails */ }
      } catch (error) {
        failure = error;
      }
    } else {
      try {
        await nonstreamingProviderExecute(planInput());
      } catch (error) {
        failure = error;
      }
    }

    expect(failure).toBeDefined();
    expect(requests).toHaveLength(0);
    if (!stream) {
      expect((failure as ProviderExecutionError).message).toContain("not available");
    }
  });
}

it("the installed composition fills the binding for calls that pass no plan transport", async () => {
  const { fetch, requests } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Seam."), RESPONSE_COMPLETED]));
  const { invocation } = makeInvocation({ tokens: [{ ok: true, accessToken: "vt-seam-token" }] });
  setActiveOpenAiPlanInvocation(invocation);
  resolveTransportWith(fetch);

  const result = await nonstreamingProviderExecute(planInput());

  expect(result.text).toBe("Seam.");
  expect(requests).toHaveLength(1);
  expect(requests[0].headers.get("authorization")).toBe("Bearer vt-seam-token");
  expect(requests[0].url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
});

it("an explicit input plan transport wins over the installed composition", async () => {
  const { invocation: seamInvocation } = makeInvocation({ tokens: [{ ok: true, accessToken: "vt-seam-token" }] });
  setActiveOpenAiPlanInvocation(seamInvocation);
  const { fetch, requests } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Explicit."), RESPONSE_COMPLETED]));
  const { invocation: explicit, requestedTokens } = makeInvocation({ tokens: [{ ok: true, accessToken: "vt-explicit-token" }] });
  resolveTransportWith(fetch);

  const result = await nonstreamingProviderExecute(planInput({ plan: explicit }));

  expect(result.text).toBe("Explicit.");
  expect(requestedTokens).toEqual([ACCOUNT_ID]);
  expect(requests).toHaveLength(1);
  expect(requests[0].headers.get("authorization")).toBe("Bearer vt-explicit-token");
});

// ─── API-key characterization: both executors keep today's ordinary path ─────

const KEY_PROFILE = makeProviderProfileRow({
  providerPreset: "openai_compat",
  endpoint: "https://provider.invalid/v1",
  apiKey: "sk-key-profile",
  defaultModel: "model",
  proxyMode: "direct",
});

interface CapturedChatRequest {
  readonly url: string;
  readonly headers: Headers;
  readonly body: { model?: string; stream?: boolean; messages?: unknown[]; temperature?: number };
}

function keyProfileFetch(): { fetch: ProviderFetch; requests: CapturedChatRequest[] } {
  const requests: CapturedChatRequest[] = [];
  const sealed: ProviderFetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const requestInit: RequestInit = init ?? {};
      const body = JSON.parse(typeof requestInit.body === "string" ? requestInit.body : "{}") as CapturedChatRequest["body"];
      requests.push({ url, headers: new Headers(requestInit.headers), body });
      if (body.stream) {
        const chunks = [
          { id: "chunk", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "Reply" }, finish_reason: null }] },
          { id: "chunk", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
        ];
        return Promise.resolve(new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } }));
      }
      return Promise.resolve(new Response(JSON.stringify({
        id: "response", object: "chat.completion", created: 1, model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "Reply" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), { headers: { "Content-Type": "application/json" } }));
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  return { fetch: sealed, requests };
}

for (const stream of [false, true]) {
  it(`an API-key profile keeps today's protocol path and is never hijacked by an installed plan seam (${stream ? "streaming" : "non-streaming"})`, async () => {
    const chat = keyProfileFetch();
    const { invocation, requestedTokens } = makeInvocation({ tokens: [{ ok: true, accessToken: "vt-seam-token" }] });
    setActiveOpenAiPlanInvocation(invocation);
    resolveTransportWith(chat.fetch);

    if (stream) {
      const result = await streamProviderExecutor({ profile: KEY_PROFILE, model: "model", prompt: planPrompt() });
      const deltas: string[] = [];
      for await (const chunk of result.stream) {
        if (chunk.type === "text-delta") deltas.push(chunk.delta);
      }
      expect(deltas).toEqual(["Reply"]);
      expect(await result.text).toBe("Reply");
      expect(await result.finished).toMatchObject({ finishReason: "stop" });
    } else {
      const result = await nonstreamingProviderExecute({ profile: KEY_PROFILE, model: "model", prompt: planPrompt() });
      expect(result.text).toBe("Reply");
      expect(result.usage).toEqual({ inputTokens: 1, outputTokens: 1, totalTokens: 2 });
    }

    expect(chat.requests).toHaveLength(1);
    const request = chat.requests[0];
    expect(request.url.startsWith("https://provider.invalid/v1")).toBe(true);
    expect(request.headers.get("authorization")).toBe("Bearer sk-key-profile");
    // The ordinary chat-completions shape: system role preserved, samplers ride.
    expect(request.body.messages?.[0]).toMatchObject({ role: "system", content: "You are a tavern keeper." });
    expect(request.body.messages?.[1]).toMatchObject({ role: "user", content: "Say hello." });
    expect(request.body.temperature).toBe(1);
    expect(requestedTokens).toEqual([]);
  });
}

// ─── Composition flagship: the SO-24 adapter installs the one plan transport ─

it("the runtime composition installs the plan transport; an executor call with no input plan materializes the vault token", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-plan-exec-"));
  const container = await createStoreContainer(":memory:", root);
  const credential: ProviderOAuthCredentialRecord = {
    registrationId: ACCOUNT_ID,
    issuer: "https://auth.openai.com",
    subject: "user_fixture",
    clientId: "oaiapp_fixture_client",
    accessToken: "vt-vault-access-token",
    refreshToken: "vt-vault-refresh-token",
    idToken: "vt-vault-id-token",
    expiresAt: "2036-01-01T00:00:00.000Z",
    scopes: ["openid", "profile", "email", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"],
  };
  const vault: ProviderOAuthVault = {
    getHostId: async () => "urn:uuid:0d0d9c29-8e4b-4c1a-9f8e-3f5d1a2b3c4d",
    read: async (registrationId) => (registrationId === ACCOUNT_ID ? credential : null),
    save: async () => {},
    remove: async () => {},
  };
  // Zero OpenAI traffic pin: any discovery/token/revocation attempt throws and
  // is recorded — the vault token must materialize without network.
  const openaiTraffic: unknown[] = [];
  const openaiFetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      openaiTraffic.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      throw new Error("the composition fixture must make zero OpenAI traffic");
    },
    { preconnect: globalThis.fetch.preconnect },
  ) as typeof fetch;

  const oauth = new ProviderOAuthStore(container.db);
  await oauth.saveRegistration({
    id: ACCOUNT_ID, issuer: credential.issuer, subject: credential.subject, clientId: credential.clientId,
    email: null, displayLabel: "Fixture account",
  });
  const adapter = createProviderOAuthAdapter({ stores: container, dataDir: root, vault, fetch: openaiFetch });
  try {
    expect(getActiveOpenAiPlanInvocation()).toBeDefined();

    const { fetch, requests } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Composed."), RESPONSE_COMPLETED]));
    resolveTransportWith(fetch);
    const result = await nonstreamingProviderExecute(planInput());

    expect(result.text).toBe("Composed.");
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
    expect(requests[0].headers.get("authorization")).toBe("Bearer vt-vault-access-token");
    await oauth.markRegistrationSignedOut(ACCOUNT_ID);
    await expect(nonstreamingProviderExecute(planInput())).rejects.toMatchObject({ category: "plan_authorization" });
    expect(requests).toHaveLength(1);
    expect(openaiTraffic).toEqual([]);
  } finally {
    await adapter.dispose();
  }
  // Lifecycle symmetry is itself a pin: disposing the adapter uninstalls its
  // OWN transport from the process seam, so the shared api test process (and
  // a shutdown) never inherits a stale one — a later file's fail-closed pin
  // must see the seam unset, whatever earlier files constructed.
  expect(getActiveOpenAiPlanInvocation()).toBeUndefined();
});
