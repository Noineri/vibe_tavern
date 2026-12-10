import { DEFAULT_PROMPT_ORDER } from "@vibe-tavern/domain";
import { planHistoryCompaction } from "./compaction.js";
import { countHistoryTokens, formatRecentMessages } from "./history-token-count.js";
import { makeLayer } from "./layer-factory.js";
import { PROMPT_LAYER_ID, PROMPT_LAYER_PRIORITY, PROMPT_LAYER_SOURCE_TYPE } from "./prompt-layer-constants.js";
import type { PositionResolver } from "./resolvers/position-resolver.js";
import type { PromptAssemblyContext, PromptLayer } from "./types.js";

/** The cost shared by normal assembly and the pre-trim summary advisory. */
export function historyCompactionInput(context: PromptAssemblyContext, layers: readonly PromptLayer[]) {
  return {
    messages: context.chat.recentMessages,
    nonHistoryTokens: layers.reduce((sum, layer) => sum + layer.tokenCount, 0),
    contextBudget: context.config?.contextBudget,
    responseReserve: context.config?.responseReserve,
    countHistoryTokens,
  };
}

export function appendHistoryLayer(context: PromptAssemblyContext, resolver: PositionResolver, layers: PromptLayer[]) {
  const budget = historyCompactionInput(context, layers);
  const plan = planHistoryCompaction(budget);
  const recentMessagesForHistory = plan?.messages ?? budget.messages;
  const compactionSummary = plan && (
    `Kept ${recentMessagesForHistory.length} of ${budget.messages.length} recent messages ` +
    `(~${plan.preservedHistoryTokens} tokens after compaction, ` +
    (plan.totalBeforeCompaction === undefined ? "" : `${plan.totalBeforeCompaction} tokens before, `) +
    `budget ${budget.contextBudget}, responseReserve ${plan.responseReserve}).`
  );

  const historyText = formatRecentMessages(recentMessagesForHistory);
  if (historyText && resolver.enabled("chatHistory")) {
    layers.push(makeLayer({
      id: PROMPT_LAYER_ID.recentHistory,
      sourceType: PROMPT_LAYER_SOURCE_TYPE.chatHistory,
      sourceId: context.identity.chatId,
      sourceName: "Chat History",
      priority: PROMPT_LAYER_PRIORITY.recentHistory,
      subPosition: resolver.rank("chatHistory", DEFAULT_PROMPT_ORDER.chatHistory),
      text: historyText,
      tokenCount: countHistoryTokens(recentMessagesForHistory),
    }));
  }

  return { compactionSummary: compactionSummary ?? undefined, recentMessagesForHistory };
}
