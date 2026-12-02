/**
 * SO-34 end-to-end pins: the remaining model construction seams — the AI
 * assistant dep builder (`createAiAssistantDeps`, serving the ordinary
 * assistant stream, the shared message-editor task and regex assist), the
 * interactive experience structured action choice, and the vision describe
 * request — consume the effective profile's OWN ChatGPT-plan binding. A
 * plan-bound profile rides the pinned Responses route with the binding
 * account's materialized token; an API-key profile keeps today's protocol
 * adapter byte-identically; the vision describe admits eligible image inputs
 * and never sends video over the plan route.
 *
 * fork #3 of services/api/test/openai-plan-agent-execution.test.ts (itself
 * fork #2 of openai-plan-executors.test.ts, fork #1 of
 * openai-plan-model-wrapper.test.ts) — the recording/gated/parked fetch,
 * invocation, and SSE fixture doubles. Named deviations: the hosts under test
 * are the assistant/editor/regex/structured/describe seams instead of the
 * agent loop, driven through the PRODUCTION `createAiAssistantDeps` over a
 * real store + SessionRuntime; the describe tests pass the transport fetch
 * directly (the callers resolve it for the target profile). A fourth
 * occurrence must unify.
 *
 * Testing L1:
 * 1. Paths — repo-relative workspace imports; filesystem use is per-test
 *    `mkdtemp(join(tmpdir(), "vt-plan-assistant-…"))` store roots; no
 *    absolute or out-of-repo literals.
 * 2. Restores — the transport spy in beforeEach/afterEach/afterAll (the
 *    attachment-media pattern), the plan-invocation composition seam
 *    (snapshot at load, restored in afterEach and afterAll), and the token
 *    counter (set in beforeEach, reset to the suite's zero baseline in
 *    afterEach — the ai-assistant-stream.test.ts pattern). No env or i18n
 *    mutation otherwise.
 * 3. Determinism — zero sleeps; waits are parked deferred promises (the gated
 *    fetch resolves `called` when the request arrives and `abortObserved`
 *    when the composed transport saw the abort) and awaited drains/results.
 * 4. Platform — roots come from `node:os tmpdir()`; URL checks are exact
 *    string equality against the pinned endpoint constant.
 * 5. Shared worker pool — every test ARRANGES its own seam state explicitly
 *    (installed invocation or cleared) so file order in the shared api
 *    process cannot change outcomes; per-test unique tmp roots.
 * 6. Stable state — every assertion reads a settled outcome (awaited task
 *    outcomes, awaited drains, awaited rejections, captured requests after
 *    settle).
 * 7. Setup cost — the per-test store rides the `createStoreContainer
 *    (":memory:", root)` template (sub-millisecond); describe fixtures use a
 *    non-compressible image MIME so no image encoding runs; SSE fixtures are
 *    in-memory Response bodies; no listeners of our own.
 */

import { afterAll, afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHATGPT_PLAN_ENDPOINT,
  COAUTHOR_TRANSPORT,
  GENERATION_MODE,
  PROVIDER_AUTH_KIND,
  PROVIDER_PLAN_BINDING_KIND,
  type Attachment,
} from "@vibe-tavern/domain";
import { createStoreContainer, ServicePromptProfileStore, type StoreContainer } from "@vibe-tavern/db";
import { setTokenCountFn } from "@vibe-tavern/prompt-pipeline";
import { createOpenAiPlanInvocation, type OpenAiPlanInvocation } from "../src/domain/providers/siwc/openai-plan-invocation.js";
import * as transport from "../src/domain/providers/provider-fetch-factory.js";
import type { ProviderFetch } from "../src/domain/providers/provider-fetch-factory.js";
import { getActiveOpenAiPlanInvocation, setActiveOpenAiPlanInvocation } from "../src/infrastructure/ai/provider-execution-types.js";
import { createAiAssistantDeps } from "../src/domain/ai-assistant/ai-assistant-deps.js";
import { streamAiAssistant } from "../src/domain/ai-assistant/ai-assistant-stream.js";
import { runMessageEditorTask } from "../src/domain/ai-assistant/message-editor-task.js";
import { generateRegexAssist } from "../src/domain/ai-assistant/regex-assist-service.js";
import { generateStructuredActionChoice } from "../src/domain/interactive/experience-model-effect-structured.js";
import { describeAttachments } from "../src/infrastructure/ai/vision-gate.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";

// ─── Fixtures (fork #3 of openai-plan-agent-execution.test.ts) ───────────────

const ACCOUNT_ID = "acct_plan_assistant";
const PLAN_MODEL = "gpt-5.2";
const KEY_ENDPOINT = "https://assistant-key.invalid/v1";
const KEY_API_KEY = "sk-assistant-key";
const KEY_MODEL = "assistant-key-model";
const VISION_MODEL = "vision-slug";

/** A plan-bound profile persisted through the REAL store so the production
 *  dep builders resolve it (and its non-secret authorization) themselves. */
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

/** An ordinary API-key profile — today's default shape, unchanged. */
async function saveKeyProfile(stores: StoreContainer, name?: string) {
  return stores.providers.create({
    name: name ?? "Assistant key profile",
    providerPreset: "openai_compat",
    endpoint: KEY_ENDPOINT,
    apiKey: KEY_API_KEY,
    defaultModel: KEY_MODEL,
    proxyMode: "direct",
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

/** Route-aware response picker: the plan Responses route is always
 *  streaming (SSE fixture); a streaming chat-completions request gets SSE
 *  chunks; a non-streaming chat-completions request (generateText — the
 *  structured choice and the describe call) gets a JSON completion. */
function respondByRoute(options: { planEvents?: unknown[]; streamText?: string; jsonText?: string; describeText?: string }) {
  return ({ url, init }: { url: string; init: RequestInit }): Response => {
    if (url === `${CHATGPT_PLAN_ENDPOINT}/responses`) {
      return sseResponse(options.planEvents ?? [RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Ok."), RESPONSE_COMPLETED]);
    }
    const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as { stream?: boolean; model?: string };
    if (body.stream === true) {
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ id: "chunk", created: 1, model: body.model, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      return new Response(chunk({ role: "assistant", content: options.streamText ?? "Ok." }, null) + chunk({}, "stop") + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    }
    // The describe request carries the image part; the structured choice does not.
    const isDescribe = typeof init.body === "string" && init.body.includes('"image_url"');
    const content = isDescribe ? (options.describeText ?? "{}") : (options.jsonText ?? "{}");
    return new Response(
      JSON.stringify({ id: "resp", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }),
      { headers: { "Content-Type": "application/json" } },
    );
  };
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

// ─── The assistant harness: REAL deps over a real store + SessionRuntime ─────

interface AssistantFixture {
  readonly stores: StoreContainer;
  readonly runtime: SessionRuntime;
  readonly chatId: string;
  readonly branchId: string;
  readonly editorTargetMessageId: string;
  readonly editorSourceVariantId: string;
}

/** One real runtime per test: the production dep builder resolves profiles,
 *  editor chats/messages and pipeline contexts through it. */
async function createAssistantFixture(): Promise<AssistantFixture> {
  const root = await mkdtemp(join(tmpdir(), "vt-plan-assistant-store-"));
  const stores = await createStoreContainer(":memory:", root);
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
  const created = await runtime.character.createFromScratch({ name: "Plan Probe", description: "test character", firstMessage: "greeting-marker" });
  const chat = await stores.chats.getById(created.activeChatId);
  if (!chat) throw new Error("Test chat was not created.");
  const spStore = new ServicePromptProfileStore(stores.db);
  await spStore.ensureDefaultServicePromptProfile();
  // The shared editor task's canonical target: an assistant message with two
  // variants, the second selected (the ai-assistant-stream editor fixture).
  const target = await stores.messages.addMessage({
    chatId: chat.id,
    branchId: chat.activeBranchId,
    role: "assistant",
    authorType: "assistant",
    content: "selected-swipe-marker",
    variants: ["canonical-source-marker", "selected-swipe-marker"],
    selectedVariantIndex: 1,
  });
  const targetVariants = await stores.messages.getVariants(target.id);
  const source = targetVariants.find((variant) => variant.content === "canonical-source-marker");
  if (!source) throw new Error("Canonical source variant was not created.");
  return {
    stores,
    runtime,
    chatId: chat.id,
    branchId: chat.activeBranchId,
    editorTargetMessageId: target.id,
    editorSourceVariantId: source.id,
  };
}

/** Editor-task input against the fixture's canonical target. */
function editorInput(fixture: AssistantFixture, providerProfileId: string, model?: string) {
  return {
    mode: "message_edit" as const,
    chatId: fixture.chatId,
    branchId: fixture.branchId,
    targetMessageId: fixture.editorTargetMessageId,
    sourceVariantIds: [fixture.editorSourceVariantId],
    instruction: "Tighten the phrasing.",
    providerProfileId,
    enabledLayers: [],
    ...(model !== undefined ? { model } : {}),
  };
}

/** A non-compressible image MIME keeps prepareImageForVision on its cheap
 *  pass-through path (GIF is deliberately excluded from compression). */
function imageAttachment(): Attachment {
  return { id: "att-image", assetId: "asset-image", type: "image", name: "scene.png", mimeType: "image/gif", sizeBytes: 64 };
}

function videoAttachment(): Attachment {
  return { id: "att-video", assetId: "asset-video", type: "video", name: "clip.mp4", mimeType: "video/mp4", sizeBytes: 128 };
}

const describeAssetLoader = async (): Promise<Buffer> => Buffer.from("fixture-bytes");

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

beforeEach(() => setTokenCountFn((text) => text.length));
afterEach(() => setTokenCountFn(() => 0));

// ─── The plan route through the assistant dep builder ────────────────────────

it("the shared message editor task runs its plan-bound profile through the pinned Responses route with the binding account's token", async () => {
  const fixture = await createAssistantFixture();
  const profile = await savePlanProfile(fixture.stores, { accountId: ACCOUNT_ID });
  const { fetch, requests } = makeRecordingFetch(respondByRoute({ planEvents: [RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Edited."), RESPONSE_COMPLETED] }));
  const { invocation, requestedAccounts } = makeRoutedInvocation();
  resolveTransportWith(fetch);
  setActiveOpenAiPlanInvocation(invocation);

  const outcome = await runMessageEditorTask(editorInput(fixture, profile.id), createAiAssistantDeps(fixture.stores, fixture.runtime));

  expect(requestedAccounts).toEqual([ACCOUNT_ID]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
  expect(requests[0]?.method).toBe("POST");
  expect(requests[0]?.headers.get("authorization")).toBe(`Bearer vt-token-for-${ACCOUNT_ID}`);
  const body = parseCapturedBody(requests[0]!);
  // The exact minimal wire body — the editor's sampler settings are stripped
  // by the plan wrapper, and the assembled system prompt rides as a developer
  // item (the route forbids explicit system items).
  expect(Object.keys(body).sort()).toEqual(["include", "input", "model", "store", "stream"]);
  expect(body.model).toBe(PLAN_MODEL);
  expect(body.store).toBe(false);
  expect(body.stream).toBe(true);
  expect(Array.isArray(body.input)).toBe(true);
  expect((body.input as Array<{ role: string }>)[0]?.role).toBe("developer");
  expect(outcome.status).toBe("completed");
  if (outcome.status === "completed") {
    expect(outcome.result.candidate).toBe("Edited.");
    expect(outcome.result.modelId).toBe(PLAN_MODEL);
  }
});

it("the editor task's own abort signal reaches the plan transport mid-flight and the task returns cancelled", async () => {
  const fixture = await createAssistantFixture();
  const profile = await savePlanProfile(fixture.stores, { accountId: ACCOUNT_ID });
  const gated = makeGatedFetch();
  const { invocation, requestedAccounts } = makeRoutedInvocation();
  resolveTransportWith(gated.fetch);
  setActiveOpenAiPlanInvocation(invocation);
  const controller = new AbortController();

  const task = runMessageEditorTask(editorInput(fixture, profile.id), createAiAssistantDeps(fixture.stores, fixture.runtime), controller.signal);
  // The race keeps the red state honest: when the dep cannot resolve the plan
  // model at all, the task rejects with the typed transport error instead of
  // parking forever on `called`.
  await Promise.race([gated.called, task]);
  controller.abort();
  await gated.abortObserved;
  const outcome = await task;

  expect(requestedAccounts).toEqual([ACCOUNT_ID]);
  expect(outcome).toEqual({ status: "cancelled" });
});

it("regex assist rides its effective profile's plan binding through the same assistant deps", async () => {
  const fixture = await createAssistantFixture();
  const profile = await savePlanProfile(fixture.stores, { accountId: ACCOUNT_ID });
  const draftJson = JSON.stringify({
    name: "Quoted dialogue",
    findRegex: "\"([^\"]+)\"",
    replaceString: "<say>$1</say>",
    trimStrings: [],
    applyTarget: "persist",
    depthMode: "all",
    explanation: "Wraps quoted dialogue in a say tag.",
  });
  const { fetch, requests } = makeRecordingFetch(respondByRoute({ planEvents: [RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta(draftJson), RESPONSE_COMPLETED] }));
  const { invocation, requestedAccounts } = makeRoutedInvocation();
  resolveTransportWith(fetch);
  setActiveOpenAiPlanInvocation(invocation);

  const response = await generateRegexAssist(
    { providerProfileId: profile.id, task: "Wrap quoted dialogue in a say tag.", archetype: "custom" },
    createAiAssistantDeps(fixture.stores, fixture.runtime),
  );

  expect(requestedAccounts).toEqual([ACCOUNT_ID]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
  expect(requests[0]?.headers.get("authorization")).toBe(`Bearer vt-token-for-${ACCOUNT_ID}`);
  const body = parseCapturedBody(requests[0]!);
  // The pinned low-temperature JSON-mode sampler never reaches the plan wire.
  expect(Object.keys(body).sort()).toEqual(["include", "input", "model", "store", "stream"]);
  expect(response.draft.name).toBe("Quoted dialogue");
  expect(response.draft.findRegex).toBe("\"([^\"]+)\"");
});

it("the assistant md_import stream routes its plan-bound profile through the plan Responses route", async () => {
  const fixture = await createAssistantFixture();
  const profile = await savePlanProfile(fixture.stores, { accountId: ACCOUNT_ID });
  const { fetch, requests } = makeRecordingFetch(respondByRoute({ planEvents: [RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta('{"name":"Imported card"}'), RESPONSE_COMPLETED] }));
  const { invocation, requestedAccounts } = makeRoutedInvocation();
  resolveTransportWith(fetch);
  setActiveOpenAiPlanInvocation(invocation);

  const chunks: Array<{ type: string }> = [];
  for await (const chunk of streamAiAssistant(
    { mode: "md_import", instruction: "Import this card", existingContent: "# Imported card", providerProfileId: profile.id, enabledLayers: [] },
    createAiAssistantDeps(fixture.stores, fixture.runtime),
  )) chunks.push(chunk as { type: string });

  expect(requestedAccounts).toEqual([ACCOUNT_ID]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
  expect(requests[0]?.headers.get("authorization")).toBe(`Bearer vt-token-for-${ACCOUNT_ID}`);
  const body = parseCapturedBody(requests[0]!);
  // The md_import assembly's explicit system item rides as a developer item.
  const input = body.input as Array<{ role: string }>;
  expect(input[0]?.role).toBe("developer");
  expect(input.at(-1)?.role).toBe("user");
  expect(chunks.some((chunk) => chunk.type === "text")).toBe(true);
});

it("the structured action choice resolves its plan-bound profile through the plan Responses route", async () => {
  const fixture = await createAssistantFixture();
  const profile = await savePlanProfile(fixture.stores, { accountId: ACCOUNT_ID });
  const row = await fixture.stores.providers.getById(profile.id);
  if (!row) throw new Error("Plan profile row was not found.");
  const { fetch, requests } = makeRecordingFetch(respondByRoute({ planEvents: [RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta('{"actionId":"play"}'), RESPONSE_COMPLETED] }));
  const { invocation, requestedAccounts } = makeRoutedInvocation();
  resolveTransportWith(fetch);
  setActiveOpenAiPlanInvocation(invocation);

  const result = await generateStructuredActionChoice({
    profile: row,
    model: PLAN_MODEL,
    prompt: {
      layers: [],
      tokenAccounting: {},
      activatedLoreEntries: [],
      scriptInjections: [],
      retrievedMemories: [],
      finalPayload: {
        messages: [
          { role: "system", content: "Choose the next action." },
          { role: "user", content: "The bard reaches for the lute." },
        ],
      },
    },
    legalActions: [
      { type: "play", label: "Play" },
      { type: "pass", label: "Pass" },
    ],
  });

  expect(requestedAccounts).toEqual([ACCOUNT_ID]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
  expect(requests[0]?.headers.get("authorization")).toBe(`Bearer vt-token-for-${ACCOUNT_ID}`);
  const body = parseCapturedBody(requests[0]!);
  expect(body.model).toBe(PLAN_MODEL);
  const input = body.input as Array<{ role: string }>;
  expect(input[0]?.role).toBe("developer");
  expect(result.kind).toBe("structured");
  if (result.kind === "structured") expect(JSON.parse(result.text)).toEqual({ actionId: "play" });
});

// ─── The vision describe request: admitted and unsupported modalities ────────

it("the vision describe request follows the plan binding for an eligible image attachment", async () => {
  const fixture = await createAssistantFixture();
  const profile = await savePlanProfile(fixture.stores, { accountId: ACCOUNT_ID });
  const row = await fixture.stores.providers.getById(profile.id);
  if (!row) throw new Error("Plan profile row was not found.");
  const { fetch, requests } = makeRecordingFetch(respondByRoute({ planEvents: [RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("A warm tavern scene."), RESPONSE_COMPLETED] }));
  const { invocation, requestedAccounts } = makeRoutedInvocation();
  setActiveOpenAiPlanInvocation(invocation);

  const image = imageAttachment();
  const descriptions = await describeAttachments(
    [image],
    VISION_MODEL,
    row,
    describeAssetLoader,
    "Describe the image for the tavern record.",
    undefined,
    fetch,
  );

  expect(requestedAccounts).toEqual([ACCOUNT_ID]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
  expect(requests[0]?.method).toBe("POST");
  expect(requests[0]?.headers.get("authorization")).toBe(`Bearer vt-token-for-${ACCOUNT_ID}`);
  const body = parseCapturedBody(requests[0]!);
  // The describe model is not reasoning-classified, so the wrapper's minimal
  // stateless body carries no `include` field — the sampler fields the route
  // forbids are stripped either way.
  expect(Object.keys(body).sort()).toEqual(["input", "model", "store", "stream"]);
  expect(body.model).toBe(VISION_MODEL);
  // The describe prompt rides as a developer item and the eligible image
  // input reaches the route as an image part — an admitted text-model input.
  const input = body.input as Array<{ role: string; content: unknown }>;
  expect(input[0]?.role).toBe("developer");
  const userContent = input.at(-1)?.content as Array<{ type: string }>;
  expect(userContent.some((part) => part.type === "input_image")).toBe(true);
  expect(descriptions.get(image.id)).toBe("A warm tavern scene.");
});

it("the vision describe request never sends video attachments over the plan route", async () => {
  const fixture = await createAssistantFixture();
  const profile = await savePlanProfile(fixture.stores, { accountId: ACCOUNT_ID });
  const row = await fixture.stores.providers.getById(profile.id);
  if (!row) throw new Error("Plan profile row was not found.");
  const { fetch, requests } = makeRecordingFetch(respondByRoute({ planEvents: [RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Only the image was described."), RESPONSE_COMPLETED] }));
  const { invocation } = makeRoutedInvocation();
  setActiveOpenAiPlanInvocation(invocation);

  const image = imageAttachment();
  const video = videoAttachment();
  const descriptions = await describeAttachments(
    [image, video],
    VISION_MODEL,
    row,
    describeAssetLoader,
    "Describe the image for the tavern record.",
    undefined,
    fetch,
  );

  // Audio and video never ride this route: exactly one request went out (for
  // the eligible image) and the video stayed undescribed — never redirected
  // onto another billing path.
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
  const body = parseCapturedBody(requests[0]!);
  const input = body.input as Array<{ role: string; content: unknown }>;
  const userContent = input.at(-1)?.content as Array<{ type: string }>;
  expect(userContent.some((part) => part.type === "input_image")).toBe(true);
  expect(descriptions.has(image.id)).toBe(true);
  expect(descriptions.has(video.id)).toBe(false);
});

// ─── Preserved custody: fail-closed plan and ordinary API-key paths ──────────

it("a plan-bound profile with no invocation anywhere fails closed before any outbound request", async () => {
  const fixture = await createAssistantFixture();
  const profile = await savePlanProfile(fixture.stores, { accountId: ACCOUNT_ID });
  const { fetch, requests } = makeRecordingFetch(respondByRoute({}));
  resolveTransportWith(fetch);
  setActiveOpenAiPlanInvocation(undefined);

  await expect(runMessageEditorTask(editorInput(fixture, profile.id), createAiAssistantDeps(fixture.stores, fixture.runtime)))
    .rejects.toThrow("ChatGPT plan execution is not available");
  expect(requests).toHaveLength(0);

  // The vision describe seam fails closed the same way — the plan target
  // never falls back to the profile's keyless API-key adapter.
  const row = await fixture.stores.providers.getById(profile.id);
  if (!row) throw new Error("Plan profile row was not found.");
  await expect(describeAttachments([imageAttachment()], VISION_MODEL, row, describeAssetLoader, "Describe.", undefined, fetch))
    .rejects.toThrow("ChatGPT plan execution is not available");
  expect(requests).toHaveLength(0);
});

it("an API-key profile keeps today's protocol path through the same assistant deps and is never hijacked by an installed plan seam", async () => {
  const fixture = await createAssistantFixture();
  const keyProfile = await saveKeyProfile(fixture.stores);
  const { invocation, requestedAccounts } = makeRoutedInvocation();
  const requests: CapturedRequest[] = [];
  const chatFetch: ProviderFetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const requestInit: RequestInit = init ?? {};
      requests.push({ url, method: requestInit.method ?? "GET", headers: new Headers(requestInit.headers), bodyText: typeof requestInit.body === "string" ? requestInit.body : null });
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ id: "chunk", created: 1, model: KEY_MODEL, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      return Promise.resolve(new Response(
        chunk({ role: "assistant", content: "Edited." }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      ));
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  resolveTransportWith(chatFetch);
  setActiveOpenAiPlanInvocation(invocation);

  const outcome = await runMessageEditorTask(editorInput(fixture, keyProfile.id, KEY_MODEL), createAiAssistantDeps(fixture.stores, fixture.runtime));

  expect(requestedAccounts).toEqual([]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(`${KEY_ENDPOINT}/chat/completions`);
  expect(requests[0]?.headers.get("authorization")).toBe(`Bearer ${KEY_API_KEY}`);
  const body = parseCapturedBody(requests[0]!);
  // The ordinary chat-completions shape: the assembled system prompt stays a
  // system message, and the editor's sampler settings still ride.
  const messages = body.messages as Array<{ role: string }>;
  expect(messages[0]?.role).toBe("system");
  expect(body.model).toBe(KEY_MODEL);
  expect(outcome.status).toBe("completed");
});

it("regex assist keeps the ordinary protocol path for an API-key profile, with the system prompt in place", async () => {
  const fixture = await createAssistantFixture();
  const keyProfile = await saveKeyProfile(fixture.stores);
  const { invocation, requestedAccounts } = makeRoutedInvocation();
  const { fetch, requests } = makeRecordingFetch(respondByRoute({ streamText: JSON.stringify({
    name: "Key regex",
    findRegex: "foo",
    replaceString: "bar",
    explanation: "A plain rule.",
  }) }));
  resolveTransportWith(fetch);
  setActiveOpenAiPlanInvocation(invocation);

  const response = await generateRegexAssist(
    { providerProfileId: keyProfile.id, task: "Replace foo with bar.", archetype: "custom" },
    createAiAssistantDeps(fixture.stores, fixture.runtime),
  );

  expect(requestedAccounts).toEqual([]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(`${KEY_ENDPOINT}/chat/completions`);
  expect(requests[0]?.headers.get("authorization")).toBe(`Bearer ${KEY_API_KEY}`);
  const body = parseCapturedBody(requests[0]!);
  const messages = body.messages as Array<{ role: string }>;
  // The resolved regex system prompt rides as a system message — the
  // installed ai SDK requires allowSystemInMessages for that (this pin drove
  // the REAL model path the injected-seam suite never reaches).
  expect(messages[0]?.role).toBe("system");
  expect(response.draft.name).toBe("Key regex");
});

it("the structured action choice and the describe request keep today's protocol path for an API-key profile", async () => {
  const fixture = await createAssistantFixture();
  const keyProfile = await saveKeyProfile(fixture.stores);
  const row = await fixture.stores.providers.getById(keyProfile.id);
  if (!row) throw new Error("Key profile row was not found.");
  const { invocation, requestedAccounts } = makeRoutedInvocation();
  const { fetch, requests } = makeRecordingFetch(respondByRoute({ jsonText: '{"actionId":"pass"}', describeText: "Described." }));
  resolveTransportWith(fetch);
  setActiveOpenAiPlanInvocation(invocation);

  const structured = await generateStructuredActionChoice({
    profile: row,
    model: KEY_MODEL,
    prompt: {
      layers: [],
      tokenAccounting: {},
      activatedLoreEntries: [],
      scriptInjections: [],
      retrievedMemories: [],
      finalPayload: { messages: [{ role: "system", content: "Choose." }, { role: "user", content: "Go." }] },
    },
    legalActions: [{ type: "play", label: "Play" }],
  });
  const descriptions = await describeAttachments([imageAttachment()], VISION_MODEL, row, describeAssetLoader, "Describe.", undefined, fetch);

  expect(requestedAccounts).toEqual([]);
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.url).toBe(`${KEY_ENDPOINT}/chat/completions`);
    expect(request.headers.get("authorization")).toBe(`Bearer ${KEY_API_KEY}`);
  }
  expect(structured.kind).toBe("structured");
  expect(descriptions.get("att-image")).toBe("Described.");
});
