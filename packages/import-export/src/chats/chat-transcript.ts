import type { AttachmentType, MessageRole } from "@vibe-tavern/domain";

export interface ChatTranscriptAttachment {
  name: string;
  type: AttachmentType;
  mimeType: string;
}

export interface ChatTranscriptMessage {
  role: MessageRole;
  speakerName: string;
  content: string;
  attachments?: ChatTranscriptAttachment[];
}

export interface ChatTranscriptOptions {
  title?: string;
  messages: ChatTranscriptMessage[];
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;

function normalizeSingleLine(value: string): string {
  return value.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
}

function resolveSpeakerLabel(message: ChatTranscriptMessage): string {
  if (message.role === "system") return "[System]";
  const cleaned = normalizeSingleLine(message.speakerName);
  if (cleaned) return cleaned;
  return message.role === "user" ? "User" : "Assistant";
}

function formatAttachmentLabel(attachment: ChatTranscriptAttachment): string {
  const baseName = normalizeSingleLine(attachment.name.split(/[\\/]/).pop() ?? "");
  if (baseName) return `[${attachment.type}: ${baseName}]`;
  const mimeType = normalizeSingleLine(attachment.mimeType);
  if (mimeType && mimeType !== "application/octet-stream") {
    return `[${attachment.type}: ${mimeType}]`;
  }
  return `[${attachment.type}]`;
}

function escapeMarkdownInlineText(value: string): string {
  return value.replace(/([\\*[\]<>`])/g, "\\$1");
}

function escapeMarkdownHeadingText(value: string): string {
  return value
    .replace(/([\\*_~`[\]<>])/g, "\\$1")
    .replace(/(^|\s)(#+)$/g, (_match, prefix: string, hashes: string) =>
      `${prefix}${hashes.replace(/#/g, "\\#")}`,
    );
}

function buildMessageBody(
  message: ChatTranscriptMessage,
  formatAttachment: (attachment: ChatTranscriptAttachment) => string,
): string {
  const attachments = message.attachments ?? [];
  const attachmentBlock = attachments.map(formatAttachment).join("\n");
  if (!attachmentBlock) return message.content;
  if (message.content.trim().length === 0) return attachmentBlock;
  return `${message.content}\n\n${attachmentBlock}`;
}

/**
 * Serialize ordered visible chat messages as a UTF-8 plain-text transcript.
 * Preserves authored text verbatim (including line breaks and Unicode), marks
 * system messages distinctly, and renders readable labels for attachments
 * without leaking internal IDs, file paths, or hidden reasoning.
 */
export function serializeChatTranscriptTxt(options: ChatTranscriptOptions): string {
  if (options.messages.length === 0) return "";

  const blocks = options.messages.map((message) => {
    const header = `${resolveSpeakerLabel(message)}:`;
    const body = buildMessageBody(message, formatAttachmentLabel);
    return body ? `${header}\n${body}` : header;
  });

  return `${blocks.join("\n\n")}\n`;
}

/**
 * Serialize ordered visible chat messages as a UTF-8 Markdown transcript with
 * clear speaker headings and verbatim Markdown bodies.
 */
export function serializeChatTranscriptMarkdown(options: ChatTranscriptOptions): string {
  if (options.messages.length === 0) return "";

  const title = options.title
    ? escapeMarkdownHeadingText(normalizeSingleLine(options.title))
    : "";
  const blocks = options.messages.map((message) => {
    const header =
      message.role === "system"
        ? "## [System]"
        : `## ${escapeMarkdownHeadingText(resolveSpeakerLabel(message))}`;
    const body = buildMessageBody(message, (attachment) => {
      const label = escapeMarkdownInlineText(formatAttachmentLabel(attachment));
      return `*${label}*`;
    });
    return body ? `${header}\n\n${body}` : header;
  });

  const prefix = title ? `# ${title}\n\n` : "";
  return `${prefix}${blocks.join("\n\n---\n\n")}\n`;
}
