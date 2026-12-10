import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n/context.js";
import { cn } from "../../lib/cn.js";
import { pickContextSourceModelId, shouldAutoFillContextBudget } from "../../lib/context-autofill.js";
import type { FavoriteProviderModelRecord, ProviderModelOption, ProviderProfileRecord, ProxyRecord } from "../../api/types.js";
import { PROVIDER_AUTH_KIND, PROVIDER_PRESET_GROUP, PROVIDER_TYPE, resolveAutoTemplateSource, resolveLogitBiasSupport, resolveSamplerCapabilities } from "@vibe-tavern/domain";
import type { ProviderProbeResponse, ProviderProxyMode, SamplerCapabilityFlags } from "@vibe-tavern/domain";
import { saveProviderWithAuthorizationSchema } from "@vibe-tavern/api-contracts";
import { computeSavePatch } from "../../hooks/save-provider-patch.js";
import { PROVIDER_PRESETS, getVisibleProviderPresets } from "../../provider-presets.js";
import { Icons } from "../shared/icons.js";
import {
  ProviderProfileList,
  ProviderEditHeader,
  ProviderViewHeader,
  ProviderModalModelSelector,
  ProviderCapabilityPanel,
  ProviderGenerationModePanel,
  ProviderSamplerPanel,
  ProviderBindingPanel,
  ProviderQuotaPanel,
} from "../settings/provider/index.js";
import { ProviderTestHelloButton } from "../settings/provider/ProviderTestHelloButton.js";
import { ProviderPlanTuning } from "../settings/provider/provider-plan-tuning.js";
import { OpenRouterRoutePicker, useProviderOpenRouterRoute } from "../settings/provider/OpenRouterRoutePicker.js";
import { OpenRouterCacheSection } from "../settings/provider/OpenRouterCacheSection.js";
import { ConfirmCloseModal } from "../shared/confirm-close-modal.js";
import { DestructiveConfirmModal } from "../shared/destructive-confirm-modal.js";import { useIsMobile } from "../../hooks/use-mobile.js";
import { useModalStore } from "../../stores/modal-store.js";
import { useBootstrapStore } from "../../stores/api-actions/bootstrap-actions.js";
import { reorderProviderProfilesAction } from "../../stores/api-actions/provider-actions.js";
import { MasterDetailModal } from "../shared/MasterDetailModal.js";
import { DropdownSelect } from "../shared/DropdownSelect.js";
import { shouldUsePersistedProviderForTest } from "../../lib/provider-proxy-policy.js";
import { TtsSection } from "../settings/provider/tts/TtsSection.js";
import { TtsProfileEditor } from "../settings/provider/tts/TtsProfileEditor.js";
import { TtsAudioFooter } from "../settings/provider/tts/TtsAudioFooter.js";
import { useTtsProfiles } from "../../hooks/use-tts-profiles.js";
import { SttSection } from "../settings/provider/stt/SttSection.js";
import { SttProfileEditor } from "../settings/provider/stt/SttProfileEditor.js";
import { SttFooter } from "../settings/provider/stt/SttFooter.js";
import { useSttProfiles } from "../../hooks/use-stt-profiles.js";
import { ImageGenSection } from "../settings/provider/imagegen/ImageGenSection.js";
import { ImageGenProfileEditor } from "../settings/provider/imagegen/ImageGenProfileEditor.js";
import { ImageGenFooter } from "../settings/provider/imagegen/ImageGenFooter.js";
import { useImageProfiles } from "../../hooks/use-image-profiles.js";
import { isOfficialOpenRouterChatRoute, profileToForm, type FormState } from "./provider-profile-to-form.js";
import { useProviderBindingFollow } from "./provider-modal-follow.js";
import { useProviderModelFacts } from "../../lib/provider-model-capabilities.js";
import { findPlanRecoveryProfile, resolveProviderPlanSource } from "../../lib/provider-plan-presentation.js";
import { useProviderDataStore } from "../../stores/provider-data-store.js";

export type { FormState } from "./provider-profile-to-form.js";

/** The picker's model row — the wire option shape (shared capability facts ride along). */
type ModelOption = ProviderModelOption;

type HeaderMode = "edit" | "view";

export type ProviderCategoryTab = "llm" | "audio" | "stt" | "image";

interface ProviderModalProps {
  providerProfiles: ProviderProfileRecord[];
  activeProviderProfileId: string | null;
  onCreateProfile: () => Promise<ProviderProfileRecord | null>;
  onDuplicateProfile: (id: string) => Promise<ProviderProfileRecord | null>;
  onDeleteProfile: (id: string) => Promise<void>;
  onActivateProfile: (id: string) => Promise<void>;
  onSaveProfile: (form: FormState, saveConnection?: boolean) => Promise<ProviderProfileRecord | null>;
  onTestDraft: (endpoint: string, apiKey: string, providerType?: string, proxyMode?: ProviderProxyMode, proxyId?: string | null, providerProfileId?: string) => Promise<ProviderProbeResponse>;
  onTestProfile: (profileId: string) => Promise<ProviderProbeResponse>;
  onTestChat: (profileId: string | null, baseUrl: string, apiKey: string, model: string, providerType?: string, proxyMode?: ProviderProxyMode, proxyId?: string | null) => Promise<{ success: boolean; reply?: string; error?: string }>;
  onFetchModels: (baseUrl: string, apiKey?: string, useCache?: boolean, providerType?: string, proxyMode?: ProviderProxyMode, proxyId?: string | null) => Promise<ModelOption[]>;
  onFetchModelsForProfile: (profileId: string) => Promise<ModelOption[]>;
  favoriteModelsByProfile: Record<string, FavoriteProviderModelRecord[]>;
  onToggleFavoriteModel: (profileId: string, model: ModelOption) => Promise<void>;
  onRefreshProfiles: () => Promise<void>;
  proxies: ProxyRecord[];
  defaultProxyId: string | null;
  onSetDefaultProxy: (proxyId: string | null) => Promise<void>;
}

interface Capabilities {
  nonStreamGeneration: boolean;
  abortSignal: boolean;
  streaming: boolean;
  prefill: boolean;
  logitBias: boolean;
  vision?: boolean;
  reasoning?: boolean;
  tools?: boolean;
  webSearch?: boolean;
  premium?: boolean;
  samplers: SamplerCapabilityFlags;
}

function getCapabilities(type: string, providerPreset: string, model: string, endpoint: string): Capabilities {
  switch (type) {
    case PROVIDER_TYPE.anthropic: case PROVIDER_TYPE.google:
      return { nonStreamGeneration: true, abortSignal: true, streaming: true, prefill: false, logitBias: false, samplers: resolveSamplerCapabilities(providerPreset, type) };
    case PROVIDER_TYPE.ollama: case PROVIDER_TYPE.llamaCpp: case PROVIDER_TYPE.unsloth:
      return { nonStreamGeneration: true, abortSignal: true, streaming: true, prefill: true, logitBias: resolveLogitBiasSupport(providerPreset, model, endpoint).supported, samplers: resolveSamplerCapabilities(providerPreset, type) };
    case PROVIDER_TYPE.koboldCpp: case PROVIDER_TYPE.novelai:
      return { nonStreamGeneration: true, abortSignal: true, streaming: true, prefill: false, logitBias: false, samplers: resolveSamplerCapabilities(providerPreset, type) };
    default:
      return { nonStreamGeneration: true, abortSignal: true, streaming: true, prefill: true, logitBias: resolveLogitBiasSupport(providerPreset, model, endpoint).supported, samplers: resolveSamplerCapabilities(providerPreset, type) };
  }
}

export function ProviderModal({
  providerProfiles, activeProviderProfileId,
  onCreateProfile, onDuplicateProfile, onDeleteProfile, onActivateProfile,
  onSaveProfile, onTestDraft, onTestProfile, onTestChat, onFetchModels, onFetchModelsForProfile,
  favoriteModelsByProfile, onToggleFavoriteModel, onRefreshProfiles,
  proxies, defaultProxyId, onSetDefaultProxy,
}: ProviderModalProps) {
  const isOpen = useModalStore((s) => s.isProviderModalOpen);
  const providerModalOrigin = useModalStore((s) => s.providerModalOrigin);
  const recoveryTarget = useModalStore((s) => s.providerPlanRecoveryTarget);
  const recoveryProfile = recoveryTarget ? findPlanRecoveryProfile(providerProfiles, recoveryTarget) : undefined;
  const closeProviderModalOrigin = useModalStore((s) => s.closeProviderModalOrigin);
  const returnToCoauthorProviderModal = useModalStore((s) => s.returnToCoauthorProviderModal);
  const isArmServer = useBootstrapStore((s) => s.data?.isArmServer ?? false);
  const visiblePresets = getVisibleProviderPresets(isArmServer);
  const onClose = () => { closeProviderModalOrigin(); };
  const { t } = useT();

  // ── Selection state ──
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  // MCE-6e: the picker/capability facts live in the fresh-facts controller —
  // it consumes the refresh result and the canonical cache notices (with
  // request-authority checks) instead of freezing a stale model-list copy.
  const modelFacts = useProviderModelFacts({
    editedProfileId: editingId,
    profiles: providerProfiles,
    fetchForProfile: onFetchModelsForProfile,
  });
  const models = modelFacts.models;
  const oauthStatus = useProviderDataStore((state) => state.oauthStatus);
  const planAuth = form?.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan ? form.authorization : null;
  const readyForPlan = !planAuth || resolveProviderPlanSource(oauthStatus, planAuth.planBinding)?.readiness === "ready";
  const currentPlanReady = () => !planAuth || resolveProviderPlanSource(useProviderDataStore.getState().oauthStatus, planAuth.planBinding)?.readiness === "ready";
  const { setModels, resetFor, loadCached, applyFetched } = modelFacts;
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [testOk, setTestOk] = useState<boolean | null>(null);
  const [testing, setTesting] = useState(false);
  const [testingChat, setTestingChat] = useState(false);
  const [chatResult, setChatResult] = useState<{ reply?: string; error?: string } | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [closeTarget, setCloseTarget] = useState<"close" | "return">("close");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [profileSearch, setProfileSearch] = useState("");
  const [dirty, setDirty] = useState(false);
  const [headerSaving, setHeaderSaving] = useState(false);
  const [coauthorCreatedProfileId, setCoauthorCreatedProfileId] = useState<string | null>(null);
  const isMobile = useIsMobile();
  const [activeCategory, setActiveCategory] = useState<ProviderCategoryTab>("llm");
  const tts = useTtsProfiles();
  const stt = useSttProfiles();
  const imageGen = useImageProfiles();

  // ── Header mode: edit vs view ──
  const [isNew, setIsNew] = useState(false);
  const [headerMode, setHeaderMode] = useState<HeaderMode>("view");

  // ── Auto-save flash indicator ──
  const [autoSaveFlash, setAutoSaveFlash] = useState(false);
  const autoSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lazyAutoSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasPendingLazyAutoSave = useRef(false);
  const latestFormRef = useRef<FormState | null>(null);
  const latestHeaderMode = useRef<HeaderMode>("view");

  const loadSelectionModels = (profile: ProviderProfileRecord) => {
    if (profile.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan) resetFor(profile.id);
    else void loadCached(profile.id).then(autoFillContextBudget);
  };

  // ── Context-budget auto-fill (LS-7) ──
  // When the model list populates, fill the context budget from the selected
  // model's real backend context — but ONLY while the field is untouched
  // (still showing the 16 000 default) and unpinned. Never rewrites a
  // deliberate user value; the pin is the override marker.
  const autoFillContextBudget = (fetched: ModelOption[]) => {
    if (!form || fetched.length === 0 || form.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan) return;
    if (!shouldAutoFillContextBudget({ pinned: form.pinContextBudget, formValue: form.contextBudget })) return;
    const sourceId = pickContextSourceModelId(form.model || undefined, fetched);
    if (!sourceId) return;
    const ctx = fetched.find((m) => m.id === sourceId)?.contextLength;
    if (ctx != null && Number.isFinite(ctx) && ctx > 0 && ctx !== form.contextBudget) {
      autoSaveField("contextBudget", ctx);
    }
  };

  // ── Init on open ──
  useEffect(() => {
    if (!isOpen) return;
    const p = recoveryTarget ? recoveryProfile : providerProfiles.find(({ id }) => id === (activeProviderProfileId ?? providerProfiles[0]?.id));
    if (p) { setEditingId(p.id); setForm(profileToForm(p)); loadSelectionModels(p); }
    else if (recoveryTarget) { setEditingId(null); setForm(null); }
    setTestOk(null); setHeaderMode(recoveryProfile ? "edit" : "view"); setIsNew(false); setDirty(false); setConfirmClose(false); setConfirmDelete(false);
    // Form was (re)built from the profile — editingModelId reset to null — so
    // the follow MUST re-hydrate even if this followKey was already visited
    // this mount (owner bug 2026-11-01: a stale ref suppressed the hydrate
    // after close/reopen and the badge lied "model not in favorites").
    resetBindingFollow();
    setActiveCategory("llm");
  }, [isOpen]);

  useEffect(() => {
    latestFormRef.current = form;
    latestHeaderMode.current = headerMode;
  }, [form, headerMode]);

  useEffect(() => () => {
    if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
    if (lazyAutoSaveTimer.current) clearTimeout(lazyAutoSaveTimer.current);
  }, []);

  // MCE-6a: no first-vision auto-write on open/model-list load. Enriched
  // capability facts show badges only — they never assign a vision model;
  // the stored legacy assignment passes through the form untouched (NI-42
  // retired the per-profile editor; the global one lives in Settings → Images).

  // ── Per-model binding: re-hydrate form for the ACTIVE model ──
  // Owner ruling 2026-09-27: the editor FOLLOWS the profile's active model
  // (there is no manual binding dropdown anymore). A favorited model shows
  // and edits ITS overlay (fetched and merged over the PERSISTED base); a
  // non-favorite (or binding OFF) shows and edits the base. The base comes
  // from providerProfiles (always current — autoSaveField persists
  // identity/sampler on every change when NOT in overlay mode). In overlay
  // mode, sampler edits route to the overlay via the save routing, so
  // switching models reads the clean persisted base, not a stale form
  // snapshot. `followKey` guards the async gap: a faster model switch re-keys
  // the follow and a stale hydrate aborts instead of overwriting the fresh one.
  // ── Per-model binding: re-hydrate form for the ACTIVE model ──
  // The follow block lives in its own module (file-size ratchet); the hook
  // call MUST stay ABOVE `if (!isOpen) return null;` — a hook after a
  // conditional return broke the closed→open transition (React #310,
  // pinned by ProviderModal.follow.test.tsx).
  const showAutoSaveFlash = () => {
    setAutoSaveFlash(true);
    if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
    autoSaveTimer.current = setTimeout(() => setAutoSaveFlash(false), 1200);
  };

  const resetBindingFollow = useProviderBindingFollow({
    form,
    providerProfiles,
    favoriteModelsByProfile,
    setForm,
    latestFormRef,
  });
  const openRouterRouteControl = useProviderOpenRouterRoute({
    form,
    setForm,
    latestFormRef,
    isDraft: isNew || headerMode !== "view",
    enabled: isOpen && activeCategory === "llm" && headerMode === "view" && !isNew,
    proxies,
    defaultProxyId,
    onSaved: showAutoSaveFlash,
  });

  if (!isOpen) return null;

  // ── Form helpers ──
  const updateForm = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    setForm((f) => f ? { ...f, [k]: v } : f);
    setDirty(true);
    if (k === "authorization") setTestOk(null);
  };

  const applyPreset = (presetId: string) => {
    const fmt = visiblePresets.find((f) => f.id === presetId);
    if (!fmt) return;
    setForm((f) => {
      if (!f) return f;
      // If provider type changed (e.g. anthropic → openai_compat),
      // the stored API key is irrelevant — clear it so user enters a new one.
      const typeChanged = f.providerPreset !== fmt.id;
      return {
        ...f,
        providerPreset: fmt.id,
        baseUrl: fmt.baseUrl,
        ...(fmt.defaultMaxTokens != null ? { maxTokens: fmt.defaultMaxTokens } : {}),
        ...(typeChanged || fmt.noApiKey ? { apiKey: '', hasStoredApiKey: false } : {}),
      };
    });
    setDirty(true);
  };

  const persistForm = (next: FormState) => {
    // Only the connection Save button can commit a connection draft. A model
    // refresh or delayed sampler autosave must not publish a draft binding.
    if (latestHeaderMode.current !== "view" || !useModalStore.getState().isProviderModalOpen) return;
    const parsed = saveProviderWithAuthorizationSchema.safeParse(computeSavePatch(next));
    if (parsed.success) {
      void onSaveProfile(next);
    }
  };

  const flushLazyAutoSave = () => {
    if (!hasPendingLazyAutoSave.current) return;
    if (lazyAutoSaveTimer.current) {
      clearTimeout(lazyAutoSaveTimer.current);
      lazyAutoSaveTimer.current = null;
    }
    const next = latestFormRef.current;
    hasPendingLazyAutoSave.current = false;
    if (next) {
      persistForm(next);
      showAutoSaveFlash();
    }
  };

  // Auto-save: persists a single field immediately (model selection, simple toggles).
  const autoSaveField = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    if (latestHeaderMode.current !== "view" || latestFormRef.current?.id !== form?.id) return;
    setForm((f) => {
      if (!f) return f;
      const next = { ...f, [k]: v };
      latestFormRef.current = next;
      persistForm(next);
      return next;
    });
    showAutoSaveFlash();
  };

  // Lazy auto-save: update UI immediately, persist only after the user pauses.
  // Used for sampler fields and especially logit bias sliders to avoid request storms.
  const lazyAutoSaveField = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    setForm((f) => {
      if (!f) return f;
      const next = { ...f, [k]: v };
      latestFormRef.current = next;
      return next;
    });
    hasPendingLazyAutoSave.current = true;
    setAutoSaveFlash(true);
    if (lazyAutoSaveTimer.current) clearTimeout(lazyAutoSaveTimer.current);
    lazyAutoSaveTimer.current = setTimeout(() => {
      const next = latestFormRef.current;
      hasPendingLazyAutoSave.current = false;
      lazyAutoSaveTimer.current = null;
      if (next) persistForm(next);
      showAutoSaveFlash();
    }, 900);
  };

  // ── Profile selection ──
  const handleSelect = (id: string) => {
    const p = providerProfiles.find((pr) => pr.id === id);
    if (p) { flushLazyAutoSave(); setEditingId(p.id); setForm(profileToForm(p)); setTestOk(null); loadSelectionModels(p); setHeaderMode("view"); setIsNew(false); setDirty(false); resetBindingFollow(); }
  };

  // ── Add new profile ──
  const handleAdd = async () => {
    const c = await onCreateProfile();
    if (c) { setEditingId(c.id); setForm(profileToForm(c)); resetFor(c.id); setTestOk(null); setIsNew(true); setHeaderMode("edit"); setDirty(false); resetBindingFollow(); if (providerModalOrigin === "coauthor") setCoauthorCreatedProfileId(c.id); }
  };

  // ── Duplicate ──
  const handleDuplicate = async () => {
    if (!editingId) return;
    const d = await onDuplicateProfile(editingId);
    if (d) { setEditingId(d.id); setForm(profileToForm(d)); resetFor(d.id); setTestOk(null); setIsNew(true); setHeaderMode("edit"); setDirty(false); resetBindingFollow(); if (providerModalOrigin === "coauthor") setCoauthorCreatedProfileId(d.id); }
  };

  // ── Delete ──
  const handleDelete = () => { if (providerProfiles.length > 1) setConfirmDelete(true); };

  const confirmDeleteAction = async () => {
    if (!editingId) return;
    await onDeleteProfile(editingId);
    if (coauthorCreatedProfileId === editingId) setCoauthorCreatedProfileId(null);
    const next = providerProfiles.find((p) => p.id !== editingId);
    if (next) { setEditingId(next.id); setForm(profileToForm(next)); }
    setConfirmDelete(false); setHeaderMode("view"); setIsNew(false); setDirty(false);
  };

  // ── Save header (connection settings) ──
  const handleSaveHeader = async () => {
    if (!form || headerSaving || !saveProviderWithAuthorizationSchema.safeParse(computeSavePatch(form)).success) return;
    setHeaderSaving(true);
    try {
      const saved = await onSaveProfile(form, true);
      if (!saved || !useModalStore.getState().isProviderModalOpen || latestFormRef.current !== form) return;
      if (form.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan) resetFor(saved.id);
      setForm(profileToForm(saved));
      setHeaderMode("view"); setIsNew(false); setDirty(false);
    } finally {
      setHeaderSaving(false);
    }
  };

  // ── Cancel editing (back to view) ──
  const handleCancelEdit = () => {
    const saved = providerProfiles.find((p) => p.id === editingId);
    if (saved) setForm(profileToForm(saved));
    setHeaderMode("view"); setDirty(false);
  };

  // ── Set active (no save needed) ──
  const handleActivate = async () => {
    if (!editingId) return;
    await onActivateProfile(editingId);
  };

  // ── Close ──
  const completeClose = (target: "close" | "return") => {
    if (target === "return" && providerModalOrigin === "coauthor") returnToCoauthorProviderModal(coauthorCreatedProfileId);
    else onClose();
  };
  const requestClose = (target: "close" | "return") => {
    flushLazyAutoSave();
    if (
      (dirty && activeCategory === "llm") ||
      (tts.dirty && activeCategory === "audio") ||
      (stt.dirty && activeCategory === "stt") ||
      (imageGen.dirty && activeCategory === "image")
    ) {
      setCloseTarget(target);
      setConfirmClose(true);
    } else completeClose(target);
  };
  const handleClose = () => requestClose("close");

  // ── Test connection ──
  const handleTestConnection = async () => {
    if (!form) return;
    const saved = editingId && shouldUsePersistedProviderForTest(editingId, isNew, dirty);
    if (planAuth && (!saved || !currentPlanReady())) return;
    setTesting(true); setTestOk(null);
    try {
      let r: ProviderProbeResponse;
      if (saved) {
        r = await onTestProfile(editingId);
      } else {
        const preset = PROVIDER_PRESETS.find((f) => f.id === form.providerPreset);
        r = await onTestDraft(form.baseUrl, form.apiKey, preset?.type, form.proxyMode, form.proxyId, editingId ?? undefined);
      }
      setTestOk(r.success);
    } catch { setTestOk(false); } finally { setTesting(false); }
  };

  // ── Fetch models ──
  const handleFetchModels = async () => {
    if (!form || headerMode !== "view") return;
    const plan = planAuth !== null;
    if (plan && (!editingId || isNew || !currentPlanReady())) return;
    const ep = form.baseUrl.trim();
    if (!ep) { setFetchError(t("endpoint_url_required")); return; }
    setFetching(true); setFetchError(null);
    try {
      let fetched: ModelOption[];
      if (editingId && !isNew) {
        openRouterRouteControl.refreshIfEligible();
        // MCE-6e: consume the refresh result behind the request-authority
        // check — a late result must not repaint or auto-write another
        // profile.
        const applied = applyFetched(editingId, await onFetchModelsForProfile(editingId));
        if (!applied) return;
        fetched = applied;
      } else {
        const preset = PROVIDER_PRESETS.find((f) => f.id === form.providerPreset);
        fetched = await onFetchModels(ep, form.apiKey.trim() || undefined, false, preset?.type, form.proxyMode, form.proxyId);
        setModels(fetched);
      }
      if (!fetched.length) setFetchError(plan ? t("no_models_found") : t("no_models_returned"));
      setTestOk(fetched.length > 0);
      if (!plan) {
        if (fetched.length && (!form.model || !fetched.find((m) => m.id === form.model))) autoSaveField("model", fetched[0].id);
        autoFillContextBudget(fetched);
      }
      // MCE-6a: no first-vision auto-write on refresh. The enriched list may
      // add vision rows and badges; the stored legacy assignment just passes
      // through (NI-42 retired the per-profile editor).
    } catch (e) { if (!plan) setModels([]); setTestOk(false); setFetchError(e instanceof Error ? e.message : t("failed_to_fetch_models")); }
    finally { setFetching(false); }
  };

  // ── Test chat ──
  const handleTestChat = async () => {
    if (!form || !form.baseUrl.trim() || !form.model.trim()) return;
    if (planAuth && (!editingId || isNew || dirty || !currentPlanReady())) return;
    setTestingChat(true); setChatResult(null);
    const preset = PROVIDER_PRESETS.find((f) => f.id === form.providerPreset);
    try { setChatResult(await onTestChat(shouldUsePersistedProviderForTest(editingId, isNew, dirty) ? editingId : null, form.baseUrl.trim(), form.apiKey.trim(), form.model.trim(), preset?.type, form.proxyMode, form.proxyId)); }
    catch (e) { setChatResult({ error: e instanceof Error ? e.message : t("request_failed") }); }
    finally { setTestingChat(false); }
  };

  // ── Derived ──
  const isActive = activeProviderProfileId === editingId;
  const showConfig = headerMode === "view" && !isNew;
  const selectedPreset = form ? PROVIDER_PRESETS.find((f) => f.id === form.providerPreset) : undefined;
  const providerType = selectedPreset?.type ?? "openai_compat";
  const isLocalProvider = selectedPreset?.group === PROVIDER_PRESET_GROUP.local;
  const selectedModel = form ? models.find((model) => model.id === form.model) : null;
  const capabilities = form ? { ...getCapabilities(providerType, form.providerPreset, form.model, form.baseUrl), ...selectedModel?.capabilities } : null;
  const filteredProfiles = profileSearch.trim()
    ? providerProfiles.filter((p) => p.name.toLowerCase().includes(profileSearch.toLowerCase()) || p.providerPreset.toLowerCase().includes(profileSearch.toLowerCase()))
    : providerProfiles;
  // Main selector shows all models (RP surface). Co-Author has its own
  // dedicated modal with tool-capability filtering — no mode flag here.

  return (
    <>
      {confirmClose && <ConfirmCloseModal onCancel={() => setConfirmClose(false)} onConfirm={() => { setConfirmClose(false); setDirty(false); completeClose(closeTarget); }} />}
      {confirmDelete && (
        <DestructiveConfirmModal
          title={t("delete_provider_title")}
          body={<>{t("delete_profile_inline")} <b>{form?.name}</b>? {t("delete_provider_body")}</>}
          confirmLabel={t("delete_btn")}
          onConfirm={() => void confirmDeleteAction()}
          onCancel={() => setConfirmDelete(false)}
        />
      )}

      <MasterDetailModal
        isOpen={true}
        openInDetail={!!recoveryProfile}
        onClose={handleClose}
        title={t("provider_settings_title")}
        subtitle={t("provider_settings_desc")}
        detailTitle={
          activeCategory === "audio"
            ? tts.form
              ? tts.form.name || t("tts_profile_new_title")
              : t("tts_section_title")
            : activeCategory === "stt"
              ? stt.form
                ? stt.form.name || t("stt_profile_new_title")
                : t("stt_section_title")
              : activeCategory === "image"
                ? imageGen.form
                  ? imageGen.form.name || t("image_gen_profile_new_title")
                  : t("image_gen_section_title")
                : form?.name ?? t("provider_settings_title")
        }
        dirty={
          activeCategory === "audio" ? tts.dirty : activeCategory === "stt" ? stt.dirty : activeCategory === "image" ? imageGen.dirty : dirty
        }
        tabs={{
          items: [
            { value: "llm", label: t("providers_category_llm") },
            { value: "audio", label: t("providers_category_audio") },
            { value: "stt", label: t("providers_category_stt") },
            { value: "image", label: t("providers_category_image") },
          ],
          active: activeCategory,
          onChange: (v) => setActiveCategory(v),
        }}
        masterClassName="flex w-[220px] shrink-0 flex-col border-r border-border"
        detailClassName={isMobile ? "p-4" : "p-5"}
        headerClassName={isMobile ? "px-3 py-2.5" : "px-6 pt-5 pb-4"}
        headerActions={providerModalOrigin === "coauthor" ? <button type="button" className="font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-t3 transition-colors hover:text-t1" onClick={() => requestClose("return")}>{t("back")}</button> : undefined}
        masterContent={() =>
          activeCategory === "image" ? (
            <ImageGenSection imageGen={imageGen} />
          ) : activeCategory === "stt" ? (
            <SttSection stt={stt} />
          ) : activeCategory === "audio" ? (
            <TtsSection tts={tts} />
          ) : (
            <ProviderProfileList
              filteredProfiles={filteredProfiles}
              editingId={editingId}
              activeProfileId={activeProviderProfileId}
              profileSearch={profileSearch}
              profiles={providerProfiles}
              onReorder={reorderProviderProfilesAction}
              onProfileSearchChange={setProfileSearch}
              onSelectProfile={(id) => {
                handleSelect(id);
              }}
              onAddProfile={() => {
                void handleAdd();
              }}
            />
          )
        }
        detailContent={
          activeCategory === "image" ? (
            imageGen.form ? (
              <ImageGenProfileEditor imageGen={imageGen} />
            ) : (
              <div className="flex h-full items-center justify-center font-ui text-[calc(var(--ui-fs)-1px)] text-t3">
                {t("image_gen_section_placeholder")}
              </div>
            )
          ) : activeCategory === "stt" ? (
            stt.form ? (
              <SttProfileEditor stt={stt} />
            ) : (
              <div className="flex h-full items-center justify-center font-ui text-[calc(var(--ui-fs)-1px)] text-t3">
                {t("stt_section_placeholder")}
              </div>
            )
          ) : activeCategory === "audio" ? (
            tts.form ? (
              <TtsProfileEditor tts={tts} />
            ) : (
              <div className="flex h-full items-center justify-center font-ui text-[calc(var(--ui-fs)-1px)] text-t3">
                {t("tts_section_placeholder")}
              </div>
            )
          ) : !form ? (
            <div className="flex h-full items-center justify-center font-ui text-[calc(var(--ui-fs)-1px)] text-t3">
              {t("provider_select_profile")}
            </div>
          ) : (
            <>
              {/* ── EDIT HEADER MODE ── */}
              {headerMode === "edit" && (
                <ProviderEditHeader
                  key={form.id}
                  form={form} editingId={editingId} providerProfiles={providerProfiles}
                  updateForm={updateForm} applyPreset={applyPreset}
                  proxies={proxies} defaultProxyId={defaultProxyId}
                  testOk={testOk} testing={testing} onTest={handleTestConnection}
                  onSave={() => void handleSaveHeader()}
                  onCancel={!isNew ? handleCancelEdit : undefined}
                  isNew={isNew}
                  isArmServer={isArmServer}
                  dirty={dirty}
                  saving={headerSaving}
                />
              )}

              {/* ── VIEW HEADER MODE ── */}
              {headerMode === "view" && !isNew && (
                <ProviderViewHeader
                  form={form} isActive={isActive}
                  savedAuthorization={providerProfiles.find((profile) => profile.id === form.id)?.authorization}
                  onEdit={() => { flushLazyAutoSave(); setHeaderMode("edit"); }}
                  onActivate={() => void handleActivate()}
                />
              )}

              {/* ── CONFIG SECTION (only after header saved) ── */}
              {showConfig && (
                <>
                  <ProviderModalModelSelector
                    values={form}
                    options={models}
                    fetching={fetching}
                    fetchError={fetchError}
                    onRefreshOptions={readyForPlan ? handleFetchModels : undefined}
                    favoriteModels={favoriteModelsByProfile[form.id] ?? []}
                    onChange={autoSaveField}
                    onToggleFavoriteModel={(model) => onToggleFavoriteModel(form.id, model)}
                    requiresAuthForModels={!planAuth && (selectedPreset?.requiresAuthForModels ?? false)}
                    localEndpoint={form.baseUrl}
                    localConnectionStatus={isLocalProvider ? (fetching || testing ? "checking" : fetchError || testOk === false ? "offline" : testOk === true ? "online" : "unknown") : undefined}
                  />

                  {form.model.trim() && isOfficialOpenRouterChatRoute({
                    endpoint: form.baseUrl,
                    providerPreset: form.providerPreset,
                    generationMode: form.generationMode,
                    authorization: form.authorization,
                  }) && (
                    <>
                      <OpenRouterRoutePicker
                        routes={openRouterRouteControl.routes}
                        saving={openRouterRouteControl.saving}
                        saveError={openRouterRouteControl.saveError}
                        onSelectRoute={(tag) => void openRouterRouteControl.selectRoute(tag)}
                        className="mb-3"
                      />
                      <OpenRouterCacheSection
                        routes={openRouterRouteControl.routes}
                        saving={openRouterRouteControl.saving}
                        saveError={openRouterRouteControl.saveError}
                        onSaveCache={(patch) => openRouterRouteControl.saveCachePreference(patch)}
                        onSaveWarming={(enabled) => void openRouterRouteControl.saveWarmingIntent(enabled)}
                        className="mb-3"
                      />
                    </>
                  )}

                  {form.model && (
                    <ProviderTestHelloButton
                      className="mt-2 mb-4"
                      testing={testingChat}
                      disabled={!readyForPlan}
                      result={readyForPlan ? chatResult : null}
                      onTest={() => void handleTestChat()}
                      replyWrapperClassName="mt-2"
                      errorWrapperClassName="mt-2"
                    />
                  )}

                  <ProviderCapabilityPanel capabilities={capabilities} />

                  {/* Generation format (LS-2a) + the LS-10 format block (under the
                      switch; always for native-TC KoboldCPP). */}
                  {!planAuth && <ProviderGenerationModePanel form={form} updateForm={autoSaveField} tcTemplateSource={resolveAutoTemplateSource(form.providerPreset)} />}

                  <ProviderBindingPanel
                    form={form}
                    favorites={favoriteModelsByProfile[form.id] ?? []}
                    onTogglePerModelBinding={(v) => autoSaveField("bindPerModel", v)}
                  />

                  {planAuth ? <ProviderPlanTuning values={form} onChange={lazyAutoSaveField} />
                    : <ProviderSamplerPanel values={form} onChange={lazyAutoSaveField} capabilities={capabilities} />}

                  {form.authorization?.authKind !== PROVIDER_AUTH_KIND.chatgptPlan && <ProviderQuotaPanel providerProfileId={form.id} />}
                </>
              )}
            </>
          )
        }
        footer={
          activeCategory === "image" ? (
            <ImageGenFooter imageGen={imageGen} />
          ) : activeCategory === "stt" ? (
            <SttFooter stt={stt} />
          ) : activeCategory === "audio" ? (
            <TtsAudioFooter tts={tts} />
          ) : (
            <div className={cn("shrink-0 border-t border-border", isMobile ? "px-4 pt-3 pb-[calc(env(safe-area-inset-bottom,0px)+0.75rem)]" : "px-6 py-4")}>
            <div className={cn("flex items-center gap-3", isMobile && "flex-wrap")}>
              <div className="flex shrink-0 flex-wrap gap-x-4 gap-y-2">
                <span className="flex cursor-pointer items-center gap-1.5 font-ui text-[calc(var(--ui-fs)-1px)] text-t3 transition-colors hover:text-t1" onClick={() => void handleDuplicate()}>
                  <Icons.Copy /> {t("duplicate")}
                </span>
                {providerProfiles.length > 1 && (
                  <span className="flex cursor-pointer items-center gap-1.5 font-ui text-[calc(var(--ui-fs)-1px)] text-danger/80 transition-colors hover:text-danger" onClick={handleDelete}>
                    <Icons.Trash /> {t("delete")}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2 font-ui text-[calc(var(--ui-fs)-2px)] text-t3 transition-opacity duration-300" style={{ opacity: autoSaveFlash ? 1 : 0 }}>
                <Icons.Floppy /> {t("autosaving")}
              </div>
              <div
                data-testid="default-proxy-control"
                className={cn("ml-auto flex min-w-0 items-center gap-2", isMobile ? "order-3 w-full" : "flex-1")}
              >
                <label className="shrink-0 font-ui text-[calc(var(--ui-fs)-2px)] text-t3">{t("default_proxy")}</label>
                <DropdownSelect
                  value={defaultProxyId ?? ""}
                  placeholder={t("proxy_direct")}
                  defaultOption={t("proxy_direct")}
                  options={proxies.map((proxy) => ({ id: proxy.id, label: proxy.name, detail: proxy.url }))}
                  onChange={(id) => void onSetDefaultProxy(id || null)}
                  // MUI W7: on mobile this select sits on the footer's bottom
                  // row (~45px above the screen edge) — open upward, same as
                  // the TTS/STT footer selects.
                  side="top"
                  className="min-w-0 flex-1"
                />
              </div>
            </div>
          </div>
          )
        }
      />
    </>
  );
}
