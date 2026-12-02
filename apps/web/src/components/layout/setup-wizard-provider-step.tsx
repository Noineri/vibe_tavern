import { useState, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { CHATGPT_PLAN_PRESET, PROVIDER_AUTH_KIND } from "@vibe-tavern/domain";
import { toast } from "sonner";
import { fetchDraftPlanModels } from "../../api/provider-api.js";
import type { ProviderModelOption } from "../../api/types.js";
import { useT } from "../../i18n/context.js";
import { useIsMobile } from "../../hooks/use-mobile.js";
import { useProviderOAuthStatus } from "../../hooks/use-provider-oauth.js";
import { useProviderProfiles } from "../../hooks/use-provider-profiles.js";
import { cn } from "../../lib/cn.js";
import { lblCls } from "../../lib/field-tokens.js";
import { providerPlanReadinessText, resolveProviderPlanSource } from "../../lib/provider-plan-presentation.js";
import { useBootstrapStore } from "../../stores/api-actions/bootstrap-actions.js";
import { activateProviderProfileAction } from "../../stores/api-actions/provider-actions.js";
import { useProviderDataStore } from "../../stores/provider-data-store.js";
import { PROVIDER_PRESETS } from "../../provider-presets.js";
import type { FormState } from "../modals/provider-profile-to-form.js";
import { ProviderForm } from "../settings/provider/ProviderForm.js";
import { ProviderTestHelloButton } from "../settings/provider/ProviderTestHelloButton.js";
import { ProviderModalModelSelector } from "../settings/provider/ProviderModalModelSelector.js";
import { DropdownSelect } from "../shared/DropdownSelect.js";
import { Icons } from "../shared/icons.js";
import { ScrollArea } from "../shared/scroll-area.js";
import { buildWizardFormSeed } from "./setup-wizard-form-seed.js";

// ── Path A, Step 1: Provider setup ──
export function SetupWizardProviderStep({
  onComplete,
  onSkip,
}: {
  onComplete: () => void;
  onSkip: () => void;
}) {
  const { t } = useT();
  const isMobile = useIsMobile();
  const isArmServer = useBootstrapStore((s) => s.data?.isArmServer ?? false);
  const provider = useProviderProfiles();

  // Detect already-existing profile (e.g. created in a previous wizard run or from settings)
  const existingProfile = provider.providerProfiles[0] ?? null;
  const alreadyHasProfile = !!existingProfile;

  const [form, setForm] = useState<FormState>(() => buildWizardFormSeed(existingProfile));
  const plan = form.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan;
  const binding = form.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan ? form.authorization.planBinding : null;
  const overview = useProviderDataStore((state) => state.oauthStatus);
  const source = resolveProviderPlanSource(overview, binding);
  const ready = source?.readiness === "ready";
  const [planModel, setPlanModel] = useState(() => plan ? form.model : "");
  const [planModels, setPlanModels] = useState<ProviderModelOption[] | null>(null);
  const [planFetchError, setPlanFetchError] = useState(false);
  const [fetchingPlanModels, setFetchingPlanModels] = useState(false);
  const planRequest = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const savePending = useRef(false);
  const [planActivationPending, setPlanActivationPending] = useState(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      planRequest.current?.abort();
      planRequest.current = null;
    };
  }, []);

  const [testOk, setTestOk] = useState<boolean | null>(alreadyHasProfile ? true : null);
  const [testing, setTesting] = useState(false);
  const [testingChat, setTestingChat] = useState(false);
  const [chatResult, setChatResult] = useState<{ reply?: string; error?: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [models, setModels] = useState<Array<{ id: string; label: string; contextLength?: number }>>([]);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [showEdit, setShowEdit] = useState(false);

  // If profile already exists → collapsed view by default
  const [collapsed, setCollapsed] = useState(alreadyHasProfile);

  useProviderOAuthStatus(plan && collapsed);

  const resetPlanPicker = useCallback(() => {
    planRequest.current?.abort();
    planRequest.current = null;
    setPlanModels(null);
    setPlanModel("");
    setPlanFetchError(false);
    setFetchingPlanModels(false);
    setTestOk(null);
  }, []);

  const updateForm = useCallback(<K extends keyof FormState>(k: K, v: FormState[K]) => {
    if (savePending.current) return;
    if (k === "authorization" || k === "providerPreset") resetPlanPicker();
    setForm((prev) => ({
      ...prev, [k]: v,
      ...(k === "providerPreset" && v !== CHATGPT_PLAN_PRESET && { authorization: undefined }),
    }));
  }, [resetPlanPicker]);

  const applyPreset = useCallback((presetId: string) => {
    if (savePending.current) return;
    const preset = PROVIDER_PRESETS.find((f) => f.id === presetId);
    if (!preset) return;
    if (presetId !== CHATGPT_PLAN_PRESET) resetPlanPicker();
    setForm((prev) => ({
      ...prev, providerPreset: presetId, baseUrl: preset.baseUrl,
      ...(preset.defaultMaxTokens != null ? { maxTokens: preset.defaultMaxTokens } : {}),
      ...(presetId !== CHATGPT_PLAN_PRESET && { authorization: undefined }),
    }));
  }, [resetPlanPicker]);

  async function loadPlanOptions() {
    if (!plan || !binding || planRequest.current || savePending.current
      || resolveProviderPlanSource(useProviderDataStore.getState().oauthStatus, binding)?.readiness !== "ready") return;
    const request = new AbortController();
    planRequest.current = request;
    setFetchingPlanModels(true);
    setPlanFetchError(false);
    try {
      const options = await fetchDraftPlanModels(binding, request.signal);
      if (planRequest.current !== request) return;
      setPlanModels(options);
      setPlanModel((selected) => options.some(({ id }) => id === selected) ? selected : "");
    } catch {
      if (planRequest.current === request) setPlanFetchError(true);
    } finally {
      if (planRequest.current === request) {
        planRequest.current = null;
        setFetchingPlanModels(false);
      }
    }
  }

  async function fetchModelsFor() {
    if (plan) return [];
    setFetchingModels(true);
    try {
      const pid = existingProfile?.id ?? form.id;
      let fetched: Array<{ id: string; label: string; contextLength?: number }>;
      if (pid) {
        fetched = await provider.handleFetchModelsForProfile(pid);
      } else {
        const preset = PROVIDER_PRESETS.find((f) => f.id === form.providerPreset);
        fetched = await provider.handleFetchModelsByEndpoint(form.baseUrl, form.apiKey.trim() || undefined, false, preset?.type);
      }
      setModels(fetched);
      if (fetched.length && !form.model) updateForm("model", fetched[0].id);
      return fetched;
    } catch { return []; } finally { setFetchingModels(false); }
  }

  // Auto-fetch models when we detect an existing profile on mount
  useEffect(() => {
    if (alreadyHasProfile && existingProfile && !plan) {
      void fetchModelsFor();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleTest() {
    if (plan) return;
    setTesting(true);
    setTestOk(null);
    try {
      const pid = existingProfile?.id ?? form.id;
      let probe: { success: boolean };
      if (pid) {
        probe = await provider.handleTestProfileConnection(pid);
      } else {
        if (!form.baseUrl) return;
        probe = await provider.handleTestDraftConnection(form.baseUrl, form.apiKey);
      }
      setTestOk(probe.success);
      if (probe.success) await fetchModelsFor();
    } catch { setTestOk(false); }
    finally { setTesting(false); }
  }

  async function handleTestChat() {
    if (plan && (!collapsed || !ready || !form.id || !form.model)) return;
    setTestingChat(true);
    setChatResult(null);
    try {
      const pid = existingProfile?.id ?? form.id;
      if (pid) {
        const result = await provider.handleTestChat(pid, "", "", form.model.trim());
        setChatResult(result);
      } else {
        const preset = PROVIDER_PRESETS.find((f) => f.id === form.providerPreset);
        const result = await provider.handleTestChat(null, form.baseUrl.trim(), form.apiKey.trim(), form.model.trim(), preset?.type);
        setChatResult(result);
      }
    } catch (e) {
      setChatResult({ error: e instanceof Error ? e.message : "Failed" });
    } finally { setTestingChat(false); }
  }

  async function handleSave() {
    if (savePending.current || !canContinue) return;
    if (plan && resolveProviderPlanSource(useProviderDataStore.getState().oauthStatus, binding)?.readiness !== "ready") return;
    savePending.current = true;
    setSaving(true);
    try {
      const saved = await provider.handleSaveProviderProfileFromForm(plan ? { ...form, model: planModel } : form, true);
      if (!saved || !mounted.current) return;
      setForm((prev) => ({ ...prev, id: saved.id, hasStoredApiKey: saved.hasStoredApiKey ?? !plan, model: plan ? planModel : prev.model }));
      if (plan && !showEdit && (!form.id || planActivationPending)) {
        setPlanActivationPending(true);
        await activateProviderProfileAction(saved.id);
        if (!mounted.current) return;
        setPlanActivationPending(false);
      }
      toast.success(t("provider_saved"));
      setCollapsed(true);
      // Editing an existing connection returns to the saved card.
      if (showEdit) setShowEdit(false);
      else onComplete();
    } catch {
      toast.error(t(plan ? "provider_activate_failed" : "save_failed"));
    } finally {
      savePending.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  const presetLabel = PROVIDER_PRESETS.find((f) => f.id === form.providerPreset)?.label ?? form.providerPreset;

  // ── Collapsed view (saved profile card + test + models) ──
  // Step bodies ride the shared thin ScrollArea lane (CNR-8g); the wizard
  // panel's max-h cap stays outside the scroller and each step's nav buttons
  // stay inside the scrolling body (they always scrolled with it), so only
  // the chrome changes. Padding + column gap move onto the content element
  // so they scroll with the body exactly as before (the 8c–8f rule).
  const canContinue = plan ? ready && !!planModel && !fetchingPlanModels : testOk === true && !!form.model;
  if (collapsed) {
    return (
      <ScrollArea scrollbarSize="thin" className="flex-1" contentClassName={cn("flex flex-col gap-4", isMobile ? "px-4 pb-4" : "px-7 pb-7")}>
        <div className="flex flex-col items-stretch gap-3 rounded-lg border border-border2 bg-s2 p-3 sm:flex-row sm:items-start sm:justify-between sm:p-4">
          <div className="min-w-0">
            <div className="mb-1 truncate font-ui text-[calc(var(--ui-fs)+2px)] font-semibold text-t1">{form.name}</div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-ui text-[calc(var(--ui-fs)-1px)] text-t3 sm:flex-nowrap">
              {presetLabel && <span>{presetLabel}</span>}
              {presetLabel && <span className="h-1 w-1 rounded-full bg-t4" />}
              {plan ? <span className="min-w-0 [overflow-wrap:anywhere]" role="status">
                {t("provider_plan_chatgpt")} · {source?.displayLabel ? `${source.displayLabel} · ` : ""}{providerPlanReadinessText(t, source?.readiness)}
              </span> : <span className="flex items-center gap-1.5 text-success">
                <Icons.Check />
                {t("api_key_saved")}
              </span>}
            </div>
            <button type="button" className="mt-3 flex items-center gap-1.5 font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-t2 transition-colors hover:text-accent" onClick={() => { setShowEdit(true); setTestOk(null); setCollapsed(false); }}>
              <span className="text-[calc(var(--ui-fs)-3px)]"><Icons.Edit /></span>
              {t("wizard_edit_provider")}
            </button>
          </div>
          {!plan && <button type="button" className="min-h-11 w-full rounded-md border border-accent bg-accent-dim px-4 font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-accent-t transition-colors hover:bg-accent hover:text-on-accent disabled:cursor-not-allowed disabled:opacity-50 sm:h-[34px] sm:min-h-0 sm:w-auto" disabled>
            ✓ {t("provider_active")}
          </button>}
        </div>

        {(!plan || (ready && !!form.model)) && <div className="my-2 rounded-lg border border-border bg-surface p-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:gap-3">
            <ProviderTestHelloButton
              testing={testingChat}
              result={chatResult}
              onTest={() => void handleTestChat()}
              buttonClassName="min-h-11 rounded-md border border-border bg-s2 px-4 py-2 font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-t2 transition-colors hover:border-border2 hover:text-t1 disabled:opacity-50 sm:min-h-0 sm:py-1.5"
              replyRenderer={(reply) => <div className="mt-3 rounded-md bg-s2 p-3 font-ui text-[calc(var(--ui-fs)-2px)] leading-relaxed text-t2">{reply}</div>}
              errorRenderer={(error) => <div className="mt-3 rounded-md bg-danger-dim p-3 font-ui text-[calc(var(--ui-fs)-2px)] leading-relaxed text-danger-text">{error}</div>}
            />
          </div>
        </div>}

        {!plan && models.length > 0 && (
          <ProviderModalModelSelector
            values={form}
            options={models}
            fetching={fetchingModels}
            fetchError={null}
            favoriteModels={[]}
            onChange={updateForm}
            onRefreshOptions={handleTest}
            onToggleFavoriteModel={async () => {}}
            requiresAuthForModels={true}
          />
        )}

        <div className="flex items-center justify-end pt-2">
          <button
            type="button"
            className="cursor-pointer rounded-lg border-0 bg-accent px-[22px] py-2.5 font-ui text-[var(--ui-fs)] font-semibold text-on-accent transition-all"
            onClick={onComplete}
          >
            {t("next")}
          </button>
        </div>
      </ScrollArea>
    );
  }

  // ── Edit / create mode (full form) ──

  return (
    <ScrollArea scrollbarSize="thin" className="flex-1" contentClassName={cn("flex flex-col gap-3", isMobile ? "px-4 pb-4" : "px-7 pb-6")}>
      <fieldset disabled={saving} className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
      <ProviderForm
        form={form}
        editingId={form.id || null}
        providerProfiles={provider.providerProfiles}
        updateForm={updateForm}
        applyPreset={applyPreset}
        testOk={testOk}
        testing={testing}
        testingChat={testingChat}
        chatResult={chatResult}
        onTest={handleTest}
        onTestChat={handleTestChat}
        hideConnectionFields={testOk === true && !showEdit}
        hideTestChat={showEdit}
        isArmServer={isArmServer}
      />
      {plan && (
        <div className="flex min-w-0 flex-col gap-2">
          <div className="min-w-0">
            <label className={lblCls}>{t("selected_model_label")}</label>
            <DropdownSelect
              value={planModel}
              options={planModels ?? (planModel ? [{ id: planModel, label: planModel }] : [])}
              onChange={setPlanModel}
              placeholder={t("select_model")}
              disabled={!ready || fetchingPlanModels || !planModels?.length}
            />
          </div>
          <button type="button"
            className="min-h-11 min-w-0 max-w-full self-start cursor-pointer rounded-md border border-border bg-s2 px-4 py-2 text-left font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-t2 transition-colors hover:border-border2 hover:text-t1 disabled:opacity-50"
            onClick={() => void loadPlanOptions()} disabled={!ready || fetchingPlanModels}>
            {fetchingPlanModels ? t("provider_plan_loading") : t("refresh_models")}
          </button>
          {planFetchError && <p role="alert" className="text-[calc(var(--ui-fs)-2px)] text-danger-text">{t("failed_to_fetch_models")}</p>}
          {!planFetchError && planModels?.length === 0 && <p role="status" className="text-[calc(var(--ui-fs)-2px)] text-t3">{t("no_models_found")}</p>}
        </div>
      )}
      {!plan && testOk === true && !showEdit && (
        <div className="flex items-center gap-3 rounded-lg border border-success/20 bg-success/5 px-3 py-2">
          <span className="inline-flex items-center gap-1.5 font-ui text-[calc(var(--ui-fs)-2px)] text-success">
            <Icons.Check />
            {t("connection_successful")}
          </span>
          <button type="button" className="ml-auto font-ui text-[calc(var(--ui-fs)-3px)] font-medium text-t3 transition-colors hover:text-accent" onClick={() => { setTestOk(null); }}>
            {t("wizard_edit_provider")}
          </button>
        </div>
      )}
      {!plan && !showEdit && !testOk && form.apiKey && form.baseUrl && (
        <button
          type="button"
          className={cn(
            "h-[38px] cursor-pointer rounded-lg border px-5 font-ui text-[var(--ui-fs)] font-semibold transition-all",
            testing
              ? "cursor-default border-border bg-s2 text-t3"
              : "border-border bg-s2 text-t2 hover:border-accent hover:text-t1",
          )}
          disabled={testing}
          onClick={() => void handleTest()}
        >
          {testing ? t("testing") : t("test_connection")}
        </button>
      )}
      {!plan && testOk && !showEdit && (
        <ProviderModalModelSelector
          values={form}
          options={models}
          fetching={fetchingModels}
          fetchError={null}
          favoriteModels={[]}
          onChange={updateForm}
          onRefreshOptions={handleTest}
          onToggleFavoriteModel={async () => {}}
          requiresAuthForModels={true}
        />
      )}
      </fieldset>
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 pt-2">
        <button
          type="button"
          className="cursor-pointer rounded-lg border-0 bg-transparent px-3 py-2.5 font-ui text-[var(--ui-fs)] font-semibold text-t2 transition-all hover:text-t1"
          onClick={showEdit ? () => {
            resetPlanPicker();
            if (existingProfile) {
              const saved = buildWizardFormSeed(existingProfile);
              setForm(saved);
              if (saved.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan) setPlanModel(saved.model);
            }
            setCollapsed(true);
            setShowEdit(false);
          } : onSkip}
          disabled={saving}
        >
          {showEdit ? t("back") : t("skip")}
        </button>
        <button
          type="button"
          className="cursor-pointer rounded-lg border-0 bg-accent px-[22px] py-2.5 font-ui text-[var(--ui-fs)] font-semibold text-on-accent transition-all disabled:cursor-default disabled:opacity-40"
          disabled={!canContinue || saving}
          onClick={() => void handleSave()}
        >
          {saving ? t("saving") : showEdit ? t("save") : t("next")}
        </button>
      </div>
    </ScrollArea>
  );
}
