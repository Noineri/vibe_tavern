import { PROVIDER_AUTH_KIND } from "@vibe-tavern/domain";
import { useChatQuotaModel } from "../../hooks/chat-quota-model.js";
import { liveClock, useCacheExpiryWatch } from "../../hooks/use-cache-expiry.js";
import { useT } from "../../i18n/context.js";
import { useChatStore } from "../../stores/chat-store.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { useProviderDataStore } from "../../stores/provider-data-store.js";
import { Icons } from "../shared/icons.js";

/**
 * Cache-expiry advisory toast (ORR-54) — the mockup's fixed aside, cloned
 * into canon chrome: rounded-lg bordered surface, ui-fs ladder text,
 * `Icons.*` glyphs, native button for the dismiss. Desktop bottom-right;
 * ≤680px top-center per the mockup's media query (an explicit exception to
 * the app's 768px `max-md` canon — the mockup pins 680px).
 */
export function CacheExpiryToast({ onDismiss }: { onDismiss: () => void }) {
  const { t } = useT();
  return (
    <aside
      aria-label={t("quota_chat_cache_toast_label")}
      className="fixed bottom-4 right-4 z-[230] flex w-[min(356px,calc(100%-2rem))] items-start gap-2.5 rounded-lg border border-border bg-surface p-2.5 text-[calc(var(--ui-fs)-2px)] leading-snug shadow-[0_4px_12px_rgba(61,52,40,0.18)] max-[680px]:bottom-auto max-[680px]:left-1/2 max-[680px]:right-auto max-[680px]:top-3 max-[680px]:w-[min(356px,calc(100%-1.5rem))] max-[680px]:-translate-x-1/2"
    >
      <span aria-hidden="true" className="mt-0.5 shrink-0 text-accent-t">
        <Icons.quota />
      </span>
      <p role="status" className="min-w-0 flex-1">
        {t("quota_chat_cache_toast")}
      </p>
      <button
        type="button"
        aria-label={t("quota_chat_cache_toast_close")}
        onClick={onDismiss}
        className="grid h-[22px] w-[22px] shrink-0 cursor-pointer place-items-center rounded-md text-t3 transition-colors hover:bg-s2 hover:text-t1"
      >
        <Icons.close />
      </button>
    </aside>
  );
}

/**
 * Mounts the advisory in the active RP chat surface (both viewports — the
 * pane is shared). Scope mirrors `ChatQuotaDetailsForProfile` so the toast
 * watches exactly the quota the row renders: the estimate arrives through
 * the existing chat-quota model + per-chat SSE invalidation, no new fetch,
 * no provider I/O. The hook fires at most once per expiry window while the
 * warning preference, identity match, budget, active chat, and tab
 * visibility all hold.
 */
export function ActiveChatCacheExpiryToast() {
  const chatId = useChatStore((state) => state.activeChatId);
  const snapshotChatId = useSnapshotStore((state) => state.activeChat?.id);
  const branchId = useSnapshotStore((state) => state.activeBranch?.id);
  const profiles = useProviderDataStore((state) => state.profiles);
  const activeProfile = profiles.find((profile) => profile.isActive) ?? null;
  const usesPlan = activeProfile?.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan;
  const providerProfileId = !usesPlan ? activeProfile?.id ?? null : null;
  const model = activeProfile?.defaultModel ?? "";
  const route = activeProfile?.openRouterModelPreferences?.[model]?.routeTag ?? "";
  const warningEnabled = activeProfile?.openRouterModelPreferences?.[model]?.expiryWarningEnabled ?? false;
  const scope = chatId && providerProfileId && chatId === snapshotChatId && branchId
    ? { chatId, branchId, providerProfileId, model, route }
    : null;
  const data = useChatQuotaModel(scope);
  const estimate = data.chat?.cacheEstimate ?? null;
  const selection = scope
    ? { providerProfileId: scope.providerProfileId, model: scope.model, routeTag: scope.route, branchId: scope.branchId }
    : null;
  const watch = useCacheExpiryWatch({ chatId, estimate, selection, warningEnabled }, liveClock);
  if (watch.toastWarmUntil === null) return null;
  return <CacheExpiryToast onDismiss={watch.dismissToast} />;
}
