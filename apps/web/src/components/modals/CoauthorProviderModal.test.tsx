import { describe, it, expect, beforeAll, beforeEach, mock } from "bun:test";

import { useDomEnv } from "../../../test/dom-env.js";
import { wireProviderProfile, wireUiSettings } from "../../../test/wire-fixtures.js";
import type { CoauthorConnectionSettingsRecord, ProviderProfileRecord as ClientProviderProfileRecord } from "../../api/types.js";

useDomEnv();

const { render, fireEvent, waitFor, within } = await import("@testing-library/react");

const realBootstrapActions = await import("../../stores/api-actions/bootstrap-actions.js");
const realProviderActions = await import("../../stores/api-actions/provider-actions.js");
const patchUiSettingsAction = mock(
  async (_patch: Parameters<typeof realBootstrapActions.patchUiSettingsAction>[0]) => wireUiSettings(),
);
const loadFavoriteModelsAction = mock(async (_profileId: string) => {});
const loadCoauthorConnectionSettingsAction = mock(async (_profileId: string): Promise<CoauthorConnectionSettingsRecord | null> => null);
const upsertCoauthorConnectionSettingsAction = mock(async (_profileId: string, _body: unknown) => ({}));
const updateProviderProfileAction = mock(
  async (_profileId: string, patch: Parameters<typeof realProviderActions.updateProviderProfileAction>[1]) =>
    wireProviderProfile({ coauthorTransport: patch.coauthorTransport ?? "chat_completions" }),
);
// i18n is NOT mocked: the modal renders providerless, so the real `useT`
// returns the STABLE module-scope context default (identity `t`) — key-verbatim
// assertions work with zero process-global registration. A `useT` override
// here (a fresh literal per call, on top of that) poisoned real-LocaleProvider
// consumers in co-loaded files (owner order 2026-10-24, co-load pair fixes).
mock.module("../../stores/api-actions/bootstrap-actions.js", () => ({ ...realBootstrapActions, patchUiSettingsAction }));
mock.module("../../stores/api-actions/provider-actions.js", () => ({
  ...realProviderActions,
  loadFavoriteModelsAction,
  updateProviderProfileAction,
  loadCoauthorConnectionSettingsAction,
  upsertCoauthorConnectionSettingsAction,
}));

const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
const { useBootstrapStore } = await import("../../stores/api-actions/bootstrap-actions.js");
let TooltipProvider: typeof import("../shared/Tooltip.js").TooltipProvider;
let CoauthorProviderModal: typeof import("./CoauthorProviderModal.js").CoauthorProviderModal;
beforeAll(async () => {
  ({ TooltipProvider } = await import("../shared/Tooltip.js"));
  ({ CoauthorProviderModal } = await import("./CoauthorProviderModal.js"));
});

function makeProfile(id: string, name: string, over: Record<string, unknown> = {}): ClientProviderProfileRecord {
  return {
    id, name, providerPreset: "openai", coauthorTransport: "chat_completions", endpoint: "https://api.test/v1",
    defaultModel: null, isActive: false, hasStoredApiKey: true,
    cachedModels: { models: [{ id: "tool-model", label: "Tool Model", contextLength: 32_000, capabilities: { tools: true } }] },
    ...over,
  } as ClientProviderProfileRecord;
}

function makeRow(profileId: string, modelName: string, settings: Record<string, unknown> = {}, sortOrder: number | null = null): CoauthorConnectionSettingsRecord {
  return {
    providerProfileId: profileId,
    modelName,
    sortOrder,
    settings: { temperature: 0.42, maxTokens: 8_000, contextBudget: 128_000, pinContextBudget: false, ...settings },
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  } as CoauthorConnectionSettingsRecord;
}

function setBinding(coauthorProviderId: string | null) {
  useBootstrapStore.setState({
    data: {
      initialChatId: null, snapshot: null, isFirstRun: false, allCharacters: [], promptPresets: [],
      uiSettings: { ...wireUiSettings(), coauthorProviderId, updatedAt: "2026-01-01" },
      agentKindSettings: {},
      isArmServer: false,
    },
  });
}

function renderModal(onClose = () => {}, onOpenProviderModal = () => {}) {
  return render(<TooltipProvider><CoauthorProviderModal isOpen={true} onClose={onClose} onOpenProviderModal={onOpenProviderModal} /></TooltipProvider>);
}

describe("CoauthorProviderModal", () => {
  beforeEach(() => {
    mock.clearAllMocks();
    loadCoauthorConnectionSettingsAction.mockImplementation(async () => null);
    useProviderDataStore.setState({ profiles: [], favoritesByProfile: {}, coauthorFavoritesByProfile: {}, coauthorSettingsByProfile: {} });
    useBootstrapStore.setState({ data: null });
  });

  it("renders the fork title + manage-connections action", async () => {
    const view = renderModal();
    await waitFor(() => expect(view.baseElement.textContent).toContain("coauthor.provider.title"));
    expect(view.getByText("coauthor.provider.title")).toBeTruthy();
    expect(view.getByText("coauthor.provider.manage_connections")).toBeTruthy();
  });

  it("shows the selection-only profile list with the bound profile marked active", async () => {
    setBinding("bound-profile");
    useProviderDataStore.setState({
      profiles: [
        makeProfile("bound-profile", "Bound Profile"),
        makeProfile("other-profile", "Other Profile"),
      ],
    });
    const view = renderModal();
    // Behavior change: was `getByText("★ Bound Profile")` (the ★ was an inline
    // title prefix), then the ★ in its own aria-hidden span; now the unified
    // green dot (owner follow-up 2026-10-24, ★ retired), so the row title is
    // the bare name and the marker is asserted separately. The bare name
    // also renders in the connection selector, so the unscoped query sees
    // two nodes (row title + selector); the list-scoped query below pins one.
    await waitFor(() => expect(view.getAllByText("Bound Profile")).toHaveLength(2));
    const profileList = view.getByText("profiles_label").parentElement!;
    expect(profileList.querySelector(".bg-success")).toBeTruthy();
    expect(within(profileList).getAllByText("Bound Profile")).toHaveLength(1);
    expect(within(profileList).getAllByText("Other Profile")).toHaveLength(1);
    expect(within(profileList).queryByText("new_profile_btn")).toBeNull();
    expect(within(profileList).getAllByLabelText("drag")).toHaveLength(2);
  });

  it("manage-connections calls onOpenProviderModal + onClose", async () => {
    let providerOpened = false;
    let closed = false;
    const view = renderModal(() => { closed = true; }, () => { providerOpened = true; });
    await waitFor(() => expect(view.getByText("coauthor.provider.manage_connections")).toBeTruthy());
    fireEvent.click(view.getByText("coauthor.provider.manage_connections"));
    expect(providerOpened).toBe(true);
    expect(closed).toBe(true);
  });

  it("keeps the connection and transport cards, but replaces inherited token limits and the flat list with the selector + sampler panel", async () => {
    setBinding("p1");
    loadCoauthorConnectionSettingsAction.mockImplementation(async (id) => makeRow(id, "tool-model"));
    useProviderDataStore.setState({ profiles: [makeProfile("p1", "Alpha", { maxTokens: 2_000, contextBudget: 16_000 })] });
    const view = renderModal();
    await waitFor(() => expect(view.baseElement.textContent).toContain("sampler_basic_settings"));
    // Behavior change: was a single `getByText("Alpha")` (the row title read
    // "★ Alpha"), then the ★ in the status slot; now the unified dot per
    // the owner follow-up 2026-10-24, so the bare name renders twice: row
    // title + connection selector.
    expect(view.getAllByText("Alpha")).toHaveLength(2);
    expect(view.getByText("coauthor.provider.transport_label")).toBeTruthy();
    expect(view.getByText("coauthor.provider.model_label")).toBeTruthy();
    expect(view.baseElement.textContent).not.toContain("coauthor.provider.tokens_label");
    expect(view.baseElement.querySelector("[data-testid='coauthor-model-list']")).toBeNull();
  });

  it("loads each connection's own set and restores it after switching back", async () => {
    setBinding("p1");
    const rows = {
      p1: makeRow("p1", "one-model", { temperature: 0.11, contextBudget: 32_000 }),
      p2: makeRow("p2", "two-model", { temperature: 0.88, contextBudget: 64_000 }),
    };
    loadCoauthorConnectionSettingsAction.mockImplementation(async (id) => rows[id as keyof typeof rows] ?? null);
    useProviderDataStore.setState({ profiles: [makeProfile("p1", "Alpha"), makeProfile("p2", "Beta")] });
    const view = renderModal();
    await waitFor(() => expect(view.baseElement.textContent).toContain("one-model"));
    fireEvent.pointerDown(within(view.baseElement).getAllByText("openai")[1]!.closest(".cursor-pointer")!);
    await waitFor(() => expect(view.baseElement.textContent).toContain("two-model"));
    fireEvent.pointerDown(within(view.baseElement).getAllByText("openai")[0]!.closest(".cursor-pointer")!);
    await waitFor(() => expect(view.baseElement.textContent).toContain("one-model"));
  });

  it("opens the editor for custom connections with no preset, with or without a saved Co-Author model", async () => {
    setBinding("builtin");
    loadCoauthorConnectionSettingsAction.mockImplementation(async (id) =>
      id === "custom" ? makeRow(id, "saved-model") : null);
    const custom = wireProviderProfile({
      id: "custom", name: "Custom connection", providerPreset: "", defaultModel: "default-model",
      cachedModels: {
        cachedAt: "2026-01-01T00:00:00.000Z",
        models: [{ id: "saved-model", label: "Saved Co-Author model" }, { id: "default-model", label: "Profile default model" }],
      },
    });
    useProviderDataStore.setState({ profiles: [
      makeProfile("builtin", "Preset connection", { defaultModel: "tool-model" }),
      custom,
      { ...custom, id: "new-custom", name: "New custom connection" },
    ] });
    const view = renderModal();
    await waitFor(() => expect(view.getByRole("button", { name: /Tool Model/ })).toBeTruthy());
    const profileList = within(view.getByText("profiles_label").parentElement!);

    fireEvent.pointerDown(profileList.getByText("Custom connection"));
    await waitFor(() => expect(view.getByRole("button", { name: "Saved Co-Author model" })).toBeTruthy());
    expect(view.getByText("sampler_basic_settings")).toBeTruthy();
    expect(view.queryByText("loading")).toBeNull();

    fireEvent.pointerDown(profileList.getByText("New custom connection"));
    await waitFor(() => expect(view.getByRole("button", { name: "Profile default model" })).toBeTruthy());
    expect(view.getByRole("button", { name: "coauthor.provider.use_for_coauthor" }).hasAttribute("disabled")).toBe(false);
  });

  it("places ordered profiles first and keeps unordered profiles in RP order", async () => {
    setBinding("p1");
    useProviderDataStore.setState({
      profiles: [
        makeProfile("p1", "RP first"),
        makeProfile("p2", "RP second"),
        makeProfile("p3", "Co-Author first"),
      ],
      coauthorSettingsByProfile: {
        p1: null,
        p2: null,
        p3: makeRow("p3", "tool-model", {}, 0),
      },
    });
    const view = renderModal();

    await waitFor(() => expect(view.getByText("Co-Author first")).toBeTruthy());
    const profileList = view.getByText("profiles_label").parentElement!;
    const rowNames = Array.from(profileList.querySelectorAll("[class*='border-l-']"))
      .map((row) => row.textContent ?? "");
    const coauthorFirst = rowNames.findIndex((name) => name.includes("Co-Author first"));
    const rpFirst = rowNames.findIndex((name) => name.includes("RP first"));
    const rpSecond = rowNames.findIndex((name) => name.includes("RP second"));
    expect(coauthorFirst).toBeGreaterThanOrEqual(0);
    expect(rpFirst).toBeGreaterThanOrEqual(0);
    expect(rpSecond).toBeGreaterThanOrEqual(0);
    expect(coauthorFirst).toBeLessThan(rpFirst);
    expect(rpFirst).toBeLessThan(rpSecond);
  });

  it("places the test greeting directly after the model selector and before sampler settings", async () => {
    setBinding("p1");
    loadCoauthorConnectionSettingsAction.mockImplementation(async (id) => makeRow(id, "tool-model"));
    useProviderDataStore.setState({ profiles: [makeProfile("p1", "Alpha")] });
    const view = renderModal();

    await waitFor(() => expect(view.getByRole("button", { name: "test_hi_btn" })).toBeTruthy());
    const selector = view.getByText("coauthor.provider.model_label");
    const button = view.getByRole("button", { name: "test_hi_btn" });
    const sampler = view.getByText("sampler_basic_settings");
    expect(Boolean(selector.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(button.compareDocumentPosition(sampler) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  it("uses the Co-Author row limits rather than RP profile limits", async () => {
    setBinding("p1");
    loadCoauthorConnectionSettingsAction.mockImplementation(async (id) => makeRow(id, "tool-model", { maxTokens: 8_000, contextBudget: 128_000 }));
    useProviderDataStore.setState({ profiles: [makeProfile("p1", "Alpha", { maxTokens: 111, contextBudget: 222 })] });
    const view = renderModal();
    await waitFor(() => expect(view.baseElement.textContent).toContain("sampler_basic_settings"));
    const inputValues = Array.from(view.baseElement.querySelectorAll("input")).map((input) => (input as HTMLInputElement).value);
    expect(inputValues).toContain("8000");
    expect(inputValues).toContain("128000");
    expect(inputValues).not.toContain("111");
    expect(inputValues).not.toContain("222");
  });

  it("persists the selected connection's complete set before binding it", async () => {
    setBinding(null);
    const callOrder: string[] = [];
    const row = makeRow("p1", "tool-model", { temperature: 0.42, maxTokens: 1234, contextBudget: 5000, pinContextBudget: true });
    loadCoauthorConnectionSettingsAction.mockImplementation(async () => row);
    upsertCoauthorConnectionSettingsAction.mockImplementationOnce(async (_profileId: string, _body: unknown) => {
      callOrder.push("upsert");
      return {};
    });
    patchUiSettingsAction.mockImplementationOnce(async () => {
      callOrder.push("patch");
      return wireUiSettings();
    });
    useProviderDataStore.setState({ profiles: [makeProfile("p1", "Alpha")] });
    const view = renderModal();
    fireEvent.pointerDown(within(view.baseElement).getByText("openai").closest(".cursor-pointer")!);
    await waitFor(() => expect(view.baseElement.textContent).toContain("Tool Model"));
    fireEvent.click(within(view.baseElement).getByText("coauthor.provider.use_for_coauthor"));
    await waitFor(() => expect(upsertCoauthorConnectionSettingsAction).toHaveBeenCalledWith("p1", {
      modelName: "tool-model",
      settings: expect.objectContaining({ temperature: 0.42, maxTokens: 1234, contextBudget: 5000, pinContextBudget: true }),
    }));
    expect(patchUiSettingsAction).toHaveBeenCalledWith({ coauthorProviderId: "p1" });
    expect(callOrder).toEqual(["upsert", "patch"]);
  });

  it("keeps the Responses transport behavior unchanged", async () => {
    setBinding("p1");
    useProviderDataStore.setState({ profiles: [makeProfile("p1", "OpenAI")] });
    const view = renderModal();
    await waitFor(() => expect(view.baseElement.textContent).toContain("coauthor.provider.transport_responses"));
    fireEvent.click(within(view.baseElement).getByText("coauthor.provider.transport_responses"));
    await waitFor(() => expect(updateProviderProfileAction).toHaveBeenCalledWith("p1", { coauthorTransport: "responses" }));
  });
});
