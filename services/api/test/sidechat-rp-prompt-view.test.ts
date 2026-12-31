import { describe, expect, it } from "bun:test";
import {
	createEmptySidechatHeldContext,
	renderRpPromptView,
	type RpPromptViewLayer,
	type RpPromptViewMessage,
	type SidechatHeldContext,
} from "../src/domain/sidechat/rp-prompt-view.js";
import { PROMPT_LAYER_SOURCE_TYPE } from "@vibe-tavern/prompt-pipeline";

/**
 * SC-23c + Step 3 — the RP prompt view renderer in isolation (PURE: plain
 * inputs in, one `<rp_prompt>` string out). Pins exact verified coverage
 * (matching type/id alone never collapses a block), ordered placeholders,
 * retention of changed/unknown lore and character instructions outside
 * `profile.md`, exact `\n\n` mixed-merge attribution (`<merged role="…">`),
 * and indivisible `<block>` fallbacks when attribution cannot be proven.
 */

// ─── Fixture helpers ─────────────────────────────────────────────────────────

/** A layer row with the view's fields (sourceType defaults to preset — the
 *  everything-else default that stays in full). */
function layer(input: Partial<RpPromptViewLayer> & { id: string }): RpPromptViewLayer {
	return {
		sourceType: PROMPT_LAYER_SOURCE_TYPE.promptPreset,
		sourceId: `src_${input.id}`,
		sourceName: input.id,
		...input,
	};
}

/** A history payload message (messageId + branch position). */
function historyMessage(
	messageId: string,
	position: number,
	role: RpPromptViewMessage["role"] = "user",
	content = `text of ${messageId}`,
): RpPromptViewMessage {
	return { role, content, messageId, position };
}

function held(overrides: Partial<SidechatHeldContext> = {}): SidechatHeldContext {
	return { ...createEmptySidechatHeldContext(), ...overrides };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("renderRpPromptView (SC-23c + Step 3)", () => {
	it("renders payload entries in order with roles; in-chat injects carry depth; verified held layers collapse keeping role", () => {
		const view = renderRpPromptView({
			presetName: "Agentic Narrator",
			messages: [
				{ role: "system", content: "You are a grim narrator.", layerId: "prompt_preset_system" },
				{ role: "system", content: "the card", layerId: "character_base" },
				{ role: "system", content: "the persona", layerId: "persona" },
				{ role: "user", content: "Stay in the style of gothic prose.", layerId: "preset_injection_style" },
				{ role: "assistant", content: "Write the next beat.", layerId: "prompt_preset_jailbreak" },
			],
			layers: [
				layer({ id: "prompt_preset_system", sourceType: PROMPT_LAYER_SOURCE_TYPE.promptPreset, text: "You are a grim narrator." }),
				layer({ id: "character_base", sourceType: PROMPT_LAYER_SOURCE_TYPE.character, sourceId: "char_1", text: "the card" }),
				layer({ id: "persona", sourceType: PROMPT_LAYER_SOURCE_TYPE.persona, sourceId: "pers_1", text: "the persona" }),
				layer({
					id: "preset_injection_style",
					sourceType: PROMPT_LAYER_SOURCE_TYPE.promptPreset,
					injectionDepth: 4,
					text: "Stay in the style of gothic prose.",
				}),
				layer({ id: "prompt_preset_jailbreak", sourceType: PROMPT_LAYER_SOURCE_TYPE.promptPreset, text: "Write the next beat." }),
			],
			heldContext: held({
				character: { id: "char_1", texts: new Set(["the card"]) },
				persona: { id: "pers_1", text: "the persona" },
			}),
		});
		expect(view).toBe(
			[
				'<rp_prompt preset="Agentic Narrator">',
				'<block id="prompt_preset_system" role="system">You are a grim narrator.</block>',
				'<known layer="character" role="system"/>',
				'<known layer="persona" role="system"/>',
				'<block id="preset_injection_style" role="user" depth="4">Stay in the style of gothic prose.</block>',
				'<block id="prompt_preset_jailbreak" role="assistant">Write the next beat.</block>',
				"</rp_prompt>",
			].join("\n"),
		);
	});

	it("lore collapses only when id, title, and text match; changed or unknown lore stays in full", () => {
		const view = renderRpPromptView({
			presetName: "P",
			messages: [
				{ role: "system", content: "The tavern never sleeps.", layerId: "lore_held" },
				{ role: "system", content: "Old cellar rumor.", layerId: "lore_changed" },
				{ role: "system", content: "Renamed title body.", layerId: "lore_renamed" },
				{ role: "system", content: "The cellar hides a cult.", layerId: "lore_secret" },
			],
			layers: [
				layer({ id: "lore_held", sourceType: PROMPT_LAYER_SOURCE_TYPE.loreEntry, sourceId: "entry_held", sourceName: "Tavern", text: "The tavern never sleeps." }),
				layer({ id: "lore_changed", sourceType: PROMPT_LAYER_SOURCE_TYPE.loreEntry, sourceId: "entry_changed", sourceName: "Rumor", text: "Old cellar rumor." }),
				layer({ id: "lore_renamed", sourceType: PROMPT_LAYER_SOURCE_TYPE.loreEntry, sourceId: "entry_renamed", sourceName: "Old Title", text: "Renamed title body." }),
				layer({ id: "lore_secret", sourceType: PROMPT_LAYER_SOURCE_TYPE.loreEntry, sourceId: "entry_secret", sourceName: "Cellar", text: "The cellar hides a cult." }),
			],
			heldContext: held({
				loreById: new Map([
					["entry_held", { title: "Tavern", text: "The tavern never sleeps." }],
					["entry_changed", { title: "Rumor", text: "New cellar rumor." }],
					["entry_renamed", { title: "New Title", text: "Renamed title body." }],
				]),
			}),
		});
		expect(view).toBe(
			[
				'<rp_prompt preset="P">',
				'<known layer="lore" entries="Tavern" role="system"/>',
				'<block id="lore_changed" role="system">Old cellar rumor.</block>',
				'<block id="lore_renamed" role="system">Renamed title body.</block>',
				'<block id="lore_secret" role="system">The cellar hides a cult.</block>',
				"</rp_prompt>",
			].join("\n"),
		);
	});

	it("summary, objective and scene collapse only on exact match; character system prompt and changed layers stay in full", () => {
		const view = renderRpPromptView({
			presetName: "P",
			messages: [
				{ role: "system", content: "[auto] the summary", layerId: "summary_s1" },
				{ role: "system", content: "[auto] stale summary", layerId: "summary_s2" },
				{ role: "system", content: "[Active objective] the task", layerId: "objective_task" },
				{ role: "system", content: "[Long-term goal] the goal", layerId: "objective_long_term" },
				{ role: "system", content: "[Scene state] the scene", layerId: "scene_state" },
				{ role: "system", content: "Lead\n[Scene state] the scene", layerId: "scene_state_lead" },
				{ role: "system", content: "Character instruction outside profile.md", layerId: "character_system_prompt" },
				{ role: "user", content: "the insights instruction", layerId: "insights_instruction" },
				{ role: "system", content: "the tool instructions", layerId: "tool_instructions" },
				{ role: "system", content: "the retrieved memory", layerId: "retrieval_r1" },
			],
			layers: [
				layer({ id: "summary_s1", sourceType: PROMPT_LAYER_SOURCE_TYPE.summaryMemory, sourceId: "s1", text: "[auto] the summary" }),
				layer({ id: "summary_s2", sourceType: PROMPT_LAYER_SOURCE_TYPE.summaryMemory, sourceId: "s2", text: "[auto] stale summary" }),
				layer({ id: "objective_task", sourceType: PROMPT_LAYER_SOURCE_TYPE.objectiveTask, text: "[Active objective] the task" }),
				layer({ id: "objective_long_term", sourceType: PROMPT_LAYER_SOURCE_TYPE.objectiveLongTerm, text: "[Long-term goal] the goal" }),
				layer({ id: "scene_state", sourceType: PROMPT_LAYER_SOURCE_TYPE.sceneState, text: "[Scene state] the scene" }),
				layer({ id: "scene_state_lead", sourceType: PROMPT_LAYER_SOURCE_TYPE.sceneState, text: "Lead\n[Scene state] the scene" }),
				layer({ id: "character_system_prompt", sourceType: PROMPT_LAYER_SOURCE_TYPE.characterSystemPrompt, sourceId: "char_1", text: "Character instruction outside profile.md" }),
				layer({ id: "insights_instruction", sourceType: PROMPT_LAYER_SOURCE_TYPE.insightsInstruction, text: "the insights instruction" }),
				layer({ id: "tool_instructions", sourceType: PROMPT_LAYER_SOURCE_TYPE.toolProfile, text: "the tool instructions" }),
				layer({ id: "retrieval_r1", sourceType: PROMPT_LAYER_SOURCE_TYPE.retrievalMemory, text: "the retrieved memory" }),
			],
			heldContext: held({
				character: { id: "char_1", texts: new Set(["Character: Theron"]) },
				summariesById: new Map([
					["s1", "[auto] the summary"],
					["s2", "[auto] updated summary"],
				]),
				objectiveTaskText: "[Active objective] the task",
				objectiveLongTermText: "[Long-term goal] the goal",
				sceneStateText: "[Scene state] the scene",
			}),
		});
		expect(view).toBe(
			[
				'<rp_prompt preset="P">',
				'<known layer="summary" role="system"/>',
				'<block id="summary_s2" role="system">[auto] stale summary</block>',
				'<known layer="objective" role="system"/>',
				'<known layer="objective" role="system"/>',
				'<known layer="scene" role="system"/>',
				'<block id="scene_state_lead" role="system">Lead\n[Scene state] the scene</block>',
				'<block id="character_system_prompt" role="system">Character instruction outside profile.md</block>',
				'<block id="insights_instruction" role="user">the insights instruction</block>',
				'<block id="tool_instructions" role="system">the tool instructions</block>',
				'<block id="retrieval_r1" role="system">the retrieved memory</block>',
				"</rp_prompt>",
			].join("\n"),
		);
	});

	it("history: contiguous verified entries compress to ranges; edited or absent history stays in full with known position", () => {
		const view = renderRpPromptView({
			presetName: "P",
			messages: [
				historyMessage("m1", 0),
				historyMessage("m2", 1, "assistant"),
				historyMessage("m3", 2),
				{ role: "user", content: "an inject between runs", layerId: "preset_injection_mid" },
				historyMessage("m4", 4, "user", "edited turn 4"),
				historyMessage("m5", 5),
			],
			layers: [layer({ id: "preset_injection_mid", sourceType: PROMPT_LAYER_SOURCE_TYPE.promptPreset, injectionDepth: 2, text: "an inject between runs" })],
			heldContext: held({
				historyTextsByMessageId: new Map([
					["m1", new Set(["text of m1"])],
					["m2", new Set(["text of m2"])],
					["m3", new Set(["text of m3"])],
					["m4", new Set(["stale turn 4"])],
					["m5", new Set(["text of m5"])],
				]),
			}),
		});
		expect(view).toBe(
			[
				'<rp_prompt preset="P">',
				'<known layer="history" positions="0–2"/>',
				'<block id="preset_injection_mid" role="user" depth="2">an inject between runs</block>',
				'<block id="history" role="user" position="4">edited turn 4</block>',
				'<known layer="history" positions="5"/>',
				"</rp_prompt>",
			].join("\n"),
		);
	});

	it("positions of fully-held merged messages and held layers collapse together with exact labels and positions", () => {
		const view = renderRpPromptView({
			presetName: "P",
			messages: [
				{
					role: "user",
					content: "text of m1\n\ntext of m2\n\nthe card",
					messageId: "m1",
					position: 0,
					mergedFrom: [{ messageId: "m2", position: 1 }, { layerId: "character_base" }],
				},
			],
			layers: [layer({ id: "character_base", sourceType: PROMPT_LAYER_SOURCE_TYPE.character, sourceId: "char_1", text: "the card" })],
			heldContext: held({
				character: { id: "char_1", texts: new Set(["the card"]) },
				historyTextsByMessageId: new Map([
					["m1", new Set(["text of m1"])],
					["m2", new Set(["text of m2"])],
				]),
			}),
		});
		expect(view).toBe(
			[
				'<rp_prompt preset="P">',
				'<known layer="history+character" positions="0–1" role="user"/>',
				"</rp_prompt>",
			].join("\n"),
		);

		const gapped = renderRpPromptView({
			presetName: "P",
			messages: [
				historyMessage("m1", 0),
				historyMessage("m2", 3),
			],
			layers: [],
			heldContext: held({
				historyTextsByMessageId: new Map([
					["m1", new Set(["text of m1"])],
					["m2", new Set(["text of m2"])],
				]),
			}),
		});
		expect(gapped).toContain('<known layer="history" positions="0, 3"/>');
	});

	it("mixed merges omit only reliably attributed held parts inside <merged>; fully-held merges join labels", () => {
		const mixed = renderRpPromptView({
			presetName: "P",
			messages: [
				{
					role: "system",
					content: "You are a grim narrator.\n\nthe card",
					layerId: "prompt_preset_system",
					mergedFrom: [{ layerId: "character_base" }],
				},
				{
					role: "user",
					content: "<user_actions>\n\nplayer line\n\n</user_actions>",
					layerId: "preset_open",
					mergedFrom: [{ messageId: "m3", position: 3 }, { layerId: "preset_close" }],
				},
			],
			layers: [
				layer({ id: "prompt_preset_system", sourceType: PROMPT_LAYER_SOURCE_TYPE.promptPreset, text: "You are a grim narrator." }),
				layer({ id: "character_base", sourceType: PROMPT_LAYER_SOURCE_TYPE.character, sourceId: "char_1", text: "the card" }),
				layer({ id: "preset_open", sourceType: PROMPT_LAYER_SOURCE_TYPE.promptPreset, injectionDepth: 1, text: "<user_actions>" }),
				layer({ id: "preset_close", sourceType: PROMPT_LAYER_SOURCE_TYPE.promptPreset, injectionDepth: 0, text: "</user_actions>" }),
			],
			heldContext: held({
				character: { id: "char_1", texts: new Set(["the card"]) },
				historyTextsByMessageId: new Map([["m3", new Set(["player line"])]]),
			}),
		});
		expect(mixed).toBe(
			[
				'<rp_prompt preset="P">',
				'<merged role="system">',
				'<block id="prompt_preset_system" role="system">You are a grim narrator.</block>',
				'<known layer="character" role="system"/>',
				"</merged>",
				'<merged role="user">',
				'<block id="preset_open" role="user" depth="1">&lt;user_actions&gt;</block>',
				'<known layer="history" positions="3"/>',
				'<block id="preset_close" role="user" depth="0">&lt;/user_actions&gt;</block>',
				"</merged>",
				"</rp_prompt>",
			].join("\n"),
		);

		const allHeld = renderRpPromptView({
			presetName: "P",
			messages: [
				{
					role: "system",
					content: "the card\n\nthe persona",
					layerId: "character_base",
					mergedFrom: [{ layerId: "persona" }],
				},
			],
			layers: [
				layer({ id: "character_base", sourceType: PROMPT_LAYER_SOURCE_TYPE.character, sourceId: "char_1", text: "the card" }),
				layer({ id: "persona", sourceType: PROMPT_LAYER_SOURCE_TYPE.persona, sourceId: "pers_1", text: "the persona" }),
			],
			heldContext: held({
				character: { id: "char_1", texts: new Set(["the card"]) },
				persona: { id: "pers_1", text: "the persona" },
			}),
		});
		expect(allHeld).toBe(
			[
				'<rp_prompt preset="P">',
				'<known layer="character+persona" role="system"/>',
				"</rp_prompt>",
			].join("\n"),
		);
	});

	it("unheld single history slice flanked by known layers attributes cleanly; ambiguous or unprovable merges stay indivisible", () => {
		const singleEdited = renderRpPromptView({
			presetName: "P",
			messages: [
				{
					role: "user",
					content: "open\n\nedited story turn\n\nclose",
					layerId: "preset_open",
					mergedFrom: [{ messageId: "m7", position: 7 }, { layerId: "preset_close" }],
				},
			],
			layers: [
				layer({ id: "preset_open", sourceType: PROMPT_LAYER_SOURCE_TYPE.promptPreset, injectionDepth: 1, text: "open" }),
				layer({ id: "preset_close", sourceType: PROMPT_LAYER_SOURCE_TYPE.promptPreset, injectionDepth: 0, text: "close" }),
			],
			heldContext: held({
				historyTextsByMessageId: new Map([["m7", new Set(["stale story turn"])]]),
			}),
		});
		expect(singleEdited).toBe(
			[
				'<rp_prompt preset="P">',
				'<merged role="user">',
				'<block id="preset_open" role="user" depth="1">open</block>',
				'<block id="history" role="user" position="7">edited story turn</block>',
				'<block id="preset_close" role="user" depth="0">close</block>',
				"</merged>",
				"</rp_prompt>",
			].join("\n"),
		);

		const indivisible = renderRpPromptView({
			presetName: "P",
			messages: [
				{
					role: "user",
					content: "stay in the mood\n\nthe story turn",
					messageId: "m9",
					position: 7,
					mergedFrom: [{ layerId: "preset_injection_mood" }],
				},
			],
			layers: [
				// Layer text omitted — attribution cannot split without guessing.
				layer({ id: "preset_injection_mood", sourceType: PROMPT_LAYER_SOURCE_TYPE.promptPreset, injectionDepth: 1 }),
			],
			heldContext: createEmptySidechatHeldContext(),
		});
		expect(indivisible).toBe(
			[
				'<rp_prompt preset="P">',
				'<block id="preset_injection_mood" role="user" depth="1" position="7">stay in the mood\n\nthe story turn</block>',
				"</rp_prompt>",
			].join("\n"),
		);

		const twoUnknown = renderRpPromptView({
			presetName: "P",
			messages: [
				{
					role: "user",
					content: "open\n\nfirst\n\nsecond",
					layerId: "preset_open",
					mergedFrom: [{ messageId: "m1", position: 1 }, { messageId: "m2", position: 2 }],
				},
			],
			layers: [
				layer({ id: "preset_open", sourceType: PROMPT_LAYER_SOURCE_TYPE.promptPreset, injectionDepth: 1, text: "open" }),
			],
			heldContext: createEmptySidechatHeldContext(),
		});
		expect(twoUnknown).toBe(
			[
				'<rp_prompt preset="P">',
				'<block id="preset_open" role="user" depth="1">open\n\nfirst\n\nsecond</block>',
				"</rp_prompt>",
			].join("\n"),
		);

		const ambiguous = renderRpPromptView({
			presetName: "P",
			messages: [
				{
					role: "user",
					content: "a\n\nb\n\nc",
					messageId: "m1",
					position: 1,
					mergedFrom: [{ layerId: "preset_c" }],
				},
			],
			layers: [
				layer({ id: "preset_c", sourceType: PROMPT_LAYER_SOURCE_TYPE.promptPreset, text: "c" }),
			],
			heldContext: held({
				historyTextsByMessageId: new Map([["m1", new Set(["a", "a\n\nb"])]]),
			}),
		});
		expect(ambiguous).toBe(
			[
				'<rp_prompt preset="P">',
				'<block id="preset_c" role="user" position="1">a\n\nb\n\nc</block>',
				"</rp_prompt>",
			].join("\n"),
		);
	});

	it("escapes text content and attribute values; an unknown layer id still renders in full; empty payload → null", () => {
		const view = renderRpPromptView({
			presetName: `Q & "A" <preset>`,
			messages: [
				{ role: "system", content: "amp & lt < gt > quote \"", layerId: "mystery_layer" },
			],
			layers: [],
			heldContext: createEmptySidechatHeldContext(),
		});
		expect(view).toBe(
			[
				'<rp_prompt preset="Q &amp; &quot;A&quot; &lt;preset&gt;">',
				'<block id="mystery_layer" role="system">amp &amp; lt &lt; gt &gt; quote "</block>',
				"</rp_prompt>",
			].join("\n"),
		);
		expect(renderRpPromptView({ presetName: "P", messages: [], layers: [], heldContext: createEmptySidechatHeldContext() })).toBeNull();
	});
});
