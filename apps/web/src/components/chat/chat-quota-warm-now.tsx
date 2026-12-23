import { useEffect, useId, useRef, useState } from "react";
import type { ChatOpenRouterManualWarmIntent, ChatOpenRouterManualWarmState } from "@vibe-tavern/api-contracts";
import { postChatManualWarm, postChatManualWarmStop } from "../../api/quota-api.js";
import { chatQuotaModel, formatLocalizedChatQuotaCharge, type ChatQuotaScope } from "../../hooks/chat-quota-model.js";
import { useT } from "../../i18n/context.js";
import { useChatStore } from "../../stores/chat-store.js";
import { useProviderDataStore } from "../../stores/provider-data-store.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { isOfficialOpenRouterChatRoute } from "../modals/provider-profile-to-form.js";

const pendingPosts = new Set<string>();
/** One stop per action id in flight at a time (the supervisor's acceptance reading, 2026-12-18). */
const pendingStops = new Set<string>();

/** The manual warm's fallback refresh cadence (the supervisor's acceptance reading, 2026-12-18):
 *  while the block waits it re-reads the free local quota route every 10 s, so a lost completion
 *  event recovers by itself and closing and reopening the panel is never required. */
export const WARM_FALLBACK_REFRESH_MS = 10_000;

/** One button shape for the block's own actions — the Warm-now click and the waiting line's cancel
 *  carry the same classes (the supervisor's acceptance reading, 2026-12-18). The Warm-now button
 *  appends its disabled extensions; the cancel never disables through them. */
const warmButtonCls = "flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border bg-s3 px-2.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-all hover:bg-s2 hover:text-t1";

function matchesScope(scope: ChatQuotaScope, intent: ChatOpenRouterManualWarmIntent): boolean {
  return scope.branchId === intent.branchId && scope.providerProfileId === intent.profileId
    && scope.model === intent.model && scope.route === intent.route;
}

/** ORR-108 — every absence and every not-sent result names its cause and what to do next (the
 * owner's standing ruling: a refusal always names its cause and what to do next). One key per
 * reason, both locales. The sentences are the supervisor's readings, offered to the owner for her
 * veto. The plain not-sent line stays for a not-sent result without a reason: a changed authority,
 * a missing catalogue, the deadline before dispatch. */
const UNAVAILABLE_REASON_KEYS = {
  "non-rp-chat": "quota_chat_warm_unavailable_non_rp",
  "no-profile": "quota_chat_warm_unavailable_no_profile",
  "no-character": "quota_chat_warm_unavailable_no_character",
  "unsupported-profile": "quota_chat_warm_unavailable_unsupported_profile",
} as const;
const NOT_SENT_REASON_KEYS = {
  "image-not-described": "quota_chat_warm_not_sent_image",
  "voice-not-transcribed": "quota_chat_warm_not_sent_voice",
  "unsupported-request": "quota_chat_warm_not_sent_request",
} as const;

function currentIntent(scope: ChatQuotaScope): ChatOpenRouterManualWarmIntent | undefined {
  const snapshot = useSnapshotStore.getState();
  const profile = useProviderDataStore.getState().profiles.find((item) => item.id === scope.providerProfileId);
  const { chat } = chatQuotaModel.getState();
  // The route reads through the scope's own mapping (ORR-109): no preference object and a null tag
  // both reach the scope as the empty string, so a model without a pinned route matches an Auto
  // intent exactly as a pinned model matches its tag.
  if (useChatStore.getState().activeChatId !== scope.chatId || snapshot.activeChat?.id !== scope.chatId
    || snapshot.activeBranch?.id !== scope.branchId || !profile || !isOfficialOpenRouterChatRoute(profile)
    || profile.defaultModel !== scope.model || (profile.openRouterModelPreferences?.[scope.model]?.routeTag ?? "") !== scope.route
    || chat?.chatId !== scope.chatId || chat.manualWarm?.status !== "ready" || !matchesScope(scope, chat.manualWarm.intent)) return;
  return chat.manualWarm.intent;
}

/** Both Quota hosts mount this exact action. Only a click can submit an intent. */
export function ChatQuotaWarmNow({ scope, state }: { scope: ChatQuotaScope; state?: ChatOpenRouterManualWarmState }) {
  const { t, locale } = useT();
  const hintId = useId();
  const [local, setLocal] = useState<{ actionId: string; status: "pending" | "error"; deadlineMs?: number }>();
  // A stop that never reached an answer: the waiting line stays and the failure line reports until
  // a stop succeeds or the projection rotates past the action id (the supervisor's acceptance
  // reading, 2026-12-18).
  const [stopFailedFor, setStopFailedFor] = useState<string>();
  const current = state && (state.status === "busy" || state.status === "unavailable" || matchesScope(scope, state.intent)) ? state : undefined;
  const intent = current && "intent" in current ? current.intent : undefined;
  const actionId = intent?.actionId;
  const pending = current?.status === "pending" || (current?.status === "ready" && local?.actionId === actionId && local?.status === "pending");
  const failed = (local?.actionId === actionId && local?.status === "error") || (pending && stopFailedFor === actionId);
  // The client's deadline backstop (the supervisor's acceptance reading, 2026-12-18): only an
  // acknowledged start carries the number, so only this panel's own request arms the timer —
  // without an acknowledgement the fallback refresh recovers the state instead.
  const deadlineMs = pending && local !== undefined && local.actionId === actionId ? local.deadlineMs : undefined;
  // The timer reads the state as it is when it fires, not the arming render's closures.
  const intentRef = useRef(intent);
  intentRef.current = intent;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  const requestStop = async (stopIntent: ChatOpenRouterManualWarmIntent) => {
    if (pendingStops.has(stopIntent.actionId)) return;
    pendingStops.add(stopIntent.actionId);
    let failedStop = false;
    try {
      await postChatManualWarmStop(scope.chatId, stopIntent);
    } catch {
      failedStop = true;
    } finally {
      pendingStops.delete(stopIntent.actionId);
    }
    if (failedStop) {
      setStopFailedFor(stopIntent.actionId);
      return;
    }
    // 202 and 409 alike end the waiting state here — a 409 only means the server already ended
    // the request — and the free re-read brings the outcome (the supervisor's acceptance reading,
    // 2026-12-18).
    setLocal(undefined);
    setStopFailedFor(undefined);
    void chatQuotaModel.invalidate(scope.chatId);
  };

  const run = async () => {
    const intent = currentIntent(scope);
    if (!intent || intent.actionId !== actionId || pendingPosts.has(intent.actionId) || pending) return;
    pendingPosts.add(intent.actionId);
    setLocal({ actionId: intent.actionId, status: "pending" });
    try {
      const accepted = await postChatManualWarm(scope.chatId, intent);
      if (accepted.actionId !== intent.actionId) setLocal({ actionId: intent.actionId, status: "error" });
      else setLocal({ actionId: intent.actionId, status: "pending", deadlineMs: accepted.deadlineMs });
    } catch {
      setLocal({ actionId: intent.actionId, status: "error" });
    } finally {
      pendingPosts.delete(intent.actionId);
      // Re-read local Quota on acknowledgement/failure, never re-send on a reconnect.
      void chatQuotaModel.invalidate(scope.chatId);
    }
  };

  // The fallback refresh (the supervisor's acceptance reading, 2026-12-18): every
  // WARM_FALLBACK_REFRESH_MS while the block waits, gone when it stops waiting or the host
  // unmounts. Keyed on the chat id, so unrelated projections never restart the interval.
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => void chatQuotaModel.invalidate(scope.chatId), WARM_FALLBACK_REFRESH_MS);
    return () => clearInterval(timer);
  }, [pending, scope.chatId]);

  // The client's deadline backstop (the supervisor's acceptance reading, 2026-12-18): one timer
  // for the acknowledged start's number; when it fires and the block still waits, the client
  // cancels that intent itself and re-reads — a 409 then only means the server already ended it.
  // Keyed on the action id and the number, so unrelated projections never re-arm it midway.
  useEffect(() => {
    if (!pending || deadlineMs === undefined || actionId === undefined) return;
    const timer = setTimeout(() => {
      const stopIntent = intentRef.current;
      if (pendingRef.current && stopIntent && stopIntent.actionId === actionId) void requestStop(stopIntent);
    }, deadlineMs);
    return () => clearTimeout(timer);
  }, [pending, deadlineMs, actionId]);

  // While the quota record has not arrived (or names no state this scope can act on) no line
  // shows and the button stays disabled; an `unavailable` state renders its own sentence instead
  // of the one false line every absence used to share (ORR-108). No route line: a warm goes
  // where Auto routes it too (ORR-109), so the manual warm never demands a pinned route — the
  // `quota_chat_warming_needs_route` sentence stays only on the automatic warming's toggle.
  const reason = pending ? t("quota_chat_warm_now_pending")
    : current?.status === "busy" ? t("quota_chat_warm_now_busy")
      : current?.status === "unavailable" ? t(UNAVAILABLE_REASON_KEYS[current.reason]) : null;
  const result = current?.status === "ready" ? current.lastResult : undefined;
  // A confirmed hit, a confirmed miss, the provider's own failure answer, a request that was not
  // sent, and the absence of statistics stay apart (owner ruling 2026-12-18); the user's cancel
  // keeps apart with them, and an `unknown` whose statistics are present but whose route is not
  // confirmed shows its reported figures alone (the supervisor's acceptance reading, 2026-12-18
  // batch report). Missing data is never invented.
  const noStatistics = result?.outcome === "unknown" && result.costUsd === null && result.cachedTokens === null;
  const providerError = result?.outcome === "provider-error" ? result.providerError : undefined;
  const providerErrorMessage = providerError && providerError.message !== "" ? providerError.message : providerError ? String(providerError.status) : "";
  const resultLine = result ? (result.outcome === "hit" ? t("quota_chat_warm_now_hit")
    : result.outcome === "miss" ? t("quota_chat_warm_now_miss")
      : result.outcome === "provider-error" ? t("quota_chat_warm_now_provider_error", { message: providerErrorMessage })
        : result.outcome === "not-sent" ? (result.notSentReason ? t(NOT_SENT_REASON_KEYS[result.notSentReason]) : t("quota_chat_warm_now_not_sent"))
          : result.outcome === "cancelled" ? t("quota_chat_warm_now_cancelled")
            : noStatistics ? t("quota_chat_warm_now_no_statistics") : null) : null;
  return (
    <div className="mt-2 flex min-w-0 flex-col items-start gap-1.5 border-t border-border pt-2">
      <button type="button" className={`${warmButtonCls} disabled:cursor-default disabled:opacity-50`}
        disabled={current?.status !== "ready" || pending} aria-describedby={hintId} onClick={() => void run()}>
        {t("quota_chat_warm_now")}
      </button>
      <div id={hintId} className="break-words font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t3">
        {t("quota_chat_warm_now_paid")}
      </div>
      {(reason || failed || result) && <div role="status" className="break-words font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t2">
        {failed && <div className="text-danger">{t("quota_chat_warm_now_failed")}</div>}
        {resultLine && <div>{resultLine}</div>}
        {result && result.outcome !== "not-sent" && <div>{t("quota_chat_warm_now_cost", { cost: formatLocalizedChatQuotaCharge(result.costUsd, locale) ?? t("quota_chat_unknown") })}</div>}
        {result && result.outcome !== "not-sent" && <div>{t("quota_chat_warm_now_cached", { value: result.cachedTokens === null ? t("quota_chat_unknown") : result.cachedTokens.toLocaleString(locale) })}</div>}
        {reason && (pending
          ? <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <div className="min-w-0 flex-1 break-words">{reason}</div>
            <button type="button" className={warmButtonCls} onClick={() => { if (intent) void requestStop(intent); }}>
              {t("quota_chat_warm_now_cancel")}
            </button>
          </div>
          : <div>{reason}</div>)}
      </div>}
    </div>
  );
}
