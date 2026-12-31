// hygiene:allow-abs-path-inputs — synthetic attachment name asserts directory-prefix stripping
import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  createDb,
  ChatStore,
  MessageStore,
  characters,
  type StoreClock,
  type StoreIdGenerator,
} from "@vibe-tavern/db";
import {
  brandId,
  parseContentDispositionFileName,
  type ChatExportFormat,
  type ChatId,
  type PersonaId,
  type PromptPresetId,
} from "@vibe-tavern/domain";
import { createChatRoutes } from "../src/api/routes/chat.js";
import type { ChatRuntimeApi } from "../src/api/contract/runtime-api.js";
import { exportChat, importJson } from "../src/runtime/session/session-runtime-import-export.js";
import type { CharacterRecord } from "../src/domain/character/character-runtime.js";
import {
  domainErrorToJson,
  httpStatusForDomainError,
  isDomainError,
} from "../src/shared/errors.js";
import { makeImportExportDeps } from "./import-test-builders.js";
import { makeSessionSnapshot } from "./insights-test-builders.js";
import { strictTestDouble } from "./strict-test-double.js";

const FIXED_NOW = "2026-12-29T00:00:00.000Z";
let clockTick = 0;
const testClock: StoreClock = {
  now() {
    clockTick += 1;
    return new Date(Date.parse(FIXED_NOW) + clockTick).toISOString();
  },
};

let idCounters = new Map<string, number>();
const testIdGen: StoreIdGenerator = {
  next(prefix: string) {
    const n = (idCounters.get(prefix) ?? 0) + 1;
    idCounters.set(prefix, n);
    return `${prefix}_test_${String(n).padStart(4, "0")}`;
  },
};

type Db = Awaited<ReturnType<typeof createDb>>;

let db: Db;
let chatStore: ChatStore;
let messageStore: MessageStore;

beforeEach(async () => {
  db = await createDb(":memory:");
  clockTick = 0;
  idCounters = new Map();
  chatStore = new ChatStore(db, { clock: testClock, idGenerator: testIdGen });
  messageStore = new MessageStore(db, { clock: testClock, idGenerator: testIdGen });
  db.insert(characters).values({
    id: "char_bot",
    name: "Алиса",
    description: "",
    alternateGreetingsJson: "[]",
    extensionsJson: "{}",
    tagsJson: "[]",
    status: "active",
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  }).run();
});

function buildApp() {
  const deps = makeImportExportDeps({
    chats: chatStore,
    messages: messageStore,
    resolver: {
      getCharacter: async () => strictTestDouble<CharacterRecord>({
        id: brandId("char_bot"),
        name: "Алиса",
        description: "",
        systemPrompt: "",
      }, "chat-export character"),
      getPersona: async () => ({
        id: "persona_1",
        name: "Игрок",
        description: "",
      }),
    },
    resolveDefaultPersonaId: async () => brandId<PersonaId>("persona_1"),
    resolveDefaultPromptPresetId: async () => brandId<PromptPresetId>("preset_1"),
    getSnapshot: async () => makeSessionSnapshot(),
  });

  const runtime = strictTestDouble<ChatRuntimeApi>({
    exportChat: (chatId: string, format: ChatExportFormat) => exportChat(deps, chatId, format),
  }, "chat-export runtime");

  const app = new Hono();
  app.onError((err, c) => {
    if (isDomainError(err)) {
      return c.json(
        domainErrorToJson(err),
        httpStatusForDomainError(err) as 400 | 401 | 404 | 409 | 422 | 500 | 502 | 503 | 507,
      );
    }
    throw err;
  });
  app.route("/", createChatRoutes(runtime));
  return { app, deps };
}

describe("chat export routes (JSONL, TXT, MD)", () => {
  test("exports requested inactive chat B without leaking chat A, inactive branches, unselected swipes, reasoning, or internal metadata", async () => {
    const { app, deps } = buildApp();

    const chatA = await chatStore.createChat({ characterId: "char_bot", title: "Active Chat A", promptPresetId: null });
    await messageStore.addMessage({
      chatId: chatA.id,
      branchId: chatA.activeBranchId,
      role: "user",
      authorType: "user",
      content: "DECOY_FROM_CHAT_A",
    });

    const chatB = await chatStore.createChat({ characterId: "char_bot", title: "Зимний рынок", promptPresetId: null });
    await messageStore.addMessage({
      chatId: chatB.id,
      branchId: chatB.activeBranchId,
      role: "system",
      authorType: "system",
      content: "Снег падает на площадь.",
    });
    const userMsg = await messageStore.addMessage({
      chatId: chatB.id,
      branchId: chatB.activeBranchId,
      role: "user",
      authorType: "user",
      content: "Первая строка\nВторая строка ❄️",
    });
    const assistantMsg = await messageStore.addMessage({
      chatId: chatB.id,
      branchId: chatB.activeBranchId,
      role: "assistant",
      authorType: "assistant",
      content: "Выбранный вариант с **Markdown**",
      reasoning: "HIDDEN_CHAIN_OF_THOUGHT",
    });
    await messageStore.addVariant(
      assistantMsg.id,
      "UNSELECTED_SWIPE_DECOY",
      "stop",
      "HIDDEN_SWIPE_REASONING",
    );
    await messageStore.selectVariant(assistantMsg.id, 0);

    const attachmentMsg = await messageStore.addMessage({
      chatId: chatB.id,
      branchId: chatB.activeBranchId,
      role: "assistant",
      authorType: "assistant",
      content: "",
      attachmentsJson: JSON.stringify([
        {
          id: "att_row_secret",
          assetId: "asset_row_secret",
          type: "image",
          name: "row_hidden.png",
          mimeType: "image/png",
          sizeBytes: 12,
        },
      ]),
    });
    await messageStore.addVariant(
      attachmentMsg.id,
      "",
      "stop",
      "HIDDEN_ATTACHMENT_REASONING",
      undefined,
      "model_secret",
      "preset_secret",
      null,
      null,
      null,
      null,
      JSON.stringify([
        {
          id: "att_variant_secret",
          assetId: "asset_variant_secret",
          type: "image",
          name: "C:/private/assets/lantern.png",
          mimeType: "image/png",
          sizeBytes: 42,
          description: "HIDDEN_VISION_DESCRIPTION",
          imageGen: {
            mode: "generate",
            profileId: "profile_secret_id",
            model: "secret-image-model",
            prompt: "HIDDEN_IMAGEGEN_PROMPT",
            params: {},
          },
        },
      ]),
    );

    const altBranch = await chatStore.forkBranch(chatB.id, userMsg.id, "alt");
    await messageStore.addMessage({
      chatId: chatB.id,
      branchId: altBranch.id,
      role: "assistant",
      authorType: "assistant",
      content: "DECOY_FROM_OTHER_BRANCH",
    });

    const chatC = await chatStore.createChat({ characterId: "char_bot", title: "Зимний рынок", promptPresetId: null });
    await messageStore.addMessage({
      chatId: chatC.id,
      branchId: chatC.activeBranchId,
      role: "user",
      authorType: "user",
      content: "DUPLICATE_TITLE_CHAT_C_BODY",
    });

    const txtRes = await app.request(`/api/chats/${chatB.id}/export.txt`);
    expect(txtRes.status).toBe(200);
    expect(txtRes.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(parseContentDispositionFileName(txtRes.headers.get("Content-Disposition"), "txt")).toBe("Зимний рынок.txt");
    const txt = await txtRes.text();
    expect(txt).toContain("[System]:\nСнег падает на площадь.");
    expect(txt).toContain("Игрок:\nПервая строка\nВторая строка ❄️");
    expect(txt).toContain("Алиса:\nВыбранный вариант с **Markdown**");
    expect(txt).toContain("Алиса:\n[image: lantern.png]");
    for (const forbidden of [
      "DECOY_FROM_CHAT_A",
      "DECOY_FROM_OTHER_BRANCH",
      "DUPLICATE_TITLE_CHAT_C_BODY",
      "UNSELECTED_SWIPE_DECOY",
      "HIDDEN_CHAIN_OF_THOUGHT",
      "HIDDEN_SWIPE_REASONING",
      "HIDDEN_ATTACHMENT_REASONING",
      "HIDDEN_VISION_DESCRIPTION",
      "HIDDEN_IMAGEGEN_PROMPT",
      "profile_secret_id",
      "att_variant_secret",
      "asset_variant_secret",
      "C:/private/assets",
      "row_hidden.png",
      chatB.id,
      chatB.activeBranchId,
      assistantMsg.id,
    ]) {
      expect(txt).not.toContain(forbidden);
    }

    const mdRes = await app.request(`/api/chats/${chatB.id}/export.md`);
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(parseContentDispositionFileName(mdRes.headers.get("Content-Disposition"), "md")).toBe("Зимний рынок.md");
    const md = await mdRes.text();
    expect(md).toContain("# Зимний рынок");
    expect(md).toContain("## [System]\n\nСнег падает на площадь.");
    expect(md).toContain("## Алиса\n\nВыбранный вариант с **Markdown**");
    expect(md).toContain("## Алиса\n\n*\\[image: lantern.png\\]*");
    expect(md).not.toContain("DECOY_FROM_CHAT_A");
    expect(md).not.toContain("UNSELECTED_SWIPE_DECOY");
    expect(md).not.toContain("HIDDEN_CHAIN_OF_THOUGHT");
    expect(md).not.toContain("asset_variant_secret");
    expect(md).not.toContain("DUPLICATE_TITLE_CHAT_C_BODY");

    // Duplicate-titled chat C resolves strictly by its own ID.
    const chatCRes = await app.request(`/api/chats/${chatC.id}/export.txt`);
    expect(chatCRes.status).toBe(200);
    expect(await chatCRes.text()).toContain("DUPLICATE_TITLE_CHAT_C_BODY");

    // JSONL keeps alternate swipes + selected index, gains B's UTF-8 filename, and re-imports cleanly.
    const jsonlRes = await app.request(`/api/chats/${chatB.id}/export.jsonl`);
    expect(jsonlRes.status).toBe(200);
    expect(jsonlRes.headers.get("Content-Type")).toBe("application/x-ndjson; charset=utf-8");
    expect(parseContentDispositionFileName(jsonlRes.headers.get("Content-Disposition"), "jsonl")).toBe("Зимний рынок.jsonl");
    const jsonl = await jsonlRes.text();
    const lines = jsonl.split("\n").map((line) => JSON.parse(line));
    expect(lines[3]).toMatchObject({
      mes: "Выбранный вариант с **Markdown**",
      swipes: ["Выбранный вариант с **Markdown**", "UNSELECTED_SWIPE_DECOY"],
      swipe_id: 0,
    });

    const targetChat = await chatStore.createChat({ characterId: "char_bot", title: "Target", promptPresetId: null });
    const reimportDeps = makeImportExportDeps({
      chats: chatStore,
      messages: messageStore,
      chatApp: {
        createChat: async () => ({ id: brandId<ChatId>(targetChat.id), activeBranchId: targetChat.activeBranchId }),
      },
      getSnapshot: async () => makeSessionSnapshot(),
    });
    await importJson(reimportDeps, {
      fileName: "Зимний рынок.jsonl",
      jsonText: jsonl,
      chatId: chatB.id,
      lean: true,
    });
    const importedMsgs = await messageStore.getMessages(targetChat.activeBranchId);
    const importedAssistant = importedMsgs.find((m) => m.role === "assistant");
    expect(importedAssistant).toBeTruthy();
    const importedVariants = await messageStore.getVariants(importedAssistant!.id);
    expect(importedVariants.map((v) => v.content)).toEqual([
      "Выбранный вариант с **Markdown**",
      "UNSELECTED_SWIPE_DECOY",
    ]);
    expect(importedVariants.find((v) => v.isSelected)?.variantIndex).toBe(0);

    // Readable transcript files are NOT accepted as importable chat formats.
    await expect(
      importJson(deps, { fileName: "Зимний рынок.txt", jsonText: txt, chatId: chatB.id }),
    ).rejects.toThrow();
    await expect(
      importJson(deps, { fileName: "Зимний рынок.md", jsonText: md, chatId: chatB.id }),
    ).rejects.toThrow();
  });

  test("exports full history beyond viewport size in exact order", async () => {
    const { app } = buildApp();
    const chat = await chatStore.createChat({ characterId: "char_bot", title: "Long History", promptPresetId: null });
    const total = 105;
    await messageStore.addMessagesBatch(
      Array.from({ length: total }, (_, idx) => ({
        chatId: chat.id,
        branchId: chat.activeBranchId,
        role: idx % 2 === 0 ? "user" : "assistant",
        authorType: idx % 2 === 0 ? "user" : "assistant",
        variants: [{ content: `Message_${idx}`, isSelected: true }],
      })),
    );

    const txt = await (await app.request(`/api/chats/${chat.id}/export.txt`)).text();
    const md = await (await app.request(`/api/chats/${chat.id}/export.md`)).text();
    expect(txt.match(/Message_\d+/g)).toHaveLength(total);
    expect(md.match(/Message_\d+/g)).toHaveLength(total);
    expect(txt.indexOf("Message_0")).toBeLessThan(txt.indexOf("Message_104"));
    expect(md.indexOf("Message_0")).toBeLessThan(md.indexOf("Message_104"));
  });

  test("returns 404 JSON for missing chats and unknown export formats", async () => {
    const { app } = buildApp();
    const missing = await app.request("/api/chats/nonexistent/export.txt");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Content-Type")).toContain("application/json");
    expect(await missing.json()).toMatchObject({ error: { kind: "NotFound" } });

    const unknown = await app.request("/api/chats/nonexistent/export.docx");
    expect(unknown.status).toBe(404);
  });
});
