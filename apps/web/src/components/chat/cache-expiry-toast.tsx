import { useEffect } from "react";
import { PROVIDER_AUTH_KIND } from "@vibe-tavern/domain";
import { toast } from "sonner";
import { useChatQuotaModel } from "../../hooks/chat-quota-model.js";
import { useIsMobile } from "../../hooks/use-mobile.js";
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
 * toast-under-modal incident) — no z-index of its own, so placement follows
 * the app's mobile canon (top-center ≤768px, bottom-right otherwise). On
 * desktop the advisory additionally carries a per-toast bottom lift equal
 * to the owning pane's measured composer stack height: the shared
 * bottom-right viewport would otherwise sit on the composer's Send/Cancel
 * end at real composer heights (multiline drafts, queue/prefill rows,
 * attachments, UI scale all grow the stack). The lift is measured geometry
 * from the pane's ResizeObserver measure — never a fixed-height guess — and
 * only this advisory toast carries it, so ordinary toasts keep their
 * baseline when no advisory is displayed. The toast id follows the ledger's
 * scoped deadline, so equal timestamps in distinct chats do not update each
 * other's toast; the hook's once-per-window gate stays regardless. Manual
 * dismiss is the toaster's own close affordance (`duration: Infinity` —
 * sonner v2.0.8 option surface) wired back into the hook gate, and unmount
 * or window turnover dismisses the open toast.
 */
export function ActiveChatCacheExpiryToast({ advisories = tabAdvisories, composerHeight = 0 }: { advisories?: CacheExpiryAdvisories; composerHeight?: number }) {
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
  const isMobile = useIsMobile();
  const message = t("quota_chat_cache_toast");
  // The hook's dismiss callback is scoped to the window and stays stable
  // across clock ticks, so the presentation effect does not re-fire on ticks.
  // Desktop clearance (ORR-67): lift the advisory's bottom above the mounted
  // composer while the advisory is displayed. The lift rides the same-id
  // update path, so composer growth re-lifts in place without reissuing;
  // shrinkage, mobile, and zero height all resolve back to marginBottom 0 —
  // the toaster baseline — and the key is always present so a same-id update
  // can never leak a stale lift.
  const lift = !isMobile && composerHeight > 0 ? composerHeight : 0;
  useEffect(() => {
    if (toastId === null) return;
    toast(message, {
      id: toastId,
      duration: Infinity,
      dismissible: true,
      closeButton: true,
      style: { marginBottom: lift },
      onDismiss: dismissToast,
    });
    return () => {
      toast.dismiss(toastId);
    };
  }, [toastId, message, dismissToast, lift]);
  return null;
}
