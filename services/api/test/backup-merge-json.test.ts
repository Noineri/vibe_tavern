/**
 * BR-8b merge-engine JSON-reference tests (DATA_BACKUP_RESTORE_PLAN wave 5):
 * under keep-both, every ARRIVING row's JSON column that names a re-id'd
 * entity is rewritten through the declared shapes of backup-json-columns.ts,
 * on a REAL merged database.
 *
 * The fixtures mirror backup-merge-apply.test.ts: two template-backed store
 * containers with FIXED shared ids so both sides genuinely share and diverge
 * history. The backup side's client closes before the engine runs (the
 * engine ATTACHes the file); the JSON columns themselves are written through
 * raw SQL so the tests pin the exact stored bytes.
 *
 * The cases the unit's contract names, each pinned over the merged copy:
 * - a re-id'd character, lorebook (+ entry), script, prompt preset and
 *   provider profile are each named from an arriving row's JSON — and the
 *   rewrite follows the declared shape (typed links, map keys, an id-bearing
 *   object field, a key/value variant map, relocated flat-asset ids);
 * - a legacy bare-id array is lifted and rewritten; a malformed document is
 *   carried exactly as it came, counted and logged (no silent skip);
 * - a CURRENT row's JSON is never rewritten (the kept entity keeps its
 *   references verbatim);
 * - ids the map does not carry (a backup-only entity, a skill-catalog id, a
 *   name-only ghost's null) pass through unchanged;
 * - `PRAGMA foreign_key_check` stays clean.
 */
import { describe, it, expect, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	characters,
	characterVersions,
	personas,
	chats,
	chatBranches,
	messages,
	messageVariants,
	lorebooks,
	loreEntries,
	scripts,
	promptPresets,
	providerProfiles,
	imageGenProfiles,
	ttsProfiles,
	experienceSessions,
	experienceCopilotThreads,
	experienceCopilotMessages,
	agentThreadContextEvents,
	createStoreContainer,
	type StoreContainer,
} from "@vibe-tavern/db";
import { applyMergePolicies, type AssetFileFact, type MergeApplyResult } from "../src/domain/backup/backup-merge-apply.js";

const NOW = "2026-12-11T00:00:00.000Z";

let rootA = "";
let rootB = "";
let dbPathA = "";
let dbPathB = "";
let storesA: StoreContainer;
let storesB: StoreContainer;

/** Shared-history ids: present on BOTH sides, diverged content — every one of
 *  these re-ids under keep-both. */
const CHAR = "char-shared";
const PERSONA = "persona-shared";
const LORE = "lore-shared";
const ENTRY = "entry-shared";
const SCRIPT = "script-shared";
const PRESET = "preset-shared";
const PROF = "prof-shared";
const IMGPROF = "imgprof-shared";
const CHAT = "chat-shared";
const BRANCH = "branch-shared";
const MSG = "msg-shared";
const VAR = "var-shared";
/** The flat asset both sides' character avatar pointer names (the probed
 *  file fact says the two trees' bytes differ → keep-both relocates it). */
const ASSET = "asset-x";
/** Backup-only ids: never re-id'd — arriving JSON naming them must keep them. */
const CHAR_B_ONLY = "char-b-only";
const CHAT_TYPED = "chat-typed";
const CHAT_LEGACY = "chat-legacy";
const BRANCH_TYPED = "branch-typed";
const BRANCH_LEGACY = "branch-legacy";
const THREAD_B = "thread-b";
const COPMSG_B = "copmsg-b";
const SESSION_B = "session-b";
const TTS_B = "tts-b";
const SKILL_ID = "skill-x";
const UNMAPPED_SCRIPT = "script-unmapped";
/** The cross-family collision: a branch id the CURRENT-only other chat owns;
 *  the backup's chat-shared family also carries it, so BOTH policies re-id
 *  it — and the overwritten/arriving root row's JSON naming it must follow. */
const CHAT_OTHER = "chat-other";
const BRANCH_BUMP = "branch-bump";

async function seedSharedRow(store: StoreContainer, side: "A" | "B"): Promise<void> {
	const db = store.db;
	db.insert(characters)
		.values({ id: CHAR, name: "Shared Hero", description: side === "A" ? "A description" : "B description", avatarAssetId: ASSET, createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(characterVersions)
		.values({ id: `ver-${side}`, characterId: CHAR, title: `${side} version`, isActive: true, createdAt: NOW })
		.run();
	db.insert(personas)
		.values({ id: PERSONA, name: side === "A" ? "Persona A" : "Persona B", description: "shared persona", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(scripts)
		.values({ id: SCRIPT, name: "Shared Script", code: side === "A" ? "A code" : "B code", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(promptPresets)
		.values({ id: PRESET, name: "Shared Preset", systemPrompt: side === "A" ? "A prompt" : "B prompt", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(providerProfiles)
		.values({ id: PROF, name: side === "A" ? "Keys A" : "Keys B", providerPreset: "openai-compatible", endpoint: "https://api.example.com/v1", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(imageGenProfiles)
		.values({ id: IMGPROF, name: side === "A" ? "Img A" : "Img B", backend: "a1111", endpoint: "https://img.example.com", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(chats)
		.values({ id: CHAT, characterId: CHAR, personaId: PERSONA, activeBranchId: BRANCH, promptPresetId: PRESET, title: `shared chat ${side}`, createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(chatBranches)
		.values({ id: BRANCH, chatId: CHAT, parentBranchId: null, label: BRANCH, createdAt: NOW })
		.run();
	db.insert(messages)
		.values({ id: MSG, chatId: CHAT, branchId: BRANCH, role: "user", authorType: "user", position: 0, content: `shared body ${side}`, state: "active", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(messageVariants)
		.values({ id: VAR, messageId: MSG, variantIndex: 0, content: `variant body ${side}`, isSelected: 1, createdAt: NOW })
		.run();
	db.insert(lorebooks)
		.values({ id: LORE, name: "Shared Lore", description: side === "A" ? "A lore" : "B lore", scopeType: "global", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(loreEntries)
		.values({ id: ENTRY, lorebookId: LORE, content: side === "A" ? "entry text A" : "entry text B", createdAt: NOW, updatedAt: NOW })
		.run();
}

/** The JSON every CURRENT row carries: after the merge these bytes must be
 *  UNCHANGED — the kept entity keeps every reference pointing at the ids it
 *  always named. The shapes mirror the sites declared in
 *  backup-json-columns.ts. */
const CURRENT_CHAT_JSON = {
	coauthor_lorebook_ids_json: JSON.stringify([
		{ targetType: "character", targetId: CHAR },
		{ targetType: "lorebook", targetId: LORE },
	]),
	script_state_json: JSON.stringify({ [SCRIPT]: { counter: 1 } }),
	auto_summary_config_json: JSON.stringify({ enabled: true, providerProfileId: PROF }),
	insights_config_json: JSON.stringify({ diceScriptIds: [SCRIPT], tracker: { providerProfileId: PROF } }),
	insights_objective_state_json: JSON.stringify({ providerProfileId: PROF, planProjectedFromBranchId: BRANCH }),
	insights_current_scene_json: JSON.stringify({ variantId: VAR }),
};
const CURRENT_BRANCH_JSON = {
	lore_activation_state_json: JSON.stringify({ [ENTRY]: { activatedAtTurn: 2 } }),
};
const CURRENT_ENTRY_JSON = {
	character_filter_json: JSON.stringify([{ id: CHAR, name: "Hero" }]),
};
const CURRENT_VARIANT_JSON = {
	scene_tracker_json: JSON.stringify({ variantId: VAR }),
};
const CURRENT_MESSAGE_JSON = {
	attachments_json: JSON.stringify([{ id: "att-1", assetId: ASSET, type: "image", name: "pic.png", mimeType: "image/png", sizeBytes: 10, imageGen: { mode: "standard", profileId: IMGPROF, params: {} } }]),
};

async function seedJsonColumns(dbPath: string, chatJson: Record<string, string>): Promise<void> {
	const raw = new Database(dbPath);
	try {
		const setChat = (chatId: string, json: Record<string, string>): void => {
			for (const [column, value] of Object.entries(json)) {
				raw.query(`UPDATE chats SET ${column} = ? WHERE id = ?`).run(value, chatId);
			}
		};
		// The shared chat family's JSON (the conflict that arrives under a new
		// id on the backup side; the current side's own copy).
		setChat(CHAT, chatJson);
		raw
			.query("UPDATE chat_branches SET lore_activation_state_json = ? WHERE id = ?")
			.run(CURRENT_BRANCH_JSON.lore_activation_state_json, BRANCH);
		raw
			.query("UPDATE lore_entries SET character_filter_json = ? WHERE id = ?")
			.run(CURRENT_ENTRY_JSON.character_filter_json, ENTRY);
		raw
			.query("UPDATE message_variants SET scene_tracker_json = ? WHERE id = ?")
			.run(CURRENT_VARIANT_JSON.scene_tracker_json, VAR);
		raw
			.query("UPDATE messages SET attachments_json = ? WHERE id = ?")
			.run(CURRENT_MESSAGE_JSON.attachments_json, MSG);
	} finally {
		raw.close();
	}
}

async function seedBackupOnlyRows(store: StoreContainer, dbPath: string): Promise<void> {
	// Store-inserted structural rows (the store owns the column vocabulary).
	store.db
		.insert(characters)
		.values({ id: CHAR_B_ONLY, name: "Backup Only", description: "only in B", createdAt: NOW, updatedAt: NOW })
		.run();
	// The cross-family collision: chat-shared's backup family carries a
	// branch id the CURRENT install's other chat owns (see beforeAll) —
	// under every policy that branch re-ids, and the arriving/overwritten
	// root row's objective state names it.
	store.db
		.insert(chatBranches)
		.values({ id: BRANCH_BUMP, chatId: CHAT, parentBranchId: null, label: BRANCH_BUMP, createdAt: NOW })
		.run();
	store.db
		.insert(chats)
		.values({ id: CHAT_TYPED, characterId: CHAR, personaId: null, activeBranchId: BRANCH_TYPED, promptPresetId: null, title: "typed links chat", createdAt: NOW, updatedAt: NOW })
		.run();
	store.db
		.insert(chatBranches)
		.values({ id: BRANCH_TYPED, chatId: CHAT_TYPED, parentBranchId: null, label: BRANCH_TYPED, createdAt: NOW })
		.run();
	store.db
		.insert(chats)
		.values({ id: CHAT_LEGACY, characterId: CHAR, personaId: null, activeBranchId: BRANCH_LEGACY, promptPresetId: null, title: "legacy links chat", createdAt: NOW, updatedAt: NOW })
		.run();
	store.db
		.insert(chatBranches)
		.values({ id: BRANCH_LEGACY, chatId: CHAT_LEGACY, parentBranchId: null, label: BRANCH_LEGACY, createdAt: NOW })
		.run();
	store.db
		.insert(experienceSessions)
		.values({
			id: SESSION_B, chatId: CHAT, branchId: BRANCH, rulesId: "rules-1", rulesLabel: "Rules", rulesRevision: 1,
			rulesSource: "script", rulesSourceHash: "hash-1", apiVersion: 1, manifestId: "manifest-1", manifestName: "Manifest",
			initialSettingsJson: "{}", currentStateJson: "{}", randomSeed: "seed", participantsJson: JSON.stringify([
				{ id: "seat-1", label: "Seat", controller: "model", providerProfileId: PROF, characterId: CHAR },
			]),
			createdAt: NOW, updatedAt: NOW,
		})
		.run();
	store.db
		.insert(experienceCopilotThreads)
		.values({ id: THREAD_B, chatId: CHAT_TYPED, branchId: BRANCH_TYPED, agentKind: "sidechat-ooc", title: "Backup Thread", createdAt: NOW, updatedAt: NOW })
		.run();
	store.db
		.insert(experienceCopilotMessages)
		.values({ id: COPMSG_B, threadId: THREAD_B, role: "user", content: "thread body", attachmentsJson: JSON.stringify([{ id: "att-2", assetId: ASSET, type: "image", name: "thread.png", mimeType: "image/png", sizeBytes: 10 }]), createdAt: NOW })
		.run();
	store.db
		.insert(agentThreadContextEvents)
		.values({ id: "evt-rpsync", threadId: THREAD_B, kind: "rp_sync", payloadJson: JSON.stringify({ fromPosition: 0, toPosition: 1, messages: [{ id: MSG, position: 0, role: "user", authorName: "user", variantId: VAR, model: null, preset: null, text: "frozen" }] }), createdAt: NOW })
		.run();
	store.db
		.insert(agentThreadContextEvents)
		.values({ id: "evt-sel", threadId: THREAD_B, kind: "selection_changed", payloadJson: JSON.stringify({ messageId: MSG, position: 0, previous: { variantId: VAR, text: "old", model: null, preset: null }, current: { variantId: VAR, text: "new", model: null, preset: null } }), createdAt: NOW })
		.run();
	store.db
		.insert(ttsProfiles)
		.values({ id: TTS_B, name: "Backup Voice", backend: "kokoro", providerRef: PROF, createdAt: NOW, updatedAt: NOW })
		.run();
	// The JSON-bearing arriving rows, written as exact bytes (the store client
	// is already closed here — raw connections own B's writes).
	const raw = new Database(dbPath);
	try {
		// The typed-links chat: every root the chat parser accepts, plus the
		// two pass-through shapes (a skill-catalog id and a never-re-id'd
		// entity). (prompt_preset is NOT a chat-link type — the chat parser
		// accepts character/persona/lorebook/script only; the thread's
		// context_links below carry the preset target.)
		raw
			.query("UPDATE chats SET coauthor_lorebook_ids_json = ? WHERE id = ?")
			.run(
				JSON.stringify([
					{ targetType: "character", targetId: CHAR },
					{ targetType: "persona", targetId: PERSONA },
					{ targetType: "lorebook", targetId: LORE },
					{ targetType: "script", targetId: SCRIPT },
					{ targetType: "skill", targetId: SKILL_ID },
					{ targetType: "character", targetId: CHAR_B_ONLY },
				]),
				CHAT_TYPED,
			);
		raw
			.query("UPDATE chats SET script_state_json = ?, auto_summary_config_json = ?, insights_config_json = ? WHERE id = ?")
			.run(
				JSON.stringify({ [SCRIPT]: { counter: 2 } }),
				JSON.stringify({ enabled: true, providerProfileId: PROF }),
				JSON.stringify({ diceScriptIds: [SCRIPT, UNMAPPED_SCRIPT], tracker: { providerProfileId: PROF } }),
				CHAT_TYPED,
			);
		// The legacy chat: CA-13 bare lorebook ids + a MALFORMED auto-summary
		// document (carried exactly as it came, counted).
		raw
			.query("UPDATE chats SET coauthor_lorebook_ids_json = ?, auto_summary_config_json = ? WHERE id = ?")
			.run(JSON.stringify([LORE]), '{"enabled":', CHAT_LEGACY);
		// The arriving copilot thread's pinned links + RP frontier (message →
		// variant map, both sides re-id).
		raw
			.query("UPDATE experience_copilot_threads SET context_links_json = ?, rp_frontier_json = ? WHERE id = ?")
			.run(
				JSON.stringify([
					{ targetType: "character", targetId: CHAR },
					{ targetType: "prompt_preset", targetId: PRESET },
					{ targetType: "skill", targetId: SKILL_ID },
				]),
				JSON.stringify({ lastPosition: 3, selected: { [MSG]: VAR } }),
				THREAD_B,
			);
	} finally {
		raw.close();
	}
}

beforeAll(async () => {
	rootA = await mkdtemp(join(tmpdir(), "vt-merge-json-a-"));
	rootB = await mkdtemp(join(tmpdir(), "vt-merge-json-b-"));
	await mkdir(join(rootA, "data"), { recursive: true });
	await mkdir(join(rootB, "data"), { recursive: true });
	dbPathA = join(rootA, "data", "vibe-tavern.db");
	dbPathB = join(rootB, "data", "vibe-tavern.db");
	storesA = await createStoreContainer(dbPathA, join(rootA, "data"));
	storesB = await createStoreContainer(dbPathB, join(rootB, "data"));
	await seedSharedRow(storesA, "A");
	await seedSharedRow(storesB, "B");
	// The CURRENT-only other chat (A side): its branch id is the one the
	// backup's chat-shared family carries — the cross-family collision the
	// root-row JSON fix-up serves. It never arrives (the backup lacks it).
	storesA.db
		.insert(chats)
		.values({ id: CHAT_OTHER, characterId: CHAR, personaId: null, activeBranchId: BRANCH_BUMP, promptPresetId: null, title: "current-only other chat", createdAt: NOW, updatedAt: NOW })
		.run();
	storesA.db
		.insert(chatBranches)
		.values({ id: BRANCH_BUMP, chatId: CHAT_OTHER, parentBranchId: null, label: BRANCH_BUMP, createdAt: NOW })
		.run();
	// The CURRENT side's JSON, as exact stored bytes.
	await seedJsonColumns(dbPathA, CURRENT_CHAT_JSON);
	// The backup side carries the SAME shapes, but its objective state names
	// the cross-family branch (the id that re-ids under every policy); then
	// the backup-only rows + their JSON.
	await seedJsonColumns(dbPathB, {
		coauthor_lorebook_ids_json: CURRENT_CHAT_JSON.coauthor_lorebook_ids_json,
		script_state_json: CURRENT_CHAT_JSON.script_state_json,
		auto_summary_config_json: CURRENT_CHAT_JSON.auto_summary_config_json,
		insights_config_json: CURRENT_CHAT_JSON.insights_config_json,
		insights_objective_state_json: JSON.stringify({ providerProfileId: PROF, planProjectedFromBranchId: BRANCH_BUMP }),
		insights_current_scene_json: CURRENT_CHAT_JSON.insights_current_scene_json,
	});
	await seedBackupOnlyRows(storesB, dbPathB);
	// The engine ATTACHes the backup file — the fixture's client must close
	// first, so the WAL is checkpointed into the file.
	storesB.db.$client.close();
});

/** The probed file facts: the shared flat asset's bytes differ between the
 *  two trees → keep-both relocates it (and every naming reference follows). */
const ASSET_FACTS: Readonly<Record<string, AssetFileFact>> = {
	[ASSET]: "differs",
};

/** Run keep-both and open the merged copy for assertions. The file-only
 *  content inputs stay empty — this fixture carries no themes or skills. */
async function runKeepBoth(): Promise<{ result: MergeApplyResult; merged: Database }> {
	const destination = join(rootA, `.tmp-merged-json-${crypto.randomUUID()}.db`);
	const result = await applyMergePolicies({
		currentDbPath: dbPathA,
		backupDbCopyPath: dbPathB,
		destinationPath: destination,
		conflictPolicy: "keep-both",
		secretsIncluded: true,
		tracesIncluded: true,
		assetFileFacts: ASSET_FACTS,
		fileItemFacts: {},
		fileItemCurrentIds: {},
	});
	const merged = new Database(destination, { readonly: true });
	return { result, merged };
}

const scalar = (merged: Database, sql: string, ...params: [] | [string] | [string, string]): unknown => {
	const row = merged.query(sql).get(...params) as Record<string, unknown> | null;
	if (row === null) return undefined;
	return row[Object.keys(row)[0] ?? ""];
};

describe("merge engine — JSON references under keep both", () => {
	it("rewrites every declared JSON site of the arriving rows into the re-id'd ids", async () => {
		const { result, merged } = await runKeepBoth();
		try {
			// The re-id'd shared entities, discovered from the merged rows.
			const charNew = scalar(merged, "SELECT id FROM characters WHERE description = 'B description' AND id != ?", CHAR) as string;
			const personaNew = scalar(merged, "SELECT id FROM personas WHERE name = 'Persona B' AND id != ?", PERSONA) as string;
			const loreNew = scalar(merged, "SELECT id FROM lorebooks WHERE description = 'B lore' AND id != ?", LORE) as string;
			const entryNew = scalar(merged, "SELECT id FROM lore_entries WHERE content = 'entry text B' AND id != ?", ENTRY) as string;
			const scriptNew = scalar(merged, "SELECT id FROM scripts WHERE code = 'B code' AND id != ?", SCRIPT) as string;
			const presetNew = scalar(merged, "SELECT id FROM prompt_presets WHERE system_prompt = 'B prompt' AND id != ?", PRESET) as string;
			const profNew = scalar(merged, "SELECT id FROM provider_profiles WHERE name = 'Keys B' AND id != ?", PROF) as string;
			const imgprofNew = scalar(merged, "SELECT id FROM image_gen_profiles WHERE name = 'Img B' AND id != ?", IMGPROF) as string;
			const chatNew = scalar(merged, "SELECT id FROM chats WHERE title = 'shared chat B' AND id != ?", CHAT) as string;
			const branchNew = scalar(merged, "SELECT id FROM chat_branches WHERE chat_id = ? AND label = ?", chatNew, BRANCH) as string;
			// The cross-family branch re-id'd (its id belonged to the
			// current-only other chat).
			const bumpNew = scalar(merged, "SELECT id FROM chat_branches WHERE label = 'branch-bump' AND chat_id = ?", chatNew) as string;
			const msgNew = scalar(merged, "SELECT id FROM messages WHERE chat_id = ? AND content = 'shared body B' AND id != ?", chatNew, MSG) as string;
			const varNew = scalar(merged, "SELECT id FROM message_variants WHERE content = 'variant body B' AND id != ?", VAR) as string;
			const assetNew = result.mediaPlan.assets.find((a) => a.fromAssetId === ASSET)?.toAssetId ?? "";
			expect(assetNew).toBeTruthy();
			expect(assetNew).not.toBe(ASSET);
			for (const id of [charNew, personaNew, loreNew, entryNew, scriptNew, presetNew, profNew, imgprofNew, chatNew, branchNew, msgNew, varNew]) {
				expect(id).not.toBe("");
			}

			// 1. The typed coauthor links: every root the chat parser accepts
			// rewritten, the skill catalog id and the backup-only character
			// passing through.
			const typedLinks = JSON.parse(scalar(merged, "SELECT coauthor_lorebook_ids_json FROM chats WHERE id = ?", CHAT_TYPED) as string) as { targetType: string; targetId: string }[];
			expect(typedLinks).toContainEqual({ targetType: "character", targetId: charNew });
			expect(typedLinks).toContainEqual({ targetType: "persona", targetId: personaNew });
			expect(typedLinks).toContainEqual({ targetType: "lorebook", targetId: loreNew });
			expect(typedLinks).toContainEqual({ targetType: "script", targetId: scriptNew });
			expect(typedLinks).toContainEqual({ targetType: "skill", targetId: SKILL_ID });
			expect(typedLinks).toContainEqual({ targetType: "character", targetId: CHAR_B_ONLY });
			// 2. The legacy bare lorebook id array: lifted shape, rewritten.
			expect(scalar(merged, "SELECT coauthor_lorebook_ids_json FROM chats WHERE id = ?", CHAT_LEGACY)).toBe(JSON.stringify([loreNew]));
			// 3. Script state: the map KEY follows the re-id'd script.
			const scriptState = JSON.parse(scalar(merged, "SELECT script_state_json FROM chats WHERE id = ?", CHAT_TYPED) as string) as Record<string, unknown>;
			expect(scriptState[scriptNew]).toEqual({ counter: 2 });
			expect(scriptState[SCRIPT]).toBeUndefined();
			// 4. Auto summary + insights config: pinned provider and dice
			// scripts (the unmapped slug passes through).
			expect(scalar(merged, "SELECT auto_summary_config_json FROM chats WHERE id = ?", CHAT_TYPED)).toBe(JSON.stringify({ enabled: true, providerProfileId: profNew }));
			const insights = JSON.parse(scalar(merged, "SELECT insights_config_json FROM chats WHERE id = ?", CHAT_TYPED) as string) as { diceScriptIds: string[]; tracker: { providerProfileId: string } };
			expect(insights.diceScriptIds).toEqual([scriptNew, UNMAPPED_SCRIPT]);
			expect(insights.tracker.providerProfileId).toBe(profNew);
			// 5. The arriving SHARED chat's own JSON (the re-id'd root row):
			// objective provider + the re-id'd cross-family branch, and the
			// scene cache's variant.
			const sharedObjective = JSON.parse(scalar(merged, "SELECT insights_objective_state_json FROM chats WHERE id = ?", chatNew) as string) as { providerProfileId: string; planProjectedFromBranchId: string };
			expect(sharedObjective.providerProfileId).toBe(profNew);
			expect(sharedObjective.planProjectedFromBranchId).toBe(bumpNew);
			expect(scalar(merged, "SELECT insights_current_scene_json FROM chats WHERE id = ?", chatNew)).toBe(JSON.stringify({ variantId: varNew }));
			// 6. The arriving branch's activation state: the entry-id key
			// follows the re-id'd entry.
			const activation = JSON.parse(scalar(merged, "SELECT lore_activation_state_json FROM chat_branches WHERE id = ?", branchNew) as string) as Record<string, unknown>;
			expect(activation[entryNew]).toEqual({ activatedAtTurn: 2 });
			expect(activation[ENTRY]).toBeUndefined();
			// 7. The arriving entry's character filter: the id-bound entry
			// rewritten, the name-only ghost's null untouched.
			expect(scalar(merged, "SELECT character_filter_json FROM lore_entries WHERE id = ?", entryNew)).toBe(
				JSON.stringify([{ id: charNew, name: "Hero" }]),
			);
			// 8. The arriving variant's scene record names its OWN new id.
			expect(scalar(merged, "SELECT scene_tracker_json FROM message_variants WHERE id = ?", varNew)).toBe(JSON.stringify({ variantId: varNew }));
			// 9. The arriving message's attachments: the relocated flat asset
			// AND the re-id'd image-gen profile (regeneration target).
			const messageAttachments = JSON.parse(scalar(merged, "SELECT attachments_json FROM messages WHERE id = ?", msgNew) as string) as { assetId: string; imageGen: { profileId: string } }[];
			expect(messageAttachments[0]?.assetId).toBe(assetNew);
			expect(messageAttachments[0]?.imageGen.profileId).toBe(imgprofNew);
			// 10. The arriving session's seats: pinned provider + live
			// character rewritten.
			const participants = JSON.parse(scalar(merged, "SELECT participants_json FROM experience_sessions WHERE id = ?", SESSION_B) as string) as { providerProfileId: string; characterId: string }[];
			expect(participants[0]?.providerProfileId).toBe(profNew);
			expect(participants[0]?.characterId).toBe(charNew);
			// 11. The arriving thread's context links: character + preset
			// rewritten, the skill catalog id passing through.
			const threadLinks = JSON.parse(scalar(merged, "SELECT context_links_json FROM experience_copilot_threads WHERE id = ?", THREAD_B) as string) as { targetType: string; targetId: string }[];
			expect(threadLinks).toContainEqual({ targetType: "character", targetId: charNew });
			expect(threadLinks).toContainEqual({ targetType: "prompt_preset", targetId: presetNew });
			expect(threadLinks).toContainEqual({ targetType: "skill", targetId: SKILL_ID });
			// 12. The RP frontier: BOTH sides of the selected map follow the
			// re-id'd message and variant.
			expect(scalar(merged, "SELECT rp_frontier_json FROM experience_copilot_threads WHERE id = ?", THREAD_B)).toBe(
				JSON.stringify({ lastPosition: 3, selected: { [msgNew]: varNew } }),
			);
			// 13. The frozen-context events: rp_sync's message records and
			// selection_changed's pair rewritten.
			const rpSync = JSON.parse(scalar(merged, "SELECT payload_json FROM agent_thread_context_events WHERE id = 'evt-rpsync'") as string) as { messages: { id: string; variantId: string }[] };
			expect(rpSync.messages[0]?.id).toBe(msgNew);
			expect(rpSync.messages[0]?.variantId).toBe(varNew);
			const selection = JSON.parse(scalar(merged, "SELECT payload_json FROM agent_thread_context_events WHERE id = 'evt-sel'") as string) as { messageId: string; previous: { variantId: string }; current: { variantId: string } };
			expect(selection.messageId).toBe(msgNew);
			expect(selection.previous.variantId).toBe(varNew);
			expect(selection.current.variantId).toBe(varNew);
			// 14. The copilot message's attachment follows the relocated asset.
			const copilotAttachments = JSON.parse(scalar(merged, "SELECT attachments_json FROM experience_copilot_messages WHERE id = ?", COPMSG_B) as string) as { assetId: string }[];
			expect(copilotAttachments[0]?.assetId).toBe(assetNew);
			// 15. The tts profile's provider_ref pointer (the no-suffix site
			// the BR-8b sweep added to the scalar registry) follows the
			// re-id'd provider profile.
			expect(scalar(merged, "SELECT provider_ref FROM tts_profiles WHERE id = ?", TTS_B)).toBe(profNew);
			// The merge stayed referentially clean.
			expect(merged.query("PRAGMA foreign_key_check").all()).toEqual([]);
		} finally {
			merged.close();
		}
	});

	it("carries a malformed document exactly as it came, counted", async () => {
		const { result, merged } = await runKeepBoth();
		try {
			// The arriving legacy chat's broken auto-summary bytes survive
			// byte-for-byte — never dropped, never replaced.
			expect(scalar(merged, "SELECT auto_summary_config_json FROM chats WHERE id = ?", CHAT_LEGACY)).toBe('{"enabled":');
			// No silent skip: the unparseable document is counted per
			// table.column and nothing else was carried.
			expect(result.skippedJsonDocuments).toEqual({ "chats.auto_summary_config_json": 1 });
		} finally {
			merged.close();
		}
	});

	it("never rewrites a CURRENT row's JSON — the kept entity keeps its references", async () => {
		const { merged } = await runKeepBoth();
		try {
			expect(scalar(merged, "SELECT coauthor_lorebook_ids_json FROM chats WHERE id = ?", CHAT)).toBe(CURRENT_CHAT_JSON.coauthor_lorebook_ids_json);
			expect(scalar(merged, "SELECT script_state_json FROM chats WHERE id = ?", CHAT)).toBe(CURRENT_CHAT_JSON.script_state_json);
			expect(scalar(merged, "SELECT auto_summary_config_json FROM chats WHERE id = ?", CHAT)).toBe(CURRENT_CHAT_JSON.auto_summary_config_json);
			expect(scalar(merged, "SELECT insights_config_json FROM chats WHERE id = ?", CHAT)).toBe(CURRENT_CHAT_JSON.insights_config_json);
			expect(scalar(merged, "SELECT insights_objective_state_json FROM chats WHERE id = ?", CHAT)).toBe(CURRENT_CHAT_JSON.insights_objective_state_json);
			expect(scalar(merged, "SELECT insights_current_scene_json FROM chats WHERE id = ?", CHAT)).toBe(CURRENT_CHAT_JSON.insights_current_scene_json);
			expect(scalar(merged, "SELECT lore_activation_state_json FROM chat_branches WHERE id = ?", BRANCH)).toBe(CURRENT_BRANCH_JSON.lore_activation_state_json);
			expect(scalar(merged, "SELECT character_filter_json FROM lore_entries WHERE id = ?", ENTRY)).toBe(CURRENT_ENTRY_JSON.character_filter_json);
			expect(scalar(merged, "SELECT scene_tracker_json FROM message_variants WHERE id = ?", VAR)).toBe(CURRENT_VARIANT_JSON.scene_tracker_json);
			expect(scalar(merged, "SELECT attachments_json FROM messages WHERE id = ?", MSG)).toBe(CURRENT_MESSAGE_JSON.attachments_json);
		} finally {
			merged.close();
		}
	});

	it("rewrites a «take from backup» root row's JSON after the in-place overwrite", async () => {
		// Under take-backup the conflicting ROOT row is UPDATEd in place (never
		// re-id'd), so its raw backup JSON never passes the insert the
		// keep-both path fixes up through. The replaced family's own ids do
		// NOT re-id (the overwrite's scoped deletion cleared their collisions
		// first) — but the cross-family branch does: its id belongs to the
		// current-only other chat, which the overwrite never touches. The
		// engine's root-row pass must rewrite the overwritten chat's
		// objective state through its unchanged key.
		const destination = join(rootA, `.tmp-merged-json-takeback-${crypto.randomUUID()}.db`);
		const result = await applyMergePolicies({
			currentDbPath: dbPathA,
			backupDbCopyPath: dbPathB,
			destinationPath: destination,
			conflictPolicy: "take-backup",
			secretsIncluded: true,
			tracesIncluded: true,
			assetFileFacts: ASSET_FACTS,
			fileItemFacts: {},
			fileItemCurrentIds: {},
		});
		const merged = new Database(destination, { readonly: true });
		try {
			const bumpNew = scalar(merged, "SELECT id FROM chat_branches WHERE label = 'branch-bump' AND chat_id = ?", CHAT) as string;
			const assetNew = result.mediaPlan.assets.find((a) => a.fromAssetId === ASSET)?.toAssetId ?? "";
			// The root ids are unchanged under take-backup — the roots were
			// updated in place; only the cross-family colliding branch re-id'd.
			expect(bumpNew).not.toBe(BRANCH_BUMP);
			expect(assetNew).not.toBe(ASSET);
			// The overwritten root row's JSON: the re-id'd cross-family branch
			// is followed, the provider id (updated in place — no re-id) kept.
			const objective = JSON.parse(scalar(merged, "SELECT insights_objective_state_json FROM chats WHERE id = ?", CHAT) as string) as { providerProfileId: string; planProjectedFromBranchId: string };
			expect(objective.providerProfileId).toBe(PROF);
			expect(objective.planProjectedFromBranchId).toBe(bumpNew);
			// The family's own ids kept their ids: the scene cache and the
			// variant's record name the variant verbatim (its collision was
			// cleared by the scoped deletion — nothing to rewrite).
			expect(scalar(merged, "SELECT insights_current_scene_json FROM chats WHERE id = ?", CHAT)).toBe(JSON.stringify({ variantId: VAR }));
			expect(scalar(merged, "SELECT scene_tracker_json FROM message_variants WHERE id = ?", VAR)).toBe(JSON.stringify({ variantId: VAR }));
			// The arriving message's attachment follows the relocated asset;
			// the imageGen profile id passes through (no re-id under this
			// policy).
			const messageAttachments = JSON.parse(scalar(merged, "SELECT attachments_json FROM messages WHERE id = ?", MSG) as string) as { assetId: string; imageGen: { profileId: string } }[];
			expect(messageAttachments[0]?.assetId).toBe(assetNew);
			expect(messageAttachments[0]?.imageGen.profileId).toBe(IMGPROF);
			// The malformed document rides this policy's accounting too.
			expect(scalar(merged, "SELECT auto_summary_config_json FROM chats WHERE id = ?", CHAT_LEGACY)).toBe('{"enabled":');
			expect(merged.query("PRAGMA foreign_key_check").all()).toEqual([]);
		} finally {
			merged.close();
		}
	});
});
