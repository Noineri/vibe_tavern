import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DetachedWindowAPI } from "happy-dom";
import { useDomEnv } from "../../../test/dom-env.js";
import type { ProxyRecord } from "../../api/types.js";

useDomEnv({ failOnNetwork: true });
const { render, fireEvent, act, cleanup, waitFor } = await import("@testing-library/react");
const { NetworkSettingsProvider, registerNetworkSettingsSection, openNetworkSettings } = await import("./network-settings-section.js");
const { getNetworkSettingsBlocks, registerNetworkSettingsBlock, NETWORK_SETTINGS_ORDER } = await import("../../lib/network-settings-registry.js");
const { getSettingsSections, registerSettingsSection } = await import("../../lib/settings-section-registry.js");
const { SettingsModal } = await import("../modals/SettingsModal.js");
const { TooltipProvider } = await import("../shared/Tooltip.js");
const { useModalStore } = await import("../../stores/modal-store.js");

// L1: no paths/DBs/module doubles/i18n changes; real registry/context/modal/bodies.
// Existing proxy callbacks are DI; only mobile GET is doubled at fetch.
// All registry/global/store/viewport mutations are restored; resolved-state
// waits only, with no OS or execution-order assumptions.
const originalFetch = globalThis.fetch;
const originalModal = useModalStore.getState();
const originalSections = getSettingsSections();
const originalBlocks = getNetworkSettingsBlocks();
const width = window.innerWidth;
// The happy-dom global registered by useDomEnv(): lib.dom's Window type
// cannot express the test driver's happyDOM member, so the view is a
// documented narrowing (the registered window really carries it).
type HappyDomTestWindow = typeof window & { happyDOM: DetachedWindowAPI };
const browser = window as HappyDomTestWindow;
const disposers: Array<() => void> = [];
let requests: string[];
beforeEach(() => {
  globalThis.fetch = originalFetch;
  useModalStore.setState(originalModal, true);
  browser.happyDOM.setWindowSize({ width: 1280 });
  requests = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    requests.push(String(input));
    if (String(input) === "/api/settings/mobile-access") return Response.json({ ips: [], port: 8787, token: null, tlsEnabled: false });
    throw new Error(`Unexpected fetch: ${String(input)}`);
  }, { preconnect: () => {} });
  disposers.push(registerNetworkSettingsSection());
});
function restore() {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  for (const block of originalBlocks) registerNetworkSettingsBlock(block);
  for (const section of originalSections) registerSettingsSection(section);
  globalThis.fetch = originalFetch;
  useModalStore.setState(originalModal, true);
  browser.happyDOM.setWindowSize({ width });
}
afterEach(() => { cleanup(); restore(); });
afterAll(restore);
const proxy: ProxyRecord = { id: "office", name: "Office", url: "https://proxy.example", username: "", hasStoredPassword: false, sortOrder: 0, createdAt: "0", updatedAt: "0" };
const operations = { onCreate: async () => proxy, onUpdate: async () => proxy, onDelete: async () => {}, onRefresh: async () => {}, onProvidersChanged: async () => {} };
function Host({ proxies = [proxy] }: { proxies?: ProxyRecord[] }) {
  return <NetworkSettingsProvider value={{ proxies, defaultProxyId: "office", ...operations }}><TooltipProvider><SettingsModal /></TooltipProvider></NetworkSettingsProvider>;
}
function blockOrder(view: ReturnType<typeof render>) {
  return Array.from(view.baseElement.querySelectorAll("[data-network-settings-block]"), (element) => element.getAttribute("data-network-settings-block"));
}
/** Raw-key names: this file never initializes i18n, so t() echoes keys. */
function tabNames(view: ReturnType<typeof render>) {
  return Array.from(view.getByRole("radiogroup", { name: "settings_section_network" }).querySelectorAll("[role='radio']"), (radio) => radio.textContent);
}

describe("Network settings integration", () => {
  test("registers only real blocks, opens atomically, and keeps proxy data/drafts tied to the supplied owner", async () => {
    expect(getNetworkSettingsBlocks().map((block) => block.id)).toEqual(["proxies", "mobile-access"]);
    useModalStore.getState().setTweaksOpen(true);
    openNetworkSettings();
    expect(useModalStore.getState()).toMatchObject({ isSettingsOpen: true, settingsSection: "network", tweaksOpen: false });
    const view = render(<Host />);
    await view.findByTestId("proxy-row-office");
    // The descriptors feed one tab strip: registry order, Proxies admitted first.
    expect(tabNames(view)).toEqual(["proxies", "mobile_access"]);
    expect(view.getByRole("radio", { name: "proxies" }).getAttribute("aria-checked")).toBe("true");
    expect(view.getByRole("radio", { name: "mobile_access" }).getAttribute("aria-checked")).toBe("false");
    expect(blockOrder(view)).toEqual(["proxies"]);
    expect(view.getAllByRole("dialog")).toHaveLength(1);
    expect(view.getByText("proxy_default_badge")).toBeTruthy();
    fireEvent.pointerDown(view.getByTestId("proxy-row-office"));
    fireEvent.change(view.getByLabelText("proxy_name"), { target: { value: "Local draft" } });
    view.rerender(<Host proxies={[{ ...proxy, name: "Parent refresh" }]} />);
    expect(view.getByDisplayValue("Local draft")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "proxies" }));
    fireEvent.click(view.getByRole("button", { name: "close_without_saving" }));
    expect(view.getByText("Parent refresh")).toBeTruthy();
    // The desktop access pane is a tab now: mounted only once admitted.
    expect(requests).toEqual([]);
    fireEvent.click(view.getByRole("radio", { name: "mobile_access" }));
    await view.findByRole("button", { name: "mobile_access_enable" });
    expect(view.getByRole("radio", { name: "mobile_access" }).getAttribute("aria-checked")).toBe("true");
    expect(blockOrder(view)).toEqual(["mobile-access"]);
    expect(requests).toEqual(["/api/settings/mobile-access"]);
  });

  test("the tab strip is a keyboard- and touch-operable radio group", async () => {
    openNetworkSettings();
    const view = render(<Host />);
    await view.findByTestId("proxy-row-office");
    expect(view.getAllByRole("radiogroup")).toHaveLength(1);
    const proxies = view.getByRole("radio", { name: "proxies" });
    const access = view.getByRole("radio", { name: "mobile_access" });
    expect(proxies.getAttribute("aria-checked")).toBe("true");
    // Keyboard: the strip is one tab stop whose roving focus the arrows walk,
    // exactly like the provider tabs; selection is the button activation.
    fireEvent.keyDown(proxies, { key: "ArrowRight" });
    // The shared primitive moves focus on a scheduled macrotask.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(access.getAttribute("tabindex")).toBe("0");
    expect(proxies.getAttribute("tabindex")).toBe("-1");
    fireEvent.click(access);
    expect(access.getAttribute("aria-checked")).toBe("true");
    expect(blockOrder(view)).toEqual(["mobile-access"]);
    expect(requests).toEqual(["/api/settings/mobile-access"]);
  });

  test("a late catalog block lands between proxies and access without resetting an active editor", async () => {
    openNetworkSettings();
    const view = render(<Host />);
    await view.findByTestId("proxy-row-office");
    fireEvent.pointerDown(view.getByTestId("proxy-row-office"));
    fireEvent.change(view.getByLabelText("proxy_name"), { target: { value: "Unsaved" } });
    act(() => { disposers.push(registerNetworkSettingsBlock({ id: "model-catalog", order: NETWORK_SETTINGS_ORDER.modelCatalog, labelKey: "model_catalog_title", render: () => <div>external catalog</div> })); });
    expect(tabNames(view)).toEqual(["proxies", "model_catalog_title", "mobile_access"]);
    expect(view.getByRole("radio", { name: "proxies" }).getAttribute("aria-checked")).toBe("true");
    expect(view.getByDisplayValue("Unsaved")).toBeTruthy();
    expect(view.queryByText("external catalog")).toBeNull();
    const snapshot = getNetworkSettingsBlocks();
    expect(getNetworkSettingsBlocks()).toBe(snapshot);
    let oldDispose!: () => void;
    act(() => { oldDispose = registerNetworkSettingsBlock({ id: "model-catalog", order: NETWORK_SETTINGS_ORDER.modelCatalog, labelKey: "model_catalog_title", render: () => <div>old catalog</div> }); disposers.push(oldDispose); });
    act(() => { disposers.push(registerNetworkSettingsBlock({ id: "model-catalog", order: NETWORK_SETTINGS_ORDER.modelCatalog, labelKey: "model_catalog_title", render: () => <div>current catalog</div> })); oldDispose(); });
    expect(view.getByDisplayValue("Unsaved")).toBeTruthy();
    expect(view.queryByText("current catalog")).toBeNull();
    // Reaching the new tab still has to pass the dirty draft's own guard.
    fireEvent.click(view.getByRole("radio", { name: "model_catalog_title" }));
    fireEvent.click(view.getByRole("button", { name: "keep_editing" }));
    expect(view.getByDisplayValue("Unsaved")).toBeTruthy();
    expect(blockOrder(view)).toEqual(["proxies"]);
    fireEvent.click(view.getByRole("radio", { name: "model_catalog_title" }));
    fireEvent.click(view.getByRole("button", { name: "close_without_saving" }));
    expect(view.getByText("current catalog")).toBeTruthy();
    expect(blockOrder(view)).toEqual(["model-catalog"]);
  });

  test("dirty tab switching cancels back to the draft and confirms onto the chosen pane", async () => {
    openNetworkSettings();
    const view = render(<Host />);
    await view.findByTestId("proxy-row-office");
    fireEvent.pointerDown(view.getByTestId("proxy-row-office"));
    fireEvent.change(view.getByLabelText("proxy_name"), { target: { value: "Kept draft" } });
    fireEvent.click(view.getByRole("radio", { name: "mobile_access" }));
    expect(view.getByRole("button", { name: "keep_editing" })).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "keep_editing" }));
    expect(view.getByDisplayValue("Kept draft")).toBeTruthy();
    expect(blockOrder(view)).toEqual(["proxies"]);
    expect(requests).toEqual([]);
    fireEvent.click(view.getByRole("radio", { name: "mobile_access" }));
    fireEvent.click(view.getByRole("button", { name: "close_without_saving" }));
    await view.findByRole("button", { name: "mobile_access_enable" });
    expect(blockOrder(view)).toEqual(["mobile-access"]);
    expect(requests).toEqual(["/api/settings/mobile-access"]);
    // Returning starts from the clean list: confirming the switch discarded the draft.
    fireEvent.click(view.getByRole("radio", { name: "proxies" }));
    expect(view.getByTestId("proxy-row-office")).toBeTruthy();
    expect(view.queryByDisplayValue("Kept draft")).toBeNull();
  });

  test("phone Network keeps proxy editing and never mounts or fetches the desktop access block", async () => {
    browser.happyDOM.setWindowSize({ width: 390 });
    openNetworkSettings();
    const view = render(<Host />);
    await waitFor(() => expect(view.getByTestId("proxy-row-office")).toBeTruthy());
    expect(tabNames(view)).toEqual(["proxies"]);
    expect(view.queryByText("mobile_access")).toBeNull();
    expect(requests).toEqual([]);
    fireEvent.pointerDown(view.getByTestId("proxy-row-office"));
    expect(view.getByLabelText("proxy_password")).toBeTruthy();
    expect(view.getByRole("button", { name: "save" }).closest("[data-scroll-area]")).toBeNull();
    // Phone Back returns to the sections list; re-entry restarts on the Proxies tab.
    fireEvent.click(view.getByRole("button", { name: "back" }));
    await view.findByRole("button", { name: "settings_section_network" });
    fireEvent.click(view.getByRole("button", { name: "settings_section_network" }));
    await waitFor(() => expect(view.getByTestId("proxy-row-office")).toBeTruthy());
    expect(view.getByRole("radio", { name: "proxies" }).getAttribute("aria-checked")).toBe("true");
    expect(requests).toEqual([]);
  });

  test("resizing to a phone drops an off-platform active tab without fetching or remounting it hidden", async () => {
    openNetworkSettings();
    const view = render(<Host />);
    await view.findByTestId("proxy-row-office");
    fireEvent.click(view.getByRole("radio", { name: "mobile_access" }));
    await view.findByRole("button", { name: "mobile_access_enable" });
    expect(requests).toEqual(["/api/settings/mobile-access"]);
    act(() => { browser.happyDOM.setWindowSize({ width: 390 }); });
    expect(tabNames(view)).toEqual(["proxies"]);
    expect(blockOrder(view)).toEqual(["proxies"]);
    expect(requests).toEqual(["/api/settings/mobile-access"]);
    act(() => { browser.happyDOM.setWindowSize({ width: 1280 }); });
    await view.findByRole("radio", { name: "mobile_access" });
    expect(tabNames(view)).toEqual(["proxies", "mobile_access"]);
    expect(view.getByRole("radio", { name: "mobile_access" }).getAttribute("aria-checked")).toBe("false");
    expect(blockOrder(view)).toEqual(["proxies"]);
    expect(requests).toEqual(["/api/settings/mobile-access"]);
    fireEvent.click(view.getByRole("radio", { name: "mobile_access" }));
    await view.findByRole("button", { name: "mobile_access_enable" });
    expect(requests).toEqual(["/api/settings/mobile-access", "/api/settings/mobile-access"]);
  });
});
