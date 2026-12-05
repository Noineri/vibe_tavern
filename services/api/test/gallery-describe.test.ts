import { afterEach, describe, expect, test, beforeEach } from "bun:test";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStoreContainer, STORAGE_FOLDERS, type StoreContainer } from "@vibe-tavern/db";
import { AssetService } from "../src/domain/asset/asset-service.js";
import type { ProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { DomainError } from "../src/shared/errors.js";
import {
	IMAGE_DESCRIPTION_MODE,
	PROXY_MODE,
	type ProviderProxyMode,
	type StoredProviderProfileRecord,
} from "@vibe-tavern/domain";
import {
	resetProviderFetchFactory,
	setProviderFetchFactory,
	type ProviderFetch,
} from "../src/domain/providers/provider-fetch-factory.js";
import type { describeAttachments, resolveVisionDescribePrompt } from "../src/infrastructure/ai/vision-gate.js";
import type { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";
import { strictTestDouble } from "./strict-test-double.js";
import { testFetch } from "./test-fetch-seam.js";

const CHARS = STORAGE_FOLDERS.characters;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// ─── Vision-describe stubs: capture calls, return deterministic descriptions
// Injected through the adapters' `visionDescribeDeps` constructor seam (same
// tier-policy pattern as the orchestrator `executors` seam) — no mock.module,
// so vision-gate.test.ts and every other file keep the real module.
let lastDescribeArgs: {
	count: number;
	ids: string[];
	model: string | null;
	profileEndpoint: string | null;
	profilePreset: string | null;
	prompt: string | null;
	providerFetch: ProviderFetch | undefined;
} = {
	count: 0,
	ids: [],
	model: null,
	profileEndpoint: null,
	profilePreset: null,
	prompt: null,
	providerFetch: undefined,
};
let describeOverride: ((ids: string[]) => Map<string, string>) | null = null;

const describeStub: typeof describeAttachments = async (
	attachments,
	visionModel,
	profile,
	_assetLoader,
	prompt,
	_signal,
	providerFetch,
) => {
	const ids = attachments.map((a) => a.id);
	// The seam's declared profile shape is { providerPreset, endpoint, apiKey };
	// the endpoint identifies which profile the describe rode to (the fixtures
	// give active and target distinct endpoints).
	lastDescribeArgs = {
		count: ids.length,
		ids,
		model: visionModel,
		profileEndpoint: profile.endpoint,
		profilePreset: profile.providerPreset,
		prompt: prompt ?? null,
		providerFetch,
	};
	// load buffers via the loader to exercise the preloaded-loader path
	return describeOverride ? describeOverride(ids) : new Map(ids.map((id) => [id, `DESC(${id})`] as const));
};

const VISION_DEPS = {
	describeAttachments: describeStub,
	resolveVisionDescribePrompt: (async () => "MOCK_VISION_PROMPT") as typeof resolveVisionDescribePrompt,
};

const sentinelProviderFetch = testFetch(async () => new Response("unused"));

beforeEach(() => {
	lastDescribeArgs = { count: 0, ids: [], model: null, profileEndpoint: null, profilePreset: null, prompt: null, providerFetch: undefined };
	describeOverride = null;
	setProviderFetchFactory({ resolveFetch: async () => sentinelProviderFetch });
});

afterEach(() => {
	resetProviderFetchFactory();
});

// ─── Stub provider profile service ──────────────────────────────────────────
function makeProfileService(
	opts: { visionModel?: string | null; active?: boolean; proxyMode?: ProviderProxyMode; proxyId?: string | null } = {},
): ProviderProfileService {
	const profile = makeProviderProfileRow({
		id: "prof_1",
		name: "test",
		providerPreset: "openai",
		endpoint: "https://x.test",
		apiKey: null,
		defaultModel: "gpt-test",
		visionModel: opts.visionModel !== undefined ? opts.visionModel : "vision-test",
		proxyMode: opts.proxyMode ?? PROXY_MODE.inherit,
		proxyId: opts.proxyId ?? null,
	});
	return strictTestDouble<ProviderProfileService>(
		{
			resolveActiveProviderProfile: async () => (opts.active === false ? null : profile),
		},
		"ProviderProfileService (gallery-describe)",
	);
}

// Minimal sessionRuntime double — the describe paths don't call into it; any
// unprovided member throws a labeled miss.
const noopSession = strictTestDouble<SessionRuntime>(
	{},
	"CharacterAdapter/PersonaAdapter sessionRuntime (gallery describe)",
);

async function setup(
	opts: { visionModel?: string | null; active?: boolean; proxyMode?: ProviderProxyMode; proxyId?: string | null } = {},
) {
	const { CharacterAdapter } = await import("../src/api/adapters/character-adapter.js");
	const { PersonaAdapter } = await import("../src/api/adapters/persona-adapter.js");
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-gallery-desc-"));
	await mkdir(join(dataRoot, "assets"), { recursive: true });
	const stores = await createStoreContainer(join(dataRoot, "test.db"), dataRoot);
	const assetService = new AssetService(
		join(dataRoot, "assets"),
		stores.content,
		(id) => stores.characters.resolveFolderName(id),
	);
	const providerProfileService = makeProfileService(opts);
	const characters = new CharacterAdapter(noopSession, stores, assetService, providerProfileService, VISION_DEPS);
	const personas = new PersonaAdapter(noopSession, stores, assetService, providerProfileService, VISION_DEPS);
	return { dataRoot, stores, assetService, characters, personas };
}

/** Seed the adopted TARGET profile through the REAL provider store: the
 *  explicit describe resolves the adopted pair via `stores.providers.getById`,
 *  so the target must be a real row — the service double's `prof_1` is only
 *  the ACTIVE profile. The `.invalid` host can never reach a real vendor. */
async function seedTargetProfile(stores: StoreContainer): Promise<StoredProviderProfileRecord> {
	const target = await stores.providers.create({
		name: "Vision Target",
		providerPreset: "openaiCompat",
		endpoint: "https://target.invalid/v1",
	});
	await stores.providers.saveCachedModels(target.id, [{ modelSlug: "target-model", modelName: "Target", capabilities: { vision: true } }]);
	return target;
}

describe("Vision describe (A6)", () => {
	test("describeCharacterAssets: batch describes all undescribed rows; persists descriptions", async () => {
		const { stores, characters } = await setup();
		const char = await stores.characters.create({ name: "Aria" });
		await characters.uploadCharacterAsset(char.id, new File([PNG], "a.png", { type: "image/png" }));
		await characters.uploadCharacterAsset(char.id, new File([PNG], "b.png", { type: "image/png" }));

		const result = await characters.describeCharacterAssets(char.id);
		expect(result.updated.length).toBe(2);
		expect(result.failed).toEqual([]);
		expect(lastDescribeArgs.providerFetch).toBe(sentinelProviderFetch);

		// persisted to the rows
		const rows = await stores.characterAssets.listByCharacter(char.id);
		expect(rows.every((r) => r.description?.startsWith("DESC("))).toBe(true);
	});

	test("describeCharacterAssets: only undescribed rows when no ids given (skip already-described)", async () => {
		const { stores, characters } = await setup();
		const char = await stores.characters.create({ name: "Aria" });
		const a = await characters.uploadCharacterAsset(char.id, new File([PNG], "a.png", { type: "image/png" }));
		await characters.uploadCharacterAsset(char.id, new File([PNG], "b.png", { type: "image/png" }));
		// pre-describe one
		await stores.characterAssets.update(a.id, { description: "already done" });

		const result = await characters.describeCharacterAssets(char.id);
		expect(result.updated.length).toBe(1); // only the undescribed one
		expect(result.failed).toEqual([]);
	});

	test("describeCharacterAssets: explicit assetRowIds filter (ignores foreign ids)", async () => {
		const { stores, characters } = await setup();
		const charA = await stores.characters.create({ name: "Aria" });
		const charB = await stores.characters.create({ name: "Bea" });
		const a = await characters.uploadCharacterAsset(charA.id, new File([PNG], "a.png", { type: "image/png" }));
		const foreign = await characters.uploadCharacterAsset(charB.id, new File([PNG], "b.png", { type: "image/png" }));

		// pass a's id + a foreign id; only a should be described
		const result = await characters.describeCharacterAssets(charA.id, [a.id, foreign.id]);
		expect(result.updated).toEqual([a.id]);
		expect(await characters.serveCharacterAsset(charB.id, foreign.id)).not.toBeNull(); // B untouched
	});

	test("describeCharacterAssets: rows with unreadable file go to `failed` (no throw)", async () => {
		const { stores, characters } = await setup();
		const char = await stores.characters.create({ name: "Aria" });
		await characters.uploadCharacterAsset(char.id, new File([PNG], "a.png", { type: "image/png" }));
		// inject a phantom row whose file does not exist on disk
		const phantom = await stores.characterAssets.create({
			characterId: char.id,
			ext: "png",
			mimeType: "image/png",
			order: 99,
		});
		const result = await characters.describeCharacterAssets(char.id, [phantom.id]);
		expect(result.updated).toEqual([]);
		expect(result.failed).toEqual([phantom.id]);
	});

	test("describeCharacterAssets: throws when no vision model configured", async () => {
		const { stores, characters } = await setup({ visionModel: null });
		const char = await stores.characters.create({ name: "Aria" });
		await characters.uploadCharacterAsset(char.id, new File([PNG], "a.png", { type: "image/png" }));
		await expect(characters.describeCharacterAssets(char.id)).rejects.toThrow(/No vision model configured/);
	});

	test("describeCharacterAvatar: 400 when character has no avatar", async () => {
		const { stores, characters } = await setup();
		const char = await stores.characters.create({ name: "Aria" });
		await expect(characters.describeCharacterAvatar(char.id)).rejects.toThrow(/no avatar/i);
		// nothing described
		expect(lastDescribeArgs.count).toBe(0);
	});

	test("describeCharacterAvatar: describes the folder avatar and persists to avatarDescription", async () => {
		const { stores, characters } = await setup();
		const char = await stores.characters.create({ name: "Aria" });
		await characters.uploadCharacterAvatar(char.id, new File([PNG], "a.png", { type: "image/png" }));

		const result = await characters.describeCharacterAvatar(char.id);
		expect(result.description).toBe("DESC(avatar)");
		expect(lastDescribeArgs.providerFetch).toBe(sentinelProviderFetch);
		const row = await stores.characters.getById(char.id);
		expect(row?.avatarDescription).toBe("DESC(avatar)");
	});

	test("describeCharacterAvatar: throws when no vision model configured", async () => {
		const { stores, characters } = await setup({ visionModel: null });
		const char = await stores.characters.create({ name: "Aria" });
		await characters.uploadCharacterAvatar(char.id, new File([PNG], "a.png", { type: "image/png" }));
		await expect(characters.describeCharacterAvatar(char.id)).rejects.toThrow(/No vision model configured/);
	});

	test("describePersonaAvatar: describes the persona folder avatar and persists", async () => {
		const { stores, personas } = await setup();
		const persona = await stores.personas.create({ name: "User" });
		await personas.uploadPersonaAvatar(persona.id, new File([PNG], "a.png", { type: "image/png" }));

		const result = await personas.describePersonaAvatar(persona.id);
		expect(result.description).toBe("DESC(avatar)");
		expect(lastDescribeArgs.providerFetch).toBe(sentinelProviderFetch);
		const row = await stores.personas.getById(persona.id);
		expect(row?.avatarDescription).toBe("DESC(avatar)");
	});

	test("describePersonaAvatar: 400 when no avatar", async () => {
		const { stores, personas } = await setup();
		const persona = await stores.personas.create({ name: "User" });
		await expect(personas.describePersonaAvatar(persona.id)).rejects.toThrow(/no avatar/i);
	});

	test("point-update setMediaFields does NOT rewrite profile.md (avatarDescription only)", async () => {
		const { dataRoot, stores } = await setup();
		const char = await stores.characters.create({ name: "Aria", description: "original" });
		const dir = await stores.characters.resolveFolderName(char.id);
		const profilePath = join(dataRoot, CHARS, dir, "profile.md");
		// SU-4/C: the store writes no character folder — seed a profile.md (the
		// on-disk shape of a reconciled install) so the boundary below, "a media
		// point-update leaves the profile file untouched", has a file to leave
		// untouched.
		await mkdir(join(dataRoot, CHARS, dir), { recursive: true });
		await Bun.write(profilePath, "---\nname: Aria\n---\n# PERSONALITY\n\nseeded\n");
		const { mtimeMsMs } = await import("node:fs/promises").then((fs) => fs.stat(profilePath).then((s) => ({ mtimeMsMs: s.mtimeMs })));
		await new Promise((r) => setTimeout(r, 30));
		await stores.characters.setMediaFields(char.id, { avatarDescription: "x", includeAvatarInPrompt: true });
		const after = await import("node:fs/promises").then((fs) => fs.stat(profilePath).then((s) => s.mtimeMs));
		expect(after).toBe(mtimeMsMs); // profile.md untouched
		// but the DB columns changed
		const row = await stores.characters.getById(char.id);
		expect(row?.avatarDescription).toBe("x");
		expect(row?.includeAvatarInPrompt).toBe(true);
	});
});

// ─── NI-34 (NETWORK_AND_IMAGE_SETTINGS_PLAN Wave 3 rule 10) ─────────────────
// The explicit gallery/avatar describes route through the ONE frozen
// image-description operation (image-description-target.ts): the legacy
// `visionModel` while the global setting is unset (byte-identical address),
// the adopted exact pair once set, Manual only still served — the mode
// governs AUTOMATIC describes and never disables an explicit action. A
// missing target (explicit clear or stale saved pair) fails with the state's
// honest Validation error and ZERO requests — no describe, no discovery, no
// redirect to another profile or to the first model.
describe("NI-34: explicit describes honor the image-description policy", () => {
	// Distinct transports per proxy policy prove WHICH profile's transport the
	// describe rode: the active profile carries proxyId "px-active", the seeded
	// target carries no proxy. The recorder also pins ZERO transport
	// resolutions when no target exists — no describe fetch, no discovery.
	const ACTIVE_POLICY_FETCH = testFetch(async () => new Response("active"));
	const TARGET_POLICY_FETCH = testFetch(async () => new Response("target"));
	let resolvedPolicies: (string | null)[] = [];

	beforeEach(() => {
		resolvedPolicies = [];
		setProviderFetchFactory({
			resolveFetch: async (policy) => {
				resolvedPolicies.push(policy.proxyId);
				return policy.proxyId === "px-active" ? ACTIVE_POLICY_FETCH : TARGET_POLICY_FETCH;
			},
		});
	});

	/** The no-target rejection is the Validation kind with the state's own
	 *  honest message — never a silent redirect to the legacy assignment. */
	async function expectValidation(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
		let caught: unknown;
		try {
			await promise;
		} catch (error) {
			caught = error;
		}
		if (!(caught instanceof DomainError)) {
			throw new Error(`Expected a DomainError(Validation), got: ${String(caught)}`);
		}
		expect(caught.kind).toBe("Validation");
		expect(caught.message).toMatch(pattern);
	}

	test("legacy unset: gallery describe still addresses the active profile's own visionModel", async () => {
		const { stores, characters } = await setup({ proxyMode: PROXY_MODE.proxy, proxyId: "px-active" });
		const char = await stores.characters.create({ name: "Aria" });
		await characters.uploadCharacterAsset(char.id, new File([PNG], "a.png", { type: "image/png" }));

		const result = await characters.describeCharacterAssets(char.id);
		expect(result.updated.length).toBe(1);
		expect(lastDescribeArgs.model).toBe("vision-test");
		expect(lastDescribeArgs.profileEndpoint).toBe("https://x.test");
		expect(lastDescribeArgs.providerFetch).toBe(ACTIVE_POLICY_FETCH);
	});

	test("legacy unset: character avatar describe still addresses the active profile's own visionModel", async () => {
		const { stores, characters } = await setup({ proxyMode: PROXY_MODE.proxy, proxyId: "px-active" });
		const char = await stores.characters.create({ name: "Aria" });
		await characters.uploadCharacterAvatar(char.id, new File([PNG], "a.png", { type: "image/png" }));

		const result = await characters.describeCharacterAvatar(char.id);
		expect(result.description).toBe("DESC(avatar)");
		expect(lastDescribeArgs.model).toBe("vision-test");
		expect(lastDescribeArgs.profileEndpoint).toBe("https://x.test");
		expect(lastDescribeArgs.providerFetch).toBe(ACTIVE_POLICY_FETCH);
	});

	test("legacy unset: persona avatar describe still addresses the active profile's own visionModel", async () => {
		const { stores, personas } = await setup({ proxyMode: PROXY_MODE.proxy, proxyId: "px-active" });
		const persona = await stores.personas.create({ name: "User" });
		await personas.uploadPersonaAvatar(persona.id, new File([PNG], "a.png", { type: "image/png" }));

		const result = await personas.describePersonaAvatar(persona.id);
		expect(result.description).toBe("DESC(avatar)");
		expect(lastDescribeArgs.model).toBe("vision-test");
		expect(lastDescribeArgs.profileEndpoint).toBe("https://x.test");
		expect(lastDescribeArgs.providerFetch).toBe(ACTIVE_POLICY_FETCH);
	});

	test("adopted target: gallery describe routes to the saved pair over the target's own transport", async () => {
		const { stores, characters } = await setup({ proxyMode: PROXY_MODE.proxy, proxyId: "px-active" });
		const target = await seedTargetProfile(stores);
		await stores.uiSettings.update({
			imageDescriptionSetting: {
				mode: IMAGE_DESCRIPTION_MODE.whenNeeded,
				target: { providerProfileId: target.id, model: "target-model" },
			},
		});
		const char = await stores.characters.create({ name: "Aria" });
		await characters.uploadCharacterAsset(char.id, new File([PNG], "a.png", { type: "image/png" }));
		await characters.uploadCharacterAsset(char.id, new File([PNG], "b.png", { type: "image/png" }));

		const result = await characters.describeCharacterAssets(char.id);
		// Same user-triggered response shape; only the address follows the policy.
		expect(result.updated.length).toBe(2);
		expect(result.failed).toEqual([]);
		expect(lastDescribeArgs.model).toBe("target-model");
		expect(lastDescribeArgs.profileEndpoint).toBe("https://target.invalid/v1");
		expect(lastDescribeArgs.providerFetch).toBe(TARGET_POLICY_FETCH);
		// Exactly ONE transport resolution — the target's own (proxy-free)
		// policy; no discovery fetch for the active profile's catalog.
		expect(resolvedPolicies).toEqual([null]);
		const rows = await stores.characterAssets.listByCharacter(char.id);
		expect(rows.every((r) => r.description?.startsWith("DESC("))).toBe(true);
	});

	test("adopted target: character avatar describe routes to the saved pair", async () => {
		const { stores, characters } = await setup({ proxyMode: PROXY_MODE.proxy, proxyId: "px-active" });
		const target = await seedTargetProfile(stores);
		await stores.uiSettings.update({
			imageDescriptionSetting: {
				mode: IMAGE_DESCRIPTION_MODE.whenNeeded,
				target: { providerProfileId: target.id, model: "target-model" },
			},
		});
		const char = await stores.characters.create({ name: "Aria" });
		await characters.uploadCharacterAvatar(char.id, new File([PNG], "a.png", { type: "image/png" }));

		const result = await characters.describeCharacterAvatar(char.id);
		expect(result.description).toBe("DESC(avatar)");
		expect(lastDescribeArgs.model).toBe("target-model");
		expect(lastDescribeArgs.profileEndpoint).toBe("https://target.invalid/v1");
		expect(lastDescribeArgs.providerFetch).toBe(TARGET_POLICY_FETCH);
		const row = await stores.characters.getById(char.id);
		expect(row?.avatarDescription).toBe("DESC(avatar)");
	});

	test("adopted target: persona avatar describe routes to the saved pair", async () => {
		const { stores, personas } = await setup({ proxyMode: PROXY_MODE.proxy, proxyId: "px-active" });
		const target = await seedTargetProfile(stores);
		await stores.uiSettings.update({
			imageDescriptionSetting: {
				mode: IMAGE_DESCRIPTION_MODE.whenNeeded,
				target: { providerProfileId: target.id, model: "target-model" },
			},
		});
		const persona = await stores.personas.create({ name: "User" });
		await personas.uploadPersonaAvatar(persona.id, new File([PNG], "a.png", { type: "image/png" }));

		const result = await personas.describePersonaAvatar(persona.id);
		expect(result.description).toBe("DESC(avatar)");
		expect(lastDescribeArgs.model).toBe("target-model");
		expect(lastDescribeArgs.profileEndpoint).toBe("https://target.invalid/v1");
		expect(lastDescribeArgs.providerFetch).toBe(TARGET_POLICY_FETCH);
		const row = await stores.personas.getById(persona.id);
		expect(row?.avatarDescription).toBe("DESC(avatar)");
	});

	test("manual only still serves the explicit gallery action through the saved target", async () => {
		const { stores, characters } = await setup({ proxyMode: PROXY_MODE.proxy, proxyId: "px-active" });
		const target = await seedTargetProfile(stores);
		await stores.uiSettings.update({
			imageDescriptionSetting: {
				mode: IMAGE_DESCRIPTION_MODE.manualOnly,
				target: { providerProfileId: target.id, model: "target-model" },
			},
		});
		const char = await stores.characters.create({ name: "Aria" });
		await characters.uploadCharacterAsset(char.id, new File([PNG], "a.png", { type: "image/png" }));

		const result = await characters.describeCharacterAssets(char.id);
		expect(result.updated.length).toBe(1);
		expect(lastDescribeArgs.model).toBe("target-model");
		expect(lastDescribeArgs.profileEndpoint).toBe("https://target.invalid/v1");
	});

	test("explicit clear: gallery describe fails with the honest no-target error and zero requests", async () => {
		const { stores, characters } = await setup({ proxyMode: PROXY_MODE.proxy, proxyId: "px-active" });
		await stores.uiSettings.update({
			imageDescriptionSetting: { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: null },
		});
		const char = await stores.characters.create({ name: "Aria" });
		await characters.uploadCharacterAsset(char.id, new File([PNG], "a.png", { type: "image/png" }));

		await expectValidation(characters.describeCharacterAssets(char.id), /No image-description model is available/);
		expect(lastDescribeArgs.count).toBe(0);
		expect(resolvedPolicies).toEqual([]); // zero requests: no describe transport, no discovery
	});

	test("explicit clear: character avatar describe fails with the honest no-target error and zero requests", async () => {
		const { stores, characters } = await setup({ proxyMode: PROXY_MODE.proxy, proxyId: "px-active" });
		await stores.uiSettings.update({
			imageDescriptionSetting: { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: null },
		});
		const char = await stores.characters.create({ name: "Aria" });
		await characters.uploadCharacterAvatar(char.id, new File([PNG], "a.png", { type: "image/png" }));

		await expectValidation(characters.describeCharacterAvatar(char.id), /No image-description model is available/);
		expect(lastDescribeArgs.count).toBe(0);
		expect(resolvedPolicies).toEqual([]);
	});

	test("explicit clear: persona avatar describe fails with the honest no-target error and zero requests", async () => {
		const { stores, personas } = await setup({ proxyMode: PROXY_MODE.proxy, proxyId: "px-active" });
		await stores.uiSettings.update({
			imageDescriptionSetting: { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: null },
		});
		const persona = await stores.personas.create({ name: "User" });
		await personas.uploadPersonaAvatar(persona.id, new File([PNG], "a.png", { type: "image/png" }));

		await expectValidation(personas.describePersonaAvatar(persona.id), /No image-description model is available/);
		expect(lastDescribeArgs.count).toBe(0);
		expect(resolvedPolicies).toEqual([]);
	});

	test("stale target: gallery describe fails with the honest error, zero requests, no legacy fallback", async () => {
		const { stores, characters } = await setup({ proxyMode: PROXY_MODE.proxy, proxyId: "px-active" });
		// The saved pair points at a profile that no longer resolves; the ACTIVE
		// profile still has its own visionModel — it must NOT be used.
		await stores.uiSettings.update({
			imageDescriptionSetting: {
				mode: IMAGE_DESCRIPTION_MODE.whenNeeded,
				target: { providerProfileId: "prov_deleted", model: "gone-model" },
			},
		});
		const char = await stores.characters.create({ name: "Aria" });
		await characters.uploadCharacterAsset(char.id, new File([PNG], "a.png", { type: "image/png" }));

		await expectValidation(characters.describeCharacterAssets(char.id), /no longer available/);
		expect(lastDescribeArgs.count).toBe(0);
		expect(resolvedPolicies).toEqual([]);
	});

	test("stale target: persona avatar describe fails with the honest error, zero requests, no legacy fallback", async () => {
		const { stores, personas } = await setup({ proxyMode: PROXY_MODE.proxy, proxyId: "px-active" });
		await stores.uiSettings.update({
			imageDescriptionSetting: {
				mode: IMAGE_DESCRIPTION_MODE.whenNeeded,
				target: { providerProfileId: "prov_deleted", model: "gone-model" },
			},
		});
		const persona = await stores.personas.create({ name: "User" });
		await personas.uploadPersonaAvatar(persona.id, new File([PNG], "a.png", { type: "image/png" }));

		await expectValidation(personas.describePersonaAvatar(persona.id), /no longer available/);
		expect(lastDescribeArgs.count).toBe(0);
		expect(resolvedPolicies).toEqual([]);
	});
});
