export const CHAT_EXPORT_FORMAT = {
  jsonl: "jsonl",
  txt: "txt",
  md: "md",
} as const;

export type ChatExportFormat = (typeof CHAT_EXPORT_FORMAT)[keyof typeof CHAT_EXPORT_FORMAT];

export interface ChatExportOutput {
  content: string;
  title: string;
  format: ChatExportFormat;
  fileName: string;
  mimeType: string;
  contentDisposition: string;
}

export const CHAT_EXPORT_MIME_TYPES: Record<ChatExportFormat, string> = {
  jsonl: "application/x-ndjson; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
};

const MAX_EXPORT_FILENAME_CODE_POINTS = 120;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const FORBIDDEN_FILENAME_CHARS_RE = /[<>:"/\\|?*]/g;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;

function stripTrailingDotsAndSpaces(value: string): string {
  return value.replace(/[. ]+$/g, "");
}

function guardWindowsReservedName(value: string): string {
  const dotIndex = value.indexOf(".");
  const stem = dotIndex === -1 ? value : value.slice(0, dotIndex);
  return WINDOWS_RESERVED_BASENAME_RE.test(stem) ? `_${value}` : value;
}

/**
 * Produce a filesystem-safe basename that preserves Unicode letters, digits,
 * spaces, punctuation allowed by Windows/POSIX, and emoji while excluding
 * control characters, path separators, reserved device names, and trailing
 * dots/spaces.
 */
export function sanitizeExportFilename(rawTitle: string, fallback = "chat"): string {
  let cleaned = rawTitle
    .replace(CONTROL_CHARS_RE, " ")
    .replace(FORBIDDEN_FILENAME_CHARS_RE, "_")
    .replace(/\s+/g, " ")
    .trim();

  cleaned = stripTrailingDotsAndSpaces(cleaned.replace(/^[. ]+/g, ""));
  if (!cleaned) return fallback;

  const codePoints = Array.from(cleaned);
  if (codePoints.length > MAX_EXPORT_FILENAME_CODE_POINTS) {
    cleaned = stripTrailingDotsAndSpaces(codePoints.slice(0, MAX_EXPORT_FILENAME_CODE_POINTS).join(""));
  }
  if (!cleaned) return fallback;

  return guardWindowsReservedName(cleaned);
}

/** Build the full download filename (`<sanitized-title>.<format>`). */
export function buildChatExportFileName(rawTitle: string, format: ChatExportFormat): string {
  return `${sanitizeExportFilename(rawTitle)}.${format}`;
}

function encodeRfc5987ValueChars(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function toAsciiFallbackStem(sanitized: string, fallback = "chat"): string {
  const ascii = sanitized
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._]+|[._]+$/g, "");
  if (!ascii) return fallback;
  return guardWindowsReservedName(ascii);
}

/**
 * Build an RFC 6266 / RFC 5987 Content-Disposition header carrying both a safe
 * ASCII fallback filename and the exact UTF-8 Unicode filename.
 */
export function buildChatExportContentDisposition(rawTitle: string, format: ChatExportFormat): string {
  const stem = sanitizeExportFilename(rawTitle);
  const asciiFallback = `${toAsciiFallbackStem(stem)}.${format}`;
  const utf8FileName = `${stem}.${format}`;
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeRfc5987ValueChars(utf8FileName)}`;
}

/**
 * Extract and re-sanitize the download filename from a Content-Disposition
 * header, preferring RFC 5987 `filename*` and enforcing the expected extension.
 */
export function parseContentDispositionFileName(
  header: string | null,
  expectedExtension: ChatExportFormat,
): string | null {
  if (!header) return null;

  let candidate: string | null = null;
  const extendedMatch = header.match(/(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;\r\n]+)/i);
  if (extendedMatch?.[1]) {
    const raw = extendedMatch[1].trim().replace(/^"(.*)"$/, "$1");
    try {
      candidate = decodeURIComponent(raw);
    } catch {
      candidate = null;
    }
  }

  if (candidate === null) {
    const plainMatch = header.match(/(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;\r\n]+))/i);
    candidate = (plainMatch?.[1] ?? plainMatch?.[2] ?? "").trim() || null;
  }

  if (candidate === null) return null;

  const baseName = candidate.split(/[\\/]/).pop() ?? "";
  const suffix = `.${expectedExtension}`;
  const stem = baseName.toLowerCase().endsWith(suffix.toLowerCase())
    ? baseName.slice(0, -suffix.length)
    : baseName;
  return `${sanitizeExportFilename(stem)}.${expectedExtension}`;
}
