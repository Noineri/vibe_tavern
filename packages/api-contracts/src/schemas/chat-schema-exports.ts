/**
 * The chat / Co-Author schema re-exports, extracted verbatim from
 * `schemas/index.ts` when the card field-baseline unit (owner decision
 * 2026-12-23) pushed that flat barrel over the 800-line ratchet — the gate's
 * only remedy is extraction. Part of the package's public surface through the
 * barrel's `export *`; no import site changes.
 */
export {
  createChatSchema,
  cloneChatSchema,
  sendMessageSchema,
  attachmentSchema,
  editMessageSchema,
  setVariantTtsAnnotationSchema,
  createMessageVariantSchema,
  renameChatSchema,
  setGreetingIndexSchema,
  updateDynamicPromptSchema,
  setCoauthorContextLinksSchema,
  renameBranchSchema,
  coauthorApplySchema,
  coauthorCorrectionSchema,
  coauthorCardBaselineSchema,
  coauthorTargetSchema,
  coauthorToolOutputSchema,
  coauthorTrackerTemplateOutputSchema,
  coauthorLoreBundleOutputSchema,
  coauthorLoreBundleSchema,
  LOREBOOK_REVIEW_SETTING_FIELDS,
  LORE_ENTRY_REVIEW_SETTING_FIELDS,
  coauthorSkillReadOutputSchema,
  contextSearchResultItemSchema,
  coauthorSearchOutputSchema,
  coauthorContextReadOutputSchema,
  skillCatalogEntrySchema,
  skillCatalogErrorSchema,
  skillCatalogSchema,
  skillImportResultSchema,
  skillContentSchema,
  skillSaveSchema,
  reorderSkillsSchema,
  coauthorEditItemSchema,
  coauthorSectionEditInputSchema,
  coauthorSectionWriteInputSchema,
} from "./chat-schema.js";
export type { CoauthorApplyRequest, CoauthorCorrection, CoauthorCardBaseline, CoauthorCardDraftConflict, CoauthorToolOutput, CoauthorTrackerTemplateOutput, CoauthorTarget, CoauthorEditorState, CoauthorEditItem, CoauthorSectionEditInput, CoauthorSectionWriteInput, SkillCatalogEntryDto, SkillCatalogError, SkillCatalog, SkillImportResult, SkillContentDto, SkillSaveDto, CoauthorSkillReadOutput, CoauthorDraftLorebook, CoauthorDraftLoreEntry, CoauthorLoreBundle, CoauthorLoreBundleOutput, ContextSearchResultItem, CoauthorSearchOutput, CoauthorContextReadOutput, LorebookReviewSettingField, LoreEntryReviewSettingField, LoreReviewSettingChange } from "./chat-schema.js";
