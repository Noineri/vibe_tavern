/**
 * BR-8 merge-engine tests (DATA_BACKUP_RESTORE_PLAN wave 5): the three
 * conflict policies over TWO real installs — a "current" fixture and a
 * "backup" fixture, both template-backed store containers with FIXED ids so
 * the two sides can genuinely share and diverge entity ids.
 *
 * The cases the BR-8 acceptance row names, each pinned over the merged copy
 * the engine produces (the live database is only ever read):
 * - keep-current: conflicted entities keep the current content byte-for-byte;
 *   backup-only entities arrive; ui_settings pointers stay put;
 * - take from backup: the entity is replaced WHOLE (current-only family rows
 *   go, backup rows arrive) while the ROOT row is updated, never deleted —
 *   the character's current chats survive (the plan's named cascade danger);
 *   a keys-off backup preserves the current secret column;
 * - keep both: fresh ids for the arriving entity and every colliding
 *   family-row id (shared-history messages re-id, not dropped); every
 *   ARRIVING reference rewritten through the inventory's sites — foreign
 *   keys, FK-less pointers, the polymorphic lorebook link — while the
 *   CURRENT rows' references are never rewritten (the kept entity keeps its
 *   pointers, ui_settings included);
 * - traces follow their checkbox: arriving traces rewrite into the re-id'd
 *   chat family (a backup without traces carries none by construction);
 * - `PRAGMA foreign_key_check` is clean after every policy;
 * - the media plan: insert / overwrite / reid entries for the media-bearing
 *   roots, and the probed flat-asset facts honored (copy, relocate).
 *
 * The backup fixture's client is CLOSED before the engine runs — the engine
 * ATTACHes the file, and a WAL file without its committed WAL sidecar reads
 * stale (the pending-restore tests' fixture discipline).
 */
import { describe, it, expect, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vacuumIntoWithRetry } from "../src/domain/update/update-db-snapshot.js";
import {
	characters,
	characterVersions,
	personas,
	chats,
	chatBranches,
	messages,
	lorebooks,
	loreEntries,
	lorebookLinks,
	promptPresets,
	providerProfiles,
	regexPresets,
	regexLinks,
	regexProfiles,
	regexProfileLinks,
	uiSettings,
	chatGenerationJobs,
	promptTraces,
	agentReviewRounds,
	builtinExperienceDismissals,
	experienceCopilotThreads,
	experienceChatConfigs,
	createStoreContainer,
	type StoreContainer,
} from "@vibe-tavern/db";
import { MERGE_CONFLICT_POLICIES, applyMergePolicies, type AssetFileFact, type MergeApplyResult, type MergeConflictPolicy } from "../src/domain/backup/backup-merge-apply.js";
import { DomainError } from "../src/shared/errors.js";

const NOW = "2026-12-11T00:00:00.000Z";

let rootA = "";
let rootB = "";
let dbPathA = "";
let dbPathB = "";
let storesA: StoreContainer;
let storesB: StoreContainer;

/** Shared-history ids: present on BOTH sides, diverged content. */
const CHAR = "char-shared";
const VER = "ver-shared";
const PERSONA = "persona-shared";
const CHAT = "chat-shared";
const BRANCH = "branch-shared";
const MSG_SHARED = "msg-shared";
const LORE = "lore-shared";
const ENTRY = "entry-shared";
const PRESET = "preset-shared";
const PROFILE = "prof-keys";
/** Shared-history regex rule and profile, each linking the shared preset. */
const RX_RULE = "rx-shared";
const RX_PROFILE = "rxprof-shared";
const TRACE = "trace-1";
/** Backup-only entities. */
const CHAR_B_ONLY = "char-b-only";
const CHAT_B_ONLY = "chat-b-only";
const BRANCH_B_ONLY = "branch-b-only";
const MSG_B_ONLY = "msg-b-only";

async function seedSharedRow(store: StoreContainer, side: "A" | "B"): Promise<void> {
	const db = store.db;
	db.insert(characters)
		.values({ id: CHAR, name: "Shared Hero", description: side === "A" ? "A description" : "B description", avatarAssetId: side === "A" ? null : "asset-1", avatarFullAssetId: side === "A" ? null : "asset-2", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(characterVersions)
		.values({ id: VER, characterId: CHAR, title: side === "A" ? "A version" : "B version", isActive: true, createdAt: NOW })
		.run();
	db.insert(personas)
		.values({ id: PERSONA, name: side === "A" ? "Persona A" : "Persona B", description: "shared persona", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(chats)
		.values({ id: CHAT, characterId: CHAR, personaId: null, activeBranchId: BRANCH, promptPresetId: null, title: "shared chat", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(chatBranches)
		.values({ id: BRANCH, chatId: CHAT, parentBranchId: null, label: BRANCH, createdAt: NOW })
		.run();
	// The shared-history message: SAME id, SAME content on both sides — under
	// keep-both it must be re-id'd (a complete copy), never dropped.
	db.insert(messages)
		.values({ id: MSG_SHARED, chatId: CHAT, branchId: BRANCH, role: "user", authorType: "user", position: 0, content: "shared body", state: "active", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(lorebooks)
		.values({ id: LORE, name: "Shared Lore", description: side === "A" ? "A lore" : "B lore", scopeType: "global", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(loreEntries)
		.values({ id: ENTRY, lorebookId: LORE, content: side === "A" ? "entry text A" : "entry text B", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(lorebookLinks)
		.values({ lorebookId: LORE, targetType: "character", targetId: CHAR })
		.run();
	db.insert(lorebookLinks)
		.values({ lorebookId: LORE, targetType: "persona", targetId: PERSONA })
		.run();
	db.insert(promptPresets)
		.values({ id: PRESET, name: "Shared Preset", systemPrompt: side === "A" ? "A prompt" : "B prompt", createdAt: NOW, updatedAt: NOW })
		.run();
	// A regex rule and a regex profile, both carrying a junction link to the
	// shared prompt preset (`target_type` holds the junction's own literal
	// "preset" — REGEX_TARGET_TYPE.Preset, the value regex-store writes).
	// Under keep-both the rule and the profile re-id with the other shared
	// entities, and their arriving links must follow the preset's fresh id.
	db.insert(regexPresets)
		.values({ id: RX_RULE, name: side === "A" ? "A rule" : "B rule", findRegex: "/x/g", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(regexLinks)
		.values({ regexPresetId: RX_RULE, targetType: "preset", targetId: PRESET })
		.run();
	db.insert(regexProfiles)
		.values({ id: RX_PROFILE, name: side === "A" ? "A profile" : "B profile", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(regexProfileLinks)
		.values({ regexProfileId: RX_PROFILE, targetType: "preset", targetId: PRESET })
		.run();
	db.insert(providerProfiles)
		.values({ id: PROFILE, name: side === "A" ? "Keys A" : "Keys B", providerPreset: "openai-compatible", endpoint: "https://api.example.com/v1", apiKey: side === "A" ? "sk-current-KEY" : "sk-backup-KEY", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(promptTraces)
		.values({ id: TRACE, chatId: CHAT, branchId: BRANCH, messageId: MSG_SHARED, model: side === "A" ? "model-a" : "model-b", presetName: "preset", assembledLayersJson: Buffer.from("{}"), tokenAccountingJson: "{}", latencyMs: 5, createdAt: NOW })
		.run();
}

async function seedInstallA(store: StoreContainer): Promise<void> {
	await seedSharedRow(store, "A");
	const db = store.db;
	db.insert(messages)
		.values({ id: "msg-extra-a", chatId: CHAT, branchId: BRANCH, role: "assistant", authorType: "model", position: 1, content: "extra message only in A", state: "active", createdAt: NOW, updatedAt: NOW })
		.run();
	// (ui_settings carries updated_at only — no created_at column.)
	db.insert(uiSettings)
		.values({ id: "ui-default", activePromptPresetId: PRESET, aiAssistantProviderId: PROFILE, coauthorProviderId: PROFILE, updatedAt: NOW })
		.run();
	db.insert(chatGenerationJobs)
		.values({ id: "job-1", chatId: CHAT, messageId: "msg-extra-a", model: "model-a", promptPresetId: PRESET, enqueuedAt: 0 })
		.run();
}

async function seedInstallB(store: StoreContainer): Promise<void> {
	await seedSharedRow(store, "B");
	const db = store.db;
	db.insert(messages)
		.values({ id: "msg-new-b", chatId: CHAT, branchId: BRANCH, role: "assistant", authorType: "model", position: 1, content: "message only in B", state: "active", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(characters)
		.values({ id: CHAR_B_ONLY, name: "Backup Only", description: "only in B", avatarAssetId: "asset-3", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(chats)
		.values({ id: CHAT_B_ONLY, characterId: CHAR_B_ONLY, personaId: null, activeBranchId: BRANCH_B_ONLY, promptPresetId: null, title: "backup-only chat", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(chatBranches)
		.values({ id: BRANCH_B_ONLY, chatId: CHAT_B_ONLY, parentBranchId: null, label: BRANCH_B_ONLY, createdAt: NOW })
		.run();
	db.insert(messages)
		.values({ id: MSG_B_ONLY, chatId: CHAT_B_ONLY, branchId: BRANCH_B_ONLY, role: "user", authorType: "user", position: 0, content: "backup-only body", state: "active", createdAt: NOW, updatedAt: NOW })
		.run();
}

beforeAll(async () => {
	rootA = await mkdtemp(join(tmpdir(), "vt-merge-apply-a-"));
	rootB = await mkdtemp(join(tmpdir(), "vt-merge-apply-b-"));
	await mkdir(rootA, { recursive: true });
	await mkdir(rootB, { recursive: true });
	dbPathA = join(rootA, "data", "vibe-tavern.db");
	dbPathB = join(rootB, "data", "vibe-tavern.db");
	await mkdir(join(rootA, "data"), { recursive: true });
	await mkdir(join(rootB, "data"), { recursive: true });
	storesA = await createStoreContainer(dbPathA, join(rootA, "data"));
	storesB = await createStoreContainer(dbPathB, join(rootB, "data"));
	await seedInstallA(storesA);
	await seedInstallB(storesB);
	// The engine ATTACHes the backup file — the fixture's client must close
	// first, so the WAL is checkpointed into the file (the hook tests'
	// discipline).
	storesB.db.$client.close();
});

/** The probed file facts the stager would supply: every legacy flat-asset id
 *  the backup's pointer columns carry, probed against both trees. */
const ASSET_FACTS: Readonly<Record<string, AssetFileFact>> = {
	"asset-1": "missing-live",
	"asset-2": "differs",
	"asset-3": "missing-live",
};

/** Run the engine under one policy and open the merged copy for assertions.
 *  `backupDbPath` defaults to the shared backup fixture; a test that needs a
 *  MODIFIED backup side passes its own scratch copy. The file-only content
 *  inputs stay empty — this fixture carries no themes or skills. */
async function runMerge(
	policy: MergeConflictPolicy,
	secretsIncluded: boolean,
	assetFileFacts: Readonly<Record<string, AssetFileFact>> = ASSET_FACTS,
	backupDbPath: string = dbPathB,
): Promise<{ result: MergeApplyResult; merged: Database }> {
	const destination = join(rootA, `.tmp-merged-${policy}-${secretsIncluded ? "keys" : "nokeys"}-${crypto.randomUUID()}.db`);
	const result = await applyMergePolicies({
		currentDbPath: dbPathA,
		backupDbCopyPath: backupDbPath,
		destinationPath: destination,
		conflictPolicy: policy,
		secretsIncluded,
		tracesIncluded: true,
		assetFileFacts,
		fileItemFacts: {},
		fileItemCurrentIds: {},
	});
	const merged = new Database(destination, { readonly: true });
	return { result, merged };
}

const fkViolations = (merged: Database): unknown[] =>
	merged.query("PRAGMA foreign_key_check").all();

// The bind-parameter rest is a UNION OF TUPLES (not a plain array): the
// statement's `get` rest type resolves to `[SQLQueryBindings] |
// SQLQueryBindings[]`, which a plain-array spread does not satisfy.
// The bind-parameter rest is a UNION OF TUPLES (not a plain array): the
// statement's `get` rest type resolves to `[SQLQueryBindings] |
// SQLQueryBindings[]`, which a plain-array spread does not satisfy.
const scalar = (merged: Database, sql: string, ...params: [] | [string] | [string, string]): unknown => {
	const row = merged.query(sql).get(...params) as Record<string, unknown> | null;
	if (row === null) return undefined;
	return row[Object.keys(row)[0] ?? ""];
};

describe("merge engine — keep current", () => {
	it("keeps the conflicted entities' current content and inserts the backup-only entity", async () => {
		const { result, merged } = await runMerge("keep-current", true);
		try {
			// Conflicted entities: current content byte-for-byte.
			expect(scalar(merged, "SELECT description FROM characters WHERE id = ?", CHAR)).toBe("A description");
			expect(scalar(merged, "SELECT title FROM character_versions WHERE id = ?", VER)).toBe("A version");
			expect(scalar(merged, "SELECT content FROM lore_entries WHERE id = ?", ENTRY)).toBe("entry text A");
			expect(scalar(merged, "SELECT system_prompt FROM prompt_presets WHERE id = ?", PRESET)).toBe("A prompt");
			expect(scalar(merged, "SELECT name FROM provider_profiles WHERE id = ?", PROFILE)).toBe("Keys A");
			expect(scalar(merged, "SELECT model FROM prompt_traces WHERE id = ?", TRACE)).toBe("model-a");
			// The conflicted chat keeps its current-only message and gains none.
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?", CHAT)).toBe(2);
			// The backup-only entity arrived with its whole family.
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM characters WHERE id = ?", CHAR_B_ONLY)).toBe(1);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?", CHAT_B_ONLY)).toBe(1);
			// The media plan: only the backup-only character arrives; no
			// character media touched otherwise; its flat asset copies 1:1 (the
			// probe said the live tree lacks it).
			expect(result.mediaPlan.entities).toEqual([
				{ kind: "character", backupId: CHAR_B_ONLY, appliedId: CHAR_B_ONLY, action: "insert", displayName: "Backup Only" },
			]);
			expect(result.mediaPlan.assets).toEqual([{ fromAssetId: "asset-3", toAssetId: "asset-3" }]);
			expect(fkViolations(merged)).toEqual([]);
		} finally {
			merged.close();
		}
	});

	it("never touches the singleton's pointers or the current rows' references", async () => {
		const { merged } = await runMerge("keep-current", true);
		try {
			expect(scalar(merged, "SELECT active_prompt_preset_id FROM ui_settings WHERE id = 'ui-default'")).toBe(PRESET);
			expect(scalar(merged, "SELECT ai_assistant_provider_id FROM ui_settings WHERE id = 'ui-default'")).toBe(PROFILE);
			// The current lorebook link keeps pointing at the current character.
			expect(scalar(merged, "SELECT target_id FROM lorebook_links WHERE lorebook_id = ? AND target_type = 'character'", LORE)).toBe(CHAR);
		} finally {
			merged.close();
		}
	});

	it("skips an arriving entity whose FK points into a family that does not arrive, counted per root table", async () => {
		// The pinned scenario: two installs share a chat that diverged; the
		// backup holds a copilot thread bound to a branch only the backup's
		// version of the chat has, plus a review round bound to that thread.
		// Under keep-current the conflicting chat does not arrive, so its
		// backup-only branch never exists in the merged database — letting the
		// thread arrive would refuse the WHOLE merge at COMMIT with
		// `merge_apply_failed`. A row that describes something the merged
		// install does not have must instead skip (its whole family with it),
		// counted per root table, and the rest of the merge must proceed.
		// (The rows ride the shared backup file from here on: under
		// take-backup and keep-both the chat family they point into arrives,
		// so the later policies' tests merge them cleanly.)
		const rawB = new Database(dbPathB);
		rawB
			.query("INSERT INTO chat_branches (id, chat_id, parent_branch_id, label, created_at) VALUES ('branch-b-extra', ?, NULL, 'branch-b-extra', ?)")
			.run(CHAT, NOW);
		rawB
			.query("INSERT INTO experience_copilot_threads (id, chat_id, branch_id, agent_kind, title, created_at, updated_at) VALUES ('thread-b-1', ?, 'branch-b-extra', 'experience', 'Backup Thread', ?, ?)")
			.run(CHAT, NOW, NOW);
		rawB
			.query("INSERT INTO experience_copilot_messages (id, thread_id, role, content, created_at) VALUES ('copmsg-b-1', 'thread-b-1', 'user', 'thread body', ?)")
			.run(NOW);
		rawB
			.query("INSERT INTO agent_thread_context_events (id, thread_id, kind, created_at) VALUES ('ctx-b-1', 'thread-b-1', 'rp-sync', ?)")
			.run(NOW);
		rawB
			.query("INSERT INTO agent_review_rounds (thread_id, chat_id, envelope_json, updated_at) VALUES ('thread-b-1', NULL, '{}', ?)")
			.run(NOW);
		rawB.close();
		const { result, merged } = await runMerge("keep-current", true);
		try {
			// The merge completed — no whole-merge refusal. The thread family and
			// the round bound to it are absent: they describe rows (the backup's
			// extra branch) the merged install does not have.
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM experience_copilot_threads WHERE id = 'thread-b-1'")).toBe(0);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM experience_copilot_messages WHERE thread_id = 'thread-b-1'")).toBe(0);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM agent_thread_context_events WHERE thread_id = 'thread-b-1'")).toBe(0);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM agent_review_rounds WHERE thread_id = 'thread-b-1'")).toBe(0);
			// The skips are counted per root table: the thread entity (with its
			// family) and, through it, the dependent review round.
			expect(result.skippedEntities).toEqual({ experience_copilot_threads: 1, agent_review_rounds: 1 });
			expect(result.skippedRows).toEqual({});
			// The rest of the merge proceeded untouched: the backup-only character
			// arrived and the conflicted chat kept its current content.
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM characters WHERE id = ?", CHAR_B_ONLY)).toBe(1);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?", CHAT)).toBe(2);
			expect(fkViolations(merged)).toEqual([]);
		} finally {
			merged.close();
		}
	});

	it("traces follow their checkbox: a backup without traces leaves current traces alone", async () => {
		// BR-3's checkbox produces a snapshot whose trace tables are EMPTY; the
		// merge must read that exactly as "no traces in the backup" — no trace
		// arrives, nothing is skipped, and the CURRENT traces stay untouched.
		// (The backup side is a scratch COPY of the shared fixture, stripped —
		// the later policies' tests keep their trace rows.)
		const noTracesPath = join(rootA, `.tmp-backup-notraces-${crypto.randomUUID()}.db`);
		// The consistent-copy core (the backup create side's own seam): a bare
		// file copy would miss the not-yet-checkpointed WAL content — the
		// fixture store's close() does not checkpoint synchronously.
		await vacuumIntoWithRetry(dbPathB, noTracesPath);
		const raw = new Database(noTracesPath);
		raw.exec("DELETE FROM prompt_trace_chunk_refs");
		raw.exec("DELETE FROM prompt_traces");
		raw.exec("DELETE FROM prompt_trace_chunks");
		raw.close();
		try {
			const { result, merged } = await runMerge("keep-current", true, ASSET_FACTS, noTracesPath);
			try {
			// Exactly the current trace row survives, byte-for-byte current.
			expect(scalar(merged, "SELECT model FROM prompt_traces WHERE id = ?", TRACE)).toBe("model-a");
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM prompt_traces")).toBe(1);
			// The empty trace family carried no entities at all: nothing of it
			// arrived and nothing of it skipped. (The shared backup also carries
			// the dangle scenario's rows from an earlier test in this file —
			// their skips are pinned there; this pin is traces-only.)
			expect(result.skippedEntities["prompt_traces"]).toBeUndefined();
			expect(result.skippedRows["prompt_traces"]).toBeUndefined();
			expect(result.skippedRows["prompt_trace_chunks"]).toBeUndefined();
			expect(result.skippedRows["prompt_trace_chunk_refs"]).toBeUndefined();
			expect(fkViolations(merged)).toEqual([]);
			} finally {
				merged.close();
			}
		} finally {
			await rm(noTracesPath, { force: true });
		}
	});
});

describe("merge engine — take from backup", () => {
	it("replaces the conflicted entity whole without deleting its root row", async () => {
		const { result, merged } = await runMerge("take-backup", true);
		try {
			// The character row took the backup's content — by UPDATE, not by a
			// cascade delete: the row is still there, and its CURRENT chat (a
			// foreign family the plan names explicitly) is untouched.
			expect(scalar(merged, "SELECT description FROM characters WHERE id = ?", CHAR)).toBe("B description");
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM chats WHERE id = ?", CHAT)).toBe(1);
			// The chat entity was separately replaced whole: B's messages only.
			const chatMessages = merged.query("SELECT id FROM messages WHERE chat_id = ? ORDER BY id").all(CHAT) as { id: string }[];
			expect(chatMessages.map((m) => m.id).sort()).toEqual([MSG_SHARED, "msg-new-b"].sort());
			// The lorebook took B's entry content, kept its link.
			expect(scalar(merged, "SELECT content FROM lore_entries WHERE id = ?", ENTRY)).toBe("entry text B");
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM lorebook_links WHERE lorebook_id = ?", LORE)).toBe(2);
			// The preset and profile took the backup's content.
			expect(scalar(merged, "SELECT system_prompt FROM prompt_presets WHERE id = ?", PRESET)).toBe("B prompt");
			expect(scalar(merged, "SELECT name FROM provider_profiles WHERE id = ?", PROFILE)).toBe("Keys B");
			// The trace took the backup's model.
			expect(scalar(merged, "SELECT model FROM prompt_traces WHERE id = ?", TRACE)).toBe("model-b");
			// Media plan: overwrites for the conflicted media roots, insert for
			// the backup-only one; the "differs" asset relocates so the
			// overwritten row's pointer follows the backup's bytes.
			const actions = Object.fromEntries(result.mediaPlan.entities.map((e) => [e.backupId, e.action]));
			expect(actions[CHAR]).toBe("overwrite");
			expect(actions[PERSONA]).toBe("overwrite");
			expect(actions[CHAR_B_ONLY]).toBe("insert");
			// The singleton is never merged: ui_settings keeps the current
			// preset/provider bindings (the overwritten preset keeps its id, so
			// they stay valid). The current-only family row of the replaced chat
			// went with it — the scoped delete took the whole replaced entity.
			expect(scalar(merged, "SELECT active_prompt_preset_id FROM ui_settings WHERE id = 'ui-default'")).toBe(PRESET);
			expect(scalar(merged, "SELECT ai_assistant_provider_id FROM ui_settings WHERE id = 'ui-default'")).toBe(PROFILE);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM chat_generation_jobs WHERE id = 'job-1'")).toBe(0);
			// No silent skip — and no phantom skip either (RV-11, the
			// supervisor's live check S-5): each overwritten entity's ROOT row
			// arrived by its in-place UPDATE, so its expected insert refusal
			// is not counted; the family rows of the replaced entities
			// re-inserted cleanly after the scoped delete, so nothing else
			// skips here either.
			expect(result.skippedEntities).toEqual({});
			expect(result.skippedRows).toEqual({});
			expect(fkViolations(merged)).toEqual([]);
		} finally {
			merged.close();
		}
	});

	it("with keys off, the current secret column survives the overwrite", async () => {
		// Simulate BR-3's scrubbed snapshot: the backup's secret column is
		// NULL (the file is closed; a raw connection does the one UPDATE and
		// restores the key afterwards — the later keep-both run asserts the
		// arriving profile carries the backup's key).
		const raw = new Database(dbPathB);
		raw.query("UPDATE provider_profiles SET api_key = NULL WHERE id = ?").run(PROFILE);
		raw.close();
		try {
			const { merged } = await runMerge("take-backup", false);
			try {
				expect(scalar(merged, "SELECT api_key FROM provider_profiles WHERE id = ?", PROFILE)).toBe("sk-current-KEY");
				// Non-secret columns still took the backup's values.
				expect(scalar(merged, "SELECT name FROM provider_profiles WHERE id = ?", PROFILE)).toBe("Keys B");
			} finally {
				merged.close();
			}
		} finally {
			const restore = new Database(dbPathB);
			restore.query("UPDATE provider_profiles SET api_key = 'sk-backup-KEY' WHERE id = ?").run(PROFILE);
			restore.close();
		}
	});
});

describe("merge engine — keep both", () => {
	it("re-ids the arriving entities and their colliding family rows", async () => {
		const { result, merged } = await runMerge("keep-both", true);
		try {
			const entities = Object.fromEntries(result.mediaPlan.entities.map((e) => [e.backupId, e]));
			// Both versions of the character exist; the arriving one carries the
			// backup's content under a fresh id.
			expect(scalar(merged, "SELECT description FROM characters WHERE id = ?", CHAR)).toBe("A description");
			const charEntry = entities[CHAR];
			expect(charEntry?.action).toBe("reid");
			const charNew = charEntry?.appliedId ?? "";
			expect(charNew).not.toBe(CHAR);
			expect(scalar(merged, "SELECT description FROM characters WHERE id = ?", charNew)).toBe("B description");
			// The persona re-id'd likewise.
			const personaNew = entities[PERSONA]?.appliedId ?? "";
			expect(personaNew).not.toBe(PERSONA);
			// The arriving CHAT family (chats carry no media, so the plan has no
			// chat entry — the new id reads from the merged rows): the arriving
			// chat is the one that points at the re-id'd character.
			const chatNew = scalar(merged, "SELECT id FROM chats WHERE character_id = ? AND id != ?", charNew, CHAT) as string;
			expect(chatNew).toBeTruthy();
			expect(chatNew).not.toBe(CHAT);
			// The shared-history message was RE-ID'D (never dropped): the new
			// chat carries both backup messages under distinct ids.
			const newMessages = merged.query("SELECT id, content FROM messages WHERE chat_id = ? ORDER BY content").all(chatNew) as { id: string; content: string }[];
			expect(newMessages.map((m) => m.content).sort()).toEqual(["message only in B", "shared body"]);
			const sharedNew = newMessages.find((m) => m.content === "shared body")?.id ?? "";
			expect(sharedNew).not.toBe(MSG_SHARED);
			// The current chat is untouched: both its messages still there.
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?", CHAT)).toBe(2);
			// The lorebook re-id'd (lorebooks carry no media, so the id reads
			// from the merged rows); its arriving links follow: lorebook FK to
			// L' and BOTH polymorphic targets rewritten (character → new id,
			// persona → new id).
			const loreNew = scalar(merged, "SELECT id FROM lorebooks WHERE description = 'B lore' AND id != ?", LORE) as string;
			expect(loreNew).toBeTruthy();
			const links = merged
				.query("SELECT target_type, target_id FROM lorebook_links WHERE lorebook_id = ?")
				.all(loreNew) as { target_type: string; target_id: string }[];
			expect(links).toContainEqual({ target_type: "character", target_id: charNew });
			expect(links).toContainEqual({ target_type: "persona", target_id: personaNew });
			// The current lorebook's links are NOT rewritten.
			expect(scalar(merged, "SELECT target_id FROM lorebook_links WHERE lorebook_id = ? AND target_type = 'character'", LORE)).toBe(CHAR);
			// The preset re-id'd; the SINGLETON's pointer stays on the current
			// preset, and the current job's FK-less pointer likewise.
			// (presets carry no media either — the id reads from the rows)
			const presetNew = scalar(merged, "SELECT id FROM prompt_presets WHERE system_prompt = 'B prompt' AND id != ?", PRESET) as string;
			expect(presetNew).toBeTruthy();
			expect(scalar(merged, "SELECT active_prompt_preset_id FROM ui_settings WHERE id = 'ui-default'")).toBe(PRESET);
			expect(scalar(merged, "SELECT prompt_preset_id FROM chat_generation_jobs WHERE id = 'job-1'")).toBe(PRESET);
			// The provider profile re-id'd — arriving secret column carries the
			// backup's key (keys on), the current profile keeps its own.
			const profileNew = scalar(merged, "SELECT id FROM provider_profiles WHERE name = 'Keys B' AND id != ?", PROFILE) as string;
			expect(profileNew).toBeTruthy();
			expect(scalar(merged, "SELECT api_key FROM provider_profiles WHERE id = ?", profileNew)).toBe("sk-backup-KEY");
			expect(scalar(merged, "SELECT api_key FROM provider_profiles WHERE id = ?", PROFILE)).toBe("sk-current-KEY");
			// The arriving trace (itself a conflict, so re-id'd) rewrote INTO the
			// re-id'd chat family (chat, branch and the re-id'd shared-history
			// message); the current trace row is untouched under the old chat.
			const traceRows = merged.query("SELECT id, chat_id, branch_id, message_id FROM prompt_traces WHERE chat_id = ?").all(chatNew) as { id: string; chat_id: string; branch_id: string; message_id: string }[];
			expect(traceRows.length).toBe(1);
			const traceRow = traceRows[0];
			expect(traceRow.id).not.toBe(TRACE);
			expect(traceRow?.chat_id).toBe(chatNew);
			expect(traceRow?.message_id).toBe(sharedNew);
			// The current trace row is untouched.
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM prompt_traces WHERE chat_id = ?", CHAT)).toBe(1);
			// Flat assets: missing-live copies keep the id; "differs" relocates
			// and the arriving row's pointer follows the fresh id.
			const assets = Object.fromEntries(result.mediaPlan.assets.map((a) => [a.fromAssetId, a.toAssetId]));
			expect(assets["asset-1"]).toBe("asset-1");
			expect(assets["asset-2"]).not.toBe("asset-2");
			expect(assets["asset-3"]).toBe("asset-3");
			expect(scalar(merged, "SELECT avatar_asset_id FROM characters WHERE id = ?", charNew)).toBe("asset-1");
			expect(scalar(merged, "SELECT avatar_full_asset_id FROM characters WHERE id = ?", charNew)).toBe(assets["asset-2"]);
			// Nothing skipped: every arriving row of this merge inserted (the
			// colliding ones were re-id'd, never dropped) — no silent skip.
			expect(result.skippedRows).toEqual({});
			expect(result.skippedEntities).toEqual({});
			expect(fkViolations(merged)).toEqual([]);
		} finally {
			merged.close();
		}
	});

	// The closing review's critical finding (CF-1): an arriving regex-rule
	// link and regex-profile link to a prompt preset must rewrite onto the
	// preset's fresh id — the junction rows carry the literal "preset"
	// (REGEX_TARGET_TYPE.Preset), and a site that names a literal the rows
	// never carry leaves the arriving link pointing at the CURRENT install's
	// preset. The current rule's link stays untouched.
	it("rewrites an arriving regex link to a prompt preset onto the preset's fresh id", async () => {
		const { result, merged } = await runMerge("keep-both", true);
		try {
			const presetNew = scalar(merged, "SELECT id FROM prompt_presets WHERE system_prompt = 'B prompt' AND id != ?", PRESET) as string;
			expect(presetNew).toBeTruthy();
			const ruleNew = scalar(merged, "SELECT id FROM regex_presets WHERE name = 'B rule' AND id != ?", RX_RULE) as string;
			expect(ruleNew).toBeTruthy();
			expect(ruleNew).not.toBe(RX_RULE);
			const profileNew = scalar(merged, "SELECT id FROM regex_profiles WHERE name = 'B profile' AND id != ?", RX_PROFILE) as string;
			expect(profileNew).toBeTruthy();
			// THE DEFECT: both arriving links must point at the arriving preset
			// copy — never at the current install's preset id.
			expect(
				scalar(merged, "SELECT target_id FROM regex_links WHERE regex_preset_id = ? AND target_type = 'preset'", ruleNew),
			).toBe(presetNew);
			expect(
				scalar(merged, "SELECT target_id FROM regex_profile_links WHERE regex_profile_id = ? AND target_type = 'preset'", profileNew),
			).toBe(presetNew);
			// The current rule's link is never rewritten (only arriving rows are).
			expect(
				scalar(merged, "SELECT target_id FROM regex_links WHERE regex_preset_id = ? AND target_type = 'preset'", RX_RULE),
			).toBe(PRESET);
			expect(
				scalar(merged, "SELECT target_id FROM regex_profile_links WHERE regex_profile_id = ? AND target_type = 'preset'", RX_PROFILE),
			).toBe(PRESET);
			expect(result.skippedRows).toEqual({});
			expect(result.skippedEntities).toEqual({});
			expect(fkViolations(merged)).toEqual([]);
		} finally {
			merged.close();
		}
	});

	it("degrades to keep-current for entities whose key cannot be re-id'd, counted", async () => {
		// Two degradation shapes under keep-both, both counted per table:
		// - a builtin dismissal tombstone exists on both sides with different
		//   content: its key IS the catalog id (the inventory's non-entity
		//   list) and is never re-id'd — a re-id'd tombstone would point at a
		//   built-in no code defines — so the arriving copy skips;
		// - a review round exists on both sides with the SAME key and
		//   different content, bound to a thread that is byte-identical on
		//   both sides: the keyless root's key columns reference nothing that
		//   was re-id'd, so the arriving round's rewritten identity still
		//   collides and the insert's NOT EXISTS skips it.
		// (B's client is closed — raw connections write B's rows.)
		storesA.db
			.insert(builtinExperienceDismissals)
			.values({ builtinId: "builtin-x", visualStableKey: "key-a", dismissedAt: NOW })
			.run();
		storesA.db
			.insert(experienceCopilotThreads)
			.values({ id: "thread-round-host", title: "Round Host", createdAt: NOW, updatedAt: NOW })
			.run();
		storesA.db
			.insert(agentReviewRounds)
			.values({ threadId: "thread-round-host", envelopeJson: "A envelope", updatedAt: NOW })
			.run();
		const rawB = new Database(dbPathB);
		rawB.query("INSERT INTO builtin_experience_dismissals (builtin_id, visual_stable_key, dismissed_at) VALUES ('builtin-x', 'key-b', ?)").run(NOW);
		rawB.query("INSERT INTO experience_copilot_threads (id, chat_id, branch_id, agent_kind, title, created_at, updated_at) VALUES ('thread-round-host', NULL, NULL, NULL, 'Round Host', ?, ?)").run(NOW, NOW);
		rawB.query("INSERT INTO agent_review_rounds (thread_id, chat_id, envelope_json, updated_at) VALUES ('thread-round-host', NULL, 'B envelope', ?)").run(NOW);
		rawB.close();
		const { result, merged } = await runMerge("keep-both", true);
		try {
			// Exactly one row each — the CURRENT one (keep-current degradation).
			const dismissals = merged.query("SELECT visual_stable_key FROM builtin_experience_dismissals").all() as { visual_stable_key: string }[];
			expect(dismissals).toEqual([{ visual_stable_key: "key-a" }]);
			const rounds = merged.query("SELECT envelope_json FROM agent_review_rounds WHERE thread_id = 'thread-round-host'").all() as { envelope_json: string }[];
			expect(rounds).toEqual([{ envelope_json: "A envelope" }]);
			// No silent skip: each degraded arriving row is counted per table.
			expect(result.skippedRows).toEqual({ agent_review_rounds: 1, builtin_experience_dismissals: 1 });
			expect(result.skippedEntities).toEqual({});
			expect(fkViolations(merged)).toEqual([]);
		} finally {
			merged.close();
		}
	});
});

// ─── RV-7: mutually dependent arrivals merge together; every skip counts ─────

/**
 * RV-7 fixtures: an ISOLATED install pair (fresh roots, exact assertions —
 * immune to the shared fixture's cross-test mutations above), built on the
 * real mutual-dependency site: `experience_chat_configs.context_source_chat_id`
 * is a FOREIGN KEY to `chats.id` (the chats root's sibling site) on a table
 * the chats root OWNS — two chats new to the current install, each owning a
 * config row whose source points at the OTHER chat, are a genuine dependency
 * cycle across two arriving entities.
 *
 * The backup-side client is CLOSED before the engine runs (the WAL
 * discipline the shared fixtures use); every variant runs on its own scratch
 * COPY of the backup file (`vacuumIntoWithRetry` + a raw connection), so
 * these tests never mutate the fixture either side — and neither side's
 * shared fixtures above bleed in.
 */
describe("merge engine — mutually dependent arrivals (RV-7)", () => {
	const CYCLES_CHAR = "char-rv7";
	const CHAT_RV7_A = "chat-rv7-a";
	const CHAT_RV7_B = "chat-rv7-b";
	const BRANCH_RV7_A = "branch-rv7-a";
	const BRANCH_RV7_B = "branch-rv7-b";
	const CONFIG_RV7_A = "cfg-rv7-a";
	const CONFIG_RV7_B = "cfg-rv7-b";
	/** A persona row existing in NEITHER install — the genuine missing dependency. */
	const PERSONA_NOWHERE = "persona-rv7-nowhere";

	let cyclesRootA = "";
	let cyclesDbPathA = "";
	let cyclesDbPathB = "";

	async function makeCycleInstall(prefix: string): Promise<{ root: string; dbPath: string }> {
		const root = await mkdtemp(join(tmpdir(), prefix));
		const dbPath = join(root, "data", "vibe-tavern.db");
		await mkdir(join(root, "data"), { recursive: true });
		return { root, dbPath };
	}

	function seedCycleChat(db: StoreContainer["db"], chatId: string, branchId: string): void {
		db.insert(chats)
			.values({ id: chatId, characterId: CYCLES_CHAR, personaId: null, activeBranchId: branchId, promptPresetId: null, title: chatId, createdAt: NOW, updatedAt: NOW })
			.run();
		db.insert(chatBranches)
			.values({ id: branchId, chatId, parentBranchId: null, label: branchId, createdAt: NOW })
			.run();
	}

	function seedCycleConfig(db: StoreContainer["db"], configId: string, chatId: string, sourceChatId: string | null): void {
		db.insert(experienceChatConfigs)
			.values({ id: configId, chatId, enabled: false, contextSourceChatId: sourceChatId, createdAt: NOW, updatedAt: NOW })
			.run();
	}

	beforeAll(async () => {
		const current = await makeCycleInstall("vt-merge-rv7-a-");
		const backup = await makeCycleInstall("vt-merge-rv7-b-");
		cyclesRootA = current.root;
		cyclesDbPathA = current.dbPath;
		cyclesDbPathB = backup.dbPath;
		const storesCurrent = await createStoreContainer(cyclesDbPathA, join(cyclesRootA, "data"));
		const storesBackup = await createStoreContainer(cyclesDbPathB, join(backup.root, "data"));
		// The current install is EMPTY: every backup entity is new, so the
		// per-policy arrival counts are exact.
		storesBackup.db
			.insert(characters)
			.values({ id: CYCLES_CHAR, name: "Cycle Host", description: "cycle host", createdAt: NOW, updatedAt: NOW })
			.run();
		// The mutual pair: chat A's config names chat B as its RP-context
		// source, chat B's config names chat A. (Both chat shells go in before
		// the configs — the source FK is immediate, the pair's edges point at
		// each other.)
		seedCycleChat(storesBackup.db, CHAT_RV7_A, BRANCH_RV7_A);
		seedCycleChat(storesBackup.db, CHAT_RV7_B, BRANCH_RV7_B);
		seedCycleConfig(storesBackup.db, CONFIG_RV7_A, CHAT_RV7_A, CHAT_RV7_B);
		seedCycleConfig(storesBackup.db, CONFIG_RV7_B, CHAT_RV7_B, CHAT_RV7_A);
		storesCurrent.db.$client.close();
		storesBackup.db.$client.close();
	});

	/** A scratch COPY of the cycles backup file, for one test's variant rows. */
	async function cyclesBackupScratch(name: string): Promise<string> {
		const scratch = join(cyclesRootA, `.tmp-rv7-${name}-${crypto.randomUUID()}.db`);
		await vacuumIntoWithRetry(cyclesDbPathB, scratch);
		return scratch;
	}

	async function runCyclesMerge(policy: MergeConflictPolicy, backupDbPath: string): Promise<{ result: MergeApplyResult; merged: Database }> {
		const destination = join(cyclesRootA, `.tmp-merged-rv7-${policy}-${crypto.randomUUID()}.db`);
	const result = await applyMergePolicies({
		currentDbPath: cyclesDbPathA,
		backupDbCopyPath: backupDbPath,
		destinationPath: destination,
		conflictPolicy: policy,
		secretsIncluded: true,
		tracesIncluded: true,
		assetFileFacts: {},
		fileItemFacts: {},
		fileItemCurrentIds: {},
	});
		const merged = new Database(destination, { readonly: true });
		return { result, merged };
	}

	it("merges a mutual pair together under every policy, counted, FK-clean", async () => {
		for (const policy of MERGE_CONFLICT_POLICIES) {
			const { result, merged } = await runCyclesMerge(policy, cyclesDbPathB);
			try {
				// Both chats arrived with their config rows; the mutual pointers
				// survived the rewrite (no collision, so the ids kept their names).
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM chats WHERE id IN (?, ?)", CHAT_RV7_A, CHAT_RV7_B)).toBe(2);
				expect(scalar(merged, "SELECT context_source_chat_id FROM experience_chat_configs WHERE id = ?", CONFIG_RV7_A)).toBe(CHAT_RV7_B);
				expect(scalar(merged, "SELECT context_source_chat_id FROM experience_chat_configs WHERE id = ?", CONFIG_RV7_B)).toBe(CHAT_RV7_A);
				// The pair is counted as inserted (the host character + both chats) —
				// never lost, never skipped, under every policy.
				expect(result.applied.inserted).toBe(3);
				expect(result.skippedEntities).toEqual({});
				expect(fkViolations(merged)).toEqual([]);
			} finally {
				merged.close();
			}
		}
	});

	it("skips and counts a mutual pair when one member also references a row of neither install", async () => {
		// Chat A's config keeps its mutual edge (context_source_chat_id → chat B)
		// AND references a persona that exists in NEITHER install
		// (context_source_persona_id → personas.id). The pair is mutually
		// dependent, so the missing dependency must not hang the pair's decision:
		// A skips, the skip travels the cycle edge into B, both are counted under
		// their root, and the merge is never refused.
		const scratch = await cyclesBackupScratch("missing-dep");
		try {
			const raw = new Database(scratch);
			raw.query("UPDATE experience_chat_configs SET context_source_persona_id = ? WHERE id = ?").run(PERSONA_NOWHERE, CONFIG_RV7_A);
			raw.close();
			const { result, merged } = await runCyclesMerge("keep-current", scratch);
			try {
				// The merge completed — not refused; neither chat arrived.
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM chats WHERE id IN (?, ?)", CHAT_RV7_A, CHAT_RV7_B)).toBe(0);
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM experience_chat_configs WHERE id IN (?, ?)", CONFIG_RV7_A, CONFIG_RV7_B)).toBe(0);
				// Both skipped, counted under their root — no silent loss.
				expect(result.skippedEntities).toEqual({ chats: 2 });
				// The host character still arrived.
				expect(result.applied.inserted).toBe(1);
				expect(fkViolations(merged)).toEqual([]);
			} finally {
				merged.close();
			}
		} finally {
			await rm(scratch, { force: true });
		}
	});

	it("carries the skip through the cycle into a third dependent arrival", async () => {
		const scratch = await cyclesBackupScratch("dependent");
		try {
			const raw = new Database(scratch);
			raw.query("UPDATE experience_chat_configs SET context_source_persona_id = ? WHERE id = ?").run(PERSONA_NOWHERE, CONFIG_RV7_A);
			// A third new chat whose config's RP-context source points at the
			// pair member B: it is not in the cycle, but it depends on it.
			raw.query("INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES ('chat-rv7-c', ?, 'branch-rv7-c', 'chat-rv7-c', ?, ?)").run(CYCLES_CHAR, NOW, NOW);
			raw.query("INSERT INTO chat_branches (id, chat_id, parent_branch_id, label, created_at) VALUES ('branch-rv7-c', 'chat-rv7-c', NULL, 'branch-rv7-c', ?)").run(NOW);
			raw.query("INSERT INTO experience_chat_configs (id, chat_id, context_source_chat_id, created_at, updated_at) VALUES ('cfg-rv7-c', 'chat-rv7-c', ?, ?, ?)").run(CHAT_RV7_B, NOW, NOW);
			raw.close();
			const { result, merged } = await runCyclesMerge("keep-current", scratch);
			try {
				// A skips (missing persona) → B skips (cycle edge) → C skips with
				// the pair member it depends on. All three counted, none written.
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM chats WHERE id = ?", CHAT_RV7_A)).toBe(0);
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM chats WHERE id = ?", CHAT_RV7_B)).toBe(0);
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM chats WHERE id = 'chat-rv7-c'")).toBe(0);
				expect(result.skippedEntities).toEqual({ chats: 3 });
				expect(result.applied.inserted).toBe(1);
				expect(fkViolations(merged)).toEqual([]);
			} finally {
				merged.close();
			}
		} finally {
			await rm(scratch, { force: true });
		}
	});

	it("leaves no arrival undecided on a mixed fixture: written or counted, through the result", async () => {
		const scratch = await cyclesBackupScratch("mixed");
		try {
			const raw = new Database(scratch);
			raw.query("UPDATE experience_chat_configs SET context_source_persona_id = ? WHERE id = ?").run(PERSONA_NOWHERE, CONFIG_RV7_A);
			// The dirty pair gains its dependent third chat C, a second CLEAN
			// mutual pair (X ↔ Y), and a clean standalone chat W.
			raw.query("INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES ('chat-rv7-c', ?, 'branch-rv7-c', 'chat-rv7-c', ?, ?)").run(CYCLES_CHAR, NOW, NOW);
			raw.query("INSERT INTO chat_branches (id, chat_id, parent_branch_id, label, created_at) VALUES ('branch-rv7-c', 'chat-rv7-c', NULL, 'branch-rv7-c', ?)").run(NOW);
			raw.query("INSERT INTO experience_chat_configs (id, chat_id, context_source_chat_id, created_at, updated_at) VALUES ('cfg-rv7-c', 'chat-rv7-c', ?, ?, ?)").run(CHAT_RV7_B, NOW, NOW);
			for (const [chatId, sourceChatId] of [
				["chat-rv7-x", "chat-rv7-y"],
				["chat-rv7-y", "chat-rv7-x"],
				["chat-rv7-w", null],
			] as const) {
				raw.query("INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(chatId, CYCLES_CHAR, `branch-${chatId}`, chatId, NOW, NOW);
				raw.query("INSERT INTO chat_branches (id, chat_id, parent_branch_id, label, created_at) VALUES (?, ?, NULL, ?, ?)").run(`branch-${chatId}`, chatId, `branch-${chatId}`, NOW);
				raw.query("INSERT INTO experience_chat_configs (id, chat_id, context_source_chat_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(`cfg-${chatId}`, chatId, sourceChatId, NOW, NOW);
			}
			raw.close();
			const { result, merged } = await runCyclesMerge("keep-current", scratch);
			try {
				// The clean pair and the standalone arrived; the dirty pair and its
				// dependent skipped and were counted.
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM chats WHERE id IN (?, ?)", "chat-rv7-x", "chat-rv7-y")).toBe(2);
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM chats WHERE id = 'chat-rv7-w'")).toBe(1);
				expect(result.applied.inserted).toBe(4);
				expect(result.skippedEntities).toEqual({ chats: 3 });
				// Every arrival is either written or counted — the result itself
				// accounts for all 7 planted entities (the host character + 6 chats).
				const countedSkips = Object.values(result.skippedEntities).reduce((sum, n) => sum + n, 0);
				expect(result.applied.inserted + result.applied.overwritten + result.applied.keptBoth + countedSkips).toBe(7);
				expect(fkViolations(merged)).toEqual([]);
			} finally {
				merged.close();
			}
		} finally {
			await rm(scratch, { force: true });
		}
	});

	it("removes the exact destination copy when a commit-time failure refuses the merge", async () => {
		// Own install pair: the current install holds chat X; the backup holds
		// the same chat with different content (a «take from backup» conflict —
		// B1 replaces it before the skip pass) plus X's config pointing at a
		// chat that exists in neither install. Take-backup conflicts never
		// skip (a half-applied overwrite is impossible by construction), so the
		// dangling FK rides to COMMIT and the deferred check refuses the merge.
		// The engine must then remove ITS copy — the exact path, sidecars
		// included — and never touch the current install's file.
		const current = await makeCycleInstall("vt-merge-rv7-rba-");
		const backup = await makeCycleInstall("vt-merge-rv7-rbb-");
		const storesCurrent = await createStoreContainer(current.dbPath, join(current.root, "data"));
		const storesBackup = await createStoreContainer(backup.dbPath, join(backup.root, "data"));
		const ROLLBACK_CHAR = "char-rv7-rb";
		const ROLLBACK_CHAT = "chat-rv7-rb";
		const ROLLBACK_BRANCH = "branch-rv7-rb";
		storesCurrent.db
			.insert(characters)
			.values({ id: ROLLBACK_CHAR, name: "Rollback Host", description: "current", createdAt: NOW, updatedAt: NOW })
			.run();
		storesCurrent.db
			.insert(chats)
			.values({ id: ROLLBACK_CHAT, characterId: ROLLBACK_CHAR, activeBranchId: ROLLBACK_BRANCH, title: "current X", createdAt: NOW, updatedAt: NOW })
			.run();
		storesCurrent.db
			.insert(chatBranches)
			.values({ id: ROLLBACK_BRANCH, chatId: ROLLBACK_CHAT, parentBranchId: null, label: ROLLBACK_BRANCH, createdAt: NOW })
			.run();
		storesBackup.db
			.insert(characters)
			.values({ id: ROLLBACK_CHAR, name: "Rollback Host", description: "current", createdAt: NOW, updatedAt: NOW })
			.run();
		storesBackup.db
			.insert(chats)
			.values({ id: ROLLBACK_CHAT, characterId: ROLLBACK_CHAR, activeBranchId: ROLLBACK_BRANCH, title: "backup X", createdAt: NOW, updatedAt: NOW })
			.run();
		storesBackup.db
			.insert(chatBranches)
			.values({ id: ROLLBACK_BRANCH, chatId: ROLLBACK_CHAT, parentBranchId: null, label: ROLLBACK_BRANCH, createdAt: NOW })
			.run();
		// Both clients closed: the engine reads the current file through
		// VACUUM INTO and ATTACHes the backup file — the WAL discipline, and
		// the byte-stable state the "unchanged" assertion pins.
		storesCurrent.db.$client.close();
		storesBackup.db.$client.close();
		// A drizzle client's close() is deferred: its cached statements keep the
		// SQLite handle open until a GC cycle finalizes them, and THAT close
		// checkpoints the WAL into the main file — at a moment the test does not
		// choose (a full-suite run saw it land between the two reads below; a run
		// under a small forced heap reproduces it every time). Settle the current
		// file by hand first, so "byte-identical" compares a settled file and
		// never races the collector.
		const settleCurrent = new Database(current.dbPath);
		settleCurrent.run("PRAGMA wal_checkpoint(TRUNCATE)");
		settleCurrent.close();
		// The poison: X's config row names a chat that exists in NEITHER
		// install. A validated backup is FK-consistent, so no container can
		// insert this row — it is exactly the genuinely-broken backup the
		// module doc names, the one whose missed reference surfaces as a
		// COMMIT failure instead of a skip. A raw connection writes it with
		// FK enforcement off.
		const rawBackup = new Database(backup.dbPath);
		rawBackup.exec("PRAGMA foreign_keys = OFF");
		rawBackup
			.query("INSERT INTO experience_chat_configs (id, chat_id, context_source_chat_id, created_at, updated_at) VALUES ('cfg-rv7-rb', ?, 'chat-rv7-nowhere', ?, ?)")
			.run(ROLLBACK_CHAT, NOW, NOW);
		rawBackup.close();

		const currentBytes = new Uint8Array(await Bun.file(current.dbPath).arrayBuffer());
		const destination = join(cyclesRootA, `.tmp-merged-rv7-rollback-${crypto.randomUUID()}.db`);
		let failure: unknown = null;
		try {
			await applyMergePolicies({
				currentDbPath: current.dbPath,
				backupDbCopyPath: backup.dbPath,
				destinationPath: destination,
				conflictPolicy: "take-backup",
				secretsIncluded: true,
				tracesIncluded: true,
				assetFileFacts: {},
				fileItemFacts: {},
				fileItemCurrentIds: {},
			});
		} catch (error) {
			failure = error;
		}
		// The merge was refused for the commit-time FK violation...
		expect(failure).toBeInstanceOf(DomainError);
		expect((failure as DomainError).kind).toBe("Unprocessable");
		expect((failure as DomainError).details?.reason).toBe("merge_apply_failed");
		// ...the engine's exact destination copy is gone, no sidecars beside it...
		expect(await Bun.file(destination).exists()).toBe(false);
		expect(await Bun.file(`${destination}-wal`).exists()).toBe(false);
		expect(await Bun.file(`${destination}-shm`).exists()).toBe(false);
		// ...and the current install's file is byte-identical, its chat X row
		// still carrying the current title.
		const afterBytes = new Uint8Array(await Bun.file(current.dbPath).arrayBuffer());
		expect(Buffer.from(afterBytes).equals(Buffer.from(currentBytes))).toBe(true);
		const raw = new Database(current.dbPath, { readonly: true });
		expect(scalar(raw, "SELECT title FROM chats WHERE id = ?", ROLLBACK_CHAT)).toBe("current X");
		raw.close();
	});
});
