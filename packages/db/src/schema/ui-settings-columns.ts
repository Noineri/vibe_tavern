import { integer, text } from 'drizzle-orm/sqlite-core';
import { MODEL_ORACLE_DEFAULTS, type ReasoningEffortFallbackDirection } from '@vibe-tavern/domain';

export const uiSettingsStarPromptColumns = {
  // One flag silences both the first-run welcome strip and the periodic modal.
  // userMessageCount is server-owned and monotonic; nextStarPromptAt is the
  // count at which the modal is due; starPromptDeferrals selects the backoff
  // interval and is stored rather than derived, because a suppression guard can
  // let the count run past the due point before the modal ever opens.
  githubStarred: integer('github_starred', { mode: 'boolean' }).notNull().default(false),
  userMessageCount: integer('user_message_count').notNull().default(0),
  nextStarPromptAt: integer('next_star_prompt_at').notNull().default(10),
  starPromptDeferrals: integer('star_prompt_deferrals').notNull().default(0),
};

export const uiSettingsFeatureColumns = {
  // Experience-copilot generation binding — app-wide, same semantics as the
  // Co-Author binding (null/dangling → the shell falls back to the first
  // available profile; no DB-level FK).
  copilotProviderId: text('copilot_provider_id'),
  copilotModelName: text('copilot_model_name'),
  // Service prompt profiles — globally active profile id (SP-2). Null/dangling
  // → Default profile (id "default") is used. No DB-level FK — mirrors
  // coauthor/copilot bindings.
  activeServicePromptProfileId: text('active_service_prompt_profile_id'),
  // Image prompt profiles (IF-1a) — same pointer semantics as the service
  // prompt profile pointer above, for the separately-living image prompt
  // profile collection. Null/dangling → Default (id "default").
  activeImagePromptProfileId: text('active_image_prompt_profile_id'),
  // One-time marker (IF-1a): the global-variant → image-profile migration
  // has completed (existing image_prompt_variants rows were snapshotted into
  // an "Imported" profile and it was made active — nothing is lost). False on
  // fresh and pre-IF-1a installs; written once by the startup hook, never reset.
  imagePromptVariantsMigrated: integer('image_prompt_variants_migrated', { mode: 'boolean' }).notNull().default(false),
  // One-time marker (SP-7): the preset→profile service-prompt migration has
  // completed. False on fresh installs (migration runs, finds nothing, flips
  // to true) and on pre-SP-7 upgrades (migration snapshots preset overrides
  // into named profiles). Written once by the startup hook, never reset.
  servicePromptPresetMigrated: integer('service_prompt_preset_migrated', { mode: 'boolean' }).notNull().default(false),
  /** One-time stock sampler-set seed marker (IF-7b): flips when the four
   *  built-in preset rows were created — deletes AFTER that stick (the
   *  seed never resurrects rows; the preset-to-profile marker
   *  convention). */
  stockImageGenSamplerSetsSeeded: integer('stock_image_gen_sampler_sets_seeded', { mode: 'boolean' }).notNull().default(false),
  /** One-time fleet workflow sampler-set seed marker (IF-12a): separate
   * from IF-7b so upgrades receive these six rows once while later deletes
   * still stick. */
  stockImageGenFleetSamplerSetsSeeded: integer('stock_image_gen_fleet_sampler_sets_seeded', { mode: 'boolean' }).notNull().default(false),
  /** One-time backfill marker (IF-19b): the Krea 2 / Anima stock rows
   * seeded before they carried a base workflow receive their
   * `workflowFamily` once; a later user edit of that field sticks. */
  stockImageGenSetWorkflowFamiliesBackfilled: integer('stock_image_gen_set_workflow_families_backfilled', { mode: 'boolean' }).notNull().default(false),
  // STT scenario pointers (STT_PLAN ST-1): the profile used by dictation
  // (mic → transcript) and by voice-message transcription respectively; may
  // point at the same profile. Null → the isDefault fallback profile / no
  // transcription. No DB-level FK — mirrors coauthor/copilot/service-prompt
  // bindings (a dangling id resolves back to the fallback rather than
  // blocking the profile delete).
  activeDictationProfileId: text('active_dictation_profile_id'),
  activeVoiceMessageProfileId: text('active_voice_message_profile_id'),

  // Network access is opt-in; the fallback direction also applies to cached facts.
  modelCatalogAutoRefresh: integer('model_catalog_auto_refresh', { mode: 'boolean' }).notNull().default(MODEL_ORACLE_DEFAULTS.modelCatalogAutoRefresh),
  modelCatalogUseProxy: integer('model_catalog_use_proxy', { mode: 'boolean' }).notNull().default(MODEL_ORACLE_DEFAULTS.modelCatalogUseProxy),
  reasoningEffortFallbackDirection: text('reasoning_effort_fallback_direction').$type<ReasoningEffortFallbackDirection>().notNull().default(MODEL_ORACLE_DEFAULTS.reasoningEffortFallbackDirection),
  // Global image-description preference (NI-22, NETWORK_AND_IMAGE_SETTINGS_PLAN
  // Wave 2): the WHOLE atomic setting as one JSON-encoded ImageDescriptionSelection
  // ({ mode, target: {providerProfileId, model} | null }) — never two
  // independently edited provider/model pointers. Three stored states stay
  // distinct: SQL NULL is the old-settings compatibility sentinel (legacy
  // unset — a new install invents no model; on upgrade the current profile's
  // own legacy visionModel assignment stays in force until explicit
  // adoption), a record with a complete target pair is adopted, and a record
  // with target: null is an explicit clear that never re-enables legacy
  // assignments. Plain text rather than drizzle's json mode so the store's
  // typed codec owns encode/decode: a corrupt stored value degrades to the
  // NULL sentinel on read instead of throwing at driver mapping.
  imageDescriptionSetting: text('image_description_setting'),
};
