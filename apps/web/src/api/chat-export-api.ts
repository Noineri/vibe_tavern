import {
  CHAT_EXPORT_FORMAT,
  CHAT_EXPORT_MIME_TYPES,
  parseContentDispositionFileName,
  type ChatExportFormat,
  type ChatId,
} from "@vibe-tavern/domain";
import { client } from "./client.js";

export interface DownloadedChatExport {
  text: string;
  fileName: string;
  mimeType: string;
}

export async function exportChat(chatId: ChatId, format: ChatExportFormat): Promise<DownloadedChatExport> {
  const param = { chatId };
  const response =
    format === CHAT_EXPORT_FORMAT.txt
      ? await client.api.chats[":chatId"]["export.txt"].$get({ param })
      : format === CHAT_EXPORT_FORMAT.md
        ? await client.api.chats[":chatId"]["export.md"].$get({ param })
        : await client.api.chats[":chatId"]["export.jsonl"].$get({ param });
  if (!response.ok) {
    let message = `Request failed: ${response.status}`;
    try {
      const body: unknown = await response.json();
      if (body && typeof body === "object" && "error" in body) {
        const err = (body as { error?: unknown }).error;
        if (typeof err === "string" && err.trim()) message = err;
        else if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
          message = (err as { message: string }).message;
        }
      }
    } catch { /* non-JSON error body; keep status message */ }
    throw new Error(message);
  }
  const fileName = parseContentDispositionFileName(response.headers.get("Content-Disposition"), format) ?? `chat.${format}`;
  return {
    text: await response.text(),
    fileName,
    mimeType: CHAT_EXPORT_MIME_TYPES[format],
  };
}

export async function exportChatJsonl(chatId: ChatId): Promise<string> {
  return (await exportChat(chatId, CHAT_EXPORT_FORMAT.jsonl)).text;
}
