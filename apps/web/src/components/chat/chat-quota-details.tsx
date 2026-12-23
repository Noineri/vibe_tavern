import type { ChatOpenRouterQuotaRecord } from "@vibe-tavern/api-contracts";
import { resolveOpenRouterWarmingLimits } from "@vibe-tavern/domain";
import { useEffect, useRef, useState } from "react";
import { chatQuotaModel, formatLocalizedChatQuotaCharge, useChatQuotaModel, useChatWarmingPreference } from "../../hooks/chat-quota-model.js";
import { isOfficialOpenRouterChatRoute } from "../modals/provider-profile-to-form.js";
import { ChatQuotaWarmNow } from "./chat-quota-warm-now.js";
import { formatWarmingUsdForLocale } from "../../lib/openrouter-warming-limits.js";
import { saveOpenRouterWarmingIntentAction } from "../../stores/api-actions/provider-actions.js";
import { cacheCountdown, cacheWindowCountdown, isCacheEstimateForSelection, isCacheWindowForSelection, useCacheExpiryNow, type CacheEstimateSelection, type ChatCacheEstimate, type ChatCacheWindow } from "../../hooks/use-cache-expiry.js";
import { useT } from "../../i18n/context.js";
import { cn } from "../../lib/cn.js";
import { useChatStore } from "../../stores/chat-store.js";
import { useProviderDataStore } from "../../stores/provider-data-store.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { Icons } from "../shared/icons.js";
import { Toggle } from "../shared/Toggle.js";
import { CustomTooltip } from "../shared/Tooltip.js";

interface ChatQuotaDetailsProps {
  chat: ChatOpenRouterQuotaRecord | null;
  cachedInputTokens: { input: number; cached: number } | null;
  cacheEstimate?: ChatCacheEstimate | null;
  cacheWindow?: ChatCacheWindow | null;
  cacheSelection?: CacheEstimateSelection | null;
  nowMs?: number;
  /** The model's chat quota could not be refreshed: the figures below are the last known ones,
   *  never passed off as current (owner ruling 2026-12-18). Both Quota hosts show the line, since
   *  they mount the same details. */
  stale?: boolean;
}

/** Chat facts are already scoped and composed by the chat quota model. */
/** The live cache-expiry clock (ORR-54): unknown without an estimate or on
 *  identity divergence (never a countdown for another identity's window),
 *  the could-have-expired state once spent, an accented seconds countdown
 *  inside the last minute, minutes above it. Depends only on the estimate
 *  + identity match. */
export function ChatQuotaDetails({ chat, cachedInputTokens, cacheEstimate, cacheWindow, cacheSelection, nowMs, stale }: ChatQuotaDetailsProps) {
  const { t, locale } = useT();
  const charge = (amount: string | null) => formatLocalizedChatQuotaCharge(amount, locale) ?? t("quota_chat_unknown");
  const last = chat?.lastReply;
  const rows = [
    [t("quota_chat_total"), charge(chat?.totals.knownCostUsd ?? null)],
    [t("quota_chat_last"), charge(last?.costUsd ?? null)],
    [t("quota_chat_provider"), last?.provider ?? t("quota_chat_unknown")],
    [t("quota_chat_tier"), last?.serviceTier ?? t("quota_chat_unknown")],
    [t("quota_chat_cache"), cachedInputTokens ? `${cachedInputTokens.cached.toLocaleString(locale)} / ${cachedInputTokens.input.toLocaleString(locale)}` : t("quota_chat_unknown")],
  ];
  const now = nowMs ?? Date.now();
  const cacheMatched = isCacheEstimateForSelection(cacheEstimate ?? null, cacheSelection ?? null);
  // The learned window (implicit-cache report step 5) shows in this same row only when the
  // evidence-backed estimate is not shown — the estimate stays authoritative and alone even if
  // a record ever carried both (the server keeps them exclusive). A mismatched selection
  // renders the honest unknown, exactly like a mismatched estimate.
  const windowCandidate = cacheWindow ?? null;
  const learned = !cacheMatched && isCacheWindowForSelection(windowCandidate, cacheSelection ?? null) ? windowCandidate : null;
  const expiry = cacheMatched && cacheEstimate
    ? cacheCountdown(cacheEstimate.warmUntil, now)
    : learned ? cacheWindowCountdown(learned, now)
    : { kind: "unknown" as const };
  const expiryText = expiry.kind === "unknown" ? t("quota_chat_cache_unknown")
    : expiry.kind === "expired" ? t("quota_chat_cache_expired")
    : expiry.kind === "seconds" ? t("quota_chat_cache_seconds", { count: expiry.seconds })
    : t("quota_chat_cache_minutes", { count: expiry.minutes });
  const expiryState = expiry.kind === "seconds" ? "soon" : expiry.kind === "minutes" ? "running" : "unknown";
  // The row's one tooltip names what the value rests on: today's evidence-backed hint, the
  // learned figure's own (count and pooled rate), or the compact collecting state's. No new
  // line, no new element — the owner's 2026-12-20 ruling.
  const cacheHint = learned
    ? learned.collecting
      ? t("quota_chat_cache_hint_learning", { count: learned.sampleCount })
      : t("quota_chat_cache_hint_learned", { count: learned.sampleCount, percent: learned.hitRatePercent })
    : t("quota_chat_cache_hint");
  return (
    <div className="mt-2 space-y-1.5 border-t border-border pt-1.5 text-[calc(var(--ui-fs)-2px)] leading-snug">
      {stale && <div className="break-words text-t3">{t("quota_chat_stale")}</div>}
      {rows.map(([label, value]) => (
        <div key={label} className="min-w-0">
          <div className="break-words text-t2">{label}</div>
          <div className="break-all font-medium tabular-nums text-t1">{value}</div>
        </div>
      ))}
      <div className="min-w-0">
        <CustomTooltip content={cacheHint}>
          <div className="break-words text-t2">{t("quota_chat_cache_time")}</div>
        </CustomTooltip>
        <div
          data-state={expiryState}
          className={cn(
            "break-all font-medium tabular-nums",
            expiryState === "soon" ? "text-accent-t" : expiryState === "unknown" ? "font-normal text-t3" : "text-t1",
          )}
        >{expiryText}</div>
      </div>
      {chat && chat.totals.unknownCount > 0 && <div className="break-words text-t3">{t("quota_chat_unknown_count", { count: chat.totals.unknownCount })}</div>}
    </div>
  );
}

/** Connect either host to the same scoped model without changing other providers. */
export function ChatQuotaDetailsForProfile({ providerProfileId }: { providerProfileId: string }) {
  const chatId = useChatStore((state) => state.activeChatId);
  const snapshotChatId = useSnapshotStore((state) => state.activeChat?.id);
  const branchId = useSnapshotStore((state) => state.activeBranch?.id);
  const profile = useProviderDataStore((state) => state.profiles.find((item) => item.id === providerProfileId));
  const model = profile?.defaultModel ?? "";
  const route = profile?.openRouterModelPreferences?.[model]?.routeTag ?? "";
  const scope = chatId && chatId === snapshotChatId && branchId
    ? { chatId, branchId, providerProfileId, model, route } : null;
  const data = useChatQuotaModel(scope);
  // A profile saved while the host stays mounted (the mobile Model sheet, the desktop Quota
  // popover) hands out a NEW record — the provider store replaces its whole `profiles` array —
  // and a save that moves none of the scope's five parts (chat, branch, profile, model, route)
  // re-reads nothing by itself, so the block would keep the pre-save answer until the host was
  // closed and opened again: a named refusal that outlives its cause. The save itself is the
  // signal: the effect skips its first run (the mount already read through `useChatQuotaModel`'s
  // own setScope) and re-reads the chat quota record through the shared model on any later
  // change; the chat id comes from the model's own current scope, never a render closure's.
  const previousProfile = useRef(profile);
  useEffect(() => {
    if (previousProfile.current === profile) return;
    previousProfile.current = profile;
    const scopeChatId = chatQuotaModel.getState().scope?.chatId;
    if (scopeChatId) void chatQuotaModel.invalidate(scopeChatId);
  }, [profile]);
  const nowMs = useCacheExpiryNow();
  const selection = scope ? { providerProfileId: scope.providerProfileId, model: scope.model, routeTag: scope.route, branchId: scope.branchId } : null;
  return (
    <>
      <ChatQuotaDetails
        chat={data.chat}
        cachedInputTokens={data.cachedInputTokens}
        cacheEstimate={data.chat?.cacheEstimate}
        cacheWindow={data.chat?.cacheWindow}
        cacheSelection={selection}
        nowMs={nowMs}
        stale={data.chatError ?? false}
      />
      {model ? <ChatQuotaWarmingToggle providerProfileId={providerProfileId} model={model} /> : null}
      {scope && profile && model && isOfficialOpenRouterChatRoute(profile) && (
        <ChatQuotaWarmNow key={JSON.stringify(scope)} scope={scope} state={data.chat?.manualWarm} />
      )}
    </>
  );
}

/** Warming quick toggle shared by the desktop Quota popover and the mobile
 *  model sheet (ORR-65) — one component, both hosts, no forked copies. The
 *  toggle is controlled by the saved store preference, never optimistic, so
 *  a failed save leaves the switch exactly where the server has it and
 *  reports honestly; OFF always works for an enabled model, while ON needs
 *  valid saved limits and a saved route — otherwise the row says why and
 *  points at Cache settings instead of toggling into a no-op. */
export function ChatQuotaWarmingToggle({ providerProfileId, model }: { providerProfileId: string; model: string }) {
  const { t, locale } = useT();
  const preference = useChatWarmingPreference(providerProfileId, model);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const warmingEnabled = preference?.warmingEnabled ?? false;
  const limits = resolveOpenRouterWarmingLimits(preference);
  const routeEligible = (preference?.routeTag?.trim() ?? "") !== "";
  const canEnable = !!limits && routeEligible;
  const limitLabels: string[] = [];
  if (limits) {
    limitLabels.push(t("quota_chat_warming_duration", { minutes: limits.minutes }));
    if (limits.caps.usd !== null) {
      const [whole, fraction = ""] = limits.caps.usd.split(".");
      const usd = formatWarmingUsdForLocale(`${whole}.${fraction.padEnd(2, "0")}`, locale);
      limitLabels.push(t("quota_chat_warming_spend", { usd }));
    }
    if (limits.caps.attempts !== null) limitLabels.push(t("quota_chat_warming_request_cap", { attempts: limits.caps.attempts }));
  }

  const save = async (next: boolean): Promise<void> => {
    // The toggle is controlled by saved store state, so a failed save never
    // moves the switch — the error below is the whole honesty story.
    setSaving(true);
    setSaveError(null);
    try {
      await saveOpenRouterWarmingIntentAction(providerProfileId, model, next);
    } catch (error) {
      setSaveError(error instanceof Error && error.message ? error.message : t("quota_chat_warming_save_failed"));
    } finally {
      setSaving(false);
    }
  };

  const handleChange = (next: boolean): void => {
    if (saving) return;
    // OFF always works, even when the route/cache is no longer eligible.
    if (!next || canEnable) void save(next);
  };

  return (
    <div className="mt-1.5 border-t border-border pt-1.5">
      <div className="flex items-center gap-2">
        <Toggle
          checked={warmingEnabled}
          onChange={handleChange}
          disabled={saving}
          aria-label={t("quota_chat_warming")}
        />
        <div className="min-w-0">
          <div className="font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-t1">{t("quota_chat_warming")}</div>
          {limitLabels.length > 0 && (
            <div className="mt-0.5 break-words tabular-nums text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t3">
              {limitLabels.join(" · ")}
            </div>
          )}
        </div>
      </div>
      <p className="mt-1 font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t3">{t("openrouter_warming_enabled_hint")}</p>
      {!canEnable && (
        <p className="mt-1 font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t3">
          {t(limits ? "quota_chat_warming_needs_route" : "quota_chat_warming_needs_limits")}
        </p>
      )}
      {saveError && (
        <div className="mt-1 flex items-center gap-1.5 text-[calc(var(--ui-fs)-2px)] text-danger">
          <span className="[&_svg]:h-[12px] [&_svg]:w-[12px]"><Icons.Alert /></span>
          {saveError}
        </div>
      )}
    </div>
  );
}
