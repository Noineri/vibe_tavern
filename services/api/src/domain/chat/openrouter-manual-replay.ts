import { isOpenRouterMoney } from "@vibe-tavern/domain";
import type { OpenRouterRequest } from "@vibe-tavern/db";
import type { OpenRouterPreparedReplay } from "../../infrastructure/ai/provider-execution-types.js";

/** The manual warm intent as the HTTP contract and the runtime manual actions carry it
 * (`chatOpenRouterManualWarmIntentSchema`). `requestId` identifies the target assistant message. */
export interface ManualReplayIntent {
  actionId: string;
  requestId: string;
  branchId: string;
  profileId: string;
  model: string;
  route: string;
}

/** A saved replay receipt may seed an automatic replay episode only when it matches the prepared
 * body on every identity field the dispatch will re-verify: same branch, a chat-purpose row with
 * answer evidence, the same prepared route and tier, the same profile credential revision. */
export function matchingReplayForeground(candidate: OpenRouterPreparedReplay, row: OpenRouterRequest | undefined): row is OpenRouterRequest & { branchId: string } {
  return !!row?.branchId && row.purpose === "chat" && !!row.generationId && isOpenRouterMoney(row.cost)
    && Number.isSafeInteger(row.inputTokens) && (row.inputTokens ?? 0) > 0 && !!row.provider
    && row.pinMismatch !== true && row.serviceTier === candidate.serviceTier && (row.endpointTag === null || row.endpointTag === candidate.routeTag)
    && row.providerProfileId === candidate.providerProfileId && row.keyRevision === candidate.keyRevision;
}
