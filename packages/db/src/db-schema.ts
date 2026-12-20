import type {
  CoauthorTransport,
  GenerationMode,
  PhraseRepPen,
  ProviderAuthKind,
  ProviderProxyMode,
  ProviderQuotaErrorKind,
  ProviderQuotaEvent,
  ProviderQuotaEventKind,
  ProviderQuotaKind,
  ProviderQuotaSnapshot,
  QuotaTransitionState,
  SceneBackfillMode,
  SceneBackfillRunStatus,
  ScriptKind,
  ThinkingMode,
} from '@vibe-tavern/domain';
import { sql } from 'drizzle-orm';
import { CHAT_GENERATION_JOB_STATUSES, PROVIDER_AUTH_KIND } from '@vibe-tavern/domain';
import { sqliteTable, text, integer, real, blob, index, uniqueIndex, primaryKey, check } from 'drizzle-orm/sqlite-core';
import { uiSettingsFeatureColumns, uiSettingsStarPromptColumns } from './schema/ui-settings-columns.js';

// ─── characters ────────────────────────────────────────────────────────────────

export const characters = sqliteTable('characters', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  personalitySummary: text('personality_summary'),
  defaultScenario: text('default_scenario'),
  firstMessage: text('first_message'),
  mesExample: text('mes_example'),
  alternateGreetingsJson: text('alternate_greetings_json').notNull().default('[]'),
  postHistoryInstructions: text('post_history_instructions'),
  creatorNotes: text('creator_notes'),
  characterBookJson: text('character_book_json'),
  depthPrompt: text('depth_prompt'),
  depthPromptDepth: integer('depth_prompt_depth'),
  depthPromptRole: text('depth_prompt_role'),
  extensionsJson: text('extensions_json').notNull().default('{}'),
  systemPrompt: text('system_prompt'),
  tagsJson: text('tags_json').notNull().default('[]'),
  // Unknown extra fields of an imported SillyTavern card — today kept as
  // data/characters/<folder>/original.json and merged back on export (the
  // lossless ST round-trip, session-runtime-import-export). STORAGE_UNIFICATION_PLAN
  // moves that payload into the DB: the reconcile pass fills it from the file,
  // export later reads it from here. Null = not from an ST import / not
  // reconciled yet.
  stOriginalJson: text('st_original_json'),
  avatarAssetId: text('avatar_asset_id'),
  avatarFullAssetId: text('avatar_full_asset_id'),
  avatarCropJson: text('avatar_crop_json'),
  // Folder-resident avatar extension (e.g. "png"). When set, the avatar lives
  // at data/characters/{id}/avatar.{avatarExt} and is served via
  // /api/characters/:id/avatar. Null = legacy avatar pointed at by avatarAssetId
  // (flat asset), or no avatar. See CHARACTER_FOLDER_STORAGE_PLAN.
  avatarExt: text('avatar_ext'),
  // Folder-resident FULL (uncropped) avatar extension. When set, the original
  // lives at data/characters/{id}/avatar-full.{avatarFullExt} and is served via
  // /api/characters/:id/avatar/full (large display slots: top-bar preview,
  // editor). Null = no separate full image; the thumbnail avatar.{avatarExt} is
  // itself uncropped (no crop was made) and serves both sizes. See AVATAR_FULL_PLAN.
  avatarFullExt: text('avatar_full_ext'),
  // When the avatar was set from a gallery image (setAvatarFromGallery), this
  // holds that gallery row's id. It lets the NEXT avatar switch skip salvage —
  // the prior avatar's full bytes already live in the gallery under this id, so
  // salvaging would only create a (cropped) duplicate. Null = avatar came from
  // a direct upload (uploadCharacterAvatar) and is NOT otherwise in the gallery,
  // so the next switch must salvage it or it's lost. See D8 / salvage logic in
  // character-adapter.
  avatarSourceAssetId: text('avatar_source_asset_id'),
  // Media gallery / avatar-appearance prompt injection (MEDIA_GALLERY_BACKEND_PLAN).
  includeGalleryInPrompt: integer('include_gallery_in_prompt', { mode: 'boolean' }).notNull().default(false),
  includeAvatarInPrompt: integer('include_avatar_in_prompt', { mode: 'boolean' }).notNull().default(false),
  avatarDescription: text('avatar_description'),
  mesExampleMode: text('mes_example_mode').notNull().default('always'),
  mesExampleDepth: integer('mes_example_depth').notNull().default(4),
  status: text('status').notNull().default('active'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── character versions ────────────────────────────────────────────────────────
// VTF Phase 3: branchable folder-snapshot variants. Content lives in FILES
// (data/characters/{id}/versions/{versionId}/); the row is meta plus ONE
// content column: `content_json` holds the version's current materialized
// textual document set (profile fields, greetings and their order,
// instructions, extensions) — added by STORAGE_UNIFICATION_PLAN so version
// text can live in the DB; null until the reconcile pass fills it. It is NOT
// revision history — one document per version, always the current one. The
// active version's content is swapped into the character folder root and read
// via CharacterStore.getById(). The single-active invariant (exactly one
// is_active=1 per character) is enforced in VersionStore; a partial unique
// index is intentionally omitted to keep the migration portable.
export const characterVersions = sqliteTable('character_versions', {
  id: text('id').primaryKey(),
  characterId: text('character_id').notNull().references(() => characters.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  isActive: integer('is_active', { mode: 'boolean' }).notNull().default(false),
  // The version's current materialized textual document set (profile fields,
  // greetings + their order, instructions, extensions) — NOT revision history.
  // Null = not yet materialized in the DB (the reconcile pass fills it from
  // the version's own folder document set; stores switch to this column in
  // Wave 3). See STORAGE_UNIFICATION_PLAN.
  contentJson: text('content_json'),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  characterIdIdx: index('idx_character_versions_character_id').on(table.characterId),
}));

// ─── personas ──────────────────────────────────────────────────────────────────

export const personas = sqliteTable('personas', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  pronouns: text('pronouns'),
  // Structured pronoun declensions (custom case only). JSON of PronounForms.
  // Null for presets — the five forms are derived at resolve time from `pronouns` (preset key).
  pronounFormsJson: text('pronoun_forms_json'),
  avatarAssetId: text('avatar_asset_id'),
  avatarFullAssetId: text('avatar_full_asset_id'),
  avatarCropJson: text('avatar_crop_json'),
  // Folder-resident avatar extension; see characters.avatarExt.
  avatarExt: text('avatar_ext'),
  // Folder-resident FULL (uncropped) avatar extension; see characters.avatarFullExt.
  avatarFullExt: text('avatar_full_ext'),
  // Avatar-appearance prompt injection (MEDIA_GALLERY_BACKEND_PLAN).
  includeAvatarInPrompt: integer('include_avatar_in_prompt', { mode: 'boolean' }).notNull().default(false),
  avatarDescription: text('avatar_description'),
  defaultForNewChats: integer('default_for_new_chats').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── character assets (media gallery) ───────────────────────────────────────
// Folder-resident gallery images: data/characters/{characterId}/gallery/{id}.{ext}.
// The row `id` IS the filename leaf; there is no flat assetId. `ext` + `mimeType`
// are stored per row so serve/vision-load read them directly. Cascade-deleted
// with the character (FK) and the folder dies with deleteEntityFolder.
// See MEDIA_GALLERY_BACKEND_PLAN.md.
export const characterAssets = sqliteTable('character_assets', {
  id: text('id').primaryKey(),
  characterId: text('character_id').notNull().references(() => characters.id, { onDelete: 'cascade' }),
  ext: text('ext').notNull(),
  mimeType: text('mime_type').notNull(),
  caption: text('caption').notNull().default(''),
  description: text('description'),
  // D7: per-image prompt inclusion. Default OFF so existing galleries don't
  // suddenly flood prompts — only described rows the user explicitly selects
  // are injected (prompt-assembly-service filters on description && includeInPrompt).
  includeInPrompt: integer('include_in_prompt', { mode: 'boolean' }).notNull().default(false),
  order: integer('order').notNull().default(0),
  createdAt: text('created_at').notNull(),
  // D8: crop geometry (percentages, JSON) carried by a gallery row that was
  // salvaged from a previous character avatar. Null for ordinary gallery
  // images. Enables one-click restore of a prior avatar: "Set as avatar" on
  // such a row pre-fills the crop modal with this geometry, recreating the
  // exact previous crop without re-cropping. The gallery itself always
  // displays the full (uncropped) image — this field is pure metadata and is
  // never applied as a visual crop in the gallery.
  avatarCropJson: text('avatar_crop_json'),
});

// ─── chats ─────────────────────────────────────────────────────────────────────

export const chats = sqliteTable('chats', {
  id: text('id').primaryKey(),
  characterId: text('character_id').notNull().references(() => characters.id, { onDelete: 'cascade' }),
  personaId: text('persona_id').references(() => personas.id, { onDelete: 'set null' }),
  activeBranchId: text('active_branch_id').notNull(),
  promptPresetId: text('prompt_preset_id').references(() => promptPresets.id, { onDelete: 'set null' }),
  // Chat mode: determines how the chat is assembled + which strategy drives it.
  // 'rp' = roleplay (the original/default mode). New modes add a value here +
  // a ChatModeStrategy. Default 'rp' so every pre-mode chat stays RP.
  mode: text('mode').notNull().default('rp'),
  title: text('title').notNull(),
  summary: text('summary').notNull().default(''),
  messageHistoryLimit: integer('message_history_limit').notNull().default(0),
  autoSummaryConfigJson: text('auto_summary_config_json').notNull().default('{"enabled":false,"everyN":20,"useChatModel":true,"excludeSummarized":true}'),
  status: text('status').notNull().default('active'),
  selectedGreetingIndex: integer('selected_greeting_index').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  scriptStateJson: text('script_state_json').notNull().default('{}'),
  // Insights (INSIGHTS_PLAN): per-chat opt-in Objective Tracker + Scene Tracker.
  // Both features OFF by default; zero DOM and zero prompt-layer injection when off.
  // insightsConfigJson holds both features' toggles + per-feature config
  // (injection depth, scene inject-last-N, model pick, prompts).
  insightsConfigJson: text('insights_config_json').notNull().default('{"objectiveEnabled":false,"trackerEnabled":false}'),
  // The objective task tree — frequently updated on completion checks; separate
  // column for update-pattern isolation (like scriptStateJson).
  insightsObjectiveStateJson: text('insights_objective_state_json').notNull().default('{}'),
  // Derived cache of the currently selected variant's Scene state, rebuilt on
  // generate / edit / delete / selection / branch activation / variant deletion
  // / message deletion / schema change (SCENE_TRACKER_PLAN, Wave 3 cache
  // projection). NOT authoritative — the canonical per-variant Scene record
  // lives on message_variants.scene_tracker_json (owned by immutable variant
  // id); this is just the chat-level mirror the prompt assembly injects for the
  // main model, kept current with the active selection. (The obsolete
  // messages.extra.sceneTracker draft this comment used to describe was removed.)
  insightsCurrentSceneJson: text('insights_current_scene_json').notNull().default('{}'),
  // CE-C1: entities the user explicitly pinned to this co-author chat as
  // read-only Level-1 editor context (the right-panel picker) — a typed
  // (character/persona/lorebook/script) + id list. NOT the RP keyword-activation
  // set; the prompt expands each pinned entity's full content into a reference
  // block. Generalizes the CA-13 lorebook-id-only list; the SQL column name is
  // kept (`coauthor_lorebook_ids_json`) so no migration is needed — legacy rows
  // storing a bare `string[]` are lifted to
  // `[{targetType:"lorebook",targetId}]` on read by `parseContextLinks`.
  // New writes persist the typed payload. Folds into coauthor_config_json when
  // CA-16 lands.
  coauthorContextLinksJson: text('coauthor_lorebook_ids_json').notNull().default('[]'),
  coauthorModuleId: text('coauthor_module_id'),
  dynamicPrompt: text('dynamic_prompt').notNull().default(''),
}, (table) => ({
  characterIdIdx: index('idx_chats_character_id').on(table.characterId),
  modeIdx: index('idx_chats_mode').on(table.mode),
}));

// ─── coauthorModules ───────────────────────────────────────────────────────────
// User-created Co-Author modules (CS-24). Seed modules are code-defined in the
// registry (read-only); this table holds only user-authored modules. Merged at
// resolve time: registry concatenates seed defs + rows from here. `basePrompt`
// is inline text (never a file path) so the editor works on one field for both
// built-in and user modules. `openingMessage` is seeded as the chat's first
// assistant turn on chat birth (CS-29).
export const coauthorModules = sqliteTable('coauthor_modules', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  basePrompt: text('base_prompt').notNull(),
  openingMessage: text('opening_message').notNull().default(''),
  skillIdsJson: text('skill_ids_json').notNull().default('[]'),
  toolSetJson: text('tool_set_json').notNull().default('{}'),
  maxSteps: integer('max_steps').notNull().default(5),
  // Manual list order (drag-to-reorder, ML-5). New modules append at the end;
  // the migration backfills existing rows to created_at ASC. Same shape as
  // proxy_profiles / stt_profiles sort_order.
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── copilotProfiles ──────────────────────────────────────────────────────────
// User-created experience-copilot profiles (EXPERIENCE_COPILOT_PROFILES_PLAN,
// CP-2). The built-in "Experience Authoring" profile is a code-defined read-only
// seed (CP-4), never stored here; this table holds only user-authored profiles.
// Mirrors `coauthor_modules` minus `description` and `openingMessage` (the
// copilot is not a chat-mode and does not greet). `basePrompt` is inline text
// (never a file path) so the editor works on one field for both built-in and
// user profiles. `max_steps` was dropped in TAG-4b (the tool-loop is unbounded —
// see COPILOT_TOOL_LOOP_CEILING).
export const copilotProfiles = sqliteTable('copilot_profiles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  basePrompt: text('base_prompt').notNull(),
  // AGENT_SHELL_PLAN AS-3: which agent kind owns this profile ('experience'
  // today; 'script' registers in AS-7). Immutable after create (the store
  // never writes it, the update contract omits it) — a wrong-kind profile is
  // recreated under the right kind, never converted. Default-only migration:
  // existing rows read as 'experience' with unchanged tool sets.
  agentKind: text('agent_kind').notNull().default('experience'),
  // DR-7b: provenance — the built-in seed id this user profile was
  // duplicated from (null = created from scratch, no recorded source).
  // Immutable after create, exactly like `agent_kind` above: the store
  // never writes it and the update contract omits it (a PATCH smuggling it
  // is strict-rejected) — provenance is recorded once at duplication and
  // never re-pointed. A duplicate inherits its source's STARTERS only
  // (owner split ruling 2026-10-27); name/prompt/tools stay its own
  // snapshots. Nullable with NO backfill: existing rows have no recorded
  // source by definition.
  sourceBuiltinId: text('source_builtin_id'),
  // superseded: skills are ungated (EXPERIENCE_COPILOT_PLAN_MODE_PLAN PM-8) —
  // never read or written by the store; kept for legacy rows only.
  skillIdsJson: text('skill_ids_json').notNull().default('[]'),
  toolSetJson: text('tool_set_json').notNull().default('{}'),
  // Manual list order (drag-to-reorder, ML-6), WITHIN one agent kind (the
  // master list is per kind — the plan's ML-6 row). New profiles append at
  // the end of their kind's list; the migration backfills existing rows to
  // created_at ASC per kind. Same shape as proxy_profiles /
  // coauthor_modules sort_order.
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── skillOrders ───────────────────────────────────────────────────────────────
// Per-library manual list order for the FILESYSTEM skill catalog (ML-7). Skills
// are directories on disk (a read-only built-in assets root + a writable user
// root per library) with no DB row of their own, so the stored order lives in
// this dedicated table keyed by (library, skill id): `library` names the skill
// root the modal shows — 'coauthor' for the Co-Author library, the agent-kind
// id for the copilot libraries ('experience' / 'script' / 'sidechat-ooc', the
// same key the per-kind skill routes resolve through the kind registry);
// `skill_id` is the skill's directory name (the catalog id — shadowing is
// resolved BEFORE ordering: the catalog collapses a builtin/user id collision
// to ONE user-won entry, so one id always has one position). The table starts
// EMPTY (nothing to number on migration): a library with no rows serves its
// catalog in the scanner's alphabetical order, and ids the table does not
// know (a freshly imported or new built-in skill) sort after the known ones,
// alphabetically — the plan's merge rule. A reorder replaces the library's
// whole map; rows for ids the catalog no longer lists are inert until that id
// exists again.
export const skillOrders = sqliteTable('skill_orders', {
  library: text('library').notNull(),
  skillId: text('skill_id').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
}, (table) => ({
  // Composite PK: one position per (library, skill id) pair — a duplicate id
  // in one reorder payload is a constraint error that rolls the whole
  // transaction back. The PK index also serves the per-library reads.
  pk: primaryKey({ columns: [table.library, table.skillId] }),
}));

// ─── lorebooks ────────────────────────────────────────────────────────────────

export const lorebooks = sqliteTable('lorebooks', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  scopeType: text('scope_type').notNull(),
  scanDepth: integer('scan_depth').notNull().default(10),
  tokenBudget: integer('token_budget').notNull().default(1000),
  // Null = fixed token-budget mode (use `token_budget`).
  // Non-null (0-100) = percent-of-context mode: cap = round(maxContextTokens * percent/100).
  // Matches SillyTavern's dual Context% / Budget Cap modes. See
  // lorebook-st-parity-audit.md §1.4.
  tokenBudgetPercent: integer('token_budget_percent'),
  // Absolute ceiling for percent mode (ST's world_info_budget_cap, scoped to
  // the book). 0 = no cap. Applies only when token_budget_percent is set —
  // fixed mode is already absolute.
  tokenBudgetCap: integer('token_budget_cap').notNull().default(0),
  recursiveScanning: integer('recursive_scanning').notNull().default(0),
  // Book-level default for entry.useGroupScoring (ST's global
  // world_info_use_group_scoring switch, scoped to the book). Effective
  // per-entry flag: entry.useGroupScoring ?? book.useGroupScoring.
  // See LOREBOOK_GROUP_SCORING_PARITY_REPORT (LG-2).
  useGroupScoring: integer('use_group_scoring').notNull().default(0),
  // Book-level defaults for entry.caseSensitive / entry.matchWholeWords when
  // the entry is set to Inherit (ST resolves per-entry null against its
  // global world-info settings; VT scopes that default to the book).
  caseSensitive: integer('case_sensitive').notNull().default(0),
  matchWholeWords: integer('match_whole_words').notNull().default(0),
  maxRecursionSteps: integer('max_recursion_steps').notNull().default(0),
  includeNames: integer('include_names').notNull().default(1),
  minActivations: integer('min_activations').notNull().default(0),
  minActivationsDepthMax: integer('min_activations_depth_max').notNull().default(0),
  overflowAlert: integer('overflow_alert').notNull().default(0),
  characterStrategy: integer('character_strategy').notNull().default(1),
  sortOrder: integer('sort_order').notNull().default(0),
  chatId: text('chat_id').references(() => chats.id, { onDelete: 'cascade' }),
  enabled: integer('enabled').notNull().default(1),
  extensionsJson: text('extensions_json').notNull().default('{}'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  chatIdIdx: index('idx_lorebooks_chat').on(table.chatId),
  scopeTypeIdx: index('idx_lorebooks_scope').on(table.scopeType),
}));

// ─── loreEntries ──────────────────────────────────────────────────────────────

export const loreEntries = sqliteTable('lore_entries', {
  id: text('id').primaryKey(),
  lorebookId: text('lorebook_id').notNull().references(() => lorebooks.id, { onDelete: 'cascade' }),
  title: text('title').notNull().default(''),
  content: text('content').notNull().default(''),
  keysJson: text('keys_json').notNull().default('[]'),
  secondaryKeysJson: text('secondary_keys_json').notNull().default('[]'),
  logic: text('logic').notNull().default('and_any'),
  position: text('position').notNull().default('in_prompt'),
  depth: integer('depth').notNull().default(4),
  priority: integer('priority').notNull().default(100),
  stickyWindow: integer('sticky_window').notNull().default(0),
  cooldownWindow: integer('cooldown_window').notNull().default(0),
  // Absolute chat-length gate (ST `delay`); replaces the removed VT-only
  // delay_window column (LOREBOOK_ST_PARITY_RESWEEP_2026-09, step 1).
  minChatMessages: integer('min_chat_messages').notNull().default(0),
  constant: integer('constant').notNull().default(0),
  probability: integer('probability').notNull().default(100),
  ignoreBudget: integer('ignore_budget').notNull().default(0),
  role: text('role').notNull().default('system'),
  groupName: text('group_name').notNull().default(''),
  groupWeight: integer('group_weight').notNull().default(100),
  prioritizeInclusion: integer('prioritize_inclusion').notNull().default(0),
  // Tri-state (ST parity): null = inherit the book-level useGroupScoring
  // default, true/false = explicit per-entry override. See
  // LOREBOOK_GROUP_SCORING_PARITY_REPORT (LG-4).
  useGroupScoring: integer('use_group_scoring'),
  excludeRecursion: integer('exclude_recursion').notNull().default(0),
  preventRecursion: integer('prevent_recursion').notNull().default(0),
  delayUntilRecursion: integer('delay_until_recursion').notNull().default(0),
  recursionLevel: integer('recursion_level').notNull().default(0),
  scanDepthOverride: integer('scan_depth_override'),
  // Tri-state (ST parity): null = inherit the book-level caseSensitive /
  // matchWholeWords default, true/false = explicit per-entry override.
  caseSensitive: integer('case_sensitive'),
  matchWholeWords: integer('match_whole_words'),
  characterFilterJson: text('character_filter_json').notNull().default('[]'),
  characterFilterExclude: integer('character_filter_exclude').notNull().default(0),
  triggersJson: text('triggers_json').notNull().default('[]'),
  matchSourcesJson: text('match_sources_json').notNull().default('["chat_messages"]'),
  enabled: integer('enabled').notNull().default(1),
  sortOrder: integer('sort_order').notNull().default(0),
  automationId: text('automation_id').notNull().default(''),
  metadataJson: text('metadata_json').notNull().default('{}'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  lorebookIdIdx: index('idx_lore_entries_lorebook').on(table.lorebookId),
}));

// ─── lorebookLinks ───────────────────────────────────────────────────────────
//
// Many-to-many junction table: a lorebook can be linked to multiple
// characters and personas.  Chat-scoped lorebooks stay 1:1 via the
// `chatId` FK on `lorebooks` — linking a lorebook to another chat is
// semantically meaningless (different conversation).
//
// The legacy FK columns (`characterId`, `personaId`) on `lorebooks`
// are retained as the "primary owner" used by the scope-based UI tabs
// and by import/duplicate flows.
//
// [0107 / LORE_SCRIPT_OWNERS_AS_LINKS step 1] The paragraph above is
// historical: every character/persona owner is now a plain link row — the
// legacy "primary owner" FK columns were copied here (deduped) and dropped.

export const lorebookLinks = sqliteTable('lorebook_links', {
  lorebookId: text('lorebook_id').notNull().references(() => lorebooks.id, { onDelete: 'cascade' }),
  targetType: text('target_type').notNull(),  // 'character' | 'persona'
  targetId: text('target_id').notNull(),
}, (table) => ({
  // Composite PK: one link per (lorebook, target) pair
  pk: primaryKey({ columns: [table.lorebookId, table.targetType, table.targetId] }),
  targetIdx: index('idx_lorebook_links_target').on(table.targetType, table.targetId),
  lorebookIdx: index('idx_lorebook_links_lorebook').on(table.lorebookId),
}));

// ─── scripts ──────────────────────────────────────────────────────────────────────

/** Script provenance (SCRIPT_SAFETY_PLAN): 'in_app' = authored in VT (hand or
 *  copilot, trusted immediately); 'imported' = third-party, trusted only after
 *  the first explicit enable. Every pre-existing row is backfilled to
 *  'in_app' by the column DEFAULT (existing scripts stay trusted). */
export type ScriptOrigin = 'in_app' | 'imported';

export const scripts = sqliteTable('scripts', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  code: text('code').notNull().default(''),
  enabled: integer('enabled').notNull().default(1),
  // Script provenance (SCRIPT_SAFETY_PLAN): DB-only metadata — not written to
  // the canonical file payload. Backfilled to 'in_app' for every existing row
  // by the column DEFAULT, so pre-existing scripts stay trusted after the
  // migration. `origin` never changes after creation.
  origin: text('origin').$type<ScriptOrigin>().notNull().default('in_app'),
  // Trust stamp: when an 'imported' script was first explicitly enabled.
  // Null for 'in_app' scripts (trusted at creation) and for imported scripts
  // that have never been enabled. Stamped exactly once on the first
  // enabled→true transition; never cleared (trust is never revoked).
  firstEnabledAt: text('first_enabled_at'),
  // Runtime contract of this script: 'prompt' (default, the original prompt-script
  // VM) or 'dice' (the dedicated Dice-script VM, Wave B2). Every legacy row and
  // import defaults to 'prompt' so existing prompt scripts are unchanged; the
  // two runtimes are isolated by kind at the store-resolver boundary.
  scriptKind: text('script_kind').$type<ScriptKind>().notNull().default('prompt'),
  // Server-idempotent template/custom creation key (nullable + unique): a create
  // carrying a creationIntentId that already exists returns the existing script
  // instead of duplicating — process-safe against retries/two tabs/restart. NOT
  // canonical content: it is omitted from the file payload and never updatable.
  creationIntentId: text('creation_intent_id').unique(),
  scopeType: text('scope_type').notNull().default('character'),
  sortOrder: integer('sort_order').notNull().default(0),
  chatId: text('chat_id').references(() => chats.id, { onDelete: 'cascade' }),
  // Default visual paired with this experience (interactive scripts only). Set
  // by the creation wizard so the script↔visual pairing persists across chats;
  // ExperienceAssignment auto-applies it while keeping per-chat overrides.
  // Null for non-interactive scripts and pre-existing rows. DB-only metadata:
  // intentionally absent from the file payload/content hash (changing the
  // default visual is not a source revision). Soft link — a plain stored id
  // with NO database FK: deleting the visual leaves a stale id here, which is
  // harmless because ExperienceAssignment only applies the default when the
  // visual still exists in the loaded list (and an ALTER TABLE FK could not
  // carry ON DELETE SET NULL, which would otherwise have blocked visual
  // deletion).
  defaultVisualId: text('default_visual_id'),
  // Optional copilot profile assigned to this experience (EXPERIENCE_COPILOT_PROFILES_PLAN,
  // CP-2). Soft link — a plain stored id with NO database FK (mirrors
  // `coauthor_module_id` / `default_visual_id`): a deleted profile leaves a
  // stale id here, which the resolver falls back to the built-in seed (CP-6).
  // Null = no profile assigned ⇒ behavior identical to the built-in seed.
  copilotProfileId: text('copilot_profile_id'),
  extensionsJson: text('extensions_json').notNull().default('{}'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  chatIdIdx: index('idx_scripts_chat').on(table.chatId),
  scopeTypeIdx: index('idx_scripts_scope').on(table.scopeType),
  scriptKindIdx: index('idx_scripts_kind').on(table.scriptKind),
}));

// ─── scriptLinks ──────────────────────────────────────────────────────────────
//
// Many-to-many junction table mirroring `lorebookLinks`: a script can be
// linked to multiple characters and personas so the same utility script
// activates across scopes without duplication. Chat-scoped scripts stay 1:1
// via the `chatId` FK on `scripts` — linking a script to another chat is
// semantically meaningless (different conversation), identical to lorebooks.
//
// The legacy FK columns (`characterId`, `personaId`) on `scripts` are
// retained as the "primary owner" / home scope used by the scope-based UI
// tabs and by import/duplicate flows. The resolver unions FK ∪ junction
// (consulting BOTH) so an FK-owned script activates even if it was never
// junction-linked — deliberately more consistent than the lorebook resolver,
// which is junction-only for char/persona and relies on every FK-owned row
// having been junction-linked at baseline-migration time.
//
// [0107 / LORE_SCRIPT_OWNERS_AS_LINKS step 1] The paragraph above is
// historical: every owner is now a plain link row — the legacy home FK
// columns were copied here (deduped) and dropped; links are the only source.
export const scriptLinks = sqliteTable('script_links', {
  scriptId: text('script_id').notNull().references(() => scripts.id, { onDelete: 'cascade' }),
  targetType: text('target_type').notNull(),  // 'character' | 'persona'
  targetId: text('target_id').notNull(),
}, (table) => ({
  // Composite PK: one link per (script, target) pair
  pk: primaryKey({ columns: [table.scriptId, table.targetType, table.targetId] }),
  targetIdx: index('idx_script_links_target').on(table.targetType, table.targetId),
  scriptIdx: index('idx_script_links_script').on(table.scriptId),
}));

// ─── scriptVisuals ───────────────────────────────────────────────────────────
//
// Many-to-many junction: an interactive rules script binds a SET of visuals
// ("skins" — e.g. a VK-style messenger skin + a compact skin), one of which is
// its primary (`scripts.default_visual_id` — the one auto-selected when the
// rules are picked). The per-chat visual dropdown narrows to JUST this bound
// set; it is never a flat pick from all visuals. The primary is always a
// member of the bound set (enforced in `ScriptStore.unbindVisual` and restored
// by the migration backfill). Same link-binding principle as `scriptLinks` and
// the lorebook/persona/character binders: bind by reference to a reusable
// resource, not a copy. The cascade FKs mean deleting a script or visual
// removes its junction rows automatically; `scripts.default_visual_id` is a
// soft link (no FK) and may go stale on visual deletion — tolerated by the
// app-level existence guard in ExperienceAssignment.
export const scriptVisuals = sqliteTable('script_visuals', {
  scriptId: text('script_id').notNull().references(() => scripts.id, { onDelete: 'cascade' }),
  visualId: text('visual_id').notNull().references(() => experienceVisuals.id, { onDelete: 'cascade' }),
}, (table) => ({
  // Composite PK: one binding per (script, visual) pair.
  pk: primaryKey({ columns: [table.scriptId, table.visualId] }),
  scriptIdx: index('idx_script_visuals_script').on(table.scriptId),
  visualIdx: index('idx_script_visuals_visual').on(table.visualId),
}));

// ─── scriptSafetySettings ────────────────────────────────────────────────────
// Singleton row (id = 'default') holding the server-side "don't show again"
// flag for imported-script warnings (SCRIPT_SAFETY_PLAN decision 3) — one flag
// for all devices. Mirrors proxySettings' singleton id check.
export const scriptSafetySettings = sqliteTable('script_safety_settings', {
  id: text('id').primaryKey(),
  suppressImportWarnings: integer('suppress_import_warnings').notNull().default(0),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  singletonIdCheck: check('script_safety_settings_singleton_id_check', sql`${table.id} = 'default'`),
}));

// ─── regexPresets / regexLinks ────────────────────────────────────────────────
//
// Named SillyTavern-parity find/replace scripts (ST `RegexScriptData`;
// REGEX_EXTENSION_PLAN, RX-2). Columns map 1:1 onto the `RegexPreset` domain
// interface in packages/domain/src/entities.ts: array fields persist as JSON
// (`trimStringsJson`, `placementJson` — placement codes stay numerically
// ST-parity), ST's ephemerality flags (`markdownOnly`/`promptOnly`) persist as
// their own columns, depth bounds are nullable (null = unlimited).
//
// `regexLinks` is the third instance of the `lorebookLinks`/`scriptLinks`
// junction pattern ({presetId, targetType, targetId}, composite PK, cascade
// FK). Binding targets are characters and prompt presets only — persona is
// excluded by design (a regex preset is content-transforming machinery, not
// persona-scoped knowledge).
export const regexPresets = sqliteTable('regex_presets', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  findRegex: text('find_regex').notNull(),
  replaceString: text('replace_string').notNull().default(''),
  trimStringsJson: text('trim_strings_json').notNull().default('[]'),
  substituteRegex: integer('substitute_regex').notNull().default(0),
  disabled: integer('disabled').notNull().default(0),
  markdownOnly: integer('markdown_only').notNull().default(0),
  promptOnly: integer('prompt_only').notNull().default(0),
  runOnEdit: integer('run_on_edit').notNull().default(1),
  minDepth: integer('min_depth'),
  maxDepth: integer('max_depth'),
  // RegexPlacement[] as JSON; default = [AI_OUTPUT] only.
  placementJson: text('placement_json').notNull().default('[2]'),
  isGlobal: integer('is_global').notNull().default(0),
  sortOrder: integer('sort_order').notNull().default(0),
  // R-13 profile membership: null = standalone rule. FK is ON DELETE SET NULL
  // (profile deletion keeps rules as standalone by default — folder metaphor;
  // the cascade variant is an explicit store-level operation, not the FK).
  profileId: text('profile_id').references(() => regexProfiles.id, { onDelete: 'set null' }),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  globalIdx: index('idx_regex_presets_global').on(table.isGlobal),
  profileIdx: index('idx_regex_presets_profile').on(table.profileId),
}));

/**
 * Regex profiles (R-13): an ordered bundle of regex rules with a single
 * binding + master enable switch (the lorebook analogy). Rows in this table
 * and `regex_presets` participate in ONE flat sort sequence — both tables
 * carry their own `sort_order` and the client (R-13b list) interleaves them
 * by sending explicit sortOrder values; there is deliberately NO combined
 * reorder endpoint (cross-table ordering is orchestrated by the client).
 * `regexProfileLinks` is the fourth instance of the lorebook/script junction
 * pattern; binding targets are characters and prompt presets only.
 */
export const regexProfiles = sqliteTable('regex_profiles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  disabled: integer('disabled').notNull().default(0),
  isGlobal: integer('is_global').notNull().default(0),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  globalIdx: index('idx_regex_profiles_global').on(table.isGlobal),
}));

export const regexLinks = sqliteTable('regex_links', {
  regexPresetId: text('regex_preset_id').notNull().references(() => regexPresets.id, { onDelete: 'cascade' }),
  targetType: text('target_type').notNull(),  // 'character' | 'preset'
  targetId: text('target_id').notNull(),
}, (table) => ({
  // Composite PK: one link per (preset, target) pair
  pk: primaryKey({ columns: [table.regexPresetId, table.targetType, table.targetId] }),
  targetIdx: index('idx_regex_links_target').on(table.targetType, table.targetId),
  presetIdx: index('idx_regex_links_preset').on(table.regexPresetId),
}));

export const regexProfileLinks = sqliteTable('regex_profile_links', {
  regexProfileId: text('regex_profile_id').notNull().references(() => regexProfiles.id, { onDelete: 'cascade' }),
  targetType: text('target_type').notNull(),  // 'character' | 'preset'
  targetId: text('target_id').notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.regexProfileId, table.targetType, table.targetId] }),
  targetIdx: index('idx_regex_profile_links_target').on(table.targetType, table.targetId),
  profileIdx: index('idx_regex_profile_links_profile').on(table.regexProfileId),
}));

// ─── servicePromptProfiles ────────────────────────────────────────────────────
//
// Independent profiles overriding the app's 21 base system prompts
// (SERVICE_PROMPTS_PROFILES_PLAN, SP-2). Overrides persist as JSON
// (partial map field→text, strict-object schema). The seeded row
// id "default" is the live Default profile — self-healed by
// ServicePromptProfileStore.ensureDefault(). No folder/file coupling.
export const servicePromptProfiles = sqliteTable('service_prompt_profiles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  isDefault: integer('is_default').notNull().default(0),
  sortOrder: integer('sort_order').notNull().default(0),
  overrides: text('overrides').notNull().default('{}'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── ttsProfiles / ttsProfileLinks ──────────────────────────────────────
//
// Named TTS voice profiles (TTS_PLAN TS-1; design TTS_DESIGN). Standalone
// entity — NOT providerProfiles, which is LLM-generation-specific. Columns
// map 1:1 onto the `TtsProfile` domain interface: the backend-specific config
// bag persists as JSON (`configJson`) and is validated per-backend by the
// registry contracts (TS-2+), not by the DB. `isDefault` is the voice map's
// [Default Voice] pointer — at most one row, store-maintained.
//
// TE2-16: the secret lives in the typed `api_key` column (same rule as
// providerProfiles.api_key — keys are NEVER stored inside JSON blobs);
// `provider_ref` optionally links a providerProfiles row for server-side
// key + baseUrl resolution. `configJson` carries everything else.
//
// `ttsProfileLinks` is the voice-map junction ({profileId, targetType,
// targetId}, composite PK, cascade FK); targets are characters AND personas
// (the user's own voice) — a deliberately different vocabulary from the
// regex/lorebook junctions, which bind characters and prompt presets.
export const ttsProfiles = sqliteTable('tts_profiles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  backend: text('backend').notNull(),  // TTS_BACKEND slug
  configJson: text('config_json').notNull().default('{}'),
  // TE2-16 typed key columns — the secret left config_json for good:
  // api_key is write-only across the API (hasStoredApiKey on the wire),
  // provider_ref resolves key + baseUrl from providerProfiles at synthesis
  // time. Both nullable: local servers need neither.
  apiKey: text('api_key'),
  providerRef: text('provider_ref'),
  voiceId: text('voice_id').notNull().default(''),
  narratorVoiceId: text('narrator_voice_id'),
  lang: text('lang').notNull().default('en'),
  sortOrder: integer('sort_order').notNull().default(0),
  isDefault: integer('is_default').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  defaultIdx: index('idx_tts_profiles_default').on(table.isDefault),
  backendIdx: index('idx_tts_profiles_backend').on(table.backend),
}));

export const ttsProfileLinks = sqliteTable('tts_profile_links', {
  ttsProfileId: text('tts_profile_id').notNull().references(() => ttsProfiles.id, { onDelete: 'cascade' }),
  targetType: text('target_type').notNull(),  // 'character' | 'persona'
  targetId: text('target_id').notNull(),
  // TS-9a-foundation: 'voice' | 'disabled' (design's disable-per-character);
  // additive column, default keeps pre-existing rows as voice bindings.
  mode: text('mode').notNull().default('voice'),
}, (table) => ({
  // Composite PK: one link per (profile, target) pair.
  pk: primaryKey({ columns: [table.ttsProfileId, table.targetType, table.targetId] }),
  targetIdx: index('idx_tts_profile_links_target').on(table.targetType, table.targetId),
  profileIdx: index('idx_tts_profile_links_profile').on(table.ttsProfileId),
}));

// Last-good listing snapshots of a saved TTS profile
// (IMAGEGEN_CUSTOM_ENDPOINT_FILTER_REPORT step 11b; fork #2 of
// image_gen_listing_snapshots). Every successful live listing for the saved
// profile (the model catalog, the per-model voice envelopes) overwrites its
// row; the profile editor opens on the stored copy instead of listing live.
// `kind` is a TTS_LISTING_SNAPSHOT_KINDS value ('models') or a
// `voices:<modelId>` key; `payloadJson` is the listing as the live route
// returned it. Rows cascade with the profile and are cleared when its
// backend/endpoint changes (another server's lists).
export const ttsListingSnapshots = sqliteTable('tts_listing_snapshots', {
  ttsProfileId: text('tts_profile_id').notNull().references(() => ttsProfiles.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  payloadJson: text('payload_json').notNull(),
  fetchedAt: text('fetched_at').notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.ttsProfileId, table.kind] }),
}));

// ─── sttProfiles ──────────────────────────────────────────────────────
//
// Named speech-to-text profiles (STT_PLAN ST-1; design STT_DESIGN).
// Standalone entity — NOT providerProfiles (LLM-generation-specific), the
// same rule as ttsProfiles. Columns map 1:1 onto the `SttProfile` domain
// interface: the backend-specific config (endpoint/model/language — the
// NON-SECRET union) persists as JSON (`configJson`), validated per-backend by
// the STT backend registry contracts (ST-2+), not by the DB. `isDefault` is
// the fallback profile pointer (mirrors tts_profiles.isDefault — at most one
// row, store-maintained); the two scenario pointers
// (`ui_settings.active_dictation_profile_id` /
// `ui_settings.active_voice_message_profile_id`) are the per-scenario
// selection (may point at the same profile).
//
// ST-1 secret rule (the TE2-16 key rule applied to STT): the API key lives in
// the typed `api_key` column — keys are NEVER stored inside JSON blobs.
// `configJson` carries everything else; writes strip it defensively.
export const sttProfiles = sqliteTable('stt_profiles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  backend: text('backend').notNull(),  // STT_BACKENDS slug
  configJson: text('config_json').notNull().default('{}'),
  // ST-1 typed key column — the secret never enters config_json: api_key is
  // write-only across the API (hasStoredApiKey on the wire). Nullable:
  // in-browser Whisper needs no key at all.
  apiKey: text('api_key'),
  // ST-7 capability seam — v1 pure-ASR backends force it off; audio-
  // understanding backends annotate tone/emotion into the transcript.
  emotionAnnotation: integer('emotion_annotation', { mode: 'boolean' }).notNull().default(false),
  sortOrder: integer('sort_order').notNull().default(0),
  isDefault: integer('is_default').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  defaultIdx: index('idx_stt_profiles_default').on(table.isDefault),
  backendIdx: index('idx_stt_profiles_backend').on(table.backend),
}));

// Last-good listing snapshot of a saved STT profile
// (IMAGEGEN_CUSTOM_ENDPOINT_FILTER_REPORT step 11b; fork #1 of
// image_gen_listing_snapshots). The one kind is the model catalog
// ('models'): every successful live listing for the saved profile overwrites
// the row and the profile editor opens on it instead of listing live.
// `payloadJson` is the listing as the live route returned it. Rows cascade
// with the profile and are cleared when its backend/endpoint changes
// (another server's catalog).
export const sttListingSnapshots = sqliteTable('stt_listing_snapshots', {
  sttProfileId: text('stt_profile_id').notNull().references(() => sttProfiles.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  payloadJson: text('payload_json').notNull(),
  fetchedAt: text('fetched_at').notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.sttProfileId, table.kind] }),
}));

// ─── chatBranches ──────────────────────────────────────────────────────────────

export const chatBranches = sqliteTable('chat_branches', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  parentBranchId: text('parent_branch_id'),
  forkedFromMessageId: text('forked_from_message_id'),
  label: text('label').notNull(),
  loreActivationStateJson: text('lore_activation_state_json').notNull().default('{}'),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  chatIdIdx: index('idx_chat_branches_chat_id').on(table.chatId),
}));

// ─── messages ──────────────────────────────────────────────────────────────────

export const messages = sqliteTable('messages', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  branchId: text('branch_id').notNull().references(() => chatBranches.id, { onDelete: 'cascade' }),
  role: text('role').notNull(),
  authorType: text('author_type').notNull(),
  position: integer('position').notNull(),
  content: text('content').notNull(),
  state: text('state').notNull(),
  attachmentsJson: text('attachments_json'),
  toolCallsJson: text('tool_calls_json'),
  toolCallId: text('tool_call_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  branchPosition: uniqueIndex('idx_messages_branch_position').on(table.branchId, table.position),
}));

// Durable generate-more queue (BR-4e).

export const chatGenerationJobs = sqliteTable('chat_generation_jobs', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  messageId: text('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
  model: text('model').notNull(),
  // Frozen key, not preset ownership: deleting a preset must not delete jobs.
  promptPresetId: text('prompt_preset_id'),
  status: text('status', { enum: CHAT_GENERATION_JOB_STATUSES }).notNull().default('pending'),
  variantIndex: integer('variant_index'),
  error: text('error'),
  enqueuedAt: integer('enqueued_at').notNull(),
}, (table) => ({
  chatStatusEnqueuedIdx: index('idx_chat_generation_jobs_chat_status_enqueued').on(table.chatId, table.status, table.enqueuedAt),
  // Values come only from the fixed domain vocabulary, never user input.
  statusCheck: check('chat_generation_jobs_status', sql`${table.status} IN (${sql.raw(CHAT_GENERATION_JOB_STATUSES.map((status) => `'${status}'`).join(', '))})`),
  variantCheck: check('chat_generation_jobs_variant_index', sql`${table.variantIndex} IS NULL OR ${table.variantIndex} >= 0`),
  enqueuedCheck: check('chat_generation_jobs_enqueued_at', sql`${table.enqueuedAt} >= 0`),
}));

// ─── chatSummaries ─────────────────────────────────────────────────────────────

export const chatSummaries = sqliteTable('chat_summaries', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  branchId: text('branch_id').notNull().references(() => chatBranches.id, { onDelete: 'cascade' }),
  label: text('label').notNull().default(''),
  summarizedFrom: integer('summarized_from').notNull().default(1),
  summarizedTo: integer('summarized_to').notNull().default(0),
  includeInContext: integer('include_in_context').notNull().default(1),
  excludeSummarized: integer('exclude_summarized').notNull().default(1),
  source: text('source').notNull().default('manual'),
  sortOrder: integer('sort_order').notNull().default(0),
  // The summary's body text — its only copy; ChatSummaryStore reads and writes
  // it and touches no file (SU-6/A). The file-era summaries/<id>.md copies were
  // imported here by the reconcile pass and moved under backups/ by the
  // retired-file pass. Null = a legacy row nothing has filled; it reads as ''.
  content: text('content'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  chatBranchIdx: index('idx_chat_summaries_chat_branch').on(table.chatId, table.branchId),
}));

// The two Fly Tribunal tables below stay in the schema on this branch even
// though the feature itself lives on `feat/fly-tribunal` (owner 2026-09-29):
// migrations 0086/0087 are committed and never edited, and dropping the
// definitions would make the next `db:generate` emit a DROP migration. No
// store reads or writes them here.

// ─── flyTribunalSettings ───────────────────────────────────────────────────────
//
// One typed, feature-owned settings row for Fly Tribunal (FLY_TRIBUNAL_PLAN
// FT-4). This deliberately is NOT a JSON dumping-ground column on the shared
// `ui_settings` row: the tribunal owns its own stable wire fields and defaults.
// FlyTribunalSettingsStore selects first before replacing, so this table stays a
// singleton (the store owns that invariant).
export const flyTribunalSettings = sqliteTable('fly_tribunal_settings', {
  id: text('id').primaryKey(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  reactionTier: text('reaction_tier').notNull().default('indication'),
  regenCap: integer('regen_cap').notNull().default(2),
  sensitivity: text('sensitivity').notNull().default('normal'),
  autoSwipeConfidence: text('auto_swipe_confidence').notNull().default('high'),
  trainingEnabled: integer('training_enabled', { mode: 'boolean' }).notNull().default(true),
  trainingSpeed: text('training_speed').notNull().default('normal'),
  /** Null = infinity (no precedent decay). */
  precedentLifetimeDays: integer('precedent_lifetime_days'),
  /** JSON array of `{detected}`-bearing user-editable hint templates. */
  hintsJson: text('hints_json').notNull().default('[]'),
  memoryScope: text('memory_scope').notNull().default('chat'),
  updatedAt: text('updated_at').notNull(),
});

// ─── flyTribunalMemory ─────────────────────────────────────────────────────────
//
// Slow associative learning state for Fly Tribunal (FLY_TRIBUNAL_PLAN FT-3).
// `chat_id` null means the one global memory; a non-null chat id means that
// chat's isolated memory and cascades away with the chat. SQLite permits
// multiple NULLs in a unique index, so the FlyTribunalStore select-first
// global-write path owns the one-global-row invariant.
export const flyTribunalMemory = sqliteTable('fly_tribunal_memory', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').references(() => chats.id, { onDelete: 'cascade' }),
  /** Gzipped sparse weight deltas, decoded from/encoded to the base64 API wire value. */
  weights: blob('weights', { mode: 'buffer' }),
  precedentCount: integer('precedent_count').notNull().default(0),
  /** Version of the sparse-delta encoding, not the connectome format version. */
  schemaVersion: integer('schema_version').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  chatIdUnique: uniqueIndex('idx_fly_tribunal_memory_chat_id').on(table.chatId),
  precedentCountNonnegative: check(
    'fly_tribunal_memory_precedent_count_nonnegative',
    sql`${table.precedentCount} >= 0`,
  ),
}));

// ─── messageVariants ───────────────────────────────────────────────────────────

export const messageVariants = sqliteTable('message_variants', {
  id: text('id').primaryKey(),
  messageId: text('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
  variantIndex: integer('variant_index').notNull(),
  content: text('content').notNull(),
  isSelected: integer('is_selected').notNull().default(0),
  finishReason: text('finish_reason'),
  reasoning: text('reasoning'),
  reasoningDurationMs: integer('reasoning_duration_ms'),
  modelId: text('model_id'),
  // Baked-at-generation-time preset NAME snapshot (no FK). Historically this was
  // a `preset_id` FK to prompt_presets (ON DELETE SET NULL), but that coupled
  // message metadata to the lifetime of a preset row: deleting a preset would
  // either block (stale NO-ACTION FK in old-build DBs — PRESET_COPY_DELETE_
  // CORRUPTION bug 2) or silently null out the historical record (SET NULL).
  // Since the value is purely display metadata ("which preset generated this"),
  // it is baked as an immutable text string — survives preset delete/rename,
  // consistent with model_id (also a plain text column, no FK).
  presetName: text('preset_name'),
  toolCallsJson: text('tool_calls_json'),
  toolCallId: text('tool_call_id'),
  coauthorModuleId: text('coauthor_module_id'),
  coauthorSkillId: text('coauthor_skill_id'),
  // Canonical per-variant Scene Tracker record (SCENE_TRACKER_PLAN, SCN-3).
  // Null = no record yet (variant just created, or cleared when its content
  // changed). This is authoritative for THIS variant's scene state; the
  // chat-level insights_current_scene_json is only a derived cache rebuilt
  // from the currently selected valid variant. Owned by the immutable variant
  // id, never by variantIndex (variantIndex is display order only).
  sceneTrackerJson: text('scene_tracker_json'),
  // TTS narration annotation (TPE-1, AN-1): the annotated copy of this
  // variant's content for narration — expressive tags inserted, text
  // otherwise identical. Null = not annotated; narration then reads the
  // variant content itself. A PERSISTED FACT like the Scene record: a
  // content edit does NOT clear it (typo-fix precedent — wiping user
  // authored side-data on edit proved awful UX). Owned by the immutable
  // variant id, same as scene_tracker_json.
  ttsAnnotation: text('tts_annotation'),
  // IG-18a (IMAGE_GENERATION_PLAN): image-gen slot variants carry their
  // image attachments HERE (the message row keeps the FIRST generation's
  // attachments for legacy slots; the DTO layer merges — selected variant's
  // attachments override the message's). Null = this variant carries none
  // (every text variant; slots created before IG-18a). Raw JSON column,
  // parsed with the messages table's parseStoredAttachments discipline.
  attachmentsJson: text('attachments_json'),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  uniqueVariant: uniqueIndex('idx_message_variants_unique').on(table.messageId, table.variantIndex),
}));

// ─── promptPresets ─────────────────────────────────────────────────────────────

export const promptPresets = sqliteTable('prompt_presets', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  // Manual list order (drag-to-reorder). Backfilled to created_at ASC by the
  // migration that adds this column, so pre-migration order is preserved.
  sortOrder: integer('sort_order').notNull().default(0),
  // Designated-default marker — exactly one row has is_default = 1 (enforced in
  // app logic: seeded by ensureDefault(), backfilled by migration 0001).
  // Replaces the dead `bind_provider_preset_id` model-binding column.
  isDefault: integer('is_default').notNull().default(0),
  systemPrompt: text('system_prompt').notNull().default(''),
  postHistoryInstructions: text('post_history_instructions').notNull().default(''),
  assistantPrefix: text('assistant_prefix').notNull().default(''),
  authorsNote: text('authors_note').notNull().default(''),
  authorsNoteDepth: integer('authors_note_depth').notNull().default(4),
  authorsNotePosition: text('authors_note_position').notNull().default('in_chat'),
  authorsNoteRole: text('authors_note_role').notNull().default('system'),
  summaryPrompt: text('summary_prompt').notNull().default(''),
  toolsPrompt: text('tools_prompt').notNull().default(''),
  nsfwPrompt: text('nsfw_prompt').notNull().default(''),
  enhanceDefinitionsPrompt: text('enhance_definitions_prompt').notNull().default(''),
  scriptAiSystemPrompt: text('script_ai_system_prompt').notNull().default(''),
  aiAssistantPrompts: text('ai_assistant_prompts').notNull().default('{}'),
  customInjectionsJson: text('custom_injections_json').notNull().default('[]'),
  promptOrderJson: text('prompt_order_json').notNull().default('[]'),
  // Generation format (LOCAL_SUPPORT_PLAN LS-3a): the TC string-shape glue,
  // stored as a JSON GenerationFormat object. Empty string = absent = auto
  // (backward-compatible with pre-LS-3 presets).
  generationFormatJson: text('generation_format_json').notNull().default(''),
  advancedMode: integer('advanced_mode').notNull().default(0),
  mergeConsecutiveRoles: integer('merge_consecutive_roles').notNull().default(0),
  // Per-send prefill entry point (LOCAL_SUPPORT_PLAN LS-8): when true, the
  // chat input surfaces the one-shot prefill chip/bubble (capability-gated).
  // The preset's persistent prefill value is untouched by it.
  perSendPrefillEnabled: integer('per_send_prefill_enabled', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── proxyProfiles ────────────────────────────────────────────────────────────
// Named HTTP(S)/SOCKS5 proxy entries for provider outbound traffic
// (LOCAL_API_ORIGIN_AND_PROVIDER_PROXY_REPORT). The `password` column is a
// stored secret — it never crosses the wire boundary (clients receive
// `hasStoredPassword` instead, mirroring providerProfiles.api_key).
export const proxyProfiles = sqliteTable('proxy_profiles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  // HTTP(S) or SOCKS5 proxy URL without embedded userinfo. Username/password
  // live as separate columns so the URL can be logged safely.
  url: text('url').notNull(),
  username: text('username'),
  password: text('password'),
  // Manual list order (drag-to-reorder). Backfilled to created_at ASC.
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── proxySettings ────────────────────────────────────────────────────────────
// Singleton row (id = 'default') holding the global default proxy id. Null
// means direct by default (providers in 'inherit' mode connect directly).
export const proxySettings = sqliteTable('proxy_settings', {
  id: text('id').primaryKey(),
  defaultProxyId: text('default_proxy_id').references(() => proxyProfiles.id, { onDelete: 'set null' }),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  singletonIdCheck: check('proxy_settings_singleton_id_check', sql`${table.id} = 'default'`),
}));

// ─── samplerSets ──────────────────────────────────────────────────────────────
// Named sampler sets (LOCAL_SUPPORT_PLAN LS-5a): a global library of inert
// sampler value bundles the provider sampler panel applies copy-on-select.
// The payload is a serialized ModelSettingsOverlay (the same bundle the
// sampler clipboard carried — the clipboard trio IS the set engine; only the
// copy/paste buttons were replaced by the set row). Sets are inert templates:
// applying one writes the values into the profile/overlay; editing the set
// later never rewrites profiles that already applied it. Named-library
// precedent: regex_profiles / tts_profiles (no links, no enabled flag).
export const samplerSets = sqliteTable('sampler_sets', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  /** Stringified samplerPresetPayloadSchema JSON (a partial ModelSettingsOverlay). */
  payloadJson: text('payload_json').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── formatTemplates ─────────────────────────────────────────────────────

/**
 * Named custom format templates (LOCAL_SUPPORT_PLAN LS-10) — the format-block
 * counterpart of the sampler-set library (same small-resource shape): a
 * user-saved sequence bundle selectable in the provider format block's auto
 * dropdown. The payload is the ST instruct DSL shape (generationFormatSchema).
 */
export const formatTemplates = sqliteTable('format_templates', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  /** Stringified generationFormatSchema JSON (mode stored as "manual"). */
  payloadJson: text('payload_json').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── aiInstructionTemplates ──────────────────────────────────────────────

/**
 * User-saved instruction templates for the message AI editor
 * (AI_EDITOR_INSTRUCTION_TEMPLATES) — the word-twin of the format-template
 * library: recurring edit/merge instructions («сократи», «убери пафос»)
 * stored as named plain text. `text` is the instruction verbatim (no
 * structure, no caps — the owner's no-arbitrary-input-limits rule).
 */
export const aiInstructionTemplates = sqliteTable('ai_instruction_templates', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  /** The instruction text verbatim. */
  text: text('text').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── providerProfiles ──────────────────────────────────────────────────────────

export const providerProfiles = sqliteTable('provider_profiles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  // Manual list order (drag-to-reorder). Backfilled to created_at ASC.
  sortOrder: integer('sort_order').notNull().default(0),
  providerPreset: text('provider_preset').notNull(),
  coauthorTransport: text('coauthor_transport').$type<CoauthorTransport>().notNull().default('chat_completions'),
  // Generation mode (LOCAL_SUPPORT_PLAN LS-2a): 'chat' (default) vs raw text
  // 'completion' (OpenAI-style /completions). The flip is silent — only how
  // FUTURE generations are sent changes; nothing is rewritten or migrated.
  generationMode: text('generation_mode').$type<GenerationMode>().notNull().default('chat'),
  // LS-10: the provider-side generation format (the format block in provider
  // settings). Empty string = unset = the active preset's format keeps
  // applying as the fallback source (supervisor decision (c) 2026-09-09 —
  // preset formats are NOT migrated; the fallback preserves them).
  generationFormatJson: text('generation_format_json').notNull().default(''),
  endpoint: text('endpoint').notNull(),
  apiKey: text('api_key'),
  authKind: text('auth_kind').$type<ProviderAuthKind>().notNull().default(PROVIDER_AUTH_KIND.apiKey),
  // Not foreign keys: signed-out, revoked, or foreign/restored bindings must keep their exact target.
  oauthAccountId: text('oauth_account_id'),
  oauthLinkId: text('oauth_link_id'),
  // Server-only opaque credential revision for quota/free-counter isolation; never returned to clients.
  keyRevision: text('key_revision').notNull().default('rev_legacy'),
  defaultModel: text('default_model'),
  contextBudget: integer('context_budget'),
  pinContextBudget: integer('pin_context_budget', { mode: 'boolean' }).notNull().default(false),
  // Token padding (LOCAL_SUPPORT_PLAN LS-1d): safety margin subtracted from the
  // context budget at generation time (effectiveContextBudget). Profile-level.
  tokenPadding: integer('token_padding').notNull().default(0),
  /** When true, sampler/context edits in the modal write to a per-model overlay
   *  (providerModelSettings) instead of the profile base. See resolveEffectiveSettings. */
  bindPerModel: integer('bind_per_model', { mode: 'boolean' }).notNull().default(false),
  /** Sparse per-model OpenRouter preferences (route pin, explicit cache, warning, warming);
   *  independent of bindPerModel and providerModelSettings sampler overlays. */
  openRouterModelPreferencesJson: text('openrouter_model_preferences_json').notNull().default('{}'),
  // Model-list display prefs (MODEL_LIST_FILTERS). Pure UI — no backend logic reads these;
  // they round-trip to the selectors via the profile record.
  modelFreeOnly: integer('model_free_only', { mode: 'boolean' }).notNull().default(false),
  modelGroupByOwner: integer('model_group_by_owner', { mode: 'boolean' }).notNull().default(false),
  maxTokens: integer('max_tokens').notNull().default(2000),
  temperature: real('temperature').notNull().default(1.0),
  topP: real('top_p').notNull().default(1.0),
  topK: integer('top_k').notNull().default(0),
  minP: real('min_p').notNull().default(0),
  topA: real('top_a').notNull().default(0),
  typicalP: real('typical_p').notNull().default(1.0),
  tfsZ: real('tfs_z').notNull().default(1.0),
  // Adaptive-p (llama.cpp/KoboldCPP, LOCAL_SAMPLERS_ADDITION_REPORT B1).
  // adaptive_target −1 = disabled (llama.cpp default), 0.0–1.0 active.
  adaptiveTarget: real('adaptive_target').notNull().default(-1),
  adaptiveDecay: real('adaptive_decay').notNull().default(0.9),
  // llama-server numeric tail (LOCAL_SAMPLERS_ADDITION_REPORT B2). Off
  // defaults read like upstream: dynatemp_range 0 / top_n_sigma 0 /
  // smoothing_factor 0 = disabled, dynatemp_exponent 1 = upstream default
  // (applies only when range > 0). dry_penalty_last_n −1 = disabled: the
  // mapper omits the field entirely (llama-server rejects −1 with HTTP 400
  // and 0 means a zero window — DRY inert), > 0 is a real window.
  dynatempRange: real('dynatemp_range').notNull().default(0),
  dynatempExponent: real('dynatemp_exponent').notNull().default(1.0),
  topNSigma: real('top_n_sigma').notNull().default(0),
  smoothingFactor: real('smoothing_factor').notNull().default(0),
  repeatLastN: integer('repeat_last_n').notNull().default(0),
  mirostat: integer('mirostat').notNull().default(0),
  mirostatTau: real('mirostat_tau').notNull().default(5.0),
  mirostatEta: real('mirostat_eta').notNull().default(0.1),
  dryMultiplier: real('dry_multiplier').notNull().default(0),
  dryBase: real('dry_base').notNull().default(1.75),
  dryAllowedLength: integer('dry_allowed_length').notNull().default(2),
  dryPenaltyLastN: integer('dry_penalty_last_n').notNull().default(-1),
  drySequenceBreakersJson: text('dry_sequence_breakers_json'),
  xtcThreshold: real('xtc_threshold').notNull().default(0.1),
  xtcProbability: real('xtc_probability').notNull().default(0),
  frequencyPenalty: real('frequency_penalty').notNull().default(0),
  presencePenalty: real('presence_penalty').notNull().default(0),
  repetitionPenalty: real('repetition_penalty').notNull().default(1.0),
  // NovelAI sampler fields (NOVELAI_PROVIDER_PLAN Wave 1) — Unified knobs
  // (native math1_*), repetition_penalty_slope, phrase_rep_pen and the /oa/v1
  // thinking toggle. No preset resolves a set that includes them until
  // Waves 2–3 wire the NovelAI presets, so nothing is user-visible yet.
  unifiedLinear: real('unified_linear').notNull().default(1),
  unifiedQuad: real('unified_quad').notNull().default(0),
  unifiedConf: real('unified_conf').notNull().default(0),
  repetitionPenaltySlope: real('repetition_penalty_slope').notNull().default(0),
  phraseRepPen: text('phrase_rep_pen').$type<PhraseRepPen>().notNull().default('off'),
  thinkingMode: text('thinking_mode').$type<ThinkingMode>().notNull().default('auto'),
  stopSequencesJson: text('stop_sequences_json'),
  // KoboldCPP antislop phrase list (LOCAL_SAMPLERS_ADDITION_REPORT B3) — native
  // `banned_strings` request field; exact-match phrases, leading spaces
  // significant. Same JSON-array pattern as stop_sequences_json.
  bannedStringsJson: text('banned_strings_json'),
  logitBiasJson: text('logit_bias_json'),
  seed: text('seed'),
  reasoningEffort: text('reasoning_effort').notNull().default('auto'),
  showReasoning: integer('show_reasoning').notNull().default(0),
  streamResponse: integer('stream_response').notNull().default(1),
  customSamplers: integer('custom_samplers').notNull().default(0),
  isActive: integer('is_active').notNull().default(0),
  // ── Outbound proxy policy (LOCAL_API_ORIGIN_AND_PROVIDER_PROXY_REPORT, step 2) ──
  // Per-provider proxy selection: 'inherit' (follow global default), 'direct'
  // (bypass), or 'proxy' (use proxyId). ProxyStore.delete updates the mode/id
  // pair before deleting the referenced proxy, preserving the check invariant.
  proxyMode: text('proxy_mode').$type<ProviderProxyMode>().notNull().default('inherit'),
  proxyId: text('proxy_id').references(() => proxyProfiles.id, { onDelete: 'set null' }),
  visionModel: text('vision_model'),
  /** Last-applied sampler set (LOCAL_SUPPORT_PLAN LS-5a): drives the panel's
   *  dropdown pre-selection + dirty-dot computation across sessions. Deliberately
   *  a PLAIN column (no FK): drizzle-kit 0.31 emits no ON DELETE clause on
   *  ALTER ADD COLUMN, and FK enforcement is ON at runtime — an FK here would
   *  make set deletion throw instead of clearing. The clearing is app-level:
   *  SamplerSetStore.delete callers clear dangling references first
   *  (ProviderStore.clearSamplerSetReference, LOCAL_SUPPORT_PLAN LS-5e). */
  samplerSetId: text('sampler_set_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  proxyPolicyCheck: check(
    'provider_profiles_proxy_policy_check',
    sql`(${table.proxyMode} = 'proxy' AND ${table.proxyId} IS NOT NULL) OR (${table.proxyMode} IN ('inherit', 'direct') AND ${table.proxyId} IS NULL)`,
  ),
}));

// Only verified registration metadata belongs here. Tokens and current credential state live outside SQLite.
export const providerOAuthRegistrations = sqliteTable('provider_oauth_registrations', {
  id: text('id').primaryKey(),
  issuer: text('issuer').notNull(),
  subject: text('subject').notNull(),
  clientId: text('client_id').notNull(),
  email: text('email'),
  displayLabel: text('display_label').notNull(),
  signedOutAt: text('signed_out_at'),
  backgroundConsentAt: text('background_consent_at'),
  welcomeAcknowledgedAt: text('welcome_acknowledged_at'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  identityKey: uniqueIndex('idx_provider_oauth_registration_identity').on(table.issuer, table.subject, table.clientId),
}));

// Socket admission and pairing secrets are runtime-only. Only the helper device owns a local registration ID.
export const providerOAuthLinks = sqliteTable('provider_oauth_links', {
  id: text('id').primaryKey(),
  alias: text('alias').notNull(),
  remoteInstanceId: text('remote_instance_id').notNull(),
  localAccountId: text('local_account_id'),
  revokedAt: text('revoked_at'),
  backgroundConsentAt: text('background_consent_at'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── cachedModels ──────────────────────────────────────────────────────────────

export const cachedModels = sqliteTable('cached_models', {
  id: text('id').primaryKey(),
  providerProfileId: text('provider_profile_id').notNull().references(() => providerProfiles.id, { onDelete: 'cascade' }),
  modelSlug: text('model_slug').notNull(),
  modelName: text('model_name').notNull(),
  contextLength: integer('context_length'),
  capabilitiesJson: text('capabilities_json').notNull().default('{}'),
  fetchedAt: text('fetched_at').notNull(),
}, (table) => ({
  providerSlugUnique: uniqueIndex('idx_cached_models_provider_slug').on(table.providerProfileId, table.modelSlug),
}));

// ─── providerModelFavorites ───────────────────────────────────────────────────

export const providerModelFavorites = sqliteTable('provider_model_favorites', {
  id: text('id').primaryKey(),
  providerProfileId: text('provider_profile_id').notNull().references(() => providerProfiles.id, { onDelete: 'cascade' }),
  modelId: text('model_id').notNull(),
  scope: text('scope').notNull().default('rp'),
  label: text('label'),
  contextLength: integer('context_length'),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  providerModelUnique: uniqueIndex('idx_provider_model_favorites_unique').on(table.providerProfileId, table.modelId, table.scope),
}));

// ─── providerModelSettings ─────────────────────────────────────────────────────
// Per-model sampler/context overlay. When a profile's bindPerModel is ON, the
// active model's overlay (looked up by modelId === profile.defaultModel at
// generation time) merges over the profile base via resolveEffectiveSettings.
// Rows survive un-starring a model (favorites are bookmarks; overlays are config).
export const providerModelSettings = sqliteTable('provider_model_settings', {
  id: text('id').primaryKey(),
  providerProfileId: text('provider_profile_id').notNull().references(() => providerProfiles.id, { onDelete: 'cascade' }),
  modelId: text('model_id').notNull(),
  /** Stringified ModelSettingsOverlay JSON. Absent fields = inherit the profile base. */
  settingsJson: text('settings_json').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  providerModelUnique: uniqueIndex('idx_provider_model_settings_unique').on(table.providerProfileId, table.modelId),
}));

// ─── coauthorConnectionSettings ────────────────────────────────────────────────
// Per-connection Co-Author generation set (COAUTHOR_OWN_GENERATION_SETTINGS_PLAN
// CG-1): the Co-Author shares ONLY the connection identity (endpoint, key,
// transport) with the RP profile — every generation field (model, samplers,
// reasoning, limits) is the connection's own, exactly one row per profile.
// `settings_json` carries the ModelSettingsOverlay field set: stored COMPLETE
// when written through the API (unlike provider_model_settings' partial
// inherit-overlay); the CG-1 seed row may store only the values the legacy
// ui_settings overrides carried — resolveCoauthorGenerationSettings completes
// them. Model name sits on the row (not in the JSON): the Co-Author's own
// model choice, null = «choose a model» (never inherits the RP defaultModel).
// Cascades with the profile: deleting the connection is the only teardown.
export const coauthorConnectionSettings = sqliteTable('coauthor_connection_settings', {
  providerProfileId: text('provider_profile_id').primaryKey().references(() => providerProfiles.id, { onDelete: 'cascade' }),
  modelName: text('model_name'),
  /** Stringified ModelSettingsOverlay-shaped JSON (see the block comment). */
  settingsJson: text('settings_json').notNull(),
  /** Null means this profile has never been ordered in the Co-Author list. */
  sortOrder: integer('sort_order'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── providerQuotaSettings ─────────────────────────────────────────────────────
// The user's three quota toggles, one row per profile. `configKind` mirrors the
// capability kind the toggles were written for: `balance` configs have no
// notification columns (they stay NULL) and `none` configs have nothing at all —
// the nullability IS the type-level "display only" rule, persisted.
export const providerQuotaSettings = sqliteTable('provider_quota_settings', {
  providerProfileId: text('provider_profile_id').primaryKey().references(() => providerProfiles.id, { onDelete: 'cascade' }),
  configKind: text('config_kind').$type<ProviderQuotaKind>().notNull(),
  displayEnabled: integer('display_enabled', { mode: 'boolean' }).notNull().default(false),
  /** windowed only — NULL for balance/none. */
  lowQuotaEnabled: integer('low_quota_enabled', { mode: 'boolean' }),
  /** windowed only — integer 1..100. */
  lowQuotaRemainingPercent: integer('low_quota_remaining_percent'),
  /** windowed only — NULL for balance/none. */
  resetNotifyEnabled: integer('reset_notify_enabled', { mode: 'boolean' }),
  /** windowed + balance — integer 1..5 minutes. NULL for `none` (never polled). */
  pollIntervalMinutes: integer('poll_interval_minutes'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── providerQuotaSnapshots ────────────────────────────────────────────────────
// Latest normalized snapshot per profile plus the transition state machine's
// memory. RAW VENDOR PAYLOADS ARE NEVER STORED — only the normalized model.
export const providerQuotaSnapshots = sqliteTable('provider_quota_snapshots', {
  providerProfileId: text('provider_profile_id').primaryKey().references(() => providerProfiles.id, { onDelete: 'cascade' }),
  /** NULL until the first successful poll — a profile whose very first poll 401s
   *  still needs its `lastError` on record so the route can report it. */
  snapshotJson: text('snapshot_json', { mode: 'json' }).$type<ProviderQuotaSnapshot>(),
  /** NULL for balance/none profiles — they have no windows, so no latches exist. */
  transitionStateJson: text('transition_state_json', { mode: 'json' }).$type<QuotaTransitionState>(),
  /** ProviderQuotaErrorKind of the last failed poll, or NULL when the last poll succeeded. */
  lastError: text('last_error').$type<ProviderQuotaErrorKind>(),
  updatedAt: text('updated_at').notNull(),
});

// ─── providerQuotaEvents ───────────────────────────────────────────────────────
// Emitted-notification ledger. The PK is the deterministic event id built by the
// transition state machine, so replaying the same situation after a restart hits
// a duplicate-key conflict instead of re-notifying the user.
export const providerQuotaEvents = sqliteTable('provider_quota_events', {
  eventId: text('event_id').primaryKey(),
  providerProfileId: text('provider_profile_id').notNull().references(() => providerProfiles.id, { onDelete: 'cascade' }),
  kind: text('kind').$type<ProviderQuotaEventKind>().notNull(),
  /** The exact payload put on the bus. */
  payloadJson: text('payload_json', { mode: 'json' }).$type<ProviderQuotaEvent>().notNull(),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  profileIdx: index('idx_provider_quota_events_profile').on(table.providerProfileId),
}));

// ─── promptTraces ──────────────────────────────────────────────────────────

export const promptTraces = sqliteTable('prompt_traces', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  branchId: text('branch_id').notNull().references(() => chatBranches.id, { onDelete: 'cascade' }),
  messageId: text('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
  model: text('model').notNull(),
  presetName: text('preset_name').notNull(),
  assembledLayersJson: blob('assembled_layers_json', { mode: 'buffer' }).$type<Buffer | string>().notNull(),
  tokenAccountingJson: text('token_accounting_json').notNull(),
  finalPayloadJson: blob('final_payload_json', { mode: 'buffer' }).$type<Buffer | string>().notNull().default(sql`'{}'`),
  activatedLoreEntriesJson: text('activated_lore_entries_json').notNull().default('[]'),
  /** Per-entry activation reasons (JSON ActivatedLoreDetail[]). Nullable for traces saved before this column existed. */
  activatedLoreDetailJson: text('activated_lore_detail_json'),
  /** P21: books whose budget overflowed (JSON OverflowedLorebook[]). Default
   *  '[]' — absent on previews and traces saved before the column existed. */
  overflowedLorebooksJson: text('overflowed_lorebooks_json').notNull().default('[]'),
  retrievedMemoriesJson: text('retrieved_memories_json').notNull().default('[]'),
  scriptInjectionsJson: text('script_injections_json').notNull().default('[]'),
  prefill: text('prefill'),
  compactionSummary: text('compaction_summary'),
  latencyMs: integer('latency_ms').notNull(),
  sentConfigJson: text('sent_config_json'),
  providerResponseJson: blob('provider_response_json', { mode: 'buffer' }).$type<Buffer | string>(),
  /** SC-23b (SIDECHAT_PLAN Wave 5b): the swipe (message_variants row) this
   *  trace's prompt produced. Null = the producing swipe is unknown: greeting
   *  traces (no model wrote them), legacy traces the boot back-fill could not
   *  resolve structurally (see trace-variant-backfill.ts), and traces whose
   *  variant was later deleted (FK SET NULL — the trace itself survives).
   *  Read by the trace viewer to show the exact prompt of a chosen swipe. */
  variantId: text('variant_id').references(() => messageVariants.id, { onDelete: 'set null' }),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  chatBranchIdx: index('idx_prompt_traces_chat_branch').on(table.chatId, table.branchId, table.createdAt),
}));

// ─── promptTraceChunks / promptTraceChunkRefs ──────────────────────────────

/**
 * Content-addressed store for the large payload strings of prompt traces
 * (see trace-chunking.ts). One row per unique string (sha256 id); many traces
 * reference the same chunk — the chat history shared by every later trace in
 * a chat is stored once. No FK: chunks may be shared by traces across chats;
 * orphaned chunks are reclaimed by sweepOrphanChunks after trace deletions.
 */
export const promptTraceChunks = sqliteTable('prompt_trace_chunks', {
  id: text('id').primaryKey(),
  byteSize: integer('byte_size').notNull(),
  content: blob('content', { mode: 'buffer' }).$type<Buffer | string>().notNull(),
});

/**
 * Inverted index trace→chunk, written in the same transaction as the trace
 * row. Powers orphan-chunk sweeps without parsing skeleton JSON. Derived
 * data — deliberately no FK to prompt_traces (deletions cascade in SQL before
 * the sweep runs).
 */
export const promptTraceChunkRefs = sqliteTable('prompt_trace_chunk_refs', {
  traceId: text('trace_id').notNull(),
  chunkId: text('chunk_id').notNull(),
}, (table) => ({
  refPk: primaryKey({ columns: [table.traceId, table.chunkId] }),
  /** LONG_CHAT_PERFORMANCE_REPORT step 8: the chunk side of the index. The
   *  (trace_id, chunk_id) PK's left prefix serves the trace side (deleting one
   *  trace's refs); reclamation's "is this candidate chunk still referenced?"
   *  per-candidate lookups run on chunk_id, which had NO index before — every
   *  such lookup was a table scan over the whole refs table. */
  chunkIdx: index('idx_prompt_trace_chunk_refs_chunk').on(table.chunkId),
}));

// ─── uiSettings ────────────────────────────────────────────────────────────────

export const uiSettings = sqliteTable('ui_settings', {
  id: text('id').primaryKey(),
  theme: text('theme').notNull().default('dark'),
  chatFontSize: integer('chat_font_size').notNull().default(15),
  uiFontSize: integer('ui_font_size').notNull().default(14),
  messageWidth: integer('message_width').notNull().default(700),
  language: text('language').notNull().default('en'),
  activePromptPresetId: text('active_prompt_preset_id').references(() => promptPresets.id, { onDelete: 'set null' }),
  aiAssistantProviderId: text('ai_assistant_provider_id'),
  aiAssistantModelName: text('ai_assistant_model_name'),
  // Whether chat impersonation improves a non-empty composer draft.
  chatImpersonateEnhanceDraft: integer('chat_impersonate_enhance_draft', { mode: 'boolean' }).notNull().default(false),
  // Secondary-model bindings per CONTEXT (SUM-5): summary generation and the
  // message AI editor stop sharing the ai-assistant pair — each context owns
  // its slot so picking a model in one place never leaks into another.
  // Same dangling-policy as aiAssistantProviderId (no FK; adapter resolves).
  summaryProviderId: text('summary_provider_id'),
  summaryModelName: text('summary_model_name'),
  messageEditorProviderId: text('message_editor_provider_id'),
  messageEditorModelName: text('message_editor_model_name'),
  // Co-Author connection binding (CG-5): the app-wide pointer at the
  // provider profile whose connection identity (endpoint, API key,
  // coauthor_transport) the Co-Author uses. Every generation setting — model
  // included — lives on that profile's coauthor_connection_settings row
  // (CG-1..CG-2); ui_settings holds no Co-Author generation values. A null or
  // dangling binding fails closed (`coauthor_model_required` at the adapter
  // boundary) — never the RP active profile. No DB-level FK: like
  // aiAssistantProviderId, a deleted profile leaves a dangling id the adapter
  // resolves (dangling → fail-closed) rather than blocking the delete.
  coauthorProviderId: text('coauthor_provider_id'),
  // Optional lore-generation binding. Null (or dangling after profile deletion)
  // inherits the current Co-Author delegate at the runtime boundary.
  coauthorLoreProviderId: text('coauthor_lore_provider_id'),
  coauthorLoreModelName: text('coauthor_lore_model_name'),
  ...uiSettingsStarPromptColumns,
  ...uiSettingsFeatureColumns,

  // Automatic start-up DB-only backups (DATA_BACKUP_RESTORE_PLAN BR-3b):
  // the toggle switching the per-24h snapshot at server start on or off, and
  // how many of those automatic archives retention keeps. Both defaults are
  // the plan's agent proposals awaiting the owner's user verification.
  autoBackupsEnabled: integer('auto_backups_enabled', { mode: 'boolean' }).notNull().default(true),
  autoBackupKeepCount: integer('auto_backup_keep_count').notNull().default(5),

  updatedAt: text('updated_at').notNull(),
});

// ─── sceneBackfillRuns ─────────────────────────────────────────────────────────
// History backfill job state for the Scene Tracker (SCENE_TRACKER_PLAN, SCN-3
// storage / Wave 7 orchestration). One row per backfill run. This row tracks
// the JOB ONLY (ownership / frozen manifest / cursor / status / per-item errors
// / cancel state / partial-success summary) — it is NEVER authoritative for
// Scene data. Scene records are owned by message_variants.scene_tracker_json;
// this row just drives resume/retry/progress and survives reload/restart.
export const sceneBackfillRuns = sqliteTable('scene_backfill_runs', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  // 'fill-missing' (default) | 'rebuild' (regenerate even existing records).
  mode: text('mode').$type<SceneBackfillMode>().notNull().default('fill-missing'),
  // 'pending' | 'running' | 'completed' | 'cancelled' | 'failed'.
  status: text('status').$type<SceneBackfillRunStatus>().notNull().default('pending'),
  // Frozen oldest-to-newest manifest of selected immutable variant ids captured
  // at run start, each with its then-current source/schema/config fingerprint so
  // resume/retry can revalidate before persisting. JSON array of manifest items.
  manifestJson: text('manifest_json').notNull().default('[]'),
  // Total manifest length (for progress current/total without re-parsing).
  totalItems: integer('total_items').notNull().default(0),
  // Next manifest index to process (durable cursor for restart-safe resume).
  cursor: integer('cursor').notNull().default(0),
  // Per-item errors accumulated while continue-through-errors is on (JSON array).
  errorsJson: text('errors_json').notNull().default('[]'),
  // Set by an explicit Cancel; the active item never persists on cancel.
  cancelRequested: integer('cancel_requested').notNull().default(0),
  // Partial-success summary written on terminal status (JSON object, nullable).
  summaryJson: text('summary_json'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  chatIdx: index('idx_scene_backfill_runs_chat').on(table.chatId),
}));

// ─── Dice pending lanes (DICE_SYSTEM_BACKEND_PLAN, Wave B3 / DICE-B7) ────────
//
// Durable branch+mode lane rows. A lane owns a monotonic revision even when
// empty; every pending mutation increments it. The unique constraint on
// {chat_id, branch_id, mode} ensures exactly one lane per combination.
// Both lanes are reset (revision++) when a user message commits; the active
// lane's included/finalized rolls bind to that message, the inactive lane's
// rolls are discarded.
export const dicePendingLanes = sqliteTable('dice_pending_lanes', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  branchId: text('branch_id').notNull().references(() => chatBranches.id, { onDelete: 'cascade' }),
  mode: text('mode').notNull(),
  revision: integer('revision').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  chatBranchModeUnique: uniqueIndex('idx_dice_lanes_chat_branch_mode').on(table.chatId, table.branchId, table.mode),
}));

// ─── Dice rolls (DICE_SYSTEM_BACKEND_PLAN, Wave B3 / DICE-B7) ───────────────
//
// Immutable, message-bindable Dice result snapshots. DB-unique request_id is
// the idempotency net (rapid clicks / retries / two tabs / process recovery
// cannot produce duplicates). Lane FK tracks the pending lane this roll
// belongs to; bound_message_id is set when the roll binds to a committed
// user message. All snapshot columns (actor/script/check labels, revision,
// notation, resolution, etc.) are self-contained — script rename/edit/
// disable/unlink/delete never invalidates historical rolls (no FK to scripts).
//
// No-cascade rule: script_id is plain text with NO FK — the roll carries the
// full snapshot (labels + revision) so it survives any script lifecycle change.
export const diceRolls = sqliteTable('dice_rolls', {
  id: text('id').primaryKey(),
  requestId: text('request_id').notNull().unique(),
  laneId: text('lane_id').notNull().references(() => dicePendingLanes.id, { onDelete: 'cascade' }),
  // Nullable — set when the roll binds to a committed user message.
  // onDelete set null so rollback can release bindings without deleting rolls.
  boundMessageId: text('bound_message_id').references(() => messages.id, { onDelete: 'set null' }),
  // Actor snapshot (frozen at roll time — survives rename/delete).
  actorType: text('actor_type').notNull(),
  actorId: text('actor_id').notNull(),
  actorLabel: text('actor_label').notNull(),
  // Script snapshot — NO FK (no-cascade rule). The roll owns its own labels + revision.
  scriptId: text('script_id').notNull(),
  scriptLabel: text('script_label').notNull(),
  scriptRevision: integer('script_revision').notNull(),
  // Check snapshot.
  checkId: text('check_id').notNull(),
  checkLabel: text('check_label').notNull(),
  // Dice notation + face shape.
  notation: text('notation').notNull(),
  faceShape: text('face_shape').notNull(),
  // Adjudication + mode.
  resolution: text('resolution').notNull(),
  mode: text('mode').notNull(),
  // Immersive include/exclude-from-binding (with undo via included=true).
  included: integer('included', { mode: 'boolean' }).notNull().default(true),
  // The attempt id chosen as the final result, or null while unchosen.
  finalAttemptId: text('final_attempt_id'),
  // Attempts array (JSON). Always non-empty; Normal has exactly 1.
  attemptsJson: text('attempts_json').notNull(),
  // Final envelope (JSON, nullable). Present on strict checks; absent on narrative.
  finalJson: text('final_json'),
  // Script-provided retry reason (Immersive grants).
  retryReason: text('retry_reason'),
  // Finalization policy (Immersive).
  policy: text('policy'),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  laneIdx: index('idx_dice_rolls_lane').on(table.laneId),
  messageIdx: index('idx_dice_rolls_message').on(table.boundMessageId),
}));

// ═══ Interactive Runtime (INTERACTIVE_RUNTIME_FOUNDATION_PLAN, Wave 2 / IR-21) ═══
//
// Durable storage for the Interactive Runtime: visual resources, per-chat
// add-on configuration, branch-scoped sessions, the action/effect/system
// journal, durable model effects, frozen RP-context bundles, prompt overrides,
// and queued/bound RP-result attachments. Every authoritative value crosses a
// strict schema boundary before it reaches these tables (IR-11 wire schemas +
// the IR-12 kernel's jsonBoundsError); the store is the persistence authority
// core, wrapped by the Wave 3 service with validation + actor resolution.
//
// Two cross-cutting conventions, both borrowed from `dice_rolls`:
//  - NO-FK SOURCE SNAPSHOTS. A session/attachment pins the exact rules/visual
//    source (id + label + revision + source + sourceHash) as plain text with NO
//    FK to `scripts`/`experience_visuals`. Editing, disabling, unlinking, or
//    deleting the source row never corrupts an active or historical session —
//    the snapshot-isolation invariant. Source rows may cascade away; snapshots
//    survive.
//  - IDEMPOTENT + COMPARE-AND-SWAP. Mutating requests carry a per-session
//    unique `request_id` (idempotency net against rapid clicks / retries / two
//    tabs / process recovery) and an `expected_revision` (CAS: a stale revision
//    is rejected BEFORE any write). The session `revision` is monotonic and
//    increments on every applied transition.

// ─── experience_visuals ───────────────────────────────────────────────────────
// An editable, user-owned HTML/CSS/JS bundle that runs sandboxed in an iframe
// (Wave 6) and talks to the host only through the versioned `VibeExperience`
// bridge. Scope metadata mirrors `scripts` so a visual can be global or owned
// by a character/persona/chat; the FK CASCADE on those owners matches scripts.
export const experienceVisuals = sqliteTable('experience_visuals', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  // The visual source bundle (HTML/CSS/JS). Wave 6 ships five editable starters;
  // the bundle is fully user-owned after copy and never silently rewritten.
  source: text('source').notNull(),
  sourceHash: text('source_hash').notNull(),
  // Bridge API version this visual targets.
  apiVersion: integer('api_version').notNull(),
  // Stable idempotency key for app-owned built-in visuals (nullable + unique):
  // an `ensureVisualByKey` carrying a stableKey that already exists returns the
  // existing visual rather than creating a second copy. NULL for user-owned
  // visuals — SQLite unique constraints treat NULLs as distinct, so many
  // coexist. Mirrors `scripts.creationIntentId`.
  stableKey: text('stable_key').unique(),
  // Manifest ids this visual is compatible with (loose coupling — a rules
  // revision does not inherently change the visual contract).
  compatibleManifestIdsJson: text('compatible_manifest_ids_json').notNull().default('[]'),
  scopeType: text('scope_type').notNull().default('global'),
  characterId: text('character_id').references(() => characters.id, { onDelete: 'cascade' }),
  personaId: text('persona_id').references(() => personas.id, { onDelete: 'cascade' }),
  chatId: text('chat_id').references(() => chats.id, { onDelete: 'cascade' }),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  scopeTypeIdx: index('idx_experience_visuals_scope').on(table.scopeType),
  characterIdIdx: index('idx_experience_visuals_character').on(table.characterId),
  personaIdIdx: index('idx_experience_visuals_persona').on(table.personaId),
  chatIdIdx: index('idx_experience_visuals_chat').on(table.chatId),
}));

// ─── experience_chat_configs ─────────────────────────────────────────────────
// The per-chat Interactive Experience Chat Add-on row (InsightsPanel). Exactly
// one row per chat: whether the add-on is enabled, which rules script and visual
// it points at, the user-approved capability grants, the RP-context mode, and
// launcher visibility. Script/visual refs are LIVE pointers (SET NULL on
// source delete) — the add-on survives a source delete but prompts re-selection;
// sessions started from a config pin immutable snapshots separately. Activation
// is ALWAYS per-chat here; global Build surfaces only author resources.
export const experienceChatConfigs = sqliteTable('experience_chat_configs', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  // Live source pointers — SET NULL when the source row is deleted (the config
  // survives; the UI shows "select a script/visual"). NOT snapshot columns.
  scriptId: text('script_id').references(() => scripts.id, { onDelete: 'set null' }),
  visualId: text('visual_id').references(() => experienceVisuals.id, { onDelete: 'set null' }),
  // User-approved capabilities (a subset of the package's declared set).
  capabilityGrantsJson: text('capability_grants_json').notNull().default('[]'),
  contextMode: text('context_mode').notNull().default('none'),
  // User-chosen RP-context source (report item 6): an arbitrary character +
  // optional chat to freeze into the session's context bundle, instead of the
  // ambient host chat. Live pointers — SET NULL when the source is deleted (the
  // config survives; the next capture falls back to ambient). NULL = ambient.
  contextSourceCharacterId: text('context_source_character_id').references(() => characters.id, { onDelete: 'set null' }),
  contextSourceChatId: text('context_source_chat_id').references(() => chats.id, { onDelete: 'set null' }),
  // Wave 3: persona source pointer — the user-identity override for the RP
  // context. Live pointer, SET NULL on persona delete; NULL = ambient host
  // chat persona. Same semantics as the character/chat source pointers above.
  contextSourcePersonaId: text('context_source_persona_id').references(() => personas.id, { onDelete: 'set null' }),
  launcherVisible: integer('launcher_visible', { mode: 'boolean' }).notNull().default(true),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  // Exactly one config row per chat.
  chatUnique: uniqueIndex('idx_experience_chat_configs_chat').on(table.chatId),
}));

// ─── experience_sessions ─────────────────────────────────────────────────────
// A branch-scoped, persistent experience session. Owns chat/branch linkage,
// the nullable active_slot (unique per branch → at most one active session per
// branch), pinned rules/visual source snapshots (NO FK — snapshot isolation),
// initial/current state, monotonic revision, participants, granted
// capabilities, RP-context mode, report frontier, and the deterministic-random
// seed/cursor. The seed+cursor persist so a reload/restart resumes the exact
// stream; recalculation (rules-revision replay) re-seeds from `random_seed`.
export const experienceSessions = sqliteTable('experience_sessions', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  branchId: text('branch_id').notNull().references(() => chatBranches.id, { onDelete: 'cascade' }),
  // Nullable: a non-null slot marks the branch's active session. The unique
  // index below allows multiple NULL slots (paused/completed sessions) while
  // forbidding two sessions from claiming the same active slot in a branch.
  activeSlot: integer('active_slot'),
  // ── Pinned rules source snapshot (NO FK — survives any source lifecycle change) ──
  rulesId: text('rules_id').notNull(),
  rulesLabel: text('rules_label').notNull(),
  rulesRevision: integer('rules_revision').notNull(),
  rulesSource: text('rules_source').notNull(),
  rulesSourceHash: text('rules_source_hash').notNull(),
  // ── Pinned visual source snapshot (nullable; NO FK) ──
  visualId: text('visual_id'),
  visualLabel: text('visual_label'),
  visualRevision: integer('visual_revision'),
  visualSource: text('visual_source'),
  visualSourceHash: text('visual_source_hash'),
  // ── Discovered definition (frozen at start) ──
  apiVersion: integer('api_version').notNull(),
  manifestId: text('manifest_id').notNull(),
  manifestName: text('manifest_name').notNull(),
  // Initial authoritative settings — a deterministic-rebuild / replay input.
  initialSettingsJson: text('initial_settings_json').notNull(),
  // Current authoritative state (bounded JSON, round-trips through the kernel).
  currentStateJson: text('current_state_json').notNull(),
  status: text('status').notNull().default('active'),
  // Monotonic revision; increments on every applied transition (CAS target).
  revision: integer('revision').notNull().default(0),
  participantsJson: text('participants_json').notNull().default('[]'),
  capabilityGrantsJson: text('capability_grants_json').notNull().default('[]'),
  contextMode: text('context_mode').notNull().default('none'),
  // Highest revision frozen into a queued/bound report (never decreases).
  reportFrontier: integer('report_frontier').notNull().default(0),
  randomSeed: text('random_seed').notNull(),
  randomCursor: integer('random_cursor').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  // At most one active session per (branch, slot). SQLite treats NULLs as
  // distinct in a unique index, so paused/completed (NULL-slot) sessions coexist.
  branchActiveSlotUnique: uniqueIndex('idx_experience_sessions_branch_slot').on(table.branchId, table.activeSlot),
  chatIdx: index('idx_experience_sessions_chat').on(table.chatId),
  branchIdx: index('idx_experience_sessions_branch').on(table.branchId),
}));

// ─── experience_steps ────────────────────────────────────────────────────────
// The strictly ordered action/effect-result/system journal. Each applied
// transition appends one row; replay reads this table to rebuild state or
// recalculate under new rules. `request_id` is unique per session (idempotency:
// a duplicate request returns the prior applied step, never a second apply).
export const experienceSteps = sqliteTable('experience_steps', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => experienceSessions.id, { onDelete: 'cascade' }),
  // Strictly increasing per session; defines journal order.
  sequence: integer('sequence').notNull(),
  // 'action' (a reduce move) | 'effect_result' (a durable effect's outcome
  // re-entering the reducer) | 'system' (host-only: start/interrupt/finish).
  kind: text('kind').notNull(),
  // Idempotency key for action/effect steps; null for system steps.
  requestId: text('request_id'),
  expectedRevision: integer('expected_revision'),
  appliedRevision: integer('applied_revision'),
  // Actor/controller snapshot (survives participant rename/delete).
  actorSnapshotJson: text('actor_snapshot_json'),
  inputJson: text('input_json'),
  emittedEventsJson: text('emitted_events_json').notNull().default('[]'),
  emittedEffectsJson: text('emitted_effects_json').notNull().default('[]'),
  // Hash of the authoritative state AFTER this step (integrity / divergence check).
  stateHash: text('state_hash'),
  message: text('message'),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  // Journal order is unique per session.
  sessionSequenceUnique: uniqueIndex('idx_experience_steps_session_sequence').on(table.sessionId, table.sequence),
  // request_id unique per session (idempotency net).
  sessionRequestUnique: uniqueIndex('idx_experience_steps_session_request').on(table.sessionId, table.requestId),
  sessionIdx: index('idx_experience_steps_session').on(table.sessionId),
}));

// ─── experience_effects ──────────────────────────────────────────────────────
// Durable model-effect records. The host persists a request as `pending`
// BEFORE running the capability work, so a process interruption never silently
// repeats an external call whose outcome is unknown. Restart reconciles a
// previously `running` effect to `unknown` (never directly back to `pending`);
// only an explicit user retry creates a new attempt (incrementing
// attempt_count), preserving the original effect id and audit history.
export const experienceEffects = sqliteTable('experience_effects', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => experienceSessions.id, { onDelete: 'cascade' }),
  // V1 capability kind: 'model' (atomic non-streaming generation).
  kind: text('kind').notNull(),
  // 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'.
  status: text('status').notNull().default('pending'),
  // The revision at which the reducer requested this effect.
  originatingRevision: integer('originating_revision').notNull(),
  requestJson: text('request_json').notNull(),
  resultJson: text('result_json'),
  error: text('error'),
  attemptCount: integer('attempt_count').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  sessionIdx: index('idx_experience_effects_session').on(table.sessionId),
  // Restart scans for in-flight effects to reconcile to 'unknown'.
  statusIdx: index('idx_experience_effects_status').on(table.status),
}));

// ─── experience_context_bundles ──────────────────────────────────────────────
// One frozen RP-context bundle per session (re-captured when the user changes
// the context mode). Independent from `chat_summaries`: capturing a context
// bundle never mutates the normal summary surface, and compact-summary
// generation is an explicit user action (never automatic). The selected-variant
// snapshots preserve alternating user/assistant identity (not flattened prose).
export const experienceContextBundles = sqliteTable('experience_context_bundles', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => experienceSessions.id, { onDelete: 'cascade' }),
  mode: text('mode').notNull(),
  branchFrontierRevision: integer('branch_frontier_revision'),
  messageFrontierPosition: integer('message_frontier_position'),
  variantsJson: text('variants_json'),
  compactSummaryJson: text('compact_summary_json'),
  characterSnapshotJson: text('character_snapshot_json'),
  personaSnapshotJson: text('persona_snapshot_json'),
  sourceHashesJson: text('source_hashes_json'),
  // Provider/model used for a generated compact summary (plain text — survives
  // provider-profile delete/rename, consistent with message_variants.model_id).
  providerProfileId: text('provider_profile_id'),
  modelId: text('model_id'),
  // Provenance of the RP-context SOURCE this bundle was frozen from (report
  // item 6). Plain text, no FK — a bundle is an immutable snapshot and must
  // survive source deletion. NULL = captured from the ambient host chat.
  sourceCharacterId: text('source_character_id'),
  sourceChatId: text('source_chat_id'),
  // Wave 3: persona-source provenance (the frozen user identity). Plain text,
  // no FK — same snapshot-isolation rationale as the character/chat ids above.
  sourcePersonaId: text('source_persona_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  // One current bundle per session (upserted on re-capture).
  sessionUnique: uniqueIndex('idx_experience_context_bundles_session').on(table.sessionId),
}));

// ─── experience_prompt_overrides ─────────────────────────────────────────────
// Two layers of user-authored prompt override: one GLOBAL row (scope_type =
// 'global', character_id NULL) and zero-or-one per character (scope_type =
// 'character'). Package prompts and per-session participant prompts are SEPARATE
// immutable layers (not here); editing an override affects new effects only,
// not already-persisted requests. See the fixed model prompt order in the plan.
export const experiencePromptOverrides = sqliteTable('experience_prompt_overrides', {
  id: text('id').primaryKey(),
  scopeType: text('scope_type').notNull(),
  characterId: text('character_id').references(() => characters.id, { onDelete: 'cascade' }),
  content: text('content').notNull().default(''),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  // One global + at most one per character. NULL character_id is distinct in
  // SQLite, so the single global row (scope 'global', character_id NULL) is
  // unique, and each (scope 'character', character_id) is unique.
  scopeCharacterUnique: uniqueIndex('idx_experience_prompt_overrides_scope_character').on(table.scopeType, table.characterId),
}));

// ─── experience_attachments ──────────────────────────────────────────────────
// Immutable queued/bound RP-result reports and alternating transcripts. Frozen
// at one revision; later events require an explicit add-to-report action (a
// queued snapshot never expands silently). Bound to a user message atomically
// (Wave 5); the hidden state checkpoint is retained as message metadata so a
// future branch from that message restores the EXACT hidden game state.
//
// session_id is plain text with NO FK: a bound attachment is historical RP
// metadata that must survive the session's own lifecycle (completion/reduction),
// mirroring the dice no-FK-snapshot rule. bound_message_id CASCADES: deleting
// the message deletes its bound attachment (explicit cleanup, IR-53).
export const experienceAttachments = sqliteTable('experience_attachments', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  branchId: text('branch_id').notNull().references(() => chatBranches.id, { onDelete: 'cascade' }),
  // NO FK — historical reference; survives the session lifecycle.
  sessionId: text('session_id').notNull(),
  sessionRevision: integer('session_revision').notNull(),
  // Monotonic queue revision (orders successive freezes within a session).
  queueRevision: integer('queue_revision').notNull(),
  // 'report' (public events) | 'transcript' (alternating Messenger dialogue).
  kind: text('kind').notNull(),
  publicEventsJson: text('public_events_json').notNull(),
  // Compact authoritative state checkpoint (hidden; restores on branch fork).
  hiddenStateCheckpointJson: text('hidden_state_checkpoint_json').notNull(),
  // Pinned source hashes (survive rules/visual delete).
  rulesSourceHash: text('rules_source_hash').notNull(),
  visualSourceHash: text('visual_source_hash'),
  // NULL while queued; set when bound to a committed user message.
  boundMessageId: text('bound_message_id').references(() => messages.id, { onDelete: 'cascade' }),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  sessionIdx: index('idx_experience_attachments_session').on(table.sessionId),
  messageIdx: index('idx_experience_attachments_message').on(table.boundMessageId),
  chatBranchIdx: index('idx_experience_attachments_chat_branch').on(table.chatId, table.branchId),
}));

// ═══ Experience copilot (EXPERIENCE_EDITOR_REFACTOR_PLAN, ER-3) ═══════════════
//
// Per-experience copilot conversation persistence. An "experience" is an
// interactive rules script; the copilot is the LLM pair-editor that helps
// author/refine it. Each experience owns MULTIPLE copilot sessions, ONE ACTIVE
// at a time: "New session" archives the current and opens a clean one, and
// archived sessions stay resumable (activate flips one back to active). This
// mirrors the owner's B-b1 decision in the plan's Sessions bullet.
//
// At-most-one-active invariant (two layers, mirroring how
// experience_sessions + VersionStore handle the single-active pattern):
//  - DB layer: a PARTIAL unique index on script_id WHERE archived_at IS NULL —
//    expressible in drizzle-orm 0.38.4's sqlite DSL via IndexBuilder.where().
//  - App layer: ExperienceCopilotStore archives same-script_id siblings inside
//    a synchronous transaction (startNewSession/activate) so two actives can
//    never coexist even momentarily.
//
// script_id is a soft link with NO FK: set once the draft experience is first
// saved (persisted as a real scripts row); until then draft_session_id
// identifies the in-progress work. Deleting a script never cascade-deletes
// copilot history (the snapshot/no-FK-source convention used throughout this
// runtime), and a thread can predate the script row it will eventually point at.
//
// Chat-owned threads (SIDECHAT_PLAN SC-0a): the same table also hosts agent
// threads owned by an RP chat branch instead of a script (the sidechat and,
// later, the director). Ownership is mutually exclusive per row — script rows
// set script_id, chat rows set chat_id + branch_id + agent_kind, drafts set
// neither. UNLIKE script_id, the chat-owner columns are real FKs with
// CASCADE: a branch (and its chat) is runtime state whose threads must not
// outlive it (the owner-confirmed branch-delete wording already promises
// sidechats die with their branch). agent_kind is the shared agent-shell kind
// registry slug (e.g. "sidechat-ooc") — stored on the row because a chat
// thread has no script to derive it from; NULL on script/draft rows, where
// the kind stays derived. Required whenever chat_id is set — enforced by the
// store (startNewChatSession takes it as a required parameter), not by a
// column constraint, because the same column must stay NULL for script rows.
// The at-most-one-active invariant is scoped per owner: the partial unique
// index below on (chat_id, branch_id, agent_kind) is the chat-owner twin of
// the script_id one, and the store archives only same-owner siblings.
export const experienceCopilotThreads = sqliteTable('experience_copilot_threads', {
  id: text('id').primaryKey(),
  // Soft link to the experience (scripts row). Nullable + set-on-first-save.
  // No FK — see the section comment above.
  scriptId: text('script_id'),
  // Identifies an unsaved draft session before the experience has a script_id.
  // Null once script_id is set.
  draftSessionId: text('draft_session_id'),
  // Chat-owner triple (SC-0a): set together on chat-owned threads, NULL on
  // script-owned and draft rows. Hard FK cascade — see the section comment.
  chatId: text('chat_id').references(() => chats.id, { onDelete: 'cascade' }),
  branchId: text('branch_id').references(() => chatBranches.id, { onDelete: 'cascade' }),
  // Agent-shell kind slug for chat-owned threads; NULL on script/draft rows
  // (their kind is derived from the script). Store-enforced required when
  // chat_id is set — never a column constraint, so script rows stay NULL.
  agentKind: text('agent_kind'),
  title: text('title').notNull().default(''),
  // NULL = the active session for this script_id; non-null ISO timestamp =
  // archived (resumable). The partial unique index below guarantees at most one
  // NULL-archived_at row per script_id.
  archivedAt: text('archived_at'),
  // Segmented context-usage metrics from the LAST turn (CM-2). JSON of the
  // `experienceCopilotContextMetricsSchema` shape (system/digest/history/total/
  // budget/reserve tokens + source + measuredAt). Nullable: null until the first
  // turn reports usage. Malformed JSON on read → null (logged), never fatal.
  contextMetricsJson: text('context_metrics_json'),
  // Pinned-context links (CX-1): JSON array of {targetType, targetId}. Always
  // written via JSON.stringify of validated links; read via a defensive parse
  // (malformed → [], logged, never fatal). Resolved by id at ASSEMBLY time —
  // never a stored content copy, so a pinned entity can never go stale.
  contextLinksJson: text('context_links_json').notNull().default('[]'),
  // The model's session-scoped checklist for this thread (copilot todo/ask
  // plan, TAG-2 — RESTORED in PM-7, owner ruling 2026-10-11, to live beside
  // the script-owned agent plan): JSON array of {title, status:
  // pending|active|completed|abandoned}. The model owns it (read-only for
  // the user); every `todo` tool call is a full-list rewrite. Nullable: null
  // until the first todo call. Malformed JSON on read → [] (logged, never
  // fatal) — same defensive-parse contract as context_links_json above.
  todoJson: text('todo_json'),
  // The provider/model the thread LAST used (persisted from the stream finish
  // path) — the compaction service (CM-5) reuses this pair when the manual
  // compact endpoint omits one. Nullable: null before the first turn.
  lastProviderProfileId: text('last_provider_profile_id'),
  lastModel: text('last_model'),
  // Auto-compact toggle (CM-6): 1 = on (default), 0 = off. Stored as int 0/1
  // (SQLite has no native boolean) and exposed as a boolean on the store row.
  autoCompact: integer('auto_compact').notNull().default(1),
  // Frozen-context sequencing (SIDECHAT_PLAN SC-1). next_seq: the next seq to
  // allocate for a CHAT-OWNED thread's rows (messages + context events),
  // read-and-incremented inside every append transaction so seq is gapless per
  // thread under the synchronous SQLite runtime. NULL on script/draft rows —
  // they never allocate seq and their message ordering stays created_at-based
  // (unchanged). rp_frontier_json: the RP-chat frontier the thread has frozen
  // (`AgentThreadRpFrontier`: lastPosition + selected variant map). NULL until
  // the first rp sync; written wholesale by setFrontier. Malformed JSON on read
  // → null (logged, never fatal) — the store's defensive-parse contract.
  nextSeq: integer('next_seq'),
  // AFP-8: invalidating history writes bump this transactionally via SQLite
  // triggers (messages AND events); proven suffix appends leave it unchanged.
  // Independent of updated_at, seq allocation and the model-context window.
  historyEpoch: integer('history_epoch').notNull().default(0),
  rpFrontierJson: text('rp_frontier_json'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  scriptIdIdx: index('idx_experience_copilot_threads_script').on(table.scriptId),
  // Chat-owner listing lookup (SC-0a): listSessionsForChat filters by the
  // (chat_id, branch_id) pair — the chat twin of scriptIdIdx above.
  chatBranchIdx: index('idx_experience_copilot_threads_chat_branch').on(table.chatId, table.branchId),
  // At-most-one-active invariant (DB layer): at most one row per script_id with
  // archived_at IS NULL. The `sql` template is used instead of `and(isNull(...),
  // isNotNull(...))` because `and()` returns `SQL | undefined`, which the
  // IndexBuilder.where(condition: SQL) signature rejects. script_id IS NOT NULL
  // is belt-and-suspenders (the index is already ON script_id, so NULL rows are
  // distinct anyway); kept to match the spec's WHERE clause verbatim.
  activeScriptUnique: uniqueIndex('idx_experience_copilot_threads_active_script')
    .on(table.scriptId)
    .where(sql`${table.archivedAt} IS NULL AND ${table.scriptId} IS NOT NULL`),
  // At-most-one-active invariant for chat owners (SC-0a): at most one active
  // thread per (chat_id, branch_id, agent_kind) triple. The same `sql`-template
  // form as the script index above (and for the same reason — `and()` returns
  // `SQL | undefined`, which IndexBuilder.where() rejects). Two agent kinds on
  // one branch, or the same kind on two branches, coexist by design; only the
  // exact triple is unique. agent_kind is store-required whenever chat_id is
  // set, so the triple has no NULL hole (script/draft rows are excluded by
  // chat_id IS NOT NULL).
  activeChatUnique: uniqueIndex('idx_experience_copilot_threads_active_chat')
    .on(table.chatId, table.branchId, table.agentKind)
    .where(sql`${table.archivedAt} IS NULL AND ${table.chatId} IS NOT NULL`),
}));

// ─── experienceCopilotMessages ────────────────────────────────────────────────
// The message history of a copilot thread — same conceptual shape as `messages`
// (role/content/tool_calls_json/tool_call_id) so a future turn-store adapts
// ~1:1. Append-only on the copilot turn loop; deleting a thread cascades its
// messages (ON DELETE CASCADE on the FK below).
export const experienceCopilotMessages = sqliteTable('experience_copilot_messages', {
  id: text('id').primaryKey(),
  threadId: text('thread_id').notNull().references(() => experienceCopilotThreads.id, { onDelete: 'cascade' }),
  role: text('role').notNull(),
  content: text('content').notNull().default(''),
  toolCallsJson: text('tool_calls_json'),
  toolCallId: text('tool_call_id'),
  // AP-28 (AGENT_SHELL_POLISH): the turn's reasoning, persisted onto the
  // FIRST assistant row the turn's persist pass writes (text row or
  // tool-call row). Same nullable pair as `message_variants` on the RP side:
  // text joined burst-by-burst in arrival order, duration = the summed
  // per-burst elapsed ms. Null on every other row and on turns without
  // reasoning; display-only — NEVER fed back into the model prompt
  // (`storeMessagesToHistory` reads neither column).
  reasoning: text('reasoning'),
  reasoningDurationMs: integer('reasoning_duration_ms'),
  // CA-4a2: stored Attachment[] JSON (images/files), shared across agent kinds.
  // NULL = no attachments; read through parseStoredAttachments, like RP rows.
  attachmentsJson: text('attachments_json'),
  // Frozen prompt snapshots belong to this message; legacy rows remain NULL.
  promptAttachmentsJson: text('prompt_attachments_json'),
  // Frozen-context seq (SIDECHAT_PLAN SC-1): allocated from the owning
  // thread's next_seq inside the append transaction on CHAT-OWNED threads, so
  // messages interleave with agent_thread_context_events rows on the merged
  // timeline. NULL on script/draft threads — their ordering stays created_at
  // + id (unchanged), and rows written before SC-1 stay NULL (legacy chat-owned
  // rows sort before all seq'd rows on the timeline).
  seq: integer('seq'),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  threadIdx: index('idx_experience_copilot_messages_thread').on(table.threadId),
  // Canonical merged order: NULL seq first, then seq/created_at/id. Also
  // serves both directions of keyset seeks and the insert trigger's head probe.
  feedSeekIdx: index('idx_experience_copilot_messages_feed_seek').on(table.threadId, table.seq, table.createdAt, table.id),
}));

// SQC-2a: stable integer FTS document identity, independent of the messages'
// implicit rowids (VACUUM may change those). All content remains canonical in
// experience_copilot_messages; the custom migration owns the derived source
// view, FTS virtual table and maintenance triggers, never sqliteTable shadows.
export const sidechatSearchDocuments = sqliteTable('sidechat_search_documents', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  messageId: text('message_id').notNull().unique().references(() => experienceCopilotMessages.id, {
    onDelete: 'cascade', onUpdate: 'cascade',
  }),
});

// ─── agentThreadContextEvents (SIDECHAT_PLAN SC-1) ──────────────────────────
// Frozen context events on agent threads: chat-state milestones (rp sync,
// variant attach, selection change, branch fork) recorded on the thread's
// timeline beside its messages, so the frozen context can be replayed in
// order (SC-3 reads the merged timeline). seq interleaves with
// experience_copilot_messages.seq — both are allocated from the owning
// thread's next_seq inside the append transaction (chat-owned threads only;
// script/draft threads have no RP chat to freeze and leave seq NULL).
// Deleting a thread cascades its events (the same convention as messages).
export const agentThreadContextEvents = sqliteTable('agent_thread_context_events', {
  id: text('id').primaryKey(),
  threadId: text('thread_id').notNull().references(() => experienceCopilotThreads.id, { onDelete: 'cascade' }),
  // Allocated for chat-owned threads; NULL for script/draft threads (SC-1).
  seq: integer('seq'),
  // Timeline kind — one of AGENT_THREAD_CONTEXT_EVENT_KINDS in the store.
  kind: text('kind').notNull(),
  // JSON payload; kind-specific shape, owned by the event's writer (SC-2c+).
  // Nullable: read defensively — malformed JSON skips the event from the
  // timeline (logged, never fatal).
  payloadJson: text('payload_json'),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  threadIdx: index('idx_agent_thread_context_events_thread').on(table.threadId),
  feedSeekIdx: index('idx_agent_thread_context_events_feed_seek').on(table.threadId, table.seq, table.createdAt, table.id),
}));

// ─── agentReviewRounds (AGENT_BACKGROUND_RUNS_PLAN BR-2a) ────────────────────
// One complete review per thread OR Co-Author chat, not per turn. Separate
// cascade FKs and an exactly-one CHECK prevent ambiguous/dangling ownership.
export const agentReviewRounds = sqliteTable('agent_review_rounds', {
  threadId: text('thread_id').unique().references(() => experienceCopilotThreads.id, { onDelete: 'cascade' }),
  chatId: text('chat_id').unique().references(() => chats.id, { onDelete: 'cascade' }),
  envelopeJson: text('envelope_json').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  ownerCheck: check('agent_review_rounds_one_owner', sql`(${table.threadId} IS NOT NULL AND ${table.chatId} IS NULL) OR (${table.threadId} IS NULL AND ${table.chatId} IS NOT NULL)`),
}));

// ─── agentPlans ──────────────────────────────────────────────────────────────
// One persisted agent plan belongs to each saved script. script_id is a soft
// link with NO FK: deleting a script never cascade-deletes copilot data, and
// its plan follows that same snapshot/no-FK-source convention.
export const agentPlans = sqliteTable('agent_plans', {
  id: text('id').primaryKey(),
  scriptId: text('script_id').notNull(),
  contentJson: text('content_json').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  scriptIdUnique: uniqueIndex('idx_agent_plans_script').on(table.scriptId),
}));

// ─── agentBranchPlans (SIDECHAT_PLAN SC-0h) ──────────────────────────────────
// One persisted agent plan belongs to each (chat, branch) pair — the chat-owned
// twin of agent_plans above. Unlike the script owner's soft link, both columns
// here are HARD FKs with CASCADE: a branch (and its chat) is runtime state
// whose plan must not outlive it — the same convention the SC-0a chat-owned
// copilot threads use. The unique index makes it one row per pair.
export const agentBranchPlans = sqliteTable('agent_branch_plans', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  branchId: text('branch_id').notNull().references(() => chatBranches.id, { onDelete: 'cascade' }),
  contentJson: text('content_json').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  chatBranchUnique: uniqueIndex('idx_agent_branch_plans_chat_branch').on(table.chatId, table.branchId),
}));

// ─── storyBranchDecks (DIRECTOR_DECK_CALENDAR_PLAN DK-3) ─────────────────────
// One persisted story deck belongs to each (chat, branch) pair — the
// deck-storage twin of agent_branch_plans above. Both columns are HARD FKs
// with CASCADE (a branch's deck must not outlive the branch, the same
// convention as every chat-owned table here); the unique index makes it one
// row per pair; the deck JSON lives in content_json.
export const storyBranchDecks = sqliteTable('story_branch_decks', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  branchId: text('branch_id').notNull().references(() => chatBranches.id, { onDelete: 'cascade' }),
  contentJson: text('content_json').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  chatBranchUnique: uniqueIndex('idx_story_branch_decks_chat_branch').on(table.chatId, table.branchId),
}));

// ─── messageStoryCards (DIRECTOR_DECK_CALENDAR_PLAN Wave 5 / DK-20b) ─────────
// Immutable card snapshot(s) bound atomically to a sent user message at send
// time (`cards_json` holds an ordered array of MessageStoryCardSnapshot). All
// three owner columns carry hard FKs with CASCADE so message/branch/chat
// deletes leave zero orphan rows; explicit deleteMessage restores any bound
// "event" cards back into the branch deck before deleting the message.
export const messageStoryCards = sqliteTable('message_story_cards', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  branchId: text('branch_id').notNull().references(() => chatBranches.id, { onDelete: 'cascade' }),
  messageId: text('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
  cardsJson: text('cards_json').notNull(),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  messageUnique: uniqueIndex('idx_message_story_cards_message').on(table.messageId),
  chatBranchIdx: index('idx_message_story_cards_chat_branch').on(table.chatId, table.branchId),
}));

// ─── agentKindSettings (SIDECHAT_PLAN SC-0d) ────────────────────────────────
// Per-agent-kind model binding + profile default: one row per kind id, the
// UI default a kind's shell boots with (the stream still takes its actual
// provider/model from each request — this is a remembered choice, not a
// server-side override). provider_profile_id follows the ui_settings
// dangling-policy precedent (copilot_provider_id & co.): NO FK — a deleted
// profile leaves a dangling id the adapter/UI resolves with a fallback
// rather than blocking the delete. Rows are born only from user PATCHes;
// a kind with no row reads the legacy ui_settings copilot pair (owner
// decision: nobody loses their choice; no seed SQL) — see the store.
// default_profile_id is SC-0f's column: stored here, consumed by SC-0f's
// stream profile resolution.
export const agentKindSettings = sqliteTable('agent_kind_settings', {
  agentKind: text('agent_kind').primaryKey(),
  providerProfileId: text('provider_profile_id'),
  modelName: text('model_name'),
  defaultProfileId: text('default_profile_id'),
  // AP-20: the kind's default for the NEW-session auto-compact toggle —
  // NULL = on (auto-compact was the pre-AP-20 effective behavior, so an
  // absent setting must not change it). Read at creation time by the two
  // new-session paths (adapter resolves the kind, reads this default, and
  // writes it onto the thread's auto_compact); the per-thread toggle is
  // authoritative afterwards — changing this column later never rewrites
  // existing threads. Stored 0/1 like threads.auto_compact; the store
  // resolves NULL → on at read (the legacy ui_settings pair fallback is
  // provider/model only — auto-compact never lived there, so every no-row
  // read is on alike).
  autoCompactDefault: integer('auto_compact_default'),
  updatedAt: text('updated_at').notNull(),
});

// ─── chatAgentSettings (SIDECHAT_PLAN SC-0f) ────────────────────────────────
// Per-(chat, agent-kind) settings — the chat-scoped twin of agent_kind_settings.
// One row per (chat, kind): the chat's OWN choice of copilot profile for that
// kind's threads in this chat ("use here", SC-0g), overriding the kind-wide
// default_profile_id. profile_id is a soft link with NO FK — the house
// dangling-id policy (cf. agent_kind_settings): a deleted profile row makes
// the stored id dangle, and the RESOLVER falls through to the next chain step
// at read time; the delete is never blocked. Deleting the chat cascades the
// rows away (FK ON DELETE cascade) — the settings live and die with the chat.
// DR-12 adds pending_profile_change_json: the profile-switch separator
// payload that could not be materialized as a timeline event at PATCH time
// (the pair had no active thread) — the next session creation for the pair
// consumes it. Server-written only; never on the HTTP wire.
export const chatAgentSettings = sqliteTable('chat_agent_settings', {
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  agentKind: text('agent_kind').notNull(),
  profileId: text('profile_id'),
  updatedAt: text('updated_at').notNull(),
  pendingProfileChangeJson: text('pending_profile_change_json'),
}, (table) => ({
  pk: primaryKey({ columns: [table.chatId, table.agentKind] }),
}));

// ─── agentProfileModels (DIRECTOR_MODE_PLAN DR-2 / M1) ──────────────────────
// One profile's OWN model choice. Keyed by (agent_kind, profile_id) — the
// kind must ride the key because built-in seed ids ("builtin",
// "builtin-director", …) are kind-SCOPED code seeds, never rows, so
// profile_id has no table to FK against (the same reason the profile chains
// key by kind). provider_profile_id follows the ui_settings /
// agent_kind_settings dangling-policy precedent: NO FK — a deleted provider
// leaves a dangling id the stream's resolution falls through to the request's
// pair (the existing chain), never a blocked delete. A row EXISTS only while
// an own model is set; no row = same as sidechat (the existing kind
// chain, byte-identical). Deleting a USER profile removes its row through the
// profile adapter's delete path; a built-in's row lives until cleared —
// model set/clear is a setting, not an edit (the read-only guard protects
// prompt/tools only). model_name NULL = the provider's default model at
// turn time.
export const agentProfileModels = sqliteTable('agent_profile_models', {
  agentKind: text('agent_kind').notNull(),
  profileId: text('profile_id').notNull(),
  providerProfileId: text('provider_profile_id').notNull(),
  modelName: text('model_name'),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.agentKind, table.profileId] }),
}));

// ─── builtinExperienceDismissals ─────────────────────────────────────────────
// Tombstone marker for a built-in experience the user explicitly deleted or
// unlinked. `seedBuiltinExperiences` (BE-3) is create-or-return WITHOUT memory
// of deletion: an absent built-in visual looks "not seeded yet", so a restart
// would re-create and re-bind it (resurrecting what the user removed). Writing
// a row here at delete/unbind time lets the seed skip ensure + re-bind for that
// built-in id. `visualStableKey` is kept for reference / a future restore; the
// authoritative dismissal key is `builtin_id` (the catalog id).
export const builtinExperienceDismissals = sqliteTable('builtin_experience_dismissals', {
  builtinId: text('builtin_id').primaryKey(),
  visualStableKey: text('visual_stable_key').notNull(),
  dismissedAt: text('dismissed_at').notNull(),
});

// ─── imageGenProfiles (IMAGE_GENERATION_PLAN IG-2) ─────────────────────
//
// Named image-generation profiles (design IMAGE_GENERATION_DESIGN) — the
// Providers-modal "image" category. Standalone entity, same rule as
// ttsProfiles/sttProfiles (NOT providerProfiles). Columns map 1:1 onto the
// `ImageGenProfile` domain interface: `backend` is the IMAGE_GEN_BACKENDS
// protocol slug (selects the server adapter; the frontend preset table maps
// its presets onto these slugs), `preset_id` is the UI-side preset slug kept
// for form round-tripping (nullable — Custom has none).
//
// IG-1 key rule (ST-1 applied): the API key lives in the typed `api_key`
// column — never inside JSON blobs; writes strip defensively, the wire layer
// reports `hasStoredApiKey`. The three JSON columns carry NO secret:
// default_params_json (ImageGenDefaultParams — all fields optional, the
// hardcoded-parameters ban means no code ships values), mode_size_presets_json
// (per-mode width/height), capabilities_json (adapter capability snapshot).
//
// No `is_default` pointer: unlike TTS/STT there is no generation-pipeline
// fallback here — the "active" image-gen profile is a chat-level consumer
// concern (fine-tuning chip / generation flow), not a store invariant.
export const imageGenProfiles = sqliteTable('image_gen_profiles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  backend: text('backend').notNull(),  // IMAGE_GEN_BACKENDS slug
  presetId: text('preset_id'),
  endpoint: text('endpoint').notNull(),
  apiKey: text('api_key'),
  modelId: text('model_id'),
  defaultParamsJson: text('default_params_json').notNull().default('{}'),
  // IF-7a: the sampler set the base defaultParams were last applied from
  // (the image_gen_model_settings.sampler_set_id twin at profile level —
  // provenance for the always-visible sets row while unbound).
  defaultParamsSetId: text('default_params_set_id'),
  modeSizePresetsJson: text('mode_size_presets_json').notNull().default('{}'),
  userSizesJson: text('user_sizes_json'),
  llmAssistEnabled: integer('llm_assist_enabled', { mode: 'boolean' }).notNull().default(false),
  llmProviderProfileId: text('llm_provider_profile_id'),
  llmModelId: text('llm_model_id'),
  // IMAGEGEN_ASSIST_REFUSAL_REPORT step 3: opt-in single silent assist
  // retry on a refused output (default OFF — the owner's "enabled
  // consciously" ruling).
  assistRetryOnRefusal: integer('assist_retry_on_refusal', { mode: 'boolean' }).notNull().default(false),
  // IPT-2 (IMAGE_PROMPT_TEMPLATES_PLAN): the profile's prompt-family
  // state. family_override = the manual pin (authoritative when set);
  // family_detected + family_detected_for_model = the last auto-detection
  // and the model it ran against (a current-model mismatch marks it stale
  // — freshness is judged by the consumer, never the row itself). The
  // derived read-model field familySource is NOT a column: it is computed
  // at read (override → manual, detected → auto, neither → none) so it
  // cannot drift from the columns it summarizes.
  familyOverride: text('family_override'),
  familyDetected: text('family_detected'),
  familyDetectedForModel: text('family_detected_for_model'),
  // IPT-2: the quality layer joins the prompt ONLY when explicitly on.
  qualityLayerEnabled: integer('quality_layer_enabled', { mode: 'boolean' }).notNull().default(false),
  capabilitiesJson: text('capabilities_json').notNull().default('{}'),
  // MR-12: the GLOBAL active-profile pointer (the tts/stt `isDefault`
  // twin; at most one row, store-maintained via `setDefault`).
  isDefault: integer('is_default').notNull().default(0),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  defaultIdx: index('idx_image_gen_profiles_default').on(table.isDefault),
  backendIdx: index('idx_image_gen_profiles_backend').on(table.backend),
}));

// ─── imageGenLinks ────────────────────────────────────────────────────
//
// Character-scoped image-gen profile binding (design: a profile may be global
// or tailored to specific characters) — junction instance of the TTS
// voice-map pattern (composite PK per profile+target pair, FK cascade on
// profile delete). No `mode` column: unlike the voice map there is no
// disable-per-target semantics in the image-gen design.
export const imageGenLinks = sqliteTable('image_gen_links', {
  imageGenProfileId: text('image_gen_profile_id').notNull().references(() => imageGenProfiles.id, { onDelete: 'cascade' }),
  targetType: text('target_type').notNull(),  // IMAGE_GEN_TARGET_TYPE slug
  targetId: text('target_id').notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.imageGenProfileId, table.targetType, table.targetId] }),
  targetIdx: index('idx_image_gen_links_target').on(table.targetType, table.targetId),
  profileIdx: index('idx_image_gen_links_profile').on(table.imageGenProfileId),
}));

// ─── imageGenModelFavorites (IMAGE_GENERATION_PLAN IG-12b) ────────────────
//
// Starred image models per profile — the LLM provider_model_favorites
// mechanic cloned for image profiles (design: "the image analog composes
// both"). Deviations from the provider twin are named in the domain type
// doc: no `scope` (single consumption surface), no `context_length` (no
// context concept); `label` keeps the catalog display-name enrichment.
export const imageGenModelFavorites = sqliteTable('image_gen_model_favorites', {
  id: text('id').primaryKey(),
  imageGenProfileId: text('image_gen_profile_id').notNull().references(() => imageGenProfiles.id, { onDelete: 'cascade' }),
  modelId: text('model_id').notNull(),
  label: text('label'),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  profileModelUnique: uniqueIndex('idx_image_gen_model_favorites_unique').on(table.imageGenProfileId, table.modelId),
}));

// ─── imageGenModelSettings ────────────────────────────────────────────────────
// Per-model image-field overlay (IG-12b, the LLM provider_model_settings
// mechanic): applied when the profile's selected model matches `modelId`,
// merged over the profile base. Absent fields in the JSON = inherit the
// profile base. Rows survive un-starring a model (favorites are bookmarks;
// overlays are config — the provider-twin comment verbatim).
export const imageGenModelSettings = sqliteTable('image_gen_model_settings', {
  id: text('id').primaryKey(),
  imageGenProfileId: text('image_gen_profile_id').notNull().references(() => imageGenProfiles.id, { onDelete: 'cascade' }),
  modelId: text('model_id').notNull(),
  /** Stringified ImageGenModelSettingsOverlay JSON. */
  settingsJson: text('settings_json').notNull(),
  /** The applied image-gen sampler set's id (IG-CF15, the LLM
   *  provider_profiles.sampler_set_id twin): provenance for the pane's set
   *  row, not a live link (copy-on-select — see ImageGenSamplerSetStore).
   *  Deliberately FK-less, same as the LLM column: drizzle-kit emits no ON
   *  DELETE on ALTER ADD COLUMN, and runtime FK enforcement would make set
   *  deletion throw instead of clearing; the clearing is app-level
   *  (ImageGenStore.clearSamplerSetReferences, LS-5e twin). */
  samplerSetId: text('sampler_set_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  profileModelUnique: uniqueIndex('idx_image_gen_model_settings_unique').on(table.imageGenProfileId, table.modelId),
}));

// ─── imageGenSamplerSets ──────────────────────────────────────────────────────
// Named image-gen sampler sets (IG-CF15, the sampler_sets LS-5a twin): a
// global library of inert sampler value bundles the image-gen per-model
// layer applies copy-on-select. Payload = the five scalar generation params
// (ImageGenSamplerSetPayload — no modeSizePresets: sizes are the model
// layer's own surface, IG-CF14). Same named-library precedent as
// sampler_sets: no links, no enabled flag.
export const imageGenSamplerSets = sqliteTable('image_gen_sampler_sets', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  /** Stringified ImageGenSamplerSetPayload JSON. */
  payloadJson: text('payload_json').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// IF-10: learned provider prompt caps. Providers (nanogpt observed) enforce
// per-model character limits on the image prompt that NO listing surface
// exposes — the cap is discoverable only from a `prompt_too_long` rejection
// (the message names the number). The learned row is advisory (never a
// send-block) and self-healing: a later SUCCESS with a longer composed
// prompt deletes the row (the provider raised the limit), a new rejection
// re-teaches it with the fresh number.
export const imageGenPromptCaps = sqliteTable('image_gen_prompt_caps', {
  backend: text('backend').notNull(),
  modelId: text('model_id').notNull(),
  maxPromptChars: integer('max_prompt_chars').notNull(),
  learnedAt: text('learned_at').notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.backend, table.modelId] }),
}));

// IF-20: last-good listing snapshots. Every successful live listing (the
// model catalog, the ComfyUI DiT sidecar folders) overwrites its row; the
// adapter serves the row — flagged stale — only when the live fetch fails,
// so a restarting server no longer empties the pickers. `kind` is an
// IMAGE_GEN_LISTING_SNAPSHOT_KINDS value; `payloadJson` is the listing as
// the live route returned it. Rows cascade with the profile and are cleared
// when its endpoint/backend changes (another server's files).
export const imageGenListingSnapshots = sqliteTable('image_gen_listing_snapshots', {
  imageGenProfileId: text('image_gen_profile_id').notNull().references(() => imageGenProfiles.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  payloadJson: text('payload_json').notNull(),
  fetchedAt: text('fetched_at').notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.imageGenProfileId, table.kind] }),
}));

// ─── imagePromptVariants ─────────────────────────────────────────────────────
// User-customized image prompt variants (IPT Wave 1 — IMAGE_PROMPT_TEMPLATES
// plan): OVERRIDES-ONLY storage. One row per (rowKey, family) the user has
// actually customized — the canon text lives in the authored assets
// (services/api/assets/image-*), and ABSENCE of a row means "use canon"
// (reset deletes the row; there is no tombstone). No profile machinery:
// the family pin/detection columns live on the image-gen profile (Wave 2),
// not here. `rowKey` is a generation-mode slug, or the literal "negative"
// for the shared negative row; `family` is a domain IMAGE_PROMPT_FAMILIES id.
export const imagePromptVariants = sqliteTable('image_prompt_variants', {
  id: text('id').primaryKey(),
  rowKey: text('row_key').notNull(),
  family: text('family').notNull(),
  /** The user's own template/body text (upsert replaces it in full). */
  body: text('body').notNull(),
  /** The user's own quality-layer text when customized; null = canon. */
  qualityText: text('quality_text'),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  rowKeyFamilyUnique: uniqueIndex('idx_image_prompt_variants_unique').on(table.rowKey, table.family),
}));

// ─── imagePromptProfiles ─────────────────────────────────────────────────────
//
// Independently living image prompt profiles (IF-1a — the IPT-1 rework of
// IMAGEGEN_FOLLOWUP_REPORT): a deliberate FORK of the service-prompt profile
// machinery (same columns, same store semantics — default row id "default"
// self-healed by ImagePromptProfileStore.ensureDefault(), read-only default,
// sortOrder for drag-reorder), kept as a SEPARATE collection from
// service_prompt_profiles and LLM presets (owner ruling 2026-09: kept as
// separate collections — see reports/IMAGEGEN_FOLLOWUP_REPORT.md).
// Overrides persist as JSON keyed by cell: "<rowKey>|<family>" →
// { body, qualityText? } (rowKey = generation-mode slug | "negative").
// Canon text still lives in authored assets; an absent cell = canon.
export const imagePromptProfiles = sqliteTable('image_prompt_profiles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  isDefault: integer('is_default').notNull().default(0),
  sortOrder: integer('sort_order').notNull().default(0),
  overrides: text('overrides').notNull().default('{}'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ─── tokenCounts ──────────────────────────────────────────────────────────────
// TOKEN_COUNT_ONCE_PLAN TC-1: ONE persisted token count per (exact text,
// tokenizer) so the server never encodes the same text twice for the same
// tokenizer, across restarts. `textHash` is the sha256 hex of the EXACT
// text and is OPAQUE to this table — the single derivation lives in the
// tokenizer service (TC-2); no prefix/length/fuzzy keys, so a cached count
// is never returned for a different string. `tokenizer` is the id of the
// tokenizer the ladder would actually use ("tiktoken:cl100k_base",
// "web:llama3.json", …), so a later tokenizer switch invalidates nothing by
// hand. Writes are INSERT OR IGNORE by design: a count is deterministic per
// (text, tokenizer), so a second write can never be a correction — first
// writer wins, a repeated put is a no-op.
export const tokenCounts = sqliteTable('token_counts', {
  textHash: text('text_hash').notNull(),
  tokenizer: text('tokenizer').notNull(),
  tokenCount: integer('token_count').notNull(),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.textHash, table.tokenizer] }),
}));

// OpenRouter dispatch facts are independent of messages and diagnostic traces.
export const openRouterRequests = sqliteTable('openrouter_requests', {
  requestId: text('request_id').primaryKey(),
  providerProfileId: text('provider_profile_id').notNull(),
  keyRevision: text('key_revision').notNull(),
  chatId: text('chat_id').references(() => chats.id),
  branchId: text('branch_id').references(() => chatBranches.id, { onDelete: 'set null' }),
  purpose: text('purpose').notNull(),
  sentAt: text('sent_at').notNull(),
  freeAttempt: integer('free_attempt', { mode: 'boolean' }).notNull(),
  generationId: text('generation_id'),
  provider: text('provider'),
  serviceTier: text('service_tier'),
  endpointTag: text('endpoint_tag'),
  cost: text('cost'),
  inputTokens: integer('input_tokens'),
  cacheReadTokens: integer('cache_read_tokens'),
  cacheWriteTokens: integer('cache_write_tokens'),
  cachePolicy: text('cache_policy', { enum: ['claude', 'gemini'] }),
  cacheRequestTtl: text('cache_request_ttl', { enum: ['5m', '1h'] }),
  cachePrefixIdentity: text('cache_prefix_identity'),
  cacheRouteTag: text('cache_route_tag'),
  cacheModel: text('cache_model'),
  cacheEventAt: integer('cache_event_at'),
  firstResponseAt: integer('first_response_at'),
  pinMismatch: integer('pin_mismatch', { mode: 'boolean' }),
}, (table) => ({
  generationIdIdx: uniqueIndex('idx_openrouter_requests_generation_id').on(table.generationId),
  chatIdIdx: index('idx_openrouter_requests_chat_id').on(table.chatId),
  freeAttemptsIdx: index('idx_openrouter_requests_free_attempts').on(table.providerProfileId, table.keyRevision, table.sentAt),
}));

// ─── openrouterCachePairObservations ───────────────────────────────────────────
// The implicit-cache report's step 3: one row per eligible comparable pair
// (the later request's id is the pair id, so a replayed or backfilled pair
// conflicts instead of counting twice — idempotency by construction). Hit
// counts, eligible totals and token reuse per elapsed-time band are DERIVED
// from these rows, never stored as counters. Rows carry no prompt text and no
// chat/branch identity: they are anonymous per-pool statistics, bounded by a
// per-pool cap and an ageing horizon the learner enforces on every write.
export const openrouterCachePairObservations = sqliteTable('openrouter_cache_pair_observations', {
  requestId: text('request_id').primaryKey(),
  /** The pool's own derived key (model + reported provider + reported tier +
   *  pair kind + context band + prefix band) — never a reference. */
  poolKey: text('pool_key').notNull(),
  /** The named elapsed-time band the pair's gap lands in (the learner's
   *  OPENROUTER_ELAPSED_BANDS edges; the band name is stored, the edges are
   *  code, so re-banding is a re-derivation and never a migration). */
  elapsedBand: text('elapsed_band').notNull(),
  /** Completion of the previous request → dispatch of the later one, in ms. */
  gapMs: integer('gap_ms').notNull(),
  /** Whether the later request reported a cache hit (cacheReadTokens > 0). */
  hit: integer('hit', { mode: 'boolean' }).notNull(),
  /** The later request's reported cached (reused) and total input tokens. */
  cachedTokens: integer('cached_tokens').notNull(),
  inputTokens: integer('input_tokens').notNull(),
  /** Epoch ms of the later request's dispatch — the pair's deterministic
   *  observation time, so a replay reconstructs the same row (settlement
   *  wall-clock would not). */
  observedAt: integer('observed_at').notNull(),
}, (table) => ({
  poolIdx: index('idx_openrouter_cache_pairs_pool').on(table.poolKey, table.observedAt),
}));

/** The persisted prefix fingerprint — a format version, truncated hashes,
 *  counts and byte lengths only (no prompt text by construction, like the
 *  in-memory shape it mirrors: services/api's OpenRouterPrefixFingerprint,
 *  which packages/db cannot import, so the structure is declared here and the
 *  learner passes its type structurally). `version` is the fingerprint format
 *  the row was written under; the learner ignores a stored observation of
 *  another version on restore instead of comparing it — hash width and head
 *  bound are part of the format, so a cross-version comparison is meaningless. */
export interface OpenRouterCacheFingerprintData {
  version: number;
  head: string[];
  messages: number;
  headBytes: number;
  headMessageBytes: number[];
  settings: string;
}

// ─── openrouterCacheLatestObservations ─────────────────────────────────────────
// The latest settled observation of each branch — the one step 2 pairs the
// next request with and the display of step 5 counts from — persisted so a
// pair can span a restart. One row per branch; both FKs cascade, so deleting
// a chat leaves nothing behind (no trigger needed, unlike the ledger, whose
// chat FK predates cascading use). Carries the pair-deciding facts and the
// fingerprint hashes; no prompt text.
export const openrouterCacheLatestObservations = sqliteTable('openrouter_cache_latest_observations', {
  branchId: text('branch_id').primaryKey().references(() => chatBranches.id, { onDelete: 'cascade' }),
  chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  requestId: text('request_id').notNull(),
  purpose: text('purpose', { enum: ['chat', 'warm'] }).notNull(),
  /** Set for a warm row: the manual lane's click or an automatic lane's read. */
  warmKind: text('warm_kind', { enum: ['manual', 'automatic'] }),
  /** The model the request named in its body ("" where the dispatch had none). */
  model: text('model').notNull(),
  providerProfileId: text('provider_profile_id').notNull(),
  keyRevision: text('key_revision').notNull(),
  /** The route the request pinned; null on an unpinned request. */
  routeTag: text('route_tag'),
  /** Epoch ms: dispatch and completion of the observation (the gap to the
   *  next request is arithmetic on these). */
  sentAt: integer('sent_at').notNull(),
  completedAt: integer('completed_at').notNull(),
  /** The receipt facts the pair rules read. */
  ok: integer('ok', { mode: 'boolean' }).notNull(),
  inputTokens: integer('input_tokens'),
  cacheReadTokens: integer('cache_read_tokens'),
  provider: text('provider'),
  serviceTier: text('service_tier'),
  pinMismatch: integer('pin_mismatch', { mode: 'boolean' }),
  /** The pool key of the last eligible pair whose later member belonged to
   *  this branch. The row persists at EVERY settle, so the latest observation
   *  is often not itself an eligible pair's later member (a miss, a failed
   *  request) — this carried key is what names the pool the branch was
   *  learning from. Null until a first eligible pair lands. */
  lastPairPoolKey: text('last_pair_pool_key'),
  /** The keyed prefix fingerprint — format version, truncated hashes and byte counts, no text. */
  fingerprintJson: text('fingerprint_json', { mode: 'json' }).$type<OpenRouterCacheFingerprintData>().notNull(),
}, (table) => ({
  chatIdIdx: index('idx_openrouter_cache_latest_chat_id').on(table.chatId),
}));

// ─── openrouterCacheFingerprintKeys ────────────────────────────────────────────
// The prefix fingerprints' HMAC secret, persisted once and generated on first
// use, so a fingerprint computed before a restart stays comparable with one
// computed after it (report step 3). Singleton row; install-local telemetry
// state — NOT a credential, deliberately outside SECRET_COLUMNS, so backups
// carry it and restored observations remain comparable.
export const openrouterCacheFingerprintKeys = sqliteTable('openrouter_cache_fingerprint_keys', {
  id: text('id').primaryKey(),
  secret: text('secret').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});
