import { create } from "zustand";
import type { ModelCatalogStatus, ModelOracleNotice } from "@vibe-tavern/api-contracts";
import { getModelCatalogStatus, refreshModelCatalog, subscribeToModelOracle } from "../api/model-oracle-api.js";
import { refreshProviderModelCachesAction } from "./api-actions/provider-actions.js";

interface ModelOracleStoreDeps {
  readStatus: typeof getModelCatalogStatus;
  refresh: typeof refreshModelCatalog;
  refreshProviderCaches: (ids: readonly string[], options?: { signal?: AbortSignal }) => Promise<void>;
  subscribe?: typeof subscribeToModelOracle;
}

type FallbackObserver = (notice: Extract<ModelOracleNotice, { kind: "effort-fallback" }>) => void;

interface ModelOracleState {
  status: ModelCatalogStatus | null;
  isReading: boolean;
  isRefreshing: boolean;
  /** Transport errors are distinct from a valid server status with a catalog error. */
  requestError: "status" | "refresh" | null;
  readStatus: (signal?: AbortSignal) => Promise<void>;
  refresh: () => Promise<void>;
  handleNotice: (notice: ModelOracleNotice, signal?: AbortSignal) => Promise<void>;
  /** Each mounted consumer owns a lease, not another event stream or cache. */
  connect: (onFallback?: FallbackObserver) => () => void;
}

export function createModelOracleStore(deps: ModelOracleStoreDeps = {
  readStatus: getModelCatalogStatus,
  refresh: refreshModelCatalog,
  refreshProviderCaches: refreshProviderModelCachesAction,
}) {
  return create<ModelOracleState>((set, get) => {
    let readRevision = 0;
    let terminalNoticeRevision = 0;
    let refreshInFlight: Promise<void> | undefined;
    const leases = new Map<symbol, FallbackObserver | undefined>();
    let connection: { controller: AbortController; disconnect: () => void } | undefined;

    return {
      status: null,
      isReading: false,
      isRefreshing: false,
      requestError: null,
      connect(onFallback) {
        const lease = Symbol();
        leases.set(lease, onFallback);
        if (!connection) {
          const controller = new AbortController();
          const current = { controller, disconnect: () => {} };
          connection = current;
          try {
            current.disconnect = (deps.subscribe ?? subscribeToModelOracle)({
              // Re-read after each handshake/reconnect to close the GET/SSE gap.
              onReady: () => { if (!controller.signal.aborted) void get().readStatus(controller.signal); },
              onNotice: (notice) => {
                if (controller.signal.aborted) return;
                if (notice.kind === "effort-fallback") {
                  for (const observer of [...leases.values()]) {
                    try { void Promise.resolve(observer?.(notice)).catch(() => console.warn("[model-oracle] Fallback observer failed.")); }
                    catch { console.warn("[model-oracle] Fallback observer failed."); }
                  }
                } else {
                  // A cache GET failure must not reject outside the event pump
                  // or replace valid catalog status with an invented error.
                  void get().handleNotice(notice, controller.signal).catch(() => {
                    if (!controller.signal.aborted) console.warn("[model-oracle] Provider cache refresh failed.");
                  });
                }
              },
            });
          } catch {
            console.warn("[model-oracle] Notice connection is unavailable.");
          }
          // Status is useful even before (or without) a live event connection.
          void get().readStatus(controller.signal);
        }
        return () => {
          if (!leases.delete(lease) || leases.size || !connection) return;
          const closing = connection;
          connection = undefined;
          closing.controller.abort();
          closing.disconnect();
        };
      },
      async readStatus(signal) {
        if (refreshInFlight || signal?.aborted) return;
        const read = ++readRevision;
        set({ isReading: true });
        try {
          const status = await deps.readStatus(signal);
          if (read === readRevision && !signal?.aborted) set({ status, requestError: null });
        } catch {
          if (read === readRevision && !signal?.aborted) set({ requestError: "status" });
        } finally {
          if (read === readRevision) set({ isReading: false });
        }
      },
      refresh() {
        if (refreshInFlight) return refreshInFlight;
        ++readRevision;
        const terminal = terminalNoticeRevision;
        refreshInFlight = Promise.resolve().then(deps.refresh).then((status) => {
          if (terminal === terminalNoticeRevision) set({ status, requestError: null });
        }).catch(() => {
          if (terminal === terminalNoticeRevision) set({ requestError: "refresh" });
        }).finally(() => {
          refreshInFlight = undefined;
          set({ isRefreshing: false });
        });
        set({ isReading: false, isRefreshing: true, requestError: null });
        return refreshInFlight;
      },
      async handleNotice(notice, signal) {
        if (signal?.aborted) return;
        if (notice.kind === "status") {
          ++readRevision;
          // A start frame can arrive before the manual POST's terminal response.
          if (!notice.status.loading) ++terminalNoticeRevision;
          set({ status: notice.status, isReading: false, requestError: null });
        } else if (notice.kind === "cache-changed") {
          if (signal) await deps.refreshProviderCaches(notice.providerProfileIds, { signal });
          else await deps.refreshProviderCaches(notice.providerProfileIds);
        }
      },
    };
  });
}

export const useModelOracleStore = createModelOracleStore();
