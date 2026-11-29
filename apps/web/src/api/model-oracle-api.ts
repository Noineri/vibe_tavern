import {
  modelCatalogRefreshRequestSchema,
  modelCatalogRefreshResponseSchema,
  modelCatalogStatusSchema,
  modelOracleNoticeSchema,
  type ModelCatalogStatus,
  type ModelOracleNotice,
} from "@vibe-tavern/api-contracts";
import { appendTokenQuery } from "../lib/mobile-token.js";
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

/** Native EventSource reconnects; every server handshake lets the caller reconcile. */
export function subscribeToModelOracle(
  { onReady, onNotice }: ModelOracleSubscription,
  connect: (url: string) => NoticeSource = (url) => new EventSource(url),
): () => void {
  const source = connect(appendTokenQuery(oracleUrl("events")));
  const ready = () => onReady?.();
  const notice = (event: Event) => {
    if (!(event instanceof MessageEvent) || typeof event.data !== "string") return;
    let decoded: unknown;
    try { decoded = JSON.parse(event.data); }
    catch { return; }
    const parsed = modelOracleNoticeSchema.safeParse(decoded);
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
