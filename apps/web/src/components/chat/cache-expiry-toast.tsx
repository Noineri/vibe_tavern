import { useEffect } from "react";
import { PROVIDER_AUTH_KIND } from "@vibe-tavern/domain";
import { toast } from "sonner";
import { useChatQuotaModel } from "../../hooks/chat-quota-model.js";
import { createCacheExpiryAdvisories, useCacheExpiryWatch, type CacheExpiryAdvisories } from "../../hooks/use-cache-expiry.js";
import { useT } from "../../i18n/context.js";
import { useChatStore } from "../../stores/chat-store.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { useProviderDataStore } from "../../stores/provider-data-store.js";

// One ledger per loaded tab, not per mount. Leaving the chat or reconnecting
// can replay the same estimate, but must not replay its advisory.
const tabAdvisories = createCacheExpiryAdvisories();

/**
 * Mounts the advisory in the active RP chat surface (both viewports — the
 * pane is shared). Scope mirrors `ChatQuotaDetailsForProfile` so the toast
 * watches exactly the quota the row renders: the estimate arrives through
 * the existing chat-quota model + per-chat SSE invalidation, no new fetch,
 * no provider I/O. The hook fires at most once per expiry window while the
 * warning preference, identity match, budget, active chat, and tab
 * visibility all hold.
 *
 * Presentation rides the app's single sonner mount (`AppToaster`, portaled
 * to <body> so toasts paint above modal overlays per the 2026-10-27
 * toast-under-modal incident) — no position, z-index, or breakpoint of its
 * own, so placement follows the app's mobile canon (top-center ≤768px,
 * bottom-right otherwise). The toast id follows the ledger's scoped deadline,
 * so equal timestamps in distinct chats do not update each other's toast;
 * the hook's once-per-window gate stays regardless. Manual
 * dismiss is the toaster's own close affordance (`duration: Infinity` —
 * sonner v2.0.8 option surface) wired back into the hook gate, and unmount
 * or window turnover dismisses the open toast.
 */
export function ActiveChatCacheExpiryToast({ advisories = tabAdvisories }: { advisories?: CacheExpiryAdvisories }) {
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
  const { toastId, dismissToast } = useCacheExpiryWatch({ advisories, chatId, estimate, selection, warningEnabled });
  const { t } = useT();
  const message = t("quota_chat_cache_toast");
  // The hook's dismiss callback is scoped to the window and stays stable
  // across clock ticks, so the presentation effect does not re-fire on ticks.
  useEffect(() => {
    if (toastId === null) return;
    toast(message, {
      id: toastId,
      duration: Infinity,
      dismissible: true,
      closeButton: true,
      onDismiss: dismissToast,
    });
    return () => {
      toast.dismiss(toastId);
    };
  }, [toastId, message, dismissToast]);
  return null;
}
