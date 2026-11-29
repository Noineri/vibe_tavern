import { create } from "zustand";
import type { ModelCatalogStatus, ModelOracleNotice } from "@vibe-tavern/api-contracts";
import { getModelCatalogStatus, refreshModelCatalog } from "../api/model-oracle-api.js";
import { refreshProviderModelCachesAction } from "./api-actions/provider-actions.js";

interface ModelOracleStoreDeps {
  readStatus: typeof getModelCatalogStatus;
  refresh: typeof refreshModelCatalog;
  refreshProviderCaches: (ids: readonly string[]) => Promise<void>;
}

interface ModelOracleState {
  status: ModelCatalogStatus | null;
  isReading: boolean;
  isRefreshing: boolean;
  /** Transport errors are distinct from a valid server status with a catalog error. */
  requestError: "status" | "refresh" | null;
  readStatus: (signal?: AbortSignal) => Promise<void>;
  refresh: () => Promise<void>;
  handleNotice: (notice: ModelOracleNotice) => Promise<void>;
}

export function createModelOracleStore(deps: ModelOracleStoreDeps = {
  readStatus: getModelCatalogStatus,
  refresh: refreshModelCatalog,
  refreshProviderCaches: refreshProviderModelCachesAction,
}) {
  return create<ModelOracleState>((set) => {
    let readRevision = 0;
    let terminalNoticeRevision = 0;
    let refreshInFlight: Promise<void> | undefined;

    return {
      status: null,
      isReading: false,
      isRefreshing: false,
      requestError: null,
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
      async handleNotice(notice) {
        if (notice.kind === "status") {
          ++readRevision;
          // A start frame can arrive before the manual POST's terminal response.
          if (!notice.status.loading) ++terminalNoticeRevision;
          set({ status: notice.status, isReading: false, requestError: null });
        } else if (notice.kind === "cache-changed") {
          await deps.refreshProviderCaches(notice.providerProfileIds);
        }
      },
    };
  });
}

export const useModelOracleStore = createModelOracleStore();
