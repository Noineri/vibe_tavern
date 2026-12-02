import { afterAll, afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import { saveProviderWithAuthorizationSchema, updateProviderWithAuthorizationSchema, type ProviderOAuthStatus } from "@vibe-tavern/api-contracts";
import { CHATGPT_PLAN_ENDPOINT, PROVIDER_PROFILE_GENERATION_DEFAULTS } from "@vibe-tavern/domain";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import type { ProviderProfileRecord } from "../api/types.js";
import { useDomEnv } from "../../test/dom-env.js";
import { wireProviderProfile } from "../../test/wire-fixtures.js";

useDomEnv({ failOnNetwork: true });
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = window.location.href;
browser.happyDOM.setURL("http://localhost");
const { act, cleanup, fireEvent, render, renderHook, within } = await import("@testing-library/react");
const { useProviderProfiles } = await import("./use-provider-profiles.js");
const { useProviderStore } = await import("../stores/provider-store.js");
const { useProviderDataStore } = await import("../stores/provider-data-store.js");
const { useModalStore } = await import("../stores/modal-store.js");
const { useQuotaStore } = await import("../stores/quota-store.js");
const { TooltipProvider } = await import("../components/shared/Tooltip.js");
const { ProviderModal } = await import("../components/modals/ProviderModal.js");
const originalFetch = globalThis.fetch;
const originalModal = useModalStore.getState();
const originalConnection = useProviderStore.getState();
const originalData = useProviderDataStore.getState();
const originalQuota = useQuotaStore.getState();
function restore() {
  cleanup();
  globalThis.fetch = originalFetch;
  useModalStore.setState(originalModal);
  useProviderStore.setState(originalConnection);
  useProviderDataStore.setState(originalData);
  useQuotaStore.setState(originalQuota);
}
afterEach(restore);
afterAll(() => { restore(); browser.happyDOM.setURL(originalUrl); });

function Editor() {
  const provider = useProviderProfiles();
  return createElement(TooltipProvider, null, createElement(ProviderModal, {
    providerProfiles: provider.providerProfiles,
    activeProviderProfileId: null,
    onCreateProfile: provider.handleCreateProviderProfile,
    onDuplicateProfile: provider.handleDuplicateProviderProfile,
    onDeleteProfile: provider.handleDeleteProviderProfile,
    onActivateProfile: provider.handleActivateProviderProfile,
    onSaveProfile: provider.handleSaveProviderProfileFromForm,
    onTestDraft: provider.handleTestDraftConnection,
    onTestProfile: provider.handleTestProfileConnection,
    onTestChat: provider.handleTestChat,
    onFetchModels: provider.handleFetchModelsByEndpoint,
    onFetchModelsForProfile: provider.handleFetchModelsForProfile,
    favoriteModelsByProfile: provider.favoriteModelsByProfile,
    onToggleFavoriteModel: provider.handleToggleFavoriteProviderModel,
    onRefreshProfiles: provider.handleRefreshProfiles,
    proxies: [],
    defaultProxyId: null,
    onSetDefaultProxy: async () => undefined,
  }));
}


// PD-3: pin the same new-profile generation payload at the real RPC boundary.
test("new profiles use the domain generation defaults and the named context budget", async () => {
  const payloads: unknown[] = [];
  globalThis.fetch = testFetch(async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const path = new URL(request?.url ?? String(input)).pathname;
    const method = init?.method ?? request?.method ?? "GET";
    if (path === "/api/providers" && method === "GET") return Response.json([]);
    if (path === "/api/providers" && method === "POST") {
      payloads.push(JSON.parse(request ? await request.clone().text() : String(init?.body)));
      return Response.json(wireProviderProfile({ id: "created" }));
    }
    throw new Error(`Unexpected provider request: ${method} ${path}`);
  });
  const { result } = renderHook(() => useProviderProfiles());
  await act(async () => { await result.current.handleCreateProviderProfile(); });
  expect(payloads).toHaveLength(1);
  const D = PROVIDER_PROFILE_GENERATION_DEFAULTS;
  expect(payloads[0]).toMatchObject({
    temperature: D.temperature,
    topP: D.topP,
    minP: D.minP,
    topK: D.topK,
    topA: D.topA,
    frequencyPenalty: D.frequencyPenalty,
    presencePenalty: D.presencePenalty,
    repetitionPenalty: D.repetitionPenalty,
    maxTokens: D.maxTokens,
    stopSequences: D.stopSequences,
    seed: D.seed,
    reasoningEffort: D.reasoningEffort,
    showReasoning: D.showReasoning,
    streamResponse: D.streamResponse,
    customSamplers: D.customSamplers,
    contextBudget: 16000,
    endpoint: "",
    proxyMode: "inherit",
    proxyId: null,
  });
});

test("an OpenAI connection draft keeps its key fields and saves only the explicitly chosen authorization", async () => {
  let profile: ProviderProfileRecord = wireProviderProfile({
    id: "fixture_profile", name: "OpenAI connection", providerPreset: "openai", endpoint: "https://api.example.test/v1",
    generationMode: "completion", hasStoredApiKey: true, defaultModel: null, contextBudget: 32000,
    cachedModels: { cachedAt: "2026-01-01T00:00:00.000Z", models: [{ id: "known-model", label: "Known model" }] },
  });
  const account = (accountId: string, displayLabel: string) => ({ accountId, displayLabel, email: `${accountId}@example.test`, readiness: "ready" as const, backgroundConsent: false, welcomeAcknowledged: false });
  const exact = account("chosen", "Chosen account");
  const status: ProviderOAuthStatus = { capabilities: { directSignIn: true, localHelper: true, headlessPairing: false }, localAdmin: true, accounts: [account("other", "Other account"), exact], links: [] };
  const writes: unknown[] = [];
  const otherRequests: string[] = [];
  globalThis.fetch = testFetch(async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const path = new URL(request?.url ?? String(input)).pathname;
    const method = init?.method ?? request?.method ?? "GET";
    if (method === "GET" && path === "/api/providers") return Response.json([profile]);
    if (method === "GET" && ["/api/tts/profiles/all", "/api/stt/profiles/all", "/api/image-gen/profiles/all",
      "/api/sampler-sets", `/api/providers/${profile.id}/model-favorites`].includes(path)) return Response.json([]);
    if (method === "GET" && profile.authorization?.authKind !== "chatgpt_plan") {
      const capability = { providerProfileId: profile.id, kind: "none", capabilityId: null, capabilityVersion: null, pollIntervalMs: null, reason: "unsupported" };
      if (path === `/api/providers/${profile.id}/quota-capability`) return Response.json(capability);
      if (path === `/api/providers/${profile.id}/quota`) return Response.json({ providerProfileId: profile.id, config: { kind: "none" }, snapshot: null, lastError: null, updatedAt: null });
    }
    if (method === "GET" && path === "/api/providers/oauth/openai/status") return Response.json(status);
    if (method === "PATCH" && path === `/api/providers/${profile.id}`) {
      const raw: unknown = JSON.parse(request ? await request.clone().text() : String(init?.body));
      writes.push(raw);
      const patch = updateProviderWithAuthorizationSchema.parse(raw);
      const choice = patch.authorization;
      const authorization: ProviderProfileRecord["authorization"] = choice?.authKind !== "chatgpt_plan" ? choice
        : choice.planBinding.kind === "local"
          ? { authKind: choice.authKind, planBinding: choice.planBinding, readiness: "ready", displayLabel: exact.displayLabel, email: exact.email }
          : { authKind: choice.authKind, planBinding: choice.planBinding, readiness: "ready", displayLabel: exact.displayLabel };
      profile = { ...profile, ...(patch.endpoint !== undefined ? { endpoint: patch.endpoint } : {}), authorization,
        hasStoredApiKey: authorization?.authKind !== "chatgpt_plan" };
      return Response.json(profile);
    }
    otherRequests.push(`${method} ${path}`);
    throw new Error(`Unexpected provider request: ${method} ${path}`);
  });
  useProviderDataStore.getState().setProfiles([profile]);
  const view = render(createElement(Editor));
  act(() => useModalStore.setState({ isProviderModalOpen: true }));
  fireEvent.click(await view.findByRole("button", { name: "edit_settings_btn" }));
  const keyInput = () => view.getByPlaceholderText("api_key_stored") as HTMLInputElement;
  const choosePlan = () => fireEvent.click(view.getByRole("radio", { name: "provider_plan_chatgpt" }));
  const chooseKey = () => fireEvent.click(view.getByRole("radio", { name: "provider_plan_api_key" }));
  const save = () => view.getByRole("button", { name: "save_settings_btn" });
  fireEvent.change(keyInput(), { target: { value: "unsaved-key" } });
  choosePlan();
  const authorization = await view.findByRole("region", { name: "provider_plan_authorization" });
  expect(view.queryByPlaceholderText("api_key_stored")).toBeNull();
  expect(view.queryByDisplayValue("https://api.example.test/v1")).toBeNull();
  expect(view.queryByRole("button", { name: "test_connection" })).toBeNull();
  expect(save().hasAttribute("disabled")).toBe(true);
  chooseKey();
  expect(keyInput().value).toBe("unsaved-key");
  expect(view.getByDisplayValue("https://api.example.test/v1")).toBeDefined();
  choosePlan();
  fireEvent.click(await within(authorization).findByRole("button", { name: "provider_plan_choose" }));
  fireEvent.click(await view.findByRole("option", { name: /Chosen account/ }));
  expect(writes).toEqual([]);
  expect(save().hasAttribute("disabled")).toBe(false);
  fireEvent.click(save());
  expect(await view.findByText(exact.email)).toBeDefined();
  expect(view.getByText("provider_plan_connected")).toBeDefined();
  const [patch] = writes;
  expect(saveProviderWithAuthorizationSchema.safeParse(patch).success).toBe(true);
  expect(patch).toMatchObject({ endpoint: CHATGPT_PLAN_ENDPOINT, generationMode: "chat", coauthorTransport: "responses", defaultModel: null,
    authorization: { authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: exact.accountId } } });
  expect(patch).not.toHaveProperty("apiKey");

  fireEvent.click(view.getByRole("button", { name: "edit_settings_btn" }));
  chooseKey();
  fireEvent.click(save());
  expect(await view.findByText("api_key_saved")).toBeDefined();
  expect(writes).toHaveLength(2);
  expect(writes[1]).toMatchObject({ authorization: { authKind: "api_key" } });
  expect(writes[1]).not.toHaveProperty("apiKey");
  expect(otherRequests).toEqual([]);
});
