import { afterAll, afterEach, expect, test } from "bun:test";
import { saveProviderWithAuthorizationSchema } from "@vibe-tavern/api-contracts";
import { CHATGPT_PLAN_ENDPOINT } from "@vibe-tavern/domain";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import { useDomEnv } from "../../../test/dom-env.js";
import { wireProviderProfile, wireUiSettings } from "../../../test/wire-fixtures.js";

useDomEnv({ failOnNetwork: true });
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = window.location.href;
const originalWidth = window.innerWidth;
browser.happyDOM.setURL("http://localhost");
const { cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
const { SetupWizard } = await import("./SetupWizard.js");
const { TooltipProvider } = await import("../shared/Tooltip.js");
const { useBootstrapStore } = await import("../../stores/api-actions/bootstrap-actions.js");
const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
const { useProviderStore } = await import("../../stores/provider-store.js");
const originalFetch = globalThis.fetch;
const originalOpen = window.open;
const originalBootstrap = useBootstrapStore.getState();
const originalData = useProviderDataStore.getState();
const originalConnection = useProviderStore.getState();
function restore() {
  cleanup();
  globalThis.fetch = originalFetch;
  window.open = originalOpen;
  browser.happyDOM.setWindowSize({ width: originalWidth });
  useBootstrapStore.setState(originalBootstrap);
  useProviderDataStore.setState(originalData);
  useProviderStore.setState(originalConnection);
}
afterEach(restore);
afterAll(() => { restore(); browser.happyDOM.setURL(originalUrl); });

const binding = { kind: "local", accountId: "wizard_owner" } as const;
const account = { accountId: binding.accountId, email: "wizard@example.test", displayLabel: "Wizard account", readiness: "ready" as const, backgroundConsent: false, welcomeAcknowledged: false };
const oauthPath = "/api/providers/oauth/openai";

function renderWizard(width: number) {
  browser.happyDOM.setWindowSize({ width });
  useBootstrapStore.setState({ data: { initialChatId: null, snapshot: null, isFirstRun: true, allCharacters: [], promptPresets: [],
    uiSettings: { ...wireUiSettings(), githubStarred: true }, agentKindSettings: {}, isArmServer: false }, personas: [], isLoading: false });
  window.open = () => null;
  return render(<TooltipProvider><SetupWizard /></TooltipProvider>);
}

function providerWire() {
  let profile: ReturnType<typeof wireProviderProfile> | null = null;
  const writes: string[] = [];
  const bodies: unknown[] = [];
  const catalogs: unknown[] = [];
  globalThis.fetch = testFetch(async (input, init) => {
    const req = input instanceof Request ? input : undefined;
    const path = new URL(req?.url ?? String(input)).pathname;
    const method = init?.method ?? req?.method ?? "GET";
    const body = async (): Promise<unknown> => JSON.parse(req ? await req.clone().text() : String(init?.body));
    if (method === "GET" && path === "/api/providers") return Response.json(profile ? [profile] : []);
    if (method === "GET" && ["/api/personas", "/api/providers/saved_plan/model-favorites"].includes(path)) return Response.json([]);
    if (method === "GET" && path === `${oauthPath}/status`) return Response.json({
      capabilities: { directSignIn: true, localHelper: true, headlessPairing: false }, localAdmin: true, accounts: [account], links: [],
    });
    if (method === "POST" && path === `${oauthPath}/models`) {
      catalogs.push(await body());
      return Response.json({ models: [{ id: "first", label: "First option" }, { id: "chosen", label: "Chosen option" }] });
    }
    if (method === "POST" && path === `${oauthPath}/login`) {
      writes.push("login");
      return Response.json({ flowId: "wizard_flow", launchPath: `${oauthPath}/login/wizard_flow/launch`, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    }
    if (method === "GET" && path === `${oauthPath}/login/wizard_flow/status`) return Response.json({ flowId: "wizard_flow", status: "waiting" });
    if (method === "POST" && path === `${oauthPath}/login/wizard_flow/cancel`) {
      writes.push("cancel");
      return Response.json({ flowId: "wizard_flow", status: "cancelled" });
    }
    if (method === "POST" && path === "/api/providers") {
      const raw = await body();
      bodies.push(raw);
      const saved = saveProviderWithAuthorizationSchema.parse(raw);
      writes.push("save");
      profile = wireProviderProfile({ id: "saved_plan", providerPreset: "openai", endpoint: saved.endpoint,
        defaultModel: saved.defaultModel, hasStoredApiKey: false,
        authorization: { authKind: "chatgpt_plan", planBinding: binding, readiness: "ready", displayLabel: account.displayLabel, email: account.email } });
      return Response.json(profile);
    }
    if (method === "POST" && path === "/api/providers/saved_plan/activate") {
      writes.push("activate");
      if (!profile) throw new Error("Activation before saving the exact profile");
      profile = { ...profile, isActive: true };
      return Response.json(profile);
    }
    throw new Error(`Unexpected wizard request: ${method} ${path}`);
  });
  return { writes, bodies, catalogs };
}

test("desktop onboarding loads only the chosen plan catalog and saves only on explicit model selection and Next", async () => {
  const wire = providerWire();
  const view = renderWizard(1280);
  fireEvent.click(view.getByText("wizard_path_a_title"));
  fireEvent.click(view.getByRole("radio", { name: "Cloud" }));
  fireEvent.change(view.getByPlaceholderText("api_key_placeholder"), { target: { value: "inactive-fixture-key" } });
  fireEvent.click(view.getByRole("radio", { name: "provider_plan_chatgpt" }));
  expect(view.queryByPlaceholderText("api_key_placeholder")).toBeNull();
  expect(view.queryByPlaceholderText(CHATGPT_PLAN_ENDPOINT)).toBeNull();
  const accountRegion = await view.findByRole("region", { name: "provider_plan_account" });
  fireEvent.click(within(accountRegion).getByRole("button", { name: "provider_plan_choose" }));
  fireEvent.click(await view.findByRole("option", { name: /Wizard account/ }));
  expect(wire.catalogs).toEqual([]);
  fireEvent.click(await view.findByRole("button", { name: "refresh_models" }));
  const select = await view.findByRole("button", { name: "select_model" });
  await waitFor(() => expect(select.hasAttribute("disabled")).toBe(false));
  expect(view.getByRole("button", { name: "next" }).hasAttribute("disabled")).toBe(true);
  expect(wire.catalogs).toEqual([binding]);
  expect(wire.writes).toEqual([]);
  fireEvent.click(select);
  fireEvent.click(await view.findByRole("option", { name: "Chosen option" }));
  expect(wire.writes).toEqual([]);
  fireEvent.click(view.getByRole("button", { name: "next" }));
  expect(await view.findByText("ws_name_label")).toBeDefined();
  expect(wire.writes).toEqual(["save", "activate"]);
  expect(wire.bodies[0]).toMatchObject({ endpoint: CHATGPT_PLAN_ENDPOINT, defaultModel: "chosen", coauthorTransport: "responses", authorization: { authKind: "chatgpt_plan", planBinding: binding } });
  expect(wire.bodies[0]).not.toHaveProperty("apiKey");
});

test("phone onboarding can be skipped before setup or during an outstanding plan sign-in", async () => {
  const wire = providerWire();
  const first = renderWizard(320);
  fireEvent.click(first.getByRole("button", { name: "wizard_skip_all" }));
  expect(first.queryByText("wizard_path_a_title")).toBeNull();
  expect(wire.writes).toEqual([]);
  first.unmount();

  const view = renderWizard(320);
  fireEvent.click(view.getByText("wizard_path_a_title"));
  fireEvent.click(view.getByRole("radio", { name: "Cloud" }));
  fireEvent.click(view.getByRole("button", { name: "provider_plan_api_key" }));
  fireEvent.click(await view.findByRole("option", { name: "provider_plan_chatgpt" }));
  fireEvent.click(await view.findByRole("button", { name: "provider_plan_continue" }));
  await view.findByRole("link", { name: "provider_plan_open_browser" });
  fireEvent.click(view.getByRole("button", { name: "skip" }));
  expect(await view.findByText("ws_name_label")).toBeDefined();
  await waitFor(() => expect(wire.writes).toEqual(["login", "cancel"]));
  expect(wire.catalogs).toEqual([]);
  expect(wire.bodies).toEqual([]);
});
