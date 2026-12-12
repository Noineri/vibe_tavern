import type { OpenRouterLocalFreeAttempts } from "@vibe-tavern/api-contracts";
import {
  OPENROUTER_KEY_LIMIT_STATE,
  PROVIDER_BALANCE_KIND,
  PROVIDER_QUOTA_KIND,
  PROVIDER_QUOTA_WINDOW_KIND,
  type OpenRouterAccountBalance,
  type OpenRouterKeyQuota,
  type ProviderBalanceAmount,
  type ProviderQuotaErrorKind,
  type ProviderQuotaSnapshot,
  type ProviderQuotaWindow,
} from "@vibe-tavern/domain";
import { useT, type TFunc } from "../../i18n/context.js";
import { cn } from "../../lib/cn.js";
import { OverflowTooltip } from "./OverflowTooltip.js";
import {
  formatBalance,
  quotaBalanceLabelKey,
  quotaBarClass,
  quotaCountdown,
  quotaTextClass,
  quotaUsageState,
  quotaWindowLabelKey,
} from "../../lib/quota-display.js";

/**
 * Presentational quota snapshot — the shared body of every quota view.
 *
 * Extracted from the chat-input flyout (QuotaIndicator) for MUI step 4
 * (2026-09-11): on phones the chat toolbar has no room for the flyout, so the
 * provider profile (settings) must also show the current numbers. Both
 * surfaces render the identical body — error line, windowed usage bars with
 * countdowns, money/credit balances — from the same quota-store snapshot.
 *
 * Pure presentation: no store access, no fetching. The caller owns the data
 * (QuotaIndicator / ProviderQuotaPanel both already hold the store entry) and
 * the `now` sample used for countdowns (sampled on open, not on a ticking
 * interval, so a closed surface runs no timers).
 */
export interface QuotaSummaryRowsProps {
  snapshot: ProviderQuotaSnapshot | null;
  lastError: ProviderQuotaErrorKind | null;
  /** Timestamp the countdowns are computed against (sampled when the surface opens). */
  now: number;
  /** Local VT free-request fallback count when OpenRouter `/key` lacks a current counter. */
  openRouterFreeAttempts?: OpenRouterLocalFreeAttempts;
}

export function formatOpenRouterUsd(amount: string): string {
  return amount.startsWith("-") ? `-$${amount.slice(1)}` : `$${amount}`;
}

function formatOpenRouterResetLabel(reset: string | null, t: TFunc): string | null {
  if (!reset) return null;
  if (reset === "daily") return t("quota_openrouter_reset_daily");
  if (reset === "weekly") return t("quota_openrouter_reset_weekly");
  if (reset === "monthly") return t("quota_openrouter_reset_monthly");
  return reset;
}

function OpenRouterBalanceRow({ balance }: { balance: OpenRouterAccountBalance }) {
  const { t, locale } = useT();
  return (
    <div className="mb-2 text-[calc(var(--ui-fs)-2px)] leading-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <span className="text-t2">{t("quota_openrouter_balance")}</span>
        <span className={cn("min-w-0 break-all tabular-nums", balance.state === "unavailable" ? "text-t3" : "font-medium text-t1")}>
          {balance.state === "unavailable" ? t("quota_openrouter_balance_unavailable") : formatOpenRouterUsd(balance.availableUsd)}
        </span>
      </div>
      {balance.state === "stale" && (
        <div className="mt-0.5 text-[calc(var(--ui-fs)-4px)] leading-snug text-t4">
          {t("quota_openrouter_balance_stale", {
            checkedAt: new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(new Date(balance.observedAt)),
          })}
        </div>
      )}
    </div>
  );
}

function OpenRouterQuotaRows({
  openRouterKey,
  openRouterFreeAttempts,
  t,
}: {
  openRouterKey: OpenRouterKeyQuota | undefined;
  openRouterFreeAttempts: OpenRouterLocalFreeAttempts | undefined;
  t: TFunc;
}) {
  const spendLimit = openRouterKey?.spendLimit;
  const hasRemaining = spendLimit?.state === OPENROUTER_KEY_LIMIT_STATE.limited && spendLimit.limitUsd !== null;
  const serverFree = openRouterKey?.freeModelDailyRequests;

  const limitDetail = spendLimit
    ? [
        spendLimit.limitUsd !== null
          ? t("quota_openrouter_key_cap", { amount: formatOpenRouterUsd(spendLimit.limitUsd) })
          : null,
        formatOpenRouterResetLabel(spendLimit.reset, t),
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const isDepleted =
    spendLimit?.state === OPENROUTER_KEY_LIMIT_STATE.limited &&
    (spendLimit.remainingUsd === "0" || spendLimit.remainingUsd.startsWith("-"));

  return (
    <div className="space-y-1.5">
      {spendLimit?.limitUsd != null && (
        <div className="text-[calc(var(--ui-fs)-2px)] leading-4">
          {hasRemaining && (
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
              <span className="min-w-0 break-words text-t2">{t("quota_openrouter_key_remaining")}</span>
              <span className={cn("min-w-0 break-all font-medium tabular-nums", isDepleted ? "text-danger-text" : "text-t1")}>
                {formatOpenRouterUsd(spendLimit.remainingUsd)}
              </span>
            </div>
          )}
          {limitDetail && (
            <div className="mt-0.5 text-[calc(var(--ui-fs)-4px)] leading-snug text-t4 tabular-nums">
              {limitDetail}
            </div>
          )}
        </div>
      )}

      {serverFree ? (
        <div className="text-[calc(var(--ui-fs)-2px)] leading-4">
          <div className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 break-words text-t2">{t("quota_openrouter_free_today")}</span>
            <span className="shrink-0 font-medium tabular-nums text-t1">
              {t("quota_openrouter_free_server_value", {
                used: serverFree.used,
                limit: serverFree.limit,
              })}
            </span>
          </div>
          <div className="mt-0.5 flex items-baseline justify-between gap-2 text-[calc(var(--ui-fs)-4px)] leading-snug text-t4">
            <span className="min-w-0 break-words">{t("quota_openrouter_free_source_server")}</span>
            <span className="shrink-0 tabular-nums">
              {t("quota_openrouter_free_remaining", { remaining: serverFree.remaining })}
            </span>
          </div>
        </div>
      ) : openRouterFreeAttempts ? (
        <div className="text-[calc(var(--ui-fs)-2px)] leading-4">
          <div className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 break-words text-t2">{t("quota_openrouter_free_today")}</span>
            <span className="shrink-0 font-medium tabular-nums text-t1">
              {t("quota_openrouter_free_local_value", { sent: openRouterFreeAttempts.sentCount })}
            </span>
          </div>
          <div className="mt-0.5 text-[calc(var(--ui-fs)-4px)] leading-snug text-t4 tabular-nums">
            {t("quota_openrouter_free_source_local", { day: openRouterFreeAttempts.utcDay })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function QuotaSummaryRows({
  snapshot,
  lastError,
  now,
  openRouterFreeAttempts,
}: QuotaSummaryRowsProps) {
  const { t, tDynamic } = useT();

  const rows = snapshot ? snapshotRows(snapshot) : null;
  const openRouterKey = snapshot?.kind === PROVIDER_QUOTA_KIND.windowed ? snapshot.openRouterKey : undefined;
  const accountBalance = snapshot?.kind === PROVIDER_QUOTA_KIND.windowed ? snapshot.openRouterAccountBalance : undefined;
  const windows = openRouterKey ? rows?.windows.filter((row) => row.kind !== PROVIDER_QUOTA_WINDOW_KIND.spendLimit) : rows?.windows;
  const balances = accountBalance ? rows?.balances.filter((row) => row.kind !== PROVIDER_BALANCE_KIND.credits) : rows?.balances;
  const hasWindows = Boolean(windows?.length);
  const hasOpenRouterSection = Boolean(openRouterKey?.spendLimit.limitUsd || openRouterKey?.freeModelDailyRequests || openRouterFreeAttempts);
  const showWaitingForSnapshot = !rows && (!openRouterFreeAttempts || !lastError);

  return (
    <>
      {accountBalance && <OpenRouterBalanceRow balance={accountBalance} />}
      {lastError && (
        <div className="mb-1.5 text-[calc(var(--ui-fs)-2px)] leading-4 text-danger-text">
          {t(lastError === "auth" ? "quota_error_auth" : "quota_error_poll")}
        </div>
      )}

      {showWaitingForSnapshot && (
        <div className="py-1 text-[calc(var(--ui-fs)-2px)] leading-4 text-t3">{t("quota_no_data")}</div>
      )}

      {windows?.map((window) => {
        const state = quotaUsageState(window.usedPercent);
        const countdown = quotaCountdown(window.resetsAt, now);
        return (
          <div key={window.kind} className="mb-2 last:mb-0">
            <div className="mb-1 flex items-baseline justify-between gap-2 text-[calc(var(--ui-fs)-2px)] leading-4">
              <OverflowTooltip asSpan className="min-w-0 text-t2" text={window.label}>
                {tDynamic(quotaWindowLabelKey(window.kind))}
              </OverflowTooltip>
              <span className={cn("shrink-0 tabular-nums", quotaTextClass(state))}>
                {t("quota_remaining_value", { percent: Math.round(100 - window.usedPercent) })}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-s3">
              <div
                className={cn("h-full", quotaBarClass(state))}
                style={{ width: `${Math.min(100, Math.max(0, window.usedPercent))}%` }}
              />
            </div>
            <div className="mt-1 text-[calc(var(--ui-fs)-4px)] text-t4">
              {countdown === null
                ? t("quota_no_reset")
                : countdown.due
                  ? t("quota_resets_due")
                  // Past a day the minutes are noise; below it they are the point.
                  : countdown.days > 0
                    ? t("quota_resets_in_days", { days: countdown.days, hours: countdown.hours })
                    : t("quota_resets_in", { hours: countdown.hours, minutes: countdown.minutes })}
            </div>
          </div>
        );
      })}

      {hasOpenRouterSection && (
        <div className={cn((hasWindows || showWaitingForSnapshot || accountBalance) && "mt-2 border-t border-border pt-1.5")}>
          <OpenRouterQuotaRows
            openRouterKey={openRouterKey}
            openRouterFreeAttempts={openRouterFreeAttempts}
            t={t}
          />
        </div>
      )}

      {balances && balances.length > 0 && (
        <div className={cn((hasWindows || hasOpenRouterSection) && "mt-2 border-t border-border pt-1.5")}>
          {balances.map((balance) => {
            const formatted = formatBalance(balance);
            return (
              <div key={balance.kind} className="mb-1 flex justify-between gap-2 text-[calc(var(--ui-fs)-2px)] leading-4 last:mb-0">
                <span className="truncate text-t2">{tDynamic(quotaBalanceLabelKey(balance.kind))}</span>
                <span className={cn("shrink-0 tabular-nums", balance.primary ? "font-medium text-t1" : "text-t2")}>
                  {formatted.symbol
                    ? `${formatted.symbol}${formatted.amount}`
                    : t("quota_credits_value", { amount: formatted.amount })}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

interface QuotaRows {
  readonly windows: readonly ProviderQuotaWindow[];
  readonly balances: readonly ProviderBalanceAmount[];
}

/** Flatten a snapshot into the two lists every quota surface renders. */
export function snapshotRows(snapshot: ProviderQuotaSnapshot): QuotaRows | null {
  if (snapshot.kind === PROVIDER_QUOTA_KIND.none) return null;
  if (snapshot.kind === PROVIDER_QUOTA_KIND.balance) {
    return { windows: [], balances: snapshot.balances };
  }
  return { windows: snapshot.windows, balances: snapshot.balances ?? [] };
}
