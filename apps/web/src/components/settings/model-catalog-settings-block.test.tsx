/** MCE-3b: real modal/registries, typed oracle API/store and canonical actions.
 * Only HTTP and EventSource delivery are doubled; no module-level UI mocks. */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { DetachedWindowAPI } from "happy-dom";
import type { ModelCatalogStatus, ModelOracleNotice } from "@vibe-tavern/api-contracts";
import { testFetch } from "@vibe-tavern/test-fetch";
import { useDomEnv } from "../../../test/dom-env.js";
import en from "../../i18n/locales/en.json";
import ru from "../../i18n/locales/ru.json";

useDomEnv({ failOnNetwork: true });
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = window.location.href;
// Hono's real client captures its browser origin at module initialization.
browser.happyDOM.setURL("http://localhost");
const { render, fireEvent, act, cleanup, waitFor } = await import("@testing-library/react");
const { ModelCatalogSettingsBlock, registerModelCatalogSettingsBlock } = await import("./model-catalog-settings-block.js");
const { NetworkSettingsProvider, registerNetworkSettingsSection, openNetworkSettings } = await import("./network-settings-section.js");
const { getNetworkSettingsBlocks, registerNetworkSettingsBlock } = await import("../../lib/network-settings-registry.js");
const { getSettingsSections, registerSettingsSection } = await import("../../lib/settings-section-registry.js");
const { SettingsModal } = await import("../modals/SettingsModal.js");
const { TooltipProvider } = await import("../shared/Tooltip.js");
const { LocaleProvider } = await import("../../i18n/context.js");
const { i18next, initI18n } = await import("../../i18n/i18n.js");
const { createModelOracleStore } = await import("../../stores/model-oracle-store.js");
const { getModelCatalogStatus, refreshModelCatalog, subscribeToModelOracle } = await import("../../api/model-oracle-api.js");
const { refreshProviderModelCachesAction } = await import("../../stores/api-actions/provider-actions.js");
const { useBootstrapStore } = await import("../../stores/api-actions/bootstrap-actions.js");
const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
const { useModalStore } = await import("../../stores/modal-store.js");
const { wireUiSettings, wireProviderProfile } = await import("../../../test/wire-fixtures.js");

type Store = ReturnType<typeof createModelOracleStore>;
const COLD: ModelCatalogStatus = { loading: false, snapshot: null, error: null };
const GOOD: ModelCatalogStatus = { ...COLD, snapshot: { lastSuccessAt: "2026-11-29T12:00:00.000Z", modelCount: 23 } };
const originals = {
  fetch: globalThis.fetch, bootstrap: useBootstrapStore.getState(), providers: useProviderDataStore.getState(),
  modal: useModalStore.getState(), blocks: getNetworkSettingsBlocks(), sections: getSettingsSections(),
  language: i18next.language, width: window.innerWidth,
};
const disposers: Array<() => void> = [];
const proxy = { id: "office", name: "Office", url: "https://proxy.example", username: "", hasStoredPassword: false, sortOrder: 0, createdAt: "0", updatedAt: "0" };
const proxyOps = { onCreate: async () => proxy, onUpdate: async () => proxy, onDelete: async () => {}, onRefresh: async () => {}, onProvidersChanged: async () => {} };

function restore() {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  for (const block of originals.blocks) registerNetworkSettingsBlock(block);
  for (const section of originals.sections) registerSettingsSection(section);
  globalThis.fetch = originals.fetch;
  useBootstrapStore.setState(originals.bootstrap, true);
  useProviderDataStore.setState(originals.providers, true);
  useModalStore.setState(originals.modal, true);
  browser.happyDOM.setWindowSize({ width: originals.width });
}
beforeEach(async () => {
  restore();
  initI18n("en");
  await i18next.changeLanguage("en");
  browser.happyDOM.setWindowSize({ width: 1280 });
});
afterEach(() => { cleanup(); restore(); });
afterAll(async () => {
  cleanup(); restore();
  browser.happyDOM.setURL(originalUrl);
  if (i18next.isInitialized) await i18next.changeLanguage(originals.language || "en");
});

function harness() {
  let saved = wireUiSettings();
  useBootstrapStore.setState({ data: {
    initialChatId: null, snapshot: null, isFirstRun: false, allCharacters: [], promptPresets: [],
    uiSettings: saved, agentKindSettings: {}, isArmServer: false,
  } });
  const profile = wireProviderProfile({ name: "Local profile", defaultModel: "selected-model" });
  const enriched = wireProviderProfile({ ...profile, name: "Server name", defaultModel: "other-model", cachedModels: {
    cachedAt: "2026-11-29T12:00:00.000Z", models: [{ id: "selected-model", label: "Selected", capabilities: { reasoning: true, vision: false } }],
  } });
  useProviderDataStore.setState({ profiles: [profile] });
  const requests: Array<{ path: string; method: string; body: string | undefined; signal?: AbortSignal | null }> = [];
  const sources: Array<EventTarget & { close: ReturnType<typeof mock<() => void>> }> = [];
  let status = COLD;
  let readReply = async () => status;
  let refreshReply = async () => GOOD;
  let patchFails = false;
  globalThis.fetch = testFetch(async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const path = new URL(request?.url ?? String(input), "http://localhost").pathname;
    const method = init?.method ?? request?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : request?.body ? await request.clone().text() : undefined;
    requests.push({ path, method, body, signal: init?.signal ?? request?.signal });
    if (path.endsWith("/model-oracle/status")) return Response.json(await readReply());
    if (path.endsWith("/model-oracle/refresh")) { status = await refreshReply(); return Response.json(status); }
    if (path === "/api/settings/ui" && method === "PATCH") {
      if (patchFails) return Response.json({ error: "private server failure" }, { status: 500 });
      const patch: Partial<typeof saved> = JSON.parse(body ?? "{}");
      saved = { ...saved, ...patch };
      return Response.json(saved);
    }
    if (path === "/api/providers/profile-1") return Response.json(enriched);
    if (path === "/api/settings/mobile-access") return Response.json({ ips: [], port: 8787, token: null, tlsEnabled: false });
    throw new Error(`Unexpected oracle UI HTTP: ${method} ${path}`);
  });
  const store = createModelOracleStore({
    readStatus: getModelCatalogStatus, refresh: refreshModelCatalog, refreshProviderCaches: refreshProviderModelCachesAction,
    subscribe: (callbacks) => subscribeToModelOracle(callbacks, () => {
      const source = Object.assign(new EventTarget(), { close: mock(() => undefined) });
      sources.push(source);
      return source;
    }),
  });
  return {
    store, sources, requests, profile,
    setStatus: (next: ModelCatalogStatus) => { status = next; },
    readWith: (fn: typeof readReply) => { readReply = fn; },
    refreshWith: (fn: typeof refreshReply) => { refreshReply = fn; },
    failPatch: () => { patchFails = true; },
    emit: (notice: ModelOracleNotice, source = sources.at(-1)) => source?.dispatchEvent(new MessageEvent("model.oracle", { data: JSON.stringify(notice) })),
    ready: () => sources.at(-1)?.dispatchEvent(new MessageEvent("ready", { data: "{}" })),
  };
}

function Host({ store, modal = false, defaultProxyId = null, locale = "en" }: {
  store: Store; modal?: boolean; defaultProxyId?: string | null; locale?: "en" | "ru";
}) {
  return <LocaleProvider initialLocale={locale}><TooltipProvider>
    <NetworkSettingsProvider value={{ proxies: [proxy], defaultProxyId, ...proxyOps }}>
      {modal ? <SettingsModal /> : <ModelCatalogSettingsBlock store={store} />}
    </NetworkSettingsProvider>
  </TooltipProvider></LocaleProvider>;
}

async function shown(h: ReturnType<typeof harness>) {
  const view = render(<Host store={h.store} />);
  await view.findByText(en.model_catalog_no_data);
  return view;
}

const loadCalls = (h: ReturnType<typeof harness>) => h.requests.filter((request) => request.path.endsWith("/model-oracle/refresh"));
const patches = (h: ReturnType<typeof harness>) => h.requests.filter((request) => request.method === "PATCH");
/** Tab labels of the Network strip; the caller supplies the localized section name. */
const tabNames = (view: ReturnType<typeof render>, networkLabel: string) =>
  Array.from(view.getByRole("radiogroup", { name: networkLabel }).querySelectorAll("[role='radio']"), (radio) => radio.textContent);

describe("operated model catalog settings", () => {
  test.each([
    { error: "missing-default-proxy", copy: en.model_catalog_error_missing_default_proxy },
    { error: "fetch-failed", copy: en.model_catalog_error_fetch_failed },
    { error: "invalid-catalog", copy: en.model_catalog_error_invalid_catalog },
    { error: "cache-write-failed", copy: en.model_catalog_error_cache_write_failed },
  ] as const)("reports $error without hiding the saved timestamp or count", async ({ error, copy }) => {
    const h = harness();
    h.setStatus({ ...GOOD, error });
    const view = render(<Host store={h.store} />);
    await view.findByText(copy);
    expect(view.getByRole("alert").textContent).toBe(copy);
    expect(view.getByText(en.model_catalog_retained_snapshot)).toBeTruthy();
    expect(view.container.querySelector("time")?.getAttribute("datetime")).toBe(GOOD.snapshot?.lastSuccessAt);
    expect(view.getByText(en.model_catalog_model_count.replace("{total}", "23"))).toBeTruthy();
    expect(loadCalls(h)).toEqual([]);
  });

  test("opens with read-only status and default controls; manual loading works with automation off", async () => {
    const h = harness();
    const view = await shown(h);
    expect(view.getByRole("switch", { name: en.model_catalog_auto_refresh }).getAttribute("aria-checked")).toBe("false");
    expect(view.getByRole("switch", { name: en.model_catalog_use_proxy }).getAttribute("aria-checked")).toBe("false");
    expect(view.getByRole("radio", { name: en.reasoning_effort_fallback_higher }).getAttribute("aria-checked")).toBe("true");
    expect(loadCalls(h)).toEqual([]);
    expect(h.sources).toHaveLength(1);
    fireEvent.click(view.getByRole("button", { name: en.model_catalog_load }));
    await view.findByRole("button", { name: en.model_catalog_refresh });
    expect(loadCalls(h)).toHaveLength(1);
    expect(loadCalls(h)[0]!.body).toBe("{}");
    expect(view.getByText(en.model_catalog_model_count.replace("{total}", "23"))).toBeTruthy();
    expect(patches(h)).toEqual([]);
  });

  test("loads one operation, keeps settings visible while busy, and retains metadata after failure", async () => {
    const h = harness();
    const result = Promise.withResolvers<ModelCatalogStatus>();
    h.refreshWith(() => result.promise);
    const view = await shown(h);
    const button = view.getByRole("button", { name: en.model_catalog_load });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(loadCalls(h)).toHaveLength(1));
    expect(view.getByRole("button", { name: en.model_catalog_load }).hasAttribute("disabled")).toBe(true);
    expect(view.getByText(en.model_catalog_loading)).toBeTruthy();
    expect(view.getByRole("switch", { name: en.model_catalog_use_proxy })).toBeTruthy();
    expect(view.getByRole("radiogroup", { name: en.reasoning_effort_fallback_direction })).toBeTruthy();
    await act(async () => { result.resolve(GOOD); await result.promise; });
    await view.findByRole("button", { name: en.model_catalog_refresh });
    h.refreshWith(async () => ({ ...GOOD, error: "fetch-failed" }));
    fireEvent.click(view.getByRole("button", { name: en.model_catalog_refresh }));
    await view.findByText(en.model_catalog_error_fetch_failed);
    expect(view.getByText(en.model_catalog_retained_snapshot)).toBeTruthy();
    expect(view.getByText(en.model_catalog_model_count.replace("{total}", "23"))).toBeTruthy();
  });

  test("toggles and direction persist through the real canonical PATCH action, without UI-owned refreshes", async () => {
    const h = harness();
    const view = await shown(h);
    for (const next of [true, false]) {
      fireEvent.click(view.getByRole("switch", { name: en.model_catalog_auto_refresh }));
      await waitFor(() => expect(useBootstrapStore.getState().data?.uiSettings.modelCatalogAutoRefresh).toBe(next));
    }
    fireEvent.click(view.getByRole("radio", { name: en.reasoning_effort_fallback_lower }));
    await waitFor(() => expect(useBootstrapStore.getState().data?.uiSettings.reasoningEffortFallbackDirection).toBe("lower"));
    expect(view.getByRole("radio", { name: en.reasoning_effort_fallback_lower }).getAttribute("aria-checked")).toBe("true");
    expect(patches(h).map((request) => JSON.parse(request.body!))).toEqual([
      { modelCatalogAutoRefresh: true }, { modelCatalogAutoRefresh: false }, { reasoningEffortFallbackDirection: "lower" },
    ]);
    expect(loadCalls(h)).toEqual([]);
  });

  test("missing default proxy is explained from the shared context and saves no routing override", async () => {
    const h = harness();
    const view = await shown(h);
    fireEvent.click(view.getByRole("switch", { name: en.model_catalog_use_proxy }));
    await view.findByText(en.model_catalog_error_missing_default_proxy);
    expect(useBootstrapStore.getState().data?.uiSettings.modelCatalogUseProxy).toBe(true);
    view.rerender(<Host store={h.store} defaultProxyId="office" />);
    expect(view.queryByText(en.model_catalog_error_missing_default_proxy)).toBeNull();
    expect(patches(h).map((request) => JSON.parse(request.body!))).toEqual([{ modelCatalogUseProxy: true }]);
    expect(loadCalls(h)).toEqual([]);
  });

  test("failed saves retain the canonical choice and explain failure without rendering private messages", async () => {
    const h = harness();
    const view = await shown(h);
    h.failPatch();
    fireEvent.click(view.getByRole("radio", { name: en.reasoning_effort_fallback_lower }));
    await view.findByRole("alert");
    expect(view.getByRole("alert").textContent).toBe(en.request_failed);
    expect(view.getByRole("radio", { name: en.reasoning_effort_fallback_higher }).getAttribute("aria-checked")).toBe("true");
    expect(view.queryByText("private server failure")).toBeNull();
  });

  test("failed status reads do not invent a cold cache and manual retry remains available", async () => {
    const h = harness();
    h.readWith(async () => { throw new Error("offline status"); });
    const view = render(<Host store={h.store} />);
    await view.findByText(en.model_catalog_error_status_request);
    expect(view.queryByText(en.model_catalog_no_data)).toBeNull();
    fireEvent.click(view.getByRole("button", { name: en.model_catalog_load }));
    await view.findByRole("button", { name: en.model_catalog_refresh });
  });

  test("catalog metadata survives disabling automation and aborted status reads on unmount", async () => {
    const h = harness();
    h.setStatus(GOOD);
    const view = render(<Host store={h.store} />);
    await view.findByRole("button", { name: en.model_catalog_refresh });
    fireEvent.click(view.getByRole("switch", { name: en.model_catalog_auto_refresh }));
    await waitFor(() => expect(useBootstrapStore.getState().data?.uiSettings.modelCatalogAutoRefresh).toBe(true));
    fireEvent.click(view.getByRole("switch", { name: en.model_catalog_auto_refresh }));
    await waitFor(() => expect(useBootstrapStore.getState().data?.uiSettings.modelCatalogAutoRefresh).toBe(false));
    expect(h.store.getState().status?.snapshot).toEqual(GOOD.snapshot);
    view.unmount();
    expect(h.sources[0]!.close).toHaveBeenCalledTimes(1);
    expect(h.requests.filter((request) => request.path.endsWith("/status")).every((request) => request.signal?.aborted)).toBe(true);
    expect(h.store.getState().status?.snapshot).toEqual(GOOD.snapshot);
  });

  test("real registration reaches the existing Network modal and cache notices preserve proxy drafts and selected models", async () => {
    const h = harness();
    disposers.push(registerNetworkSettingsSection(), registerModelCatalogSettingsBlock({ store: h.store }));
    openNetworkSettings();
    const view = render(<Host store={h.store} modal />);
    await view.findByTestId("proxy-row-office");
    expect(tabNames(view, en.settings_section_network)).toEqual([en.proxies, en.model_catalog_title, en.mobile_access]);
    // The catalog lease lives only while its tab is mounted; the notice lands there.
    fireEvent.click(view.getByRole("radio", { name: en.model_catalog_title }));
    await view.findByText(en.model_catalog_no_data);
    act(() => { h.emit({ kind: "cache-changed", providerProfileIds: ["profile-1"] }); });
    await waitFor(() => expect(useProviderDataStore.getState().profiles[0]?.cachedModels?.models[0]?.capabilities?.reasoning).toBe(true));
    expect(useProviderDataStore.getState().profiles[0]).toMatchObject({ name: "Local profile", defaultModel: "selected-model" });
    // The untouched proxies pane keeps its list and the editor still opens on the shared source.
    fireEvent.click(view.getByRole("radio", { name: en.proxies }));
    fireEvent.pointerDown(view.getByTestId("proxy-row-office"));
    fireEvent.change(view.getByLabelText(en.proxy_name), { target: { value: "Unsaved proxy" } });
    expect(view.getByDisplayValue("Unsaved proxy")).toBeTruthy();
    expect(h.requests.some((request) => request.path.includes("bootstrap") || request.path.endsWith("/models"))).toBe(false);
  });

  test("a catalog refresh admitted on its tab survives leaving and returning without duplication", async () => {
    const h = harness();
    disposers.push(registerNetworkSettingsSection(), registerModelCatalogSettingsBlock({ store: h.store }));
    openNetworkSettings();
    const view = render(<Host store={h.store} modal />);
    fireEvent.click(view.getByRole("radio", { name: en.model_catalog_title }));
    await view.findByText(en.model_catalog_no_data);
    const result = Promise.withResolvers<ModelCatalogStatus>();
    h.refreshWith(() => result.promise);
    fireEvent.click(view.getByRole("button", { name: en.model_catalog_load }));
    await waitFor(() => expect(loadCalls(h)).toHaveLength(1));
    // Leaving the tab mid-refresh closes the pane's event lease but keeps the admitted load running.
    fireEvent.click(view.getByRole("radio", { name: en.proxies }));
    await view.findByTestId("proxy-row-office");
    expect(h.sources[0]!.close).toHaveBeenCalledTimes(1);
    expect(loadCalls(h)[0]!.signal?.aborted ?? false).toBe(false);
    // Returning remounts the pane on a fresh lease and shows the retained result once it lands.
    fireEvent.click(view.getByRole("radio", { name: en.model_catalog_title }));
    await view.findByText(en.model_catalog_loading);
    expect(h.sources).toHaveLength(2);
    await act(async () => { result.resolve(GOOD); await result.promise; });
    await view.findByText(en.model_catalog_model_count.replace("{total}", "23"));
    expect(h.store.getState().status).toEqual(GOOD);
    expect(loadCalls(h)).toHaveLength(1);
  });

  test("a transport failure remains distinct from a valid catalog error and retains loaded facts", async () => {
    const h = harness();
    h.setStatus(GOOD);
    h.refreshWith(async () => { throw new Error("private transport exception"); });
    const view = render(<Host store={h.store} />);
    await view.findByRole("button", { name: en.model_catalog_refresh });
    fireEvent.click(view.getByRole("button", { name: en.model_catalog_refresh }));
    await view.findByText(en.model_catalog_error_refresh_request);
    expect(h.store.getState().status).toEqual(GOOD);
    expect(view.getByText(en.model_catalog_retained_snapshot)).toBeTruthy();
    expect(view.queryByText("private transport exception")).toBeNull();
  });

  test("a lost response after the loading notice does not strand the manual retry button", async () => {
    const h = harness();
    h.setStatus(GOOD);
    h.refreshWith(async () => {
      h.emit({ kind: "status", status: { ...GOOD, loading: true } });
      throw new Error("connection lost after admission");
    });
    const view = render(<Host store={h.store} />);
    await view.findByRole("button", { name: en.model_catalog_refresh });
    fireEvent.click(view.getByRole("button", { name: en.model_catalog_refresh }));
    await view.findByText(en.model_catalog_error_refresh_request);
    expect(view.getByRole("button", { name: en.model_catalog_refresh }).hasAttribute("disabled")).toBe(false);
    expect(h.store.getState().status?.snapshot).toEqual(GOOD.snapshot);
    h.refreshWith(async () => GOOD);
    fireEvent.click(view.getByRole("button", { name: en.model_catalog_refresh }));
    await waitFor(() => expect(h.store.getState().requestError).toBeNull());
    await waitFor(() => expect(h.store.getState().isRefreshing).toBe(false));
    expect(loadCalls(h)).toHaveLength(2);
  });

  test("an admitted manual operation survives closing the settings block", async () => {
    const h = harness();
    const result = Promise.withResolvers<ModelCatalogStatus>();
    h.refreshWith(() => result.promise);
    const view = await shown(h);
    try {
      fireEvent.click(view.getByRole("button", { name: en.model_catalog_load }));
      await waitFor(() => expect(loadCalls(h)).toHaveLength(1));
      const admitted = h.store.getState().refresh();
      view.unmount();
      expect(h.sources[0]!.close).toHaveBeenCalledTimes(1);
      expect(loadCalls(h)[0]!.signal?.aborted ?? false).toBe(false);
      result.resolve(GOOD);
      await admitted;
      expect(h.store.getState().status).toEqual(GOOD);
      expect(loadCalls(h)).toHaveLength(1);
    } finally { result.resolve(GOOD); }
  });

  test("an aborted old status GET cannot overwrite a newly opened block", async () => {
    const h = harness();
    const old = Promise.withResolvers<ModelCatalogStatus>();
    let reads = 0;
    h.readWith(() => ++reads === 1 ? old.promise : Promise.resolve(GOOD));
    const first = render(<Host store={h.store} />);
    try {
      await waitFor(() => expect(reads).toBe(1));
      first.unmount();
      const second = render(<Host store={h.store} />);
      await second.findByRole("button", { name: en.model_catalog_refresh });
      await act(async () => { old.resolve(COLD); await old.promise; });
      expect(h.store.getState().status).toEqual(GOOD);
      expect(h.store.getState().requestError).toBeNull();
      expect(h.sources).toHaveLength(2);
      expect(h.sources[0]!.close).toHaveBeenCalledTimes(1);
    } finally { old.resolve(COLD); }
  });

  test("phone registration keeps catalog controls and the existing Network Back navigation", async () => {
    browser.happyDOM.setWindowSize({ width: 320 });
    const h = harness();
    disposers.push(registerNetworkSettingsSection(), registerModelCatalogSettingsBlock({ store: h.store }));
    openNetworkSettings();
    const view = render(<Host store={h.store} modal />);
    await view.findByTestId("proxy-row-office");
    expect(tabNames(view, en.settings_section_network)).toEqual([en.proxies, en.model_catalog_title]);
    expect(view.queryByText(en.mobile_access)).toBeNull();
    fireEvent.click(view.getByRole("radio", { name: en.model_catalog_title }));
    await view.findByText(en.model_catalog_no_data);
    fireEvent.click(view.getByRole("button", { name: en.back }));
    await view.findByRole("button", { name: en.settings_section_network });
    expect(h.sources[0]!.close).toHaveBeenCalledTimes(1);
    fireEvent.click(view.getByRole("button", { name: en.settings_section_network }));
    await view.findByTestId("proxy-row-office");
    fireEvent.click(view.getByRole("radio", { name: en.model_catalog_title }));
    await view.findByRole("button", { name: en.model_catalog_load });
    expect(h.sources).toHaveLength(2);
  });

  test.each([{ locale: "en" }, { locale: "ru" }] as const)("at 320 px in $locale every Network tab label stays whole inside its own scroll lane", async ({ locale }) => {
    browser.happyDOM.setWindowSize({ width: 320 });
    const h = harness();
    disposers.push(registerNetworkSettingsSection(), registerModelCatalogSettingsBlock({ store: h.store }));
    openNetworkSettings();
    const strings = locale === "ru" ? ru : en;
    if (locale === "ru") await i18next.changeLanguage("ru");
    const view = render(<Host store={h.store} modal locale={locale} />);
    await view.findByTestId("proxy-row-office");
    const strip = view.getByRole("radiogroup", { name: strings.settings_section_network });
    expect(tabNames(view, strings.settings_section_network)).toEqual([strings.proxies, strings.model_catalog_title]);
    for (const label of [strings.proxies, strings.model_catalog_title]) {
      expect(view.getByRole("radio", { name: label }).textContent).toBe(label);
    }
    // The strip rides the shared thin horizontal lane (the provider-tabs pattern), not the page.
    expect(strip.closest("[data-scroll-area]")).toBeTruthy();
  });

  test("Russian labels remain complete in the two-choice control on phones", async () => {
    browser.happyDOM.setWindowSize({ width: 320 });
    const h = harness();
    await i18next.changeLanguage("ru");
    const view = render(<Host store={h.store} locale="ru" />);
    await view.findByText(ru.model_catalog_no_data);
    expect(view.getByRole("radio", { name: ru.reasoning_effort_fallback_lower }).textContent).toBe(ru.reasoning_effort_fallback_lower);
    expect(view.getByRole("radio", { name: ru.reasoning_effort_fallback_higher }).textContent).toBe(ru.reasoning_effort_fallback_higher);
    expect(view.getByRole("switch", { name: ru.model_catalog_use_proxy })).toBeTruthy();
  });
});

test("operational connection leases share one stream and detach late events without erasing facts", async () => {
  const h = harness();
  const fallback = mock((_notice: ModelOracleNotice) => undefined);
  const a = h.store.getState().connect();
  const b = h.store.getState().connect(fallback);
  disposers.push(a, b);
  expect(h.sources).toHaveLength(1);
  h.ready();
  expect(h.requests.filter((request) => request.path.endsWith("/status"))).toHaveLength(2);
  expect(loadCalls(h)).toEqual([]);
  act(() => { h.emit({ kind: "status", status: GOOD }); });
  const learned: ModelOracleNotice = { kind: "effort-fallback", eventId: "event-1", providerProfileId: "profile-1", modelId: "model", requested: "max", accepted: "high" };
  h.emit(learned);
  expect(fallback).toHaveBeenCalledWith(learned);
  a(); a();
  expect(h.sources[0]!.close).not.toHaveBeenCalled();
  b();
  expect(h.sources[0]!.close).toHaveBeenCalledTimes(1);
  h.emit({ kind: "status", status: COLD });
  expect(h.store.getState().status).toEqual(GOOD);
});
