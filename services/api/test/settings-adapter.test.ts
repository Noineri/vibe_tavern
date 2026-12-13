import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { IMAGE_DESCRIPTION_MODE, type ImageDescriptionSelection } from "@vibe-tavern/domain";
import { SettingsAdapter } from "../src/api/adapters/settings-adapter.js";
import { createSettingsRoutes } from "../src/api/routes/settings.js";
import { domainErrorToJson, DomainError, httpStatusForDomainError, isDomainError, type DomainErrorKind } from "../src/shared/errors.js";

async function setup(): Promise<{ adapter: SettingsAdapter; stores: StoreContainer }> {
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-settings-adapter-"));
	const stores = await createStoreContainer(join(dataRoot, "test.db"), dataRoot);
	const adapter = new SettingsAdapter(stores);
	return { adapter, stores };
}

describe("SettingsAdapter — chat impersonation draft enhancement", () => {
	test("persists a boolean enhancement toggle and ignores non-boolean input", async () => {
		const { adapter } = await setup();
		expect((await adapter.updateUiSettings({ chatImpersonateEnhanceDraft: true })).chatImpersonateEnhanceDraft).toBe(true);
		// Hostile wire values ride updateUiSettings's own Record<string, unknown>
		// input — no cast needed; the adapter's typeof gate is the pin.
		expect((await adapter.updateUiSettings({ chatImpersonateEnhanceDraft: "true" })).chatImpersonateEnhanceDraft).toBe(true);
	});
});

describe("SettingsAdapter — automatic backup settings (BR-3b)", () => {
	test("persists the toggle and the keep count through the settings API", async () => {
		const { adapter } = await setup();
		const patched = await adapter.updateUiSettings({ autoBackupsEnabled: false, autoBackupKeepCount: 3 });
		expect(patched.autoBackupsEnabled).toBe(false);
		expect(patched.autoBackupKeepCount).toBe(3);
		// The whole record rides GET too — BR-10 reads the fields with no further plumbing.
		const got = await adapter.getUiSettings();
		expect(got.autoBackupsEnabled).toBe(false);
		expect(got.autoBackupKeepCount).toBe(3);
	});

	test("a partial patch carries one field and preserves the other and legacy fields", async () => {
		const { adapter } = await setup();
		await adapter.updateUiSettings({ autoBackupKeepCount: 4, theme: "light" });
		const after = await adapter.updateUiSettings({ autoBackupsEnabled: false });
		expect(after.autoBackupsEnabled).toBe(false);
		expect(after.autoBackupKeepCount).toBe(4);
		expect(after.theme).toBe("light");
	});

	test("rejects invalid values the way every scalar setting is gated — never coerced", async () => {
		const { adapter } = await setup();
		// A valid patch first, so "unchanged" has a distinctive value to pin.
		const valid = await adapter.updateUiSettings({ autoBackupKeepCount: 4 });
		expect(valid.autoBackupKeepCount).toBe(4);
		// Hostile wire values ride updateUiSettings's own Record<string, unknown>
		// input — no cast needed. Non-integer, below 1, and wrong-typed values
		// are filtered (the field is not applied), never silently coerced.
		const fractional = await adapter.updateUiSettings({ autoBackupKeepCount: 2.5 });
		expect(fractional.autoBackupKeepCount).toBe(4);
		const belowOne = await adapter.updateUiSettings({ autoBackupKeepCount: 0 });
		expect(belowOne.autoBackupKeepCount).toBe(4);
		const stringCount = await adapter.updateUiSettings({ autoBackupKeepCount: "3" });
		expect(stringCount.autoBackupKeepCount).toBe(4);
		const stringToggle = await adapter.updateUiSettings({ autoBackupsEnabled: "yes" });
		expect(stringToggle.autoBackupsEnabled).toBe(true);
		expect(stringToggle.autoBackupKeepCount).toBe(4);
	});

	test("a keep count beyond the safe-integer range is refused by name through the real route", async () => {
		const { adapter } = await setup();
		const app = createSettingsApp(adapter);
		// Seed a distinctive in-range value first, so "unchanged" has a pin.
		const seeded = await patchUi(app, { autoBackupKeepCount: 4 });
		expect(seeded.status).toBe(200);
		// 2^53 is an integer of 1 or more, so the old filter passed it on —
		// and the store's own guard answered with an unnamed 500. The wire
		// now refuses it by name before the store is ever reached.
		const beyond = 2 ** 53;
		expect(Number.isSafeInteger(beyond)).toBe(false);
		const refused = await patchUi(app, { autoBackupKeepCount: beyond });
		expect(refused.status).toBe(400);
		const payload = (await refused.json()) as { error: { kind: string; message: string } };
		expect(payload.error.kind).toBe("Validation");
		expect(payload.error.message).toContain("autoBackupKeepCount");
		// A refused save mutates no state — the stored count is untouched.
		const reread = (await (await app.request("/api/settings/ui")).json()) as { autoBackupKeepCount: number };
		expect(reread.autoBackupKeepCount).toBe(4);
	});

	test("the largest safe integer is still an in-range keep count", async () => {
		const { adapter } = await setup();
		const app = createSettingsApp(adapter);
		const applied = await patchUi(app, { autoBackupKeepCount: Number.MAX_SAFE_INTEGER });
		expect(applied.status).toBe(200);
		const payload = (await applied.json()) as { autoBackupKeepCount: number };
		expect(payload.autoBackupKeepCount).toBe(Number.MAX_SAFE_INTEGER);
	});
});

describe("SettingsAdapter — per-context secondary-model pairs (SUM-5)", () => {
	test("persists the summary and message-editor pairs, gated string|null", async () => {
		const { adapter } = await setup();
		const result = await adapter.updateUiSettings({
			summaryProviderId: "prov_s",
			summaryModelName: "glm-5.2",
			messageEditorProviderId: "prov_e",
			messageEditorModelName: "gpt-x",
		});
		expect(result.summaryProviderId).toBe("prov_s");
		expect(result.summaryModelName).toBe("glm-5.2");
		expect(result.messageEditorProviderId).toBe("prov_e");
		expect(result.messageEditorModelName).toBe("gpt-x");
	});

	test("explicit null clears the pair; garbage types are filtered, not crash", async () => {
		const { adapter } = await setup();
		await adapter.updateUiSettings({ summaryProviderId: "prov_s", summaryModelName: "m" });
		const cleared = await adapter.updateUiSettings({ summaryProviderId: null, summaryModelName: null });
		expect(cleared.summaryProviderId).toBeNull();
		expect(cleared.summaryModelName).toBeNull();

		const filtered = await adapter.updateUiSettings({
			messageEditorProviderId: 42,
			messageEditorModelName: [],
		});
		expect(filtered.messageEditorProviderId).toBeNull();
		expect(filtered.messageEditorModelName).toBeNull();
	});
});

describe("SettingsAdapter — coauthor binding whitelist", () => {
	test("persists the coauthor binding and the lore model pair", async () => {
		const { adapter } = await setup();
		const result = await adapter.updateUiSettings({
			coauthorProviderId: "prov_1",
			coauthorLoreProviderId: "prov_lore",
			coauthorLoreModelName: "gpt-4o-mini",
		});
		expect(result.coauthorProviderId).toBe("prov_1");
		expect(result.coauthorLoreProviderId).toBe("prov_lore");
		expect(result.coauthorLoreModelName).toBe("gpt-4o-mini");
	});

	test("explicit null clears the lore pair without clearing the coauthor binding", async () => {
		const { adapter } = await setup();
		await adapter.updateUiSettings({
			coauthorProviderId: "prov_1",
			coauthorLoreProviderId: "prov_lore",
			coauthorLoreModelName: "lore-model",
		});
		const cleared = await adapter.updateUiSettings({ coauthorLoreProviderId: null, coauthorLoreModelName: null });
		expect(cleared.coauthorLoreProviderId).toBeNull();
		expect(cleared.coauthorLoreModelName).toBeNull();
		expect(cleared.coauthorProviderId).toBe("prov_1");
	});

	test("ignores non-string, non-null values (type filtering)", async () => {
		const { adapter } = await setup();
		// Garbage types should be filtered out, not crash.
		const result = await adapter.updateUiSettings({
			coauthorProviderId: 123,
			coauthorLoreProviderId: [],
			coauthorLoreModelName: {},
		});
		// Nothing was written for coauthor fields.
		expect(result.coauthorProviderId).toBeNull();
		expect(result.coauthorLoreProviderId).toBeNull();
		expect(result.coauthorLoreModelName).toBeNull();
	});

	test("coauthor patch does not disturb existing legacy fields", async () => {
		const { adapter } = await setup();
		await adapter.updateUiSettings({ theme: "dark", language: "ru" });
		const after = await adapter.updateUiSettings({ coauthorProviderId: "prov_2" });
		expect(after.theme).toBe("dark");
		expect(after.language).toBe("ru");
		expect(after.coauthorProviderId).toBe("prov_2");
	});

	test("get returns the coauthor fields", async () => {
		const { adapter } = await setup();
		await adapter.updateUiSettings({ coauthorProviderId: "prov_3" });
		const got = await adapter.getUiSettings();
		expect(got.coauthorProviderId).toBe("prov_3");
	});
});

test("settings GET and PATCH round-trip the model oracle settings independently", async () => {
	const { adapter } = await setup();
	const routes = createSettingsRoutes(adapter);
	const url = "/api/settings/ui";
	const patch = (body: Record<string, unknown>) => routes.request(url, {
		method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
	});
	const defaults = await routes.request(url);
	expect(defaults.status).toBe(200);
	expect(await defaults.json()).toMatchObject({
		modelCatalogAutoRefresh: false, modelCatalogUseProxy: false, reasoningEffortFallbackDirection: "higher",
	});
	const enabled = await patch({ modelCatalogAutoRefresh: true, reasoningEffortFallbackDirection: "lower", language: "en" });
	expect(enabled.status).toBe(200);
	expect(await enabled.json()).toMatchObject({
		modelCatalogAutoRefresh: true, modelCatalogUseProxy: false, reasoningEffortFallbackDirection: "lower",
	});
	const partial = await patch({ modelCatalogUseProxy: true });
	expect(partial.status).toBe(200);
	expect(await partial.json()).toMatchObject({
		modelCatalogAutoRefresh: true, modelCatalogUseProxy: true, reasoningEffortFallbackDirection: "lower", language: "en",
	});
	const invalid = await patch({ modelCatalogAutoRefresh: "false", modelCatalogUseProxy: 0, reasoningEffortFallbackDirection: "sideways" });
	expect(invalid.status).toBe(200); // The existing settings allowlist ignores invalid fields.
	expect(await invalid.json()).toMatchObject({
		modelCatalogAutoRefresh: true, modelCatalogUseProxy: true, reasoningEffortFallbackDirection: "lower",
	});
	await patch({ modelCatalogAutoRefresh: false, reasoningEffortFallbackDirection: "higher" });
	expect(await (await routes.request(url)).json()).toMatchObject({
		modelCatalogAutoRefresh: false, modelCatalogUseProxy: true, reasoningEffortFallbackDirection: "higher", language: "en",
	});
});

// ─── Image description setting wire (NI-23, NETWORK_AND_IMAGE_SETTINGS_PLAN
// ─── Wave 2 rules 5–6) ───────────────────────────────────────────────────────
//
// The allowlist above silently IGNORES invalid values (the MCE-2c behavior).
// For this one value the contract is stricter: the whole atomic record is
// validated before anything is written, a malformed or partial stale pair is
// rejected with no state mutation, and the target's eligibility is checked
// against known LOCAL data (saved profile rows + their cached model catalog)
// without any vendor request or discovery. Every other setting keeps the
// per-field filtering behavior exactly as above.

// fork #1 of apps/web/test/wire-fixtures.ts `wireImageDescriptionSelection`
// (workspace boundary: api tests cannot import web fixtures); the defaults
// mirror that factory's shapes.
function selection(overrides: Partial<ImageDescriptionSelection> = {}): ImageDescriptionSelection {
	return { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: { providerProfileId: "profile-1", model: "vision-model" }, ...overrides };
}

/** The settings routes under the production DomainError mapping the app
 *  factory mounts (app-factory.ts onError) — the established route-test
 *  pattern (agent-branch-deck-routes.test.ts): the client-visible statuses
 *  (Validation → 400, Unprocessable → 422) are asserted on real responses. */
function createSettingsApp(adapter: SettingsAdapter): Hono {
	const app = new Hono().route("/", createSettingsRoutes(adapter));
	app.onError((err, c) => {
		if (isDomainError(err)) {
			return c.json(domainErrorToJson(err), httpStatusForDomainError(err) as 400 | 404 | 409 | 422 | 500);
		}
		return c.json({ error: { kind: "Internal", message: err instanceof Error ? err.message : "error" } }, 500);
	});
	return app;
}

function patchUi(app: Hono, body: Record<string, unknown>) {
	return app.request("/api/settings/ui", {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

/** Direct adapter-level rejections (no Hono layer): the adapter throws a
 *  DomainError, which the route mapping above would carry to the client as
 *  the matching status. Asserted on the error kind itself. */
async function expectPatchRejected(promise: Promise<unknown>, kind: DomainErrorKind): Promise<DomainError> {
	let caught: unknown;
	try {
		await promise;
	} catch (error) {
		caught = error;
	}
	if (!(caught instanceof DomainError)) {
		throw new Error(`Expected the PATCH to reject with DomainError(${kind}), got: ${String(caught)}`);
	}
	expect(caught.kind).toBe(kind);
	return caught;
}

/** A store with one saved provider profile whose cached local catalog knows
 *  `vision-model` (vision-capable) and `text-model` (vision-incapable). */
async function setupWithVisionProfile(): Promise<{ adapter: SettingsAdapter; stores: StoreContainer; profileId: string }> {
	const { adapter, stores } = await setup();
	const profile = await stores.providers.create({
		name: "Vision Provider",
		providerPreset: "openaiCompat",
		endpoint: "https://vision.test/v1",
	});
	await stores.providers.saveCachedModels(profile.id, [
		{ modelSlug: "vision-model", modelName: "Vision Model", capabilities: { vision: true } },
		{ modelSlug: "text-model", modelName: "Text Model", capabilities: { vision: false } },
	]);
	return { adapter, stores, profileId: profile.id };
}

describe("SettingsAdapter — image description setting wire (NI-23)", () => {
	test("GET carries the legacy-null sentinel before any write", async () => {
		const { adapter } = await setup();
		const settings = await adapter.getUiSettings();
		expect(settings.imageDescriptionSetting).toBeNull();
	});

	test("PATCH adopts an eligible record through the real route and GET carries the whole atomic value", async () => {
		const { adapter, profileId } = await setupWithVisionProfile();
		const app = createSettingsApp(adapter);
		const adopted = selection({ target: { providerProfileId: profileId, model: "vision-model" } });
		const response = await patchUi(app, { imageDescriptionSetting: adopted });
		expect(response.status).toBe(200);
		const written = (await response.json()) as { imageDescriptionSetting: unknown };
		expect(written.imageDescriptionSetting).toEqual(adopted);
		const reread = (await (await app.request("/api/settings/ui")).json()) as { imageDescriptionSetting: unknown };
		expect(reread.imageDescriptionSetting).toEqual(adopted);
	});

	test("all three modes adopt", async () => {
		const { adapter, profileId } = await setupWithVisionProfile();
		for (const mode of Object.values(IMAGE_DESCRIPTION_MODE)) {
			const target = { providerProfileId: profileId, model: "vision-model" };
			const written = await adapter.updateUiSettings({ imageDescriptionSetting: { mode, target } });
			expect(written.imageDescriptionSetting).toEqual({ mode, target });
		}
	});

	test("an explicit cleared target persists as a record distinct from the null sentinel", async () => {
		const { adapter, profileId } = await setupWithVisionProfile();
		await adapter.updateUiSettings({ imageDescriptionSetting: selection({ mode: IMAGE_DESCRIPTION_MODE.manualOnly, target: { providerProfileId: profileId, model: "vision-model" } }) });
		const cleared = await adapter.updateUiSettings({ imageDescriptionSetting: { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: null } });
		expect(cleared.imageDescriptionSetting).toEqual({ mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: null });
		const reread = await adapter.getUiSettings();
		expect(reread.imageDescriptionSetting).toEqual({ mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: null });
	});

	test("the null sentinel itself is a valid whole value", async () => {
		const { adapter, profileId } = await setupWithVisionProfile();
		await adapter.updateUiSettings({ imageDescriptionSetting: selection({ target: { providerProfileId: profileId, model: "vision-model" } }) });
		const sentinel = await adapter.updateUiSettings({ imageDescriptionSetting: null });
		expect(sentinel.imageDescriptionSetting).toBeNull();
	});

	test("a patch without the field preserves an adopted setting; the field's patch preserves unrelated fields", async () => {
		const { adapter, profileId } = await setupWithVisionProfile();
		const adopted = selection({ target: { providerProfileId: profileId, model: "vision-model" } });
		await adapter.updateUiSettings({ imageDescriptionSetting: adopted, theme: "dark", language: "en" });
		const untouched = await adapter.updateUiSettings({ theme: "midnight" });
		expect(untouched.imageDescriptionSetting).toEqual(adopted);
		expect(untouched.theme).toBe("midnight");
		expect(untouched.language).toBe("en");
	});

	test("adopting the global setting leaves the provider profile's legacy visionModel assignment untouched", async () => {
		const { adapter, stores, profileId } = await setupWithVisionProfile();
		const before = await stores.providers.getById(profileId);
		await adapter.updateUiSettings({ imageDescriptionSetting: selection({ target: { providerProfileId: profileId, model: "vision-model" } }) });
		const after = await stores.providers.getById(profileId);
		expect(after?.visionModel).toBe(before?.visionModel);
		expect(after?.updatedAt).toBe(before?.updatedAt);
	});
});

describe("SettingsAdapter — invalid image-description saves mutate no state (NI-23)", () => {
	const malformed: Array<{ name: string; value: unknown }> = [
		{ name: "a partial stale pair (target missing model)", value: { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: { providerProfileId: "profile-1" } } },
		{ name: "a partial stale pair (target missing providerProfileId)", value: { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: { model: "vision-model" } } },
		{ name: "an unknown extra key on the record", value: { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: { providerProfileId: "p", model: "m" }, autoSelect: true } },
		{ name: "an unknown extra key on the target", value: { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: { providerProfileId: "p", model: "m", label: "x" } } },
		{ name: "an unknown mode", value: { mode: "sometimes", target: null } },
		{ name: "a non-object target", value: { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: "profile-1" } },
		{ name: "a missing mode", value: { target: null } },
		{ name: "a bare string", value: "when_needed" },
		{ name: "a number", value: 42 },
	];

	test.each(malformed)("rejects $name before anything is written — an invalid save mutates no state", async ({ value }) => {
		const { adapter } = await setup();
		const app = createSettingsApp(adapter);
		// A prior valid state the invalid save must leave untouched.
		await adapter.updateUiSettings({ theme: "dark", language: "en" });
		const before = await adapter.getUiSettings();
		const response = await patchUi(app, { theme: "light", imageDescriptionSetting: value });
		expect(response.status).toBe(400);
		const payload = (await response.json()) as { error?: { kind?: string; message?: string } };
		expect(payload.error?.kind).toBe("Validation");
		expect(payload.error?.message).toContain("imageDescriptionSetting");
		const after = await adapter.getUiSettings();
		// Nothing from the request was written: neither the malformed value nor
		// the valid theme change riding in the same body.
		expect(after.imageDescriptionSetting).toEqual(before.imageDescriptionSetting);
		expect(after.theme).toBe("dark");
		expect(after.language).toBe("en");
		expect(after.updatedAt).toBe(before.updatedAt);
	});
});

describe("SettingsAdapter — target eligibility from known local data only (NI-23)", () => {
	// The no-network pin (R3): validation must issue ZERO requests — no vendor
	// call, no catalog fetch, no discovery. Any fetch inside the describe is a
	// failure; the original fetch is restored between tests and after the
	// describe.
	const originalFetch = globalThis.fetch;
	beforeEach(() => {
		globalThis.fetch = Object.assign(
			async () => {
				throw new Error("NI-23: image-description validation must not issue any network request");
			},
			{ preconnect: originalFetch.preconnect },
		);
	});
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});
	afterAll(() => {
		globalThis.fetch = originalFetch;
	});

	test("an unknown profile id rejects as unprocessable and mutates no state", async () => {
		const { adapter } = await setupWithVisionProfile();
		const before = await adapter.getUiSettings();
		await expectPatchRejected(
			adapter.updateUiSettings({ imageDescriptionSetting: selection({ target: { providerProfileId: "missing-profile", model: "vision-model" } }) }),
			"Unprocessable",
		);
		const after = await adapter.getUiSettings();
		expect(after.imageDescriptionSetting).toEqual(before.imageDescriptionSetting);
	});

	test("a known profile with a model outside its cached local catalog rejects as unprocessable", async () => {
		const { adapter, profileId } = await setupWithVisionProfile();
		await expectPatchRejected(
			adapter.updateUiSettings({ imageDescriptionSetting: selection({ target: { providerProfileId: profileId, model: "not-in-catalog" } }) }),
			"Unprocessable",
		);
	});

	test("a profile with no cached models rejects every target — no discovery fills the gap", async () => {
		const { adapter, stores } = await setup();
		const profile = await stores.providers.create({
			name: "Bare Provider",
			providerPreset: "openaiCompat",
			endpoint: "https://bare.test/v1",
		});
		await expectPatchRejected(
			adapter.updateUiSettings({ imageDescriptionSetting: selection({ target: { providerProfileId: profile.id, model: "vision-model" } }) }),
			"Unprocessable",
		);
	});

	test("the eligible pair adopts with zero network requests", async () => {
		const { adapter, profileId } = await setupWithVisionProfile();
		const adopted = selection({ target: { providerProfileId: profileId, model: "vision-model" } });
		const written = await adapter.updateUiSettings({ imageDescriptionSetting: adopted });
		expect(written.imageDescriptionSetting).toEqual(adopted);
	});

	test("a cached text-only model is rejected without applying another PATCH field", async () => {
		const { adapter, profileId } = await setupWithVisionProfile();
		await adapter.updateUiSettings({ theme: "dark" });
		await expectPatchRejected(adapter.updateUiSettings({
			theme: "light", imageDescriptionSetting: selection({ target: { providerProfileId: profileId, model: "text-model" } }),
		}), "Unprocessable");
		expect(await adapter.getUiSettings()).toMatchObject({ theme: "dark", imageDescriptionSetting: null });
	});
});
