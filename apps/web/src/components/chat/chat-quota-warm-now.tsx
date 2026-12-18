import { useId, useState } from "react";
import type { ChatOpenRouterManualWarmIntent, ChatOpenRouterManualWarmState } from "@vibe-tavern/api-contracts";
import { postChatManualWarm } from "../../api/quota-api.js";
import { chatQuotaModel, formatLocalizedChatQuotaCharge, type ChatQuotaScope } from "../../hooks/chat-quota-model.js";
import { useT } from "../../i18n/context.js";
import { useChatStore } from "../../stores/chat-store.js";
import { useProviderDataStore } from "../../stores/provider-data-store.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { isOfficialOpenRouterChatRoute } from "../modals/provider-profile-to-form.js";

const pendingPosts = new Set<string>();

function matchesScope(scope: ChatQuotaScope, intent: ChatOpenRouterManualWarmIntent): boolean {
  return scope.branchId === intent.branchId && scope.providerProfileId === intent.profileId
    && scope.model === intent.model && scope.route === intent.route;
}

function currentIntent(scope: ChatQuotaScope): ChatOpenRouterManualWarmIntent | undefined {
  const snapshot = useSnapshotStore.getState();
  const profile = useProviderDataStore.getState().profiles.find((item) => item.id === scope.providerProfileId);
  const { chat } = chatQuotaModel.getState();
  if (useChatStore.getState().activeChatId !== scope.chatId || snapshot.activeChat?.id !== scope.chatId
    || snapshot.activeBranch?.id !== scope.branchId || !profile || !isOfficialOpenRouterChatRoute(profile)
    || profile.defaultModel !== scope.model || profile.openRouterModelPreferences?.[scope.model]?.routeTag !== scope.route
    || chat?.chatId !== scope.chatId || chat.manualWarm?.status !== "ready" || !matchesScope(scope, chat.manualWarm.intent)) return;
  return chat.manualWarm.intent;
}

/** Both Quota hosts mount this exact action. Only a click can submit an intent. */
export function ChatQuotaWarmNow({ scope, state }: { scope: ChatQuotaScope; state?: ChatOpenRouterManualWarmState }) {
  const { t, locale } = useT();
  const hintId = useId();
  const [local, setLocal] = useState<{ actionId: string; status: "pending" | "error" }>();
  const current = state && (state.status === "busy" || matchesScope(scope, state.intent)) ? state : undefined;
  const actionId = current && "intent" in current ? current.intent.actionId : undefined;
  const pending = current?.status === "pending" || (current?.status === "ready" && local?.actionId === actionId && local?.status === "pending");
  const failed = current?.status === "ready" && local?.actionId === actionId && local?.status === "error";
  const run = async () => {
    const intent = currentIntent(scope);
    if (!intent || intent.actionId !== actionId || pendingPosts.has(intent.actionId) || pending) return;
    pendingPosts.add(intent.actionId);
    setLocal({ actionId: intent.actionId, status: "pending" });
    try {
      const accepted = await postChatManualWarm(scope.chatId, intent);
      if (accepted.actionId !== intent.actionId) setLocal({ actionId: intent.actionId, status: "error" });
    } catch {
      setLocal({ actionId: intent.actionId, status: "error" });
    } finally {
      pendingPosts.delete(intent.actionId);
      // Re-read local Quota on acknowledgement/failure, never re-send on a reconnect.
      void chatQuotaModel.invalidate(scope.chatId);
    }
  };
  const reason = pending ? t("quota_chat_warm_now_pending")
    : current?.status === "busy" ? t("quota_chat_warm_now_busy")
      : current?.status === "settled" ? t("quota_chat_warm_now_new_reply")
        : !scope.route ? t("quota_chat_warming_needs_route")
          : !current ? t("quota_chat_warm_now_new_reply") : null;
  const result = current?.status === "settled" ? current : current?.status === "ready" ? current.lastResult : undefined;
  return (
    <div className="mt-2 flex min-w-0 flex-col items-start gap-1.5 border-t border-border pt-2">
      <button type="button" className="flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border bg-s3 px-2.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-all hover:bg-s2 hover:text-t1 disabled:cursor-default disabled:opacity-50"
        disabled={current?.status !== "ready" || pending || !scope.route} aria-describedby={hintId} onClick={() => void run()}>
        {t("quota_chat_warm_now")}
      </button>
      <div id={hintId} className="break-words font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t3">
        {t("quota_chat_warm_now_paid")}
      </div>
      {(reason || failed || result) && <div role="status" className="break-words font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t2">
        {failed && <div className="text-danger">{t("quota_chat_warm_now_failed")}</div>}
        {result && <div>{result.outcome === "hit" ? t("quota_chat_warm_now_hit") : result.outcome === "miss" ? t("quota_chat_warm_now_miss")
          : result.outcome === "not-sent" ? t("quota_chat_warm_now_not_sent") : t("quota_chat_warm_now_unknown")}</div>}
        {result && result.outcome !== "not-sent" && <div>{t("quota_chat_warm_now_cost", { cost: formatLocalizedChatQuotaCharge(result.costUsd, locale) ?? t("quota_chat_unknown") })}</div>}
        {result && result.outcome !== "not-sent" && "cachedTokens" in result && <div>{t("quota_chat_warm_now_cached", { value: result.cachedTokens === null ? t("quota_chat_unknown") : result.cachedTokens.toLocaleString(locale) })}</div>}
        {reason && <div>{reason}</div>}
      </div>}
    </div>
  );
}
