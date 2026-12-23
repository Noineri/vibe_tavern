/**
 * CA-7 — Co-Author Apply RPC: proposed draft → character card update.
 *
 * Tests the SessionRuntime.applyCoauthorDraft layer (the route is a 3-line
 * passthrough, like the other co-author endpoints). Pins:
 *   - apply profileMd round-trips: parse → field map → character.update →
 *     response.character carries the edited fields.
 *   - empty name is restored from the current card AND a correction is emitted
 *     (R3 — data-loss guard surfaced, not silently masked).
 *   - a malformed heading (## PERSONALITY) in proposedMd does NOT crash Apply;
 *     the section's content is lost (description empty) — this documents the
 *     pre-CA-17 behavior that the tool-layer guard (CA-17) will later make
 *     impossible, and that the diff (CA-10) surfaces to the user.
 *   - greeting-only apply (firstMessage + alternateGreetings, no profileMd)
 *     updates greetings and leaves profile fields untouched.
 *
 * Modeled on coauthor-chat-api.test.ts' createTestRuntime helper.
 */
import { describe, it, expect, afterAll } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { parseProfileMd, serializeProfileMd } from "@vibe-tavern/db";
import { brandId, readTrackerTemplate } from "@vibe-tavern/domain";
import { trackerTemplateSchema } from "@vibe-tavern/api-contracts";
import type { CoauthorCardBaseline } from "@vibe-tavern/api-contracts";
import { createRuntimeStore } from "../src/runtime/session/session-runtime-store.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { createLoreEntityLookup } from "../src/domain/coauthor/lore/lore-entity-lookup.js";
import { buildCoauthorCardBaseline } from "../src/domain/coauthor/card-baseline.js";
import { DomainError } from "../src/shared/errors.js";
import type { ChatId, CharacterId } from "@vibe-tavern/domain";

async function createTestRuntime(): Promise<{
	runtime: SessionRuntime;
	characterId: string;
	coauthorChatId: ChatId;
	stores: Awaited<ReturnType<typeof createRuntimeStore>>;
	cleanup: () => Promise<void>;
}> {
	const tmpDir = resolve(tmpdir(), "vt-ca7-" + crypto.randomUUID().slice(0, 8));
	await mkdir(resolve(tmpDir, "data"), { recursive: true });
	const stores = await createRuntimeStore(resolve(tmpDir, "data"));
	await Promise.all([
		stores.personas.ensureDefault(),
		stores.presets.ensureDefault(),
		stores.uiSettings.ensureDefaults(),
	]);
	const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
	const created = await runtime.character.createFromScratch({
		name: "ApplyProbe",
		description: "Original personality.",
		firstMessage: "Original opener.",
	});
	const seedChat = await stores.chats.getById(created.activeChatId);
	const characterId = seedChat!.characterId;
	// A co-author chat is the faithful Apply target (though Apply's soft
	// mode-guard R5 would accept any chat for this character).
	const coChat = await runtime.chatLifecycle.createChatForCharacter(characterId, "coauthor");
	return {
		runtime,
		characterId,
		coauthorChatId: coChat.activeChat.id as ChatId,
		stores,
		cleanup: async () => { try { await rm(tmpDir, { recursive: true, force: true }); } catch { /* best-effort teardown: the test has finished asserting; a locked or already-removed tmp dir must not fail it */ } },
	};
}

describe("Co-Author Apply RPC (CA-7)", () => {
	let env: Awaited<ReturnType<typeof createTestRuntime>>;
	afterAll(async () => { if (env) await env.cleanup(); });

	it("applies a proposed profile.md round-trip onto the character card", async () => {
		env = await createTestRuntime();

		const proposedMd = serializeProfileMd({
			profile: {
				name: "Edited Name",
				tags: ["edited", "probe"],
				creator: null,
				characterVersion: null,
				creatorNotes: "New notes.",
				mesExampleMode: "depth",
				mesExampleDepth: 4,
				description: "Deepened personality prose.",
				scenario: "A tighter scene.",
				mesExample: null,
			},
		});

		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, { profileMd: proposedMd });

		// The response carries the updated character (config-patch snapshot).
		expect(res.character).toBeDefined();
		expect(res.character!.name).toBe("Edited Name");
		expect(res.character!.description).toBe("Deepened personality prose.");
		expect(res.character!.scenario).toBe("A tighter scene.");
		expect(res.character!.creatorNotes).toBe("New notes.");
		expect(res.character!.tags).toEqual(["edited", "probe"]);
		// No data-loss guards tripped.
		expect(res.corrections).toEqual([]);
	});

	it("restores an empty name from the card and emits a correction (R3)", async () => {
		// serializeProfileMd accepts name:""; parseProfileMd reads it back as "".
		const proposedMd = serializeProfileMd({
			profile: {
				name: "",
				tags: ["x"],
				creator: null,
				characterVersion: null,
				creatorNotes: null,
				mesExampleMode: "depth",
				mesExampleDepth: 4,
				description: "Some personality.",
				scenario: null,
				mesExample: null,
			},
		});

		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, { profileMd: proposedMd });

		// Name was NOT wiped — restored from the existing card.
		expect(res.character!.name).toBe("Edited Name");
		// Other proposed fields still applied.
		expect(res.character!.description).toBe("Some personality.");
		// The user is notified, not silently masked.
		expect(res.corrections.length).toBe(1);
		expect(res.corrections[0].field).toBe("name");
		expect(res.corrections[0].action).toBe("restored");
		expect(res.corrections[0].reason).toContain("Edited Name");
	});

	it("does not crash on a malformed heading; the section content is lost (pre-CA-17)", async () => {
		// A heading-level mismatch (## instead of #) is not recognized by
		// parseProfileMd — the PERSONALITY body is dropped to empty and does
		// NOT survive in unknownSections. This documents the behavior the
		// tool-layer guard (CA-17) will later refuse, and that the diff (CA-10)
		// surfaces. Apply itself cannot distinguish intentional clearing from
		// loss, so it applies the canonical (empty) result without error.
		const malformedMd = [
			"---",
			"name: HeadingProbe",
			"---",
			"## PERSONALITY",
			"Lost content here.",
			"# SCENARIO",
			"A scene.",
			"",
		].join("\n");

		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, { profileMd: malformedMd });

		// Name applied (it was in the frontmatter, valid).
		expect(res.character!.name).toBe("HeadingProbe");
		// Description is empty — the malformed heading's content was lost.
		expect(res.character!.description).toBe("");
		// Scenario survived (its heading was canonical).
		expect(res.character!.scenario).toBe("A scene.");
		// No corrections — this loss is NOT one Apply detects (by design).
		expect(res.corrections).toEqual([]);
	});

	it("applies greeting-only edits (firstMessage + alternateGreetings) without profileMd", async () => {
		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
			firstMessage: "A brand new opener.",
			alternateGreetings: ["Alt greeting one.", "Alt greeting two."],
		});

		expect(res.character!.firstMessage).toBe("A brand new opener.");
		expect(res.character!.alternateGreetings).toEqual(["Alt greeting one.", "Alt greeting two."]);
		// Profile fields untouched (no profileMd in this apply).
		expect(res.character!.name).toBe("HeadingProbe");
		expect(res.corrections).toEqual([]);
	});

	it("flags macros outside the safe subset on apply, preserving prose (B5)", async () => {
		// The model emitted two safe macros ({{user}}, {{char}}) alongside two
		// unsafe ones — an invented name and {{persona}} (valid but excluded from
		// the reusable subset). Apply must NOT strip anything; it surfaces each
		// unsafe macro as a correction so the user can decide.
		const proposedMd = serializeProfileMd({
			profile: {
				name: "MacroProbe",
				tags: [],
				creator: null,
				characterVersion: null,
				creatorNotes: null,
				mesExampleMode: "depth",
				mesExampleDepth: 4,
				description: "Meets {{user}} and {{char}}; wields {{bogus_macro}} and {{persona}}.",
				scenario: null,
				mesExample: null,
			},
		});

		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, { profileMd: proposedMd });

		// Prose preserved verbatim — nothing stripped; the user decides.
		expect(res.character!.description).toBe(
			"Meets {{user}} and {{char}}; wields {{bogus_macro}} and {{persona}}.",
		);
		// Exactly the two unsafe macros are flagged (user/char are in the safe set).
		const warned = res.corrections.filter((c) => c.action === "warned");
		expect(warned).toHaveLength(2);
		expect(warned.every((c) => c.field === "description")).toBe(true);
		const reasons = warned.map((c) => c.reason).sort();
		expect(reasons[0]).toContain("{{bogus_macro}}");
		expect(reasons[1]).toContain("{{persona}}");
	});

	it("throws NotFound for an unknown chat", async () => {
		await expect(
			env.runtime.applyCoauthorDraft("nonexistent-chat" as ChatId, {
				firstMessage: "x",
			}),
		).rejects.toThrow(/Chat.*was not found/);
	});
});

describe("Co-Author Apply RPC — tracker template (CT-7a)", () => {
	let env: Awaited<ReturnType<typeof createTestRuntime>>;
	afterAll(async () => { if (env) await env.cleanup(); });

	/** A canonical template fixture (parsed so defaults are resolved — the
	 *  exact payload the tool echoes and the aggregate forwards on Apply). */
	const template = trackerTemplateSchema.parse({
		version: 1,
		scene: {
			enabled: true,
			config: { schema: { location: { $type: "string" } }, contextWindow: 12 },
		},
		objective: {
			enabled: true,
			state: {
				mode: "goals",
				objectiveDescription: "Escape the city",
				shortTermGoals: [{ id: "goal_escape", description: "Reach the gate", status: "pending" }],
			},
		},
	});

	it("applies a tracker template AND a profile edit in one update (template rides the profile's extensions merge)", async () => {
		env = await createTestRuntime();
		const proposedMd = serializeProfileMd({
			profile: {
				name: "TrackerProbe",
				tags: [],
				creator: "author_x",
				characterVersion: null,
				creatorNotes: null,
				mesExampleMode: "depth",
				mesExampleDepth: 4,
				description: "New personality with trackers.",
				scenario: null,
				mesExample: null,
			},
		});

		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
			profileMd: proposedMd,
			trackerTemplate: template,
		});

		// The profile edit applied.
		expect(res.character!.name).toBe("TrackerProbe");
		expect(res.character!.description).toBe("New personality with trackers.");
		// The template was written in the SAME character.update, merged on top of
		// the profile branch's extensions edit (creator survives alongside it).
		expect(readTrackerTemplate(res.character!.extensions)).toEqual(template);
		expect(res.character!.extensions["creator"]).toBe("author_x");
		expect(res.corrections).toEqual([]);
	});

	it("template-only apply (no profileMd) writes the template and keeps every OTHER extensions key", async () => {
		// Seed a foreign extensions key the template merge must preserve.
		await env.runtime.character.update(
			brandId<import("@vibe-tavern/domain").CharacterId>(env.characterId),
			{ extensions: { foreign_extension: { keep: true } } },
		);

		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, { trackerTemplate: template });

		// The template landed (proves character.update ran with trackerTemplate
		// as the Apply's ONLY field)...
		expect(readTrackerTemplate(res.character!.extensions)).toEqual(template);
		// ...and the foreign key survived the extensions merge.
		expect(res.character!.extensions["foreign_extension"]).toEqual({ keep: true });
		// Profile fields untouched.
		expect(res.character!.name).toBe("TrackerProbe");
		expect(res.character!.description).toBe("New personality with trackers.");
		expect(res.corrections).toEqual([]);
	});

	it("apply without the field leaves the template untouched", async () => {
		const characterId = brandId<import("@vibe-tavern/domain").CharacterId>(env.characterId);
		const before = readTrackerTemplate((await env.stores.characters.getById(characterId))!.extensions);
		expect(before).not.toBeNull();

		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, { firstMessage: "Just a greeting." });

		expect(res.character!.firstMessage).toBe("Just a greeting.");
		expect(readTrackerTemplate(res.character!.extensions)).toEqual(before);
	});

	it("rejects an invalid trackerTemplate (wrong version) with invalid_tracker_template and writes nothing", async () => {
		const characterId = brandId<import("@vibe-tavern/domain").CharacterId>(env.characterId);
		const before = readTrackerTemplate((await env.stores.characters.getById(characterId))!.extensions);
		expect(before).not.toBeNull();

		// The wire schema keeps `version` numeric; the domain normalizer is the
		// authority. A hand-crafted version-2 payload is refused loudly — never
		// silently stored, never silently dropped.
		await expect(
			env.runtime.applyCoauthorDraft(env.coauthorChatId, {
				trackerTemplate: { ...template, version: 2 },
			}),
		).rejects.toThrow(/tracker template is invalid/);

		const after = readTrackerTemplate((await env.stores.characters.getById(characterId))!.extensions);
		expect(after).toEqual(before);
	});
});

describe("Co-Author Apply RPC — lore bundle (CTX-L2)", () => {
	let env: Awaited<ReturnType<typeof createTestRuntime>>;
	afterAll(async () => { if (env) await env.cleanup(); });

	it("applies a lore bundle: persists lorebooks + entries with preallocated ids, returns them", async () => {
		env = await createTestRuntime();
		// Before Apply: no lorebooks exist for this character.
		expect(await env.stores.lorebooks.listLorebooksByScope("entity", env.characterId)).toEqual([]);

		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
			loreBundle: {
				lorebooks: [
					{ id: "lorebook_draft1", name: "World Lore", description: "d", scopeType: "entity", enabled: true },
				],
				entries: [
					{ id: "lore_entry_draft1", lorebookId: "lorebook_draft1", title: "Castle", content: "Anvil keep.", keys: ["anvil"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
				],
			},
		});

		// The response surfaces the persisted ids.
		expect(res.lore).toEqual({ lorebookIds: ["lorebook_draft1"], entryIds: ["lore_entry_draft1"] });
		// The lorebook is now present and character-scoped.
		const lb = await env.stores.lorebooks.getLorebook("lorebook_draft1");
		expect(lb).not.toBeNull();
		expect(lb!.name).toBe("World Lore");
		// Owners are links (migration 0107): the Apply binds the character by lorebook_links.
		expect(lb!.characterId).toBeNull();
		expect((await env.stores.lorebooks.getLinks("lorebook_draft1")).map((l) => `${l.targetType}:${l.targetId}`)).toEqual([`character:${env.characterId}`]);
		const entry = await env.stores.lorebooks.getEntry("lore_entry_draft1");
		expect(entry!.title).toBe("Castle");
	});

	it("re-Apply of the same bundle is idempotent (no duplicate rows)", async () => {
		const bundle = {
			loreBundle: {
				lorebooks: [
					{ id: "lorebook_draft2", name: "LB2", description: "", scopeType: "entity" as const, enabled: true },
				],
				entries: [
					{ id: "lore_entry_draft2", lorebookId: "lorebook_draft2", title: "E", content: "c", keys: [], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
				],
			},
		};
		await env.runtime.applyCoauthorDraft(env.coauthorChatId, bundle);
		await env.runtime.applyCoauthorDraft(env.coauthorChatId, bundle);
		const lbs = await env.stores.lorebooks.listLorebooksByScope("entity", env.characterId);
		// lorebook_draft2 appears once (not duplicated), alongside lorebook_draft1 from the prior test.
		expect(lbs.filter((l) => l.id === "lorebook_draft2")).toHaveLength(1);
		expect(await env.stores.lorebooks.listEntries("lorebook_draft2")).toHaveLength(1);
	});

	it("a bundle with an orphan entry is rejected and persists nothing new", async () => {
		const before = (await env.stores.lorebooks.listAllLorebooks()).length;
		await expect(
			env.runtime.applyCoauthorDraft(env.coauthorChatId, {
				loreBundle: {
					lorebooks: [],
					entries: [
						{ id: "lore_orphan", lorebookId: "ghost", title: "x", content: "y", keys: [], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
					],
				},
			}),
		).rejects.toThrow(/unknown parent lorebook 'ghost'/);
		// No new rows written.
		expect((await env.stores.lorebooks.listAllLorebooks()).length).toBe(before);
		expect(await env.stores.lorebooks.getEntry("lore_orphan")).toBeNull();
	});

	it("COAUTHOR_LORE_FULL_SETTINGS: a full-settings bundle round-trips through Apply, and lore-entity-lookup returns the full current state", async () => {
		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
			loreBundle: {
				lorebooks: [
					{
						id: "lb_settings", name: "Tuned", description: "d", scopeType: "entity", enabled: true,
						scanDepth: 12, tokenBudget: 777, tokenBudgetPercent: 25, tokenBudgetCap: 3000,
						recursiveScanning: true, useGroupScoring: true, caseSensitive: true, matchWholeWords: true,
						maxRecursionSteps: 4, includeNames: true, minActivations: 2, minActivationsDepthMax: 30,
						overflowAlert: true, characterStrategy: 2,
					},
				],
				entries: [
					{
						id: "le_settings", lorebookId: "lb_settings", title: "T", content: "c", keys: ["k"], secondaryKeys: [],
						constant: true, position: "at_depth", depth: 9, logic: "not_all", enabled: true,
						priority: 42, probability: 77, ignoreBudget: true, role: "assistant",
						groupName: "squad", groupWeight: 55, prioritizeInclusion: true, useGroupScoring: true,
						excludeRecursion: true, preventRecursion: true, delayUntilRecursion: true, recursionLevel: 4,
						scanDepthOverride: 9, caseSensitive: true, matchWholeWords: true,
						characterFilter: [{ id: null, name: "Alice" }], characterFilterExclude: true,
						matchSources: ["chat_messages", "scenario"], stickyWindow: 3, cooldownWindow: 5, minChatMessages: 2,
					},
				],
			},
		});
		expect(res.lore).toEqual({ lorebookIds: ["lb_settings"], entryIds: ["le_settings"] });

		// The same lookup the runtime injects into the lore tools returns the
		// FULL current state — the Co-Author edits from what is actually set.
		const lookup = createLoreEntityLookup(env.stores.lorebooks);
		const lb = await lookup.lorebook("lb_settings");
		expect(lb).toMatchObject({
			tokenBudgetPercent: 25, tokenBudgetCap: 3000, useGroupScoring: true,
			caseSensitive: true, matchWholeWords: true, maxRecursionSteps: 4, includeNames: true,
			minActivations: 2, minActivationsDepthMax: 30, overflowAlert: true, characterStrategy: 2,
		});
		const e = await lookup.entry("le_settings");
		expect(e).toMatchObject({
			priority: 42, probability: 77, ignoreBudget: true, role: "assistant",
			groupName: "squad", groupWeight: 55, prioritizeInclusion: true, useGroupScoring: true,
			excludeRecursion: true, preventRecursion: true, delayUntilRecursion: true, recursionLevel: 4,
			scanDepthOverride: 9, caseSensitive: true, matchWholeWords: true,
			characterFilter: [{ id: null, name: "Alice" }], characterFilterExclude: true,
			matchSources: ["chat_messages", "scenario"],
			stickyWindow: 3, cooldownWindow: 5, minChatMessages: 2,
		});
	});
});

describe("Co-Author Apply RPC — field-baseline lore refusal (owner decision 2026-12-23)", () => {
	let env: Awaited<ReturnType<typeof createTestRuntime>>;
	afterAll(async () => { if (env) await env.cleanup(); });

	/** Seed a persisted book + entry through Apply itself (whole nodes, as before this decision). */
	async function seedLore(): Promise<void> {
		await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
			loreBundle: {
				lorebooks: [
					{ id: "lb_fb", name: "Book", description: "", scopeType: "entity", enabled: true },
				],
				entries: [
					{ id: "le_fb", lorebookId: "lb_fb", title: "Castle", content: "v1", keys: ["anvil"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
				],
			},
		});
	}

	/** The imported-state entry node with ONE drafted change (content v1 → drafted), as the bundle carries it. */
	function draftedEntry(extra?: Record<string, unknown>) {
		return {
			id: "le_fb", lorebookId: "lb_fb", title: "Castle", content: "drafted prose", keys: ["anvil"], secondaryKeys: [],
			constant: false, position: "before_char", depth: 4, enabled: true, parentMode: "persisted" as const,
			fieldBaselines: { content: "v1" },
			...extra,
		};
	}

	it("a field changed on both sides answers 422 lore_draft_conflict with the conflicts listed — the card is NOT updated and no lore row is written", async () => {
		env = await createTestRuntime();
		await seedLore();
		// The entry's content moved on after the import (a backup merge, say).
		await env.stores.lorebooks.updateEntry("le_fb", { content: "changed behind the back" });
		// The same Apply would also rename the card — the refusal must prevent BOTH.
		const proposedMd = serializeProfileMd({
			profile: {
				name: "Should Not Land",
				tags: [],
				creator: null,
				characterVersion: null,
				creatorNotes: null,
				mesExampleMode: "depth",
				mesExampleDepth: 4,
				description: "A card edit the refusal must prevent.",
				scenario: null,
				mesExample: null,
			},
		});

		let err: unknown;
		try {
			await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
				profileMd: proposedMd,
				loreBundle: { lorebooks: [], entries: [draftedEntry()] },
			});
		} catch (e) {
			err = e;
		}

		// The refusal: DomainError kind Unprocessable — app-factory maps that kind
		// to HTTP 422 (services/api/src/server/app-factory.ts, isDomainError branch).
		expect(err).toBeInstanceOf(DomainError);
		const domainErr = err as DomainError;
		expect(domainErr.kind).toBe("Unprocessable");
		expect(domainErr.details).toMatchObject({ code: "lore_draft_conflict", cardUpdated: false });
		expect(domainErr.details?.conflicts).toEqual([
			{ kind: "entry", id: "le_fb", title: "Castle", field: "content" },
		]);
		// The character card was NOT updated (the check ran before the character update).
		const card = await env.stores.characters.getById(brandId<import("@vibe-tavern/domain").CharacterId>(env.characterId));
		expect(card!.name).not.toBe("Should Not Land");
		// No lore row was written — the behind-the-back value stands.
		expect((await env.stores.lorebooks.getEntry("le_fb"))!.content).toBe("changed behind the back");
	});

	it("a clean field-baseline apply writes the drafted field and leaves a change made behind the draft's back in place", async () => {
		await seedLore();
		await env.stores.lorebooks.updateEntry("le_fb", { enabled: false });

		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
			loreBundle: { lorebooks: [], entries: [{ ...draftedEntry(), content: "v2", fieldBaselines: { content: "v1" } }] },
		});

		expect(res.lore).toEqual({ lorebookIds: [], entryIds: ["le_fb"] });
		const e = await env.stores.lorebooks.getEntry("le_fb");
		expect(e!.content).toBe("v2");     // the drafted field is written
		expect(e!.enabled).toBe(false);    // the behind-the-back change survives
	});

	it("a bundle without fieldBaselines applies as today (every defined field)", async () => {
		await seedLore();
		await env.stores.lorebooks.updateEntry("le_fb", { enabled: false });

		// No fieldBaselines on the node — a draft from a build before this
		// decision, or a created node: written whole, exactly as before.
		const { fieldBaselines: _omitted, ...wholeNode } = draftedEntry();
		await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
			loreBundle: { lorebooks: [], entries: [{ ...wholeNode, content: "v2", title: "Retitled", enabled: true }] },
		});

		const e = await env.stores.lorebooks.getEntry("le_fb");
		expect(e!.content).toBe("v2");
		expect(e!.title).toBe("Retitled");
		expect(e!.enabled).toBe(true); // the whole write reverts the behind-the-back change, as today
	});
});

describe("Co-Author Apply RPC — field-baseline card refusal (owner decision 2026-12-23)", () => {
	let env: Awaited<ReturnType<typeof createTestRuntime>>;
	afterAll(async () => { if (env) await env.cleanup(); });

	const characterId = () => brandId<CharacterId>(env.characterId);

	/** The turn-start baseline of the no-editor working document — exactly the
	 *  composition the prompt builder runs (getProfileMdText → the working
	 *  document; the card's greetings; its normalized template). MUST be
	 *  captured before any behind-the-back change. */
	async function turnBaseline(): Promise<CoauthorCardBaseline> {
		const card = await env.stores.characters.getById(characterId());
		if (!card) throw new Error("fixture card vanished");
		return buildCoauthorCardBaseline({
			profileMd: await env.stores.characters.getProfileMdText(env.characterId),
			firstMessage: card.firstMessage,
			alternateGreetings: card.alternateGreetings,
			trackerTemplate: readTrackerTemplate(card.extensions ?? {}),
		});
	}

	/** The working document with PERSONALITY rewritten — what a profile tool
	 *  composed of the document the co-author saw. MUST be captured before any
	 *  behind-the-back change (it composes on the turn-start document). */
	async function proposedProfileMd(description: string): Promise<string> {
		const working = parseProfileMd(await env.stores.characters.getProfileMdText(env.characterId));
		return serializeProfileMd({ profile: { ...working.profile, description } });
	}

	/** Seed one persisted lore row so the refusal's nothing-changes claim
	 *  covers the lore too. */
	async function seedLore(): Promise<void> {
		await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
			loreBundle: {
				lorebooks: [
					{ id: "lb_cardfb", name: "Book", description: "", scopeType: "entity", enabled: true },
				],
				entries: [
					{ id: "le_cardfb", lorebookId: "lb_cardfb", title: "Castle", content: "v1", keys: ["anvil"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
				],
			},
		});
	}

	it("a field changed on both sides answers 422 card_draft_conflict with the conflicts listed — the card, the template and the lore rows are untouched", async () => {
		env = await createTestRuntime();
		await seedLore();
		const baseline = await turnBaseline();
		const proposed = await proposedProfileMd("Proposed personality.");
		// A merge rewrote PERSONALITY behind the proposal's back.
		await env.runtime.character.update(characterId(), { description: "Merged personality." });
		const before = await env.stores.characters.getById(characterId());
		const loreBefore = await env.stores.lorebooks.getEntry("le_cardfb");

		let err: unknown;
		try {
			await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
				profileMd: proposed,
				cardBaseline: baseline,
			});
		} catch (e) {
			err = e;
		}

		expect(err).toBeInstanceOf(DomainError);
		const domainErr = err as DomainError;
		expect(domainErr.kind).toBe("Unprocessable");
		expect(domainErr.details).toMatchObject({ code: "card_draft_conflict" });
		expect(domainErr.details?.conflicts).toEqual([{ field: "description" }]);

		// NOTHING changed: the card's columns (name, the profile fields, the
		// greetings, the extensions incl. the template) and the lore row.
		const after = await env.stores.characters.getById(characterId());
		expect(after).toEqual(before);
		expect(await env.stores.lorebooks.getEntry("le_cardfb")).toEqual(loreBefore);
	});

	it("a clean apply with a baseline writes the decided fields and leaves a change made behind the proposal's back in place", async () => {
		env = await createTestRuntime();
		const baseline = await turnBaseline();
		const proposed = await proposedProfileMd("Proposed personality.");
		// The merge changed SCENARIO behind the proposal's back; the proposal
		// rewrites PERSONALITY and proposes a tracker template (the card had
		// none at turn start).
		await env.runtime.character.update(characterId(), { scenario: "Merged scene." });

		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
			profileMd: proposed,
			trackerTemplate: trackerTemplateSchema.parse({
				version: 1,
				scene: { enabled: true, config: { schema: { mood: { $type: "string" } }, contextWindow: 7 } },
				objective: null,
			}),
			cardBaseline: baseline,
		});

		// The decided fields are written...
		expect(res.character!.description).toBe("Proposed personality.");
		expect(readTrackerTemplate(res.character!.extensions)).toEqual(trackerTemplateSchema.parse({
			version: 1,
			scene: { enabled: true, config: { schema: { mood: { $type: "string" } }, contextWindow: 7 } },
			objective: null,
		}));
		// ...and the behind-the-back change survives by itself (the proposal
		// left SCENARIO as the co-author saw it).
		expect(res.character!.scenario).toBe("Merged scene.");
		expect(res.corrections).toEqual([]);
	});

	it("a request whose card and lore both conflict answers the CARD's refusal (one precise refusal at a time)", async () => {
		env = await createTestRuntime();
		await seedLore();
		const baseline = await turnBaseline();
		const proposed = await proposedProfileMd("Proposed personality.");
		// PERSONALITY moved on the card AND the lore entry's content moved on —
		// both sides conflict. The card's refusal comes first; the lore's comes
		// on the next Apply.
		await env.runtime.character.update(characterId(), { description: "Merged personality." });
		await env.stores.lorebooks.updateEntry("le_cardfb", { content: "changed behind the back" });

		let err: unknown;
		try {
			await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
				profileMd: proposed,
				loreBundle: {
					lorebooks: [],
					entries: [{
						id: "le_cardfb", lorebookId: "lb_cardfb", title: "Castle", content: "drafted prose", keys: ["anvil"], secondaryKeys: [],
						constant: false, position: "before_char", depth: 4, enabled: true, parentMode: "persisted" as const,
						fieldBaselines: { content: "v1" },
					}],
				},
				cardBaseline: baseline,
			});
		} catch (e) {
			err = e;
		}

		const domainErr = err as DomainError;
		expect(domainErr.kind).toBe("Unprocessable");
		expect(domainErr.details).toMatchObject({ code: "card_draft_conflict" });
		expect(domainErr.details?.conflicts).toEqual([{ field: "description" }]);
		// The lore row was not written either — the card refusal prevents everything.
		expect((await env.stores.lorebooks.getEntry("le_cardfb"))!.content).toBe("changed behind the back");
	});

	it("a greeting slot changed on both sides refuses the whole apply with its field and index", async () => {
		env = await createTestRuntime();
		const baseline = await turnBaseline();
		// The merge rewrote the first message behind the proposal's back; the
		// proposal rewrites it too.
		await env.runtime.character.update(characterId(), { firstMessage: "Merged opener." });

		let err: unknown;
		try {
			await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
				firstMessage: "Proposed opener.",
				cardBaseline: baseline,
			});
		} catch (e) {
			err = e;
		}

		const domainErr = err as DomainError;
		expect(domainErr.details).toMatchObject({ code: "card_draft_conflict" });
		expect(domainErr.details?.conflicts).toEqual([{ field: "firstMessage" }]);
	});

	it("a clean greeting apply writes the decided slot and keeps a live change on the slots the proposal left alone", async () => {
		env = await createTestRuntime();
		const baseline = await turnBaseline();
		// The merge rewrote BOTH alternates; the proposal rewrites the first
		// message and carries no alternate greetings of its own (none existed
		// at turn start).
		await env.runtime.character.update(characterId(), { alternateGreetings: ["Changed alt.", "Another changed alt."] });

		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
			firstMessage: "Proposed opener.",
			alternateGreetings: [],
			cardBaseline: baseline,
		});

		expect(res.character!.firstMessage).toBe("Proposed opener.");
		// The slots the proposal left as the co-author saw it keep the live
		// (changed) values — and no baseline slot resurrects as an addition.
		expect(res.character!.alternateGreetings).toEqual(["Changed alt.", "Another changed alt."]);
		expect(res.corrections).toEqual([]);
	});

	it("a dirty editor buffer lands the unsaved edit with the proposal (the baseline rides the saved card)", async () => {
		env = await createTestRuntime();
		// A request is allowed while the buffer is unsaved: the user edited
		// PERSONALITY and did not save; the co-author continued from what they
		// see and Apply lands the unsaved edit together with the proposal. The
		// turn's baseline is the SAVED card — exactly what a dirty turn's prompt
		// builder rides (`savedProfileMd` + the saved character) — so `live ==
		// base` holds and the unsaved edit is written, never read as a change
		// behind the proposal's back.
		const baseline = await turnBaseline();
		const proposed = await proposedProfileMd("Unsaved user edit, continued by the co-author.");

		const res = await env.runtime.applyCoauthorDraft(env.coauthorChatId, {
			profileMd: proposed,
			cardBaseline: baseline,
		});

		expect(res.character!.description).toBe("Unsaved user edit, continued by the co-author.");
		expect(res.corrections).toEqual([]);
	});
});
