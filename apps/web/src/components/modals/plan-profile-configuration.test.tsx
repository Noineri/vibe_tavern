import { afterAll, afterEach, expect, test } from "bun:test";
import { CHATGPT_PLAN_ENDPOINT } from "@vibe-tavern/domain";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { useDomEnv } from "../../../test/dom-env.js";
import { wireProviderProfile, wireUiSettings } from "../../../test/wire-fixtures.js";

useDomEnv({ failOnNetwork: true });
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = window.location.href;
browser.happyDOM.setURL("http://localhost");
const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { CoauthorProviderModal } = await import("./CoauthorProviderModal.js");
const { TooltipProvider } = await import("../shared/Tooltip.js");
const { useBootstrapStore } = await import("../../stores/api-actions/bootstrap-actions.js");
const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
const { computeHydration } = await import("../../hooks/hydrate-provider.js");
const originalFetch = globalThis.fetch;
const originalBootstrap = useBootstrapStore.getState();
const originalProviders = useProviderDataStore.getState();
function restore() {
  cleanup();
  globalThis.fetch = originalFetch;
  useBootstrapStore.setState(originalBootstrap);
  useProviderDataStore.setState(originalProviders);
}
afterEach(restore);
afterAll(() => { restore(); browser.happyDOM.setURL(originalUrl); });

const accountId = "settings_account";
const account = { accountId, displayLabel: "Exact account", email: null, backgroundConsent: false, welcomeAcknowledged: true };
const plan = wireProviderProfile({ id: "saved_plan", name: "Exact provider", providerPreset: "openai", endpoint: CHATGPT_PLAN_ENDPOINT,
  coauthorTransport: "responses", defaultModel: "rp-model", isActive: true, hasStoredApiKey: false, cachedModels: undefined,
  authorization: { authKind: "chatgpt_plan", planBinding: { kind: "local", accountId }, displayLabel: account.displayLabel, email: null, readiness: "ready" },
});

function setup() {
  let readiness: "needs_sign_in" | "ready" = "needs_sign_in";
  const calls: Array<{ operation: string; body?: unknown }> = [];
  const settings = { temperature: 0.42, maxTokens: 4444, streamResponse: true, showReasoning: false };
  const uiSettings = { ...wireUiSettings(), coauthorProviderId: plan.id };
  globalThis.fetch = testFetch(async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const path = new URL(request?.url ?? String(input)).pathname;
    const method = init?.method ?? request?.method ?? "GET";
    if (method === "GET" && path === "/api/providers/oauth/openai/status") return Response.json({ localAdmin: true,
      capabilities: { directSignIn: true, headlessPairing: false, localHelper: true }, accounts: [{ ...account, readiness }], links: [],
    });
    if (path === `/api/providers/${plan.id}/coauthor-settings`) {
      if (method === "GET") return Response.json({ providerProfileId: plan.id, modelName: "kept-model", settings, sortOrder: null });
      if (method === "PUT") {
        const body = JSON.parse(request ? await request.clone().text() : String(init?.body));
        calls.push({ operation: "save", body });
        return Response.json({ providerProfileId: plan.id, sortOrder: null, ...body });
      }
    }
    if (method === "PATCH" && path === "/api/settings/ui") {
      calls.push({ operation: "bind", body: JSON.parse(request ? await request.clone().text() : String(init?.body)) });
      return Response.json(uiSettings);
    }
    if (method === "GET" && path === `/api/providers/${plan.id}/model-favorites`) return Response.json([{ providerProfileId: plan.id, modelId: "kept-model", label: "Kept favorite", contextLength: null, sortOrder: 0 }]);
    if (method === "GET" && path === "/api/sampler-sets") return Response.json([]);
    if (method === "POST" && path === `/api/providers/${plan.id}/models`) {
      calls.push({ operation: "list" });
      return Response.json({ models: [{ id: "fresh-model", label: "New from catalog" }] });
    }
    if (method === "POST" && path === `/api/providers/${plan.id}/test-chat`) {
      calls.push({ operation: "test", body: JSON.parse(request ? await request.clone().text() : String(init?.body)) });
      return Response.json({ success: true, reply: "Synthetic greeting" });
    }
    calls.push({ operation: `${method} ${path}` });
    throw new Error(`Unexpected plan configuration request: ${method} ${path}`);
  });
  useProviderDataStore.getState().setProfiles([plan]);
  useBootstrapStore.setState({ data: { initialChatId: null, snapshot: null, isFirstRun: false, allCharacters: [], promptPresets: [],
    uiSettings, agentKindSettings: {}, isArmServer: false } });
  const view = render(<TooltipProvider><CoauthorProviderModal isOpen onClose={() => undefined} onOpenProviderModal={() => undefined} /></TooltipProvider>);
  return { view, calls, async signedIn() {
    readiness = "ready";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  } };
}

test("a saved plan profile never runs the startup connection probe", () => {
  expect(computeHydration([plan], new Set()).shouldProbe).toBe(false);
  expect(computeHydration([{ ...plan, authorization: { authKind: "api_key" } }], new Set()).shouldProbe).toBe(true);
});

test("Co-Author lists and tests only the ready profile on explicit action and keeps its model and favorites", async () => {
  const { view, calls, signedIn } = setup();
  const testButton = await view.findByRole("button", { name: "test_hi_btn" });
  expect(calls).toEqual([]);
  expect(testButton.hasAttribute("disabled")).toBe(true);
  expect(view.queryByTestId("coauthor-models-refresh")).toBeNull();
  await signedIn();
  const refresh = await view.findByTestId("coauthor-models-refresh");
  fireEvent.click(refresh);
  await waitFor(() => expect(calls).toEqual([{ operation: "list" }]));
  await view.findByRole("button", { name: /kept-model|Kept favorite/ });
  expect(useProviderDataStore.getState().coauthorFavoritesByProfile[plan.id]?.[0]?.modelId).toBe("kept-model");
  fireEvent.click(view.getByRole("button", { name: "test_hi_btn" }));
  expect(await view.findByText(/Synthetic greeting/)).toBeDefined();
  expect(calls).toEqual([{ operation: "list" }, { operation: "test", body: { model: "kept-model", transport: "responses" } }]);
});

test("Co-Author saves app-side streaming off without changing Responses or inert samplers", async () => {
  const { view, calls, signedIn } = setup();
  await view.findByText("provider_plan_configuration_hint");
  expect(view.queryByRole("button", { name: "coauthor.provider.transport_chat_completions" })).toBeNull();
  expect(view.getByText("coauthor.provider.transport_responses")).toBeDefined();
  const streaming = view.getByRole("switch", { name: "stream_response" });
  expect(streaming.getAttribute("aria-checked")).toBe("true");
  expect(view.queryByText("sampler_max_context")).toBeNull();
  expect(view.queryByText("sampler_temperature")).toBeNull();
  expect(view.getByText("context_length")).toBeDefined();
  expect(view.getByText("reasoning_effort")).toBeDefined();
  await signedIn();
  fireEvent.click(streaming);
  expect(streaming.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(view.getByRole("switch", { name: "show_reasoning" }));
  fireEvent.click(view.getByTestId("coauthor-models-refresh"));
  await waitFor(() => expect(view.getByTestId("coauthor-models-refresh").hasAttribute("disabled")).toBe(false));
  fireEvent.click(view.getByRole("button", { name: "coauthor.provider.use_for_coauthor" }));
  await waitFor(() => expect(calls).toEqual([
    { operation: "list" },
    { operation: "save", body: { modelName: "kept-model", settings: expect.objectContaining({ showReasoning: true, temperature: 0.42, maxTokens: 4444, streamResponse: false }) } },
    { operation: "bind", body: { coauthorProviderId: plan.id } },
  ]));
});
