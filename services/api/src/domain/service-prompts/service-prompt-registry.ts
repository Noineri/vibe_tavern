import type { ServicePromptFieldKey } from "@vibe-tavern/domain";

/**
 * Server-side key → asset-file map for the base service prompts.
 *
 * `scene_schema` is intentionally pinned to the JSON default. The existing
 * mode machinery (`ai-assistant-modes.ts: scene_schema` with
 * `formatPromptFiles: { json, xml }`) selects the XML variant only on
 * the DEFAULT tier when `promptFormat === "xml"`; this registry drives the
 * profile-override tier, which is format-agnostic. Overrides always win above
 * this map.
 */
export const SERVICE_PROMPT_ASSET_FILES: Record<ServicePromptFieldKey, string> = {
  // assistant (12)
  script: "script-ai-prompt.md",
  dice_script: "dice-script-ai-prompt.md",
  lore_entry: "lore-entry-ai-prompt.md",
  lore_keys: "lore-keys-ai-prompt.md",
  chat_impersonate: "chat-impersonate-ai-prompt.md",
  chat_impersonate_enhance: "chat-impersonate-enhance-ai-prompt.md",
  md_import: "md-import-prompt.md",
  vision_describe: "vision-describe-ai-prompt.md",
  scene_schema: "scene-schema-json.md",
  scene_rules: "scene-rules.md",
  message_edit: "message-edit-ai-prompt.md",
  message_merge: "message-merge-ai-prompt.md",
  message_tts_annotate: "message-tts-annotate-ai-prompt.md",
  tracker_template: "tracker-template.md",
  regex: "regex-ai-prompt.md",
  skill: "skill-ai-prompt.md",
  // summary (1)
  summary: "summary-ai-prompt.md",
  // insights (6)
  objective_generate: "objective-generate.md",
  objective_generate_goals: "objective-generate-goals.md",
  objective_check: "objective-check.md",
  scene_generate: "scene-generate.md",
  story_event_cards: "story-event-cards.md",
  story_tarot: "story-tarot.md",
  // bases (12)
  coauthor_base: "coauthor/base.md",
  coauthor_summary: "coauthor/summary.md",
  copilot_base: "experience-copilot/base.md",
  copilot_compaction: "experience-copilot/compaction.md",
  script_agent_base: "agent-script/base.md",
  script_agent_compaction: "agent-script/compaction.md",
  sidechat_ooc_base: "agent-sidechat/ooc.md",
  sidechat_ooc_digest: "agent-sidechat/ooc-digest.md",
  sidechat_director_base: "agent-sidechat/director.md",
  copilot_user_flow: "experience-copilot/user-flow.md",
  interactive_rules: "interactive-rules.md",
  interactive_visual: "interactive-visual.md",
} as const satisfies Record<ServicePromptFieldKey, string>;

export function getServicePromptAssetFile(key: ServicePromptFieldKey): string {
  return SERVICE_PROMPT_ASSET_FILES[key];
}
