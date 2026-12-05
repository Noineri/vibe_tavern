export { assemblePrompt, estimateSummaryInputTokens, resolveHistoryAsModelSees } from "./assemble.js";
export { transformHistoryMessages, type HistoryMessageTransformInputs } from "./history-message-transform.js";
export { getSummaryStrategy, SUMMARY_STRATEGIES } from "./summary/summary-strategies.js";
export { getAiAssistantAssembler, AI_ASSISTANT_ASSEMBLERS } from "./ai-assistant/ai-assistant-assemblers.js";
export { getInsightsAssembler, INSIGHTS_ASSEMBLERS } from "./insights/insights-assemblers.js";
export type { AiAssistantAssembler } from "./ai-assistant/ai-assistant-assembler.js";
export type { InsightsAssembler, InsightsKind } from "./insights/insights-assembler.js";
export type { SummaryStrategy } from "./summary/summary-strategy.js";
export { activateLoreEntries, type ActivatableLoreEntry } from "./lore-activation.js";
export { parseFindRegex, compileRegexScript, filterRegexPresets, applyRegexLayer, applyRegexToChatHistory, escapeRegexLiteral, createValueEscapingMacroSource } from "./regex-engine.js";
export type { ParsedFindRegex, RegexMacroSource, CompiledRegexScript, RegexHistoryMessage } from "./regex-engine.js";
export { createPhaseOneMacroEngine, createFullMacroEngine, extractMacroNames, VOLATILE_MACRO_NAMES } from "./macro-registry.js";
export { formatIdleDuration } from "./macro-static-text-resolvers.js";
export { getMacroCatalog } from "./macro-catalog.js";
export {
	findDroppedStMacroWarnings,
	DROPPED_ST_MACROS,
} from "./dropped-st-macro-warnings.js";
export type { MacroCatalogEntry, MacroCategory } from "./macro-registry.js";
export { PRESET_PRONOUN_FORMS, resolvePronounForms } from "./pronoun-forms.js";
export { buildPromptVariableContext } from "./prompt-variable-context.js";
export { buildAssemblyVariableContext } from "./assembly-variable-context.js";
export { MacroVariableScope } from "./macro-variable-scope.js";
export { PROMPT_LAYER_ID, PROMPT_LAYER_PRIORITY, PROMPT_LAYER_SOURCE_TYPE, PROMPT_FORMAT, createLoreLayerId } from "./prompt-layer-constants.js";
export { buildStoryCardsLayer } from "./layer-factory.js";
export { formatStoryCardsPromptBlock } from "./story-cards-format.js";
export { formatSceneHistory, escapeXml, type SceneInjectionEntry, type SceneInjectionFormat } from "./scene-injection.js";
export { setTokenCountFn, setModelHint, setSeparatorSideFn, estimateMessageArrayTokens, findSafeCompactionBoundary, planHistoryCompaction, measureHistoryInputTokens, estimateTokens, type SeparatorSide } from "./compaction.js";
export { countHistoryPieces, countHistoryTokens, formatHistoryPiece, formatRecentMessages } from "./history-token-count.js";
// ─── Experience model-effect prompt (IR-41, Wave 4) ───────────────────────────
// Pure frozen-RP-context construction + budget reduction, and fixed-order model
// prompt assembly → AssemblePromptResponse. No I/O; the experience services
// (IR-42 / IR-43) resolve inputs and call these.
export {
	buildExperienceContext,
	characterSnapshotText,
	personaSnapshotText,
	type ExperienceBudget,
	type ExperienceContextBundle,
	type ExperienceContextCharacter,
	type ExperienceContextInput,
	type ExperienceContextMessage,
	type ExperienceContextPersona,
	type ExperienceContextSummary,
	type ExperienceContextTokenAccounting,
} from "./experience-context.js";
export { buildExperienceModelPrompt, type ExperienceModelPromptInput } from "./experience-model-prompt.js";
export type { AiAssistantMode, PromptAssemblyContext, PromptAssemblyResult, PromptLayer, RecentMessage } from "./types.js";
