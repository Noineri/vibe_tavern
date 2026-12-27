// L1: no filesystem paths; fetch restored before and after each test and afterAll;
// no sleeps or global registries; no platform or worker ordering assumptions;
// assertions inspect settled route responses; no database or provider setup.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { brandId, type ChatId } from "@vibe-tavern/domain";
import { testFetch } from "@vibe-tavern/test-fetch";
import { useDomEnv } from "../../test/dom-env.js";
import { opaquePathSegment } from "./path-segment.js";

useDomEnv();

let imageApi: typeof import("./image-gen-api.js");
let providerApi: typeof import("./provider-api.js");
let skillApi: typeof import("./skill-api.js");
let deckApi: typeof import("./agent-branch-deck-api.js");
let chatApi: typeof import("./chat-api.js");
let attachmentApi: typeof import("./attachment-actions-api.js");
let agentAttachmentApi: typeof import("./agent-attachment-actions-api.js");
const originalFetch = globalThis.fetch;

beforeAll(async () => {
  imageApi = await import("./image-gen-api.js");
  providerApi = await import("./provider-api.js");
  skillApi = await import("./skill-api.js");
  deckApi = await import("./agent-branch-deck-api.js");
  chatApi = await import("./chat-api.js");
  attachmentApi = await import("./attachment-actions-api.js");
  agentAttachmentApi = await import("./agent-attachment-actions-api.js");
});

beforeEach(() => {
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("opaque path identifiers", () => {
  test("provider model settings preserve the selected model and payload", async () => {
    const records: Array<{ method: string; id: string; body: unknown }> = [];
    const router = new Hono();
    router.all("/api/providers/:providerId/model-settings/:modelId", async (context) => {
      records.push({
        method: context.req.method,
        id: context.req.param("modelId"),
        body: context.req.method === "PUT" ? await context.req.json() : null,
      });
      return context.json({ id: context.req.param("modelId") });
    });
    globalThis.fetch = testFetch(async (input, init) => {
      const request = new Request(new URL(String(input).replace(/^null(?=\/api\/)/, ""), "http://gateway.test"), init);
      const response = await router.fetch(request);
      if (response.status === 404) throw new Error(`Unmatched ${request.method} ${request.url}`);
      return response;
    });
    const identifiers = ["plain", "lyber/hy4.1-flash-abliterated", "org/family/model", "org%2Fmodel", "alpha#2", "alpha?2", "model space", "model\\folder", "\u041b\u043e\u0440\u0430/\u0442\u0435\u0441\u0442 3"];
    for (const identifier of identifiers) {
      await providerApi.getProviderModelSettings("profile", identifier);
      await providerApi.upsertProviderModelSettings("profile", identifier, { temperature: 0.4 });
      expect(records.splice(0)).toEqual([
        { method: "GET", id: identifier, body: null },
        { method: "PUT", id: identifier, body: { temperature: 0.4 } },
      ]);
    }
  });

  test("skill metadata, content, update and delete select the same entry", async () => {
    const records: Array<{ method: string; id: string; body: unknown }> = [];
    const router = new Hono();
    const handle = async (context: import("hono").Context) => {
      records.push({
        method: context.req.method,
        id: context.req.param("id") ?? "",
        body: context.req.method === "PUT" ? await context.req.json() : null,
      });
      return context.json({ id: context.req.param("id") });
    };
    router.all("/api/coauthor/skills/:id/content", handle);
    router.all("/api/coauthor/skills/:id", handle);
    globalThis.fetch = testFetch(async (input, init) => {
      const request = new Request(new URL(String(input).replace(/^null(?=\/api\/)/, ""), "http://gateway.test"), init);
      const response = await router.fetch(request);
      if (response.status === 404) throw new Error(`Unmatched ${request.method} ${request.url}`);
      return response;
    });
    const body = { name: "Notes", description: "Fixture", body: "Content" };
    for (const identifier of ["notes", "notes#2", "notes v2", "notes%20v2"]) {
      await skillApi.readCoauthorSkill(identifier);
      await skillApi.readCoauthorSkillContent(identifier);
      await skillApi.updateCoauthorSkill(identifier, body);
      await skillApi.deleteCoauthorSkill(identifier);
      expect(records.splice(0)).toEqual([
        { method: "GET", id: identifier, body: null },
        { method: "GET", id: identifier, body: null },
        { method: "PUT", id: identifier, body },
        { method: "DELETE", id: identifier, body: null },
      ]);
    }
  });

  test("card, objective and attachment actions address their supplied identifier", async () => {
    const records: Array<{ method: string; id: string; action: string | null; body: unknown }> = [];
    const router = new Hono();
    const handle = async (context: import("hono").Context) => {
      const text = await context.req.text();
      records.push({
        method: context.req.method,
        id: context.req.param("id") ?? "",
        action: context.req.param("action") ?? null,
        body: text ? JSON.parse(text) : null,
      });
      return context.json({ ok: true, description: "generated", deck: {}, event: {} });
    };
    router.all("/api/agent/chats/:chatId/branches/:branchId/deck/:id/play", handle);
    router.all("/api/chats/:chatId/insights/objective/tasks/:id", handle);
    router.all("/api/chats/:chatId/insights/objective/short-term/:id", handle);
    router.all("/api/chats/:chatId/messages/:messageId/attachments/:id", handle);
    router.all("/api/chats/:chatId/messages/:messageId/attachments/:id/:action", handle);
    router.all("/api/experience-copilot/:threadId/messages/:messageId/attachments/:id", handle);
    router.all("/api/experience-copilot/:threadId/messages/:messageId/attachments/:id/:action", handle);
    globalThis.fetch = testFetch(async (input, init) => {
      const request = new Request(new URL(String(input).replace(/^null(?=\/api\/)/, ""), "http://gateway.test"), init);
      const response = await router.fetch(request);
      if (response.status === 404) throw new Error(`Unmatched ${request.method} ${request.url}`);
      return response;
    });
    const identifier = "folder/item%2F#? \\ \u041b";
    const chatId = brandId<ChatId>("chat");
    const signal = new AbortController().signal;
    const operations: Array<{ action: () => Promise<unknown>; method: string; suffix: string | null; body: unknown }> = [
      { action: () => deckApi.playAgentBranchDeckCard("chat", "branch", identifier, { replaceForeignGoals: true }), suffix: null, method: "POST", body: { replaceForeignGoals: true } },
      { action: () => chatApi.updateObjectiveTask(chatId, identifier, { description: "updated" }), suffix: null, method: "PATCH", body: { description: "updated" } },
      { action: () => chatApi.deleteObjectiveTask(chatId, identifier), suffix: null, method: "DELETE", body: null },
      { action: () => chatApi.updateObjectiveShortTermGoal(chatId, identifier, { description: "updated" }), suffix: null, method: "PATCH", body: { description: "updated" } },
      { action: () => chatApi.deleteObjectiveShortTermGoal(chatId, identifier), suffix: null, method: "DELETE", body: null },
      { action: () => chatApi.updateAttachmentDescription("chat", "message", identifier, "description"), suffix: "description", method: "PATCH", body: { description: "description" } },
      { action: () => chatApi.updateAttachmentIncludeInPrompt("chat", "message", identifier, true), suffix: "include-in-prompt", method: "PATCH", body: { includeInPrompt: true } },
      { action: () => chatApi.updateAttachmentPrompt("chat", "message", identifier, "prompt"), suffix: "prompt", method: "PATCH", body: { prompt: "prompt" } },
      { action: () => chatApi.deleteAttachment("chat", "message", identifier), suffix: null, method: "DELETE", body: null },
      { action: () => chatApi.regenerateAttachmentDescription("chat", "message", identifier), suffix: "regenerate-description", method: "POST", body: null },
      { action: () => attachmentApi.summarizeAttachment("chat", "message", identifier, signal), suffix: "summarize", method: "POST", body: null },
      { action: () => attachmentApi.clearAttachmentSummary("chat", "message", identifier), suffix: "clear-summary", method: "POST", body: null },
      { action: () => agentAttachmentApi.summarizeAgentAttachment("thread", "message", identifier, { model: "model" }), suffix: "summarize", method: "POST", body: { model: "model" } },
      { action: () => agentAttachmentApi.clearAgentAttachmentSummary("thread", "message", identifier), suffix: "clear-summary", method: "POST", body: null },
      { action: () => agentAttachmentApi.setAgentAttachmentIncluded("thread", "message", identifier, true), suffix: "include-in-prompt", method: "PATCH", body: { includeInPrompt: true } },
      { action: () => agentAttachmentApi.updateAgentAttachmentDescription("thread", "message", identifier, "description"), suffix: "description", method: "PATCH", body: { description: "description" } },
      { action: () => agentAttachmentApi.regenerateAgentAttachmentDescription("thread", "message", identifier, { model: "model" }), suffix: "regenerate-description", method: "POST", body: { model: "model" } },
      { action: () => agentAttachmentApi.removeAgentAttachment("thread", "message", identifier), suffix: null, method: "DELETE", body: null },
    ];
    for (const operation of operations) {
      await operation.action();
      expect(records.splice(0)).toEqual([{ method: operation.method, id: identifier, action: operation.suffix, body: operation.body }]);
    }
  });

  test("separate model overlays survive save and reopen without changing favorites", async () => {
    const overlays = new Map<string, unknown>();
    const favoriteBodies: unknown[] = [];
    const router = new Hono();
    router.all("/api/providers/:providerId/model-settings/:modelId", async (context) => {
      const modelId = context.req.param("modelId");
      if (context.req.method === "PUT") overlays.set(modelId, await context.req.json());
      const settings = overlays.get(modelId);
      return context.json(settings ? {
        id: `overlay-${modelId}`, providerProfileId: "profile", modelId,
        settings, createdAt: "", updatedAt: "",
      } : null);
    });
    router.all("/api/providers/:providerId/model-favorites", async (context) => {
      favoriteBodies.push(await context.req.json());
      return context.json({ ok: true });
    });
    globalThis.fetch = testFetch(async (input, init) =>
      router.fetch(new Request(new URL(String(input).replace(/^null(?=\/api\/)/, ""), "http://gateway.test"), init)),
    );
    await providerApi.upsertProviderModelSettings("profile", "alpha/shared", { temperature: 0.2 });
    await providerApi.upsertProviderModelSettings("profile", "beta/shared", { temperature: 0.8 });
    expect((await providerApi.getProviderModelSettings("profile", "alpha/shared"))?.settings).toEqual({ temperature: 0.2 });
    expect((await providerApi.getProviderModelSettings("profile", "beta/shared"))?.settings).toEqual({ temperature: 0.8 });
    expect(await providerApi.getProviderModelSettings("profile", "missing/shared")).toBeNull();
    await providerApi.addFavoriteProviderModel("profile", { modelId: "alpha/shared", scope: "rp" });
    await providerApi.removeFavoriteProviderModel("profile", "beta/shared", "rp");
    expect(favoriteBodies).toEqual([
      { modelId: "alpha/shared", scope: "rp" },
      { modelId: "beta/shared", scope: "rp" },
    ]);
  });

  test("skill updates and deletion leave similarly named entries untouched", async () => {
    const skills = new Map([["notes", "plain"], ["notes#2", "hash"], ["notes v2", "space"], ["notes%20v2", "percent"]]);
    const router = new Hono();
    router.all("/api/coauthor/skills/:id", async (context) => {
      const identifier = context.req.param("id");
      if (context.req.method === "PUT") {
        const body = await context.req.json<{ body: string }>();
        skills.set(identifier, body.body);
      }
      if (context.req.method === "DELETE") skills.delete(identifier);
      return context.json({ id: identifier, body: skills.get(identifier) });
    });
    globalThis.fetch = testFetch(async (input, init) =>
      router.fetch(new Request(new URL(String(input).replace(/^null(?=\/api\/)/, ""), "http://gateway.test"), init)),
    );
    await skillApi.updateCoauthorSkill("notes#2", { name: "Notes", description: "Fixture", body: "changed" });
    await skillApi.deleteCoauthorSkill("notes%20v2");
    expect([...skills]).toEqual([["notes", "plain"], ["notes#2", "changed"], ["notes v2", "space"]]);
  });

  test("image model settings keep the existing encoded routes", async () => {
    const records: Array<{ method: string; id: string }> = [];
    const router = new Hono();
    router.all("/api/image-gen/profiles/:profileId/model-settings/:modelId", (context) => {
      records.push({ method: context.req.method, id: context.req.param("modelId") });
      return context.json({});
    });
    globalThis.fetch = testFetch(async (input, init) =>
      router.fetch(new Request(new URL(String(input).replace(/^null(?=\/api\/)/, ""), "http://gateway.test"), init)),
    );
    const identifier = "folder/model%2F#?";
    await imageApi.getImageGenModelSettings("profile", identifier);
    await imageApi.upsertImageGenModelSettings("profile", identifier, {});
    await imageApi.deleteImageGenModelSettings("profile", identifier);
    expect(records).toEqual([
      { method: "GET", id: identifier },
      { method: "PUT", id: identifier },
      { method: "DELETE", id: identifier },
    ]);
  });

  test("rejects identifiers that URL normalization cannot preserve", () => {
    for (const identifier of ["", ".", ".."]) {
      expect(() => opaquePathSegment(identifier)).toThrow();
    }
  });
});
