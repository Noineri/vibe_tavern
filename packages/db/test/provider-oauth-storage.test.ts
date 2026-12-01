import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHATGPT_PLAN_ENDPOINT, MODEL_FAVORITE_SCOPE } from "@vibe-tavern/domain";
import { createDb } from "../src/db-connection.js";
import { ProviderOAuthStore } from "../src/stores/provider-oauth-store.js";
import { ProviderStore } from "../src/stores/provider-store.js";
import { buildJournalCutFolder, REAL_DRIZZLE_DIR } from "./migration-journal-cut.js";

const TIMESTAMP = "2026-12-02T12:00:00.000Z";
const PRE_AUTH_MIGRATION = "0143_robust_lilith";
const OPENAI = { name: "OpenAI", providerPreset: "openai", endpoint: CHATGPT_PLAN_ENDPOINT };
const LOCAL_AUTH = { authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: "reg_1" } } as const;
const HELPER_AUTH = { authKind: "chatgpt_plan", planBinding: { kind: "helper", linkId: "link_1" } } as const;
const REGISTRATION = {
  id: "reg_1",
  issuer: "https://issuer.example.test",
  subject: "subject_1",
  clientId: "issued_client_1",
  email: "same@example.test",
  displayLabel: "Account one",
};

describe("provider OAuth storage", () => {
  test("upgrades a real pre-auth DB without changing legacy profiles or their favorites", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-provider-oauth-upgrade-"));
    const dbPath = join(root, "test.db");
    const legacy = (await createDb(dbPath, await buildJournalCutFolder(PRE_AUTH_MIGRATION))).$client;
    legacy.run(`INSERT INTO provider_profiles
      (id, name, provider_preset, endpoint, api_key, default_model, is_active, created_at, updated_at)
      VALUES ('prov_legacy', 'Legacy', 'openai', 'https://example.test/v1', 'legacy-fake-key', 'original-model', 1, ?, ?)`, [TIMESTAMP, TIMESTAMP]);
    legacy.run(`INSERT INTO provider_model_favorites
      (id, provider_profile_id, model_id, scope, created_at) VALUES ('favorite_legacy', 'prov_legacy', 'original-model', 'rp', ?)`, [TIMESTAMP]);
    legacy.close();

    const upgraded = await createDb(dbPath);
    const profiles = new ProviderStore(upgraded);
    expect(await profiles.getActive()).toMatchObject({
      id: "prov_legacy", name: "Legacy", endpoint: "https://example.test/v1", apiKey: "legacy-fake-key",
      defaultModel: "original-model", sortOrder: 0, authorization: { authKind: "api_key" },
    });
    expect(await profiles.listFavoriteModels("prov_legacy", MODEL_FAVORITE_SCOPE.rp)).toMatchObject([{ id: "favorite_legacy" }]);
    expect(await new ProviderOAuthStore(upgraded).listRegistrations()).toEqual([]);
    expect(upgraded.$client.query("PRAGMA foreign_key_check").all()).toEqual([]);

    const journal: { entries: { tag: string; when: number }[] } = await Bun.file(join(REAL_DRIZZLE_DIR, "meta", "_journal.json")).json();
    const preIndex = journal.entries.findIndex((entry) => entry.tag === PRE_AUTH_MIGRATION);
    expect(preIndex).toBeGreaterThanOrEqual(0);
    expect(journal.entries[preIndex + 1]!.when).toBeGreaterThan(journal.entries[preIndex]!.when);
    const watermark = upgraded.$client.query<{ latest: number }, []>("SELECT MAX(created_at) AS latest FROM __drizzle_migrations").get();
    expect(watermark?.latest).toBe(journal.entries.at(-1)?.when);
  });

  test("retains the exact plan source even when the destination has no matching registration or link", async () => {
    const db = await createDb(":memory:");
    const profiles = new ProviderStore(db);
    const created = await profiles.create({ ...OPENAI, authorization: LOCAL_AUTH, defaultModel: "chosen-model" });
    await profiles.addFavoriteModel(created.id, MODEL_FAVORITE_SCOPE.rp, { modelId: "chosen-model" });
    expect(await profiles.getById(created.id)).toMatchObject({ authorization: LOCAL_AUTH, apiKey: null, isActive: false });
    const duplicate = await profiles.duplicate(created.id);
    expect(duplicate).toMatchObject({ authorization: LOCAL_AUTH, defaultModel: "chosen-model", isActive: false });

    await profiles.update(created.id, { authorization: HELPER_AUTH });
    expect(db.$client.query("SELECT auth_kind, oauth_account_id, oauth_link_id FROM provider_profiles WHERE id = ?").get(created.id)).toEqual({
      auth_kind: "chatgpt_plan", oauth_account_id: null, oauth_link_id: "link_1",
    });
    const metadata = new ProviderOAuthStore(db);
    expect(await metadata.getLink("link_1")).toBeNull();
    expect(await metadata.getRegistration("reg_1")).toBeNull();
    expect(await profiles.getById(created.id)).toMatchObject({ authorization: HELPER_AUTH, defaultModel: "chosen-model" });
    expect(await profiles.listFavoriteModels(created.id, MODEL_FAVORITE_SCOPE.rp)).toMatchObject([{ modelId: "chosen-model" }]);

    await profiles.update(created.id, { authorization: { authKind: "api_key" } });
    expect(db.$client.query("SELECT auth_kind, oauth_account_id, oauth_link_id FROM provider_profiles WHERE id = ?").get(created.id)).toEqual({
      auth_kind: "api_key", oauth_account_id: null, oauth_link_id: null,
    });
  });

  test("stores only metadata, retains distinct registrations with the same email, and does not cascade profile removal", async () => {
    const db = await createDb(":memory:");
    const profiles = new ProviderStore(db);
    const metadata = new ProviderOAuthStore(db, { clock: { now: () => TIMESTAMP } });
    const extra = { ...REGISTRATION, accessToken: "do-not-store-this", refreshToken: "or-this" };
    const first = await metadata.saveRegistration(extra);
    const second = await metadata.saveRegistration({
      ...REGISTRATION, id: "reg_2", clientId: "issued_client_2", displayLabel: "Account two",
    });
    expect(first).toEqual({ ...REGISTRATION, createdAt: TIMESTAMP, updatedAt: TIMESTAMP, signedOutAt: null, backgroundConsentAt: null, welcomeAcknowledgedAt: null });
    expect(second).toMatchObject({ id: "reg_2", email: first.email, clientId: "issued_client_2" });
    await expect(metadata.saveRegistration({ ...REGISTRATION, subject: "other_subject" })).rejects.toThrow("identity");
    expect(await metadata.getRegistration("reg_1")).toEqual(first);

    const link = { id: "link_1", alias: "Private VT", remoteInstanceId: "installation_1", localAccountId: "reg_1" };
    await metadata.saveLink(link);
    await expect(metadata.saveLink({ ...link, localAccountId: "reg_2" })).rejects.toThrow("identity");
    await metadata.acknowledgeRegistrationWelcome("reg_1");
    await metadata.setRegistrationBackgroundConsent("reg_1", true);
    await metadata.setLinkBackgroundConsent("link_1", true);
    const profile = await profiles.create({ ...OPENAI, authorization: LOCAL_AUTH, defaultModel: "chosen-model" });
    const linked = await profiles.create({ ...OPENAI, authorization: HELPER_AUTH, defaultModel: "linked-model" });
    await metadata.markRegistrationSignedOut("reg_1");
    await metadata.revokeLink("link_1");
    expect(await metadata.getRegistration("reg_1")).toMatchObject({ signedOutAt: TIMESTAMP, backgroundConsentAt: null });
    expect(await metadata.getRegistration("reg_2")).toEqual(second);
    expect(await metadata.getLink("link_1")).toMatchObject({ revokedAt: TIMESTAMP, backgroundConsentAt: null });
    expect(await metadata.setRegistrationBackgroundConsent("reg_1", true)).toBeNull();
    expect(await metadata.setLinkBackgroundConsent("link_1", true)).toBeNull();
    await expect(metadata.saveLink(link)).rejects.toThrow("revocation");
    await metadata.markRegistrationSignedIn("reg_1");
    expect(await metadata.getRegistration("reg_1")).toMatchObject({ signedOutAt: null, backgroundConsentAt: null, welcomeAcknowledgedAt: TIMESTAMP });
    expect(await profiles.getById(profile.id)).toMatchObject({ authorization: LOCAL_AUTH, defaultModel: "chosen-model" });
    expect(await profiles.getById(linked.id)).toMatchObject({ authorization: HELPER_AUTH, defaultModel: "linked-model" });
    await profiles.delete(profile.id);
    expect(await metadata.getRegistration("reg_1")).not.toBeNull();
    expect(await metadata.getLink("link_1")).not.toBeNull();
    expect(await profiles.getById(linked.id)).not.toBeNull();
    for (const table of ["provider_oauth_registrations", "provider_oauth_links"]) {
      const columns = db.$client.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
      expect(columns.length).toBeGreaterThan(0);
      expect(columns.filter(({ name }) => /token|secret/i.test(name))).toEqual([]);
    }
  });

  test("keeps a prior API key dormant on a plan profile and does not treat malformed auth as legacy", async () => {
    const db = await createDb(":memory:");
    const profiles = new ProviderStore(db);
    const profile = await profiles.create({ ...OPENAI, apiKey: "legacy-fake-key" });
    await profiles.update(profile.id, { authorization: LOCAL_AUTH });
    await profiles.update(profile.id, { apiKey: "do-not-overwrite-dormant-key" });
    expect(await profiles.getById(profile.id)).toMatchObject({ authorization: LOCAL_AUTH, apiKey: null });
    await profiles.update(profile.id, { authorization: { authKind: "api_key" } });
    expect((await profiles.getById(profile.id))?.apiKey).toBe("legacy-fake-key");
    db.$client.run("UPDATE provider_profiles SET auth_kind = 'chatgpt_plan' WHERE id = ?", [profile.id]);
    await expect(profiles.getById(profile.id)).rejects.toThrow("Invalid stored provider authorization");
  });
});
