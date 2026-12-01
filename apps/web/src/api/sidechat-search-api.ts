/**
 * fork #1 of apps/web/src/api/agent-feed-api.ts — a bounded paged RPC read.
 * Differences: sidechat-only capability, literal q/opaque before, flat stale
 * contract, encoded thread scope and native AbortSignal. No full-list fallback,
 * grammar copy, response re-parser, automatic continuation or stale restart.
 */
import {
  sidechatSearchStaleErrorSchema,
  type SidechatSearchQuery,
  type SidechatSearchResponse,
  type SidechatSearchStaleError as SidechatSearchStaleWire,
} from "@vibe-tavern/api-contracts";
import { client } from "./client.js";
import { errorFromBody, unwrapRpc, type RpcErrorBody } from "./unwrap.js";

/** Numeric convenience at the wire edge; an omitted limit stays server-owned. */
export type SidechatSearchPageQuery = Omit<SidechatSearchQuery, "limit"> & Partial<Pick<SidechatSearchQuery, "limit">>;

export class SidechatSearchStaleError extends Error {
  constructor(message: string, readonly code: SidechatSearchStaleWire["code"], readonly historyEpoch: number) {
    super(message);
    this.name = "SidechatSearchStaleError";
  }
}

/** Search one existing selected session. Callers own cancellation/generations;
 * cursors and query text are echoed, never decoded, normalized or broadened. */
export async function getSidechatSearchPage(
  threadId: string,
  query: SidechatSearchPageQuery,
  signal?: AbortSignal,
): Promise<SidechatSearchResponse> {
  const response = await client.api.agent.threads[":threadId"].search.$get({
    // Hono substitutes path params verbatim, unlike query values.
    param: { threadId: encodeURIComponent(threadId) },
    query: {
      q: query.q,
      ...(query.before !== undefined ? { before: query.before } : {}),
      ...(query.limit !== undefined ? { limit: String(query.limit) } : {}),
    },
  }, signal === undefined ? undefined : { init: { signal } });
  if (!response.ok && response.status === 409) {
    // Read once: typed stale and ordinary conflicts consume the SAME body.
    const body = await response.json().catch(() => null) as RpcErrorBody | null;
    const stale = sidechatSearchStaleErrorSchema.safeParse(body);
    if (stale.success) {
      throw new SidechatSearchStaleError(stale.data.error, stale.data.code, stale.data.historyEpoch);
    }
    throw errorFromBody(body, response.status);
  }
  const page = await unwrapRpc(response);
  if (page.threadId !== threadId) throw new Error("The search response does not belong to the requested thread.");
  return page;
}
