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
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

import React from "react";
import type { ComponentProps, ReactNode } from "react";
import type {
  CachedModelsRecord,
  FavoriteProviderModelRecord,
  ProviderModelSettingsRecord,
  ProviderProfileRecord,
} from "../../api/types.js";
import { wireProviderProfile } from "../../../test/wire-fixtures.js";
import { computeSavePatch } from "../../hooks/save-provider-patch.js";
import type { ProviderProbeResponse } from "@vibe-tavern/domain";
import { useProviderDataStore } from "../../stores/provider-data-store.js";
import { testFetch } from "@vibe-tavern/test-fetch";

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

// ─── MCE-6e harness: the canonical store → prop flow and the real fetch seam ──

// The modal consumes `providerProfiles` — in the app that prop flows from the
// canonical provider data store (the same store the oracle cache notices
// patch). The wrapper makes that flow real instead of freezing a prop array.
function StoreBackedModal(props: ComponentProps<typeof ProviderModal>) {
  const profiles = useProviderDataStore((s) => s.profiles);
  return <ProviderModal {...props} providerProfiles={profiles} />;
}

// Process-global restores for the MCE-6e describe block (testing rules R2/R3).
const initialProviderDataStore = useProviderDataStore.getState();
const originalWindowFetch = globalThis.fetch;

/** Seeds the canonical store the way the app's boot/loading actions do. */
function seedStore(profiles: ProviderProfileRecord[]) {
  useProviderDataStore.getState().setProfiles(profiles);
}

/** The RP picker's "Free only" switch (the first filter row in the DOM). */
function freeOnlySwitch(view: ReturnType<typeof render>): HTMLElement {
  const labels = view.getAllByText("Free only");
  for (const label of labels) {
    const host = label.parentElement;
    const sw = host?.querySelector('[role="switch"]');
    if (sw) return sw as HTMLElement;
  }
  throw new Error("Free only switch not found");
}

/** An opened picker row (the Popover portals its cmdk list into document.body). */
function cmdkRow(id: string): HTMLElement | null {
  return Array.from(document.body.querySelectorAll<HTMLElement>("[cmdk-item]")).find((el) => el.getAttribute("data-value") === id) ?? null;
}

/** Opens the RP model picker's popover (the trigger carries the ctx chip). */
function openModelPicker(view: ReturnType<typeof render>): void {
  const ctxChip = view.getAllByText("131.1k ctx")[0];
  if (!ctxChip) throw new Error("picker trigger (ctx chip) not found");
  fireEvent.click(ctxChip.closest("button")!);
}

// A catalog-furnished ZAI Coding pair (the 2026-11-30 acceptance rows):
// glm-5.3-flash declares images/tools/reasoning and 1 048 576 context;
// glm-5.3 is text-input-only — a KNOWN vision negative, not an unknown fact.
const FLASH_ID = "glm-5.3-flash";
const TEXT_ID = "glm-5.3";
const CATALOG_CACHE_ROWS: CachedModelsRecord["models"] = [
  { id: FLASH_ID, label: "GLM-5.3-Flash", contextLength: 1_048_576, capabilities: { vision: true, tools: true, reasoning: true, sources: { vision: "catalog", tools: "catalog", reasoning: "catalog", contextLength: "catalog" } } },
  { id: TEXT_ID, label: "GLM-5.3", contextLength: 131_072, capabilities: { vision: false, tools: true, sources: { vision: "catalog", contextLength: "catalog" } } },
];
/** A catalog cache stamp safely newer than any refresh the test performs. */
function newerCacheStamp(): string {
  return new Date(Date.now() + 3_600_000).toISOString();
}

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
    overlayStore.set("prof1::alpha/shared", { temperature: 0.123, samplerSetId: "sset_x" });
    let profile = makeProfile({ bindPerModel: false, defaultModel: "alpha/shared" });
    const favorites = makeFavorites(["alpha/shared"]);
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
    await waitFor(() => expect(view.getByText("Editing: alpha/shared")).toBeTruthy());
    // Exit without pressing Save, then reopen on the persisted state
    // (bindPerModel: true — the autosave above wrote it).
    act(() => useModalStore.setState({ isProviderModalOpen: false }));
    view.rerender(<LocaleProvider><ProviderModal {...makeProps(profile, favorites)} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    await waitFor(() => expect(view.getAllByText("Follow Test Profile")).toHaveLength(2));
    // The follow must re-hydrate on open: the favorited model's badge is
    // back — not the base-settings lie.
    await waitFor(() => expect(view.getByText("Editing: alpha/shared")).toBeTruthy());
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
    // The displaced per-profile editor is GONE (NI-42): its label renders
    // nowhere — the sole vision editor lives in Settings → Images.
    expect(view.queryByText("Vision fallback model")).toBeNull();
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
    // Refresh: the enriched MIXED list arrives (a vision row appears) — badges
    // update and still nothing is persisted; the per-profile vision editor
    // stays gone (NI-42).
    act(() => fireEvent.click(view.getByTestId("provider-models-refresh")));
    await waitFor(() => expect(view.getByText("Web search")).toBeTruthy());
    expect(view.queryByText("Vision fallback model")).toBeNull();
    await act(async () => {});
    expect(saved).toHaveLength(0);
  });

  test("the stored legacy assignment survives open, refresh and an unrelated autosave unchanged", async () => {
    const { saved, onSaveProfile } = makeSaveRecorder();
    const profile = makeProfile({ defaultModel: "m-text", visionModel: "m-vision-1", contextBudget: PINNED_OUT_BUDGET, cachedModels: MIXED_CACHED_MODELS });
    const props = { ...makeProps(profile, []), onSaveProfile, onFetchModelsForProfile: async (): Promise<typeof MIXED_MODEL_OPTIONS> => MIXED_MODEL_OPTIONS };
    const view = render(<LocaleProvider><ProviderModal {...props} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    // The displaced editor is gone (NI-42); the stored assignment simply
    // hydrates the form with no editor to change it.
    await waitFor(() => expect(view.getByText("Tools")).toBeTruthy());
    expect(view.queryByText("Vision fallback model")).toBeNull();
    await act(async () => {});
    expect(saved).toHaveLength(0);
    // A refresh over the same enriched mixed list keeps it, still without saving.
    act(() => fireEvent.click(view.getByTestId("provider-models-refresh")));
    await waitFor(() => expect(view.getByText("Web search")).toBeTruthy());
    await act(async () => {});
    expect(saved).toHaveLength(0);
    expect(view.queryByText("Vision fallback model")).toBeNull();
    // An unrelated autosave (the binding toggle) must not reset the stored
    // assignment: the form carries it, so the patch sends it back unchanged —
    // never null just because the modal no longer shows the control.
    act(() => fireEvent.click(view.getByRole("switch", { name: "Bind settings per model" })));
    await waitFor(() => expect(saved.length).toBe(1));
    expect(saved[0]?.visionModel).toBe("m-vision-1");
    expect(computeSavePatch(saved[0]!).visionModel).toBe("m-vision-1");
  });
});

describe("ProviderModal consumes fresh facts (MCE-6e)", () => {
  beforeEach(() => {
    useModalStore.setState({ isProviderModalOpen: false });
    globalThis.fetch = originalWindowFetch;
  });

  afterAll(() => {
    useProviderDataStore.setState(initialProviderDataStore, true);
    globalThis.fetch = originalWindowFetch;
  });

  /** Records every persist the modal attempts; several pins assert zero entries. */
  function makeSaveRecorder() {
    const saved: FormState[] = [];
    const onSaveProfile = async (form: FormState): Promise<ProviderProfileRecord | null> => {
      saved.push(form);
      return null;
    };
    return { saved, onSaveProfile };
  }

  test("existing-profile open shows catalog facts in the UI — badges, a known non-vision negative, context", async () => {
    const { saved, onSaveProfile } = makeSaveRecorder();
    const profile = makeProfile({ defaultModel: TEXT_ID, contextBudget: PINNED_OUT_BUDGET, cachedModels: { models: CATALOG_CACHE_ROWS, cachedAt: "2026-11-30T00:00:00.000Z" } });
    seedStore([profile]);
    const view = render(<LocaleProvider><StoreBackedModal {...{ ...makeProps(profile, []), onSaveProfile }} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    await waitFor(() => expect(view.getByText("Tools")).toBeTruthy());
    // The selected KNOWN NON-VISION model: `vision: false` is a known negative —
    // the badge renders with the danger styling, never a fabricated positive.
    const visionBadge = view.getByText("Vision");
    expect(visionBadge.className).toContain("text-danger");
    expect(visionBadge.className).not.toContain("text-success");
    // The unknown reasoning fact fabricates NO badge at all.
    expect(view.queryByText("Reasoning")).toBeNull();
    // The catalog context length is visible on the picker's trigger.
    expect(view.getByText("131.1k ctx")).toBeTruthy();
    await act(async () => {});
    expect(saved).toHaveLength(0);
  });

  test("a legacy thinking-only cache row still shows the Reasoning badge on open", async () => {
    // Pre-oracle caches key reasoning under `thinking` — typed as the wire
    // capabilities plus the legacy alias (the real cache rows' runtime shape).
    const legacyCapabilities: NonNullable<CachedModelsRecord["models"][number]["capabilities"]> & { thinking: boolean } = { thinking: true };
    const profile = makeProfile({
      defaultModel: "legacy-think",
      contextBudget: PINNED_OUT_BUDGET,
      cachedModels: { models: [{ id: "legacy-think", label: "Legacy Think", capabilities: legacyCapabilities }], cachedAt: "2026-11-30T00:00:00.000Z" },
    });
    seedStore([profile]);
    const view = render(<LocaleProvider><StoreBackedModal {...makeProps(profile, [])} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    await waitFor(() => expect(view.getByText("Reasoning")).toBeTruthy());
  });

  test("manual refresh consumes the enriched result; a cache notice refreshes facts and keeps vendor pricing", async () => {
    const { saved, onSaveProfile } = makeSaveRecorder();
    // Open-time cache: one sparse row — no reasoning fact, no context length.
    const profile = makeProfile({
      defaultModel: TEXT_ID,
      contextBudget: PINNED_OUT_BUDGET,
      cachedModels: { models: [{ id: TEXT_ID, label: "GLM-5.3", capabilities: { vision: false } }], cachedAt: "2026-11-30T00:00:00.000Z" },
    });
    seedStore([profile]);
    const fetchedBody = {
      models: [
        { id: FLASH_ID, label: "GLM-5.3-Flash", contextLength: 1_048_576, pricing: { input: 0, output: 0 }, description: "flash tier", capabilities: { vision: true, tools: true, reasoning: true, webSearch: true } },
        { id: TEXT_ID, label: "GLM-5.3", contextLength: 131_072, pricing: { input: 1, output: 2 }, capabilities: { vision: false, tools: true } },
      ],
    };
    const requests: Array<{ path: string; method: string }> = [];
    globalThis.fetch = testFetch(async (input, init) => {
      // The hono client prefixes its configured gateway base ("null" under the
      // test DOM), so the match is suffix-based, and it carries the method on
      // the Request object — both mirror the settings-block harness.
      const request = input instanceof Request ? input : undefined;
      const path = new URL(request?.url ?? String(input), "http://localhost").pathname;
      const method = init?.method ?? request?.method ?? "GET";
      requests.push({ path, method });
      if (path.endsWith("/api/providers/prof1/models") && method === "POST") return Response.json(fetchedBody);
      throw new Error(`Unexpected modal HTTP: ${method} ${path}`);
    });
    const props = {
      ...makeProps(profile, []),
      onSaveProfile,
      onFetchModelsForProfile: (profileId: string) => realProviderActions.fetchProviderModelsAction(profileId).then((r) => r.models),
    };
    const view = render(<LocaleProvider><StoreBackedModal {...props} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    await waitFor(() => expect(view.getByTestId("provider-models-refresh")).toBeTruthy());
    expect(view.queryByText("Reasoning")).toBeNull(); // no reasoning fact yet
    act(() => fireEvent.click(view.getByTestId("provider-models-refresh")));
    // The enriched refresh result is visible immediately: the selected model's
    // known non-vision negative plus its catalog context length.
    await waitFor(() => expect(view.getByText("131.1k ctx")).toBeTruthy());
    await waitFor(() => expect(requests.some((r) => r.path.endsWith("/api/providers/prof1/models") && r.method === "POST")).toBe(true));
    expect(view.queryByText("Reasoning")).toBeNull(); // glm-5.3 carries no reasoning fact on the wire
    expect(saved).toHaveLength(0); // the selection was already in the list — nothing auto-wrote
    // The refresh result also becomes the canonical cache (same facts, minus
    // the display-only vendor fields).
    await waitFor(() => expect(useProviderDataStore.getState().profiles[0]?.cachedModels?.models.some((m) => m.id === FLASH_ID)).toBe(true));

    // A cache-changed notice reaches the mounted views through the canonical
    // action — the same pipeline the oracle SSE lease drives.
    await act(async () => {
      await realProviderActions.refreshProviderModelCachesAction(["prof1"], {
        readProfile: async () => wireProviderProfile({
          id: "prof1", providerPreset: "openai", endpoint: "https://api.test/v1",
          cachedModels: {
            models: [
              { id: FLASH_ID, label: "GLM-5.3-Flash", contextLength: 1_048_576, capabilities: { vision: true, tools: true, reasoning: true, sources: { reasoning: "catalog" } } },
              { id: TEXT_ID, label: "GLM-5.3", contextLength: 131_072, capabilities: { vision: false, tools: true, reasoning: true, sources: { reasoning: "catalog" } } },
            ],
            cachedAt: newerCacheStamp(),
          },
        }),
      });
    });
    // Fresh facts painted with no save: glm-5.3's catalog reasoning arrived.
    await waitFor(() => expect(view.getByText("Reasoning")).toBeTruthy());
    await act(async () => {});
    expect(saved).toHaveLength(0);
    // The transient vendor pricing survived the merge: free-only keeps the
    // free flash row and filters the paid text row out of the open picker.
    act(() => fireEvent.click(freeOnlySwitch(view)));
    act(() => openModelPicker(view));
    await waitFor(() => expect(cmdkRow(FLASH_ID)).toBeTruthy());
    expect(cmdkRow(TEXT_ID)).toBeNull();
  });

  test("a cache notice while mounted repaints facts without remounting the form or saving", async () => {
    const { saved, onSaveProfile } = makeSaveRecorder();
    // Binding ON and the selected model favorited: the follow shows its overlay
    // state — a form remount would drop the "Editing" badge and re-fetch.
    const profile = makeProfile({
      defaultModel: FLASH_ID,
      contextBudget: PINNED_OUT_BUDGET,
      bindPerModel: true,
      cachedModels: {
        models: [{ id: FLASH_ID, label: "GLM-5.3-Flash", contextLength: 1_048_576, capabilities: { vision: true, sources: { vision: "catalog" } } }],
        cachedAt: "2026-11-30T00:00:00.000Z",
      },
    });
    seedStore([profile]);
    const props = { ...makeProps(profile, makeFavorites([FLASH_ID])), onSaveProfile };
    const view = render(<LocaleProvider><StoreBackedModal {...props} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    await waitFor(() => expect(view.getByText("Editing: glm-5.3-flash")).toBeTruthy());
    expect(view.queryByText("Tools")).toBeNull(); // no tools fact yet
    const overlayFetchesBefore = overlayFetchLog.length;
    await act(async () => {
      await realProviderActions.refreshProviderModelCachesAction(["prof1"], {
        readProfile: async () => wireProviderProfile({
          id: "prof1", providerPreset: "openai", endpoint: "https://api.test/v1",
          cachedModels: {
            models: [
              { id: FLASH_ID, label: "GLM-5.3-Flash", contextLength: 1_048_576, capabilities: { vision: true, tools: true, reasoning: true, sources: { vision: "catalog", tools: "catalog", reasoning: "catalog" } } },
              { id: TEXT_ID, label: "GLM-5.3", contextLength: 131_072, capabilities: { vision: false, tools: true, sources: { vision: "catalog" } } },
            ],
            cachedAt: newerCacheStamp(),
          },
        }),
      });
    });
    await waitFor(() => expect(view.getByText("Tools")).toBeTruthy());
    // The form survived the merge: the follow badge is unchanged and the
    // overlay was NOT re-fetched — no remount, no re-hydration, no save.
    expect(view.getByText("Editing: glm-5.3-flash")).toBeTruthy();
    expect(overlayFetchLog.length).toBe(overlayFetchesBefore);
    await act(async () => {});
    expect(saved).toHaveLength(0);
  });

  test("a late refresh result cannot repaint another profile or auto-write its settings", async () => {
    const { saved, onSaveProfile } = makeSaveRecorder();
    const profileA = makeProfile({
      id: "prof-a", name: "Profile A", defaultModel: "a-model", contextBudget: PINNED_OUT_BUDGET,
      cachedModels: { models: [{ id: "a-model", label: "A Model", capabilities: { vision: false } }], cachedAt: "2026-11-30T00:00:00.000Z" },
    });
    const profileB = makeProfile({
      id: "prof-b", name: "Profile B", defaultModel: "b-model", contextBudget: PINNED_OUT_BUDGET,
      cachedModels: { models: [{ id: "b-model", label: "B Model", contextLength: 32_768, capabilities: { vision: true } }], cachedAt: "2026-11-30T00:00:00.000Z" },
    });
    seedStore([profileA, profileB]);
    const lateA = Promise.withResolvers<Array<{ id: string; label: string; contextLength?: number; capabilities?: { reasoning?: boolean; tools?: boolean } }>>();
    const props = {
      ...makeProps(profileA, []),
      onSaveProfile,
      onFetchModelsForProfile: (profileId: string) => {
        if (profileId === "prof-a") return lateA.promise;
        return Promise.resolve([]);
      },
    };
    const view = render(<LocaleProvider><StoreBackedModal {...props} /></LocaleProvider>);
    act(() => useModalStore.setState({ isProviderModalOpen: true }));
    // The name renders twice: master-list row title + detail title (ML-1 row rules).
    await waitFor(() => expect(view.getAllByText("Profile A")).toHaveLength(2));
    // Refresh A: the result is parked mid-flight.
    act(() => fireEvent.click(view.getByTestId("provider-models-refresh")));
    // Switch to profile B while A's refresh is still pending — the master list
    // row selects on pointerDown, not click (master-list-row.tsx).
    act(() => fireEvent.pointerDown(view.getAllByText("Profile B")[0]!));
    await waitFor(() => expect(view.getByText("Vision")).toBeTruthy()); // B's own facts render
    // A's late result arrives carrying reasoning/tools facts.
    await act(async () => {
      lateA.resolve([{ id: "a-model", label: "A Model", contextLength: 8_192, capabilities: { reasoning: true, tools: true } }]);
    });
    await act(async () => {});
    // B keeps ITS facts: no Reasoning badge (A's fact), the green Vision badge
    // is B's own known positive, the context chip is B's, the selection stayed
    // b-model, and nothing auto-wrote B's settings.
    expect(view.queryByText("Reasoning")).toBeNull();
    expect(view.getByText("Vision").className).toContain("text-success");
    expect(view.getByText("32.8k ctx")).toBeTruthy();
    expect(saved).toHaveLength(0);
  });
});
