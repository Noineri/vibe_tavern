import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHATGPT_PLAN_ENDPOINT, MODEL_FAVORITE_SCOPE, OPENROUTER_CACHE_TTL, resolveOpenRouterWarmingLimits, type OpenRouterModelPreferences } from "@vibe-tavern/domain";
import { createDb } from "../src/db-connection.js";
import { ProviderStore } from "../src/stores/provider-store.js";
import type { StoreClock, StoreIdGenerator } from "../src/persistence.js";
import { buildJournalCutFolder, REAL_DRIZZLE_DIR } from "./migration-journal-cut.js";
import { makeCreateProviderData } from "./provider-test-builders.js";

const PRE_ORR12_MIGRATION = "0145_certain_bushwacker";
const TIMESTAMP = "2026-12-07T12:00:00.000Z";
const LOCAL_AUTH = { authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: "reg_1" } } as const;
const HELPER_AUTH = { authKind: "chatgpt_plan", planBinding: { kind: "helper", linkId: "link_1" } } as const;

function makeStore(db: Awaited<ReturnType<typeof createDb>>) {
  let tick = 0;
  let seq = 0;
  const clock: StoreClock = {
    now: () => new Date(Date.parse(TIMESTAMP) + ++tick).toISOString(),
  };
  const idGenerator: StoreIdGenerator = {
    next: (prefix) => `${prefix}_orr12_${++seq}`,
  };
  return new ProviderStore(db, { clock, idGenerator });
}

describe("ProviderStore OpenRouter preferences and key revision (ORR-12)", () => {
  test("upgrades a pre-0146 DB preserving legacy rows and assigning distinct key revisions", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-orr12-upgrade-"));
    const dbPath = join(root, "upgrade.db");
    const legacy = (await createDb(dbPath, await buildJournalCutFolder(PRE_ORR12_MIGRATION))).$client;
    legacy.run(
      `INSERT INTO provider_profiles
        (id, name, provider_preset, endpoint, api_key, default_model, bind_per_model, is_active, created_at, updated_at)
       VALUES ('prov_legacy_1', 'Legacy OR', 'openrouter', 'https://openrouter.ai/api/v1', 'sk-old-1', 'anthropic/claude-sonnet-5', 1, 1, ?, ?)`,
      [TIMESTAMP, TIMESTAMP],
    );
    legacy.run(
      `INSERT INTO provider_profiles
        (id, name, provider_preset, endpoint, api_key, default_model, bind_per_model, is_active, created_at, updated_at)
       VALUES ('prov_legacy_2', 'Legacy Local', 'openai_compat', 'http://localhost:1234/v1', NULL, 'local-model', 0, 0, ?, ?)`,
      [TIMESTAMP, TIMESTAMP],
    );
    legacy.run(
      `INSERT INTO provider_model_favorites
        (id, provider_profile_id, model_id, scope, created_at)
       VALUES ('fav_1', 'prov_legacy_1', 'anthropic/claude-sonnet-5', 'rp', ?)`,
      [TIMESTAMP],
    );
    legacy.run(
      `INSERT INTO provider_model_settings
        (id, provider_profile_id, model_id, settings_json, created_at, updated_at)
       VALUES ('pms_1', 'prov_legacy_1', 'anthropic/claude-sonnet-5', '{"temperature":0.4}', ?, ?)`,
      [TIMESTAMP, TIMESTAMP],
    );
    legacy.close();

    const upgraded = await createDb(dbPath);
    const store = makeStore(upgraded);

    const first = await store.getById("prov_legacy_1");
    const second = await store.getById("prov_legacy_2");
    expect(first).toMatchObject({
      id: "prov_legacy_1",
      name: "Legacy OR",
      apiKey: "sk-old-1",
      defaultModel: "anthropic/claude-sonnet-5",
      bindPerModel: true,
      isActive: true,
      openRouterModelPreferences: {},
    });
    expect(second).toMatchObject({
      id: "prov_legacy_2",
      name: "Legacy Local",
      apiKey: null,
      defaultModel: "local-model",
      bindPerModel: false,
      isActive: false,
      openRouterModelPreferences: {},
    });
    expect(first?.keyRevision).toBeTruthy();
    expect(second?.keyRevision).toBeTruthy();
    expect(first?.keyRevision).not.toBe("rev_legacy");
    expect(first?.keyRevision).not.toBe(second?.keyRevision);

    expect(await store.listFavoriteModels("prov_legacy_1", MODEL_FAVORITE_SCOPE.rp)).toMatchObject([{ id: "fav_1" }]);
    expect((await store.getModelSettings("prov_legacy_1", "anthropic/claude-sonnet-5"))?.settings).toEqual({ temperature: 0.4 });
    expect(upgraded.$client.query("PRAGMA foreign_key_check").all()).toEqual([]);

    const journal: { entries: { tag: string; when: number }[] } = await Bun.file(join(REAL_DRIZZLE_DIR, "meta", "_journal.json")).json();
    const preIndex = journal.entries.findIndex((entry) => entry.tag === PRE_ORR12_MIGRATION);
    expect(preIndex).toBeGreaterThanOrEqual(0);
    expect(journal.entries[preIndex + 1]!.when).toBeGreaterThan(journal.entries[preIndex]!.when);
    const watermark = upgraded.$client.query<{ latest: number }, []>("SELECT MAX(created_at) AS latest FROM __drizzle_migrations").get();
    expect(watermark?.latest).toBe(journal.entries.at(-1)?.when);
  });

  test("round-trips sparse per-model preferences, resets cleanly, and stays isolated from bindPerModel overlays", async () => {
    const db = await createDb(":memory:");
    const store = makeStore(db);

    const empty = await store.create(makeCreateProviderData({ name: "Empty" }));
    expect(empty.openRouterModelPreferences).toEqual({});
    expect(empty.keyRevision).toBeTruthy();

    const initialPrefs: OpenRouterModelPreferences = {
      "anthropic/claude-sonnet-5": {
        routeTag: "anthropic",
        cache: { enabled: true, ttl: OPENROUTER_CACHE_TTL.fiveMinutes },
        expiryWarningEnabled: true,
        warmingEnabled: true,
        warmingLimitUsd: "0.10",
        warmingLimitMinutes: "30",
        warmingLimitAttempts: 4,
      },
      "google/gemini-2.5-pro": {
        routeTag: null,
        cache: { enabled: false, ttl: OPENROUTER_CACHE_TTL.oneHour },
        warmingEnabled: false,
      },
      "x-ai/grok-4": {},
    };

    const created = await store.create(makeCreateProviderData({
      name: "OpenRouter",
      bindPerModel: false,
      openRouterModelPreferences: initialPrefs,
    }));
    await store.activate(created.id);

    expect(created.openRouterModelPreferences).toEqual(initialPrefs);
    expect(created.openRouterModelPreferences?.["x-ai/grok-4"]).not.toHaveProperty("warmingEnabled");
    expect((await store.getById(created.id))?.openRouterModelPreferences).toEqual(initialPrefs);
    expect((await store.getActive())?.openRouterModelPreferences).toEqual(initialPrefs);
    expect((await store.listAll()).find((p) => p.id === created.id)?.openRouterModelPreferences).toEqual(initialPrefs);

    // Sampler overlays and bindPerModel toggles remain independent of OpenRouter preferences.
    await store.upsertModelSettings(created.id, "anthropic/claude-sonnet-5", { temperature: 0.35, maxTokens: 4096 });
    await store.update(created.id, { bindPerModel: true, temperature: 0.65 });
    const afterSamplerEdit = await store.getById(created.id);
    expect(afterSamplerEdit?.openRouterModelPreferences).toEqual(initialPrefs);
    expect(afterSamplerEdit?.keyRevision).toBe(created.keyRevision);
    expect((await store.getModelSettings(created.id, "anthropic/claude-sonnet-5"))?.settings).toEqual({
      temperature: 0.35,
      maxTokens: 4096,
    });

    // Updating one model preference preserves sampler overlay and keyRevision.
    const nextPrefs: OpenRouterModelPreferences = {
      "anthropic/claude-sonnet-5": { routeTag: "amazon-bedrock/global", expiryWarningEnabled: false },
    };
    const updated = await store.update(created.id, { openRouterModelPreferences: nextPrefs });
    expect(updated.openRouterModelPreferences).toEqual(nextPrefs);
    expect(updated.keyRevision).toBe(created.keyRevision);
    expect((await store.getModelSettings(created.id, "anthropic/claude-sonnet-5"))?.settings).toEqual({
      temperature: 0.35,
      maxTokens: 4096,
    });

    // Resetting preferences to {} clears them without altering other fields.
    const reset = await store.update(created.id, { openRouterModelPreferences: {} });
    expect(reset.openRouterModelPreferences).toEqual({});
    expect(reset.temperature).toBe(0.65);
    expect(reset.bindPerModel).toBe(true);
    expect(reset.keyRevision).toBe(created.keyRevision);
  });

  test("degrades corrupted or invalid stored preference JSON safely without enabling paid warming", async () => {
    const db = await createDb(":memory:");
    const store = makeStore(db);
    const created = await store.create(makeCreateProviderData({ name: "Corrupt" }));

    for (const badPayload of ["{not-json", "[]", "null", "42"]) {
      db.$client.run("UPDATE provider_profiles SET openrouter_model_preferences_json = ? WHERE id = ?", [badPayload, created.id]);
      expect((await store.getById(created.id))?.openRouterModelPreferences).toEqual({});
    }

    const mixedPayload = JSON.stringify({
      "": { routeTag: "should-drop-empty-key" },
      "bad-entry": "not-an-object",
      "incomplete-warm": { routeTag: "anthropic", warmingEnabled: true, warmingLimitUsd: "0" },
      "bad-fields": {
        routeTag: "",
        cache: { enabled: true, ttl: "10m" },
        expiryWarningEnabled: "yes",
        warmingEnabled: "true",
        warmingLimitUsd: "-0.10",
        warmingLimitMinutes: "1.5",
      },
      "valid/model": {
        routeTag: "google-ai-studio/flex",
        cache: { enabled: true, ttl: "5m" },
        warmingEnabled: true,
        warmingLimitUsd: "0.25",
        warmingLimitMinutes: "45",
      },
    });
    db.$client.run("UPDATE provider_profiles SET openrouter_model_preferences_json = ? WHERE id = ?", [mixedPayload, created.id]);

    expect((await store.getById(created.id))?.openRouterModelPreferences).toEqual({
      "incomplete-warm": { routeTag: "anthropic" },
      "bad-fields": {},
      "valid/model": {
        routeTag: "google-ai-studio/flex",
        cache: { enabled: true, ttl: "5m" },
        warmingEnabled: true,
        warmingLimitUsd: "0.25",
        warmingLimitMinutes: "45",
      },
    });
  });

  test("canonical clears and legacy count defaults survive storage without enabling corrupt settings", async () => {
    const db = await createDb(":memory:");
    const store = makeStore(db);
    const armed = { routeTag: "anthropic", warmingEnabled: true, warmingLimitMinutes: "30" };
    const legacy = { ...armed, warmingLimitUsd: "0.10" };
    const created = await store.create(makeCreateProviderData({ openRouterModelPreferences: {
      legacy, counted: { ...legacy, warmingLimitAttempts: 7 }, legacyNull: { ...legacy, warmingLimitAttempts: null },
      canonical: { ...legacy, warmingLimitAttempts: 7, warmingCaps: { usd: null, attempts: null }, warmingIntervalSeconds: 420 },
    } }));
    const saved = (await store.getById(created.id))?.openRouterModelPreferences;
    expect(resolveOpenRouterWarmingLimits(saved?.legacy)).toEqual({ intervalSeconds: 270, minutes: "30", caps: { usd: "0.1", attempts: 3 } });
    expect(resolveOpenRouterWarmingLimits(saved?.legacyNull)?.caps.attempts).toBe(3);
    expect(resolveOpenRouterWarmingLimits(saved?.counted)?.caps.attempts).toBe(7);
    expect(saved?.canonical).not.toHaveProperty("warmingLimitUsd");
    expect(saved?.canonical).not.toHaveProperty("warmingLimitAttempts");
    expect(saved?.canonical?.warmingEnabled).toBe(true);
    expect(resolveOpenRouterWarmingLimits(saved?.canonical)).toEqual({ intervalSeconds: 420, minutes: "30", caps: { usd: null, attempts: null } });

    for (const bad of [{ warmingCaps: { usd: "", attempts: null } }, { warmingIntervalSeconds: 0 }, { warmingLimitAttempts: 100 }]) {
      db.$client.run("UPDATE provider_profiles SET openrouter_model_preferences_json = ? WHERE id = ?", [JSON.stringify({ model: { ...legacy, ...bad } }), created.id]);
      const read = (await store.getById(created.id))?.openRouterModelPreferences?.model;
      expect(read?.warmingEnabled).not.toBe(true);
      expect(resolveOpenRouterWarmingLimits(read)).toBeUndefined();
    }
  });

  test("rotates keyRevision only on real credential changes and ignores spoofed revisions", async () => {
    const db = await createDb(":memory:");
    const store = makeStore(db);
    const created = await store.create(makeCreateProviderData({
      name: "Rotation",
      providerPreset: "openai",
      endpoint: CHATGPT_PLAN_ENDPOINT,
      apiKey: "sk-initial",
    }));
    const rev1 = created.keyRevision;
    expect(rev1).toBeTruthy();

    // Unrelated edits and re-saving the identical key keep keyRevision stable.
    const sameKey = await store.update(created.id, { name: "Renamed", temperature: 0.4, apiKey: "sk-initial" });
    expect(sameKey.keyRevision).toBe(rev1);

    // Runtime-smuggled keyRevision cannot overwrite the server revision.
    const spoofedAttempt = await store.update(created.id, {
      temperature: 0.5,
      keyRevision: "spoofed-rev",
    } as Parameters<ProviderStore["update"]>[1]);
    expect(spoofedAttempt.keyRevision).toBe(rev1);

    // Changing API key rotates revision.
    const rotated = await store.update(created.id, { apiKey: "sk-second" });
    const rev2 = rotated.keyRevision;
    expect(rev2).toBeTruthy();
    expect(rev2).not.toBe(rev1);

    // Clearing API key rotates revision; clearing again when already null does not.
    const cleared = await store.update(created.id, { apiKey: null });
    const rev3 = cleared.keyRevision;
    expect(rev3).toBeTruthy();
    expect(rev3).not.toBe(rev2);
    expect((await store.update(created.id, { apiKey: null })).keyRevision).toBe(rev3);

    // Setting a new API key rotates revision.
    const restored = await store.update(created.id, { apiKey: "sk-third" });
    const rev4 = restored.keyRevision;
    expect(rev4).toBeTruthy();
    expect(rev4).not.toBe(rev3);

    // Switching to ChatGPT plan auth rotates revision; dormant key writes do not rotate.
    const planLocal = await store.update(created.id, { authorization: LOCAL_AUTH });
    const rev5 = planLocal.keyRevision;
    expect(rev5).toBeTruthy();
    expect(rev5).not.toBe(rev4);
    expect((await store.update(created.id, { apiKey: "ignored-dormant-write" })).keyRevision).toBe(rev5);
    expect((await store.update(created.id, { authorization: LOCAL_AUTH })).keyRevision).toBe(rev5);

    // Changing plan binding rotates revision.
    const planHelper = await store.update(created.id, { authorization: HELPER_AUTH });
    const rev6 = planHelper.keyRevision;
    expect(rev6).toBeTruthy();
    expect(rev6).not.toBe(rev5);

    // Switching back to API key (reactivating dormant key) rotates revision.
    const backToKey = await store.update(created.id, { authorization: { authKind: "api_key" } });
    expect(backToKey.apiKey).toBe("sk-third");
    expect(backToKey.keyRevision).toBeTruthy();
    expect(backToKey.keyRevision).not.toBe(rev6);
  });

  test("duplicating a profile never clones a paid warming opt-in and issues a fresh keyRevision", async () => {
    const db = await createDb(":memory:");
    const store = makeStore(db);
    const sourcePrefs: OpenRouterModelPreferences = {
      "anthropic/claude-sonnet-5": {
        routeTag: "anthropic",
        cache: { enabled: true, ttl: "1h" },
        expiryWarningEnabled: true,
        warmingEnabled: true,
        warmingLimitUsd: "0.25",
        warmingLimitMinutes: "45",
      },
      "google/gemini-2.5-pro": {
        routeTag: "google-ai-studio/flex",
        warmingEnabled: false,
        warmingLimitUsd: "0.10",
        warmingLimitMinutes: "30",
      },
    };
    const original = await store.create(makeCreateProviderData({
      name: "Original OR",
      openRouterModelPreferences: sourcePrefs,
    }));

    const copy = await store.duplicate(original.id);
    expect(copy.id).not.toBe(original.id);
    expect(copy.keyRevision).toBeTruthy();
    expect(copy.keyRevision).not.toBe(original.keyRevision);
    expect(copy.openRouterModelPreferences).toEqual({
      "anthropic/claude-sonnet-5": {
        routeTag: "anthropic",
        cache: { enabled: true, ttl: "1h" },
        expiryWarningEnabled: true,
        warmingLimitUsd: "0.25",
        warmingLimitMinutes: "45",
      },
      "google/gemini-2.5-pro": {
        routeTag: "google-ai-studio/flex",
        warmingEnabled: false,
        warmingLimitUsd: "0.10",
        warmingLimitMinutes: "30",
      },
    });
    expect(copy.openRouterModelPreferences?.["anthropic/claude-sonnet-5"]).not.toHaveProperty("warmingEnabled");
    expect((await store.getById(original.id))?.openRouterModelPreferences).toEqual(sourcePrefs);
  });
});
