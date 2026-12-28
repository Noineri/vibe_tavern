// L1: no filesystem paths; fetch and stores restored; parked promises control order;
// no platform or worker ordering assumptions; assertions read settled state;
// no database, external provider or filesystem setup.
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { toast } from "sonner";
import { testFetch } from "@vibe-tavern/test-fetch";
import { resolveMessageEditorModelPair } from "@vibe-tavern/domain";
import { useDomEnv } from "../../../../test/dom-env.js";
import { getT } from "../../../i18n/locale-helpers.js";
import { wireProviderProfile, wireUiSettings } from "../../../../test/wire-fixtures.js";
import type { UiSettingsRecord } from "../../../api/types.js";

useDomEnv();
const { act, renderHook, waitFor } = await import("@testing-library/react");
const { fetchBootstrapAction, patchAgentKindSettingsAction, patchUiSettingsAction, useBootstrapStore } = await import("../../../stores/api-actions/bootstrap-actions.js");
const { useProviderDataStore } = await import("../../../stores/provider-data-store.js");
const { useAiAssistantRunner } = await import("./use-ai-assistant-runner.js");
const { getPendingMessageEditorSelection } = await import("./message-editor-selection-persistence.js");
const originalFetch = globalThis.fetch;
const originalBootstrap = useBootstrapStore.getState();
const originalProviders = useProviderDataStore.getState();

beforeEach(() => {
  globalThis.fetch = originalFetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  useBootstrapStore.setState(originalBootstrap, true);
  useProviderDataStore.setState(originalProviders, true);
});
afterAll(() => {
  globalThis.fetch = originalFetch;
  useBootstrapStore.setState(originalBootstrap, true);
  useProviderDataStore.setState(originalProviders, true);
});

test("late settings response cannot restore an older editor provider and model", async () => {
  const initial: UiSettingsRecord = { ...wireUiSettings(),
    messageEditorProviderId: "editor-profile", messageEditorModelName: "editor-a",
    aiAssistantProviderId: "legacy-profile", aiAssistantModelName: "legacy-model",
  };
  useBootstrapStore.setState({ data: {
    initialChatId: null, snapshot: null, isFirstRun: false, allCharacters: [], promptPresets: [],
    uiSettings: initial, agentKindSettings: {}, isArmServer: false,
  } });
  useProviderDataStore.setState({ profiles: [
    wireProviderProfile({ id: "editor-profile", defaultModel: "profile-default" }),
    wireProviderProfile({ id: "new-profile", defaultModel: "other-default" }),
  ] });
  const requests: Array<{ body: Record<string, unknown>; response: PromiseWithResolvers<Response> }> = [];
  const staleBootstrap = Promise.withResolvers<Response>();
  const initialBootstrap = useBootstrapStore.getState().data;
  if (!initialBootstrap) throw new Error("Bootstrap fixture is missing");
  globalThis.fetch = testFetch(async (input, init) => {
    const url = new URL(String(input).replace(/^null(?=\/api\/)/, ""), "http://gateway.test");
    if (url.pathname === "/api/bootstrap") return staleBootstrap.promise;
    if (url.pathname.endsWith("/models")) return Response.json({ models: [] });
    if (url.pathname === "/api/settings/ui" && init?.method === "PATCH") {
      const response = Promise.withResolvers<Response>();
      requests.push({ body: JSON.parse(String(init.body)) as Record<string, unknown>, response });
      return response.promise;
    }
    throw new Error(`Unexpected ${init?.method ?? "GET"} ${url.pathname}`);
  });
  const { result, rerender } = renderHook(({ isOpen }) => {
    const settings = useBootstrapStore((state) => state.data?.uiSettings ?? null);
    const seed = resolveMessageEditorModelPair(settings);
    return useAiAssistantRunner({ isOpen, seedProviderId: seed.providerId, seedModelName: seed.modelName, persistSelection: true, persistContext: "message-editor" });
  }, { initialProps: { isOpen: true } });
  await waitFor(() => expect(result.current.modelName).toBe("editor-a"));
  const staleSettings = Promise.withResolvers<UiSettingsRecord>();
  const reload = fetchBootstrapAction({ silent: true, skipSnapshotSync: true });
  const unrelatedSave = patchUiSettingsAction({ theme: "light" }, async () => staleSettings.promise);
  act(() => {
    result.current.handleProviderChange("new-profile");
    result.current.handleModelChange("editor-new");
  });
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]!.body).toEqual({ messageEditorProviderId: "new-profile", messageEditorModelName: null });
  const sidechat = { agentKind: "sidechat-ooc", providerProfileId: "editor-profile", modelName: "sidechat-b", defaultProfileId: null, updatedAt: "", servesChatModes: [], autoCompactDefault: true };
  await act(async () => { await patchAgentKindSettingsAction("sidechat-ooc", { modelName: "sidechat-b" }, async () => sidechat); });
  expect(result.current.modelName).toBe("editor-new");
  const newest: UiSettingsRecord = { ...initial, messageEditorProviderId: "new-profile", messageEditorModelName: "editor-new" };
  const older: UiSettingsRecord = { ...initial, messageEditorProviderId: "new-profile", messageEditorModelName: null };
  await act(async () => { requests[0]!.response.resolve(Response.json(older)); await requests[0]!.response.promise; });
  expect(result.current.modelName).toBe("editor-new");
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[1]!.body).toEqual({ messageEditorProviderId: "new-profile", messageEditorModelName: "editor-new" });
  await act(async () => { requests[1]!.response.resolve(Response.json(newest)); await requests[1]!.response.promise; });
  await act(async () => { staleSettings.resolve({ ...initial, theme: "light" }); await unrelatedSave; });
  expect(useBootstrapStore.getState().data?.uiSettings.theme).toBe("light");
  await act(async () => { staleBootstrap.resolve(Response.json({ ...initialBootstrap, agentKindSettings: { "sidechat-ooc": sidechat }, uiSettings: { ...initial, language: "ru" } })); await reload; });
  expect(useBootstrapStore.getState().data?.uiSettings.language).toBe("ru");
  expect(useBootstrapStore.getState().data?.uiSettings.messageEditorModelName).toBe("editor-new");
  expect(result.current.modelName).toBe("editor-new");
  expect(useBootstrapStore.getState().data?.agentKindSettings["sidechat-ooc"]?.modelName).toBe("sidechat-b");
  expect(useBootstrapStore.getState().data?.uiSettings.aiAssistantModelName).toBe("legacy-model");

  const toastSpy = spyOn(toast, "error");
  try {
    act(() => result.current.handleModelChange("editor-unsaved"));
    await waitFor(() => expect(requests).toHaveLength(3));
    await act(async () => { requests[2]!.response.resolve(Response.json({ error: "write failed" }, { status: 500 })); await requests[2]!.response.promise; });
    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(getT()("message_editor_selection_save_error")));
    expect(result.current.modelName).toBe("editor-unsaved");
    rerender({ isOpen: false });
    rerender({ isOpen: true });
    expect(result.current.modelName).toBe("editor-unsaved");
    act(() => result.current.handleModelChange("editor-retried"));
    await waitFor(() => expect(requests).toHaveLength(4));
    const retried: UiSettingsRecord = { ...newest, messageEditorModelName: "editor-retried" };
    await act(async () => { requests[3]!.response.resolve(Response.json(retried)); await requests[3]!.response.promise; });
    await waitFor(() => expect(useBootstrapStore.getState().data?.uiSettings.messageEditorModelName).toBe("editor-retried"));
    expect(result.current.modelName).toBe("editor-retried");
    toastSpy.mockClear();
    act(() => {
      result.current.handleModelChange("editor-retried");
      result.current.handleModelChange("editor-retried");
    });
    await waitFor(() => expect(requests).toHaveLength(5));
    await act(async () => { requests[4]!.response.resolve(Response.json({ error: "obsolete failure" }, { status: 500 })); await requests[4]!.response.promise; });
    await waitFor(() => expect(requests).toHaveLength(6));
    expect(toastSpy).not.toHaveBeenCalled();
    await act(async () => { requests[5]!.response.resolve(Response.json(retried)); await requests[5]!.response.promise; });
    await waitFor(() => expect(useBootstrapStore.getState().data?.uiSettings.messageEditorModelName).toBe("editor-retried"));
    await waitFor(() => expect(getPendingMessageEditorSelection()).toBeNull());
  } finally {
    toastSpy.mockRestore();
  }
});
