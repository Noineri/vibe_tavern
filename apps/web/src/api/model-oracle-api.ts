import {
  modelCatalogRefreshRequestSchema,
  modelCatalogRefreshResponseSchema,
  modelCatalogStatusSchema,
  modelOracleNoticeSchema,
  type ModelCatalogStatus,
  type ModelOracleNotice,
} from "@vibe-tavern/api-contracts";
import { appendTokenQuery } from "../lib/mobile-token.js";
import { notificationStreamClient } from "../lib/notification-stream-client.js";
import { apiFetch, getGatewayBaseUrl } from "./client.js";
import { unwrapRpc } from "./unwrap.js";

function oracleUrl(path: "status" | "refresh" | "events"): string {
  return `${getGatewayBaseUrl()}/api/settings/model-oracle/${path}`;
}

export async function getModelCatalogStatus(signal?: AbortSignal): Promise<ModelCatalogStatus> {
  return modelCatalogStatusSchema.parse(await unwrapRpc(await apiFetch(oracleUrl("status"), { signal })));
}

export async function refreshModelCatalog(): Promise<ModelCatalogStatus> {
  const response = await apiFetch(oracleUrl("refresh"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(modelCatalogRefreshRequestSchema.parse({})),
  });
  return modelCatalogRefreshResponseSchema.parse(await unwrapRpc(response));
}

interface ModelOracleSubscription {
  onReady?: () => void;
  onNotice: (notice: ModelOracleNotice) => void;
}

type NoticeSource = Pick<EventTarget, "addEventListener" | "removeEventListener"> & { close: () => void };

/** Subscribes to oracle notices on the unified `/api/events` stream by default.
 *  The optional `connect` factory remains available as an injected test seam. */
export function subscribeToModelOracle(
  { onReady, onNotice }: ModelOracleSubscription,
  connect?: (url: string) => NoticeSource,
): () => void {
  if (!connect) {
    return notificationStreamClient.subscribe({
      onReady: () => onReady?.(),
      onModelOracle: (notice) => onNotice(notice),
    });
  }
  const source = connect(appendTokenQuery(`${getGatewayBaseUrl()}/api/events`));
  const ready = () => onReady?.();
  const notice = (event: Event) => {
    if (!(event instanceof MessageEvent) || typeof event.data !== "string") return;
    let decoded: unknown;
    try { decoded = JSON.parse(event.data); }
    catch { return; }
    const candidate = typeof decoded === "object" && decoded !== null && "type" in decoded && decoded.type === "model.oracle" && "notice" in decoded
      ? decoded.notice
      : decoded;
    const parsed = modelOracleNoticeSchema.safeParse(candidate);
    if (parsed.success) onNotice(parsed.data);
  };
  source.addEventListener("ready", ready);
  source.addEventListener("model.oracle", notice);
  return () => {
    source.removeEventListener("ready", ready);
    source.removeEventListener("model.oracle", notice);
    source.close();
  };
}
