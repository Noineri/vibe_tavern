import React from 'react';
import { canUseChatgptPlanAuth, PROVIDER_AUTH_KIND } from "@vibe-tavern/domain";
import { ProviderOAuthConnection } from "./provider-oauth-connection.js";
import { useT } from '../../../i18n/context.js';
import type { ProviderProfileRecord } from "../../../api/types.js";
import { PROVIDER_PRESETS, getPresetGroup, getVisibleProviderPresets, getVisiblePresetGroups } from '../../../provider-presets.js';
import type { FormState } from '../../modals/ProviderModal.js';
import { Icons } from '../../shared/icons.js';
import { ProviderTestHelloButton } from './ProviderTestHelloButton.js';
import { cn } from '../../../lib/cn.js';
import { Toggle } from '../../shared/Toggle.js';
import { SegmentedControl } from '../../shared/SegmentedControl.js';
import { DropdownSelect } from '../../shared/DropdownSelect.js';
import { lblCls } from '../../../lib/field-tokens.js';
import { TextInput } from '../../shared/text-input.js';

interface ProviderFormProps {
  form: FormState;
  editingId: string | null;
  providerProfiles: ProviderProfileRecord[];
  updateForm: <K extends keyof FormState>(k: K, v: FormState[K]) => void;
  applyPreset: (presetId: string) => void;
  testOk: boolean | null;
  testing: boolean;
  testingChat: boolean;
  chatResult: { reply?: string; error?: string } | null;
  onTest: () => void;
  onTestChat: () => void;
  /** Hide endpoint, API key, stream toggle, and test card (wizard compact mode after successful connection) */
  hideConnectionFields?: boolean;
  /** Hide model-dependent test chat button (wizard provider edit mode) */
  hideTestChat?: boolean;
  /** Runtime architecture flag used by the shared preset visibility policy. Mirrors ProviderEditHeader. */
  isArmServer: boolean;
}

/** GOVERNING RULE (owner 2026-09-04): provider settings are TWO-LEVEL
 *  everywhere — see the comment on ProviderEditHeader for the full rule.
 *  This wizard form is INTENTIONALLY exempt (owner 2026-09-04): the
 *  first-run flow deliberately keeps the model step and the model-gated
 *  test chat inside the form. Do NOT "fix" it. */
export function ProviderForm({
  form,
  editingId,
  providerProfiles,
  updateForm,
  applyPreset,
  testOk,
  testing,
  testingChat,
  chatResult,
  onTest,
  onTestChat,
  hideConnectionFields,
  hideTestChat,
  isArmServer,
}: ProviderFormProps) {
  const { t } = useT();
  const authKind = form.authorization?.authKind ?? PROVIDER_AUTH_KIND.apiKey;
  const plan = authKind === PROVIDER_AUTH_KIND.chatgptPlan;
  const binding = form.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan ? form.authorization.planBinding : null;
  const visiblePresets = getVisibleProviderPresets(isArmServer);
  const visiblePresetGroups = getVisiblePresetGroups(isArmServer);
  const presetGroup = getPresetGroup(form.providerPreset);
  const visiblePresetGroup = presetGroup && visiblePresetGroups.some((g) => g.id === presetGroup) ? presetGroup : null;
  const filteredPresets = visiblePresetGroup
    ? visiblePresets.filter((f) => f.group === visiblePresetGroup)
    : visiblePresets;
  const presetEndpoint = form.providerPreset
    ? PROVIDER_PRESETS.find((f) => f.id === form.providerPreset)?.baseUrl ?? ''
    : '';

  const duplicateNameWarning =
    form.name &&
    providerProfiles.some(
      (p) =>
        p.id !== editingId &&
        p.name.trim().toLowerCase() === form.name.trim().toLowerCase()
    );

  return (
    <>
      {/* Row 1: profile name + provider preset */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="mb-3">
          <label className={lblCls}>{t("profile_name")}</label>
          <TextInput
            value={form.name}
            onChange={(e) => updateForm('name', e.target.value)}
            placeholder={t("profile_name_placeholder")}
          />
          {duplicateNameWarning && (
            <div className="mt-1 flex items-center gap-1 text-[calc(var(--ui-fs)-3px)] text-warning">
              <span className="[&_svg]:h-[12px] [&_svg]:w-[12px]"><Icons.Alert /></span>
              {t("profile_name_exists")}
            </div>
          )}
        </div>
        <div className="mb-3">
          <label className={lblCls}>{t("provider_preset_label")}</label>
          <SegmentedControl
            value={visiblePresetGroup ?? ''}
            options={[
              ...visiblePresetGroups.map((g) => ({ value: g.id, label: g.label })),
              { value: '', label: t("custom") },
            ]}
            onChange={(g) => {
              if (!g) {
                updateForm('providerPreset', '');
              } else {
                const first = visiblePresets.find((f) => f.group === g);
                if (first) applyPreset(first.id);
              }
            }}
            mobileFill
          />
        </div>
      </div>

      {/* Row 2: API format + preset endpoint */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="mb-3">
          <label className={lblCls}>{t("api_format_label")}</label>
          <DropdownSelect
            value={form.providerPreset || ''}
            options={visiblePresetGroup ? filteredPresets.map((f) => ({ id: f.id, label: f.label })) : []}
            placeholder={t("custom")}
            disabled={!visiblePresetGroup}
            onChange={(val) => {
              if (val) applyPreset(val);
            }}
          />
        </div>
        {!plan && <div className="mb-3">
          <label className={lblCls}>{t("preset_endpoint_label")}</label>
          <TextInput value={presetEndpoint || t("custom")} readOnly />
        </div>}
      </div>

      {canUseChatgptPlanAuth(form.providerPreset) && (
        <ProviderOAuthConnection
          scope={JSON.stringify(["first-run", form.id, form.providerPreset])}
          authKind={authKind}
          binding={binding}
          onAuthKindChange={(kind) => updateForm("authorization", kind === PROVIDER_AUTH_KIND.chatgptPlan
            ? { authKind: kind, planBinding: null } : { authKind: kind })}
          onBindingChange={(planBinding) => updateForm("authorization", { authKind: PROVIDER_AUTH_KIND.chatgptPlan, planBinding })}
        />
      )}
      {plan && <p className="font-ui text-[calc(var(--ui-fs)-2px)] text-t3">{t("provider_plan_chatgpt")} · {t("coauthor.provider.transport_responses")}</p>}

      {!plan && !hideConnectionFields && (<>
      {/* Custom endpoint */}
      <div className="mb-3">
        <label className={lblCls}>{t("custom_endpoint_label")}</label>
        <TextInput
          value={form.baseUrl}
          onChange={(e) => updateForm('baseUrl', e.target.value)}
          placeholder="https://api.openai.com/v1"
        />
      </div>

      {/* Stream toggle card */}
      <div className="my-3 rounded-lg border border-border2 bg-s2 px-4 py-2.5">
        <div className="flex items-center gap-3">
          <Toggle checked={form.streamResponse !== false} onChange={(v) => updateForm('streamResponse', v as FormState['streamResponse'])} className="!mb-0 !inline-flex" />
          <div>
            <div className="font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-t1">
              {t("stream_response")}
            </div>
            <div className="mt-0.5 text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t3">
              {t("stream_response_hint")}
            </div>
          </div>
        </div>
      </div>

      {/* API key */}
      <div className="mb-3">
        <label className={lblCls}>{t("api_key_label")}</label>
        <TextInput
          type="password"
          mono
          value={form.apiKey}
          onChange={(e) => updateForm('apiKey', e.target.value)}
          placeholder={form.hasStoredApiKey ? t("api_key_stored") : t("api_key_placeholder")}
        />
      </div>

      {/* Test connection card */}
      <div className="my-3 rounded-lg border border-border bg-surface p-3.5">
        {!form.apiKey && !form.hasStoredApiKey ? (
          <div className="flex items-center gap-2 font-ui text-[calc(var(--ui-fs)-1px)] text-t3">
            <span className="h-2 w-2 rounded-full bg-t4" />
            {t("no_connection_enter_key")}
          </div>
        ) : !form.model ? (
          <div className="flex items-center gap-2 font-ui text-[calc(var(--ui-fs)-1px)] text-t3">
            <span className="h-2 w-2 rounded-full bg-t4" />
            {t("no_model_selected_begin")}
          </div>
        ) : (
          <div>
            <div className="flex flex-col gap-2 sm:flex-row sm:gap-3">
              <button type="button"
                className={cn(
                  'min-h-11 rounded-md border px-4 py-2 font-ui text-[calc(var(--ui-fs)-1px)] font-medium transition-colors sm:min-h-0 sm:py-1.5',
                  testOk === true
                    ? 'border-success/30 bg-success/10 text-success'
                    : testOk === false
                      ? 'border-danger/30 bg-danger/10 text-danger'
                      : 'border-border bg-s2 text-t2 hover:border-border2 hover:text-t1'
                )}
                onClick={() => void onTest()}
                disabled={testing}
              >
                {testing ? t("testing") : t("test_connection")}
              </button>
              {!hideTestChat && (
                <ProviderTestHelloButton
                  testing={testingChat}
                  result={chatResult}
                  onTest={() => void onTestChat()}
                  buttonClassName="min-h-11 rounded-md border border-border bg-s2 px-4 py-2 font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-t2 transition-colors hover:border-border2 hover:text-t1 disabled:opacity-50 sm:min-h-0 sm:py-1.5"
                  resultContainerClassName="mt-3"
                  replyClassName="inline-flex max-w-full items-center gap-1.5 break-words rounded bg-success/10 px-2.5 py-1 font-ui text-[calc(var(--ui-fs)-2px)] italic text-success"
                  errorClassName="inline-flex max-w-full items-center gap-1.5 break-words rounded bg-danger/10 px-2.5 py-1 font-ui text-[calc(var(--ui-fs)-2px)] text-danger"
                />
              )}
            </div>
            {testOk === true && (
              <div className="mt-3">
                <span className="inline-flex items-center gap-1.5 rounded bg-success/10 px-2.5 py-1 font-ui text-[calc(var(--ui-fs)-2px)] text-success">
                  <Icons.Check />
                  {t("connection_successful")}
                </span>
              </div>
            )}
            {testOk === false && (
              <div className="mt-3">
                <span className="inline-flex items-center gap-1.5 rounded bg-danger/10 px-2.5 py-1 font-ui text-[calc(var(--ui-fs)-2px)] text-danger">
                  <Icons.Close />
                  {t("connection_failed")}
                </span>
              </div>
            )}
          </div>
        )}
      </div>
      </>)}
    </>
  );
}
