import { describe, expect, it } from "bun:test";
import { createDb, ExperienceCopilotStore, type StoreClock, type StoreIdGenerator, type StoreContainer, type CopilotContextMetrics, type AppDb, type ChatAgentSettingsStore, type ChatStore, type UiSettingsStore } from "@vibe-tavern/db";
import { ExperienceCopilotAdapter } from "../src/api/adapters/experience-copilot-adapter.js";
import { PRESET_LINK_NOT_CHAT_OWNED_CODE } from "../src/domain/sidechat/preset-link-guard.js";
import { isDomainError, type DomainError } from "../src/shared/errors.js";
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

async function setup() {
  clockStep = 0;
  const db = await createDb(":memory:");
  const store = new ExperienceCopilotStore(db, { clock: makeClock(), idGenerator: idGen });
  // The strict double carries the real store; an unprovided member throws a
  // labeled miss. `chatAgentSettings`/`chats` are the ctor's eager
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
      db: strictTestDouble<AppDb>({}, "db (construction ref)"),
      chats: strictTestDouble<ChatStore>({}, "chats (construction ref)"),
    },
    "ExperienceCopilotAdapter stores (session lifecycle)",
  ));
  return { store, adapter };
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
