import {
  buildChatExportContentDisposition,
  buildChatExportFileName,
  CHAT_EXPORT_FORMAT,
  CHAT_EXPORT_MIME_TYPES,
  parseStoredAttachments,
  type AttachmentType,
  type ChatExportFormat,
  type ChatExportOutput,
  type ChatId,
  type MessageRole,
  type PersonaId,
} from "@vibe-tavern/domain";
import {
  serializeChatTranscriptMarkdown,
  serializeChatTranscriptTxt,
  serializeSillyTavernChat,
  type ChatTranscriptAttachment,
} from "@vibe-tavern/import-export";
import type { StoreContainer } from "@vibe-tavern/db";
import { notFound } from "../../shared/errors.js";

export interface ChatExportResolver {
  getCharacter(characterId: string): Promise<{ name: string }>;
  getPersona(
    personaId: string,
  ): Promise<{ id: string; name: string; description: string } | null>;
}

export interface ChatExportDeps {
  stores: StoreContainer;
  resolver: ChatExportResolver;
  resolveDefaultPersonaId(): Promise<PersonaId>;
}

const KNOWN_ATTACHMENT_TYPES = new Set<AttachmentType>(["image", "file", "video", "audio"]);

function toTranscriptAttachments(rawJson: string | null | undefined): ChatTranscriptAttachment[] | undefined {
  const parsed = parseStoredAttachments(rawJson);
  if (!parsed || parsed.length === 0) return undefined;
  return parsed.map((attachment) => ({
    name: typeof attachment.name === "string" ? attachment.name : "",
    type: KNOWN_ATTACHMENT_TYPES.has(attachment.type) ? attachment.type : "file",
    mimeType: typeof attachment.mimeType === "string" ? attachment.mimeType : "application/octet-stream",
  }));
}

async function resolveChatNames(
  deps: ChatExportDeps,
  characterId: string,
  personaId: string | null,
): Promise<{ characterName: string; userName: string }> {
  let characterName = "Assistant";
  try {
    characterName = (await deps.resolver.getCharacter(characterId)).name;
  } catch { /* character may have been deleted; keep the default "Assistant" name */ }
  const persona = await deps.resolver.getPersona(
    personaId ?? (await deps.resolveDefaultPersonaId()) as string,
  );
  const userName = persona?.name ?? "User";
  return { characterName, userName };
}

async function loadChatExportSnapshot(
  deps: ChatExportDeps,
  chatId: string,
) {
  const chat = await deps.stores.chats.getById(chatId as ChatId);
  if (!chat) {
    throw notFound("Chat", `Chat '${chatId}' was not found.`);
  }
  const [messages, variantsByMessage, names] = await Promise.all([
    deps.stores.messages.getMessages(chat.activeBranchId),
    deps.stores.messages.getVariantsByBranch(chat.activeBranchId),
    resolveChatNames(deps, chat.characterId, chat.personaId),
  ]);

  const entries = messages.map((message) => {
    const variants = variantsByMessage.get(message.id) ?? [];
    const selectedVariant = variants.find((variant) => variant.isSelected);
    const swipes = variants.length > 1 ? variants.map((variant) => variant.content) : undefined;
    const swipeId = selectedVariant?.variantIndex ?? 0;
    const role: MessageRole =
      message.role === "user" ? "user" : message.role === "system" ? "system" : "assistant";
    const attachments = toTranscriptAttachments(
      selectedVariant?.attachmentsJson ?? message.attachmentsJson ?? null,
    );
    return {
      role,
      speakerName: role === "user" ? names.userName : role === "system" ? "System" : names.characterName,
      jsonlName: role === "user" ? names.userName : names.characterName,
      content: selectedVariant?.content ?? message.content,
      sendDate: message.createdAt,
      swipes,
      swipeId: swipes ? swipeId : undefined,
      attachments,
    };
  });

  return {
    title: chat.title,
    userName: names.userName,
    characterName: names.characterName,
    entries,
  };
}

export async function exportChat(
  deps: ChatExportDeps,
  chatId: string,
  format: ChatExportFormat,
): Promise<ChatExportOutput> {
  const snapshot = await loadChatExportSnapshot(deps, chatId);
  let content: string;
  if (format === CHAT_EXPORT_FORMAT.jsonl) {
    content = serializeSillyTavernChat({
      userName: snapshot.userName,
      characterName: snapshot.characterName,
      messages: snapshot.entries.map((entry) => ({
        name: entry.jsonlName,
        isUser: entry.role === "user",
        isSystem: entry.role === "system",
        content: entry.content,
        sendDate: entry.sendDate,
        swipes: entry.swipes,
        swipeId: entry.swipeId,
      })),
    });
  } else if (format === CHAT_EXPORT_FORMAT.txt) {
    content = serializeChatTranscriptTxt({
      title: snapshot.title,
      messages: snapshot.entries.map((entry) => ({
        role: entry.role,
        speakerName: entry.speakerName,
        content: entry.content,
        attachments: entry.attachments,
      })),
    });
  } else {
    content = serializeChatTranscriptMarkdown({
      title: snapshot.title,
      messages: snapshot.entries.map((entry) => ({
        role: entry.role,
        speakerName: entry.speakerName,
        content: entry.content,
        attachments: entry.attachments,
      })),
    });
  }

  return {
    content,
    title: snapshot.title,
    format,
    fileName: buildChatExportFileName(snapshot.title, format),
    mimeType: CHAT_EXPORT_MIME_TYPES[format],
    contentDisposition: buildChatExportContentDisposition(snapshot.title, format),
  };
}

export async function exportChatJsonl(
  deps: ChatExportDeps,
  chatId: string,
): Promise<string> {
  return (await exportChat(deps, chatId, CHAT_EXPORT_FORMAT.jsonl)).content;
}
