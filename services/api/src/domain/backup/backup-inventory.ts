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
 * a new `*_id` column without a site or a non-entity reason, a moved secret —
 * nothing silently falls out of backup or merge.
 *
 * Polymorphic junction convention: `*_links` tables carry `target_type` +
 * `target_id`; the site declares the discriminator column and the slug values
 * that resolve to its root. Snapshot-vs-live is the schema's own semantics:
 * columns documented as pinned/self-contained snapshots (dice rolls, experience
 * session source pins) are NON-entity on purpose — they survive source
 * lifecycle changes by design; live soft bindings (dangling-tolerant but
 * current) are sites.
 *
 * JSON paths: ids may also sit inside JSON columns; none are known today, and
 * none are declared speculatively — sites with `jsonPath` are added when the
 * merge analysis (BR-7) proves one exists.
 */

// ─── Data-dir exclusion list ─────────────────────────────────────────────────
// Inclusion-by-default: everything under the data dir rides the backup except
// these entries, each with its reason. ONE list; consumers (backup create,
// legacy-zip detection, replace swap) all read it here.

export type DataDirExclusionKind = "exact" | "prefix";

export interface DataDirExclusion {
	readonly entry: string;
	readonly kind: DataDirExclusionKind;
	readonly reason: string;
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
	{ entry: "kokoro-model-cache", kind: "exact", reason: "re-downloadable TTS model cache" },
	{ entry: "whisper-model-cache", kind: "exact", reason: "re-downloadable STT model cache" },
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
	/** For future JSON-path sites (none proven today — see the header). */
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
			{ table: "lorebook_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: ["character"] },
			{ table: "script_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: ["character"] },
			{ table: "tts_profile_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: ["character"] },
			{ table: "image_gen_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: ["character"] },
			{ table: "regex_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: ["character"] },
			{ table: "regex_profile_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: ["character"] },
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
			{ table: "tts_profile_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: ["persona"] },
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
		note: "Lorebook files (data/lorebooks) move with the entity; a chat-scoped lorebook references its chat via the site on the chats root.",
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
		note: "Script files (data/scripts) move with the entity.",
	},
	{
		root: "prompt_presets",
		class: "content",
		owns: [],
		sites: [
			{ table: "chats", column: "prompt_preset_id", kind: "fk", scope: "external" },
			{ table: "ui_settings", column: "active_prompt_preset_id", kind: "fk", scope: "external", note: "set-null FK from the singleton" },
			{ table: "chat_generation_jobs", column: "prompt_preset_id", kind: "pointer", scope: "external" },
			{ table: "regex_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: ["prompt_preset"] },
			{ table: "regex_profile_links", column: "target_id", kind: "polymorphic", scope: "external", discriminator: "target_type", targetTypes: ["prompt_preset"] },
		],
		note: "Preset files (data/promptPresets) move with the entity.",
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
		note: "Chat mirrors (data/chatMirrors) and summaries files move with the entity.",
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
] as const;

// ─── Guard ───────────────────────────────────────────────────────────────────

export interface SchemaTableFacts {
	readonly table: string;
	readonly columns: readonly string[];
	/** Declared FKs: (column → target table). */
	readonly foreignKeys: readonly { readonly column: string; readonly targetTable: string }[];
}

export interface InventoryViolation {
	readonly rule: string;
	readonly detail: string;
}

const familyOf = new Map<string, string>();
for (const rule of ROOT_ENTITIES) {
	familyOf.set(rule.root, rule.root);
	for (const owned of rule.owns) familyOf.set(owned, rule.root);
}

/** Does this FK site declare a reference that the schema's FK list backs up? */
function fkMatchesSite(
	site: ReferenceSite,
	foreignKeys: readonly { readonly column: string; readonly targetTable: string }[],
	root: string,
): boolean {
	const expected = site.via ?? root;
	return foreignKeys.some((fk) => fk.column === site.column && fk.targetTable === expected);
}

/**
 * Check freshly migrated schema facts against the inventory. Returns every
 * violation; an empty array is the green state. Pure — tests feed synthetic
 * facts to prove each rule fires.
 *
 * `overrides.extraTableClasses` exists so a test can simulate "the next
 * agent classified a new table but forgot its root rule" without mutating
 * the frozen exports; production callers omit it.
 */
export function findBackupInventoryViolations(
	facts: readonly SchemaTableFacts[],
	overrides?: { extraTableClasses?: Readonly<Record<string, BackupTableClass>> },
): readonly InventoryViolation[] {
	const violations: InventoryViolation[] = [];
	const byTable = new Map(facts.map((f) => [f.table, f]));
	const classify = (table: string): BackupTableClass | undefined =>
		overrides?.extraTableClasses?.[table] ?? BACKUP_TABLE_CLASSES[table];

	// 1. every table is classified
	for (const f of facts) {
		if (!classify(f.table)) {
			violations.push({ rule: "unclassified-table", detail: `${f.table} has no backup class` });
		}
	}

	// Index every declared site and non-entity entry for lookup.
	const siteKey = (table: string, column: string) => `${table}.${column}`;
	const declaredSites = new Map<string, ReferenceSite[]>();
	for (const rule of ROOT_ENTITIES) {
		for (const site of rule.sites) {
			const key = siteKey(site.table, site.column);
			const list = declaredSites.get(key) ?? [];
			list.push({ ...site, targetTypes: site.targetTypes });
			declaredSites.set(key, list);
		}
	}
	const nonEntity = new Set(NON_ENTITY_ID_COLUMNS.map((c) => siteKey(c.table, c.column)));

	// 2. every FK-less `*_id` column is a site or explicitly non-entity. FK
	// columns are covered by 2b (declared fk sites must match the schema) and
	// 2c (cross-family FKs must carry a site): an internal-family FK is the
	// ownership edge the merge engine rewrites during the entity copy itself.
	for (const f of facts) {
		const fkColumns = new Set(f.foreignKeys.map((fk) => fk.column));
		for (const column of f.columns) {
			if (!column.endsWith("_id") || fkColumns.has(column)) continue;
			const key = siteKey(f.table, column);
			const sites = declaredSites.get(key);
			if (sites) {
				// 2b. declared `fk` sites must match the schema's actual FK list
				for (const site of sites) {
					if (site.kind === "fk" && !fkColumns.has(site.column)) {
						violations.push({ rule: "fk-site-not-an-fk", detail: `${f.table}.${column} is declared kind "fk" but the schema has no such FK` });
					}
				}
				continue;
			}
			if (nonEntity.has(key)) continue;
			violations.push({
				rule: "id-column-unresolved",
				detail: `${f.table}.${column} is neither a reference site nor a non-entity column`,
			});
		}
	}

	// 2c. every cross-family FK must carry a site (internal-family FKs are the
	// ownership edges the merge engine rewrites during the entity copy).
	for (const f of facts) {
		for (const fk of f.foreignKeys) {
			if (!fk.column.endsWith("_id")) continue;
			const sourceFamily = familyOf.get(f.table);
			const targetFamily = familyOf.get(fk.targetTable) ?? fk.targetTable;
			if (sourceFamily === targetFamily) continue;
			const targetClass = classify(fk.targetTable);
			if (targetClass !== "content" && targetClass !== "traces") continue;
			const key = siteKey(f.table, fk.column);
			if (declaredSites.has(key)) continue;
			violations.push({
				rule: "cross-family-fk-without-site",
				detail: `${f.table}.${fk.column} → ${fk.targetTable} crosses entity families but has no reference site`,
			});
		}
	}

	// 3. content/traces tables belong to exactly one root family
	const ownedCount = new Map<string, number>();
	for (const rule of ROOT_ENTITIES) {
		if (byTable.has(rule.root) && classify(rule.root) !== rule.class) {
			violations.push({ rule: "root-class-mismatch", detail: `${rule.root} is class ${classify(rule.root)} but its root rule says ${rule.class}` });
		}
		for (const owned of rule.owns) {
			ownedCount.set(owned, (ownedCount.get(owned) ?? 0) + 1);
			const cls = classify(owned);
			if (cls !== "content" && cls !== "traces") {
				violations.push({ rule: "owned-table-class", detail: `${owned} is owned by ${rule.root} but classed ${cls ?? "unclassified"}` });
			}
			if (!byTable.has(owned)) {
				violations.push({ rule: "owned-table-missing", detail: `${owned} is owned by ${rule.root} but does not exist in the schema` });
			}
		}
	}
	for (const [table, count] of ownedCount) {
		if (count > 1) violations.push({ rule: "owned-table-ambiguous", detail: `${table} is owned by ${count} roots` });
	}
	const rootTables = new Set(ROOT_ENTITIES.map((r) => r.root));
	for (const f of facts) {
		const cls = classify(f.table);
		if ((cls === "content" || cls === "traces") && !rootTables.has(f.table) && !ownedCount.has(f.table)) {
			violations.push({ rule: "content-table-without-root", detail: `${f.table} is class ${cls} but no root owns or declares it` });
		}
	}
	for (const root of ROOT_ENTITIES) {
		if (root.root !== "assets" && !byTable.has(root.root)) {
			violations.push({ rule: "root-table-missing", detail: `${root.root} does not exist in the schema` });
		}
	}

	// 4. declared sites point at existing tables/columns (fk resolution is
	// cross-checked by 2b/2c; here the column must at least exist)
	for (const [key, sites] of declaredSites) {
		const [table, column] = key.split(".");
		const f = byTable.get(table);
		if (!f) {
			violations.push({ rule: "site-table-missing", detail: `${key} references table ${table}, which does not exist` });
			continue;
		}
		if (!f.columns.includes(column)) {
			violations.push({ rule: "site-column-missing", detail: `${key}: column does not exist` });
		}
		for (const site of sites) {
			if (site.discriminator && !f.columns.includes(site.discriminator)) {
				violations.push({ rule: "site-discriminator-missing", detail: `${key}: discriminator ${site.discriminator} does not exist` });
			}
			if (site.via && !byTable.has(site.via)) {
				violations.push({ rule: "site-via-missing", detail: `${key}: via table ${site.via} does not exist` });
			}
		}
	}
	for (const entry of NON_ENTITY_ID_COLUMNS) {
		const f = byTable.get(entry.table);
		if (!f || !f.columns.includes(entry.column)) {
			violations.push({ rule: "non-entity-column-missing", detail: `${entry.table}.${entry.column} does not exist` });
		}
	}

	// 5. secret columns exist
	for (const secret of SECRET_COLUMNS) {
		const f = byTable.get(secret.table);
		if (!f || !f.columns.includes(secret.column)) {
			violations.push({ rule: "secret-column-missing", detail: `${secret.table}.${secret.column} does not exist` });
		}
	}

	// 6. exclusion entries are sane single-segment relative paths
	violations.push(...findDataDirExclusionViolations(DATA_DIR_EXCLUSIONS));

	return violations;
}

/** Exclusion-list sanity, separable so tests can drive it with a bad entry. */
export function findDataDirExclusionViolations(
	exclusions: readonly DataDirExclusion[],
): readonly InventoryViolation[] {
	return exclusions
		.filter(
				(exclusion) =>
					exclusion.entry.includes("/") ||
					exclusion.entry.includes("\\") ||
					exclusion.entry.includes("..") ||
					/^[a-zA-Z]:/.test(exclusion.entry),
		)
		.map((exclusion) => ({
			rule: "exclusion-entry-unsafe",
			detail: `${exclusion.entry} is not a single relative data-dir segment`,
		}));
}
