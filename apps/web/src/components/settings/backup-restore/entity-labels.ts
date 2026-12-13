/**
 * The restore preview's entity labels (BR-10): every ROOT_ENTITIES root the
 * server's preview can send (`entityCounts` / `mergeAnalysis` keys) mapped
 * to its i18n key — the ONE label table. The preview renders the wire's own
 * keys through this table; a root missing here renders no row (and a new
 * server root is a one-line addition), never a hand-made label. Static
 * literals only — never a built key (i18n extraction).
 *
 * Since RV-9 the merge analysis also carries the FILE-ONLY content roots
 * (`merge-file-plan.ts`'s MERGE_FILE_ROOTS — the user themes and the four
 * skill libraries, keys are data-dir paths, not tables); since RV-12 they
 * have labels here like every other root.
 */
export const BACKUP_ENTITY_LABEL_KEYS = {
  characters: "settings_data_entity_characters",
  personas: "settings_data_entity_personas",
  assets: "settings_data_entity_assets",
  lorebooks: "settings_data_entity_lorebooks",
  scripts: "settings_data_entity_scripts",
  prompt_presets: "settings_data_entity_prompt_presets",
  regex_presets: "settings_data_entity_regex_presets",
  regex_profiles: "settings_data_entity_regex_profiles",
  chats: "settings_data_entity_chats",
  coauthor_modules: "settings_data_entity_coauthor_modules",
  copilot_profiles: "settings_data_entity_copilot_profiles",
  experience_copilot_threads: "settings_data_entity_experience_copilot_threads",
  experience_visuals: "settings_data_entity_experience_visuals",
  builtin_experience_dismissals: "settings_data_entity_builtin_experience_dismissals",
  provider_profiles: "settings_data_entity_provider_profiles",
  proxy_profiles: "settings_data_entity_proxy_profiles",
  tts_profiles: "settings_data_entity_tts_profiles",
  stt_profiles: "settings_data_entity_stt_profiles",
  image_gen_profiles: "settings_data_entity_image_gen_profiles",
  image_prompt_profiles: "settings_data_entity_image_prompt_profiles",
  image_prompt_variants: "settings_data_entity_image_prompt_variants",
  sampler_sets: "settings_data_entity_sampler_sets",
  image_gen_sampler_sets: "settings_data_entity_image_gen_sampler_sets",
  format_templates: "settings_data_entity_format_templates",
  ai_instruction_templates: "settings_data_entity_ai_instruction_templates",
  service_prompt_profiles: "settings_data_entity_service_prompt_profiles",
  agent_plans: "settings_data_entity_agent_plans",
  agent_review_rounds: "settings_data_entity_agent_review_rounds",
  prompt_traces: "settings_data_entity_prompt_traces",
  // The file-only content roots (RV-9, MERGE_FILE_ROOTS) — keys are the
  // roots' data-dir paths, exactly what the analysis carries on the wire.
  themes: "settings_data_entity_themes",
  "coauthor/skills": "settings_data_entity_coauthor_skills",
  "experience-copilot/skills": "settings_data_entity_copilot_skills",
  "agent-script/skills": "settings_data_entity_script_skills",
  "agent-sidechat/skills": "settings_data_entity_sidechat_skills",
} as const;

export type BackupEntityRoot = keyof typeof BACKUP_ENTITY_LABEL_KEYS;

/** The i18n key of one root's label (the map's VALUE union). */
export type BackupEntityLabelKey = (typeof BACKUP_ENTITY_LABEL_KEYS)[BackupEntityRoot];

const KNOWN_ROOTS: ReadonlySet<string> = new Set(Object.keys(BACKUP_ENTITY_LABEL_KEYS));

/** The label key for one wire root, or null when this build does not know it. */
export function backupEntityLabelKey(root: string): BackupEntityLabelKey | null {
  return KNOWN_ROOTS.has(root) ? BACKUP_ENTITY_LABEL_KEYS[root as BackupEntityRoot] : null;
}
