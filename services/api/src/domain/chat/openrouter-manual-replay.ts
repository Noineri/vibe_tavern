import { isOpenRouterMoney } from "@vibe-tavern/domain";
import type { OpenRouterRequest } from "@vibe-tavern/db";
import type { OpenRouterPreparedReplay } from "../../infrastructure/ai/provider-execution-types.js";

/** The manual warm intent as the HTTP contract and the runtime manual actions carry it
 * (`chatOpenRouterManualWarmIntentSchema`). `requestId` no longer targets a message to replay:
 * it names the state the action was offered for — `null` is an empty branch, otherwise the id
 * of the branch's last message at the offer — and `sameIntent` still compares it. */
export interface ManualReplayIntent {
  actionId: string;
  requestId: string | null;
  branchId: string;
  profileId: string;
  model: string;
  route: string;
}

/** The identity fields both row purposes share: the route pin's echo (provider, the pin, the
 * service tier, the endpoint tag) and the dispatch binding (profile credential, key revision). */
function matchesReplayIdentity(candidate: OpenRouterPreparedReplay, row: OpenRouterRequest): boolean {
  return !!row.provider && row.pinMismatch !== true && row.serviceTier === candidate.serviceTier
    && (row.endpointTag === null || row.endpointTag === candidate.routeTag)
    && row.providerProfileId === candidate.providerProfileId && row.keyRevision === candidate.keyRevision;
}

/** A saved replay receipt may seed an automatic replay episode only when it matches the prepared
 * body on every identity field the dispatch will re-verify: same branch, a chat-purpose row with
 * answer evidence, the same prepared route and tier, the same profile credential revision. */
export function matchingReplayForeground(candidate: OpenRouterPreparedReplay, row: OpenRouterRequest | undefined): row is OpenRouterRequest & { branchId: string } {
  return !!row?.branchId && row.purpose === "chat" && !!row.generationId && isOpenRouterMoney(row.cost)
    && Number.isSafeInteger(row.inputTokens) && (row.inputTokens ?? 0) > 0 && matchesReplayIdentity(candidate, row);
}

/** The manual hit's warm-purpose half (the report's step 7): the click's own ledger row anchors the
 * new series on the same identity fields and the same cost-and-answer evidence, without the
 * generation id — the capture's requestId IS the warm row's id, and the reported counts it classified
 * the hit from ride the row. */
export function matchingManualWarmForeground(candidate: OpenRouterPreparedReplay, row: OpenRouterRequest | undefined): row is OpenRouterRequest & { branchId: string } {
  return !!row?.branchId && row.purpose === "warm" && isOpenRouterMoney(row.cost)
    && Number.isSafeInteger(row.inputTokens) && (row.inputTokens ?? 0) > 0 && matchesReplayIdentity(candidate, row);
}
