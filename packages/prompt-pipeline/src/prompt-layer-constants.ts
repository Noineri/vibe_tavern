import type { PromptLayerPosition } from "./types.js";

export const DEFAULT_PROMPT_LAYER_PRIORITY = 0;

export const PROMPT_LAYER_POSITION_RANK: Record<PromptLayerPosition, number> = {
  before_prompt: 0,
  in_prompt: 1,
  in_chat: 2,
  hidden_system: 3,
};

/**
 * Sub-positions for fine-grained ordering within the `in_prompt` position.
 * Corresponds to ST WI Anchors — determines where lorebook entries
 * are placed relative to character description, Author's Note, and
 * example messages within the system prompt.
 */
export const IN_PROMPT_SUB_POSITION = {
  /** Character description blocks (character_base, personality, persona) */
  charDesc: 0,
  /** WI entries positioned before the persona description */
  beforePersona: 15,
  /** WI entries positioned after the persona description */
  afterPersona: 25,
  /** WI entries positioned after character description (ST: after_char) */
  afterChar: 10,
  /** WI entries positioned before Author's Note (ST: top_an) */
  beforeAuthorNote: 15,
  /** Author's Note itself */
  authorNote: 20,
  /** WI entries positioned after Author's Note (ST: bottom_an) */
  afterAuthorNote: 25,
  /** WI entries positioned before example messages (ST: before_examples) */
  beforeExamples: 30,
  /** Example messages */
  exampleMessages: 40,
  /** WI entries positioned after example messages (ST: after_examples) */
  afterExamples: 50,
  /** Post-history instructions (after everything in system prompt) */
  postHistoryInstructions: 60,
} as const;

/**
 * Numeric priority system for prompt layers.
 *
 * Higher values = more important / rendered first within the same position.
 *
 * | Range | Purpose                          |
 * |-------|----------------------------------|
 * | 1000  | System prompt (highest priority) |
 * | 900+  | Character definition blocks      |
 * | 500   | Summary / retrieval memory       |
 * | 300   | Tool instructions                |
 * | 100   | Chat history                     |
 * | <100  | Compaction diagnostics           |
 */
export const PROMPT_LAYER_PRIORITY = {
  promptPresetSystem: 1000,
  promptPresetJailbreak: 990,
  characterSystemPrompt: 950,
  characterBase: 900,
  characterScenario: 895,
  characterPersonality: 890,
  // Media (A7) — avatar/gallery appearance blocks. Sit between the character
  // definition block and persona, so appearance reads as part of the character
  // block but after personality, and persona's avatar reads right after persona.
  characterAvatar: 888,
  characterGallery: 886,
  persona: 850,
  personaAvatar: 849,
  presetEnhanceDefinitions: 830,
  presetNsfw: 820,
  summaryMemory: 500,
  // SUMMARY_PRIOR_CONTEXT_PLAN (SPC-2): read-only preceding-summary context
  // for the summarizer. Sits just below active summary memory and above the
  // prompt_preset_summary instruction (350) so the model reads prior continuity
  // BEFORE the summarize instruction. Summary path only (gated in buildLayers).
  priorSummariesContext: 490,
  retrievalMemory: 400,
  promptPresetSummary: 350,
  toolInstructions: 300,
  objectiveTask: 180,
  objectiveLongTerm: 178,
  sceneState: 175,
  // Story Deck cards (Wave 5, DK-21a): dedicated budgeted layer emitted ONLY
  // from the trailing user message's bound cards at depth 1 (just after
  // objectiveTask at 180 and before requestInstruction at 190).
  storyCards: 185,
  // Director message tools (DMT-12): the one-shot request-local instruction is
  // a `user` layer at depth 1. Same-depth in_chat layers splice into the
  // history in ASCENDING priority order, so 190 places it after the 175–180
  // steering injections (scene state, objectives) — immediately before the
  // reply it directs, and after every broader steering block at that depth.
  requestInstruction: 190,
  promptPresetAuthorsNote: 170,
  postHistoryInstructions: 160,
  mesExample: 150,
  characterDepthPrompt: 155,
  recentHistory: 100,
  preflightCompaction: 50,
  insightsInstruction: 10,
  // AI assistant layers
  aiAssistantSystem: 1000,
  aiAssistantContext: 900,
  aiAssistantExisting: 50,
  aiAssistantInstruction: 10,
} as const;

export const PROMPT_LAYER_ID = {
  promptPresetSystem: "prompt_preset_system",
  promptPresetJailbreak: "prompt_preset_jailbreak",
  promptPresetSummary: "prompt_preset_summary",
  priorSummariesContext: "prior_summaries_context",
  promptPresetAuthorsNote: "prompt_preset_authors_note",
  promptPresetNsfw: "prompt_preset_nsfw",
  promptPresetEnhanceDefinitions: "prompt_preset_enhance_definitions",
  characterSystemPrompt: "character_system_prompt",
  characterBase: "character_base",
  characterScenario: "character_scenario",
  characterPersonality: "character_personality",
  // Media (A7) — appearance text blocks for avatar/gallery descriptions.
  characterAvatar: "character_avatar",
  characterGallery: "character_gallery",
  persona: "persona",
  personaAvatar: "persona_avatar",
  toolInstructions: "tool_instructions",
  preflightCompaction: "preflight_compaction",
  recentHistory: "recent_history",
  mesExample: "mes_example",
  characterDepthPrompt: "character_depth_prompt",
  objectiveTask: "objective_task",
  objectiveLongTerm: "objective_long_term",
  sceneState: "scene_state",
  // Story Deck cards (Wave 5, DK-21a) — trailing-user-only card influence layer.
  storyCards: "story_cards",
  // Director message tools (DMT-12) — one-shot request-local instruction.
  requestInstruction: "request_instruction",
  insightsInstruction: "insights_instruction",
  postHistoryInstructions: "post_history_instructions",
  // Wave 6 — per-chat dynamic prompt (canvas slot chatDynamicPrompt).
  chatDynamicPrompt: "chat_dynamic_prompt",
  // AI assistant layers
  aiAssistantSystem: "ai_assistant_system",
  aiAssistantContext: "ai_assistant_context",
  aiAssistantExisting: "ai_assistant_existing",
  aiAssistantChatHistory: "ai_assistant_chat_history",
  aiAssistantInstruction: "ai_assistant_instruction",
} as const;

export const PROMPT_LAYER_SOURCE_TYPE = {
  promptPreset: "prompt_preset",
  characterSystemPrompt: "character_system_prompt",
  character: "character",
  // Media (A7) — sourced from the character/persona media fields.
  characterAvatar: "character_avatar",
  characterGallery: "character_gallery",
  personaAvatar: "persona_avatar",
  persona: "persona",
  loreEntry: "lore_entry",
  summaryMemory: "summary_memory",
  priorSummaries: "prior_summaries",
  retrievalMemory: "retrieval_memory",
  // Wave 6 — per-chat dynamic prompt sourced from Chat.dynamicPrompt.
  chat: "chat",
  objectiveTask: "objective_task",
  objectiveLongTerm: "objective_long_term",
  sceneState: "scene_state",
  // Story Deck cards (Wave 5, DK-21a) — trailing-user-only card influence layer.
  storyCards: "story_cards",
  // Director message tools (DMT-12) — one-shot request-local instruction.
  requestInstruction: "request_instruction",
  insightsInstruction: "insights_instruction",
  toolProfile: "tool_profile",
  compaction: "compaction",
  chatHistory: "chat_history",
  aiAssistant: "ai_assistant",
} as const;

export const PROMPT_LAYER_SOURCE_ID = {
  activeToolProfile: "active_tool_profile",
  preflight: "preflight",
} as const;

/** Generate a prefixed layer ID for a dynamically loaded lore entry. */
export function createLoreLayerId(id: string): string {
  return `lore_${id}`;
}

/** Generate a prefixed layer ID for a summary-memory block. */
export function createSummaryMemoryLayerId(id: string): string {
  return `summary_${id}`;
}

/** Generate a prefixed layer ID for a retrieval-memory block. */
export function createRetrievalMemoryLayerId(id: string): string {
  return `retrieval_${id}`;
}

/**
 * Formatting helpers that wrap raw text into prompt-ready blocks.
 *
 * - `characterHeader(name)`          — `"Character: {name}"`
 * - `scenarioHeader(text)`           — `"Scenario: {text}"`
 * - `personaBlock(name,desc,pronouns)` — `"User persona ({name}[, {pronouns}]): {desc}"`
 * - `loreHeader(title)`              — `"Lore: {title}"`
 * - `summaryMemory(kind, text)`      — `"[{kind}] {text}"`
 * - `retrievalMemory(src, content)`  — `"[Retrieved {src}] {content}"`
 * - `exampleMessages(text)`          — `"[Example messages]\n{text}"`
 */
export const PROMPT_FORMAT = {
  sceneState: (text: string) => `[Scene state] ${text}`,
  characterHeader: (name: string) => `Character: ${name}`,
  scenarioHeader: (text: string) => `Scenario: ${text}`,
  personaBlock: (name: string, desc: string, pronouns?: string | null) => {
    const tag = pronouns ? `${name}, ${pronouns}` : name;
    return `User persona (${tag}): ${desc}`;
  },
  loreHeader: (title: string) => `Lore: ${title}`,
  summaryMemory: (kind: string, text: string) => `[${kind}] ${text}`,
  objectiveTask: (injectPrompt: string, description: string) => {
    const task = description.trim();
    const lead = injectPrompt.trim();
    // The user's custom inject prompt (when set) frames HOW the active task is
    // presented; otherwise a default label. Either way the active task is the
    // last line so it reads as the thing to do now.
    return lead ? `${lead}\n[Active objective] ${task}` : `[Active objective] ${task}`;
  },
  objectiveLongTerm: (injectPrompt: string, description: string) => {
    const goal = description.trim();
    const lead = injectPrompt.trim();
    // The enduring long-term goal — persistent RP framing the model keeps in
    // mind across the whole story. Rendered just above the active short-term
    // objective so both goals sit together at the decision point.
    return lead ? `${lead}\n[Long-term goal] ${goal}` : `[Long-term goal] ${goal}`;
  },
  retrievalMemory: (sourceType: string, content: string) => `[Retrieved ${sourceType}] ${content}`,
  exampleMessages: (text: string) => `[Example messages]\n${text}`,
} as const;

/**
 * Reason strings attached to layers to explain why they were included or dropped.
 *
 * - `included`               — standard layer, always present
 * - `emptyLoreContent`        — lore entry had no content after trimming
 * - `activatedLoreEntry`      — lore entry matched and was activated
 * - `emptySummaryMemory`      — summary memory block was empty
 * - `emptyRetrievalMemory`    — retrieval memory block was empty
 * - `preflightCompaction(N)`  — preflight compaction dropped N messages
 */
export const PROMPT_LAYER_REASON = {
  included: "included",
  emptyLoreContent: "empty lore content",
  activatedLoreEntry: "activated lore entry",
  emptySummaryMemory: "empty summary memory",
  emptyRetrievalMemory: "empty retrieval memory",
  preflightCompaction: (droppedCount: number) => `preflight_compaction_dropped_${droppedCount}`,
  /** Wave 6 — summary memory disabled via chatSummary canvas slot (advanced mode). */
  chatSummaryDisabled: "disabled via prompt canvas",
} as const;

