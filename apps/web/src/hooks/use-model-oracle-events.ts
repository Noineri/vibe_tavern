import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { getT } from "../i18n/locale-helpers.js";
import { useModelOracleStore } from "../stores/model-oracle-store.js";
import { useSessionStore } from "../stores/session-store.js";

const connectOracle = useModelOracleStore.getState().connect;
const notifyFallback = (message: string) => { toast.info(message); };
const RECENT_NOTICE_LIMIT = 1024;

/** One app lease, shared with the settings block; no reconnect on locale changes. */
export function useModelOracleEvents(enabled: boolean, connect = connectOracle, notify = notifyFallback): void {
  const revoked = useSessionStore((state) => state.revoked);
  const seen = useRef(new Set<string>());
  useEffect(() => {
    if (!enabled || revoked) return;
    return connect(({ eventId, modelId, requested, accepted }) => {
      const events = seen.current;
      if (useSessionStore.getState().revoked || events.has(eventId)) return;
      events.add(eventId);
      if (events.size > RECENT_NOTICE_LIMIT) {
        const oldest = events.values().next();
        if (!oldest.done) events.delete(oldest.value);
      }
      const t = getT();
      notify(t("reasoning_effort_fallback_notice", { model: modelId, requested, accepted }));
    });
  }, [connect, enabled, notify, revoked]);
}
