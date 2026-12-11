import { useCallback, useEffect, useId, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { openRouterPricePerMillion, type OpenRouterModelPreference } from "@vibe-tavern/domain";
import type { ProxyRecord } from "../../../api/types.js";
import type { TFunc } from "../../../i18n/context.js";
import { useT } from "../../../i18n/context.js";
import {
  evaluateOpenRouterEndpointSelector,
  useOpenRouterModelRoutes,
  type OpenRouterEndpoint,
  type OpenRouterModelRoutesState,
} from "../../../hooks/use-openrouter-model-routes.js";
import {
  applySavedOpenRouterModelPreferences,
  cloneOpenRouterModelPreferences,
  patchOpenRouterModelPreference,
  readOpenRouterModelPreference,
  type FormState,
} from "../../modals/provider-profile-to-form.js";
import { cn } from "../../../lib/cn.js";
import { lblCls } from "../../../lib/field-tokens.js";
import { DropdownSelect, type DropdownOption } from "../../shared/DropdownSelect.js";
import { Icons } from "../../shared/icons.js";
import { saveOpenRouterWarmingIntentAction } from "../../../stores/api-actions/provider-actions.js";

const TIER_SUFFIXES_BY_TIER = {
  flex: new Set(["flex"]),
  ultrafast: new Set(["ultrafast"]),
  priority: new Set(["priority", "fast", "turbo", "highspeed", "prime"]),
} as const;

const compactActionBtnCls =
  "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-s3 px-2.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-all hover:bg-s2 hover:text-t1 disabled:opacity-40";

function knownTierKey(serviceTier: string | null | undefined): string {
  if (serviceTier === null) return "standard";
  if (serviceTier === "flex" || serviceTier === "priority" || serviceTier === "ultrafast") {
    return serviceTier;
  }
  return "other";
}

function knownTierLabel(serviceTier: string | null | undefined, t: TFunc): string {
  if (serviceTier === null) return t("openrouter_tier_standard");
  if (serviceTier === "flex") return t("openrouter_tier_flex");
  if (serviceTier === "priority") return t("openrouter_tier_priority");
  if (serviceTier === "ultrafast") return t("openrouter_tier_ultrafast");
  return serviceTier ?? "";
}

function normalizedQuantization(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed || trimmed.toLowerCase() === "unknown") return "";
  return trimmed;
}

/** Use the provider's product name for display only; never rewrite the selector or receipt. */
function routeProviderName(endpoint: OpenRouterEndpoint): string {
  return endpoint.tag.split("/", 1)[0] === "google-vertex" ? "Google Vertex" : endpoint.providerName;
}

function extractTagTail(endpoint: OpenRouterEndpoint): { segments: string[]; tierSuffix: string | null } {
  const segments = endpoint.tag.split("/").filter(Boolean);
  const tier = endpoint.serviceTier;
  if (tier === "flex" || tier === "ultrafast" || tier === "priority") {
    const last = segments.at(-1);
    const allowed: ReadonlySet<string> = TIER_SUFFIXES_BY_TIER[tier];
    if (last && allowed.has(last)) {
      return { segments: segments.slice(0, -1), tierSuffix: last };
    }
  }
  return { segments, tierSuffix: null };
}

/** Lossless conversion from per-token USD string to per-1M USD display string; null when absent/invalid. */
export function formatOpenRouterPerMillionUsd(perToken: string | undefined): string | null {
  if (perToken === undefined) return null;
  try {
    return `$${openRouterPricePerMillion(perToken)}`;
  } catch {
    return null;
  }
}

export function formatOpenRouterEndpointPrices(
  pricing: OpenRouterEndpoint["pricing"],
  t: TFunc,
): string {
  const input = formatOpenRouterPerMillionUsd(pricing.prompt) ?? t("openrouter_price_unavailable");
  const cacheRead =
    formatOpenRouterPerMillionUsd(pricing.input_cache_read) ?? t("openrouter_price_unavailable");
  const output = formatOpenRouterPerMillionUsd(pricing.completion) ?? t("openrouter_price_unavailable");
  return [
    t("openrouter_price_input", { price: input }),
    t("openrouter_price_cache_read", { price: cacheRead }),
    t("openrouter_price_output", { price: output }),
  ].join(" · ");
}

/** Build display labels for selectable OpenRouter endpoints, adding quant/region/variant only when colliding. */
export function formatOpenRouterEndpointLabels(
  endpoints: readonly OpenRouterEndpoint[],
  t: TFunc,
): Map<string, string> {
  const labels = new Map<string, string>();
  const groups = new Map<string, OpenRouterEndpoint[]>();

  for (const endpoint of endpoints) {
    const key = `${routeProviderName(endpoint)}\u0000${knownTierKey(endpoint.serviceTier)}`;
    const group = groups.get(key);
    if (group) group.push(endpoint);
    else groups.set(key, [endpoint]);
  }

  for (const members of groups.values()) {
    if (members.length === 1) {
      const only = members[0]!;
      const tier = knownTierLabel(only.serviceTier, t);
      const provider = routeProviderName(only);
      labels.set(only.tag, tier ? `${provider} · ${tier}` : provider);
      continue;
    }

    const quantValues = members.map((m) => normalizedQuantization(m.quantization));
    const quantDiffers = new Set(quantValues.map((q) => q.toLowerCase())).size > 1;

    const extracted = members.map(extractTagTail);
    const tierSuffixes = new Set(extracted.map((item) => item.tierSuffix ?? ""));
    const keepPrioritySuffix =
      members[0]?.serviceTier === "priority" && tierSuffixes.size > 1;

    const workingSegments = extracted.map((item) =>
      keepPrioritySuffix && item.tierSuffix ? [...item.segments, item.tierSuffix] : [...item.segments],
    );
    while (
      workingSegments.every(
        (parts) => parts.length > 1 && parts[0] === workingSegments[0]![0],
      )
    ) {
      for (const parts of workingSegments) parts.shift();
    }

    const variantTokens = workingSegments.map((parts, index) => {
      const quantLower = (quantDiffers ? quantValues[index] : "")?.toLowerCase();
      return parts.filter((part) => !quantLower || part.toLowerCase() !== quantLower).join("/");
    });
    const variantDiffers = new Set(variantTokens).size > 1;

    const tentative = members.map((member, index) => {
      const tier = knownTierLabel(member.serviceTier, t);
      const quant = quantDiffers ? quantValues[index] : "";
      const variant = variantDiffers ? variantTokens[index] : "";
      return [routeProviderName(member), tier, quant, variant].filter(Boolean).join(" · ");
    });

    const counts = new Map<string, number>();
    for (const label of tentative) {
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }

    members.forEach((member, index) => {
      const label = tentative[index]!;
      if ((counts.get(label) ?? 0) > 1) {
        const tier = knownTierLabel(member.serviceTier, t);
        labels.set(
          member.tag,
          [routeProviderName(member), tier, member.tag].filter(Boolean).join(" · "),
        );
      } else {
        labels.set(member.tag, label);
      }
    });
  }

  return labels;
}

export interface UseProviderOpenRouterRouteInput {
  form: FormState | null;
  setForm: Dispatch<SetStateAction<FormState | null>>;
  latestFormRef: RefObject<FormState | null>;
  isDraft: boolean;
  enabled: boolean;
  proxies: readonly ProxyRecord[];
  defaultProxyId: string | null;
  onSaved: () => void;
}

export interface ProviderOpenRouterRouteControl {
  routes: OpenRouterModelRoutesState;
  saving: boolean;
  saveError: string | null;
  selectRoute: (routeTag: string | null) => Promise<void>;
  saveCachePreference: (patch: Partial<OpenRouterModelPreference>) => Promise<boolean>;
  /**
   * Flip the model's warming switch through the explicit warming-intent
   * endpoint (ORR-63) — never the generic preference patch. Shares the
   * control's saving/error chrome but runs on its own ticket so a parallel
   * limit save cannot swallow its reconcile.
   */
  saveWarmingIntent: (warmingEnabled: boolean) => Promise<void>;
  refreshIfEligible: () => void;
}

export function useProviderOpenRouterRoute({
  form,
  setForm,
  latestFormRef,
  isDraft,
  enabled,
  proxies,
  defaultProxyId,
  onSaved,
}: UseProviderOpenRouterRouteInput): ProviderOpenRouterRouteControl {
  const { t } = useT();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const ticketRef = useRef<symbol | null>(null);
  const warmingTicketRef = useRef<symbol | null>(null);
  const latestOnSavedRef = useRef(onSaved);
  latestOnSavedRef.current = onSaved;

  const routes = useOpenRouterModelRoutes({
    form,
    isDraft,
    proxies,
    defaultProxyId,
    enabled,
  });

  useEffect(() => {
    ticketRef.current = null;
    setSaving(false);
    setSaveError(null);
  }, [form?.id, enabled]);

  const projectPreferencePatch = useCallback(async (patch: Partial<OpenRouterModelPreference>) => {
    const current = latestFormRef.current;
    if (!current?.id || isDraft || !enabled) return false;
    const targetModelId = current.model.trim();
    if (!targetModelId) return false;

    const ticket = Symbol();
    ticketRef.current = ticket;
    const previousEntry = readOpenRouterModelPreference(current, targetModelId);
    const wasDirty = Boolean(current.dirtyOpenRouterModels?.includes(targetModelId));
    setSaveError(null);
    setSaving(true);

    setForm((prev) => {
      if (!prev || prev.id !== current.id) return prev;
      const next = patchOpenRouterModelPreference(prev, targetModelId, patch);
      latestFormRef.current = next;
      return next;
    });

    try {
      const saved = await routes.savePreference(patch, targetModelId);
      if (ticketRef.current !== ticket) return false;
      if (saved) {
        setForm((prev) => {
          if (!prev || prev.id !== saved.id) return prev;
          const next = applySavedOpenRouterModelPreferences(prev, saved, [targetModelId]);
          latestFormRef.current = next;
          return next;
        });
        latestOnSavedRef.current();
      }
      return !!saved && latestFormRef.current?.id === current.id && latestFormRef.current.model.trim() === targetModelId;
    } catch (error) {
      if (ticketRef.current !== ticket) return false;
      setForm((prev) => {
        if (!prev || prev.id !== current.id) return prev;
        const nextPrefs = cloneOpenRouterModelPreferences(prev.openRouterModelPreferences);
        if (previousEntry) {
          nextPrefs[targetModelId] = cloneOpenRouterModelPreferences({ [targetModelId]: previousEntry })[targetModelId]!;
        } else {
          delete nextPrefs[targetModelId];
        }
        const next: FormState = {
          ...prev,
          openRouterModelPreferences: nextPrefs,
          dirtyOpenRouterModels: wasDirty
            ? (prev.dirtyOpenRouterModels ?? [])
            : (prev.dirtyOpenRouterModels ?? []).filter((id) => id !== targetModelId),
        };
        latestFormRef.current = next;
        return next;
      });
      setSaveError(error instanceof Error ? error.message : t("openrouter_route_save_failed"));
      return false;
    } finally {
      if (ticketRef.current === ticket) setSaving(false);
    }
  }, [enabled, isDraft, latestFormRef, routes.savePreference, setForm, t]);

  const selectRoute = useCallback(async (routeTag: string | null) => {
    await projectPreferencePatch({ routeTag });
  }, [projectPreferencePatch]);

  const saveCachePreference = projectPreferencePatch;

  const refreshIfEligible = useCallback(() => {
    if (routes.eligibility.eligible) void routes.refresh();
  }, [routes.eligibility.eligible, routes.refresh]);

  const saveWarmingIntent = useCallback(async (warmingEnabled: boolean) => {
    const current = latestFormRef.current;
    if (!current?.id || isDraft || !enabled) return;
    const targetModelId = current.model.trim();
    if (!targetModelId) return;

    const ticket = Symbol();
    warmingTicketRef.current = ticket;
    const wasEnabled = readOpenRouterModelPreference(current, targetModelId)?.warmingEnabled ?? false;
    setSaveError(null);
    setSaving(true);

    setForm((prev) => {
      if (!prev || prev.id !== current.id) return prev;
      const next = patchOpenRouterModelPreference(prev, targetModelId, { warmingEnabled });
      latestFormRef.current = next;
      return next;
    });

    try {
      const saved = await saveOpenRouterWarmingIntentAction(current.id, targetModelId, warmingEnabled);
      if (warmingTicketRef.current !== ticket) return;
      if (saved) {
        setForm((prev) => {
          if (!prev || prev.id !== saved.id) return prev;
          const next = applySavedOpenRouterModelPreferences(prev, saved, [targetModelId]);
          latestFormRef.current = next;
          return next;
        });
        latestOnSavedRef.current();
      }
    } catch (error) {
      if (warmingTicketRef.current !== ticket) return;
      setForm((prev) => {
        if (!prev || prev.id !== current.id) return prev;
        const next = patchOpenRouterModelPreference(prev, targetModelId, { warmingEnabled: wasEnabled });
        latestFormRef.current = next;
        return next;
      });
      setSaveError(error instanceof Error ? error.message : t("openrouter_route_save_failed"));
    } finally {
      if (warmingTicketRef.current === ticket) setSaving(false);
    }
  }, [enabled, isDraft, latestFormRef, setForm, t]);

  return { routes, saving, saveError, selectRoute, saveCachePreference, saveWarmingIntent, refreshIfEligible };
}

export interface OpenRouterRoutePickerProps {
  routes: Pick<
    OpenRouterModelRoutesState,
    | "eligibility"
    | "catalogStatus"
    | "endpoints"
    | "lastSuccessAt"
    | "error"
    | "pending"
    | "selectedModelId"
    | "routeTag"
    | "pinState"
    | "refresh"
  >;
  saving?: boolean;
  saveError?: string | null;
  onSelectRoute: (routeTag: string | null) => void;
  className?: string;
}

export function OpenRouterRoutePicker({
  routes,
  saving = false,
  saveError = null,
  onSelectRoute,
  className,
}: OpenRouterRoutePickerProps) {
  const { t } = useT();
  const baseId = useId();
  const triggerId = `${baseId}-trigger`;
  const labelId = `${baseId}-label`;
  const unitsId = `${baseId}-units`;
  const hintId = `${baseId}-hint`;

  const selectableEndpoints = routes.endpoints.filter(
    (endpoint) => evaluateOpenRouterEndpointSelector(routes.endpoints, endpoint.tag).valid,
  );
  const labelByTag = formatOpenRouterEndpointLabels(selectableEndpoints, t);
  const isStaleQuote = routes.catalogStatus === "stale";

  const options: DropdownOption[] = selectableEndpoints.map((endpoint) => {
    const label = labelByTag.get(endpoint.tag) ?? routeProviderName(endpoint);
    const priceSummary = formatOpenRouterEndpointPrices(endpoint.pricing, t);
    const detail = isStaleQuote ? (
      <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
        <span>{priceSummary}</span>
        <span className="font-medium text-warning-text">· {t("openrouter_route_stale_badge")}</span>
      </span>
    ) : (
      priceSummary
    );
    const searchParts = [label, endpoint.tag, endpoint.providerName, endpoint.quantization ?? "", endpoint.name ?? "", priceSummary];
    return {
      id: endpoint.tag,
      label,
      detail,
      searchText: searchParts.filter(Boolean).join(" "),
    };
  });

  let statusTone: "muted" | "warning" | "danger" = "muted";
  let statusText: string | null = null;
  let showRetry = false;
  let showUseAuto = false;

  if (!routes.eligibility.eligible) {
    if (routes.eligibility.reason === "unsupported-model") {
      if (routes.pinState.kind === "unavailable") {
        statusTone = "danger";
        statusText = t("openrouter_route_unavailable_model", { tag: routes.pinState.routeTag });
        showUseAuto = true;
      } else {
        statusText = t("openrouter_route_ineligible_model");
      }
    }
  } else if (routes.pending) {
    statusText = routes.routeTag === null ? t("openrouter_route_loading_auto") : t("openrouter_route_loading_pinned");
  } else if (routes.catalogStatus === "offline") {
    const errorMessage =
      routes.error === "proxy-unavailable" ? t("openrouter_route_error_proxy") : t("openrouter_route_error_fetch");
    if (routes.pinState.kind === "offline") {
      statusTone = "danger";
      statusText = `${errorMessage} ${t("openrouter_route_offline_pinned", { tag: routes.pinState.routeTag })}`;
      showUseAuto = true;
    } else {
      statusTone = "warning";
      statusText = errorMessage;
    }
    showRetry = true;
  } else if (routes.catalogStatus === "stale") {
    statusTone = "warning";
    if (routes.pinState.kind === "stale") {
      statusText =
        routes.pinState.reason === "unverified-catalog"
          ? t("openrouter_route_stale_pinned", { tag: routes.pinState.routeTag })
          : t("openrouter_route_stale_invalid_pin", { tag: routes.pinState.routeTag });
      showUseAuto = true;
    } else {
      statusText = t("openrouter_route_stale_auto");
    }
    showRetry = true;
  } else if (routes.pinState.kind === "unavailable") {
    statusTone = "danger";
    const tag = routes.pinState.routeTag;
    statusText =
      routes.pinState.reason === "missing-tag"
        ? t("openrouter_route_unavailable_missing", { tag })
        : routes.pinState.reason === "ambiguous-selector"
          ? t("openrouter_route_unavailable_ambiguous", { tag })
          : routes.pinState.reason === "unsupported-tier"
            ? t("openrouter_route_unavailable_tier", { tag })
            : t("openrouter_route_unavailable_generic", { tag });
    showRetry = true;
    showUseAuto = true;
  } else if (routes.catalogStatus === "empty") {
    statusText = t("openrouter_route_empty");
  } else if (routes.pinState.kind === "pinned" && routes.pinState.endpoint.serviceTier === "flex") {
    statusText = t("openrouter_route_hint_flex");
  } else if (routes.pinState.kind === "auto") {
    statusText = t("openrouter_route_hint_auto");
  }

  const hasHint = Boolean(statusText || saveError || showRetry || showUseAuto);
  const describedBy = hasHint ? `${unitsId} ${hintId}` : unitsId;
  const toneClass =
    statusTone === "danger" ? "text-danger-text" : statusTone === "warning" ? "text-warning-text" : "text-t3";

  return (
    <div className={cn("min-w-0", className)} data-testid="openrouter-route-section">
      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-2.5 gap-y-0.5">
        <label htmlFor={triggerId} id={labelId} className={cn(lblCls, "!mb-0")}>
          {t("openrouter_route_label")}
        </label>
        <div className="inline-flex flex-wrap items-center gap-1.5">
          <span id={unitsId} className="font-ui text-[calc(var(--ui-fs)-3px)] text-t3">
            {t("openrouter_route_units")}
          </span>
          {routes.eligibility.eligible && (
            <button
              type="button"
              data-testid="openrouter-route-refresh"
              onClick={() => void routes.refresh()}
              disabled={routes.pending || saving}
              aria-label={t("openrouter_route_refresh")}
              className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-t3 transition-colors hover:bg-s2 hover:text-t1 disabled:opacity-40"
            >
              <Icons.Regen />
            </button>
          )}
        </div>
      </div>

      <DropdownSelect
        id={triggerId}
        triggerTestId="openrouter-route-trigger"
        triggerWrap
        aria-label={t("openrouter_route_label")}
        aria-describedby={describedBy}
        searchable={options.length > 8}
        searchPlaceholder={t("openrouter_route_search_placeholder")}
        value={routes.routeTag ?? ""}
        defaultOption={t("openrouter_route_auto")}
        defaultOptionDetail={t("openrouter_route_auto_detail")}
        options={options}
        disabled={!routes.eligibility.eligible || saving}
        onChange={(next) => onSelectRoute(next === "" ? null : next)}
      />

      {hasHint && (
        <div id={hintId} aria-live="polite" className="mt-1.5 space-y-1.5">
          {saveError && (
            <p className="font-ui text-[calc(var(--ui-fs)-3px)] leading-snug text-danger-text">
              {saveError || t("openrouter_route_save_failed")}
            </p>
          )}
          {statusText && (
            <p className={cn("font-ui text-[calc(var(--ui-fs)-3px)] leading-snug", toneClass)}>
              {statusText}
            </p>
          )}
          {(showRetry || showUseAuto) && (
            <div className="flex flex-wrap items-center gap-2">
              {showRetry && (
                <button
                  type="button"
                  onClick={() => void routes.refresh()}
                  disabled={routes.pending || saving}
                  className={compactActionBtnCls}
                >
                  <Icons.Regen />
                  {t("openrouter_route_retry")}
                </button>
              )}
              {showUseAuto && (
                <button
                  type="button"
                  onClick={() => onSelectRoute(null)}
                  disabled={saving}
                  className={compactActionBtnCls}
                >
                  {t("openrouter_route_use_auto")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
