import type { ModelCatalogStatus, ModelOracleNotice } from "@vibe-tavern/api-contracts";

/** Application-settings surface, deliberately outside Miniapp RuntimeApi. */
export interface ModelOracleApi {
  getModelCatalogStatus(): ModelCatalogStatus;
  /** Explicit consent to load; routing comes exclusively from saved settings. */
  refreshModelCatalog(): Promise<ModelCatalogStatus>;
  subscribeModelOracleNotices(listener: (notice: ModelOracleNotice) => void): () => void;
}
