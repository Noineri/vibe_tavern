import { useState } from "react";
import { openRouterPricePerMillion, type OpenRouterModelPreference } from "@vibe-tavern/domain";
import { formatChatQuotaCharge } from "../../../hooks/chat-quota-model.js";
import { useT, type TFunc } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import { lblCls } from "../../../lib/field-tokens.js";
import type { OpenRouterModelRoutesState } from "../../../hooks/use-openrouter-model-routes.js";
import { AnimatedDisclosure } from "../../shared/AnimatedDisclosure.js";
import { Icons } from "../../shared/icons.js";
import { SegmentedControl } from "../../shared/SegmentedControl.js";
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
 * and always renders. Warming lives in a later unit — no stub here.
 */
export interface OpenRouterCacheSectionProps {
  routes: Pick<
    OpenRouterModelRoutesState,
    | "endpoints"
    | "routeTag"
    | "preference"
    | "pinState"
  >;
  saving?: boolean;
  saveError?: string | null;
  onSaveCache: (patch: Partial<OpenRouterModelPreference>) => void;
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
  className,
}: OpenRouterCacheSectionProps) {
  const { t } = useT();
  const [open, setOpen] = useState(false);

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
