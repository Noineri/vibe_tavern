import type { SidechatSearchQuery, SidechatSearchResponse } from "@vibe-tavern/api-contracts";

/** Bounded persisted-body search for an existing, selected sidechat session.
 * Query is parsed at the HTTP edge; credentials/owner hints never enter it.
 * No provider, session creation, full-history or model-context operation. */
export interface SidechatSearchRuntimeApi {
  agentThreadSearch: (threadId: string, query: SidechatSearchQuery) => Promise<SidechatSearchResponse>;
}
