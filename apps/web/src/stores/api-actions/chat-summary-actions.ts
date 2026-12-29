import type { ChatId } from "@vibe-tavern/domain";
import {
  createChatSummary,
  deleteChatSummary,
  generateChatSummary,
  listChatSummaries,
  reorderChatSummaries,
  saveChatSummary,
  summarizeChat,
  updateChatSummary,
  updateMemorySettings,
} from "../../api/chat-api.js";
import type { AutoSummaryConfig, ChatSummaryRecord } from "../../api/types.js";
import { settleSummaryGenerated } from "../../lib/chat-summary-settlement.js";
import { useChatNotifications } from "../chat-notifications-store.js";
import { syncChatSnapshotIfActive, syncSnapshot } from "./chat-snapshot-sync.js";

export async function summarizeChatAction(chatId: ChatId, input: Parameters<typeof summarizeChat>[1]): Promise<{ summary: string }> {
  const result = await summarizeChat(chatId, input);
  syncSnapshot(result.snapshot);
  return { summary: result.summary };
}

export async function saveChatSummaryAction(chatId: ChatId, summary: string): Promise<{ summary: string }> {
  const result = await saveChatSummary(chatId, summary);
  syncSnapshot(result.snapshot);
  return { summary: result.summary };
}

export async function listChatSummariesAction(chatId: ChatId): Promise<ChatSummaryRecord[]> {
  return listChatSummaries(chatId);
}

// SUM-3b: manual reorder — returns the fresh (server-ordered) list.
export async function reorderChatSummariesAction(chatId: ChatId, orderedIds: string[]): Promise<ChatSummaryRecord[]> {
  return reorderChatSummaries(chatId, orderedIds);
}

export async function createChatSummaryAction(chatId: ChatId, input: Parameters<typeof createChatSummary>[1]): Promise<ChatSummaryRecord> {
  const result = await createChatSummary(chatId, input);
  syncSnapshot(result.snapshot);
  return result.summary;
}

export async function updateChatSummaryAction(chatId: ChatId, summaryId: string, input: Parameters<typeof updateChatSummary>[2]): Promise<ChatSummaryRecord> {
  const result = await updateChatSummary(chatId, summaryId, input);
  syncSnapshot(result.snapshot);
  return result.summary;
}

export async function deleteChatSummaryAction(chatId: ChatId, summaryId: string): Promise<void> {
  const result = await deleteChatSummary(chatId, summaryId);
  syncSnapshot(result.snapshot);
}

export async function generateChatSummaryAction(chatId: ChatId, input: Parameters<typeof generateChatSummary>[1], signal?: AbortSignal): Promise<ChatSummaryRecord> {
  const release = useChatNotifications.getState().retain(chatId);
  let settled = false;
  try {
    const result = await generateChatSummary(chatId, input, { signal });
    syncChatSnapshotIfActive(chatId, result.snapshot);
    if (result.attemptId) {
      settleSummaryGenerated({
        chatId,
        summaryId: result.chatSummary.id,
        label: result.chatSummary.label ?? "",
        source: "manual",
        attemptId: result.attemptId,
      });
      release({ attemptId: result.attemptId, summaryId: result.chatSummary.id, immediate: true });
    } else {
      release(result.chatSummary.id);
    }
    settled = true;
    return result.chatSummary;
  } finally {
    if (!settled) release({ immediate: true });
  }
}

export async function updateMemorySettingsAction(chatId: ChatId, input: { messageHistoryLimit?: number; autoSummaryConfig?: Partial<AutoSummaryConfig> }): Promise<void> {
  const snapshot = await updateMemorySettings(chatId, input);
  syncSnapshot(snapshot);
}
