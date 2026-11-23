/**
 * Registry of the app's base "service" (service prompts) system prompts.
 *
 * This module drives the Service Prompt Profiles feature (dedicated
 * tab, independent from prompt presets, globally active profile).
 * Domain holds keys + families only — the key -> asset-file map and
 * resolution order live server-side (service-prompt-resolver).
 */

export const SERVICE_PROMPT_FIELD_FAMILIES = {
  assistant: "assistant",
  summary: "summary",
  insights: "insights",
  bases: "bases",
} as const;
export type ServicePromptFieldFamily =
  (typeof SERVICE_PROMPT_FIELD_FAMILIES)[keyof typeof SERVICE_PROMPT_FIELD_FAMILIES];

export const SERVICE_PROMPT_FIELDS = {
  // assistant (14)
  script: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  dice_script: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  lore_entry: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  lore_keys: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  chat_impersonate: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  chat_impersonate_enhance: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  md_import: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  vision_describe: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  scene_schema: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  scene_rules: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  message_edit: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  message_merge: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  message_tts_annotate: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  tracker_template: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  // assistant — regex-rule authoring (REGEX_AI_ASSISTANT_PLAN)
  regex: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  // assistant — skill drafting for the skill library (AGENT_SHELL_POLISH AP-23b)
  skill: { family: SERVICE_PROMPT_FIELD_FAMILIES.assistant },
  // summary (1)
  summary: { family: SERVICE_PROMPT_FIELD_FAMILIES.summary },
  // insights (6)
  objective_generate: { family: SERVICE_PROMPT_FIELD_FAMILIES.insights },
  objective_generate_goals: { family: SERVICE_PROMPT_FIELD_FAMILIES.insights },
  objective_check: { family: SERVICE_PROMPT_FIELD_FAMILIES.insights },
  scene_generate: { family: SERVICE_PROMPT_FIELD_FAMILIES.insights },
  story_event_cards: { family: SERVICE_PROMPT_FIELD_FAMILIES.insights },
  story_tarot: { family: SERVICE_PROMPT_FIELD_FAMILIES.insights },
  // bases (12)
  coauthor_base: { family: SERVICE_PROMPT_FIELD_FAMILIES.bases },
  coauthor_summary: { family: SERVICE_PROMPT_FIELD_FAMILIES.bases },
  copilot_base: { family: SERVICE_PROMPT_FIELD_FAMILIES.bases },
  copilot_compaction: { family: SERVICE_PROMPT_FIELD_FAMILIES.bases },
  script_agent_base: { family: SERVICE_PROMPT_FIELD_FAMILIES.bases },
  script_agent_compaction: { family: SERVICE_PROMPT_FIELD_FAMILIES.bases },
  sidechat_ooc_base: { family: SERVICE_PROMPT_FIELD_FAMILIES.bases },
  sidechat_ooc_digest: { family: SERVICE_PROMPT_FIELD_FAMILIES.bases },
  sidechat_director_base: { family: SERVICE_PROMPT_FIELD_FAMILIES.bases },
  copilot_user_flow: { family: SERVICE_PROMPT_FIELD_FAMILIES.bases },
  interactive_rules: { family: SERVICE_PROMPT_FIELD_FAMILIES.bases },
  interactive_visual: { family: SERVICE_PROMPT_FIELD_FAMILIES.bases },
} as const;

export type ServicePromptFieldKey = keyof typeof SERVICE_PROMPT_FIELDS;

export const SERVICE_PROMPT_FIELD_KEYS = [
  "script",
  "dice_script",
  "lore_entry",
  "lore_keys",
  "chat_impersonate",
  "chat_impersonate_enhance",
  "md_import",
  "vision_describe",
  "scene_schema",
  "scene_rules",
  "message_edit",
  "message_merge",
  "message_tts_annotate",
  "tracker_template",
  "regex",
  "skill",
  "summary",
  "objective_generate",
  "objective_generate_goals",
  "objective_check",
  "scene_generate",
  "story_event_cards",
  "story_tarot",
  "coauthor_base",
  "coauthor_summary",
  "copilot_base",
  "copilot_compaction",
  "script_agent_base",
  "script_agent_compaction",
  "sidechat_ooc_base",
  "sidechat_ooc_digest",
  "sidechat_director_base",
  "copilot_user_flow",
  "interactive_rules",
  "interactive_visual",
] as const satisfies readonly ServicePromptFieldKey[];
