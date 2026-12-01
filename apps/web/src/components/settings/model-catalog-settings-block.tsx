import { useEffect, useId, useRef, useState } from "react";
import { MODEL_ORACLE_DEFAULTS, REASONING_EFFORT_FALLBACK_DIRECTION, type ReasoningEffortFallbackDirection } from "@vibe-tavern/domain";
import type { ModelCatalogError } from "@vibe-tavern/api-contracts";
import { useT } from "../../i18n/context.js";
import { lblCls } from "../../lib/field-tokens.js";
import { registerNetworkSettingsBlock, NETWORK_SETTINGS_ORDER } from "../../lib/network-settings-registry.js";
import { patchUiSettingsAction, useBootstrapStore } from "../../stores/api-actions/bootstrap-actions.js";
import { useModelOracleStore, type createModelOracleStore } from "../../stores/model-oracle-store.js";
import { Icons } from "../shared/icons.js";
import { SegmentedControl } from "../shared/SegmentedControl.js";
import { Toggle } from "../shared/Toggle.js";
import { useNetworkDefaultProxy } from "./network-settings-section.js";

const errorKeys = {
  "missing-default-proxy": "model_catalog_error_missing_default_proxy",
  "fetch-failed": "model_catalog_error_fetch_failed",
  "invalid-catalog": "model_catalog_error_invalid_catalog",
  "cache-write-failed": "model_catalog_error_cache_write_failed",
} as const satisfies Record<ModelCatalogError, string>;
const directions = Object.values(REASONING_EFFORT_FALLBACK_DIRECTION);

interface ModelCatalogSettingsBlockProps {
  store?: ReturnType<typeof createModelOracleStore>;
}

export function ModelCatalogSettingsBlock({ store = useModelOracleStore }: ModelCatalogSettingsBlockProps = {}) {
  const { t, locale } = useT();
  const id = useId();
  const defaultProxy = useNetworkDefaultProxy();
  const autoRefresh = useBootstrapStore((state) => state.data?.uiSettings.modelCatalogAutoRefresh ?? MODEL_ORACLE_DEFAULTS.modelCatalogAutoRefresh);
  const useProxy = useBootstrapStore((state) => state.data?.uiSettings.modelCatalogUseProxy ?? MODEL_ORACLE_DEFAULTS.modelCatalogUseProxy);
  const direction = useBootstrapStore((state) => state.data?.uiSettings.reasoningEffortFallbackDirection ?? MODEL_ORACLE_DEFAULTS.reasoningEffortFallbackDirection);
  const status = store((state) => state.status);
  const isReading = store((state) => state.isReading);
  const isRefreshing = store((state) => state.isRefreshing);
  const requestError = store((state) => state.requestError);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const savingRef = useRef(false);
  useEffect(() => store.getState().connect(), [store]);

  const save = async (patch: Parameters<typeof patchUiSettingsAction>[0]) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true); setSaveError(false);
    try { await patchUiSettingsAction(patch); }
    catch { setSaveError(true); }
    finally { savingRef.current = false; setSaving(false); }
  };
  const snapshot = status?.snapshot;
  // A lost HTTP response may leave an old loading notice behind. Retrying
  // catalog I/O is safe: the owned service coalesces any admitted operation.
  const busy = isRefreshing || (status?.loading === true && requestError === null);
  const errorKey = requestError === "status" ? "model_catalog_error_status_request"
    : requestError === "refresh" ? "model_catalog_error_refresh_request"
    : status?.error ? errorKeys[status.error] : null;
  const directionLabels = {
    [REASONING_EFFORT_FALLBACK_DIRECTION.lower]: t("reasoning_effort_fallback_lower"),
    [REASONING_EFFORT_FALLBACK_DIRECTION.higher]: t("reasoning_effort_fallback_higher"),
  } satisfies Record<ReasoningEffortFallbackDirection, string>;

  return <section aria-labelledby={`${id}-title`} className="min-w-0 space-y-4">
    <div>
      <h3 id={`${id}-title`} className="mb-3 font-ui text-[calc(var(--ui-fs)-3px)] font-semibold uppercase tracking-[0.05em] text-t1">{t("model_catalog_title")}</h3>
      <p className="font-ui text-[calc(var(--ui-fs)-2px)] text-t3">{t("model_catalog_description")}</p>
    </div>
    <button type="button" disabled={busy || saving}
      className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-s3 px-2.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-all hover:bg-s2 hover:text-t1 disabled:opacity-50"
      onClick={() => { if (!savingRef.current) void store.getState().refresh(); }}>
      <Icons.download />{t(snapshot ? "model_catalog_refresh" : "model_catalog_load")}
    </button>
    <div role="status" aria-live="polite" className="space-y-1 break-words font-ui text-[calc(var(--ui-fs)-3px)] text-t3">
      {isReading && !status && <p>{t("loading")}</p>}
      {busy && <p>{t("model_catalog_loading")}</p>}
      {snapshot ? <>
        <p><time dateTime={snapshot.lastSuccessAt}>{t("model_catalog_last_success", { date: new Date(snapshot.lastSuccessAt).toLocaleString(locale) })}</time></p>
        <p>{t("model_catalog_model_count", { total: snapshot.modelCount })}</p>
      </> : status && !busy ? <p>{t("model_catalog_no_data")}</p> : null}
      {snapshot && errorKey && <p>{t("model_catalog_retained_snapshot")}</p>}
    </div>
    {errorKey && <p role="alert" className="break-words font-ui text-[calc(var(--ui-fs)-2px)] text-danger">{t(errorKey)}</p>}
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <label htmlFor={`${id}-auto`} className={`${lblCls} !mb-0 cursor-pointer`}>{t("model_catalog_auto_refresh")}</label>
        <p className="mt-1 font-ui text-[calc(var(--ui-fs)-2px)] text-t3">{t("model_catalog_auto_refresh_hint")}</p>
      </div>
      <Toggle id={`${id}-auto`} checked={autoRefresh} disabled={saving} onChange={(checked) => void save({ modelCatalogAutoRefresh: checked })} />
    </div>
    <div className="flex items-start justify-between gap-3">
      <label htmlFor={`${id}-proxy`} className={`${lblCls} !mb-0 min-w-0 cursor-pointer`}>{t("model_catalog_use_proxy")}</label>
      <Toggle id={`${id}-proxy`} checked={useProxy} disabled={saving} onChange={(checked) => void save({ modelCatalogUseProxy: checked })} />
    </div>
    {useProxy && !defaultProxy && errorKey !== "model_catalog_error_missing_default_proxy" && <p className="break-words font-ui text-[calc(var(--ui-fs)-2px)] text-t3">{t("model_catalog_error_missing_default_proxy")}</p>}
    <fieldset className="min-w-0" disabled={saving}>
      <legend className={lblCls}>{t("reasoning_effort_fallback_direction")}</legend>
      <SegmentedControl value={direction} ariaLabel={t("reasoning_effort_fallback_direction")} disabled={saving}
        options={directions.map((value) => ({ value, label: <span className="whitespace-normal">{directionLabels[value]}</span> }))}
        onChange={(value) => void save({ reasoningEffortFallbackDirection: value })} className="max-w-full" dense wrap />
      <p className="mt-1 font-ui text-[calc(var(--ui-fs)-2px)] text-t3">{t("reasoning_effort_fallback_hint")}</p>
    </fieldset>
    {saveError && <p role="alert" className="font-ui text-[calc(var(--ui-fs)-2px)] text-danger">{t("request_failed")}</p>}
  </section>;
}

export function registerModelCatalogSettingsBlock(props: ModelCatalogSettingsBlockProps = {}) {
  return registerNetworkSettingsBlock({ id: "model-catalog", order: NETWORK_SETTINGS_ORDER.modelCatalog, labelKey: "model_catalog_title", render: () => <ModelCatalogSettingsBlock {...props} /> });
}
