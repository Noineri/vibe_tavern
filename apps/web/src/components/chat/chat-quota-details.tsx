import type { ChatOpenRouterQuotaRecord } from "@vibe-tavern/api-contracts";
import { formatChatQuotaCharge, useChatQuotaModel } from "../../hooks/chat-quota-model.js";
import { cacheCountdown, isCacheEstimateForSelection, useCacheExpiryNow, type CacheEstimateSelection, type ChatCacheEstimate } from "../../hooks/use-cache-expiry.js";
import { useT } from "../../i18n/context.js";
import { cn } from "../../lib/cn.js";
import { useChatStore } from "../../stores/chat-store.js";
import { useProviderDataStore } from "../../stores/provider-data-store.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";

interface ChatQuotaDetailsProps {
  chat: ChatOpenRouterQuotaRecord | null;
  cachedInputTokens: { input: number; cached: number } | null;
  cacheEstimate?: ChatCacheEstimate | null;
  cacheSelection?: CacheEstimateSelection | null;
  nowMs?: number;
}

/** Chat facts are already scoped and composed by the chat quota model. */
/** The live cache-expiry clock (ORR-54): unknown without an estimate or on
 *  identity divergence (never a countdown for another identity's window),
 *  the could-have-expired state once spent, an accented seconds countdown
 *  inside the last minute, minutes above it. Depends only on the estimate
 *  + identity match. */
export function ChatQuotaDetails({ chat, cachedInputTokens, cacheEstimate, cacheSelection, nowMs }: ChatQuotaDetailsProps) {
  const { t, locale } = useT();
  const charge = (amount: string | null) => {
    const result = formatChatQuotaCharge(amount);
    if (result.kind === "unknown") return t("quota_chat_unknown");
    const [whole, fraction] = result.value.split(".");
    const separator = new Intl.NumberFormat(locale).formatToParts(1.1).find((part) => part.type === "decimal")?.value ?? ".";
    const value = `$${new Intl.NumberFormat(locale).format(BigInt(whole!))}${fraction ? separator + fraction : ""}`;
    return result.kind === "below-precision" ? `<${value}` : value;
  };
  const last = chat?.lastReply;
  const rows = [
    [t("quota_chat_total"), charge(chat?.totals.knownCostUsd ?? null)],
    [t("quota_chat_last"), charge(last?.costUsd ?? null)],
    [t("quota_chat_provider"), last?.provider ?? t("quota_chat_unknown")],
    [t("quota_chat_tier"), last?.serviceTier ?? t("quota_chat_unknown")],
    [t("quota_chat_cache"), cachedInputTokens ? `${cachedInputTokens.cached.toLocaleString(locale)} / ${cachedInputTokens.input.toLocaleString(locale)}` : t("quota_chat_unknown")],
  ];
  const cacheMatched = isCacheEstimateForSelection(cacheEstimate ?? null, cacheSelection ?? null);
  const expiry = cacheMatched && cacheEstimate ? cacheCountdown(cacheEstimate.warmUntil, nowMs ?? Date.now()) : { kind: "unknown" as const };
  const expiryText = expiry.kind === "unknown" ? t("quota_chat_cache_unknown")
    : expiry.kind === "expired" ? t("quota_chat_cache_expired")
    : expiry.kind === "seconds" ? t("quota_chat_cache_seconds", { count: expiry.seconds })
    : t("quota_chat_cache_minutes", { count: expiry.minutes });
  const expiryState = expiry.kind === "seconds" ? "soon" : expiry.kind === "minutes" ? "running" : "unknown";
  return (
    <div className="mt-2 space-y-1.5 border-t border-border pt-1.5 text-[calc(var(--ui-fs)-2px)] leading-snug">
      {rows.map(([label, value]) => (
        <div key={label} className="min-w-0">
          <div className="break-words text-t2">{label}</div>
          <div className="break-all font-medium tabular-nums text-t1">{value}</div>
        </div>
      ))}
      <div className="min-w-0">
        <div className="break-words text-t2" title={t("quota_chat_cache_hint")}>{t("quota_chat_cache_time")}</div>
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
  const nowMs = useCacheExpiryNow();
  const selection = scope ? { providerProfileId: scope.providerProfileId, model: scope.model, routeTag: scope.route, branchId: scope.branchId } : null;
  return (
    <ChatQuotaDetails
      chat={data.chat}
      cachedInputTokens={data.cachedInputTokens}
      cacheEstimate={data.chat?.cacheEstimate}
      cacheSelection={selection}
      nowMs={nowMs}
    />
  );
}
