/**
 * Backup inventory — the one classification of everything a backup touches.
 *
 * DATA_BACKUP_RESTORE_PLAN BR-2. The backup zips the data dir (minus the
 * exclusion list) plus a `VACUUM INTO` snapshot of the DB, so a new table or
 * folder is carried automatically. What does NOT carry automatically is the
 * knowledge of what each table IS:
 *
 * - `class` — how the table behaves in merge (per-entity content, a singleton
 *   the current install always wins, install-local state that never transfers,
 *   or the traces family behind its checkbox);
 * - root entities — the whole-unit boundaries merge works on, plus the tables
 *   cascade-owned by each root;
 * - reference sites — every column that points at a root's ids (FK, soft
 *   pointer, or polymorphic junction), so `keep both` can re-id an entity and
 *   rewrite the references instead of leaving them dangling;
 * - non-entity id columns — `*_id` columns that deliberately hold external
 *   ids (model slugs, tool-call ids, pinned snapshots, install-local
 *   pairings), each with the reason it is not a reference.
 *
 * The guard (`findBackupInventoryViolations`) runs over freshly migrated DB
 * facts and turns schema growth into a red test: a new table without a class,
 * a new key-like column (`*_id` plus the reference-shaped suffixes and the
 * declared secret columns' own names the guard names) without a site, a
 * non-entity reason, or a secret declaration, a new JSON column without a
 * verdict, a moved secret — nothing silently falls out of backup or merge.
 *
 * Polymorphic junction convention: `*_links` tables carry `target_type` +
 * `target_id`; the site declares the discriminator column and the slug values
 * that resolve to its root. Snapshot-vs-live is the schema's own semantics:
 * columns documented as pinned/self-contained snapshots (dice rolls, experience
 * session source pins) are NON-entity on purpose — they survive source
 * lifecycle changes by design; live soft bindings (dangling-tolerant but
 * current) are sites.
 *
 * JSON paths: ids also sit inside JSON columns; every JSON-storing column of
 * every content/traces table carries a verdict in `backup-json-columns.ts`
 * (BR-8b) — either a declared reference site with its JSON shape (the merge
 * engine rewrites an arriving row's document through it) or a named reason it
 * carries no root-entity id. Recognition follows the `*_json` storage
 * convention over the freshly migrated schema facts, plus the declared
 * non-suffix exceptions — a new JSON column without a verdict is a red test.
 */

import {
	JSON_COLUMN_NAME_EXCEPTIONS,
	JSON_NON_ENTITY_COLUMNS,
	JSON_REFERENCE_SITES,
} from "./backup-json-columns.js";
import { IMAGE_GEN_TARGET_TYPE, REGEX_TARGET_TYPE, TTS_TARGET_TYPE } from "@vibe-tavern/domain";
import { FRESH_INSTALL_SEED_FILENAME } from "../../server/data-directory/fresh-install-seed.js";

// ─── Data-dir exclusion list ─────────────────────────────────────────────────
// Inclusion-by-default: everything under the data dir rides the backup except
// these entries, each with its reason. ONE list; consumers (backup create,
// legacy-zip detection, replace swap) all read it here.

export type DataDirExclusionKind = "exact" | "prefix";

export interface DataDirExclusion {
	readonly entry: string;
	readonly kind: DataDirExclusionKind;
	readonly reason: string;
	/**
	 * How the storage usage report (BR-9, GET /api/storage/usage) lists this
	 * entry. Absent = an ordinary folder/file the report counts in place.
	 * `"cache"` = a re-downloadable cache the report lists SEPARATELY from the
	 * folder bars (its model files would drown the content folders), so the
	 * bars and the cache list never double-count the same bytes. The
	 * classification lives HERE — the one list of what the data dir holds
	 * that is not the install's content — never a second name list in the
	 * usage module.
	 */
	readonly usageKind?: "cache";
}

export const DATA_DIR_EXCLUSIONS: readonly DataDirExclusion[] = [
	{ entry: "vibe-tavern.db", kind: "exact", reason: "live DB — the backup carries its VACUUM INTO snapshot instead" },
	{ entry: "vibe-tavern.db-wal", kind: "exact", reason: "live DB WAL sidecar — superseded by the snapshot" },
	{ entry: "vibe-tavern.db-shm", kind: "exact", reason: "live DB shared-memory sidecar — superseded by the snapshot" },
	{ entry: "backups", kind: "exact", reason: "backup outputs and updater pre-update snapshots — never re-enter a backup" },
	{ entry: "local-provider-auth", kind: "exact", reason: "SIWC OAuth vault — install-local credentials never cross installs (SIWC plan constraint)" },
	{ entry: "mobile-access.json", kind: "exact", reason: "install-local mobile access tokens" },
	{ entry: "manifest.json", kind: "exact", reason: "reserved archive name — the service's own manifest travels here; a user file of this name is skipped and recorded" },
	{ entry: "logs", kind: "exact", reason: "install-local logs" },
	{
		entry: FRESH_INSTALL_SEED_FILENAME,
		kind: "exact",
		reason: "package-only fresh-install seed (DS-3) — the Windows ZIP build ships it under data/; a package marker is not library content",
	},
	{ entry: "kokoro-model-cache", kind: "exact", reason: "re-downloadable TTS model cache", usageKind: "cache" },
	{ entry: "whisper-model-cache", kind: "exact", reason: "re-downloadable STT model cache", usageKind: "cache" },
	{ entry: ".tmp-", kind: "prefix", reason: "temp files mid-write" },
] as const;

// ─── Secret columns ──────────────────────────────────────────────────────────
// Declared once next to the schema knowledge; BR-3 nulls exactly these in the
// snapshot copy when the API-keys checkbox is off. `proxy_profiles.username`
// is identity, not a secret (the wire sends `hasStoredPassword`, never the
// password itself) — it stays in backups. SIWC OAuth tokens never enter
// SQLite at all (vault on disk, excluded above).

export interface SecretColumn {
	readonly table: string;
	readonly column: string;
}

export const SECRET_COLUMNS: readonly SecretColumn[] = [
	{ table: "provider_profiles", column: "api_key" },
	{ table: "tts_profiles", column: "api_key" },
	{ table: "stt_profiles", column: "api_key" },
	{ table: "image_gen_profiles", column: "api_key" },
	{ table: "proxy_profiles", column: "password" },
] as const;

// ─── Table classification ────────────────────────────────────────────────────

export type BackupTableClass = "content" | "singleton" | "local" | "traces";

export const BACKUP_TABLE_CLASSES: Readonly<Record<string, BackupTableClass>> = {
	// content — mergeable per root entity (families listed in ROOT_ENTITIES)
	characters: "content",
	character_versions: "content",
	character_assets: "content",
	experience_prompt_overrides: "content",
	personas: "content",
	lorebooks: "content",
	lore_entries: "content",
	lorebook_links: "content",
	scripts: "content",
	script_links: "content",
	script_visuals: "content",
	prompt_presets: "content",
	regex_presets: "content",
	regex_links: "content",
	regex_profiles: "content",
	regex_profile_links: "content",
	chats: "content",
	chat_branches: "content",
	messages: "content",
	message_variants: "content",
	message_story_cards: "content",
	story_branch_decks: "content",
	dice_pending_lanes: "content",
	dice_rolls: "content",
	chat_summaries: "content",
	chat_agent_settings: "content",
	chat_generation_jobs: "content",
	experience_sessions: "content",
	experience_steps: "content",
	experience_effects: "content",
	experience_attachments: "content",
	experience_context_bundles: "content",
	experience_chat_configs: "content",
	fly_tribunal_memory: "content",
	agent_branch_plans: "content",
	coauthor_modules: "content",
	copilot_profiles: "content",
	experience_copilot_threads: "content",
	experience_copilot_messages: "content",
	agent_thread_context_events: "content",
	experience_visuals: "content",
	builtin_experience_dismissals: "content",
	provider_profiles: "content",
	coauthor_connection_settings: "content",
	provider_model_settings: "content",
	provider_model_favorites: "content",
	provider_quota_settings: "content",
	proxy_profiles: "content",
	tts_profiles: "content",
	tts_profile_links: "content",
	stt_profiles: "content",
	image_gen_profiles: "content",
	image_gen_links: "content",
	image_gen_model_settings: "content",
	image_gen_model_favorites: "content",
	image_prompt_profiles: "content",
	image_prompt_variants: "content",
	sampler_sets: "content",
	image_gen_sampler_sets: "content",
	format_templates: "content",
	ai_instruction_templates: "content",
	service_prompt_profiles: "content",
	agent_plans: "content",
	agent_review_rounds: "content",

	// traces — the prompt-trace family, behind its checkbox
	prompt_traces: "traces",
	prompt_trace_chunks: "traces",
	prompt_trace_chunk_refs: "traces",

	// singleton — settings rows; the current install always wins in merge
	ui_settings: "singleton",
	proxy_settings: "singleton",
	fly_tribunal_settings: "singleton",
	script_safety_settings: "singleton",
	agent_kind_settings: "singleton",
	agent_profile_models: "singleton",
	skill_orders: "singleton",

	// local — install-local state; restored whole by Replace, skipped by merge
	__drizzle_migrations: "local",
	app_data_migrations: "local",
	token_counts: "local",
	cached_models: "local",
	provider_quota_events: "local",
	provider_quota_snapshots: "local",
	openrouter_requests: "local",
	provider_oauth_registrations: "local",
	provider_oauth_links: "local",
	openrouter_cache_pair_observations: "local",
	openrouter_cache_latest_observations: "local",
	openrouter_cache_fingerprint_keys: "local",
	tts_listing_snapshots: "local",
	stt_listing_snapshots: "local",
	image_gen_listing_snapshots: "local",
	image_gen_prompt_caps: "local",
	scene_backfill_runs: "local",
	sidechat_search_documents: "local",
	sidechat_message_search: "local",
	sidechat_message_search_config: "local",
	sidechat_message_search_content: "local",
	sidechat_message_search_data: "local",
	sidechat_message_search_docsize: "local",
	sidechat_message_search_idx: "local",
} as const;

// ─── Reference registry ──────────────────────────────────────────────────────

/** How a column points at a root entity's ids. */
export type ReferenceKind =
	| "fk" // declared FK in the schema
	| "pointer" // soft id with no FK (dangling-tolerant live binding)
	| "polymorphic"; // junction (target_type + target_id) pair

/** Where the referencing row sits relative to the root entity being re-id'd. */
export type ReferenceScope =
	| "internal" // inside the same entity instance's family — rewritten during the entity copy itself
	| "sibling" // same root class, a DIFFERENT row of it — rewritten when that other row is re-id'd
	| "external"; // a different root / singleton / local / traces table — rewritten when this root is re-id'd

export interface ReferenceSite {
	readonly table: string;
	readonly column: string;
	readonly kind: ReferenceKind;
	readonly scope: ReferenceScope;
	/** For `fk` sites whose FK targets an owned table of the root, not the root table itself. */
	readonly via?: string;
	/** For polymorphic sites: the discriminator column. */
	readonly discriminator?: string;
	/** For polymorphic sites: the discriminator values that resolve to this root. */
	readonly targetTypes?: readonly string[];
	/** JSON-column references are NOT declared here: their shapes live in the
	 *  dedicated verdict table (`backup-json-columns.ts`, BR-8b), which the
	 *  guard checks and the merge engine's post-insert pass rewrites through. */
	readonly jsonPath?: string;
	readonly note?: string;
}

export interface RootEntityRule {
	/** The root table itself (id-keyed mergeable entity). */
	readonly root: string;
	readonly class: "content" | "traces";
	/** Tables cascade-owned by the root (die with it, merge with it); the root table is implied. */
	readonly owns: readonly string[];
	/** Columns anywhere that reference this root's ids. */
	readonly sites: readonly ReferenceSite[];
	readonly note?: string;
}

export const ROOT_ENTITIES: readonly RootEntityRule[] = [
	{
		root: "characters",
		class: "content",
		owns: ["character_versions", "character_assets", "experience_prompt_overrides"],
		sites: [
			{ table: "chats", column: "character_id", kind: "fk", scope: "external" },
			{ table: "experience_visuals", column: "character_id", kind: "fk", scope: "external" },
			{ table: "experience_chat_configs", column: "context_source_character_id", kind: "fk", scope: "external" },
			{ table: "experience_context_bundles", column: "source_character_id", kind: "pointer", scope: "external" },
			// Junction literals come from the constants the stores WRITE — never
			// re-spelled here. The closing review's critical finding (CF-1) was
			// exactly a hand-written literal ("prompt_preset") the junction rows
			// never carry: regex junctions write "preset" (REGEX_TARGET_TYPE), so
			// keep-both never matched the arriving rows and their preset links
			// kept pointing at the current install's preset. lorebook/script
			// links have no domain constant — their literals are the stores'
			// inline unions ('character' | 'persona', lorebook-store/script-store).
			{ table: "lorebook_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: ["character"] },
			{ table: "script_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: ["character"] },
			{ table: "tts_profile_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: [TTS_TARGET_TYPE.Character] },
			{ table: "image_gen_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: [IMAGE_GEN_TARGET_TYPE.Character] },
			{ table: "regex_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: [REGEX_TARGET_TYPE.Character] },
			{ table: "regex_profile_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: [REGEX_TARGET_TYPE.Character] },
			{ table: "characters", column: "avatar_source_asset_id", kind: "pointer", scope: "internal", via: "character_assets", note: "gallery row the avatar was set from — same entity's gallery" },
		],
		note: "The character's media folder (data/characters/{id}) and gallery files move with the entity in keep-both.",
	},
	{
		root: "personas",
		class: "content",
		owns: [],
		sites: [
			{ table: "chats", column: "persona_id", kind: "fk", scope: "external" },
			{ table: "experience_visuals", column: "persona_id", kind: "fk", scope: "external" },
			{ table: "experience_chat_configs", column: "context_source_persona_id", kind: "fk", scope: "external" },
			{ table: "experience_context_bundles", column: "source_persona_id", kind: "pointer", scope: "external" },
			{ table: "lorebook_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: ["persona"] },
			{ table: "script_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: ["persona"] },
			{ table: "tts_profile_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: [TTS_TARGET_TYPE.Persona] },
		],
	},
	{
		root: "assets",
		class: "content",
		owns: [],
		sites: [
			{ table: "characters", column: "avatar_asset_id", kind: "pointer", scope: "external", note: "legacy flat asset id (data/assets/{id}.{ext})" },
			{ table: "characters", column: "avatar_full_asset_id", kind: "pointer", scope: "external", note: "legacy flat asset id" },
			{ table: "personas", column: "avatar_asset_id", kind: "pointer", scope: "external", note: "legacy flat asset id" },
			{ table: "personas", column: "avatar_full_asset_id", kind: "pointer", scope: "external", note: "legacy flat asset id" },
		],
		note: "File-store pseudo-root: flat media files under data/assets/, keyed by asset id — no table. Keep-both relocates the referenced files; the guard's table rules do not see this root.",
	},
	{
		root: "lorebooks",
		class: "content",
		owns: ["lore_entries", "lorebook_links"],
		sites: [],
		note: "Lorebook rows live in the database since the storage change (the retired data/lorebooks files were moved under backups/ by the reconcile); a chat-scoped lorebook references its chat via the site on the chats root.",
	},
	{
		root: "scripts",
		class: "content",
		owns: ["script_links", "script_visuals"],
		sites: [
			{ table: "scripts", column: "chat_id", kind: "fk", scope: "external", note: "nullable: chat-scoped script; NULL = global" },
			{ table: "agent_plans", column: "script_id", kind: "pointer", scope: "external", note: "soft link, one plan per saved script" },
			{ table: "experience_copilot_threads", column: "script_id", kind: "pointer", scope: "external", note: "soft link, set on first save" },
			{ table: "experience_chat_configs", column: "script_id", kind: "fk", scope: "external" },
		],
		note: "Script rows live in the database since the storage change (the retired data/scripts files moved under backups/ by the reconcile).",
	},
	{
		root: "prompt_presets",
		class: "content",
		owns: [],
		sites: [
			{ table: "chats", column: "prompt_preset_id", kind: "fk", scope: "external" },
			{ table: "ui_settings", column: "active_prompt_preset_id", kind: "fk", scope: "external", note: "set-null FK from the singleton" },
			{ table: "chat_generation_jobs", column: "prompt_preset_id", kind: "pointer", scope: "external" },
			// The regex junction rows carry "preset" (REGEX_TARGET_TYPE.Preset) —
			// NOT "prompt_preset" (that literal belongs to the copilot
			// context-links JSON vocabulary, a different vocabulary on purpose).
			{ table: "regex_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: [REGEX_TARGET_TYPE.Preset] },
			{ table: "regex_profile_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: [REGEX_TARGET_TYPE.Preset] },
		],
		note: "Preset rows live in the database since the storage change (the retired data/promptPresets files moved under backups/ by the reconcile).",
	},
	{
		root: "regex_presets",
		class: "content",
		owns: ["regex_links"],
		sites: [],
		note: "Standalone rule by default; `profile_id` may group it under a regex profile (SET NULL on profile deletion).",
	},
	{
		root: "regex_profiles",
		class: "content",
		owns: ["regex_profile_links"],
		sites: [
			{ table: "regex_presets", column: "profile_id", kind: "fk", scope: "external", note: "SET NULL — a deleted profile leaves the rule standalone" },
		],
	},
	{
		root: "chats",
		class: "content",
		owns: [
			"chat_branches", "messages", "message_variants", "message_story_cards", "story_branch_decks",
			"dice_pending_lanes", "dice_rolls", "chat_summaries", "chat_agent_settings", "chat_generation_jobs",
			"experience_sessions", "experience_steps", "experience_effects", "experience_attachments",
			"experience_context_bundles", "experience_chat_configs", "fly_tribunal_memory", "agent_branch_plans",
		],
		sites: [
			{ table: "lorebooks", column: "chat_id", kind: "fk", scope: "external", note: "nullable: chat-scoped lorebook; NULL = global" },
			{ table: "experience_visuals", column: "chat_id", kind: "fk", scope: "external", note: "nullable: chat-scoped visual kit" },
			{ table: "scene_backfill_runs", column: "chat_id", kind: "fk", scope: "external", note: "local job-state table; site declared for completeness" },
			{ table: "openrouter_requests", column: "chat_id", kind: "fk", scope: "external" },
			{ table: "openrouter_requests", column: "branch_id", kind: "fk", scope: "external", via: "chat_branches" },
			{ table: "openrouter_cache_latest_observations", column: "chat_id", kind: "fk", scope: "external" },
			{ table: "openrouter_cache_latest_observations", column: "branch_id", kind: "fk", scope: "external", via: "chat_branches" },
			{ table: "experience_copilot_threads", column: "chat_id", kind: "fk", scope: "external", note: "chat-owned threads; script-owned rows keep chat_id NULL" },
			{ table: "experience_copilot_threads", column: "branch_id", kind: "fk", scope: "external", via: "chat_branches", note: "branch the thread runs on" },
			{ table: "agent_review_rounds", column: "chat_id", kind: "fk", scope: "external", note: "chat-owned review rounds (thread XOR chat owner)" },
			{ table: "prompt_traces", column: "chat_id", kind: "fk", scope: "external" },
			{ table: "prompt_traces", column: "branch_id", kind: "fk", scope: "external", via: "chat_branches" },
			{ table: "prompt_traces", column: "message_id", kind: "fk", scope: "external", via: "messages" },
			{ table: "prompt_traces", column: "variant_id", kind: "fk", scope: "external", via: "message_variants" },
			{ table: "experience_chat_configs", column: "context_source_chat_id", kind: "fk", scope: "sibling", note: "may point at a DIFFERENT chat's rows" },
			{ table: "experience_context_bundles", column: "source_chat_id", kind: "pointer", scope: "sibling", note: "another chat as context source" },
			{ table: "chat_branches", column: "parent_branch_id", kind: "pointer", scope: "internal", via: "chat_branches" },
			{ table: "chat_branches", column: "forked_from_message_id", kind: "pointer", scope: "internal", via: "messages" },
			{ table: "chats", column: "active_branch_id", kind: "pointer", scope: "internal", via: "chat_branches" },
			{ table: "experience_attachments", column: "session_id", kind: "pointer", scope: "internal", via: "experience_sessions" },
		],
		note: "Chat content (messages, branches, summaries, scene records) lives in the database since the storage change — the retired data/chatMirrors and data/summaries files moved under backups/ by the reconcile.",
	},
	{
		root: "coauthor_modules",
		class: "content",
		owns: [],
		sites: [
			{ table: "chats", column: "coauthor_module_id", kind: "pointer", scope: "external" },
			{ table: "message_variants", column: "coauthor_module_id", kind: "pointer", scope: "external" },
		],
	},
	{
		root: "copilot_profiles",
		class: "content",
		owns: [],
		sites: [
			{ table: "agent_kind_settings", column: "default_profile_id", kind: "pointer", scope: "external" },
			{ table: "agent_profile_models", column: "profile_id", kind: "pointer", scope: "external" },
			{ table: "chat_agent_settings", column: "profile_id", kind: "pointer", scope: "external" },
			{ table: "scripts", column: "copilot_profile_id", kind: "pointer", scope: "external" },
		],
		note: "Agent profiles per kind (experience, script, sidechat); built-in profile ids never match a row.",
	},
	{
		root: "experience_copilot_threads",
		class: "content",
		owns: ["experience_copilot_messages", "agent_thread_context_events"],
		sites: [
			{ table: "agent_review_rounds", column: "thread_id", kind: "fk", scope: "external" },
			{ table: "sidechat_search_documents", column: "message_id", kind: "fk", scope: "external", via: "experience_copilot_messages", note: "FTS doc rows are local/rebuildable, but the FK site is declared for completeness" },
		],
		note: "Copilot threads are chat-owned (chat_id) or script-owned (script_id) per row; both bindings are sites on their roots.",
	},
	{
		root: "experience_visuals",
		class: "content",
		owns: [],
		sites: [
			{ table: "script_visuals", column: "visual_id", kind: "fk", scope: "external" },
			{ table: "experience_chat_configs", column: "visual_id", kind: "fk", scope: "external" },
			{ table: "scripts", column: "default_visual_id", kind: "pointer", scope: "external" },
		],
	},
	{
		root: "builtin_experience_dismissals",
		class: "content",
		owns: [],
		sites: [],
		note: "Tombstones for deleted built-ins; losing one resurrects the built-in on the destination.",
	},
	{
		root: "provider_profiles",
		class: "content",
		owns: ["coauthor_connection_settings", "provider_model_settings", "provider_model_favorites", "provider_quota_settings"],
		sites: [
			{ table: "openrouter_requests", column: "provider_profile_id", kind: "pointer", scope: "external" },
			{ table: "openrouter_cache_latest_observations", column: "provider_profile_id", kind: "pointer", scope: "external" },
			{ table: "ui_settings", column: "ai_assistant_provider_id", kind: "pointer", scope: "external" },
			{ table: "ui_settings", column: "summary_provider_id", kind: "pointer", scope: "external" },
			{ table: "ui_settings", column: "message_editor_provider_id", kind: "pointer", scope: "external" },
			{ table: "ui_settings", column: "coauthor_provider_id", kind: "pointer", scope: "external" },
			{ table: "ui_settings", column: "coauthor_lore_provider_id", kind: "pointer", scope: "external" },
			{ table: "ui_settings", column: "copilot_provider_id", kind: "pointer", scope: "external" },
			{ table: "agent_kind_settings", column: "provider_profile_id", kind: "pointer", scope: "external" },
			{ table: "agent_profile_models", column: "provider_profile_id", kind: "pointer", scope: "external" },
			{ table: "experience_context_bundles", column: "provider_profile_id", kind: "pointer", scope: "external" },
			{ table: "experience_copilot_threads", column: "last_provider_profile_id", kind: "pointer", scope: "external" },
			{ table: "image_gen_profiles", column: "llm_provider_profile_id", kind: "pointer", scope: "external" },
			{ table: "tts_profiles", column: "provider_ref", kind: "pointer", scope: "external", note: "TE2-16 soft link — the linked provider supplies key + baseUrl at synthesis time; no _id suffix, declared here so keep-both re-ids rewrite it (found by the BR-8b column sweep)" },
			{ table: "cached_models", column: "provider_profile_id", kind: "fk", scope: "external", note: "local cache table — site declared for completeness" },
			{ table: "provider_quota_events", column: "provider_profile_id", kind: "fk", scope: "external", note: "local telemetry" },
			{ table: "provider_quota_snapshots", column: "provider_profile_id", kind: "fk", scope: "external", note: "local telemetry" },
		],
	},
	{
		root: "proxy_profiles",
		class: "content",
		owns: [],
		sites: [
			{ table: "provider_profiles", column: "proxy_id", kind: "fk", scope: "external" },
			{ table: "proxy_settings", column: "default_proxy_id", kind: "fk", scope: "external", note: "from the singleton" },
		],
	},
	{
		root: "tts_profiles",
		class: "content",
		owns: ["tts_profile_links"],
		sites: [
			{ table: "ui_settings", column: "active_voice_message_profile_id", kind: "pointer", scope: "external" },
			{ table: "tts_listing_snapshots", column: "tts_profile_id", kind: "fk", scope: "external", note: "local cache" },
		],
	},
	{
		root: "stt_profiles",
		class: "content",
		owns: [],
		sites: [
			{ table: "ui_settings", column: "active_dictation_profile_id", kind: "pointer", scope: "external" },
			{ table: "stt_listing_snapshots", column: "stt_profile_id", kind: "fk", scope: "external", note: "local cache" },
		],
	},
	{
		root: "image_gen_profiles",
		class: "content",
		owns: ["image_gen_links", "image_gen_model_settings", "image_gen_model_favorites"],
		sites: [
			{ table: "image_gen_listing_snapshots", column: "image_gen_profile_id", kind: "fk", scope: "external", note: "local cache" },
		],
	},
	{
		root: "image_prompt_profiles",
		class: "content",
		owns: [],
		sites: [
			{ table: "ui_settings", column: "active_image_prompt_profile_id", kind: "pointer", scope: "external" },
		],
	},
	{
		root: "image_prompt_variants",
		class: "content",
		owns: [],
		sites: [],
		note: "Global canon-text overrides keyed by (rowKey, family); no profile machinery by design.",
	},
	{
		root: "sampler_sets",
		class: "content",
		owns: [],
		sites: [
			{ table: "provider_profiles", column: "sampler_set_id", kind: "pointer", scope: "external" },
		],
	},
	{
		root: "image_gen_sampler_sets",
		class: "content",
		owns: [],
		sites: [
			{ table: "image_gen_profiles", column: "default_params_set_id", kind: "pointer", scope: "external" },
			{ table: "image_gen_model_settings", column: "sampler_set_id", kind: "pointer", scope: "external" },
		],
	},
	{
		root: "format_templates",
		class: "content",
		owns: [],
		sites: [],
	},
	{
		root: "ai_instruction_templates",
		class: "content",
		owns: [],
		sites: [],
	},
	{
		root: "service_prompt_profiles",
		class: "content",
		owns: [],
		sites: [
			{ table: "ui_settings", column: "active_service_prompt_profile_id", kind: "pointer", scope: "external" },
		],
	},
	{
		root: "agent_plans",
		class: "content",
		owns: [],
		sites: [],
		note: "One plan per saved script (script_id site lives on the scripts root); survives script deletion by design.",
	},
	{
		root: "agent_review_rounds",
		class: "content",
		owns: [],
		sites: [],
		note: "Owner is a copilot thread OR a chat (check constraint); both FKs are sites on their roots.",
	},
	{
		root: "prompt_traces",
		class: "traces",
		owns: ["prompt_trace_chunks", "prompt_trace_chunk_refs"],
		sites: [
			{ table: "prompt_trace_chunk_refs", column: "trace_id", kind: "pointer", scope: "internal", via: "prompt_traces" },
			{ table: "prompt_trace_chunk_refs", column: "chunk_id", kind: "pointer", scope: "internal", via: "prompt_trace_chunks" },
		],
		note: "The traces family behind its checkbox; outgoing chat-family FKs are sites on the chats root.",
	},
] as const;

// ─── Non-entity id columns ───────────────────────────────────────────────────

export interface NonEntityIdColumn {
	readonly table: string;
	readonly column: string;
	readonly reason: string;
}

export const NON_ENTITY_ID_COLUMNS: readonly NonEntityIdColumn[] = [
	{ table: "openrouter_requests", column: "request_id", reason: "server dispatch identity" },
	{ table: "openrouter_requests", column: "generation_id", reason: "external OpenRouter generation identity" },
	{ table: "openrouter_cache_pair_observations", column: "request_id", reason: "the pair id — the later request's dispatch identity" },
	{ table: "openrouter_cache_pair_observations", column: "pool_key", reason: "the pool's own derived key (model+route+tier+kind+bands) — never a reference" },
	{ table: "openrouter_cache_latest_observations", column: "request_id", reason: "the observation's dispatch identity" },
	{ table: "openrouter_cache_latest_observations", column: "last_pair_pool_key", reason: "the branch's carried last-pair pool key (model+route+tier+kind+bands) — never a reference" },
	{ table: "builtin_experience_dismissals", column: "builtin_id", reason: "built-in experience catalog id (code-defined, no table)" },
	{ table: "copilot_profiles", column: "source_builtin_id", reason: "built-in seed provenance (code-defined)" },
	{ table: "dice_rolls", column: "request_id", reason: "snapshot column — deliberately self-contained" },
	{ table: "dice_rolls", column: "actor_id", reason: "snapshot column — deliberately self-contained" },
	{ table: "dice_rolls", column: "script_id", reason: "snapshot column — survives script lifecycle by design (no FK)" },
	{ table: "dice_rolls", column: "check_id", reason: "snapshot column — deliberately self-contained" },
	{ table: "dice_rolls", column: "final_attempt_id", reason: "snapshot column — deliberately self-contained" },
	{ table: "experience_copilot_messages", column: "tool_call_id", reason: "LLM tool-call id" },
	{ table: "experience_copilot_threads", column: "draft_session_id", reason: "pre-save draft session uuid (null once script_id is set)" },
	{ table: "experience_sessions", column: "rules_id", reason: "pinned rules snapshot — survives source lifecycle by design" },
	{ table: "experience_sessions", column: "visual_id", reason: "pinned visual snapshot — survives source lifecycle by design" },
	{ table: "experience_sessions", column: "manifest_id", reason: "pinned manifest discriminator inside the visual snapshot" },
	{ table: "experience_steps", column: "request_id", reason: "host request id" },
	{ table: "experience_context_bundles", column: "model_id", reason: "external model slug" },
	{ table: "image_gen_model_favorites", column: "model_id", reason: "external model slug" },
	{ table: "image_gen_model_settings", column: "model_id", reason: "external model slug" },
	{ table: "image_gen_profiles", column: "preset_id", reason: "vendor preset slug (code-defined catalog)" },
	{ table: "image_gen_profiles", column: "model_id", reason: "external model slug" },
	{ table: "image_gen_profiles", column: "llm_model_id", reason: "external model slug" },
	{ table: "image_gen_prompt_caps", column: "model_id", reason: "external model slug" },
	{ table: "lore_entries", column: "automation_id", reason: "automation registry slug (code-defined)" },
	{ table: "message_variants", column: "model_id", reason: "external model slug" },
	{ table: "message_variants", column: "tool_call_id", reason: "LLM tool-call id" },
	{ table: "message_variants", column: "coauthor_skill_id", reason: "skill directory id (files on disk, catalog id)" },
	{ table: "messages", column: "tool_call_id", reason: "LLM tool-call id" },
	{ table: "provider_model_favorites", column: "model_id", reason: "external model slug" },
	{ table: "provider_model_settings", column: "model_id", reason: "external model slug" },
	{ table: "provider_oauth_links", column: "remote_instance_id", reason: "install-local helper pairing" },
	{ table: "provider_oauth_links", column: "local_account_id", reason: "install-local helper pairing" },
	{ table: "provider_oauth_registrations", column: "client_id", reason: "OAuth client identifier string" },
	{ table: "provider_profiles", column: "oauth_account_id", reason: "install-local SIWC account pairing (vault boundary — never transferred)" },
	{ table: "provider_profiles", column: "oauth_link_id", reason: "install-local SIWC helper pairing (vault boundary — never transferred)" },
	{ table: "provider_quota_events", column: "event_id", reason: "quota event uuid" },
	{ table: "scripts", column: "creation_intent_id", reason: "idempotency key — never canonical content" },
	{ table: "skill_orders", column: "skill_id", reason: "skill directory id (files on disk)" },
	{ table: "tts_profiles", column: "voice_id", reason: "voice catalog id" },
	{ table: "tts_profiles", column: "narrator_voice_id", reason: "voice catalog id" },
	// Key-like columns WITHOUT the `_id` suffix (the guard's key-like sweep,
	// CF-1): the guard treats every `*_ref` / `*_key` / `*_uuid` / `*_guid` /
	// `*_uid` column — and every column bearing a declared secret column's
	// own name (`api_key`, `password`) — like an `*_id` one, so a new
	// reference-shaped or credential-shaped column is declared here, as a
	// site, or in SECRET_COLUMNS on the day it appears — the `provider_ref`
	// precedent was found by a manual sweep, the guard now catches the next
	// one itself.
	{ table: "provider_profiles", column: "api_key", reason: "secret — guarded by SECRET_COLUMNS (BR-3), never a reference" },
	{ table: "tts_profiles", column: "api_key", reason: "secret — guarded by SECRET_COLUMNS (BR-3), never a reference" },
	{ table: "stt_profiles", column: "api_key", reason: "secret — guarded by SECRET_COLUMNS (BR-3), never a reference" },
	{ table: "image_gen_profiles", column: "api_key", reason: "secret — guarded by SECRET_COLUMNS (BR-3), never a reference" },
	{ table: "experience_visuals", column: "stable_key", reason: "the visual kit's own provenance key (unique; nulled on a colliding value by the merge's provenance rule)" },
	{ table: "builtin_experience_dismissals", column: "visual_stable_key", reason: "the built-in visual's catalog key the tombstone names (code-defined)" },
	{ table: "image_prompt_variants", column: "row_key", reason: "the override's own row identity within its (row_key, family) scope — never a reference" },
] as const;


// The guard lives in backup-inventory-guard.ts (extracted when the JSON
// verdict rules pushed this file past the arch-gate cap — the same
// recorded-extraction remedy as the merge engine's statement builders). It
// imports THIS module's registries; there is deliberately no re-export
// cycle — consumers of the guard import it from there directly.
