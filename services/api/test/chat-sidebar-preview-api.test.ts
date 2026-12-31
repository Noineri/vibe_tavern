import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { characters, chats, chatBranches, messages, messageVariants, regexPresets, regexLinks, createStoreContainer } from "@vibe-tavern/db";
import { createChatRoutes } from "../src/api/routes/chat.js";
import type { ChatRuntimeApi } from "../src/api/contract/runtime-api.js";
import { strictTestDouble } from "./strict-test-double.js";
import { getSidebarChatPreviews } from "../src/domain/chat/chat-sidebar-preview.js";

const timestamp = "2025-01-01T00:00:00.000Z";

describe("sidebar preview API", () => {
  test("validates requests and returns scoped, selected, safe text without mutation", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "vt-sidebar-preview-"));
    const stores = await createStoreContainer(":memory:", dataRoot);
    stores.db.insert(characters).values([
      { id: "one", name: "One", createdAt: timestamp, updatedAt: timestamp },
      { id: "two", name: "Two", createdAt: timestamp, updatedAt: timestamp },
    ]).run();
    stores.db.insert(chats).values([
      { id: "first", characterId: "one", activeBranchId: "root", title: "First", createdAt: timestamp, updatedAt: timestamp },
      { id: "foreign", characterId: "two", activeBranchId: "other-root", title: "Foreign", createdAt: timestamp, updatedAt: timestamp },
    ]).run();
    stores.db.insert(chatBranches).values([
      { id: "root", chatId: "first", label: "Root", createdAt: timestamp },
      { id: "other-root", chatId: "foreign", label: "Root", createdAt: timestamp },
    ]).run();
    stores.db.insert(messages).values([
      { id: "message", chatId: "first", branchId: "root", position: 0, role: "assistant", authorType: "assistant", state: "complete", content: "base", createdAt: timestamp, updatedAt: timestamp },
      { id: "other-message", chatId: "foreign", branchId: "other-root", position: 0, role: "user", authorType: "user", state: "complete", content: "foreign", createdAt: timestamp, updatedAt: timestamp },
    ]).run();
    stores.db.insert(messageVariants).values({ id: "selected", messageId: "message", variantIndex: 0, content: "  Hello\n world  ", isSelected: 1, createdAt: timestamp }).run();
    const runtime = strictTestDouble<ChatRuntimeApi>({ getSidebarChatPreviews: (body) => getSidebarChatPreviews(stores, body) }, "sidebar preview runtime");
    const app = createChatRoutes(runtime);
    const request = (body: unknown) => app.request("/api/chats/sidebar-previews", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const before = await stores.chats.getChatListSummaries();
    const response = await request({ chatIds: ["first", "foreign", "missing"], characterId: "one" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ previews: [{ chatId: "first", branchId: "root", messageId: "message", text: "Hello world" }] });
    expect(await stores.chats.getChatListSummaries()).toEqual(before);
    stores.db.$client.run("UPDATE message_variants SET content = ? WHERE id = ?", ["*She smiles* and **waves**.", "selected"]);
    expect(await (await request({ chatIds: ["first"] })).json()).toEqual({ previews: [{ chatId: "first", branchId: "root", messageId: "message", text: "She smiles and waves." }] });
    stores.db.$client.run("UPDATE message_variants SET content = ? WHERE id = ?", ["_A quiet reply_", "selected"]);
    expect(await (await request({ chatIds: ["first"] })).json()).toEqual({ previews: [{ chatId: "first", branchId: "root", messageId: "message", text: "A quiet reply" }] });
    for (const unsafe of ["{{secret}}", "<details>hidden</details>", "![image](url)", "[link](url)", "*unclosed", "safe " + "x".repeat(4092)]) {
      stores.db.$client.run("UPDATE message_variants SET content = ? WHERE id = ?", [unsafe, "selected"]);
      expect(await (await request({ chatIds: ["first"] })).json()).toEqual({ previews: [] });
    }
    const emoji = String.fromCodePoint(0x1f600);
    stores.db.$client.run("UPDATE message_variants SET content = ? WHERE id = ?", [emoji.repeat(161), "selected"]);
    expect(await (await request({ chatIds: ["first"] })).json()).toEqual({ previews: [{ chatId: "first", branchId: "root", messageId: "message", text: emoji.repeat(160) }] });
    stores.db.insert(regexPresets).values({ id: "display", name: "Display", findRegex: "secret", markdownOnly: 1, createdAt: timestamp, updatedAt: timestamp }).run();
    stores.db.insert(regexLinks).values({ regexPresetId: "display", targetType: "character", targetId: "one" }).run();
    expect(await (await request({ chatIds: ["first", "foreign"] })).json()).toEqual({ previews: [{ chatId: "foreign", branchId: "other-root", messageId: "other-message", text: "foreign" }] });
    // A display rule for assistant output has no effect on a user message.
    stores.db.$client.run("UPDATE messages SET role = 'user', author_type = 'user' WHERE id = 'message'");
    expect(await (await request({ chatIds: ["first"] })).json()).toEqual({
      previews: [{ chatId: "first", branchId: "root", messageId: "message", text: emoji.repeat(160) }],
    });
    for (const body of [{ chatIds: [] }, { chatIds: ["first", "first"] }, { chatIds: ["x".repeat(257)] }, { chatIds: Array.from({ length: 65 }, (_, index) => String(index)) }, { chatIds: ["first"], extra: true }]) {
      const invalid = await request(body);
      expect(invalid.status).toBe(400);
      expect(invalid.headers.get("cache-control")).toBe("no-store");
    }
  });
});
