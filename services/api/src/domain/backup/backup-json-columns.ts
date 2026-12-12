/**
 * The JSON-column verdict table (DATA_BACKUP_RESTORE_PLAN BR-8b).
 *
 * Ids may sit inside JSON columns; this module is the ONE classification of
 * every JSON-storing column of every table of backup class `content` or
 * `traces`: either a declared reference site with its JSON shape (the merge
 * engine rewrites an arriving row's document through it), or a named reason
 * the column carries no root-entity id. The guard
 * (`findBackupInventoryViolations` in backup-inventory-guard.ts — the module
 * backup-inventory.ts extracted its rules into) turns a new JSON
 * column without a verdict into a red test, so a reference hidden in JSON can
 * no longer be missed by a merge.
 *
 * Recognition: JSON storage follows the schema convention — plain `text` (or
 * blob) columns named `*_json` (`packages/db/src/db-schema.ts`). The guard
 * derives the column list from the freshly migrated schema facts themselves,
 * so a new `*_json` column is seen on the day it is added. Three columns
 * store JSON without the suffix; they are declared in
 * `JSON_COLUMN_NAME_EXCEPTIONS` and existence-checked like every other
 * declaration — a JSON column outside the convention must join that list to
 * be seen, never silently.
 *
 * Every site below was confirmed by reading the code that writes and reads
 * its column (the store parsers and the domain writers are named in the
 * notes); a shape the code does not declare is not rewritten.
 *
 * Snapshot-vs-live is the schema's own semantics, the same rule the scalar
 * registry applies: columns whose readers never resolve the stored ids
 * against a current table (frozen trace payloads, runtime journals, feed
 * provenance, frozen prompt snapshots) are non-entity verdicts on purpose —
 * they survive source lifecycle changes by design. Live bindings a consumer
 * resolves at read time are sites.
 */

// ─── Site shapes ─────────────────────────────────────────────────────────────

/** One value path into a parsed JSON document: the string values found at the
 *  path are ids of `root`, rewritten through that root's id map. Segments walk
 *  from the document root; the segment `[]` walks every array item at that
 *  position (mid-path for object items, final when the items ARE the ids).
 *  `when` narrows the rewrite to items whose sibling string field matches —
 *  the JSON twin of the scalar registry's polymorphic discriminator. */
export interface JsonIdPath {
	readonly path: readonly string[];
	readonly root: string;
	readonly when?: { readonly field: string; readonly equals: readonly string[] };
}

/** The object found at the path is a map whose KEYS are ids of `root`
 *  (`chats.script_state_json` is keyed by script id,
 *  `chat_branches.lore_activation_state_json` by lore entry id). */
export interface JsonKeyMap {
	readonly path: readonly string[];
	readonly root: string;
}

/** The object found at the path is a map whose keys AND string values are ids
 *  (`experience_copilot_threads.rp_frontier_json`'s `selected` maps message
 *  ids to variant ids). */
export interface JsonKeyValueMap {
	readonly path: readonly string[];
	readonly keyRoot: string;
	readonly valueRoot: string;
}

/** A declared JSON reference site: one column, the shapes of the root-entity
 *  ids it carries, and where the knowledge came from. */
export interface JsonReferenceSite {
	readonly table: string;
	readonly column: string;
	readonly paths?: readonly JsonIdPath[];
	readonly keyMaps?: readonly JsonKeyMap[];
	readonly keyValueMaps?: readonly JsonKeyValueMap[];
	/** Legacy rows stored a bare array of ids of this root (lifted on read by
	 *  the store parser) — the rewriter maps those items too. */
	readonly legacyBareIdArrayRoot?: string;
	readonly note: string;
}

/**
 * The declared sites. Ids the code resolves LIVE at read time; everything
 * else is a non-entity verdict below. `assets` is the file-store pseudo-root
 * (no table) — its map is seeded by the merge engine's flat-asset phase, and
 * a mapped id (a relocated file) drags every naming document along.
 */
export const JSON_REFERENCE_SITES: readonly JsonReferenceSite[] = [
	{
		table: "chats",
		column: "coauthor_lorebook_ids_json",
		paths: [
			{ path: ["[]", "targetId"], root: "characters", when: { field: "targetType", equals: ["character"] } },
			{ path: ["[]", "targetId"], root: "personas", when: { field: "targetType", equals: ["persona"] } },
			{ path: ["[]", "targetId"], root: "lorebooks", when: { field: "targetType", equals: ["lorebook"] } },
			{ path: ["[]", "targetId"], root: "scripts", when: { field: "targetType", equals: ["script"] } },
		],
		legacyBareIdArrayRoot: "lorebooks",
		note: "CE-C1 pinned-context links, resolved by id at prompt expansion (chat-store parseContextLinks); legacy CA-13 rows are bare lorebook id strings lifted on read.",
	},
	{
		table: "chats",
		column: "script_state_json",
		keyMaps: [{ path: [], root: "scripts" }],
		note: "Per-script state buckets keyed by script id — the sandbox reads scriptState[script.id] live every turn (script-sandbox); bucket values are opaque script-owned state, not ids.",
	},
	{
		table: "chats",
		column: "auto_summary_config_json",
		paths: [{ path: ["providerProfileId"], root: "provider_profiles" }],
		note: "AutoSummaryConfig.providerProfileId — the secondary summary provider, resolved live at generation (domain entities AutoSummaryConfig).",
	},
	{
		table: "chats",
		column: "insights_config_json",
		paths: [
			{ path: ["diceScriptIds", "[]"], root: "scripts" },
			{ path: ["tracker", "providerProfileId"], root: "provider_profiles" },
		],
		note: "InsightsConfig.diceScriptIds (null = resolver union; the array names exactly those scripts, resolved live at roll time) and the scene tracker's pinned generation provider.",
	},
	{
		table: "chats",
		column: "insights_objective_state_json",
		paths: [
			{ path: ["providerProfileId"], root: "provider_profiles" },
			{ path: ["planProjectedFromBranchId"], root: "chat_branches" },
		],
		note: "ObjectiveState's pinned insight provider and the branch whose plan drives the goals (story-plan sync follows it live).",
	},
	{
		table: "chats",
		column: "insights_current_scene_json",
		paths: [{ path: ["variantId"], root: "message_variants" }],
		note: "The chat-level scene cache names the selected variant the record belongs to (SceneTrackerRecord.variantId — the ownership identity).",
	},
	{
		table: "chat_branches",
		column: "lore_activation_state_json",
		keyMaps: [{ path: [], root: "lore_entries" }],
		note: "LoreActivationState keyed by lore entry id — the activation engine reads and commits sticky/cooldown turns per entry id live (lore-activation-engine).",
	},
	{
		table: "lore_entries",
		column: "character_filter_json",
		paths: [{ path: ["[]", "id"], root: "characters" }],
		note: "CharacterFilterEntry[] — id is a CharacterId or null (a name-only ghost; ghosts match by name, null skips the rewrite).",
	},
	{
		table: "message_variants",
		column: "scene_tracker_json",
		paths: [{ path: ["variantId"], root: "message_variants" }],
		note: "The canonical scene record's variantId restates its OWN row's identity — a re-id'd variant carries its record under the new id.",
	},
	{
		table: "messages",
		column: "attachments_json",
		paths: [
			{ path: ["[]", "assetId"], root: "assets" },
			{ path: ["[]", "imageGen", "profileId"], root: "image_gen_profiles" },
		],
		note: "Attachment.assetId names the flat data/assets file (served live by /api/assets/:id — a relocated file drags the reference) and imageGen.profileId is the regeneration target (asset-service upload, attachment.ts).",
	},
	{
		table: "message_variants",
		column: "attachments_json",
		paths: [
			{ path: ["[]", "assetId"], root: "assets" },
			{ path: ["[]", "imageGen", "profileId"], root: "image_gen_profiles" },
		],
		note: "IG-18a slot-variant attachments — the messages table's shape verbatim.",
	},
	{
		table: "experience_sessions",
		column: "participants_json",
		paths: [
			{ path: ["[]", "providerProfileId"], root: "provider_profiles" },
			{ path: ["[]", "characterId"], root: "characters" },
		],
		note: "ExperienceParticipant seats — a model seat pins its provider profile (resolved at effect time, IR-70E) and its live library character id (per-character prompt-override lookup, report item 6b).",
	},
	{
		table: "experience_copilot_threads",
		column: "context_links_json",
		paths: [
			{ path: ["[]", "targetId"], root: "characters", when: { field: "targetType", equals: ["character"] } },
			{ path: ["[]", "targetId"], root: "personas", when: { field: "targetType", equals: ["persona"] } },
			{ path: ["[]", "targetId"], root: "lorebooks", when: { field: "targetType", equals: ["lorebook"] } },
			{ path: ["[]", "targetId"], root: "scripts", when: { field: "targetType", equals: ["script"] } },
			{ path: ["[]", "targetId"], root: "prompt_presets", when: { field: "targetType", equals: ["prompt_preset"] } },
		],
		note: "CX-1 pinned-context links, resolved by id at assembly time (experience-copilot-row-parse); `skill` targets are skill-catalog ids (files on disk), not root entities — untouched.",
	},
	{
		table: "experience_copilot_threads",
		column: "rp_frontier_json",
		keyValueMaps: [{ path: ["selected"], keyRoot: "messages", valueRoot: "message_variants" }],
		note: "AgentThreadRpFrontier.selected maps message id → variant id; the next sync diffs the frontier against live message ids, so an unre-written map would re-sync the whole merged chat and throw the frozen-lookup miss.",
	},
	{
		table: "agent_thread_context_events",
		column: "payload_json",
		paths: [
			{ path: ["messages", "[]", "id"], root: "messages" },
			{ path: ["messages", "[]", "variantId"], root: "message_variants" },
			{ path: ["messageId"], root: "messages" },
			{ path: ["previous", "variantId"], root: "message_variants" },
			{ path: ["current", "variantId"], root: "message_variants" },
		],
		note: "rp_sync freezes messages[].id/variantId, selection_changed freezes messageId + previous/current.variantId (rp-sync payload writers; the frozen-lookup resolves by these ids). variants_attached / branch_forked carry no ids; profile_changed's from/to name built-in catalog ids for web-side localization, never rows — untouched.",
	},
	{
		table: "experience_copilot_messages",
		column: "attachments_json",
		paths: [
			{ path: ["[]", "assetId"], root: "assets" },
			{ path: ["[]", "imageGen", "profileId"], root: "image_gen_profiles" },
		],
		note: "CA-4a2 stored Attachment[] — the messages table's shape verbatim.",
	},
] as const;

// ─── Non-entity JSON columns ─────────────────────────────────────────────────

export interface JsonNonEntityColumn {
	readonly table: string;
	readonly column: string;
	readonly reason: string;
}

/**
 * Every other JSON column of a content/traces table, each with the reason it
 * carries no root-entity id. Traces-family columns are frozen payload history
 * (only the traces table's declared FK columns are live references); runtime
 * journals and frozen snapshots survive source lifecycle changes by design —
 * the same snapshot rule the scalar registry applies (dice_rolls' snapshot
 * columns, experience sessions' pinned sources).
 */
export const JSON_NON_ENTITY_COLUMNS: readonly JsonNonEntityColumn[] = [
	// characters — SillyTavern card fields and crop geometry
	{ table: "characters", column: "alternate_greetings_json", reason: "greeting texts" },
	{ table: "characters", column: "character_book_json", reason: "verbatim imported ST card book payload — the VT lorebook is a separate row" },
	{ table: "characters", column: "extensions_json", reason: "opaque ST card extension fields — no declared shape, never read as ids" },
	{ table: "characters", column: "tags_json", reason: "tag strings" },
	{ table: "characters", column: "st_original_json", reason: "verbatim original ST card — lossless export payload" },
	{ table: "characters", column: "avatar_crop_json", reason: "crop geometry percentages" },
	{ table: "character_versions", column: "content_json", reason: "the version's materialized VtfCharacterContent document set — profile fields, greetings, extensions verbatim" },
	{ table: "personas", column: "pronoun_forms_json", reason: "pronoun declension forms" },
	{ table: "personas", column: "avatar_crop_json", reason: "crop geometry percentages" },
	{ table: "character_assets", column: "avatar_crop_json", reason: "crop geometry percentages" },
	{ table: "coauthor_modules", column: "skill_ids_json", reason: "skill catalog ids (files on disk)" },
	{ table: "coauthor_modules", column: "tool_set_json", reason: "tool slugs + config" },
	{ table: "copilot_profiles", column: "skill_ids_json", reason: "skill catalog ids (files on disk)" },
	{ table: "copilot_profiles", column: "tool_set_json", reason: "tool slugs + config" },
	{ table: "lorebooks", column: "extensions_json", reason: "opaque ST book extension fields" },
	{ table: "lore_entries", column: "keys_json", reason: "activation keyword strings" },
	{ table: "lore_entries", column: "secondary_keys_json", reason: "secondary keyword strings" },
	{ table: "lore_entries", column: "triggers_json", reason: "trigger strings" },
	{ table: "lore_entries", column: "match_sources_json", reason: "match-source enum values" },
	{ table: "lore_entries", column: "metadata_json", reason: "free-form entry metadata (caseFormsKeys, outlet names) — no declared shape" },
	{ table: "scripts", column: "extensions_json", reason: "opaque ST script extension fields" },
	{ table: "regex_presets", column: "trim_strings_json", reason: "trim strings" },
	{ table: "regex_presets", column: "placement_json", reason: "ST placement codes" },
	{ table: "service_prompt_profiles", column: "overrides", reason: "prompt text overrides keyed by field" },
	{ table: "prompt_presets", column: "ai_assistant_prompts", reason: "assistant prompt texts" },
	{ table: "prompt_presets", column: "custom_injections_json", reason: "ST-parity injection cards — depth/role/text" },
	{ table: "prompt_presets", column: "prompt_order_json", reason: "ST prompt block order — block identifiers, not VT entity ids" },
	{ table: "prompt_presets", column: "generation_format_json", reason: "generation format DSL" },
	{ table: "tts_profiles", column: "config_json", reason: "backend config bag — keys are never stored inside JSON (the typed api_key column); the provider binding is the provider_ref column site" },
	{ table: "stt_profiles", column: "config_json", reason: "backend config bag (endpoint/model/language) — the typed api_key column carries the secret" },
	{ table: "sampler_sets", column: "payload_json", reason: "sampler value bundle" },
	{ table: "format_templates", column: "payload_json", reason: "format DSL payload" },
	{ table: "provider_profiles", column: "generation_format_json", reason: "generation format DSL" },
	{ table: "provider_profiles", column: "openrouter_model_preferences_json", reason: "route pin / cache / warming preferences" },
	{ table: "provider_profiles", column: "stop_sequences_json", reason: "stop sequences" },
	{ table: "provider_profiles", column: "banned_strings_json", reason: "antislop phrase list" },
	{ table: "provider_profiles", column: "logit_bias_json", reason: "token biases" },
	{ table: "provider_profiles", column: "dry_sequence_breakers_json", reason: "DRY sequence breakers" },
	{ table: "messages", column: "tool_calls_json", reason: "LLM tool-call payloads — tool-call ids and model-generated args" },
	{ table: "message_variants", column: "tool_calls_json", reason: "LLM tool-call payloads" },
	{ table: "dice_rolls", column: "attempts_json", reason: "snapshot payload — deliberately self-contained like the roll's own snapshot columns" },
	{ table: "dice_rolls", column: "final_json", reason: "snapshot payload — the final adjudication envelope" },
	{ table: "message_story_cards", column: "cards_json", reason: "card snapshots — deck-internal card ids and catalog keys" },
	{ table: "story_branch_decks", column: "content_json", reason: "deck payload — deck-internal card ids and catalog keys" },
	{ table: "chat_agent_settings", column: "pending_profile_change_json", reason: "profile-switch feed separator — frozen from/to display names; the ids localize built-in catalog names only and are never resolved" },
	{ table: "agent_plans", column: "content_json", reason: "plan tasks — internal task ids, titles, story stamps" },
	{ table: "agent_branch_plans", column: "content_json", reason: "plan tasks — internal task ids" },
	{ table: "agent_review_rounds", column: "envelope_json", reason: "review activities — frozen feed/card material (toolCallIds, permission card display fields); ids are never re-resolved" },
	// prompt_traces — the trace record is frozen payload history
	{ table: "prompt_traces", column: "token_accounting_json", reason: "trace payload history — token counts" },
	{ table: "prompt_traces", column: "activated_lore_entries_json", reason: "trace payload history — display of what activated; nothing resolves these ids against current rows" },
	{ table: "prompt_traces", column: "activated_lore_detail_json", reason: "trace payload history — per-entry activation reasons for the trace viewer" },
	{ table: "prompt_traces", column: "overflowed_lorebooks_json", reason: "trace payload history — overflow report" },
	{ table: "prompt_traces", column: "retrieved_memories_json", reason: "trace payload history — frozen retrieval hits with their content" },
	{ table: "prompt_traces", column: "script_injections_json", reason: "trace payload history — frozen injection record" },
	{ table: "prompt_traces", column: "sent_config_json", reason: "trace payload history — the sent generation config" },
	{ table: "prompt_traces", column: "assembled_layers_json", reason: "trace payload history — compressed (compressTraceText) assembled-prompt snapshot; the trace exists to show exactly what was sent" },
	{ table: "prompt_traces", column: "final_payload_json", reason: "trace payload history — compressed final payload snapshot" },
	{ table: "prompt_traces", column: "provider_response_json", reason: "trace payload history — compressed vendor response snapshot" },
	{ table: "experience_chat_configs", column: "capability_grants_json", reason: "capability slugs" },
	{ table: "experience_sessions", column: "initial_settings_json", reason: "kernel state — package-defined session state, internal runtime ids only" },
	{ table: "experience_sessions", column: "current_state_json", reason: "kernel state — reduced authoritative state, internal runtime ids only" },
	{ table: "experience_sessions", column: "capability_grants_json", reason: "capability slugs" },
	{ table: "experience_steps", column: "actor_snapshot_json", reason: "runtime journal snapshot — survives participant rename/delete by design" },
	{ table: "experience_steps", column: "input_json", reason: "runtime journal — the action input (args)" },
	{ table: "experience_steps", column: "emitted_events_json", reason: "runtime journal — emitted events" },
	{ table: "experience_steps", column: "emitted_effects_json", reason: "runtime journal — emitted effects" },
	{ table: "experience_effects", column: "request_json", reason: "durable effect payload — viewer is a session-internal participant seat id" },
	{ table: "experience_effects", column: "result_json", reason: "durable effect outcome — action/text result" },
	{ table: "experience_context_bundles", column: "variants_json", reason: "frozen RP material — content snapshots whose ids are traceability only (the bundle exists to survive source changes)" },
	{ table: "experience_context_bundles", column: "compact_summary_json", reason: "frozen ephemeral summary — content only" },
	{ table: "experience_context_bundles", column: "character_snapshot_json", reason: "frozen identity snapshot — survives source deletion by design" },
	{ table: "experience_context_bundles", column: "persona_snapshot_json", reason: "frozen identity snapshot" },
	{ table: "experience_context_bundles", column: "source_hashes_json", reason: "frozen source hashes" },
	{ table: "experience_attachments", column: "public_events_json", reason: "frozen RP report events" },
	{ table: "experience_attachments", column: "hidden_state_checkpoint_json", reason: "frozen hidden state checkpoint" },
	{ table: "experience_copilot_threads", column: "context_metrics_json", reason: "token usage metrics" },
	{ table: "experience_copilot_threads", column: "todo_json", reason: "checklist titles + statuses" },
	{ table: "experience_copilot_messages", column: "tool_calls_json", reason: "LLM tool-call payloads" },
	{ table: "experience_copilot_messages", column: "prompt_attachments_json", reason: "frozen prompt snapshot — promptText is the payload; presetId is provenance, never re-resolved (readers use promptText only)" },
	{ table: "experience_visuals", column: "compatible_manifest_ids_json", reason: "manifest discriminators — code-defined vocabulary" },
	{ table: "image_gen_profiles", column: "default_params_json", reason: "default generation params" },
	{ table: "image_gen_profiles", column: "mode_size_presets_json", reason: "per-mode width/height presets" },
	{ table: "image_gen_profiles", column: "user_sizes_json", reason: "user size presets" },
	{ table: "image_gen_profiles", column: "capabilities_json", reason: "adapter capability snapshot" },
	{ table: "image_gen_model_settings", column: "settings_json", reason: "per-model overlay values" },
	{ table: "coauthor_connection_settings", column: "settings_json", reason: "generation overlay values" },
	{ table: "provider_model_settings", column: "settings_json", reason: "per-model overlay values" },
	{ table: "image_gen_sampler_sets", column: "payload_json", reason: "sampler value bundle" },
	{ table: "image_prompt_profiles", column: "overrides", reason: "prompt text overrides keyed by cell" },
] as const;

// ─── Recognition exceptions ──────────────────────────────────────────────────

/** JSON-storing columns whose names do not follow the `*_json` convention.
 *  Existence-checked by the guard — a renamed or dropped column turns the
 *  guard red, and a NEW nonconforming JSON column must join this list to be
 *  seen at all. */
export const JSON_COLUMN_NAME_EXCEPTIONS: readonly { readonly table: string; readonly column: string }[] = [
	{ table: "service_prompt_profiles", column: "overrides" },
	{ table: "image_prompt_profiles", column: "overrides" },
	{ table: "prompt_presets", column: "ai_assistant_prompts" },
] as const;
