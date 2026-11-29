import {
  modelCatalogStatusSchema,
  modelCatalogRefreshResponseSchema,
  modelOracleNoticeSchema,
  type ModelOracleNotice,
} from "@vibe-tavern/api-contracts";
import type { ModelOracleService } from "../../domain/providers/model-oracle-service.js";
import type { ModelOracleApi } from "../contract/model-oracle-api.js";
import { internal } from "../../shared/errors.js";

/** Validated settings projection over the existing owner, never another cache. */
export class ModelOracleAdapter implements ModelOracleApi {
  constructor(private readonly oracle: Pick<ModelOracleService, "getStatus" | "refresh" | "subscribe">) {}

  getModelCatalogStatus = () => {
    try {
      return modelCatalogStatusSchema.parse(this.oracle.getStatus());
    } catch {
      // Neither unexpected private fields nor raw owner errors reach app.onError.
      throw internal("Model catalog status is unavailable.");
    }
  };

  refreshModelCatalog = async () => {
    try {
      return modelCatalogRefreshResponseSchema.parse(await this.oracle.refresh());
    } catch {
      throw internal("Model catalog refresh is unavailable.");
    }
  };

  subscribeModelOracleNotices = (listener: (notice: ModelOracleNotice) => void) =>
    this.oracle.subscribe((notice) => {
      const parsed = modelOracleNoticeSchema.safeParse(notice);
      if (parsed.success) listener(parsed.data);
      else console.warn("[model-oracle] Dropped an invalid notice.");
    });
}
