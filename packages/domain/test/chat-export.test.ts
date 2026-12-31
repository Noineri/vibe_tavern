import { describe, expect, test } from "bun:test";
import {
  buildChatExportContentDisposition,
  buildChatExportFileName,
  CHAT_EXPORT_FORMAT,
  CHAT_EXPORT_MIME_TYPES,
  parseContentDispositionFileName,
  sanitizeExportFilename,
} from "../src/chat-export.js";

describe("sanitizeExportFilename", () => {
  test("preserves Cyrillic, CJK, accented Latin, and emoji", () => {
    expect(sanitizeExportFilename("Зимний рынок ❄️")).toBe("Зимний рынок ❄️");
    expect(sanitizeExportFilename("東京 Café")).toBe("東京 Café");
  });

  test("replaces forbidden path and filesystem characters without dropping Unicode", () => {
    expect(sanitizeExportFilename('Глава 1: "Начало" / путь?')).toBe("Глава 1_ _Начало_ _ путь_");
  });

  test("strips control characters, collapses whitespace, and trims leading/trailing dots and spaces", () => {
    expect(sanitizeExportFilename("  ..Чат\r\n  номер\t1...  ")).toBe("Чат номер 1");
  });

  test("guards Windows reserved device names", () => {
    expect(sanitizeExportFilename("CON")).toBe("_CON");
    expect(sanitizeExportFilename("nul.notes")).toBe("_nul.notes");
    expect(sanitizeExportFilename("com1")).toBe("_com1");
  });

  test("falls back when empty after cleaning and truncates by Unicode code points", () => {
    expect(sanitizeExportFilename("   ...\r\n  ")).toBe("chat");
    const longEmoji = "🔥".repeat(150);
    const cleaned = sanitizeExportFilename(longEmoji);
    expect(Array.from(cleaned)).toHaveLength(120);
  });
});

describe("Content-Disposition and filename helpers", () => {
  test("builds full export filenames and UTF-8 MIME types", () => {
    expect(buildChatExportFileName("Зимний рынок", CHAT_EXPORT_FORMAT.txt)).toBe("Зимний рынок.txt");
    expect(buildChatExportFileName("Зимний рынок", CHAT_EXPORT_FORMAT.md)).toBe("Зимний рынок.md");
    expect(CHAT_EXPORT_MIME_TYPES.txt).toBe("text/plain; charset=utf-8");
    expect(CHAT_EXPORT_MIME_TYPES.md).toBe("text/markdown; charset=utf-8");
    expect(CHAT_EXPORT_MIME_TYPES.jsonl).toBe("application/x-ndjson; charset=utf-8");
  });

  test("round-trips Unicode titles through RFC 5987 Content-Disposition", () => {
    const header = buildChatExportContentDisposition("Зимний рынок (1)!", "md");
    expect(header).toContain('filename="1.md"');
    expect(header).toContain("filename*=UTF-8''");
    expect(parseContentDispositionFileName(header, "md")).toBe("Зимний рынок (1)!.md");
  });

  test("falls back to safe ASCII filename and rejects path traversal", () => {
    const header = buildChatExportContentDisposition("Кириллица", "txt");
    expect(header).toContain('filename="chat.txt"');
    expect(parseContentDispositionFileName('attachment; filename="../../secret.exe"', "txt")).toBe("secret.exe.txt");
    expect(parseContentDispositionFileName('attachment; filename*=UTF-8\'\'..%2F..%2Fnote.txt', "txt")).toBe("note.txt");
    expect(parseContentDispositionFileName(null, "md")).toBeNull();
  });

  test("preserves dots inside chat titles when parsing Content-Disposition", () => {
    const header = buildChatExportContentDisposition("Глава 1. Начало", "md");
    expect(parseContentDispositionFileName(header, "md")).toBe("Глава 1. Начало.md");
  });
});
