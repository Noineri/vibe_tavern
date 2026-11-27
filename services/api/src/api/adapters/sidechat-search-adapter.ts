import type { StoreContainer } from "@vibe-tavern/db";
import type { SidechatSearchQuery, SidechatSearchResponse } from "@vibe-tavern/api-contracts";
import { loadSidechatSearch, type SidechatSearchDeps } from "../../domain/sidechat/sidechat-search.js";
import type { SidechatSearchRuntimeApi } from "../contract/sidechat-search-api.js";

/** Store-only bridge; ownership, cursors and safe wire projection stay in the domain service. */
export class SidechatSearchAdapter implements SidechatSearchRuntimeApi {
  private readonly deps: SidechatSearchDeps;

  constructor(stores: StoreContainer) {
    this.deps = { store: stores.experienceCopilot, chats: stores.chats };
  }

  agentThreadSearch = (threadId: string, query: SidechatSearchQuery): Promise<SidechatSearchResponse> =>
    loadSidechatSearch(this.deps, threadId, query);
}
