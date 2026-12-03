import { canUseChatgptPlanAuth, PROVIDER_AUTH_KIND } from "@vibe-tavern/domain";
import type { ProviderProfileRecord, ProxyRecord } from "../../../api/types.js";
import { ProviderOAuthConnection } from "./provider-oauth-connection.js";
import { useT } from '../../../i18n/context.js';
import { PROVIDER_PRESETS, getPresetGroup, getVisiblePresetGroups, getVisibleProviderPresets } from '../../../provider-presets.js';
import type { FormState } from '../../modals/ProviderModal.js';
import { Icons } from '../../shared/icons.js';
import { cn } from '../../../lib/cn.js';
import { SegmentedControl } from '../../shared/SegmentedControl.js';
import { DropdownSelect } from '../../shared/DropdownSelect.js';
import { SaveButton } from '../../shared/SaveBar.js';
import { lblCls } from '../../../lib/field-tokens.js';
import { TextInput } from '../../shared/text-input.js';
import { DIRECT_PROXY_SELECTION, INHERIT_PROXY_SELECTION, proxyPolicyFromSelection, resolvedGlobalProxyLabel, selectionFromProxyPolicy } from '../../../lib/provider-proxy-policy.js';

/** GOVERNING RULE (owner 2026-09-04): provider settings are TWO-LEVEL
 *  everywhere. Level 1 = connection card — a shared component (or clone
 *  family) whose ONLY allowed elements: provider preset, endpoint OR
 *  browser-model download, API key (+ auto-key hint), key-validity check
 *  (probe), local-backend setup reference. The MODEL element is FORBIDDEN
 *  here — model and tuning live in the level-2 outer profile settings.
 *  This is the LLM member of the connection-card family
 *  (ProviderEditHeader · TtsProviderForm · SttProviderForm); it CONFORMS:
 *  the model selector renders only in the post-save config section
 *  (showConfig in ProviderModal). P11 shares the mechanically identical
 *  STT/TTS leaves; this header keeps its LLM-specific composition (preset,
 *  proxy routing, and save controls) because those elements differ. */
interface ProviderEditHeaderProps {
  form: FormState;
  editingId: string | null;
  providerProfiles: ProviderProfileRecord[];
  updateForm: <K extends keyof FormState>(k: K, v: FormState[K]) => void;
  applyPreset: (presetId: string) => void;
  proxies: ProxyRecord[];
  defaultProxyId: string | null;
  testOk: boolean | null;
  testing: boolean;
  onTest: () => void;
  onSave: () => void;
  onCancel?: () => void;
  isNew: boolean;
  isArmServer: boolean;
  dirty: boolean;
  saving: boolean;
}

export function ProviderEditHeader({
  form, editingId, providerProfiles, updateForm, applyPreset, proxies, defaultProxyId,
  testOk, testing, onTest, onSave, onCancel, isNew, isArmServer, dirty, saving,
}: ProviderEditHeaderProps) {
  const { t } = useT();
  const presetGroup = getPresetGroup(form.providerPreset);
  const visiblePresetGroups = getVisiblePresetGroups(isArmServer);
  const visiblePresets = getVisibleProviderPresets(isArmServer);
  const visiblePresetGroup = presetGroup && visiblePresetGroups.some((g) => g.id === presetGroup) ? presetGroup : null;
  const filteredPresets = visiblePresetGroup
    ? visiblePresets.filter((f) => f.group === visiblePresetGroup)
    : visiblePresets;
  const selectedPreset = form.providerPreset
    ? PROVIDER_PRESETS.find((f) => f.id === form.providerPreset)
    : undefined;
  const presetEndpoint = selectedPreset?.baseUrl ?? '';
  const hidesApiKey = selectedPreset?.noApiKey === true;
  const authorization = form.authorization;
  const authKind = authorization?.authKind ?? PROVIDER_AUTH_KIND.apiKey;
  const plan = authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan;
  const binding = plan ? authorization.planBinding : null;

  const duplicateNameWarning =
    form.name &&
    providerProfiles.some(
      (p) =>
        p.id !== editingId &&
        p.name.trim().toLowerCase() === form.name.trim().toLowerCase()
    );

  return (
    <div className="mb-5 border-b border-border2 pb-5">
      <div className="mb-4 flex items-center gap-2 font-ui text-[calc(var(--ui-fs)+1px)] font-semibold text-t1">
        <Icons.Edit />
        {t("provider_connection_settings")}
      </div>

      {/* Row 1: profile name + preset group */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="mb-4">
          <label className={lblCls}>{t("profile_name")}</label>
          <TextInput value={form.name} onChange={(e) => updateForm('name', e.target.value)} placeholder={t("profile_name_placeholder")} />
          {duplicateNameWarning && (
            <div className="mt-1 flex items-center gap-1 text-[calc(var(--ui-fs)-3px)] text-warning">
              <span className="[&_svg]:h-[12px] [&_svg]:w-[12px]"><Icons.Alert /></span>
              {t("profile_name_exists")}
            </div>
          )}
        </div>
        <div className="mb-4">
          <label className={lblCls}>{t("provider_preset_label")}</label>
          <SegmentedControl
            value={visiblePresetGroup ?? ''}
            options={[
              ...visiblePresetGroups.map((g) => ({ value: g.id, label: g.label })),
              { value: '', label: t("custom") },
            ]}
            onChange={(g) => { if (!g) { updateForm('providerPreset', ''); } else { const first = visiblePresets.find((f) => f.group === g); if (first) applyPreset(first.id); } }}
            disabled={plan || saving}
            mobileFill
          />
        </div>
      </div>

      {/* Row 2: API format + preset endpoint */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="mb-4">
          <label className={lblCls}>{t("api_format_label")}</label>
          <DropdownSelect
            value={form.providerPreset || ''}
            options={visiblePresetGroup ? filteredPresets.map((f) => ({ id: f.id, label: f.label })) : []}
            placeholder={t("custom")}
            disabled={!visiblePresetGroup || plan || saving}
            onChange={(val) => { if (val) applyPreset(val); }}
          />
        </div>
        {!plan && (
          <div className="mb-4">
            <label className={lblCls}>{t("preset_endpoint_label")}</label>
            <TextInput type="text" value={presetEndpoint || t("custom")} readOnly />
          </div>
        )}
      </div>

      {canUseChatgptPlanAuth(form.providerPreset) && (
        <div className="mb-4">
          <ProviderOAuthConnection
            settingsAppearance
            scope={JSON.stringify([form.id, form.providerPreset])}
            authKind={authKind}
            binding={binding}
            onAuthKindChange={(kind) => updateForm("authorization", kind === PROVIDER_AUTH_KIND.chatgptPlan
              ? { authKind: kind, planBinding: null }
              : { authKind: kind })}
            onBindingChange={(planBinding) => updateForm("authorization", { authKind: PROVIDER_AUTH_KIND.chatgptPlan, planBinding })}
          />
        </div>
      )}

      {plan ? (
        <p className="mb-4 font-ui text-[calc(var(--ui-fs)-2px)] text-t3">{t("provider_plan_chatgpt")} · {t("coauthor.provider.transport_responses")}</p>
      ) : (
        <>
          <div className="mb-4">
            <label className={lblCls}>{t("custom_endpoint_label")}</label>
            <TextInput type="text" value={form.baseUrl} onChange={(e) => updateForm('baseUrl', e.target.value)} placeholder="https://api.openai.com/v1" />
          </div>
          {hidesApiKey ? (
            <div className="mb-4 rounded-md border border-border2 bg-s2 px-3 py-2 font-ui text-[calc(var(--ui-fs)-2px)] text-t3">{t("api_key_not_required")}</div>
          ) : (
            <div className="mb-4">
              <label className={lblCls}>{t("api_key_label")}</label>
              <TextInput type="password" mono value={form.apiKey} onChange={(e) => updateForm('apiKey', e.target.value)} placeholder={form.hasStoredApiKey ? t("api_key_stored") : t("api_key_placeholder")} />
            </div>
          )}
        </>
      )}

      {/* Proxy policy */}
      <div className="mb-4">
        <label className={lblCls}>{t("provider_proxy")}</label>
        <DropdownSelect
          value={selectionFromProxyPolicy({ proxyMode: form.proxyMode ?? "inherit", proxyId: form.proxyId ?? null })}
          options={[
            { id: INHERIT_PROXY_SELECTION, label: t("proxy_use_global"), detail: resolvedGlobalProxyLabel(proxies, defaultProxyId, t("proxy_direct")) },
            { id: DIRECT_PROXY_SELECTION, label: t("proxy_direct") },
            ...proxies.map((proxy) => ({ id: proxy.id, label: proxy.name, detail: proxy.url })),
          ]}
          onChange={(selection) => {
            const policy = proxyPolicyFromSelection(selection);
            updateForm("proxyMode", policy.proxyMode);
            updateForm("proxyId", policy.proxyId);
          }}
        />
      </div>

      {/* Test connection + Save */}
      <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
        {(!plan || (!isNew && !dirty)) && (
          <button type="button"
            className={cn(
              'flex min-h-11 items-center justify-center gap-2 rounded-md border px-4 py-2 font-ui text-[calc(var(--ui-fs)-1px)] font-medium transition-colors sm:min-h-0',
              testOk === true ? 'border-success/30 bg-success/10 text-success' :
              testOk === false ? 'border-danger/30 bg-danger/10 text-danger' :
              'border-border bg-s2 text-t2 hover:border-border2 hover:text-t1',
            )}
            onClick={() => void onTest()}
            disabled={testing || saving}
          >
            <Icons.trace />
            {testing ? t("testing") : t("test_connection")}
          </button>
        )}
        <div className="flex-1" />
        {!isNew && onCancel && (
          <button type="button" onClick={onCancel} className="min-h-11 rounded-md border border-border bg-transparent px-4 py-2 font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-t2 transition-colors hover:bg-s2 hover:text-t1 sm:min-h-0">
            {t("cancel")}
          </button>
        )}
        <SaveButton
          dirty={dirty}
          saveState={saving ? "saving" : "idle"}
          resetKey={editingId}
          disabled={saving || (plan && !binding)}
          label={t("save_settings_btn")}
          onClick={onSave}
          size="touch"
        />
      </div>
    </div>
  );
}
