import { useEffect, useState } from "react";
import type { ChatId } from "@vibe-tavern/domain";
import type { ChatSummaryBudget, EstimateChatSummaryBudgetInput } from "@vibe-tavern/api-contracts";
import { estimateChatSummaryBudget } from "../../api/chat-api.js";

export interface SummaryBudgetRequest {
  chatId: ChatId;
  input: EstimateChatSummaryBudgetInput;
}

const SUMMARY_BUDGET_SETTLE_MS = 250;

/** The caller memoizes the request over the current branch and prompt inputs
 * (including transcript/archive revisions), or passes null while unsettled.
 * Never paint a result for an old request, even before effect cleanup runs. */
export function useSummaryBudget(request: SummaryBudgetRequest | null): ChatSummaryBudget | null {
  const [settled, setSettled] = useState<{ request: SummaryBudgetRequest; budget: ChatSummaryBudget } | null>(null);

  useEffect(() => {
    if (!request) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      void estimateChatSummaryBudget(request.chatId, request.input, abort.signal).then((budget) => {
        if (abort.signal.aborted || budget.branchId !== request.input.branchId || budget.contextBudget !== request.input.contextBudget) return;
        setSettled({ request, budget });
      }, () => {
        // Advisory only: an unavailable estimate is not a pass or a run error.
        if (!abort.signal.aborted) setSettled(null);
      });
    }, SUMMARY_BUDGET_SETTLE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [request]);

  return settled && settled.request === request ? settled.budget : null;
}
