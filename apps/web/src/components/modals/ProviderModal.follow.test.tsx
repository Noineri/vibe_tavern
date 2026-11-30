import { useDomEnv } from "../../../test/dom-env.js";

useDomEnv();

const { act, fireEvent, render, waitFor } = await import("@testing-library/react");
/**
 * ProviderModal per-model binding — follow-the-active-model (owner ruling
 * 2026-09-27) and the React #310 regression pin.
 *
 * The follow block (bindingFollowKeyRef + follow useEffect) must live ABOVE
 * `if (!isOpen) return null;` — a hook after a conditional return made the
 * closed→open transition throw "Rendered more hooks than during the previous
 * render" (#310) and RootErrorBoundary swallowed the whole settings pane
 * (700c7e15). Test 1 pins the closed→open transition itself; tests 2-3 pin
 * the follow semantics (favorited active model → overlay fetch + merge +
 * "Editing" badge; non-favorite → base values, base badge, no fetch, and the
 * manual binding dropdown rendered nowhere).
 */
import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

import React from "react";
import type { ReactNode } from "react";
import type {
  CachedModelsRecord,
  FavoriteProviderModelRecord,
  ProviderModelSettingsRecord,
  ProviderProfileRecord,
} from "../../api/types.js";
import { wireProviderProfile } from "../../../test/wire-fixtures.js";
import type { ProviderProbeResponse } from "@vibe-tavern/domain";

// i18n is NOT mocked: renders mount a real LocaleProvider, so the badge and
// label assertions pin the REAL en.json translations + interpolation (the
// ImagePromptTemplatesPane.test harness precedent). Was: an identity `useT`
// stub (with a mock-shaped `${key} ${vars.model}` interpolation) whose
// process-global registration poisoned real-LocaleProvider consumers in
// co-loaded files (ImagePromptTemplatesPane.test expected «Duplicate», got
// the key — the pair-2 class, owner order 2026-10-24).
const { LocaleProvider } = await import("../../i18n/context.js");
const realUseMobile = await import("../../hooks/use-mobile.js");
const realTooltip = await import("../shared/Tooltip.js");
const realProviderActions = await import("../../stores/api-actions/provider-actions.js");

// Controllable overlay map: `${profileId}::${modelId}` -> overlay settings (null = none saved).
const overlayStore = new Map<string, Record<string, unknown> | null>();
const overlayFetchLog: Array<{ profileId: string; modelId: string }> = [];
const getProviderModelSettingsAction = mock(async (profileId: string, modelId: string): Promise<ProviderModelSettingsRecord | null> => {
  overlayFetchLog.push({ profileId, modelId });
  const settings = overlayStore.get(`${profileId}::${modelId}`);
  if (settings == null) return null;
  return { id: `pms_${modelId}`, providerProfileId: profileId, modelId, settings: settings as ProviderModelSettingsRecord["settings"], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
});
const loadFavoriteModelsAction = mock(async (_profileId: string): Promise<void> => {});
const reorderProviderProfilesAction = mock(async (_ids: string[]): Promise<ProviderProfileRecord[]> => []);

mock.module("../../hooks/use-mobile.js", () => ({ ...realUseMobile, useIsMobile: () => false }));
mock.module("../shared/Tooltip.js", () => ({
  ...realTooltip,
  CustomTooltip: ({ children }: { children: ReactNode }) => children,
  TooltipProvider: ({ children }: { children: ReactNode }) => children,
}));
mock.module("../../stores/api-actions/provider-actions.js", () => ({
  ...realProviderActions,
  getProviderModelSettingsAction,
  loadFavoriteModelsAction,
  reorderProviderProfilesAction,
}));

const { useModalStore } = await import("../../stores/modal-store.js");
import type { FormState } from "./ProviderModal.js";
let ProviderModal: typeof import("./ProviderModal.js").ProviderModal;

beforeAll(async () => {
  ({ ProviderModal } = await import("./ProviderModal.js"));
});

function makeProfile(over: Partial<ProviderProfileRecord> = {}): ProviderProfileRecord {
  return wireProviderProfile({
    id: "prof1",
    name: "Follow Test Profile",
    providerPreset: "openai",
    endpoint: "https://api.test/v1",
    hasStoredApiKey: false,
    defaultModel: "m-fav",
    isActive: true,
    bindPerModel: true,
    samplerSetId: "sset_base",
    contextBudget: 16000,
    cachedModels: { models: [], cachedAt: "2026-01-01T00:00:00.000Z" },
    ...over,
  });
}

function makeFavorites(ids: string[]): FavoriteProviderModelRecord[] {
  return ids.map((modelId) => ({ modelId, label: null, contextLength: null, scope: "rp" })) as FavoriteProviderModelRecord[];
}

// A "newly enriched" MIXED list (MCE-6a): capability facts on a text model and
// a vision model — the shape a successful enrichment exposes. Two spellings of
// the same rows: the modal's ModelOption capabilities vs the profile cache's
// wire ModelCapabilities (which carries provenance).
const MIXED_MODEL_OPTIONS = [
  { id: "m-text", label: "Text One", contextLength: 1048576, capabilities: { reasoning: true, tools: true, webSearch: true } },
  { id: "m-vision-1", label: "Vision One", contextLength: 131072, capabilities: { vision: true } },
];
const MIXED_CACHED_MODELS: CachedModelsRecord = {
  models: [
    { id: "m-text", label: "Text One", contextLength: 1048576, capabilities: { reasoning: true, tools: true, sources: { reasoning: "catalog", tools: "catalog", contextLength: "catalog" } } },
    { id: "m-vision-1", label: "Vision One", contextLength: 131072, capabilities: { vision: true, sources: { vision: "catalog" } } },
  ],
  cachedAt: "2026-11-30T00:00:00.000Z",
};
// Non-default budget: keeps the LS-7 context-budget autofill out of these
// pins, so the ONLY possible autosave is the vision write under test.
const PINNED_OUT_BUDGET = 32000;

function makeProps(profile: ProviderProfileRecord, favorites: FavoriteProviderModelRecord[]) {
  return {
    providerProfiles: [profile],
    activeProviderProfileId: profile.id,
    onCreateProfile: async (): Promise<ProviderProfileRecord | null> => null,
    onDuplicateProfile: async (): Promise<ProviderProfileRecord | null> => null,
    onDeleteProfile: async (): Promise<void> => {},
    onActivateProfile: async (): Promise<void> => {},
    onSaveProfile: async (): Promise<ProviderProfileRecord | null> => null,
    onTestDraft: async (): Promise<ProviderProbeResponse> => ({ success: true }) as ProviderProbeResponse,
    onTestProfile: async (): Promise<ProviderProbeResponse> => ({ success: true }) as ProviderProbeResponse,
    onTestChat: async (): Promise<{ success: boolean; reply?: string; error?: string }> => ({ success: true }),
    onFetchModels: async (): Promise<never[]> => [],
    onFetchModelsForProfile: async (): Promise<never[]> => [],
    favoriteModelsByProfile: { [profile.id]: favorites },
    onToggleFavoriteModel: async (): Promise<void> => {},
    onRefreshProfiles: async (): Promise<void> => {},
    proxies: [],
    defaultProxyId: null,
    onSetDefaultProxy: async (): Promise<void> => {},
  };
}

/** The temperature control's displayed value (its slider field renders the value once, on the right). */
function temperatureFieldValue(view: ReturnType<typeof render>): string | null | undefined {
  // Behavior change: was the raw "sampler_temperature" key label (identity
  // stub); the real LocaleProvider renders the real EN label.
  return view.getByLabelText("Temperature").closest("[data-slider-field-shell]")?.querySelector("[data-slider-field-value]")?.textContent;
}

describe("ProviderModal follow-the-active-model", () => {
  beforeEach(() => {
    overlayStore.clear();
    overlayFetchLog.length = 0;
    useModalStore.setState({ isProviderModalOpen: false });
  });

  test("closed -> open transition renders without a hook-order crash (React #310 regression)", async () => {
    // The mine was a hook AFTER `if (!isOpen) return null;`: the closed modal
    // skipped it, the open render ran it -> #310 -> the settings pane died.
    const props = makeProps(makeProfile(), makeFavorites(["m-fav"]));
    const view = render(<LocaleProvider><ProviderModal {...props} /></LocaleProvider>);
    expect(view.container.textContent ?? "").not.toContain("Follow Test Profile");
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    // Behavior change: was a single `getByText` (the row title read "★ Follow
    // Test Profile"); now the unified dot lives in the status slot per
    // MASTER_LIST_PRIMITIVE_PLAN ML-1 rework (row rules), so the bare name
    // renders twice: row title + detail title.
    await waitFor(() => expect(view.getAllByText("Follow Test Profile")).toHaveLength(2));
  });

  test("favorited active model: overlay fetched, merged into the form, 'Editing' badge shown", async () => {
    overlayStore.set("prof1::m-fav", { temperature: 0.123, samplerSetId: "sset_x" });
    const props = makeProps(makeProfile(), makeFavorites(["m-fav"]));
    const view = render(<LocaleProvider><ProviderModal {...props} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    // Behavior change: was a single `getByText`; now the bare name renders in
    // both the row title and the detail title (the unified dot now, ex-★, in the
    // status slot per the row rules).
    await waitFor(() => expect(view.getAllByText("Follow Test Profile")).toHaveLength(2));
    await waitFor(() => expect(overlayFetchLog).toContainEqual({ profileId: "prof1", modelId: "m-fav" }));
    // The overlay's temperature reached the temperature control. Behavior change:
    // the label no longer interpolates the live value, so the probe reads the
    // field's own value text (a typed-precision value shows faithfully).
    await waitFor(() => expect(temperatureFieldValue(view)).toBe("0.123"));
    // Honest badge: "Editing: <model>".
    // Behavior change: was `getByText(/editing_model_badge m-fav/)` — the
    // identity stub's mock-shaped `${key} ${vars.model}` suffix; now the real
    // LocaleProvider renders the real en.json interpolation
    // ("editing_model_badge": "Editing: {model}").
    expect(view.getByText("Editing: m-fav")).toBeTruthy();
  });

  test("non-favorite active model: no overlay fetch, base values, base badge, no binding dropdown", async () => {
    const props = makeProps(makeProfile({ defaultModel: "m-plain" }), makeFavorites(["m-fav"]));
    const view = render(<LocaleProvider><ProviderModal {...props} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    // Behavior change: was a single `getByText`; now the bare name renders in
    // both the row title and the detail title (the unified dot now, ex-★, in the
    // status slot per the row rules).
    await waitFor(() => expect(view.getAllByText("Follow Test Profile")).toHaveLength(2));
    // Base badge appears; nothing was fetched for the non-favorite.
    // Behavior change: was `getByText(/binding_base_badge/)` (the raw key via
    // the identity stub); now the real EN translation.
    await waitFor(() => expect(view.getByText("Base settings (model not in favorites)")).toBeTruthy());
    expect(overlayFetchLog.some((e) => e.modelId === "m-plain")).toBe(false);
    // Base temperature (0.7) shows — the form hydrates from the base profile.
    await waitFor(() => expect(temperatureFieldValue(view)).toBe("0.70"));
    // The manual binding dropdown is GONE (owner ruling): its label key renders nowhere.
    expect(view.queryByText(/binding_dropdown_label/)).toBeNull();
  });

  test("binding toggle is an autosave field: persists immediately, no unsaved-changes guard (owner 2026-11-01)", async () => {
    // Bug 1: the toggle went through updateForm -> setDirty(true) — but the
    // whole binding surface is autosave (samplers lazyAutoSave, model pick
    // autoSave), and settings may exist with binding ON and no advanced
    // overlay configured. The dirty guard blocked clean exit while unrelated
    // silent full-form autosaves (context-budget autofill) persisted the
    // toggle anyway — dirty state that lies.
    const saved: Array<{ bindPerModel: boolean }> = [];
    const props = {
      ...makeProps(makeProfile({ bindPerModel: false }), makeFavorites(["m-fav"])),
      onSaveProfile: async (form: FormState): Promise<ProviderProfileRecord | null> => {
        saved.push({ bindPerModel: form.bindPerModel });
        return null;
      },
    };
    const view = render(<LocaleProvider><ProviderModal {...props} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    await waitFor(() => expect(view.getAllByText("Follow Test Profile")).toHaveLength(2));
    act(() => fireEvent.click(view.getByRole("switch", { name: "Bind settings per model" })));
    // The flip persists immediately ("simple toggle" autosave semantics).
    await waitFor(() => expect(saved.some((f) => f.bindPerModel === true)).toBe(true));
    // And the modal stays clean: closing triggers NO unsaved-changes guard.
    act(() => fireEvent.click(view.getByRole("button", { name: "Close" })));
    expect(view.queryByText("Unsaved changes")).toBeNull();
    await waitFor(() => expect(view.queryByText("Follow Test Profile")).toBeNull());
  });

  test("toggle on, close without saving, reopen: follow re-hydrates — 'Editing' badge, not the not-in-favorites lie (owner 2026-11-01)", async () => {
    // Bug 2: bindingFollowKeyRef survived close/reopen on the same mount.
    // The reopened modal rebuilt the form (editingModelId: null) but the
    // follow effect saw an unchanged followKey and SKIPPED the hydrate —
    // the badge claimed "Base settings (model not in favorites)" for a
    // model that IS starred.
    overlayStore.set("prof1::m-fav", { temperature: 0.123, samplerSetId: "sset_x" });
    let profile = makeProfile({ bindPerModel: false });
    const favorites = makeFavorites(["m-fav"]);
    const props = {
      ...makeProps(profile, favorites),
      onSaveProfile: async (form: FormState): Promise<ProviderProfileRecord | null> => {
        profile = { ...profile, bindPerModel: form.bindPerModel } as ProviderProfileRecord;
        return null;
      },
    };
    const view = render(<LocaleProvider><ProviderModal {...props} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    await waitFor(() => expect(view.getAllByText("Follow Test Profile")).toHaveLength(2));
    act(() => fireEvent.click(view.getByRole("switch", { name: "Bind settings per model" })));
    await waitFor(() => expect(view.getByText("Editing: m-fav")).toBeTruthy());
    // Exit without pressing Save, then reopen on the persisted state
    // (bindPerModel: true — the autosave above wrote it).
    act(() => useModalStore.setState({ isProviderModalOpen: false }));
    view.rerender(<LocaleProvider><ProviderModal {...makeProps(profile, favorites)} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    await waitFor(() => expect(view.getAllByText("Follow Test Profile")).toHaveLength(2));
    // The follow must re-hydrate on open: the favorited model's badge is
    // back — not the base-settings lie.
    await waitFor(() => expect(view.getByText("Editing: m-fav")).toBeTruthy());
    expect(view.queryByText("Base settings (model not in favorites)")).toBeNull();
  });
});

describe("ProviderModal first-vision auto-write is gone (MCE-6a)", () => {
  beforeEach(() => {
    useModalStore.setState({ isProviderModalOpen: false });
  });

  /** Records every persist the modal attempts; the pins assert zero entries. */
  function makeSaveRecorder() {
    const saved: FormState[] = [];
    const onSaveProfile = async (form: FormState): Promise<ProviderProfileRecord | null> => {
      saved.push(form);
      return null;
    };
    return { saved, onSaveProfile };
  }

  test("profile open with a newly enriched mixed cache: badges appear, no visionModel save", async () => {
    const { saved, onSaveProfile } = makeSaveRecorder();
    const profile = makeProfile({ defaultModel: "m-text", contextBudget: PINNED_OUT_BUDGET, cachedModels: MIXED_CACHED_MODELS });
    const view = render(<LocaleProvider><ProviderModal {...{ ...makeProps(profile, []), onSaveProfile }} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    // Enriched metadata IS visible: the selected text model's capability badges
    // render (the cache's wire capability shape carries reasoning/tools/vision).
    await waitFor(() => expect(view.getByText("Tools")).toBeTruthy());
    // The vision editor stays available (the linked plan moves it later).
    await waitFor(() => expect(view.getByText("Vision fallback model")).toBeTruthy());
    // Flush effects, then pin the absence: opening saved nothing — the vision
    // row in the cache must not assign a vision model by itself.
    await act(async () => {});
    expect(saved).toHaveLength(0);
  });

  test("model refresh with a newly enriched mixed list: badges appear, no visionModel save", async () => {
    const { saved, onSaveProfile } = makeSaveRecorder();
    // Text-only cache at open: no vision row yet, so the open path is inert.
    // defaultModel is IN the refreshed list: the active-model fallback write
    // (which stays) must not fire — the pin isolates the vision write.
    const profile = makeProfile({
      defaultModel: "m-text",
      contextBudget: PINNED_OUT_BUDGET,
      cachedModels: { models: [{ id: "m-text", label: "Text One", contextLength: 1048576, capabilities: { reasoning: true } }], cachedAt: "2026-11-30T00:00:00.000Z" },
    });
    const props = { ...makeProps(profile, []), onSaveProfile, onFetchModelsForProfile: async (): Promise<typeof MIXED_MODEL_OPTIONS> => MIXED_MODEL_OPTIONS };
    const view = render(<LocaleProvider><ProviderModal {...props} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    await waitFor(() => expect(view.getByTestId("provider-models-refresh")).toBeTruthy());
    await act(async () => {});
    expect(saved).toHaveLength(0);
    // Refresh: the enriched MIXED list arrives (a vision row appears) — the
    // vision fallback section shows and still nothing is persisted.
    act(() => fireEvent.click(view.getByTestId("provider-models-refresh")));
    await waitFor(() => expect(view.getByText("Vision fallback model")).toBeTruthy());
    await waitFor(() => expect(view.getByText("Web search")).toBeTruthy());
    await act(async () => {});
    expect(saved).toHaveLength(0);
  });

  test("an existing explicit assignment survives open and refresh unchanged", async () => {
    const { saved, onSaveProfile } = makeSaveRecorder();
    const profile = makeProfile({ defaultModel: "m-text", visionModel: "m-vision-1", contextBudget: PINNED_OUT_BUDGET, cachedModels: MIXED_CACHED_MODELS });
    const props = { ...makeProps(profile, []), onSaveProfile, onFetchModelsForProfile: async (): Promise<typeof MIXED_MODEL_OPTIONS> => MIXED_MODEL_OPTIONS };
    const view = render(<LocaleProvider><ProviderModal {...props} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    // The vision selector shows the stored assignment.
    await waitFor(() => expect(view.getByText("Vision One")).toBeTruthy());
    await act(async () => {});
    expect(saved).toHaveLength(0);
    // A refresh over the same enriched mixed list keeps it, still without saving.
    act(() => fireEvent.click(view.getByTestId("provider-models-refresh")));
    await waitFor(() => expect(view.getByText("Web search")).toBeTruthy());
    await act(async () => {});
    expect(saved).toHaveLength(0);
    expect(view.getByText("Vision One")).toBeTruthy();
  });
});
