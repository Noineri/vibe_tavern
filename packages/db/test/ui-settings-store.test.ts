import { describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb } from "../src/db-connection.js";
import { eq } from "drizzle-orm";
import { IMAGE_DESCRIPTION_MODE } from "@vibe-tavern/domain";
import { promptPresets } from "../src/db-schema.js";
import { UiSettingsStore, type UiSettingsUpdate } from "../src/stores/ui-settings-store.js";
import { ProviderStore, type CreateProviderData } from "../src/stores/provider-store.js";
import type { StoreClock, StoreIdGenerator } from "../src/persistence.js";

const testClock: StoreClock = { now: () => "2026-06-06T00:00:00.000Z" };
let nextId = 0;
const testIdGen: StoreIdGenerator = { next: (prefix: string) => `${prefix}_test_${++nextId}` };

const baseProfile: CreateProviderData = {
	name: "Shared",
	providerPreset: "custom",
	endpoint: "https://localhost/v1",
};

test("deleting the active prompt preset clears only its settings foreign key", async () => {
	const db = await createDb(":memory:");
	const settings = new UiSettingsStore(db, { clock: testClock });
	const id = "preset_fk";
	const timestamp = testClock.now();
	await db.insert(promptPresets).values({ id, name: "Preset", createdAt: timestamp, updatedAt: timestamp }).run();
	await settings.update({ activePromptPresetId: id, language: "en", theme: "light" });
	expect((await settings.get()).activePromptPresetId).toBe(id);
	await db.delete(promptPresets).where(eq(promptPresets.id, id)).run();
	expect(await settings.get()).toMatchObject({ activePromptPresetId: null, language: "en", theme: "light" });
});

async function mkSettingsStore() {
	const dir = await mkdtemp(join(tmpdir(), "vt-ui-set-test-"));
	const db = await createDb(join(dir, "test.db"));
	return {
		settings: new UiSettingsStore(db, { clock: testClock, idGenerator: testIdGen }),
		providers: new ProviderStore(db, { clock: testClock, idGenerator: testIdGen, content: null }),
	};
}

describe("UiSettingsStore — chat impersonation draft enhancement", () => {
	test("defaults off and persists the enhancement toggle", async () => {
		const { settings } = await mkSettingsStore();
		expect((await settings.get()).chatImpersonateEnhanceDraft).toBe(false);

		await settings.update({ chatImpersonateEnhanceDraft: true });
		expect((await settings.get()).chatImpersonateEnhanceDraft).toBe(true);
	});
});

describe("UiSettingsStore — per-context secondary-model pairs (SUM-5)", () => {
	test("defaults are null for the summary and message-editor pairs", async () => {
		const { settings } = await mkSettingsStore();
		const got = await settings.get();
		expect(got.summaryProviderId).toBeNull();
		expect(got.summaryModelName).toBeNull();
		expect(got.messageEditorProviderId).toBeNull();
		expect(got.messageEditorModelName).toBeNull();
	});

	test("persists and clears each context pair independently", async () => {
		const { settings } = await mkSettingsStore();
		await settings.update({
			summaryProviderId: "prov_a",
			summaryModelName: "glm-5.2",
			messageEditorProviderId: "prov_b",
			messageEditorModelName: "gpt-x",
		});
		let got = await settings.get();
		expect(got.summaryProviderId).toBe("prov_a");
		expect(got.summaryModelName).toBe("glm-5.2");
		expect(got.messageEditorProviderId).toBe("prov_b");
		expect(got.messageEditorModelName).toBe("gpt-x");

		// Clearing the summary pin leaves the editor pair untouched — the two
		// contexts no longer share one slot (the SUM-5 leak).
		await settings.update({ summaryProviderId: null, summaryModelName: null });
		got = await settings.get();
		expect(got.summaryProviderId).toBeNull();
		expect(got.summaryModelName).toBeNull();
		expect(got.messageEditorProviderId).toBe("prov_b");
		expect(got.messageEditorModelName).toBe("gpt-x");
	});
});

describe("UiSettingsStore — coauthor binding fields", () => {
	test("defaults are null for the coauthor binding and the lore model pair", async () => {
		const { settings } = await mkSettingsStore();
		const got = await settings.get();
		expect(got.coauthorProviderId).toBeNull();
		expect(got.coauthorLoreProviderId).toBeNull();
		expect(got.coauthorLoreModelName).toBeNull();
	});

	test("round-trips the coauthor binding independently from the lore pair", async () => {
		const { settings, providers } = await mkSettingsStore();
		const coauthorProfile = await providers.create(baseProfile);
		const loreProfile = await providers.create({ ...baseProfile, name: "Lore" });
		const updated = await settings.update({
			coauthorProviderId: coauthorProfile.id,
			coauthorLoreProviderId: loreProfile.id,
			coauthorLoreModelName: "gpt-4o-mini",
		});
		expect(updated.coauthorProviderId).toBe(coauthorProfile.id);
		expect(updated.coauthorLoreProviderId).toBe(loreProfile.id);
		expect(updated.coauthorLoreModelName).toBe("gpt-4o-mini");

		const reread = await settings.get();
		expect(reread.coauthorProviderId).toBe(coauthorProfile.id);
		expect(reread.coauthorLoreProviderId).toBe(loreProfile.id);
		expect(reread.coauthorLoreModelName).toBe("gpt-4o-mini");
	});

	test("partial update preserves the coauthor binding and all legacy fields", async () => {
		const { settings, providers } = await mkSettingsStore();
		const profile = await providers.create(baseProfile);
		await settings.update({
			coauthorProviderId: profile.id,
			theme: "light",
			language: "ru",
		});

		// Only swap the theme, leave the binding.
		const after = await settings.update({ theme: "dark" });
		expect(after.coauthorProviderId).toBe(profile.id);
		// Legacy fields untouched by the partial.
		expect(after.theme).toBe("dark");
		expect(after.language).toBe("ru");
	});

	test("explicit null clears a lore pair without disturbing the coauthor binding", async () => {
		const { settings, providers } = await mkSettingsStore();
		const coauthorProfile = await providers.create(baseProfile);
		const loreProfile = await providers.create({ ...baseProfile, name: "Lore" });
		await settings.update({
			coauthorProviderId: coauthorProfile.id,
			coauthorLoreProviderId: loreProfile.id,
			coauthorLoreModelName: "lore-model",
		});

		const cleared = await settings.update({ coauthorLoreProviderId: null, coauthorLoreModelName: null });
		expect(cleared.coauthorLoreProviderId).toBeNull();
		expect(cleared.coauthorLoreModelName).toBeNull();
		expect(cleared.coauthorProviderId).toBe(coauthorProfile.id);
	});

	test("deleting the bound provider leaves a dangling id (resolved by adapter, not DB FK)", async () => {
		// Unlike activePromptPresetId (CREATE TABLE FK with ON DELETE SET NULL),
		// coauthorProviderId has no DB-level FK — matching aiAssistantProviderId.
		// A deleted provider leaves a dangling id that the ChatAdapter resolves
		// by failing closed (`coauthor_model_required`, CG-2) — never the RP
		// active profile. The store simply retains the stale id.
		const { settings, providers } = await mkSettingsStore();
		const profile = await providers.create(baseProfile);
		await settings.update({ coauthorProviderId: profile.id });

		await providers.delete(profile.id);

		const after = await settings.get();
		// No FK null-out; the stale id persists and is resolved at the adapter boundary.
		expect(after.coauthorProviderId).toBe(profile.id);
	});

	test("ensureDefaults seeds the coauthor binding and lore pair as null", async () => {
		const { settings } = await mkSettingsStore();
		const seeded = await settings.ensureDefaults();
		expect(seeded.coauthorProviderId).toBeNull();
		expect(seeded.coauthorLoreProviderId).toBeNull();
		expect(seeded.coauthorLoreModelName).toBeNull();
	});
});

describe("UiSettingsStore — STT scenario pointers (ST-1)", () => {
	test("defaults are null for both activeDictationProfileId and activeVoiceMessageProfileId", async () => {
		const { settings } = await mkSettingsStore();
		const got = await settings.get();
		expect(got.activeDictationProfileId).toBeNull();
		expect(got.activeVoiceMessageProfileId).toBeNull();
	});

	test("persists both pointers independently and round-trips a fresh read", async () => {
		const { settings } = await mkSettingsStore();
		const updated = await settings.update({
			activeDictationProfileId: "stt_profile_fast",
			activeVoiceMessageProfileId: "stt_profile_emotive",
		});
		expect(updated.activeDictationProfileId).toBe("stt_profile_fast");
		expect(updated.activeVoiceMessageProfileId).toBe("stt_profile_emotive");

		const reread = await settings.get();
		expect(reread.activeDictationProfileId).toBe("stt_profile_fast");
		expect(reread.activeVoiceMessageProfileId).toBe("stt_profile_emotive");

		// Same profile may back both scenarios.
		const same = await settings.update({
			activeDictationProfileId: "stt_profile_shared",
			activeVoiceMessageProfileId: "stt_profile_shared",
		});
		expect(same.activeDictationProfileId).toBe(same.activeVoiceMessageProfileId);
	});

	test("partial pointer update preserves the other pointer and legacy fields", async () => {
		const { settings } = await mkSettingsStore();
		await settings.update({ activeDictationProfileId: "stt_profile_a" });
		const updated = await settings.update({ activeVoiceMessageProfileId: "stt_profile_b" });
		expect(updated.activeDictationProfileId).toBe("stt_profile_a");
		expect(updated.activeVoiceMessageProfileId).toBe("stt_profile_b");
		expect(updated.theme).toBe("dark"); // untouched legacy field survived
	});

	test("clearing a pointer back to null round-trips", async () => {
		const { settings } = await mkSettingsStore();
		await settings.update({ activeDictationProfileId: "stt_profile_a" });
		const cleared = await settings.update({ activeDictationProfileId: null });
		expect(cleared.activeDictationProfileId).toBeNull();
		expect(await settings.get()).toMatchObject({ activeDictationProfileId: null });
	});

	test("ensureDefaults seeds both STT pointers as null", async () => {
		const { settings } = await mkSettingsStore();
		const seeded = await settings.ensureDefaults();
		expect(seeded.activeDictationProfileId).toBeNull();
		expect(seeded.activeVoiceMessageProfileId).toBeNull();
	});
});

const oracleDefaults = {
	modelCatalogAutoRefresh: false,
	modelCatalogUseProxy: false,
	reasoningEffortFallbackDirection: "higher",
} as const;

describe("UiSettingsStore — model oracle preferences", () => {
	test("default reads and singleton creation opt out of both network settings", async () => {
		const { settings } = await mkSettingsStore();
		expect(await settings.get()).toMatchObject(oracleDefaults);
		expect(await settings.ensureDefaults()).toMatchObject(oracleDefaults);
	});

	test("first insert and partial updates persist independently through reopen", async () => {
		const dir = await mkdtemp(join(tmpdir(), "vt-ui-oracle-reopen-"));
		const path = join(dir, "test.db");
		const db = await createDb(path);
		try {
			const settings = new UiSettingsStore(db);
			await settings.update({ modelCatalogAutoRefresh: true, reasoningEffortFallbackDirection: "lower", theme: "light" });
			expect(await settings.update({ modelCatalogUseProxy: true })).toMatchObject({
				modelCatalogAutoRefresh: true, modelCatalogUseProxy: true, reasoningEffortFallbackDirection: "lower", theme: "light",
			});
			await settings.update({ modelCatalogAutoRefresh: false });
		} finally {
			db.$client.close();
		}
		const reopened = new UiSettingsStore(await createDb(path));
		expect(await reopened.get()).toMatchObject({
			modelCatalogAutoRefresh: false, modelCatalogUseProxy: true, reasoningEffortFallbackDirection: "lower", theme: "light",
		});
	});

	test("upgrade adds defaults to an existing pre-oracle migration state", async () => {
		const source = join(import.meta.dir, "..", "drizzle");
		const dir = await mkdtemp(join(tmpdir(), "vt-ui-oracle-upgrade-"));
		const old = join(dir, "pre-oracle");
		await mkdir(join(old, "meta"), { recursive: true });
		const journal = await Bun.file(join(source, "meta", "_journal.json")).json() as { entries: Array<{ tag: string }> };
		const lastLegacyIndex = journal.entries.findIndex(({ tag }) => tag === "0141_sidechat-search");
		expect(lastLegacyIndex).toBeGreaterThanOrEqual(0);
		const entries = journal.entries.slice(0, lastLegacyIndex + 1);
		await Promise.all(entries.map(({ tag }) => copyFile(join(source, `${tag}.sql`), join(old, `${tag}.sql`))));
		await Bun.write(join(old, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }));

		const path = join(dir, "legacy.db");
		const legacy = await createDb(path, old);
		try {
			legacy.$client.run("INSERT INTO ui_settings (id, theme, language, updated_at) VALUES (?, ?, ?, ?)", ["default", "light", "ru", "legacy"]);
		} finally {
			legacy.$client.close();
		}
	const upgraded = new UiSettingsStore(await createDb(path));
	expect(await upgraded.get()).toMatchObject({ ...oracleDefaults, theme: "light", language: "ru", updatedAt: "legacy" });
});

describe("UiSettingsStore — image description setting (NI-22)", () => {
	test("a clean database and ensureDefaults invent no model — the field reads as the legacy null sentinel", async () => {
		const { settings } = await mkSettingsStore();
		expect((await settings.get()).imageDescriptionSetting).toBeNull();
		expect((await settings.ensureDefaults()).imageDescriptionSetting).toBeNull();
	});

	test("adopted pair round-trips all three modes through a reopen", async () => {
		const dir = await mkdtemp(join(tmpdir(), "vt-ui-imgdesc-reopen-"));
		const path = join(dir, "test.db");
		const target = { providerProfileId: "prov_img", model: "glm-5.3-flash" };
		const db = await createDb(path);
		try {
			const settings = new UiSettingsStore(db, { clock: testClock });
			for (const mode of Object.values(IMAGE_DESCRIPTION_MODE)) {
				expect(await settings.update({ imageDescriptionSetting: { mode, target } })).toMatchObject({
					imageDescriptionSetting: { mode, target },
				});
			}
		} finally {
			db.$client.close();
		}
		// The last written mode survives a real close/reopen — JSON actually persisted.
		const reopened = new UiSettingsStore(await createDb(path));
		expect((await reopened.get()).imageDescriptionSetting).toEqual({
			mode: IMAGE_DESCRIPTION_MODE.manualOnly,
			target,
		});
	});

	test("an explicit cleared target is a distinct stored state from legacy null", async () => {
		const dir = await mkdtemp(join(tmpdir(), "vt-ui-imgdesc-clear-"));
		const path = join(dir, "test.db");
		const db = await createDb(path);
		try {
			const settings = new UiSettingsStore(db, { clock: testClock });
			const cleared = await settings.update({
				imageDescriptionSetting: { mode: IMAGE_DESCRIPTION_MODE.manualOnly, target: null },
			});
			expect(cleared.imageDescriptionSetting).toEqual({ mode: IMAGE_DESCRIPTION_MODE.manualOnly, target: null });
		} finally {
			db.$client.close();
		}
		// The adopted clear persists as a record — it never collapses to the NULL legacy sentinel.
		const reopened = new UiSettingsStore(await createDb(path));
		expect((await reopened.get()).imageDescriptionSetting).toEqual({
			mode: IMAGE_DESCRIPTION_MODE.manualOnly,
			target: null,
		});

		// Writing the legacy sentinel back is a distinct state again.
		const backDb = await createDb(path);
		try {
			const settings = new UiSettingsStore(backDb, { clock: testClock });
			expect((await settings.update({ imageDescriptionSetting: null })).imageDescriptionSetting).toBeNull();
		} finally {
			backDb.$client.close();
		}
	});

	test("an unrelated PATCH preserves the adopted setting and the setting PATCH preserves unrelated fields", async () => {
		const { settings } = await mkSettingsStore();
		const target = { providerProfileId: "prov_img", model: "glm-5.3-flash" };
		await settings.update({
			theme: "light",
			language: "ru",
			imageDescriptionSetting: { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target },
		});
		const after = await settings.update({ theme: "dark" });
		expect(after.theme).toBe("dark");
		expect(after.language).toBe("ru");
		expect(after.imageDescriptionSetting).toEqual({ mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target });

		const swapped = await settings.update({
			imageDescriptionSetting: { mode: IMAGE_DESCRIPTION_MODE.manualOnly, target: null },
		});
		expect(swapped.imageDescriptionSetting).toEqual({ mode: IMAGE_DESCRIPTION_MODE.manualOnly, target: null });
		expect(swapped.theme).toBe("dark");
		expect(swapped.language).toBe("ru");
	});

	test("adopting and clearing the setting never touches provider legacy assignments", async () => {
		const { settings, providers } = await mkSettingsStore();
		const profile = await providers.create({ ...baseProfile, name: "Vision", visionModel: "legacy-vision-model" });
		await settings.update({
			imageDescriptionSetting: {
				mode: IMAGE_DESCRIPTION_MODE.whenNeeded,
				target: { providerProfileId: profile.id, model: "glm-5.3-flash" },
			},
		});
		await settings.update({ imageDescriptionSetting: null });
		expect((await providers.getById(profile.id))?.visionModel).toBe("legacy-vision-model");
		expect((await settings.get()).imageDescriptionSetting).toBeNull();
	});

	test("malformed stored values degrade to the legacy null sentinel instead of throwing", async () => {
		// NI-23 validates every write upstream, so non-NULL garbage can only be
		// external corruption — the read path must never crash the settings load.
		const dir = await mkdtemp(join(tmpdir(), "vt-ui-imgdesc-corrupt-"));
		const path = join(dir, "test.db");
		const db = await createDb(path);
		try {
			const settings = new UiSettingsStore(db, { clock: testClock });
			await settings.update({
				imageDescriptionSetting: { mode: IMAGE_DESCRIPTION_MODE.always, target: { providerProfileId: "prov_img", model: "m" } },
			});
			for (const junk of ["not json", "", "null", '"text"', '{"mode":"bogus","target":null}', '{"mode":"when_needed"}']) {
				db.$client.run("UPDATE ui_settings SET image_description_setting = ?", [junk]);
				expect((await settings.get()).imageDescriptionSetting).toBeNull();
			}
		} finally {
			db.$client.close();
		}
	});

	test("upgrade from the real committed journal keeps the setting unset and preserves existing legacy assignments", async () => {
		const source = join(import.meta.dir, "..", "drizzle");
		const dir = await mkdtemp(join(tmpdir(), "vt-ui-imgdesc-upgrade-"));
		const old = join(dir, "pre-image-description");
		await mkdir(join(old, "meta"), { recursive: true });
		const journal = await Bun.file(join(source, "meta", "_journal.json")).json() as { entries: Array<{ tag: string }> };
		const lastLegacyIndex = journal.entries.findIndex(({ tag }) => tag === "0142_famous_newton_destine");
		expect(lastLegacyIndex).toBeGreaterThanOrEqual(0);
		const entries = journal.entries.slice(0, lastLegacyIndex + 1);
		await Promise.all(entries.map(({ tag }) => copyFile(join(source, `${tag}.sql`), join(old, `${tag}.sql`))));
		await Bun.write(join(old, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }));

		// Seed both rows with columns from the historical journal, not current store projections.
		const path = join(dir, "legacy.db");
		const legacy = await createDb(path, old);
		try {
			legacy.$client.run("INSERT INTO ui_settings (id, theme, language, updated_at) VALUES (?, ?, ?, ?)", ["default", "light", "ru", "legacy"]);
			legacy.$client.run(
				"INSERT INTO provider_profiles (id, name, provider_preset, endpoint, vision_model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
				["prov_legacy_vision", "Vision", baseProfile.providerPreset, baseProfile.endpoint, "legacy-vision-model", testClock.now(), testClock.now()],
			);
		} finally {
			legacy.$client.close();
		}

		const upgradedDb = await createDb(path);
		const settings = await new UiSettingsStore(upgradedDb, { clock: testClock }).get();
		// The migration copies nothing: the added column reads as the NULL legacy sentinel.
		expect(settings.imageDescriptionSetting).toBeNull();
		expect(settings).toMatchObject({ theme: "light", language: "ru", updatedAt: "legacy" });
		// The existing per-profile legacy assignment survives untouched.
		const providers = new ProviderStore(upgradedDb, { clock: testClock, idGenerator: testIdGen, content: null });
		const visionProfile = (await providers.listAll()).find(({ name }) => name === "Vision");
		expect(visionProfile?.visionModel).toBe("legacy-vision-model");
	});
});

});

describe("UiSettingsStore — automatic backups (BR-3b)", () => {
	test("defaults on a fresh store: the toggle reads on and the keep count reads 5", async () => {
		const { settings } = await mkSettingsStore();
		expect(await settings.get()).toMatchObject({ autoBackupsEnabled: true, autoBackupKeepCount: 5 });
		expect(await settings.ensureDefaults()).toMatchObject({ autoBackupsEnabled: true, autoBackupKeepCount: 5 });
	});

	test("update and a real close/reopen persist both fields", async () => {
		const dir = await mkdtemp(join(tmpdir(), "vt-ui-autobackup-reopen-"));
		const path = join(dir, "test.db");
		const db = await createDb(path);
		try {
			const settings = new UiSettingsStore(db, { clock: testClock });
			expect(await settings.update({ autoBackupsEnabled: false, autoBackupKeepCount: 3 })).toMatchObject({
				autoBackupsEnabled: false,
				autoBackupKeepCount: 3,
			});
		} finally {
			db.$client.close();
		}
		const reopened = new UiSettingsStore(await createDb(path));
		expect(await reopened.get()).toMatchObject({ autoBackupsEnabled: false, autoBackupKeepCount: 3 });
	});

	test("a partial update of one field preserves the other and legacy fields", async () => {
		const { settings } = await mkSettingsStore();
		await settings.update({ autoBackupKeepCount: 2, theme: "light" });
		const after = await settings.update({ autoBackupsEnabled: false });
		expect(after).toMatchObject({ autoBackupsEnabled: false, autoBackupKeepCount: 2, theme: "light" });
	});

	test("a fractional keep count is rejected and mutates no state", async () => {
		const { settings } = await mkSettingsStore();
		await settings.update({ autoBackupKeepCount: 3 });
		await expect(settings.update({ autoBackupKeepCount: 1.5 })).rejects.toThrow(RangeError);
		expect((await settings.get()).autoBackupKeepCount).toBe(3);
	});

	test("a keep count below 1 is rejected and mutates no state", async () => {
		const { settings } = await mkSettingsStore();
		await settings.update({ autoBackupKeepCount: 3 });
		await expect(settings.update({ autoBackupKeepCount: 0 })).rejects.toThrow(RangeError);
		expect((await settings.get()).autoBackupKeepCount).toBe(3);
	});

	test("a non-boolean toggle is rejected, never coerced through the driver", async () => {
		const { settings } = await mkSettingsStore();
		await settings.update({ autoBackupsEnabled: true });
		// A PATCH body is parsed JSON — the store defends its own invariant
		// against any payload that reaches it (NI-23: an invalid save throws
		// and mutates no state). drizzle's boolean mode maps any truthy value
		// to 1, so a string would silently coerce to true without this gate.
		const wireBody = JSON.parse('{"autoBackupsEnabled": "yes"}') as { autoBackupsEnabled?: unknown };
		await expect(settings.update(wireBody as UiSettingsUpdate)).rejects.toThrow();
		expect((await settings.get()).autoBackupsEnabled).toBe(true);
	});

	test("the auto-backup upgrade adds both columns with their defaults to an existing install", async () => {
		// Real migration path (L1): a pre-existing file + an override folder cut
		// at the last pre-BR-3b tag — the reopen then replays the new migration
		// against the legacy DB, exactly as an upgraded install does.
		const source = join(import.meta.dir, "..", "drizzle");
		const dir = await mkdtemp(join(tmpdir(), "vt-ui-autobackup-upgrade-"));
		const old = join(dir, "pre-auto-backup");
		await mkdir(join(old, "meta"), { recursive: true });
		const journal = await Bun.file(join(source, "meta", "_journal.json")).json() as { entries: Array<{ tag: string }> };
		const lastLegacyIndex = journal.entries.findIndex(({ tag }) => tag === "0144_perpetual_hercules");
		expect(lastLegacyIndex).toBeGreaterThanOrEqual(0);
		const entries = journal.entries.slice(0, lastLegacyIndex + 1);
		await Promise.all(entries.map(({ tag }) => copyFile(join(source, `${tag}.sql`), join(old, `${tag}.sql`))));
		await Bun.write(join(old, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }));

		const path = join(dir, "legacy.db");
		const legacy = await createDb(path, old);
		try {
			legacy.$client.run("INSERT INTO ui_settings (id, theme, language, updated_at) VALUES (?, ?, ?, ?)", ["default", "light", "ru", "legacy"]);
		} finally {
			legacy.$client.close();
		}
		const upgraded = new UiSettingsStore(await createDb(path));
		// The ADD COLUMN defaults backfill the existing row; the row's own fields survive.
		expect(await upgraded.get()).toMatchObject({
			autoBackupsEnabled: true,
			autoBackupKeepCount: 5,
			theme: "light",
			language: "ru",
			updatedAt: "legacy",
		});
	});
});
