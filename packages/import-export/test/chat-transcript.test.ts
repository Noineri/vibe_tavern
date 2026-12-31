// hygiene:allow-abs-path-inputs — synthetic attachment filename tests directory-prefix stripping
import { describe, expect, test } from "bun:test";
import {
  serializeChatTranscriptMarkdown,
  serializeChatTranscriptTxt,
} from "../src/chats/chat-transcript.js";
import { serializeSillyTavernChat } from "../src/chats/st-chat.js";

describe("serializeChatTranscriptTxt and serializeChatTranscriptMarkdown", () => {
  test("returns empty string for empty history", () => {
    expect(serializeChatTranscriptTxt({ title: "Empty", messages: [] })).toBe("");
    expect(serializeChatTranscriptMarkdown({ title: "Empty", messages: [] })).toBe("");
  });

  test("preserves multiline dialogue, Unicode, emoji, Markdown, code fences, and distinguishes system rows", () => {
    const messages = [
      {
        role: "system" as const,
        speakerName: "System",
        content: "Сцена начинается у ворот.",
      },
      {
        role: "user" as const,
        speakerName: "Игрок",
        content: "Привет!\nВторая строка с эмодзи 🌙",
      },
      {
        role: "assistant" as const,
        speakerName: "System",
        content: "Ответ с **жирным** текстом:\n\n```ts\nconst ok = true;\n```",
      },
    ];

    const txt = serializeChatTranscriptTxt({ title: "Зимний рынок", messages });
    expect(txt).toBe([
      "[System]:",
      "Сцена начинается у ворот.",
      "",
      "Игрок:",
      "Привет!",
      "Вторая строка с эмодзи 🌙",
      "",
      "System:",
      "Ответ с **жирным** текстом:",
      "",
      "```ts",
      "const ok = true;",
      "```",
      "",
    ].join("\n"));

    const md = serializeChatTranscriptMarkdown({ title: "Зимний рынок", messages });
    expect(md).toBe([
      "# Зимний рынок",
      "",
      "## [System]",
      "",
      "Сцена начинается у ворот.",
      "",
      "---",
      "",
      "## Игрок",
      "",
      "Привет!",
      "Вторая строка с эмодзи 🌙",
      "",
      "---",
      "",
      "## System",
      "",
      "Ответ с **жирным** текстом:",
      "",
      "```ts",
      "const ok = true;",
      "```",
      "",
    ].join("\n"));
  });

  test("renders readable attachment labels without leaking directories or empty text noise", () => {
    const messages = [
      {
        role: "user" as const,
        speakerName: "Alice",
        content: "   ",
        attachments: [
          { name: "C:/private/maps/winter_map.png", type: "image" as const, mimeType: "image/png" },
          { name: "", type: "audio" as const, mimeType: "audio/ogg" },
        ],
      },
      {
        role: "assistant" as const,
        speakerName: "Bob",
        content: "See note below.",
        attachments: [
          { name: "notes [draft]*1.md", type: "file" as const, mimeType: "text/markdown" },
        ],
      },
    ];

    const txt = serializeChatTranscriptTxt({ messages });
    expect(txt).toContain("Alice:\n[image: winter_map.png]\n[audio: audio/ogg]");
    expect(txt).not.toContain("C:/private/maps");
    expect(txt).toContain("Bob:\nSee note below.\n\n[file: notes [draft]*1.md]");

    const md = serializeChatTranscriptMarkdown({ messages });
    expect(md).toContain("## Alice\n\n*\\[image: winter_map.png\\]*\n*\\[audio: audio/ogg\\]*");
    expect(md).toContain("## Bob\n\nSee note below.\n\n*\\[file: notes \\[draft\\]\\*1.md\\]*");
    expect(md).not.toContain("C:/private/maps");
  });

  test("escapes HTML-like tags and Markdown metacharacters in Markdown headings and attachments", () => {
    const title = "<Room> [tag](https://example.test) *bold* _it_ ~s~ `code` ###";
    const speaker = "<Alex>";
    const messages = [
      {
        role: "assistant" as const,
        speakerName: speaker,
        content: "Line in body.",
        attachments: [
          { name: "clip<1>.png", type: "image" as const, mimeType: "image/png" },
        ],
      },
      {
        role: "user" as const,
        speakerName: "Bob #",
        content: "Reply.",
      },
    ];

    const txt = serializeChatTranscriptTxt({ title, messages });
    expect(txt).toContain("<Alex>:\nLine in body.\n\n[image: clip<1>.png]");
    expect(txt).toContain("Bob #:\nReply.");

    const md = serializeChatTranscriptMarkdown({ title, messages });
    expect(md).toContain(
      "# \\<Room\\> \\[tag\\](https://example.test) \\*bold\\* \\_it\\_ \\~s\\~ \\`code\\` \\#\\#\\#",
    );
    expect(md).toContain("## \\<Alex\\>");
    expect(md).toContain("*\\[image: clip\\<1\\>.png\\]*");
    expect(md).toContain("## Bob \\#");

    const html = Bun.markdown.html(md);
    expect(html).toContain(
      "<h1>&lt;Room&gt; [tag](https://example.test) *bold* _it_ ~s~ `code` ###</h1>",
    );
    expect(html).toContain("<h2>&lt;Alex&gt;</h2>");
    expect(html).toContain("<h2>Bob #</h2>");
    expect(html).toContain("[image: clip&lt;1&gt;.png]");
    expect(html).not.toContain("<Alex>");
    expect(html).not.toContain("<Room>");
    expect(html).not.toContain("<a href=");
  });

  test("keeps long history order and JSONL alternate swipes intact", () => {
    const count = 120;
    const transcriptMessages = Array.from({ length: count }, (_, idx) => ({
      role: idx % 2 === 0 ? ("user" as const) : ("assistant" as const),
      speakerName: idx % 2 === 0 ? "Alice" : "Bob",
      content: `Turn ${idx}`,
    }));

    const txt = serializeChatTranscriptTxt({ messages: transcriptMessages });
    const md = serializeChatTranscriptMarkdown({ title: "Long", messages: transcriptMessages });
    expect(txt.indexOf("Turn 0")).toBeLessThan(txt.indexOf("Turn 119"));
    expect(md.indexOf("Turn 0")).toBeLessThan(md.indexOf("Turn 119"));
    expect(txt.match(/Turn \d+/g)).toHaveLength(count);
    expect(md.match(/Turn \d+/g)).toHaveLength(count);

    const jsonl = serializeSillyTavernChat({
      userName: "Alice",
      characterName: "Bob",
      messages: [
        { name: "Alice", isUser: true, isSystem: false, content: "Hello", sendDate: "1000" },
        { name: "Bob", isUser: false, isSystem: false, content: "Chosen", sendDate: "1001", swipes: ["Alt", "Chosen"], swipeId: 1 },
      ],
    });
    const parsedLines = jsonl.split("\n").map((line) => JSON.parse(line));
    expect(parsedLines[0]).toEqual({ user_name: "Alice", character_name: "Bob" });
    expect(parsedLines[2]).toMatchObject({ mes: "Chosen", swipes: ["Alt", "Chosen"], swipe_id: 1 });
  });
});
