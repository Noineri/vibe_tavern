import { useEffect, useId, useState } from "react";
import { OPENROUTER_WARMING_DEFAULT_ATTEMPTS, openRouterPricePerMillion, type OpenRouterModelPreference } from "@vibe-tavern/domain";
import { formatChatQuotaCharge } from "../../../hooks/chat-quota-model.js";
import { useT, type TFunc } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import { lblCls } from "../../../lib/field-tokens.js";
import {
  WARMING_DEFAULT_LIMIT_MINUTES,
  WARMING_DEFAULT_LIMIT_USD,
  formatWarmingUsdForLocale,
  isValidWarmingLimitAttempts,
  isValidWarmingLimitMinutes,
  parseLocalizedWarmingUsd,
} from "../../../lib/openrouter-warming-limits.js";
import type { OpenRouterModelRoutesState } from "../../../hooks/use-openrouter-model-routes.js";
import { AnimatedDisclosure } from "../../shared/AnimatedDisclosure.js";
import { Icons } from "../../shared/icons.js";
import { NumberInput } from "../../shared/NumberInput.js";
import { SegmentedControl } from "../../shared/SegmentedControl.js";
import { TextInput } from "../../shared/text-input.js";
import { Toggle } from "../../shared/Toggle.js";

/**
 * Prompt-cache disclosure for official OpenRouter chat routes (ORR-53).
 *
 * Single-derivation rule: the cache facts rendered here are derived EXACTLY
 * once, on the server (`openrouter-cache-policy.ts`, projected per route by
 * the endpoints lookup). This component only reads `endpoint.cachePolicy` —
 * it never re-derives policy from raw route fields. A second frontend
 * derivation would be a review defect.
 *
 * Explicit routes show the enable toggle, the supported TTL (tabs only
 * when there is a choice) and the selected-TTL write price or unknown state;
 * non-explicit routes (implicit/observational/unknown) show the muted unknown
 * paragraph with no TTL control. The expiry warning is independent of both
 * and always renders. Warming (ORR-64) renders below the cache block: the
 * saved Toggle saves through the explicit warming-intent endpoint (never the
 * generic patch), while the editable spend/time limits save through the same
 * narrow per-model seam as the cache toggle.
 */
export interface OpenRouterCacheSectionProps {
  routes: Pick<
    OpenRouterModelRoutesState,
    | "endpoints"
    | "routeTag"
    | "preference"
    | "pinState"
  > & {
    /**
     * The model the preference block belongs to. Narrows the limit-draft
     * reset so an uncommitted draft never leaks across a model switch that
     * happens to share the same saved strings. Absent in unit tests only —
     * the live routes state always carries it.
     */
    selectedModelId?: string | null;
  };
  saving?: boolean;
  saveError?: string | null;
  onSaveCache: (patch: Partial<OpenRouterModelPreference>) => void | Promise<void>;
  /**
   * Saves the warming switch through the explicit warming-intent endpoint
   * (ORR-63) — never the generic preference patch, so a stale editor cannot
   * re-enable warming. Absent in older call sites; then the toggle is inert.
   */
  onSaveWarming?: (warmingEnabled: boolean) => void;
  className?: string;
}

type CacheRoutes = OpenRouterCacheSectionProps["routes"];

function selectedEndpoint(routes: CacheRoutes) {
  const pin = routes.pinState;
  const pinned = pin.kind === "pinned" || pin.kind === "pending" || pin.kind === "stale"
    ? pin.endpoint
    : null;
  if (pinned) return pinned;
  const tag = routes.routeTag;
  if (!tag) return null;
  return routes.endpoints.find((endpoint) => endpoint.tag === tag) ?? null;
}

/** Exact-string per-1M write price via the shared helpers — null when unknown (never a zero). */
function writePriceLine(raw: string | undefined, t: TFunc): string | null {
  if (raw === undefined) return null;
  const charge = formatChatQuotaCharge(openRouterPricePerMillion(raw));
  if (charge.kind === "unknown") return null;
  const price = charge.kind === "below-precision" ? `<$${charge.value}` : `$${charge.value}`;
  return t("openrouter_cache_write_price", { price });
}

export function OpenRouterCacheSection({
  routes,
  saving = false,
  saveError = null,
  onSaveCache,
  onSaveWarming,
  className,
}: OpenRouterCacheSectionProps) {
  const { locale, t } = useT();
  const [open, setOpen] = useState(false);
  const usdId = useId();
  const minutesId = useId();
  const attemptsId = useId();

  const policy = selectedEndpoint(routes)?.cachePolicy;
  const explicit = policy?.kind === "explicit" ? policy : null;
  const ttls = explicit?.ttls ?? [];
  const saved = routes.preference?.cache;
  const savedTtl = saved?.ttl;
  const supported = savedTtl !== undefined && ttls.includes(savedTtl);
  const ttl = supported ? savedTtl : ttls[0];
  // A pin change or a new catalogue can invalidate a previously saved TTL.
  // Match the request's fail-closed behavior; never save a substitute until
  // the user explicitly enables caching with a supported duration.
  const enabled = saved?.enabled === true && supported;
  const unsupportedTtl = saved?.enabled === true && !supported;
  const ttlOptions = ttls.map((value) => ({
    value,
    label: t(value === "1h" ? "openrouter_cache_ttl_1h" : "openrouter_cache_ttl_5m"),
  }));
  const writePrice = routes.pinState.kind === "stale" ? undefined
    : ttl === "1h" ? explicit?.writePrice1h : explicit?.writePrice5m;
  const priceText = writePriceLine(writePrice, t) ?? t("openrouter_cache_write_price_unknown");

  // ── Warming limits (ORR-64): drafts follow the saved preference, falling
  // back to the presented $0.10 / 30-minute defaults. The USD draft accepts
  // the locale's decimal separator and canonicalizes to the stored dot form.
  const warmingEnabled = routes.preference?.warmingEnabled ?? false;
  const savedUsd = routes.preference?.warmingLimitUsd ?? WARMING_DEFAULT_LIMIT_USD;
  const savedMinutes = routes.preference?.warmingLimitMinutes ?? WARMING_DEFAULT_LIMIT_MINUTES;
  const savedAttempts = routes.preference?.warmingLimitAttempts ?? OPENROUTER_WARMING_DEFAULT_ATTEMPTS;
  const parsedMinutes = Number(savedMinutes);
  const minutesNumber = Number.isSafeInteger(parsedMinutes) && parsedMinutes >= 1 ? parsedMinutes : 30;
  const [usdText, setUsdText] = useState(() => formatWarmingUsdForLocale(savedUsd, locale));
  const [usdTouched, setUsdTouched] = useState(false);
  const [attemptsDraft, setAttemptsDraft] = useState(savedAttempts);
  useEffect(() => {
    setUsdText(formatWarmingUsdForLocale(savedUsd, locale));
    setUsdTouched(false);
  }, [savedUsd, savedMinutes, locale, routes.selectedModelId]);
  useEffect(() => { setAttemptsDraft(savedAttempts); }, [savedAttempts, routes.selectedModelId]);
  const usdValid = parseLocalizedWarmingUsd(usdText) !== null;
  const minutesValid = isValidWarmingLimitMinutes(savedMinutes);
  const attemptsValid = isValidWarmingLimitAttempts(attemptsDraft);
  const limitsValid = usdValid && minutesValid && attemptsValid;
  // Turning OFF must always work — even with invalid drafts. Turning ON
  // requires both limits valid, and commits an uncommitted USD draft first
  // so the switch can never enable warming with no saved limits.
  const warmingToggleDisabled = saving || onSaveWarming === undefined || (!warmingEnabled && !limitsValid);

  const commitUsdDraft = (): void => {
    const canonical = parseLocalizedWarmingUsd(usdText);
    if (canonical === null) return;
    setUsdText(formatWarmingUsdForLocale(canonical, locale));
    if (canonical !== savedUsd) onSaveCache({ warmingLimitUsd: canonical });
  };

  const handleWarmingToggle = (next: boolean): void => {
    if (!next) {
      onSaveWarming?.(false);
      return;
    }
    if (!limitsValid) return;
    const canonicalUsd = parseLocalizedWarmingUsd(usdText);
    if (canonicalUsd === null) return;
    const canonicalMinutes = String(minutesNumber);
    if (canonicalUsd === savedUsd && canonicalMinutes === savedMinutes && attemptsDraft === savedAttempts && routes.preference?.warmingLimitAttempts != null) {
      onSaveWarming?.(true);
      return;
    }
    setUsdText(formatWarmingUsdForLocale(canonicalUsd, locale));
    void Promise.resolve(
      onSaveCache({ warmingLimitUsd: canonicalUsd, warmingLimitMinutes: canonicalMinutes, warmingLimitAttempts: attemptsDraft }),
    ).then(() => onSaveWarming?.(true));
  };

  return (
    <div className={cn("mt-4 overflow-hidden rounded-lg border border-border2", className)} data-testid="openrouter-cache-section">
      <div
        className={cn(
          "flex w-full items-center justify-between bg-s2 px-3 py-3 font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-t1 transition-colors hover:bg-[var(--border)]",
          open && "!rounded-b-none",
        )}
      >
        <button
          type="button"
          className="flex cursor-pointer items-center gap-2 font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-t1"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
        >
          <span className={cn("transition-transform", open && "rotate-90")}>
            <Icons.Caret direction="r" />
          </span>
          {t("openrouter_cache_title")}
        </button>
      </div>

      <AnimatedDisclosure open={open} className="border-t border-border2 bg-surface p-4">
        {explicit && ttl ? (
          <div className="mb-3 rounded-lg border border-border2 bg-s2 px-4 py-3">
            <div className="flex items-center gap-3">
              <Toggle
                checked={enabled}
                onChange={(value) => onSaveCache({ cache: { enabled: value, ttl } })}
                disabled={saving}
                aria-label={t("openrouter_cache_enabled")}
              />
              <div>
                <div className="font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-t1">{t("openrouter_cache_enabled")}</div>
                <div className="mt-0.5 text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t3">
                  {t(unsupportedTtl ? "openrouter_cache_unsupported_ttl" : "openrouter_cache_enabled_hint")}
                </div>
              </div>
            </div>

            {enabled && (
              <div className="mt-3">
                <div className={lblCls}>{t("openrouter_cache_ttl_label")}</div>
                {ttlOptions.length > 1 ? (
                  <SegmentedControl
                    value={ttl}
                    options={ttlOptions}
                    onChange={(next) => onSaveCache({ cache: { enabled: true, ttl: next } })}
                    disabled={saving}
                    ariaLabel={t("openrouter_cache_ttl_label")}
                    wrap
                  />
                ) : (
                  <p className="font-ui text-[calc(var(--ui-fs)-1px)] text-t1">{ttlOptions[0]?.label}</p>
                )}
                <p data-testid="openrouter-cache-write-price" className="mt-1.5 font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.5] tabular-nums text-t3">
                  {priceText}
                </p>
              </div>
            )}
          </div>
        ) : (
          <p data-testid="openrouter-cache-unknown" className="mb-3 font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t3">
            {t("openrouter_cache_unknown")}
          </p>
        )}

        <div className="mb-3 rounded-lg border border-border2 bg-s2 px-4 py-3">
          <div className="flex items-center gap-3">
            <Toggle
              checked={warmingEnabled}
              onChange={handleWarmingToggle}
              disabled={warmingToggleDisabled}
              aria-label={t("openrouter_warming_enabled")}
            />
            <div>
              <div className="font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-t1">{t("openrouter_warming_enabled")}</div>
              <div className="mt-0.5 text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t3">
                {t("openrouter_warming_enabled_hint")}
              </div>
            </div>
          </div>

          <div className="mt-3 space-y-3">
            <div>
              <label className={lblCls} htmlFor={usdId}>{t("openrouter_warming_limit_usd")}</label>
              <TextInput
                id={usdId}
                data-testid="openrouter-warming-usd-input"
                inputMode="decimal"
                autoComplete="off"
                value={usdText}
                onChange={(event) => {
                  setUsdText(event.target.value);
                  setUsdTouched(true);
                }}
                onBlur={commitUsdDraft}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
                disabled={saving}
                aria-label={t("openrouter_warming_limit_usd")}
                aria-invalid={!usdValid}
              />
              {usdTouched && !usdValid && (
                <p className="mt-1.5 font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-danger">
                  {t("openrouter_warming_invalid_usd")}
                </p>
              )}
            </div>
            <div>
              <label className={lblCls} htmlFor={minutesId}>{t("openrouter_warming_limit_minutes")}</label>
              <NumberInput
                id={minutesId}
                value={minutesNumber}
                min={1}
                step={1}
                hideControls
                disabled={saving}
                inputTestId="openrouter-warming-minutes-input"
                aria-label={t("openrouter_warming_limit_minutes")}
                onChange={(next) => {
                  const canonical = String(next);
                  if (canonical !== savedMinutes) onSaveCache({ warmingLimitMinutes: canonical });
                }}
              />
            </div>
            <div>
              <label className={lblCls} htmlFor={attemptsId}>{t("openrouter_warming_limit_attempts")}</label>
              <NumberInput
                id={attemptsId}
                value={attemptsDraft}
                min={1}
                max={99}
                step={1}
                hideControls
                disabled={saving}
                inputTestId="openrouter-warming-attempts-input"
                ariaLabel={t("openrouter_warming_limit_attempts")}
                onChange={(next) => {
                  setAttemptsDraft(next);
                  if (isValidWarmingLimitAttempts(next) && next !== savedAttempts) onSaveCache({ warmingLimitAttempts: next });
                }}
              />
              {!attemptsValid && <p className="mt-1.5 font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-danger">{t("openrouter_warming_invalid_attempts")}</p>}
            </div>
            <p className="font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t3">
              {t("openrouter_warming_window_hint")}
            </p>
          </div>
        </div>

        <div className="mb-3 rounded-lg border border-border2 bg-s2 px-4 py-3">
          <div className="flex items-center gap-3">
            <Toggle
              checked={routes.preference?.expiryWarningEnabled ?? false}
              onChange={(value) => onSaveCache({ expiryWarningEnabled: value })}
              disabled={saving}
              aria-label={t("openrouter_cache_notify")}
            />
            <div>
              <div className="font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-t1">{t("openrouter_cache_notify")}</div>
              <div className="mt-0.5 text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t3">
                {t("openrouter_cache_notify_hint")}
              </div>
            </div>
          </div>
        </div>

        {saveError && (
          <div className="mt-3 flex items-center gap-1.5 text-[calc(var(--ui-fs)-2px)] text-danger">
            <span className="[&_svg]:h-[12px] [&_svg]:w-[12px]"><Icons.Alert /></span>
            {saveError}
          </div>
        )}
      </AnimatedDisclosure>
    </div>
  );
}
