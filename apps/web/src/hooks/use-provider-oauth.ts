import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProviderOAuthAccountSummary, ProviderOAuthFlowStatus, ProviderOAuthLoginResponse } from "@vibe-tavern/api-contracts";
import { cancelProviderOAuthLogin, providerOAuthLaunchUrl, readProviderOAuthFlow, startProviderOAuthLogin } from "../api/provider-api.js";
import { RpcError } from "../api/unwrap.js";
import { refreshProviderOAuthStatusAction } from "../stores/api-actions/provider-actions.js";
import { useProviderDataStore } from "../stores/provider-data-store.js";

const POLL_MS = 1_000;
const pageVisible = () => document.visibilityState !== "hidden";

export type ProviderOAuthEditorState =
  | { kind: "idle" | "starting" | "cancelling" }
  | { kind: "waiting"; launchUrl: string }
  | { kind: "terminal"; result: ProviderOAuthFlowStatus }
  | { kind: "error"; reason: "local_only" | "request_failed" };

const IDLE = { kind: "idle" } as const;

interface Attempt {
  abort: AbortController;
  login?: ProviderOAuthLoginResponse;
  timer?: ReturnType<typeof setTimeout>;
  reading?: boolean;
  stopListening?: () => void;
}
interface EditorLease {
  mounted: boolean;
  attempt?: Attempt;
}

function abandon(lease: EditorLease, attempt: Attempt): void {
  if (lease.attempt !== attempt) return;
  lease.attempt = undefined;
  attempt.abort.abort();
  if (attempt.timer !== undefined) clearTimeout(attempt.timer);
  attempt.stopListening?.();
}

function errorState(error: unknown): ProviderOAuthEditorState {
  return { kind: "error", reason: error instanceof RpcError && error.status === 403 ? "local_only" : "request_failed" };
}

function cancelInBackground(flowId: string): Promise<void> {
  // If delivery failed, the server lifetime still expires; never revive a discarded editor.
  return cancelProviderOAuthLogin(flowId).then(() => undefined, () => undefined);
}

/** A separate lease for each draft/profile/preset/auth-kind identity. A stale
 * browser response can neither launch a tab nor edit the newly active draft. */
export function useProviderOAuth(scope: string | null, onSignedIn: (account: ProviderOAuthAccountSummary, newRegistration: boolean) => void) {
  const lease = useMemo<EditorLease>(() => ({ mounted: false }), [scope]);
  const callback = useRef(onSignedIn);
  const cancelling = useRef<EditorLease | null>(null);
  const [view, setView] = useState<{ lease: EditorLease; state: ProviderOAuthEditorState }>();

  useLayoutEffect(() => { callback.current = onSignedIn; }, [onSignedIn]);
  useLayoutEffect(() => {
    lease.mounted = scope !== null;
    return () => {
      lease.mounted = false;
      const attempt = lease.attempt;
      if (!attempt) return;
      abandon(lease, attempt);
      if (attempt.login) void cancelInBackground(attempt.login.flowId);
    };
  }, [lease, scope]);

  const start = useCallback(async (accountId?: string) => {
    if (!lease.mounted || lease.attempt || cancelling.current === lease) return;
    const attempt: Attempt = { abort: new AbortController() };
    lease.attempt = attempt;
    const current = () => lease.mounted && lease.attempt === attempt;
    const show = (state: ProviderOAuthEditorState) => setView({ lease, state });
    show({ kind: "starting" });
    try {
      // Do not abort the allocation request on editor changes: if VT already
      // made a flow, its reply lets us cancel it without ever opening it.
      const login = await startProviderOAuthLogin(accountId);
      if (!current()) return await cancelInBackground(login.flowId);
      attempt.login = login;
      const launchUrl = providerOAuthLaunchUrl(login);
      show({ kind: "waiting", launchUrl });
      try {
        // `noopener` can make even a successful window.open return null. Keep
        // the manual navigation link available instead of guessing popup state.
        window.open(launchUrl, "_blank", "noopener,noreferrer");
      } catch {
        // Automatic launch is optional; the same validated path is shown as a link.
      }

      const expiresAt = Date.parse(login.expiresAt);
      const read = async () => {
        if (!current() || attempt.reading || !pageVisible()) return;
        attempt.reading = true;
        try {
          const result = await readProviderOAuthFlow(login.flowId, attempt.abort.signal);
          if (!current()) return;
          if (result.status === "waiting" && Date.now() < expiresAt) {
            if (pageVisible()) {
              attempt.timer = setTimeout(() => void read(), Math.min(POLL_MS, Math.max(0, expiresAt - Date.now())));
            }
            return;
          }
          if (result.status === "signed_in" && accountId !== undefined && result.account.accountId !== accountId) {
            throw new Error("The returned account did not match the selected account.");
          }
          abandon(lease, attempt);
          show({ kind: "terminal", result: result.status === "waiting" ? { flowId: login.flowId, status: "expired" } : result });
          if (result.status === "signed_in") callback.current(result.account, accountId === undefined);
        } catch (error) {
          if (!current()) return;
          abandon(lease, attempt);
          show(errorState(error));
          void cancelInBackground(login.flowId);
        } finally {
          attempt.reading = false;
        }
      };
      const onVisibility = () => {
        if (attempt.timer !== undefined) clearTimeout(attempt.timer);
        if (pageVisible()) void read();
      };
      document.addEventListener("visibilitychange", onVisibility);
      attempt.stopListening = () => document.removeEventListener("visibilitychange", onVisibility);
      void read();
    } catch (error) {
      if (!current()) return;
      abandon(lease, attempt);
      show(errorState(error));
      if (attempt.login) void cancelInBackground(attempt.login.flowId);
    }
  }, [lease]);

  const cancel = useCallback(async () => {
    const attempt = lease.attempt;
    if (!lease.mounted || !attempt) return;
    abandon(lease, attempt);
    if (!attempt.login) {
      setView({ lease, state: IDLE });
      return;
    }
    cancelling.current = lease;
    setView({ lease, state: { kind: "cancelling" } });
    try {
      const result = await cancelProviderOAuthLogin(attempt.login.flowId);
      if (lease.mounted) setView({ lease, state: { kind: "terminal", result } });
      // A returned signed_in here means a provider-side commit already won.
      // An explicitly cancelled editor never selects that account on its own.
    } catch (error) {
      if (lease.mounted) setView({ lease, state: errorState(error) });
    } finally {
      if (cancelling.current === lease) cancelling.current = null;
    }
  }, [lease]);

  return { state: view?.lease === lease ? view.state : IDLE, start, cancel };
}

/** Read the server's safe overview, not a browser hostname heuristic. */
export function useProviderOAuthStatus(enabled: boolean) {
  const status = useProviderDataStore((state) => state.oauthStatus);
  const [readError, setReadError] = useState(false);
  const life = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    const controller = life.current;
    if (!controller) return;
    setReadError(false);
    try {
      await refreshProviderOAuthStatusAction(controller.signal);
    } catch {
      if (!controller.signal.aborted) setReadError(true);
    }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    life.current = controller;
    void refresh();
    const onVisibility = () => { if (pageVisible()) void refresh(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      controller.abort();
      life.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, refresh]);
  return { status: enabled ? status : null, readError: enabled && readError, refresh };
}
