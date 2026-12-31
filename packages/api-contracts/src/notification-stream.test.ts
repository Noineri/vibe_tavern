import { describe, expect, test } from "bun:test";
import {
  activeSummarySnapshotSchema,
  NOTIFICATION_STREAM_VERSION,
  notificationStreamEventSchema,
  notificationWatchRequestSchema,
  notificationWatchResponseSchema,
} from "./notification-stream.js";

const NOW = "2026-12-29T04:00:00.000Z";

describe("notification stream contracts", () => {
  test("accepts every allowlisted event variant with v=1", () => {
    const valid = [
      { v: 1, type: "ready", connectionId: "conn-1" },
      {
        v: 1,
        type: "provider.quota.low-remaining",
        kind: "low_remaining",
        eventId: "q-1",
        providerProfileId: "prov-1",
        capabilityId: "openrouter",
        windowKind: "session",
        windowLabel: "5h",
        usedPercent: 92,
        remainingPercent: 8,
        thresholdPercent: 10,
        resetsAt: NOW,
        crossing: "observed",
        observedAt: NOW,
      },
      {
        v: 1,
        type: "provider.quota.window-reset",
        kind: "window_reset",
        eventId: "q-2",
        providerProfileId: "prov-1",
        capabilityId: "openrouter",
        windowKind: "session",
        windowLabel: "5h",
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: null,
        detection: "boundary_advanced",
        observedAt: NOW,
      },
      { v: 1, type: "provider.quota.account-balance-updated", providerProfileId: "prov-1" },
      {
        v: 1,
        type: "agent.run",
        threadId: "chat:c1",
        owner: { kind: "chat", chatId: "c1", mode: "rp" },
        kind: "rp",
        title: "Alex",
        state: "started",
      },
      {
        v: 1,
        type: "model.oracle",
        notice: { kind: "cache-changed", providerProfileIds: ["prov-1"] },
      },
      { v: 1, type: "summary.started", chatId: "c1", source: "manual", attemptId: "a-1", seq: 1 },
      { v: 1, type: "summary.generated", chatId: "c1", summaryId: "s-1", label: "T1–T4", source: "auto", attemptId: "a-2", seq: 2 },
      { v: 1, type: "summary.failed", chatId: "c1", source: "manual", attemptId: "a-1", seq: 3 },
      { v: 1, type: "summary.cancelled", chatId: "c1", source: "manual", attemptId: "a-3", seq: 4 },
      { v: 1, type: "queue.updated", chatId: "c1" },
      { v: 1, type: "openrouter.quota.updated", chatId: "c1", providerProfileId: "prov-1", branchId: null, purpose: "chat" },
    ];
    for (const payload of valid) {
      expect(notificationStreamEventSchema.safeParse(payload).success).toBe(true);
    }
  });

  test("rejects unknown versions, arbitrary event types, prompts, bodies, and credentials", () => {
    expect(notificationStreamEventSchema.safeParse({ v: 2, type: "ready", connectionId: "conn-1" }).success).toBe(false);
    expect(notificationStreamEventSchema.safeParse({ v: 1, type: "message.created", chatId: "c1", content: "secret" }).success).toBe(false);
    expect(notificationStreamEventSchema.safeParse({
      v: 1,
      type: "summary.generated",
      chatId: "c1",
      summaryId: "s-1",
      label: "T1–T2",
      content: "never forward bodies",
    }).success).toBe(false);
    expect(notificationStreamEventSchema.safeParse({
      v: 1,
      type: "provider.quota.account-balance-updated",
      providerProfileId: "prov-1",
      apiKey: "sk-secret",
    }).success).toBe(false);
    expect(notificationStreamEventSchema.safeParse({
      v: 1,
      type: "agent.run",
      threadId: "t1",
      owner: { kind: "script", scriptId: "s1", prompt: "secret" },
      kind: "script",
      title: "Helper",
      state: "finished",
    }).success).toBe(false);
  });

  test("validates watch request deduplication, positive revision, version, and snapshot shape", () => {
    expect(notificationWatchRequestSchema.safeParse({
      v: NOTIFICATION_STREAM_VERSION,
      connectionId: "conn-1",
      revision: 1,
      chatIds: ["chat-a", "chat-b"],
    }).success).toBe(true);

    expect(notificationWatchRequestSchema.safeParse({
      v: NOTIFICATION_STREAM_VERSION,
      connectionId: "conn-1",
      revision: 1,
      chatIds: ["chat-a", "chat-a"],
    }).success).toBe(false);

    expect(notificationWatchRequestSchema.safeParse({
      v: NOTIFICATION_STREAM_VERSION,
      connectionId: "conn-1",
      revision: 0,
      chatIds: [],
    }).success).toBe(false);

    const snapshot = activeSummarySnapshotSchema.parse({
      watermark: 4,
      active: [{
        chatId: "chat-a",
        attemptId: "att-1",
        source: "auto",
        startedAt: 1234,
        from: 1,
        to: 3,
        label: "T1–T3",
      }],
    });
    expect(notificationWatchResponseSchema.parse({
      v: 1,
      connectionId: "conn-1",
      revision: 2,
      chatIds: ["chat-a"],
      summaries: snapshot,
    }).summaries.watermark).toBe(4);
  });
});
