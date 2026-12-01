/**
 * NI-41 (NETWORK_AND_IMAGE_SETTINGS_PLAN Wave 4): the Images section in the
 * general Settings modal — the ONE destination that saves the global
 * image-description setting (one provider profile + exact model + mode).
 *
 * Pinned boundary — the contract's "no silent activation or incomplete write":
 *  - a save PATCHes the WHOLE atomic record through the real
 *    `patchUiSettingsAction` over the real `/api/settings/ui` RPC seam and the
 *    returned record lands in the canonical bootstrap store;
 *  - opening the section, browsing providers, drafting and even a rejected
 *    save issue no request beyond that one PATCH and never mutate the store;
 *  - legacy unset, adopted pair, explicit clear and a missing target render as
 *    distinct states; a rejected save keeps the user's choice on screen;
 *  - the profile rides DropdownSelect, the model rides
 *    ProviderVisionModelSelector over the profile's cached models only (no
 *    catalog request), and the mode rides the shared SegmentedControl
 *    (mobileSelect on phones).
 *
 * Only the network is doubled: the fetch double emulates the server's
 * whole-record behavior (400 malformed, 422 ineligible, merge + return
 * otherwise). Everything else is real — registry, SettingsModal host, both
 * stores, the action, i18n (EN and RU are both driven; R13 restore).
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DetachedWindowAPI } from "happy-dom";
import { useDomEnv } from "../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });
const { render, fireEvent, act, cleanup, waitFor } = await import("@testing-library/react");
const { registerImageDescriptionSettingsSection, openImageDescriptionSettings } = await import("./image-description-settings-section.js");
const { getSettingsSections, registerSettingsSection, SETTINGS_SECTION } = await import("../../lib/settings-section-registry.js");
const { SettingsModal } = await import("../modals/SettingsModal.js");
const { TooltipProvider } = await import("../shared/Tooltip.js");
const { useModalStore } = await import("../../stores/modal-store.js");
const { useBootstrapStore } = await import("../../stores/api-actions/bootstrap-actions.js");
const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
const { wireImageDescriptionSelection, wireImageDescriptionTarget, wireProviderProfile, wireUiSettings } = await import("../../../test/wire-fixtures.js");
const en = (await import("../../i18n/locales/en.json")).default;
const ru = (await import("../../i18n/locales/ru.json")).default;
const { i18next, initI18n } = await import("../../i18n/i18n.js");
const { LocaleProvider } = await import("../../i18n/context.js");
// Deterministic language base for the EN/RU loops below (`initI18n` is
// first-wins per process; the web runner's --isolate keeps it file-local).
initI18n("en");

import type { ImageDescriptionSetting } from "@vibe-tavern/domain";
import type { ProviderProfileRecord, UiSettingsRecord } from "../../api/types.js";

// L1: no out-of-repo paths/DBs/module doubles; real registry/modal/stores/action;
// only globalThis.fetch doubled (restored in beforeEach + teardown); real i18n
// restored in afterAll (R13); resolved-state waits only; viewports set through
// happy-dom APIs and restored.
const originalFetch = globalThis.fetch;
const originalModal = useModalStore.getState();
const originalSections = getSettingsSections();
const originalBootstrapData = useBootstrapStore.getState().data;
const originalProfiles = useProviderDataStore.getState().profiles;
const width = window.innerWidth;
// The happy-dom global registered by useDomEnv(): lib.dom's Window type
// cannot express the test driver's happyDOM member, so the view is a
// documented narrowing (the registered window really carries it).
type HappyDomTestWindow = typeof window & { happyDOM: DetachedWindowAPI };
const browser = window as HappyDomTestWindow;
const disposers: Array<() => void> = [];
const EPOCH = "2026-01-01T00:00:00.000Z";
const SAVED_AT = "2026-11-30T00:00:00.000Z";
let requests: string[];
let patchBodies: Array<{ imageDescriptionSetting?: unknown }>;
let serverUi: UiSettingsRecord;
let failNextPatchWith: { status: number; message: string } | null;

/** Interpolate a locale template the way the app's single-brace i18n does. */
function filled(template: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce((text, [name, value]) => text.replace(`{${name}}`, value), template);
}

function isShapedSelection(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const record = value as { mode?: unknown; target?: unknown };
  if (record.mode !== "when_needed" && record.mode !== "always" && record.mode !== "manual_only") return false;
  const target = record.target;
  if (target === null) return true;
  if (typeof target !== "object" || target === null) return false;
  const pair = target as { providerProfileId?: unknown; model?: unknown };
  return typeof pair.providerProfileId === "string" && typeof pair.model === "string";
}

/** The real `/api/settings/ui` PATCH seam, with the server's whole-record
 *  behavior at the wire: a malformed value is 400, a pair outside the seeded
 *  known data is 422, anything else merges into the server record and returns
 *  it (the client store then carries exactly the returned value). */
/** The request's API path, whatever origin the test window carries (the hono
 *  rpc client prefixes the page origin — "null" on happy-dom's blank page). */
function requestPath(rawUrl: string): string {
  const apiIndex = rawUrl.indexOf("/api/");
  return apiIndex >= 0 ? rawUrl.slice(apiIndex) : rawUrl;
}

function installFetchDouble(): void {
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    // The hono rpc client hands the seam a Request object (init may carry only
    // headers), so read method and body from either source.
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const url = requestPath(rawUrl);
    requests.push(`${method} ${url}`);
    if (url === "/api/settings/ui" && method === "PATCH") {
      const rawBody = init?.body != null
        ? (typeof init.body === "string" ? init.body : await new Response(init.body).text())
        : input instanceof Request
          ? await input.text()
          : "{}";
      const body = JSON.parse(rawBody) as { imageDescriptionSetting?: unknown };
      patchBodies.push(body);
      if (failNextPatchWith) {
        const failure = failNextPatchWith;
        failNextPatchWith = null;
        return new Response(JSON.stringify({ error: { message: failure.message } }), { status: failure.status });
      }
      const setting = body.imageDescriptionSetting;
      if (setting !== undefined && setting !== null) {
        if (!isShapedSelection(setting)) {
          return new Response(JSON.stringify({ error: { message: "malformed imageDescriptionSetting" } }), { status: 400 });
        }
        const target = (setting as { target: { providerProfileId: string; model: string } | null }).target;
        if (target) {
          const profile = useProviderDataStore.getState().profiles.find((candidate) => candidate.id === target.providerProfileId);
          if (!profile || !profile.cachedModels?.models.some((model) => model.id === target.model)) {
            return new Response(JSON.stringify({ error: { message: "the target provider profile or model is not eligible" } }), { status: 422 });
          }
        }
      }
      serverUi = {
        ...serverUi,
        ...(setting !== undefined ? { imageDescriptionSetting: setting as ImageDescriptionSetting } : {}),
        updatedAt: SAVED_AT,
      };
      return Response.json(serverUi);
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }, { preconnect: () => {} });
}

function bootstrapData(ui: UiSettingsRecord) {
  return {
    initialChatId: null,
    snapshot: null,
    isFirstRun: false,
    allCharacters: [],
    promptPresets: [],
    uiSettings: ui,
    agentKindSettings: {},
    isArmServer: false,
  };
}

function seed(setting: ImageDescriptionSetting, profiles: ProviderProfileRecord[]): void {
  serverUi = { ...wireUiSettings(), imageDescriptionSetting: setting };
  useBootstrapStore.setState({ data: bootstrapData(serverUi) });
  useProviderDataStore.getState().setProfiles(profiles);
}

function visionProfile(overrides: Partial<ProviderProfileRecord> = {}): ProviderProfileRecord {
  return wireProviderProfile({
    id: "profile-1",
    name: "Vision provider",
    endpoint: "https://vision.example/v1",
    cachedModels: {
      cachedAt: EPOCH,
      models: [
        { id: "vision-model", label: "Vision model", capabilities: { vision: true } },
        { id: "text-model", label: "Text model", capabilities: { vision: false } },
      ],
    },
    ...overrides,
  });
}

function otherProfile(): ProviderProfileRecord {
  return wireProviderProfile({
    id: "profile-2",
    name: "Other provider",
    endpoint: "https://other.example/v1",
    cachedModels: { cachedAt: EPOCH, models: [{ id: "other-model", label: "Other model" }] },
  });
}

beforeEach(() => {
  globalThis.fetch = originalFetch;
  useModalStore.setState(originalModal, true);
  browser.happyDOM.setWindowSize({ width: 1280 });
  requests = [];
  patchBodies = [];
  failNextPatchWith = null;
  installFetchDouble();
  disposers.push(registerImageDescriptionSettingsSection());
});
function restore() {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  for (const section of originalSections) registerSettingsSection(section);
  globalThis.fetch = originalFetch;
  useModalStore.setState(originalModal, true);
  useBootstrapStore.setState({ data: originalBootstrapData });
  useProviderDataStore.getState().setProfiles(originalProfiles);
  browser.happyDOM.setWindowSize({ width });
}
afterEach(() => { cleanup(); restore(); });
afterAll(async () => {
  restore();
  // R13: the EN/RU loops drive the process-global i18next language; restore
  // the default so no sibling file observes RU.
  await i18next.changeLanguage("en");
});

/** Open the section through the store and render the real modal under a real
 *  LocaleProvider — the house pattern for real-i18next suites (without a
 *  provider `useT` returns the context default's raw-key echo). The language
 *  is set BEFORE render, so the first paint already carries its strings. */
async function openSection(locale: "en" | "ru") {
  await act(async () => { await i18next.changeLanguage(locale); });
  openImageDescriptionSettings();
  return render(
    <LocaleProvider initialLocale={locale}>
      <TooltipProvider><SettingsModal /></TooltipProvider>
    </LocaleProvider>,
  );
}

/** The Popover portals its lists inside the modal overlay; cmdk items carry
 *  the option id as data-value (set by cmdk from the Command.Item value). */
function cmdkItem(value: string): HTMLElement {
  const item = Array.from(document.body.querySelectorAll<HTMLElement>("[cmdk-item]"))
    .find((element) => element.getAttribute("data-value") === value);
  if (!item) throw new Error(`cmdk item not rendered: ${value}`);
  return item;
}

function adoptPair(view: ReturnType<typeof render>, strings: typeof en): void {
  fireEvent.click(view.getByRole("button", { name: strings.settings_images_provider_placeholder }));
  fireEvent.click(cmdkItem("profile-1"));
  // The vision selector's own placeholder (the wrapper's reuse contract).
  fireEvent.click(view.getByRole("button", { name: strings.select_vision_model }));
  fireEvent.click(cmdkItem("vision-model"));
}

describe("Images settings section", () => {
  test("a stored model that lost vision is shown as unavailable, not as an active target", async () => {
    seed(wireImageDescriptionSelection({ target: { providerProfileId: "profile-1", model: "text-model" } }), [visionProfile()]);
    const view = await openSection("en");
    expect(await view.findByText(/The saved model is no longer available \(Vision provider · text-model\)/)).toBeTruthy();
    expect(view.getByRole("button", { name: en.settings_images_provider_placeholder })).toBeTruthy();
    expect(patchBodies).toEqual([]);
  });

  test("registers right after Network and opens on the legacy state without any request", async () => {
    const order = Object.keys(SETTINGS_SECTION);
    expect(order.indexOf("images")).toBe(order.indexOf("network") + 1);
    expect(getSettingsSections().map((section) => section.id)).toEqual(["images"]);
    seed(null, [visionProfile(), otherProfile()]);
    const view = await openSection("en");
    // The modal mounts its detail asynchronously — await the section first.
    await view.findByRole("button", { name: en.settings_section_images });
    // The four states render distinctly: legacy gets its own line…
    expect(view.getByText(en.settings_images_status_legacy)).toBeTruthy();
    // …and a first save starts at Only when needed (preselected, not saved).
    expect(view.getByRole("radio", { name: en.settings_images_mode_when_needed }).getAttribute("aria-checked")).toBe("true");
    expect(view.getByRole("radio", { name: en.settings_images_mode_always }).getAttribute("aria-checked")).toBe("false");
    expect(view.getByRole("radio", { name: en.settings_images_mode_manual_only }).getAttribute("aria-checked")).toBe("false");
    expect(requests).toEqual([]);
    // Browsing providers and drafting never saves, fetches or activates.
    expect(view.getByText(en.settings_images_model_pick_provider_hint)).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: en.settings_images_provider_placeholder }));
    fireEvent.click(cmdkItem("profile-2"));
    expect(view.getByRole("button", { name: /^Other provider/ })).toBeTruthy();
    expect(view.getByText(en.refresh_models_vision_hint)).toBeTruthy();
    expect(requests).toEqual([]);
  });

  test("saving persists the whole atomic pair and mode through the real PATCH", async () => {
    seed(null, [visionProfile()]);
    const view = await openSection("en");
    await view.findByText(en.settings_images_status_legacy);
    adoptPair(view, en);
    expect(view.getByRole("button", { name: /^Vision provider/ })).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: en.save }));
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(patchBodies[0]).toEqual({
      imageDescriptionSetting: { mode: "when_needed", target: { providerProfileId: "profile-1", model: "vision-model" } },
    });
    expect(requests).toEqual(["PATCH /api/settings/ui"]);
    await waitFor(() => expect(useBootstrapStore.getState().data?.uiSettings.imageDescriptionSetting)
      .toEqual({ mode: "when_needed", target: { providerProfileId: "profile-1", model: "vision-model" } }));
    // The exact provider and model receiving images is now the visible state.
    expect(view.getByText(filled(en.settings_images_status_target, { provider: "Vision provider", model: "Vision model" }))).toBeTruthy();
    expect(view.queryByText(en.settings_images_status_legacy)).toBeNull();
  });

  test("a mode change saves the same target under the new mode", async () => {
    seed(wireImageDescriptionSelection(), [visionProfile()]);
    const view = await openSection("en");
    expect(await view.findByText(filled(en.settings_images_status_target, { provider: "Vision provider", model: "Vision model" }))).toBeTruthy();
    fireEvent.click(view.getByRole("radio", { name: en.settings_images_mode_always }));
    fireEvent.click(view.getByRole("button", { name: en.save }));
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(patchBodies[0]).toEqual({
      imageDescriptionSetting: { mode: "always", target: { providerProfileId: "profile-1", model: "vision-model" } },
    });
    await waitFor(() => expect(useBootstrapStore.getState().data?.uiSettings.imageDescriptionSetting)
      .toEqual({ mode: "always", target: { providerProfileId: "profile-1", model: "vision-model" } }));
    expect(requests).toEqual(["PATCH /api/settings/ui"]);
  });

  test("the explicit clear saves a record with a null target, not the legacy sentinel", async () => {
    seed(wireImageDescriptionSelection(), [visionProfile()]);
    const view = await openSection("en");
    // Desktop footer actions render as plain action spans (MasterDetailFooter).
    fireEvent.click(await view.findByText(en.settings_images_clear));
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(patchBodies[0]).toEqual({ imageDescriptionSetting: { mode: "when_needed", target: null } });
    await waitFor(() => expect(useBootstrapStore.getState().data?.uiSettings.imageDescriptionSetting)
      .toEqual({ mode: "when_needed", target: null }));
    const saved = useBootstrapStore.getState().data?.uiSettings.imageDescriptionSetting;
    expect(saved).not.toBeNull();
    expect(view.getByText(en.settings_images_status_cleared)).toBeTruthy();
    expect(requests).toEqual(["PATCH /api/settings/ui"]);
  });

  test("a target whose profile is gone renders invalid and inert and a new pair recovers it", async () => {
    seed(
      wireImageDescriptionSelection({ target: wireImageDescriptionTarget({ providerProfileId: "profile-gone", model: "vision-model" }) }),
      [visionProfile()],
    );
    const view = await openSection("en");
    expect(await view.findByText(filled(en.settings_images_status_invalid, { provider: en.settings_images_provider_missing, model: "vision-model" }))).toBeTruthy();
    // Inert: the controls start from no choice — the dead pair is not carried,
    // not redirected, and saving it is impossible.
    expect(view.getByRole("button", { name: en.settings_images_provider_placeholder })).toBeTruthy();
    expect(view.getByText(en.settings_images_model_pick_provider_hint)).toBeTruthy();
    expect((view.getByRole("button", { name: en.save }) as HTMLButtonElement).disabled).toBe(true);
    expect(requests).toEqual([]);
    adoptPair(view, en);
    fireEvent.click(view.getByRole("button", { name: en.save }));
    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(patchBodies[0]).toEqual({
      imageDescriptionSetting: { mode: "when_needed", target: { providerProfileId: "profile-1", model: "vision-model" } },
    });
    expect(view.getByText(filled(en.settings_images_status_target, { provider: "Vision provider", model: "Vision model" }))).toBeTruthy();
    expect(requests).toEqual(["PATCH /api/settings/ui"]);
  });

  test("a rejected save renders the failure, keeps the choice and mutates nothing", async () => {
    seed(null, [visionProfile()]);
    const view = await openSection("en");
    await view.findByText(en.settings_images_status_legacy);
    adoptPair(view, en);
    const untouched = useBootstrapStore.getState().data;
    failNextPatchWith = { status: 422, message: "the target provider profile or model is not eligible" };
    fireEvent.click(view.getByRole("button", { name: en.save }));
    // Plain DOM read (R8): the alert carries the server's rejection message.
    const alert = await view.findByRole("alert");
    expect(alert.textContent ?? "").toContain("the target provider profile or model is not eligible");
    // The choice stays on screen for a retry…
    expect(view.getByRole("button", { name: /^Vision provider/ })).toBeTruthy();
    expect(view.getByText("Vision model")).toBeTruthy();
    // …the store holds its exact pre-save reference (no partial write)…
    expect(useBootstrapStore.getState().data).toBe(untouched);
    expect(useBootstrapStore.getState().data?.uiSettings.imageDescriptionSetting).toBeNull();
    // …and only the one PATCH ever left the page. The save can be retried:
    // the button settles back to its enabled idle label (one commit after the
    // rejection the SaveBar's feedback hook still paints the saving frame).
    expect(requests).toEqual(["PATCH /api/settings/ui"]);
    await waitFor(() => expect((view.getByRole("button", { name: en.save }) as HTMLButtonElement).disabled).toBe(false));
  });

  test("a dirty draft asks before the modal closes and can keep editing", async () => {
    seed(null, [visionProfile()]);
    const view = await openSection("en");
    await view.findByText(en.settings_images_status_legacy);
    fireEvent.click(view.getByRole("button", { name: en.settings_images_provider_placeholder }));
    fireEvent.click(cmdkItem("profile-1"));
    expect(requests).toEqual([]);
    fireEvent.click(view.getByRole("button", { name: en.close }));
    expect(view.getByRole("button", { name: en.keep_editing })).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: en.keep_editing }));
    expect(view.getByRole("button", { name: /^Vision provider/ })).toBeTruthy();
    expect(useModalStore.getState().isSettingsOpen).toBe(true);
    fireEvent.click(view.getByRole("button", { name: en.close }));
    fireEvent.click(view.getByRole("button", { name: en.close_without_saving }));
    expect(useModalStore.getState().isSettingsOpen).toBe(false);
    expect(requests).toEqual([]);
  });

  for (const language of ["en", "ru"] as const) {
    const strings = language === "en" ? en : ru;
    test(`the same controls on phone and at the smallest width, fully translated (${language})`, async () => {
      seed(null, [visionProfile()]);
      browser.happyDOM.setWindowSize({ width: 390 });
      const view = await openSection(language);
      await view.findByText(strings.settings_images_status_legacy);
      // Phone: the mode control is the shared mobileSelect variant — full
      // labels in the trigger instead of equal-width segments.
      expect(view.getByRole("button", { name: strings.settings_images_mode_when_needed })).toBeTruthy();
      expect(view.queryByRole("radio", { name: strings.settings_images_mode_when_needed })).toBeNull();
      // Back returns to the sections list; the Images row re-enters.
      fireEvent.click(view.getByRole("button", { name: strings.back }));
      await view.findByRole("button", { name: strings.settings_section_images });
      fireEvent.click(view.getByRole("button", { name: strings.settings_section_images }));
      await view.findByText(strings.settings_images_status_legacy);
      // The smallest supported width, worst-case language: every control present.
      act(() => { browser.happyDOM.setWindowSize({ width: 320 }); });
      expect(view.getByText(strings.settings_images_block)).toBeTruthy();
      expect(view.getByText(strings.settings_images_status_legacy)).toBeTruthy();
      expect(view.getByRole("button", { name: strings.settings_images_provider_placeholder })).toBeTruthy();
      expect(view.getByText(strings.settings_images_mode_when_needed)).toBeTruthy();
      expect(view.getByRole("button", { name: strings.save })).toBeTruthy();
      expect(requests).toEqual([]);
    });
  }
});
