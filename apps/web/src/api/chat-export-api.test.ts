import { afterAll, beforeAll, beforeEach, describe, expect, test, mock } from "bun:test";
import { brandId, buildChatExportContentDisposition, type ChatId } from "@vibe-tavern/domain";

const { useDomEnv } = await import("../../test/dom-env.js");
useDomEnv();

let chatApi: typeof import("./chat-export-api.js");
let snapshotStoreModule: typeof import("../stores/snapshot-store.js");

beforeAll(async () => {
  chatApi = await import("./chat-export-api.js");
  snapshotStoreModule = await import("../stores/snapshot-store.js");
});

const originalFetch = globalThis.fetch;
type FetchImplementation = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

function mockFetch(implementation: FetchImplementation): typeof fetch {
  return Object.assign(mock<FetchImplementation>(implementation), {
    preconnect: originalFetch.preconnect,
  });
}

let initialSnapshot: ReturnType<typeof snapshotStoreModule.useSnapshotStore.getState>;

beforeEach(() => {
  globalThis.fetch = originalFetch;
  if (!initialSnapshot) {
    initialSnapshot = snapshotStoreModule.useSnapshotStore.getState();
  }
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  if (initialSnapshot) {
    snapshotStoreModule.useSnapshotStore.setState(initialSnapshot, true);
  }
});

describe("exportChat", () => {
  test("requests the selected chat format and reads Unicode filename from Content-Disposition", async () => {
    const requestedUrls: string[] = [];
    const header = buildChatExportContentDisposition("Зимний рынок ❄️", "md");
    globalThis.fetch = mockFetch(async (input) => {
      requestedUrls.push(String(input));
      return new Response("# Зимний рынок\n\n## Alice\n\nПривет\n", {
        status: 200,
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": header,
        },
      });
    });

    const result = await chatApi.exportChat(brandId<ChatId>("chat-b"), "md");
    expect(requestedUrls[0]).toEndWith("/api/chats/chat-b/export.md");
    expect(result.fileName).toBe("Зимний рынок ❄️.md");
    expect(result.mimeType).toBe("text/markdown; charset=utf-8");
    expect(result.text).toBe("# Зимний рынок\n\n## Alice\n\nПривет\n");
  });

  test("falls back to chat.<ext> when Content-Disposition is absent and handles TXT/JSONL endpoints", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = mockFetch(async (input) => {
      requestedUrls.push(String(input));
      return new Response("body", { status: 200 });
    });

    const txtResult = await chatApi.exportChat(brandId<ChatId>("chat-txt"), "txt");
    expect(requestedUrls[0]).toEndWith("/api/chats/chat-txt/export.txt");
    expect(txtResult.fileName).toBe("chat.txt");
    expect(txtResult.mimeType).toBe("text/plain; charset=utf-8");

    const jsonlResult = await chatApi.exportChat(brandId<ChatId>("chat-jsonl"), "jsonl");
    expect(requestedUrls[1]).toEndWith("/api/chats/chat-jsonl/export.jsonl");
    expect(jsonlResult.fileName).toBe("chat.jsonl");
    expect(jsonlResult.mimeType).toBe("application/x-ndjson; charset=utf-8");
  });

  test("throws server error message on non-2xx instead of returning an error body", async () => {
    globalThis.fetch = mockFetch(async () => {
      return new Response(JSON.stringify({ error: { kind: "NotFound", message: "Chat 'missing' was not found." } }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    });

    await expect(chatApi.exportChat(brandId<ChatId>("missing"), "txt")).rejects.toThrow("Chat 'missing' was not found.");
  });
});
