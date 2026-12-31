import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, OpenRouterRequestStore } from "@vibe-tavern/db";
import { chatOpenRouterQuotaRecordSchema, type ChatOpenRouterQuotaRecord } from "@vibe-tavern/api-contracts";
import { EventBus } from "@vibe-tavern/domain";
import { createApp } from "../src/server/app-factory.js";
import { FeatureRegistry } from "../src/shared/feature-registry.js";
import { createChatEventsFeature } from "../src/domain/chat/chat-events-feature.js";
import { OpenRouterMetering } from "../src/domain/chat/openrouter-metering.js";
import type { RuntimeApi } from "../src/api/routes/index.js";
import { testFetch } from "./test-fetch-seam.js";

const originalFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = originalFetch; });
afterAll(() => { globalThis.fetch = originalFetch; });

// W7 / SPC-7a — the reusable per-chat SSE channel. The route is mounted by the
// chat-events FeatureModule and forwards typed `chat.notification` EventBus
// events filtered by chatId. Auto-summary is the first producer, but the
// transport is generic, so these tests pin the transport contract directly
// (emit → SSE) rather than coupling to the summary service.

describe("chat-events feature (SSE) — SPC-7a", () => {
  async function mountChannel(chatId: string) {
    const events = new EventBus();
    const features = new FeatureRegistry();
    features.register(createChatEventsFeature());
    const app = await createApp({
      runtime: {} as RuntimeApi,
      configureFeatures: (router) => features.activateAll({ events, router }),
    });
    const response = await app.request(`/api/chats/${chatId}/events`);
    const reader = response.body!.getReader();
    const decode = () => reader.read().then(({ value }) => new TextDecoder().decode(value));
    const cleanup = async () => {
      reader.cancel().catch(() => {});
      features.deactivateAll();
    };
    return { events, reader, decode, cleanup };
  }

  test("sends a ready handshake, then forwards a matching summary.generated", async () => {
    const { events, decode, cleanup } = await mountChannel("chat-1");

    const ready = await decode();
    expect(ready).toContain("ready");

    events.emit("chat.notification", {
      chatId: "chat-1",
      kind: "summary.generated",
      summaryId: "s-100",
      label: "T1–T10",
      source: "auto",
      attemptId: "att-legacy",
      seq: 7,
    });
    const chunk = await decode();
    // event type line + payload; chatId, attemptId, seq, and source:"auto" are
    // intentionally omitted on the legacy per-chat route.
    expect(chunk).toContain("summary.generated");
    expect(chunk).toContain("s-100");
    expect(chunk).toContain("T1–T10");
    expect(chunk).not.toContain("chatId");
    expect(chunk).not.toContain("attemptId");
    expect(chunk).not.toContain("seq");
    expect(chunk).not.toContain("auto");

    events.emit("chat.notification", {
      chatId: "chat-1",
      kind: "summary.started",
      source: "manual",
      attemptId: "att-manual",
      seq: 8,
    });
    const manualChunk = await decode();
    expect(manualChunk).toContain("summary.started");
    expect(manualChunk).toContain('"source":"manual"');
    expect(manualChunk).not.toContain("attemptId");
    expect(manualChunk).not.toContain("seq");

    await cleanup();
  });

  test("subscribing before ready preserves an event emitted during the handshake", async () => {
    const events = new EventBus();
    const features = new FeatureRegistry();
    features.register(createChatEventsFeature());
    const app = await createApp({
      runtime: {} as RuntimeApi,
      configureFeatures: (router) => features.activateAll({ events, router }),
    });
    const response = await app.request("/api/chats/chat-1/events");
    expect(events.listenerCount("chat.notification")).toBe(1);
    events.emit("chat.notification", { chatId: "chat-1", kind: "summary.started", source: "manual", attemptId: "a-1", seq: 1 });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("summary.started")) {
      text += decoder.decode((await reader.read()).value, { stream: true });
    }
    expect(text.indexOf("event: ready")).toBeLessThan(text.indexOf("event: summary.started"));
    await reader.cancel().catch(() => {});
    features.deactivateAll();
  });

  test("does not forward notifications targeted at a different chat", async () => {
    const { events, decode, cleanup } = await mountChannel("chat-1");

    // consume the initial ready so the next read reflects only what follows
    await decode();

    events.emit("chat.notification", {
      chatId: "chat-OTHER",
      kind: "summary.generated",
      summaryId: "s-200",
      label: "T1–T5",
    });

    // If the filter leaked, a chunk arrives; if it holds, the read stays pending.
    // Race it against a short timeout to assert nothing was forwarded.
    const outcome = await Promise.race([
      decode().then(() => "leaked"),
      new Promise<"filtered">((resolve) => setTimeout(() => resolve("filtered"), 80)),
    ]);
    expect(outcome).toBe("filtered");

    await cleanup();
  });

  test("forwards the started / failed lifecycle kinds", async () => {
    const { events, decode, cleanup } = await mountChannel("chat-1");

    await decode(); // ready

    events.emit("chat.notification", { chatId: "chat-1", kind: "summary.started" });
    let chunk = await decode();
    expect(chunk).toContain("summary.started");

    events.emit("chat.notification", { chatId: "chat-1", kind: "summary.failed" });
    chunk = await decode();
    expect(chunk).toContain("summary.failed");

    events.emit("chat.notification", {
      chatId: "chat-1",
      kind: "openrouter.quota.updated",
      providerProfileId: "prov_1",
      branchId: "brnch_1",
      purpose: "chat",
    });
    chunk = await decode();
    expect(chunk).toContain("openrouter.quota.updated");
    expect(chunk).toContain("prov_1");
    expect(chunk).not.toContain("chatId");

    await cleanup();
  });
});

describe("chat-scoped OpenRouter quota read and metering invalidation — ORR-34", () => {
  test("aggregates all branches and purposes, scopes lastReply to the visible branch, preserves receipt across route edits, enforces auth/404, and never calls OpenRouter", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-chat-events-quota-"));
    const stores = await createStoreContainer(":memory:", root);
    const openRouterRequests = new OpenRouterRequestStore(stores.db);
    const events = new EventBus();

    const profileA = await stores.providers.create({
      name: "OR Primary",
      providerPreset: "openrouter",
      endpoint: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-secret-a",
      defaultModel: "anthropic/claude-sonnet-4",
    });
    const profileB = await stores.providers.create({
      name: "OR Secondary",
      providerPreset: "openrouter",
      endpoint: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-secret-b",
      defaultModel: "google/gemini-2.5-flash",
    });

    const char = await stores.characters.create({ name: "Char" });
    const chat1 = await stores.chats.createChat({ characterId: char.id, promptPresetId: null, title: "Chat 1" });
    const chat2 = await stores.chats.createChat({ characterId: char.id, promptPresetId: null, title: "Chat 2" });
    const branchA = chat1.activeBranchId;
    const rootMsg = await stores.messages.addMessage({
      chatId: chat1.id,
      branchId: branchA,
      role: "user",
      authorType: "user",
      content: "Hello",
    });
    const branchB = (await stores.chats.forkBranch(chat1.id, rootMsg.id, "Branch B")).id;
    const branchDeleted = (await stores.chats.forkBranch(chat1.id, rootMsg.id, "Deleted Branch")).id;
    const branchEmpty = (await stores.chats.forkBranch(chat1.id, rootMsg.id, "Empty Branch")).id;

    const features = new FeatureRegistry();
    features.register(createChatEventsFeature({ chats: stores.chats, openRouterRequests, providers: stores.providers }));
    const app = await createApp({
      runtime: {} as RuntimeApi,
      mobileAccessToken: "chat-quota-token",
      enforceMobileAuth: true,
      configureFeatures: (router) => features.activateAll({ events, router }),
    });

    let fetchCalls = 0;
    globalThis.fetch = testFetch(() => {
      fetchCalls += 1;
      throw new Error("Reading chat quota must not invoke fetch");
    });

    const authHeaders = { Authorization: "Bearer chat-quota-token" };
    const getQuota = (path: string, headers: Record<string, string> = authHeaders) => app.request(path, { headers });

    // Empty chat returns known-zero totals and null lastReply.
    expect((await getQuota(`/api/chats/${chat2.id}/quota`)).status).toBe(200);
    expect(chatOpenRouterQuotaRecordSchema.parse(await (await getQuota(`/api/chats/${chat2.id}/quota`)).json())).toEqual({
      chatId: chat2.id,
      branchId: chat2.activeBranchId,
      totals: { requestCount: 0, knownCount: 0, unknownCount: 0, knownCostUsd: "0" },
      byPurpose: {
        chat: { requestCount: 0, knownCount: 0, unknownCount: 0, knownCostUsd: "0" },
        warm: { requestCount: 0, knownCount: 0, unknownCount: 0, knownCostUsd: "0" },
      },
      lastReply: null,
    });

    // Enforce mobile auth and scope errors (both quota and SSE require auth when enforceMobileAuth is true).
    expect((await getQuota(`/api/chats/${chat1.id}/quota`, {})).status).toBe(401);
    expect((await getQuota(`/api/chats/${chat1.id}/events`, {})).status).toBe(401);
    expect((await getQuota(`/api/chats/${chat1.id}/quota?token=chat-quota-token`, {})).status).toBe(200);
    expect((await getQuota("/api/chats/chat_missing/quota")).status).toBe(404);
    expect((await getQuota(`/api/chats/${chat1.id}/quota?branchId=${chat2.activeBranchId}`)).status).toBe(404);
    expect((await getQuota(`/api/chats/${chat1.id}/quota?branchId=`)).status).toBe(400);

    // Seed mixed branches, profiles, warm charges, pre-gen refusal, and duplicate generationId replay.
    const metering = new OpenRouterMetering(openRouterRequests, events);
    const sseNotifications: string[] = [];
    const unsubscribe = events.on("chat.notification", (n) => {
      if (n.chatId === chat1.id && n.kind === "openrouter.quota.updated") {
        sseNotifications.push(`${n.purpose}:${n.branchId}`);
      }
    });

    const settleA = metering.dispatch({
      providerProfileId: profileA.id,
      keyRevision: profileA.keyRevision!,
      chatId: chat1.id,
      branchId: branchA,
      purpose: "chat",
      sentAt: Date.parse("2026-12-08T10:00:00.000Z"),
      freeAttempt: false,
    });
    settleA({
      sentAt: Date.parse("2026-12-08T10:00:00.000Z"),
      generationId: "gen-a",
      provider: "Anthropic",
      serviceTier: "default",
      cost: "0.0000000416666666666667",
      inputTokens: 120,
      cacheReadTokens: 80,
      cacheWriteTokens: 10,
      firstResponseAt: Date.parse("2026-12-08T10:00:01.000Z"),
    });

    // Subsequent 503 pre-generation refusal on branch A settles cost "0" without overwriting lastReply.
    const settleRefusal = metering.dispatch({
      providerProfileId: profileA.id,
      keyRevision: profileA.keyRevision!,
      chatId: chat1.id,
      branchId: branchA,
      purpose: "chat",
      sentAt: Date.parse("2026-12-08T10:01:00.000Z"),
      freeAttempt: false,
    });
    settleRefusal({ sentAt: Date.parse("2026-12-08T10:01:00.000Z"), cost: "0" });

    // Branch B with a different profile, flex endpointTag, pinMismatch, plus a warm charge on branch B.
    const settleB = metering.dispatch({
      providerProfileId: profileB.id,
      keyRevision: profileB.keyRevision!,
      chatId: chat1.id,
      branchId: branchB,
      purpose: "chat",
      sentAt: Date.parse("2026-12-08T10:02:00.000Z"),
      freeAttempt: false,
    });
    settleB({
      sentAt: Date.parse("2026-12-08T10:02:00.000Z"),
      generationId: "gen-b",
      provider: "Google",
      serviceTier: "flex",
      endpointTag: "google-ai-studio/flex",
      cost: "0.025",
      inputTokens: 200,
      cacheReadTokens: 0,
      firstResponseAt: Date.parse("2026-12-08T10:02:02.000Z"),
      pinMismatch: true,
    });

    const settleWarm = metering.dispatch({
      providerProfileId: profileB.id,
      keyRevision: profileB.keyRevision!,
      chatId: chat1.id,
      branchId: branchB,
      purpose: "warm",
      sentAt: Date.parse("2026-12-08T10:03:00.000Z"),
      freeAttempt: false,
    });
    settleWarm({
      sentAt: Date.parse("2026-12-08T10:03:00.000Z"),
      generationId: "gen-warm",
      provider: "Google",
      serviceTier: "default",
      cost: "0.002",
      firstResponseAt: Date.parse("2026-12-08T10:03:01.000Z"),
    });

    // Deleted branch C retains its billed amount in chat totals even after branch deletion sets branchId = null.
    const settleDeleted = metering.dispatch({
      providerProfileId: profileA.id,
      keyRevision: profileA.keyRevision!,
      chatId: chat1.id,
      branchId: branchDeleted,
      purpose: "chat",
      sentAt: Date.parse("2026-12-08T10:04:00.000Z"),
      freeAttempt: false,
    });
    settleDeleted({ sentAt: Date.parse("2026-12-08T10:04:00.000Z"), generationId: "gen-deleted", cost: "0.01" });
    await stores.chats.deleteBranch(branchDeleted);

    // Duplicate generationId replay on another dispatch leaves its cost unknown and emits no duplicate settlement notification.
    await Promise.resolve();
    await Promise.resolve();
    const countBeforeReplay = sseNotifications.length;
    const settleReplay = metering.dispatch({
      providerProfileId: profileA.id,
      keyRevision: profileA.keyRevision!,
      chatId: chat1.id,
      branchId: branchB,
      purpose: "chat",
      sentAt: Date.parse("2026-12-08T10:05:00.000Z"),
      freeAttempt: false,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(sseNotifications.length).toBe(countBeforeReplay + 1);
    settleReplay({ sentAt: Date.parse("2026-12-08T10:05:00.000Z"), generationId: "gen-a", cost: "0.5" });
    await Promise.resolve();
    await Promise.resolve();
    expect(sseNotifications.length).toBe(countBeforeReplay + 1);

    // Live per-chat SSE stream receives invalidation from a real metering update, without leaking to another chat.
    const sseController = new AbortController();
    const sseRes = await app.request(`/api/chats/${chat1.id}/events`, {
      headers: authHeaders,
      signal: sseController.signal,
    });
    expect(sseRes.status).toBe(200);
    const sseReader = sseRes.body!.getReader();
    const sseDecoder = new TextDecoder();
    expect(sseDecoder.decode((await sseReader.read()).value)).toContain("event: ready");

    const settleSseCheck = metering.dispatch({
      providerProfileId: profileA.id,
      keyRevision: profileA.keyRevision!,
      chatId: chat1.id,
      branchId: branchA,
      purpose: "chat",
      sentAt: Date.parse("2026-12-08T10:05:30.000Z"),
      freeAttempt: false,
    });
    const dispatchChunk = sseDecoder.decode((await sseReader.read()).value);
    expect(dispatchChunk).toContain("event: openrouter.quota.updated");
    expect(dispatchChunk).toContain(branchA);

    settleSseCheck({
      sentAt: Date.parse("2026-12-08T10:05:30.000Z"),
      generationId: "gen-a",
      cost: "1",
    });
    const settleSseFresh = metering.dispatch({
      providerProfileId: profileA.id,
      keyRevision: profileA.keyRevision!,
      chatId: chat1.id,
      branchId: branchA,
      purpose: "chat",
      sentAt: Date.parse("2026-12-08T10:05:45.000Z"),
      freeAttempt: false,
    });
    expect(sseDecoder.decode((await sseReader.read()).value)).toContain("event: openrouter.quota.updated");
    settleSseFresh({ sentAt: Date.parse("2026-12-08T10:05:45.000Z"), cost: "0" });
    expect(sseDecoder.decode((await sseReader.read()).value)).toContain("event: openrouter.quota.updated");
    sseController.abort();
    await sseReader.cancel().catch(() => {});

    // Other chat's spend stays strictly isolated.
    const settleOtherChat = metering.dispatch({
      providerProfileId: profileA.id,
      keyRevision: profileA.keyRevision!,
      chatId: chat2.id,
      branchId: chat2.activeBranchId,
      purpose: "chat",
      sentAt: Date.parse("2026-12-08T10:06:00.000Z"),
      freeAttempt: false,
    });
    settleOtherChat({ sentAt: Date.parse("2026-12-08T10:06:00.000Z"), generationId: "gen-other", cost: "99" });

    // Mutate selected route preference on profileA: read model must never rewrite historical receipts.
    await stores.providers.update(profileA.id, {
      openRouterModelPreferences: { "anthropic/claude-sonnet-4": { routeTag: "different/vendor" } },
    });

    const rawText = await (await getQuota(`/api/chats/${chat1.id}/quota`)).text();
    expect(rawText).not.toContain("keyRevision");
    expect(rawText).not.toContain(profileA.keyRevision!);
    expect(rawText).not.toContain("sk-or-secret");

    const branchADto: ChatOpenRouterQuotaRecord = chatOpenRouterQuotaRecordSchema.parse(JSON.parse(rawText));
    expect(branchADto).toEqual({
      chatId: chat1.id,
      branchId: branchA,
      totals: {
        requestCount: 8,
        knownCount: 6,
        unknownCount: 2,
        knownCostUsd: "0.0370000416666666666667",
      },
      byPurpose: {
        chat: {
          requestCount: 7,
          knownCount: 5,
          unknownCount: 2,
          knownCostUsd: "0.0350000416666666666667",
        },
        warm: {
          requestCount: 1,
          knownCount: 1,
          unknownCount: 0,
          knownCostUsd: "0.002",
        },
      },
      lastReply: {
        requestId: branchADto.lastReply!.requestId,
        providerProfileId: profileA.id,
        sentAt: "2026-12-08T10:00:00.000Z",
        firstResponseAt: "2026-12-08T10:00:01.000Z",
        generationId: "gen-a",
        provider: "Anthropic",
        serviceTier: "default",
        endpointTag: null,
        costUsd: "0.0000000416666666666667",
        inputTokens: 120,
        cacheReadTokens: 80,
        cacheWriteTokens: 10,
        pinMismatch: false,
      },
    });

    // Visible branch B shows Branch B's chat receipt (not warm, not Branch A).
    const branchBDto = chatOpenRouterQuotaRecordSchema.parse(
      await (await getQuota(`/api/chats/${chat1.id}/quota?branchId=${branchB}`)).json(),
    );
    expect(branchBDto.totals).toEqual(branchADto.totals);
    expect(branchBDto.lastReply).toMatchObject({
      providerProfileId: profileB.id,
      generationId: "gen-b",
      provider: "Google",
      serviceTier: "flex",
      endpointTag: "google-ai-studio/flex",
      costUsd: "0.025",
      pinMismatch: true,
    });

    // Switching activeBranchId to empty branch keeps chat totals and clears lastReply for that branch.
    await stores.chats.activateBranch(chat1.id, branchEmpty);
    const emptyBranchDto = chatOpenRouterQuotaRecordSchema.parse(
      await (await getQuota(`/api/chats/${chat1.id}/quota`)).json(),
    );
    expect(emptyBranchDto.branchId).toBe(branchEmpty);
    expect(emptyBranchDto.totals).toEqual(branchADto.totals);
    expect(emptyBranchDto.lastReply).toBeNull();

    unsubscribe();
    features.deactivateAll();
    expect(fetchCalls).toBe(0);
  });
});
