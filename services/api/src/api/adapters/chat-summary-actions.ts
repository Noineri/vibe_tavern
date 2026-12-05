import type { StoreContainer } from "@vibe-tavern/db";
import { brandId, type ChatId } from "@vibe-tavern/domain";
import type { ChatSummaryService } from "../../domain/chat/chat-summary-service.js";
import type { SessionRuntime } from "../../runtime/session/session-runtime.js";
import { notFound } from "../../shared/errors.js";
import type { ChatSummaryRuntimeApi } from "../contract/chat-summary-contracts.js";
import type { ChatRuntimeApi } from "../contract/runtime-api.js";

export function createChatSummaryActions(
  stores: StoreContainer,
  runtime: SessionRuntime,
  service: ChatSummaryService,
): ChatSummaryRuntimeApi & Pick<ChatRuntimeApi, "updateMemorySettings"> {
  return {
    async listChatSummaries(chatId) {
      const chat = await stores.chats.getById(chatId);
      if (!chat) throw notFound("Chat", `Chat '${chatId}' was not found.`);
      return stores.chatSummaries.listByChatBranch(chat.id, chat.activeBranchId);
    },
    // SUM-3b: reorder over the active branch (same scope as the archive read).
    async reorderChatSummaries(chatId, body) {
      const chat = await stores.chats.getById(chatId);
      if (!chat) throw notFound("Chat", `Chat '${chatId}' was not found.`);
      await stores.chatSummaries.reorder(chat.id, chat.activeBranchId, body.orderedIds);
      return stores.chatSummaries.listByChatBranch(chat.id, chat.activeBranchId);
    },
    async createChatSummary(chatId, body) {
      const chat = await stores.chats.getById(chatId);
      if (!chat) throw notFound("Chat", `Chat '${chatId}' was not found.`);
      const summary = await stores.chatSummaries.create({ chatId: chat.id, branchId: chat.activeBranchId, ...body });
      return { summary, snapshot: await runtime.buildSummaryResponse(brandId<ChatId>(chatId)) };
    },
    async updateChatSummaryRecord(_chatId, summaryId, body) {
      const summary = await stores.chatSummaries.update(summaryId, body);
      return { summary, snapshot: await runtime.buildSummaryResponse(brandId<ChatId>(summary.chatId)) };
    },
    async deleteChatSummaryRecord(chatId, summaryId) {
      await stores.chatSummaries.delete(summaryId);
      return { ok: true, snapshot: await runtime.buildSummaryResponse(brandId<ChatId>(chatId)) };
    },
    estimateChatSummaryBudget: (chatId, body, signal) => service.estimateChatSummaryBudget({ chatId, ...body, signal }),
    generateChatSummary: (chatId, body) => service.startManualSummary({ chatId, ...body }),
    getManualSummaryRun: (chatId) => service.getManualSummaryRun(chatId),
    stopManualSummary: (chatId) => service.stopManualSummary(chatId),
    summarizeChat: (chatId, { providerProfileId, model, maxMessages }, signal) =>
      service.summarizeChat({ chatId, providerProfileId, model, maxMessages, signal }),
    saveChatSummary: (chatId, body) => service.saveChatSummary({ chatId, summary: body.summary }),
    async updateMemorySettings(chatId, body) {
      const chat = await stores.chats.getById(chatId);
      if (!chat) throw notFound("Chat", `Chat '${chatId}' was not found.`);
      const autoSummaryConfig = body.autoSummaryConfig
        ? { ...chat.autoSummaryConfig, ...body.autoSummaryConfig }
        : undefined;
      await stores.chats.updateMemorySettings(chatId, { messageHistoryLimit: body.messageHistoryLimit, autoSummaryConfig });
      // Both settings live on the chat row. The config response also keeps
      // the RP preview invalidation path for messageHistoryLimit intact.
      return runtime.buildConfigPatchResponse(brandId<ChatId>(chatId), { activeChat: true });
    },
  };
}
