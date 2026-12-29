import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { PROVIDER_QUOTA_KIND } from "@vibe-tavern/domain";
import { useT } from "../i18n/context.js";
import { notificationStreamClient } from "../lib/notification-stream-client.js";
import { useQuotaStore } from "../stores/quota-store.js";
import { useProviderDataStore } from "../stores/provider-data-store.js";

// ────────────────────────────────────────────────────────────────────────────
// useQuotaEvents — quota adapter on the unified notification channel
// ────────────────────────────────────────────────────────────────────────────
// Shares the single tab-and-gateway `GET /api/events` stream with agent runs,
// model oracle, and chat notifications. Preserves event-id deduplication,
// toast wording, stream state updates, and refreshes loaded quota projections
// on every `ready` handshake (including reconnects) and balance invalidations.
// ────────────────────────────────────────────────────────────────────────────

/** Provider name for the toast, falling back to the id when the profile is unknown. */
function providerLabel(providerProfileId: string): string {
  const profile = useProviderDataStore.getState().profiles.find((entry) => entry.id === providerProfileId);
  return profile?.name ?? providerProfileId;
}

export function useQuotaEvents(): void {
  const { t } = useT();
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    const { ingestQuotaEvent, setStreamState } = useQuotaStore.getState();
    const unsubscribe = notificationStreamClient.subscribe({
      onStateChange: (next) => setStreamState(next),
      onReady: () => {
        setStreamState("open");
        const { entries, fetchQuota } = useQuotaStore.getState();
        for (const [providerProfileId, entry] of Object.entries(entries)) {
          if (entry.config?.kind === PROVIDER_QUOTA_KIND.windowed || entry.config?.kind === PROVIDER_QUOTA_KIND.balance) {
            void fetchQuota(providerProfileId);
          }
        }
      },
      onQuotaLowRemaining: ({ v: _v, type: _type, ...event }) => {
        if (!ingestQuotaEvent(event)) return;
        toast.warning(tRef.current("quota_low_remaining_toast", {
          provider: providerLabel(event.providerProfileId),
          window: event.windowLabel,
          remaining: Math.round(event.remainingPercent),
        }));
      },
      onQuotaWindowReset: ({ v: _v, type: _type, ...event }) => {
        if (!ingestQuotaEvent(event)) return;
        toast.success(tRef.current("quota_window_reset_toast", {
          provider: providerLabel(event.providerProfileId),
          window: event.windowLabel,
        }));
      },
      onQuotaBalanceUpdated: (event) => {
        const { entries, fetchQuota } = useQuotaStore.getState();
        const config = entries[event.providerProfileId]?.config;
        if (config?.kind === PROVIDER_QUOTA_KIND.windowed && config.displayEnabled) {
          // Refresh the persisted projection, not the upstream provider.
          void fetchQuota(event.providerProfileId);
        }
      },
    });

    return () => {
      unsubscribe();
      useQuotaStore.getState().setStreamState("closed");
    };
  }, []);
}
