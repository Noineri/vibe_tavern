import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { createDb, ExperienceCopilotStore, characters, chats, chatBranches, experienceCopilotThreads, type StoreClock, type StoreIdGenerator, type StoreContainer, type CopilotContextMetrics, type AppDb, type ChatAgentSettingsStore, type ChatStore, type UiSettingsStore } from "@vibe-tavern/db";
import { ExperienceCopilotAdapter } from "../src/api/adapters/experience-copilot-adapter.js";
import { createChatOwnerLifecycle } from "../src/api/adapters/experience-copilot-adapter-chat-owner.js";
import { createExperienceCopilotRoutes } from "../src/api/routes/experience-copilot.js";
import { PRESET_LINK_NOT_CHAT_OWNED_CODE } from "../src/domain/sidechat/preset-link-guard.js";
import { isDomainError, httpStatusForDomainError, domainErrorToJson, type DomainError } from "../src/shared/errors.js";
import { strictTestDouble } from "./strict-test-double.js";

// ─── Real store + adapter wiring ─────────────────────────────────────────────
//
// Unlike experience-copilot-lifecycle.test.ts (which uses a fake store to pin
// the adapter's wire mapping in isolation), this test drives the REAL
// ExperienceCopilotStore through the adapter against an in-memory SQLite DB —
// because the session-lifecycle contracts (ordering, at-most-one-active sibling
// archiving, idempotent archive, not-found) are store semantics, not adapter
// mapping. The adapter is still the system under test: every assertion reads
// through its wire-typed methods, so the store + mapper path is pinned together.

// Advancing clock so timestamps differ between sessions (listSessions orders by
// updatedAt desc). Resets per test via setup().
let clockBase = Date.parse("2026-06-15T00:00:00.000Z");
let clockStep = 0;
function makeClock(): StoreClock {
  return { now: () => new Date(clockBase + clockStep++ * 1000).toISOString() };
}
let idCounter = 0;
const idGen: StoreIdGenerator = { next: (prefix) => `${prefix}_test_${++idCounter}` };

async function setup(cleanupAttachmentAssets?: (assetId: string) => Promise<void>) {
  clockStep = 0;
  const db = await createDb(":memory:");
  const store = new ExperienceCopilotStore(db, { clock: makeClock(), idGenerator: idGen });
  // The strict double carries the real store and db; unprovided members throw
  // labeled misses. `chatAgentSettings`/`chats` are the ctor's eager
  // construction-reference reads (6a makeCopilotStores precedent) — inert
  // doubles; the exercised paths never call them.
  const adapter = new ExperienceCopilotAdapter(strictTestDouble<StoreContainer>(
    {
      experienceCopilot: store,
      chatAgentSettings: strictTestDouble<ChatAgentSettingsStore>({}, "chatAgentSettings (construction ref)"),
      // NI-33: the ctor eagerly reads `stores.uiSettings` for the explicit
      // describe's image-description operation — same construction-ref
      // class as the two above; the exercised paths never call it.
      uiSettings: strictTestDouble<UiSettingsStore>({}, "uiSettings (construction ref)"),
      db,
      chats: strictTestDouble<ChatStore>({}, "chats (construction ref)"),
    },
    "ExperienceCopilotAdapter stores (session lifecycle)",
  ), undefined, undefined, undefined, undefined, undefined, cleanupAttachmentAssets);
  return { db, store, adapter };
}

function mountRoutes(adapter: ExperienceCopilotAdapter) {
  const app = new Hono();
  app.onError((err, c) => {
    if (isDomainError(err)) {
      return c.json(domainErrorToJson(err), httpStatusForDomainError(err) as 400 | 404 | 409 | 500);
    }
    throw err;
  });
  app.route("/", createExperienceCopilotRoutes(adapter));
  return app;
}

// ═════════════════════════════════════════════════════════════════════════════
// Tests
// ═════════════════════════════════════════════════════════════════════════════

describe("ExperienceCopilotAdapter session lifecycle (ER-12a)", () => {
  it("listSessions returns active + archived threads newest-first and excludes other scripts", async () => {
    const { store, adapter } = await setup();

    const older = await store.startNewSession("script_a", "Older");
    const newer = await store.startNewSession("script_a", "Newer"); // archives `older`
    const other = await store.startNewSession("script_b", "Other");

    const sessions = await adapter.experienceCopilotListSessions("script_a");

    // Store's documented order: updatedAt desc (newer was touched last, so it
    // leads), with `older` archived but still present.
    expect(sessions.map((s) => s.id)).toEqual([newer.id, older.id]);
    expect(sessions.some((s) => s.archivedAt === null)).toBe(true);
    expect(sessions.some((s) => s.archivedAt !== null)).toBe(true);
    // A different script's threads never leak into the result.
    expect(sessions.some((s) => s.id === other.id)).toBe(false);

    // Wire mapping: branded ids flatten to plain strings, nullable fields stay
    // null (never undefined). `todo` is the REQUIRED session checklist on the
    // thread wire (TAG-6, restored PM-7 — `[]` = none yet; the durable plan is
    // script-owned and served by /api/scripts/:id/agent-plan, NOT here).
    // `listSessions` returns full `ExperienceCopilotThreadWire`s, so the
    // summary pin carries the whole wire shape.
    expect(sessions[0]).toEqual({
      id: newer.id,
      scriptId: "script_a",
      draftSessionId: null,
      title: "Newer",
      archivedAt: null,
      createdAt: newer.createdAt,
      updatedAt: newer.updatedAt,
      metrics: null,
      contextLinks: [],
      todo: [],
    });
  });

  it("activate resumes an archived session and archives its previously-active sibling", async () => {
    const { store, adapter } = await setup();

    const first = await store.startNewSession("script_a", "First");
    const second = await store.startNewSession("script_a", "Second"); // second active

    const wire = await adapter.experienceCopilotActivate(first.id);
    expect(wire).not.toBeNull();
    expect(wire?.id).toBe(first.id);
    expect(wire?.archivedAt).toBeNull();

    // At-most-one-active holds: `first` is now the sole active, `second` archived.
    const sessions = await store.listSessions("script_a");
    const actives = sessions.filter((s) => s.archivedAt === null);
    expect(actives).toHaveLength(1);
    expect(actives[0].id).toBe(first.id);
    expect((await store.getById(second.id))?.archivedAt).not.toBeNull();
  });

  it("activate on the already-active session is a no-op (returns it unchanged)", async () => {
    const { store, adapter } = await setup();

    const active = await store.startNewSession("script_a", "Active");
    const wire = await adapter.experienceCopilotActivate(active.id);

    expect(wire?.id).toBe(active.id);
    expect(wire?.archivedAt).toBeNull();
    const sessions = await store.listSessions("script_a");
    expect(sessions.filter((s) => s.archivedAt === null)).toHaveLength(1);
  });

  it("archive sets archivedAt and is idempotent", async () => {
    const { store, adapter } = await setup();

    const active = await store.startNewSession("script_a", "Active");
    const archived = await adapter.experienceCopilotArchive(active.id);
    expect(archived?.archivedAt).not.toBeNull();
    expect(await store.getActive("script_a")).toBeNull();

    // Second archive returns the thread unchanged (same archivedAt, no error).
    const archivedAgain = await adapter.experienceCopilotArchive(active.id);
    expect(archivedAgain?.archivedAt).not.toBeNull();
    expect(archivedAgain?.archivedAt).toBe(archived?.archivedAt);
  });

  it("activate / archive on a missing id return null", async () => {
    const { adapter } = await setup();

    expect(await adapter.experienceCopilotActivate("nope")).toBeNull();
    expect(await adapter.experienceCopilotArchive("nope")).toBeNull();
  });
});

// ─── CM-4: context metrics + auto-compact read/toggle ────────────────────────

describe("ExperienceCopilotAdapter context (CM-4)", () => {
  const metrics: CopilotContextMetrics = {
    systemTokens: 1000,
    digestTokens: 0,
    historyTokens: 500,
    attachedTokens: 0,
    totalTokens: 1500,
    budgetTokens: 16000,
    reserveTokens: 1000,
    source: "estimate",
    measuredAt: "2026-06-15T00:00:00.000Z",
  };

  it("GET context returns null metrics + autoCompact default (on) before the first turn", async () => {
    const { store, adapter } = await setup();
    const thread = await store.startNewSession("script_a", "T");

    expect(await adapter.experienceCopilotGetContext(thread.id)).toEqual({
      metrics: null,
      autoCompact: true,
    });
  });

  it("GET context returns the persisted metrics (wire-mapped) after updateContextMetrics", async () => {
    const { store, adapter } = await setup();
    const thread = await store.startNewSession("script_a", "T");
    await store.updateContextMetrics(thread.id, metrics, "prov_1", "model_x");

    const state = await adapter.experienceCopilotGetContext(thread.id);
    expect(state.metrics).toEqual(metrics);
    expect(state.autoCompact).toBe(true);
  });

  it("GET context wire-maps kind-provided segments through, absent stays absent (SC-9)", async () => {
    const { store, adapter } = await setup();
    const thread = await store.startNewSession("script_a", "T");

    const withSegments: CopilotContextMetrics = {
      ...metrics,
      segments: [
        { key: "context", tokens: 1000 },
        { key: "rp_summaries", tokens: 120 },
        { key: "rp_messages", tokens: 480 },
        { key: "digest", tokens: 0 },
        { key: "discussion", tokens: 500 },
      ],
    };
    await store.updateContextMetrics(thread.id, withSegments, "prov_1", "model_x");

    const state = await adapter.experienceCopilotGetContext(thread.id);
    // The kind's segments ride the wire verbatim (the SC-0j schema field; the
    // first producer is the sidechat kind, SC-9).
    expect(state.metrics).toEqual(withSegments);

    // A metrics object without segments (the other kinds) maps without the
    // field — never `segments: undefined` on the wire.
    await store.updateContextMetrics(thread.id, metrics, "prov_1", "model_x");
    const plain = await adapter.experienceCopilotGetContext(thread.id);
    expect("segments" in (plain.metrics ?? {})).toBe(false);
    expect(plain.metrics).toEqual(metrics);
  });

  it("PATCH toggles autoCompact and returns the full state (metrics unchanged)", async () => {
    const { store, adapter } = await setup();
    const thread = await store.startNewSession("script_a", "T");
    await store.updateContextMetrics(thread.id, metrics, "prov_1", "model_x");

    const patched = await adapter.experienceCopilotPatchContext(thread.id, { autoCompact: false });
    expect(patched.autoCompact).toBe(false);
    expect(patched.metrics).toEqual(metrics);

    // The store reflects the toggle too.
    expect((await store.getById(thread.id))?.autoCompact).toBe(false);
    expect(await adapter.experienceCopilotGetContext(thread.id)).toEqual({
      metrics,
      autoCompact: false,
    });
  });

  it("GET / PATCH context on a missing thread reject (notFound)", async () => {
    const { adapter } = await setup();
    await expect(adapter.experienceCopilotGetContext("nope")).rejects.toThrow();
    await expect(adapter.experienceCopilotPatchContext("nope", { autoCompact: false })).rejects.toThrow();
  });
});

// ─── CX-4: pinned-context links round-trip ───────────────────────────────────

describe("ExperienceCopilotAdapter context-links (CX-4)", () => {
  it("GET context-links returns [] before anything is pinned", async () => {
    const { store, adapter } = await setup();
    const thread = await store.startNewSession("script_a", "T");

    expect(await adapter.experienceCopilotGetContextLinks(thread.id)).toEqual([]);
  });

  it("set context-links round-trips through the adapter, in order, incl. a skill link", async () => {
    const { store, adapter } = await setup();
    const thread = await store.startNewSession("script_a", "T");
    const links = [
      { targetType: "character", targetId: "char_1" },
      { targetType: "skill", targetId: "my-skill" },
      { targetType: "lorebook", targetId: "lore_2" },
    ];

    const returned = await adapter.experienceCopilotSetContextLinks(thread.id, links);
    expect(returned).toEqual(links);
    expect(await adapter.experienceCopilotGetContextLinks(thread.id)).toEqual(links);
  });

  it("set is a full replace — a shorter list drops the removed link", async () => {
    const { store, adapter } = await setup();
    const thread = await store.startNewSession("script_a", "T");
    await adapter.experienceCopilotSetContextLinks(thread.id, [
      { targetType: "character", targetId: "char_1" },
      { targetType: "persona", targetId: "persona_9" },
    ]);

    const shortened = await adapter.experienceCopilotSetContextLinks(thread.id, [
      { targetType: "persona", targetId: "persona_9" },
    ]);
    expect(shortened).toEqual([{ targetType: "persona", targetId: "persona_9" }]);
    expect(await adapter.experienceCopilotGetContextLinks(thread.id)).toEqual([
      { targetType: "persona", targetId: "persona_9" },
    ]);
  });

  it("GET / set context-links on a missing thread reject (notFound)", async () => {
    const { adapter } = await setup();
    await expect(adapter.experienceCopilotGetContextLinks("nope")).rejects.toThrow();
    await expect(adapter.experienceCopilotSetContextLinks("nope", [])).rejects.toThrow();
  });

  it("pinning a prompt preset on a script-owned thread is the typed 400 preset_link_not_chat_owned — nothing written (SC-23c)", async () => {
    const { store, adapter } = await setup();
    const thread = await store.startNewSession("script_a", "T");

    let thrown: unknown;
    try {
      await adapter.experienceCopilotSetContextLinks(thread.id, [
        { targetType: "character", targetId: "char_1" },
        { targetType: "prompt_preset", targetId: "preset_1" },
      ]);
    } catch (err) {
      thrown = err;
    }

    // The typed refusal — the same lowercase Validation family as
    // attached_variant_not_in_branch.
    expect(isDomainError(thrown)).toBe(true);
    const error = thrown as DomainError;
    expect(error.kind).toBe("Validation");
    expect(error.details?.code).toBe(PRESET_LINK_NOT_CHAT_OWNED_CODE);
    expect(error.details?.threadId).toBe(thread.id);
    // All-or-nothing: the replace wrote NOTHING, valid character link included.
    expect(await adapter.experienceCopilotGetContextLinks(thread.id)).toEqual([]);
  });
});

// ─── Script-owner session deletion (all AgentShell hosts) ────────────────────

describe("ExperienceCopilotAdapter script session deletion", () => {
  it("deletes archived, active (promoting sibling), and last script sessions, and 404s on stale target", async () => {
    const { store, adapter } = await setup();
    const app = mountRoutes(adapter);
    const first = await store.startNewSession("script_a", "One");
    const second = await store.startNewSession("script_a", "Two");
    const third = await store.startNewSession("script_a", "Three");

    const delArchived = await app.request(`/api/experience-copilot/script/script_a/sessions/${first.id}`, { method: "DELETE" });
    expect(delArchived.status).toBe(200);
    const archivedBody = (await delArchived.json()) as { deletedThreadId: string; wasActive: boolean; activeThread: { id: string } | null; sessions: { id: string }[] };
    expect(archivedBody.deletedThreadId).toBe(first.id);
    expect(archivedBody.wasActive).toBe(false);
    expect(archivedBody.activeThread?.id).toBe(third.id);
    expect(archivedBody.sessions.map((s) => s.id)).toEqual([third.id, second.id]);

    const delActive = await app.request(`/api/experience-copilot/script/script_a/sessions/${third.id}`, { method: "DELETE" });
    expect(delActive.status).toBe(200);
    const activeBody = (await delActive.json()) as { wasActive: boolean; activeThread: { id: string } | null; sessions: { id: string }[] };
    expect(activeBody.wasActive).toBe(true);
    expect(activeBody.activeThread?.id).toBe(second.id);
    expect(activeBody.sessions.map((s) => s.id)).toEqual([second.id]);

    const delLast = await app.request(`/api/experience-copilot/script/script_a/sessions/${second.id}`, { method: "DELETE" });
    expect(delLast.status).toBe(200);
    const lastBody = (await delLast.json()) as { wasActive: boolean; activeThread: { id: string } | null; sessions: { id: string }[] };
    expect(lastBody.wasActive).toBe(true);
    expect(lastBody.activeThread).toBeNull();
    expect(lastBody.sessions).toEqual([]);

    const delStale = await app.request(`/api/experience-copilot/script/script_a/sessions/${second.id}`, { method: "DELETE" });
    expect(delStale.status).toBe(404);
  });

  it("404s on wrong scriptId, chat-owned thread, and draft thread without touching rows", async () => {
    const { db, store, adapter } = await setup();
    const app = mountRoutes(adapter);
    const now = "2026-12-29T00:00:00.000Z";
    db.insert(characters).values({
      id: "char_sd", name: "Char", description: "",
      alternateGreetingsJson: "[]", extensionsJson: "{}", tagsJson: "[]",
      status: "active", createdAt: now, updatedAt: now,
    }).run();
    db.insert(chats).values({
      id: "chat_sd", characterId: "char_sd", personaId: null,
      activeBranchId: "br_sd", promptPresetId: null,
      title: "Chat", summary: "", messageHistoryLimit: 0,
      status: "active", createdAt: now, updatedAt: now,
    }).run();
    db.insert(chatBranches).values({
      id: "br_sd", chatId: "chat_sd", parentBranchId: null, forkedFromMessageId: null, label: "main", createdAt: now,
    }).run();
    const target = await store.startNewSession("script_a", "Target");
    const chatThread = await store.startNewChatSession("chat_sd", "br_sd", "sidechat-ooc", "Chat");
    db.insert(experienceCopilotThreads).values({
      id: "draft_sd", scriptId: null, draftSessionId: "d1",
      title: "Draft", archivedAt: null, createdAt: now, updatedAt: now,
    }).run();

    expect((await app.request(`/api/experience-copilot/script/script_b/sessions/${target.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await app.request(`/api/experience-copilot/script/script_a/sessions/${chatThread.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await app.request(`/api/experience-copilot/script/script_a/sessions/draft_sd`, { method: "DELETE" })).status).toBe(404);

    expect(await store.getById(target.id)).not.toBeNull();
    expect(await store.getById(chatThread.id)).not.toBeNull();
    expect(await store.getById("draft_sd")).not.toBeNull();
  });

  it("409s when an agent run or compaction is active for the target script session", async () => {
    const { db, store, adapter } = await setup();
    const app = mountRoutes(adapter);
    const thread = await store.startNewSession("script_a", "Busy");

    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => { releaseRun = resolve; });
    const handle = adapter.agentRuns.start(
      thread.id,
      { kind: "script", scriptId: "script_a" },
      async function* () {
        await runGate;
      },
    );
    try {
      const res = await app.request(`/api/experience-copilot/script/script_a/sessions/${thread.id}`, { method: "DELETE" });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: { details?: { reason?: string } } };
      expect(body.error.details?.reason).toBe("agent_run_active");
      expect(await store.getById(thread.id)).not.toBeNull();
    } finally {
      releaseRun();
      await handle.done;
    }

    const compactionLifecycle = createChatOwnerLifecycle({
      db,
      experienceCopilot: store,
      chatAgentSettings: strictTestDouble<ChatAgentSettingsStore>({}, "chatAgentSettings"),
      chats: strictTestDouble<ChatStore>({}, "chats"),
      kindAutoCompactDefault: async () => true,
      compactionKinds: new Map([["experience", { isRunning: (id) => id === thread.id }]]),
    });
    let compactionErr: unknown;
    try {
      await compactionLifecycle.deleteScriptSession("script_a", thread.id);
    } catch (err) {
      compactionErr = err;
    }
    expect(isDomainError(compactionErr)).toBe(true);
    if (isDomainError(compactionErr)) {
      expect(httpStatusForDomainError(compactionErr)).toBe(409);
      expect(compactionErr.details?.reason).toBe("compaction_in_progress");
    }
    expect(await store.getById(thread.id)).not.toBeNull();
  });

  it("cleans up only unreferenced attachment assets and keeps HTTP 200 if disk cleanup throws", async () => {
    const cleaned: string[] = [];
    const { store, adapter } = await setup(async (assetId) => {
      cleaned.push(assetId);
      if (assetId === "s_solo_api") throw new Error("simulated unlink failure");
    });
    const app = mountRoutes(adapter);
    const t1 = await store.startNewSession("script_a", "T1");
    const t2 = await store.startNewSession("script_a", "T2");
    await store.appendMessage(t1.id, {
      role: "user",
      content: "files",
      attachments: [
        { id: "a1", type: "image", name: "shared.png", mimeType: "image/png", sizeBytes: 10, assetId: "s_shared_api", includeInPrompt: true },
        { id: "a2", type: "image", name: "solo.png", mimeType: "image/png", sizeBytes: 10, assetId: "s_solo_api", includeInPrompt: true },
      ],
    });
    await store.appendMessage(t2.id, {
      role: "user",
      content: "shared ref",
      attachments: [
        { id: "a3", type: "image", name: "shared.png", mimeType: "image/png", sizeBytes: 10, assetId: "s_shared_api", includeInPrompt: true },
      ],
    });

    const res = await app.request(`/api/experience-copilot/script/script_a/sessions/${t1.id}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(cleaned).toEqual(["s_solo_api"]);
    expect(await store.getById(t1.id)).toBeNull();
    expect(await store.getById(t2.id)).not.toBeNull();
  });
});
