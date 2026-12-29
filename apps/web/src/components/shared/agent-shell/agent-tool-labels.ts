import {
	COPILOT_TOOL_KEYS,
	SCRIPT_AGENT_TOOL_KEYS,
	SIDECHAT_OOC_TOOL_KEYS,
} from "@vibe-tavern/api-contracts";
import type { TFunc } from "../../../i18n/context.js";
import type { AgentI18nKey } from "../../../lib/agent-host-registry.js";

/**
 * Human-readable labels for agent tools. Consumers: `AgentProfileModal.tsx`
 * (editor pills + read-only view chips) and `AgentActivityCard.tsx` (localized
 * fallback titles for streaming/settled/historical tool rows). The pattern is
 * `coauthor-tool-labels.ts`: every map is EXHAUSTIVE over its kind's wire
 * toggle keys (derived from the `*ToolSetSchema` in
 * `experience-copilot-profile-schema.ts`), so adding a tool to a schema fails
 * typecheck here until a label is added. The value type `AgentI18nKey`
 * (`keyof Resources["en"]`) proves at compile time that every label key exists.
 *
 * Keys shared by several kinds carry the same label key in each map
 * (`plan`, `todo`, `ask_user`); `write_buffer`, `edit_buffer` and
 * `read_plan` DIFFER by kind, so the map is per kind — never one flat
 * key → label table.
 */
export type ExperienceProfileToolKey = (typeof COPILOT_TOOL_KEYS)[number];
export type ScriptProfileToolKey = (typeof SCRIPT_AGENT_TOOL_KEYS)[number];
export type SidechatProfileToolKey = (typeof SIDECHAT_OOC_TOOL_KEYS)[number];

/** Mini-apps (experience) labels — `copilotToolSetSchema` order. */
export const EXPERIENCE_PROFILE_TOOL_LABEL_KEYS: Record<ExperienceProfileToolKey, AgentI18nKey> = {
	write_buffer: "agent_tool_write_file",
	edit_buffer: "agent_tool_edit_file",
	run_test: "agent_tool_run_test",
	run_simulate: "agent_tool_run_simulate",
	suggest_visual_binding: "agent_tool_suggest_visual_binding",
	plan: "agent_tool_plan",
	read_plan: "agent_tool_read_plan_steps",
	todo: "agent_tool_todo",
	ask_user: "agent_tool_ask_user",
};

/** Script labels — `scriptAgentToolSetSchema` order. */
export const SCRIPT_PROFILE_TOOL_LABEL_KEYS: Record<ScriptProfileToolKey, AgentI18nKey> = {
	write_buffer: "agent_tool_write_script",
	edit_buffer: "agent_tool_edit_script",
	run_script_test: "agent_tool_run_script_test",
	plan: "agent_tool_plan",
	read_plan: "agent_tool_read_plan_steps",
	ask_user: "agent_tool_ask_user",
};

/** Sidechat labels — `sidechatOocToolSetSchema` order. The two DR-4a
 *  director toggles carry the plan's own copy (DIRECTOR_MODE_PLAN DR-10)
 *  — they landed with the keys (DR-4a), known-but-off in the OOC seed.
 *  `ask_user` (DR-4b owner ruling 2026-10-27) shares the cross-kind label
 *  key the experience/script maps already use. The three DMT-34 message
 *  tools reuse the DMT-30 owner-approved locale keys (they landed with the
 *  keys in DMT-34, on in the director seed). `propose_deck` (DK-5a) landed
 *  with its key, on in the director seed. */
export const SIDECHAT_PROFILE_TOOL_LABEL_KEYS: Record<SidechatProfileToolKey, AgentI18nKey> = {
	search_context: "agent_tool_search_context",
	read_context_item: "agent_tool_read_context_item",
	propose_objective: "agent_tool_propose_objective",
	todo: "agent_tool_todo",
	read_plan: "agent_tool_read_plan_branch",
	read_message_prompt: "agent_tool_read_message_prompt",
	propose_plan: "agent_tool_propose_plan",
	propose_tracker_template: "agent_tool_propose_tracker_template",
	ask_user: "agent_tool_ask_user",
	propose_message_edit: "agent_tool_propose_message_edit",
	propose_message_variant: "agent_tool_propose_message_variant",
	request_message_swipe: "agent_tool_request_message_swipe",
	propose_deck: "agent_tool_propose_deck",
};

/** Always-on agent tools absent from the per-kind toggle schemas. */
export const ALWAYS_ON_AGENT_TOOL_LABEL_KEYS: Record<string, AgentI18nKey> = {
	read_skill_file: "agent_tool_read_skill_file",
};

/**
 * Resolve a tool key to its rendered label for an agent kind. Reuses the
 * exhaustive per-kind toggle maps plus always-on tools (`read_skill_file`);
 * unknown (future) keys fall back to the localized `agent_tool_unknown` label
 * — never a raw machine key, never blank, never a crash.
 * The kind selects the map (`script` → script, `sidechat-ooc` → sidechat,
 * anything else → experience); shared keys resolve identically everywhere.
 */
export function resolveAgentProfileToolLabel(t: TFunc, agentKind: string, key: string): string {
	const map: Record<string, AgentI18nKey> =
		agentKind === "script"
			? SCRIPT_PROFILE_TOOL_LABEL_KEYS
			: agentKind === "sidechat-ooc"
				? SIDECHAT_PROFILE_TOOL_LABEL_KEYS
				: EXPERIENCE_PROFILE_TOOL_LABEL_KEYS;
	const labelKey =
		(Object.hasOwn(map, key) ? map[key] : undefined) ??
		(Object.hasOwn(ALWAYS_ON_AGENT_TOOL_LABEL_KEYS, key)
			? ALWAYS_ON_AGENT_TOOL_LABEL_KEYS[key]
			: undefined) ??
		"agent_tool_unknown";
	return t(labelKey);
}
