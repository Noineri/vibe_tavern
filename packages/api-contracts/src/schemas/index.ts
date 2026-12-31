export { pronounFormsSchema, createPersonaSchema, updatePersonaSchema, setPersonaSchema, personaExportQuerySchema, personaExportBulkQuerySchema, personaExportAvatarSchema, personaExportVtSchema, personaExportVtBulkSchema, stPronounSchema, stPersonaBackupSchema } from "./persona-schema.js";
export { agentPlanSchema, agentPlanTaskSchema } from "./agent-plan-schema.js";
export type { AgentPlan, AgentPlanTask } from "./agent-plan-schema.js";
export {
  storyDeckSchema,
  storyCardSchema,
  storyDeckModeSchema,
  storyTarotPresetSchema,
  storyTarotCardSchema,
  storyTarotDeckSchema,
  storyStagedEventCardSchema,
  storyStagedTarotCardSchema,
  storyStagedCardSchema,
  messageStoryCardSnapshotSchema,
  storyCardCommitSchema,
  storyDeckPlaySchema,
} from "./story-deck-schema.js";
export type {
  StoryDeck,
  StoryCard,
  StoryDeckMode,
  StoryTarotPreset,
  StoryTarotCard,
  StoryTarotDeck,
  StoryStagedEventCard,
  StoryStagedTarotCard,
  StoryStagedCard,
  MessageStoryCardSnapshot,
  StoryCardCommitRequest,
  StoryDeckPlayRequest,
} from "./story-deck-schema.js";
export {
  agentToolStatusSchema, agentTodoActivityResultSchema, agentAskStateSchema,
  agentPermissionStateSchema, agentToolActivitySchema, agentReviewActivitySchema,
  agentReviewBufferSnapshotSchema, agentDanglingCaptureSchema,
  agentReviewRoundSchema, agentReviewEnvelopeSchema,
} from "./agent-review-round-schema.js";
export type {
  AgentToolStatus, AgentTodoActivityResult, AgentAskState, AgentPermissionState,
  AgentToolActivity, AgentReviewBufferSnapshot, AgentDanglingCapture,
  AgentReviewRound, AgentReviewEnvelope,
} from "./agent-review-round-schema.js";
export { agentChatSessionCreateSchema, agentChatSessionDeleteResultSchema } from "./agent-chat-session-schema.js";
export type { AgentChatSessionCreateRequest, AgentChatSessionDeleteResult } from "./agent-chat-session-schema.js";
export {
  agentBranchForkSidechatRequestSchema,
  agentBranchForkSidechatResultSchema,
  agentBranchSidechatSummarySchema,
} from "./agent-branch-sidechat-schema.js";
export type {
  AgentBranchForkSidechatRequest,
  AgentBranchForkSidechatResult,
  AgentBranchSidechatSummary,
} from "./agent-branch-sidechat-schema.js";
export { agentThreadEventSchema } from "./agent-thread-event-schema.js";
export type { AgentThreadEventWire } from "./agent-thread-event-schema.js";
export {
  agentFeedOrderPositionSchema,
  agentFeedCursorPayloadSchema,
  agentFeedQuerySchema,
  resolveAgentFeedMode,
  agentFeedDefaultLimit,
  agentFeedEventSummarySchema,
  agentFeedBoundarySchema,
  agentFeedResponseSchema,
  agentFeedStaleWindowErrorSchema,
  agentEventDetailQuerySchema,
  agentEventDetailCursorPayloadSchema,
  agentEventDetailResponseSchema,
  AGENT_EVENT_DETAIL_ERROR_CODES,
  agentEventDetailErrorSchema,
} from "./agent-feed-schema.js";
export type {
  AgentFeedOrderPosition,
  AgentFeedCursorPayload,
  AgentFeedQuery,
  AgentFeedMode,
  AgentFeedEventSummary,
  AgentFeedBoundary,
  AgentFeedResponse,
  AgentFeedStaleWindowError,
  AgentEventDetailQuery,
  AgentEventDetailCursorPayload,
  AgentEventDetailResponse,
  AgentEventDetailErrorCode,
  AgentEventDetailError,
} from "./agent-feed-schema.js";
export {
  SIDECHAT_SEARCH_POLICY,
  sidechatSearchQuerySchema,
  sidechatSearchCursorPayloadSchema,
  sidechatSearchResultSchema,
  sidechatSearchResponseSchema,
  sidechatSearchStaleErrorSchema,
} from "./sidechat-search-schema.js";
export type {
  SidechatSearchQuery,
  SidechatSearchCursorPayload,
  SidechatSearchResult,
  SidechatSearchResponse,
  SidechatSearchStaleError,
} from "./sidechat-search-schema.js";
export { agentThreadProposalApplyRequestSchema } from "./agent-thread-proposal-schema.js";
export type { AgentThreadProposalApplyRequest } from "./agent-thread-proposal-schema.js";
export {
  agentKindSettingsSchema,
  agentKindSettingsPatchSchema,
} from "./agent-kind-settings-schema.js";
export type {
  AgentKindSettingsWire,
  AgentKindSettingsPatchRequest,
} from "./agent-kind-settings-schema.js";
export {
  agentChatSettingsSchema,
  agentChatSettingsPatchSchema,
} from "./agent-chat-settings-schema.js";
export {
  agentProfileModelSchema,
  agentProfileModelPutSchema,
} from "./agent-profile-model-schema.js";
export type {
  AgentProfileModelWire,
  AgentProfileModelPutRequest,
} from "./agent-profile-model-schema.js";
export type {
  AgentChatSettingsWire,
  AgentChatSettingsPatchRequest,
} from "./agent-chat-settings-schema.js";
export {
  reviewHunkCountsSchema,
  reviewOutcomeSchema,
  reviewTargetRecordSchema,
  agentReviewSnapshotSchema,
} from "./agent-review-snapshot.js";
export type {
  ReviewHunkCounts,
  ReviewOutcome,
  ReviewTargetRecord,
  AgentReviewSnapshot,
} from "./agent-review-snapshot.js";
export { createCharacterSchema, updateCharacterSchema, buildCharacterDraftSchema, createVersionSchema, renameVersionSchema } from "./character-schema.js";
export type { BuildCharacterDraft } from "./character-schema.js";
// The chat/co-author schema re-exports live in their own catalog module
// (extracted from this barrel when the field-baseline unit pushed it over the
// 800-line ratchet — the gate's only remedy is extraction). The public surface
// is unchanged: this star line re-exports the same names the explicit lists
// carried, and the package root already re-exports this barrel with `export *`.
export * from "./chat-schema-exports.js";
export { regenerateOverrideSchema } from "./chat-regenerate-schema.js";
export type { RegenerateOverride } from "./chat-regenerate-schema.js";
export {
  createLorebookSchema,
  updateLorebookMetaSchema,
  testActivationSchema,
  createLoreEntrySchema,
  updateLoreEntrySchema,
  reorderLoreEntriesSchema,
  importLorebookSchema,
  lorebookExportWarningSchema,
  lorebookExportResultSchema,
  lorebookLinkSchema,
  setLorebookLinksSchema,
  duplicateLorebookSchema,
} from "./lorebook-schema.js";
export type { LorebookExportResult } from "./lorebook-schema.js";
export {
  testProviderDraftSchema,
  saveProviderDraftSchema,
  updateProviderProfileSchema,
  saveProviderWithAuthorizationSchema,
  updateProviderWithAuthorizationSchema,
  favoriteProviderModelSchema,
  favoriteProviderModelQuerySchema,
  modelFavoriteScopeSchema,
  fetchModelsSchema,
  testChatSchema,
  testChatProfileSchema,
  tokenizeSchema,
  modelSettingsOverlaySchema,
  openRouterModelPreferenceSchema,
  openRouterModelPreferencesSchema,
  openRouterWarmingIntentSchema,
  chatOpenRouterWarmingLeaseSchema,
  samplerPresetPayloadSchema,
  coauthorGenerationSettingsSchema,
  upsertCoauthorConnectionSettingsSchema,
  reorderProviderProfilesSchema,
  reorderCoauthorProviderProfilesSchema,
} from "./provider-schema.js";
export type { CoauthorGenerationSettingsValue, UpsertCoauthorConnectionSettingsValue, ChatOpenRouterWarmingLease } from "./provider-schema.js";
export {
  modelCatalogErrorSchema, modelCatalogStatusSchema,
  modelCatalogRefreshRequestSchema, modelCatalogRefreshResponseSchema, modelOracleNoticeSchema,
  type ModelCatalogError, type ModelCatalogStatus, type ModelOracleNotice,
} from "./model-oracle-schema.js";
export * from "./provider-oauth-exports.js";
export { reorderTtsProfilesSchema } from "./tts-schema.js";
export { reorderSttProfilesSchema } from "./stt-schema.js";
export { reorderImageGenProfilesSchema } from "./image-gen-schema.js";
export {
  samplerSetSchema,
  samplerSetListSchema,
  createSamplerSetSchema,
  updateSamplerSetSchema,
  importSamplerSetSchema,
} from "./sampler-set-schema.js";
export type {
  SamplerSet,
  SamplerSetList,
  SamplerSetCreate,
  SamplerSetUpdate,
  SamplerSetImport,
} from "./sampler-set-schema.js";
export {
  formatTemplateSchema,
  formatTemplateListSchema,
  createFormatTemplateSchema,
  updateFormatTemplateSchema,
} from "./format-template-schema.js";
export type {
  FormatTemplate,
  FormatTemplateList,
  FormatTemplateCreate,
  FormatTemplateUpdate,
} from "./format-template-schema.js";
export {
  aiInstructionTemplateSchema,
  aiInstructionTemplateListSchema,
  createAiInstructionTemplateSchema,
  updateAiInstructionTemplateSchema,
} from "./ai-instruction-template-schema.js";
export type {
  AiInstructionTemplate,
  AiInstructionTemplateList,
  AiInstructionTemplateCreate,
  AiInstructionTemplateUpdate,
} from "./ai-instruction-template-schema.js";
export {
  providerProxyModeSchema,
  saveProxySchema,
  updateProxySchema,
  reorderProxiesSchema,
  setDefaultProxySchema,
} from "./proxy-schema.js";
export {
  createPromptPresetSchema,
  updatePromptPresetSchema,
  setPromptPresetSchema,
  reorderPromptPresetsSchema,
} from "./prompt-preset-schema.js";
export {
  autoSummaryConfigSchema,
  chatSummarySourceSchema,
  createChatSummarySchema,
  updateChatSummarySchema,
  generateChatSummarySchema,
  estimateChatSummaryBudgetSchema,
  chatSummaryBudgetSchema,
  manualSummaryRunStateSchema,
  manualSummaryStopResponseSchema,
  reorderChatSummariesSchema,
  updateMemorySettingsSchema,
  summarizeChatSchema,
  saveChatSummarySchema,
} from "./summarize-schema.js";
export type { ChatSummaryBudget, EstimateChatSummaryBudgetInput, ManualSummaryRunState, ManualSummaryStopResponse } from "./summarize-schema.js";

export {
  insightsConfigSchema,
  updateInsightsConfigSchema,
  objectiveModelSchema,
  insightsCompletionRefreshSchema,
  sceneTargetSchema,
  sceneGenerateSchema,
  sceneEditSchema,
  sceneTargetBodySchema,
  scenePreviewSchema,
  sceneBackfillStartSchema,
  objectiveTaskStatusSchema,
  addObjectiveTaskSchema,
  updateObjectiveTaskSchema,
  reorderObjectiveTasksSchema,
  setObjectiveDescriptionSchema,
  setObjectiveModeSchema,
  updateObjectiveLongTermGoalSchema,
  addObjectiveShortTermGoalSchema,
  updateObjectiveShortTermGoalSchema,
  selectObjectiveShortTermGoalSchema,
  updateObjectiveConfigSchema,
} from "./insights-schema.js";
export {
  sceneTrackerNodeSchema,
  sceneTrackerDslSchema,
  buildSceneValueSchema,
  buildSceneDataSchema,
  validateSceneData,
  sceneTrackerEditPathSegmentSchema,
  sceneTrackerEditPathSchema,
  resolveSceneDslPath,
  sceneTrackerConfigSchema,
  updateTrackerConfigSchema,
} from "./tracker-schema.js";
export type {
  SceneTrackerConfigInput,
  SceneTrackerConfigParsed,
  UpdateSceneTrackerConfig,
  ScenePathResolution,
} from "./tracker-schema.js";
export { trackerTemplateSchema, updateTrackerTemplateSchema } from "./tracker-template-schema.js";
export {
  importJsonSchema,
  importJsonBatchSchema,
  stDirectoryPathSchema,
} from "./debug-schema.js";

export {
  createScriptSchema,
  updateScriptSchema,
  setScriptScopeSchema,
  testScriptSchema,
  importScriptSchema,
  scriptLinkSchema,
  setScriptLinksSchema,
  bindScriptVisualSchema,
  scriptTestResultSchema,
  promptScriptTestResultSchema,
  diceScriptTestResultSchema,
  diceSampleRollSchema,
  interactiveScriptTestResultSchema,
  type ScriptTestResult,
  type PromptScriptTestResult,
  type DiceScriptTestResult,
  type DiceSampleRoll,
  type InteractiveScriptTestResult,
} from "./script-schema.js";
export {
  scriptSafetySettingsSchema,
  updateScriptSafetySettingsSchema,
  type ScriptSafetySettings,
  type UpdateScriptSafetySettings,
} from "./script-safety-settings-schema.js";
export { regexPlacementSchema, regexSubstituteSchema, regexApplyTargetSchema, regexTargetTypeSchema, createRegexPresetSchema, updateRegexPresetSchema, setRegexLinksSchema, resolveActiveRegexQuerySchema, createRegexProfileSchema, updateRegexProfileSchema, deleteRegexProfileQuerySchema, attachRegexRuleSchema, setRegexProfileLinksSchema, createRegexProfileBundleSchema, regexLinkTargetSchema } from "./regex-schema.js";
export type { RegexPlacementCode, RegexSubstituteCode, RegexApplyTargetValue, RegexTargetTypeValue, CreateRegexPresetInput, UpdateRegexPresetInput, SetRegexLinksInput, ResolveActiveRegexQuery, CreateRegexProfileInput, UpdateRegexProfileInput, DeleteRegexProfileQuery, AttachRegexRuleInput, SetRegexProfileLinksInput, CreateRegexProfileBundleInput, RegexLinkTarget } from "./regex-schema.js";
export { ttsBackendSchema, ttsTargetTypeSchema, ttsProfileConfigSchema, ttsProfileSchema, createTtsProfileSchema, updateTtsProfileSchema, setTtsLinksSchema, generateTtsSchema, draftTtsVoicesSchema, draftTtsPreviewSchema, draftTtsModelsSchema, localDockerStatusSchema, revealNarrationSchema } from "./tts-schema.js";
export type { TtsBackendValue, TtsTargetTypeValue, TtsProfileValue, CreateTtsProfileInput, UpdateTtsProfileInput, SetTtsLinksInput, GenerateTtsInput, DraftTtsVoicesInput, DraftTtsPreviewInput, DraftTtsModelsInput, LocalDockerStatus, RevealNarrationInput } from "./tts-schema.js";
export { sttBackendSchema, sttProfileConfigSchema, sttProfileSchema, createSttProfileSchema, updateSttProfileSchema, sttModelInfoSchema, draftSttModelsSchema } from "./stt-schema.js";
export type { SttBackendValue, SttProfileConfigValue, SttProfileValue, CreateSttProfileInput, UpdateSttProfileInput, SttModelInfoValue, DraftSttModelsInput } from "./stt-schema.js";
export { imageGenBackendSchema, imageGenKreaParamsSchema, imageGenerationModeSchema, imageGenSizeSupportSchema, imageGenCapabilityFlagsSchema, imageGenDefaultParamsSchema, imageGenModeSizePresetSchema, imageGenModeSizePresetsSchema, imageGenUserSizeEntrySchema, imageGenProfileSchema, createImageGenProfileSchema, updateImageGenProfileSchema, imageGenProbeResultSchema, imageGenModelInfoSchema, imageGenSamplerInfoSchema, imageGenSchedulerInfoSchema, imageGenDitSidecarsSchema, IMAGE_GEN_LISTING_SNAPSHOT_AT_HEADER, imageGenModelListQuerySchema, imageGenLoraInfoSchema, imageGenUpscalerInfoSchema, imageGenProgressInfoSchema, draftImageGenModelsSchema, imageGenGenerateOverridesSchema, generateImageGenSchema, draftImageGenPromptSchema, draftImageGenPromptResponseSchema, imageGenGeneratedAttachmentSchema, imageGenGenerateResponseSchema, promoteImageGenAttachmentSchema, imageGenGalleryPromoteResponseSchema, favoriteImageGenModelSchema, imageGenModelFavoriteSchema, imageGenModelSettingsOverlaySchema, imageGenModelSettingsSchema, upsertImageGenModelSettingsSchema, imageGenSamplerSetPayloadSchema, imageGenSamplerSetSchema, imageGenSamplerSetListSchema, createImageGenSamplerSetSchema, updateImageGenSamplerSetSchema, importImageGenSamplerSetSchema, imageGenPromptCapSchema, imageGenPromptCapListSchema, imagePromptTemplateRowKeySchema, imagePromptCanonSourceSchema, imagePromptTemplateCellSchema, imagePromptFamilyInfoSchema, imagePromptFamiliesSchema, setImageGenProfileFamilySchema, imageGenFamilyDetectionSourceSchema, imageGenFamilyDetectionAttemptSchema, imageGenFamilyDetectionResultSchema } from "./image-gen-schema.js";
export type { ImageGenBackendValue, ImageGenerationModeValue, ImageGenSizeSupportValue, ImageGenCapabilityFlagsValue, ImageGenDefaultParamsValue, ImageGenModeSizePresetValue, ImageGenModeSizePresetsValue, ImageGenUserSizeEntryValue, ImageGenProfileValue, CreateImageGenProfileInput, UpdateImageGenProfileInput, ImageGenProbeResultValue, ImageGenModelInfoValue, ImageGenSamplerInfoValue, ImageGenSchedulerInfoValue, ImageGenDitSidecarsValue, ImageGenLoraInfoValue, ImageGenUpscalerInfoValue, ImageGenProgressInfoValue, DraftImageGenModelsInput, ImageGenGenerateOverridesValue, GenerateImageGenInput, DraftImageGenPromptInput, DraftImageGenPromptResponseValue, ImageGenGeneratedAttachmentValue, ImageGenGenerateResponseValue, PromoteImageGenAttachmentInput, ImageGenGalleryPromoteResponseValue, FavoriteImageGenModelInput, ImageGenModelFavoriteValue, ImageGenModelSettingsOverlayValue, ImageGenModelSettingsValue, UpsertImageGenModelSettingsValue, ImageGenSamplerSetPayloadValue, ImageGenSamplerSet, ImageGenSamplerSetList, ImageGenSamplerSetCreate, ImageGenSamplerSetUpdate, ImageGenSamplerSetImport, ImageGenPromptCap, ImageGenPromptCapList, ImagePromptTemplateRowKeyValue, ImagePromptCanonSourceValue, ImagePromptTemplateCellValue, ImagePromptFamilyInfoValue, ImagePromptFamiliesValue, ImagePromptFamilyValue, SetImageGenProfileFamilyInput, ImageGenFamilyDetectionSourceValue, ImageGenFamilyDetectionAttemptValue, ImageGenFamilyDetectionResultValue } from "./image-gen-schema.js";

export {
  coauthorModuleSchema,
  coauthorModuleListSchema,
  setCoauthorModuleSchema,
  coauthorModuleCreateSchema,
  coauthorModuleUpdateSchema,
  reorderCoauthorModulesSchema,
  COAUTHOR_TOOL_KEYS,
  COAUTHOR_MAX_STEPS_MIN,
  COAUTHOR_MAX_STEPS_MAX,
  COAUTHOR_MAX_STEPS_DEFAULT,
} from "./coauthor-module.js";
export type {
  CoauthorModule,
  CoauthorToolSet,
  CoauthorModuleCreate,
  CoauthorModuleUpdate,
} from "./coauthor-module.js";

export {
  scriptKindSchema,
  diceModeSchema,
  diceActorTypeSchema,
  diceResolutionSchema,
  diceFinalizationPolicySchema,
  diceFaceShapeSchema,
  diceAttemptSchema,
  diceActorSnapshotSchema,
  diceRollFinalSchema,
  diceRollSnapshotSchema,
  diceRollRequestSchema,
  diceSetIncludedSchema,
  diceChooseFinalSchema,
  diceCheckDescriptorSchema,
  diceScriptDefinitionsSchema,
  diceDefinitionsResponseSchema,
  DICE_SCHEMA_MAX_DICE_COUNT,
  DICE_SCHEMA_MAX_SIDES,
  DICE_SCHEMA_MAX_STRING,
  DICE_SCHEMA_MAX_ATTEMPTS,
} from "./dice-schema.js";

export {
  experienceCopilotTargetSchema,
  experienceCopilotToolOutputSchema,
  experienceCopilotStepSchema,
  experienceCopilotLaunchContextSchema,
  experienceCopilotStreamRequestSchema,
  experienceCopilotRunQuerySchema,
  experienceCopilotStopRunResponseSchema,
  experienceCopilotRunActiveErrorSchema,
  experienceCopilotStreamAnswerSchema,
  type ExperienceCopilotStreamAskAnswer,
  experienceCopilotStreamPermissionAnswerSchema,
  experienceCopilotThreadSchema,
  experienceCopilotMessageSchema,
  experienceCopilotMessageEditSchema,
  experienceCopilotBoundVisualSchema,
  experienceCopilotContextMetricsSchema,
  experienceCopilotContextTargetTypeSchema,
  experienceCopilotContextLinkSchema,
  setCopilotContextLinksSchema,
  copilotTodoItemSchema,
  copilotTodoListSchema,
  copilotToolSetSchema,
  scriptAgentToolSetSchema,
  sidechatOocToolSetSchema,
  agentToolSetSchema,
  copilotProfileSchema,
  copilotProfileListSchema,
  copilotProfileCreateSchema,
  copilotProfileUpdateSchema,
  reorderCopilotProfilesSchema,
  COPILOT_TOOL_KEYS,
  SCRIPT_AGENT_TOOL_KEYS,
  SIDECHAT_OOC_TOOL_KEYS,
} from "./experience-copilot-schema.js";
export type {
  ExperienceCopilotTarget,
  ExperienceCopilotToolOutput,
  ExperienceCopilotStep,
  ExperienceCopilotLaunchContext,
  ExperienceCopilotStreamRequest,
  ExperienceCopilotRunQuery,
  ExperienceCopilotStopRunResponse,
  ExperienceCopilotRunActiveError,
  ExperienceCopilotStreamAnswer,
  ExperienceCopilotThreadWire,
  ExperienceCopilotMessageWire,
  ExperienceCopilotMessageEditRequest,
  ExperienceCopilotBoundVisual,
  ExperienceCopilotContextMetrics,
  ExperienceCopilotContextTargetType,
  ExperienceCopilotContextLink,
  SetCopilotContextLinksRequest,
  CopilotTodoItem,
  CopilotTodoList,
  CopilotToolSet,
  ScriptAgentToolSet,
  SidechatOocToolSet,
  AgentToolSet,
  CopilotProfile,
  CopilotProfileCreate,
  CopilotProfileUpdate,
} from "./experience-copilot-schema.js";

export {
  DIRECTOR_MESSAGE_TOOLS,
  DIRECTOR_MESSAGE_TOOL_NAMES,
  DIRECTOR_MESSAGE_RECORD_TYPES,
  proposeMessageEditInputSchema,
  proposeMessageVariantInputSchema,
  requestMessageSwipeInputSchema,
  directorMessageSourceIdentitySchema,
  directorMessageEditProposalSchema,
  directorMessageVariantProposalSchema,
  directorSwipePermissionMarkerSchema,
  directorSwipeGrantedReceiptSchema,
  directorSwipeDeniedReceiptSchema,
  directorSwipeToolOutputSchema,
  directorSwipeRunOutcomeSchema,
  DIRECTOR_SWIPE_RUN_OUTCOME_SSE_EVENT,
  directorSwipeRunOutcomeFrameSchema,
} from "./director-message-tools-schema.js";
export type {
  DirectorMessageToolName,
  DirectorMessageRecordType,
  DirectorMessageSourceIdentity,
  ProposeMessageEditInput,
  ProposeMessageVariantInput,
  RequestMessageSwipeInput,
  DirectorMessageEditProposal,
  DirectorMessageVariantProposal,
  DirectorSwipePermissionMarker,
  DirectorSwipeGrantedReceipt,
  DirectorSwipeDeniedReceipt,
  DirectorSwipeToolOutput,
  DirectorSwipeRunOutcome,
  DirectorSwipeRunOutcomeFrame,
} from "./director-message-tools-schema.js";

export { experienceTestDiscoverRequestSchema } from "./experience-test-discover-schema.js";
export type { ExperienceTestDiscoverRequestDto } from "./experience-test-discover-schema.js";

export {
  // Enums
  experienceCapabilitySchema,
  experienceControllerSchema,
  experienceViewerKindSchema,
  experienceSessionStatusSchema,
  experienceReducerStatusSchema,
  experienceEventVisibilitySchema,
  experienceEffectStatusSchema,
  experienceEffectKindSchema,
  experienceContextModeSchema,
  experienceStarterKindSchema,
  // Core envelopes
  experienceManifestSchema,
  experienceDeclaredCapabilitySchema,
  experienceParticipantSchema,
  experienceStartParticipantSchema,
  experienceViewerSchema,
  experienceSourceSnapshotSchema,
  experienceActionDescriptorSchema,
  experienceActionSchema,
  experienceEventSchema,
  experienceEffectRequestSchema,
  experienceTransitionSchema,
  experienceProjectedViewSchema,
  // Async flavor chatter (item 4)
  experienceChatterRequestSchema,
  experienceChatterViewSchema,
  experienceSetupFieldSchema,
  experienceSetupFieldOptionSchema,
  experienceSetupDefinitionSchema,
  experienceDefinitionSchema,
  // Starters
  experienceStarterManifestSchema,
  // Lifecycle requests
  experienceStartRequestSchema,
  experienceActionRequestSchema,
  experienceFinishRequestSchema,
  experienceRestartRequestSchema,
  experienceReportQueueRequestSchema,
  experienceReportClearRequestSchema,
  // Runtime request/query envelopes (IR-32 routes)
  experienceVisualsQuerySchema,
  experienceViewerQuerySchema,
  experienceConfigUpdateSchema,
  experienceVisualCreateSchema,
  experienceVisualUpdateSchema,
  experienceUndoRequestSchema,
  experienceRecalculateRequestSchema,
  experienceContextCaptureRequestSchema,
  experiencePromptOverrideContentSchema,
  // Stateless unsaved-source tester requests (Wave 8 / IR-81B)
  experienceTestRunRequestSchema,
  experienceTestSimulateRequestSchema,
  // Interactive playground requests (Wave 8 / IR-84A)
  experiencePlaygroundStartRequestSchema,
  experiencePlaygroundAdvanceRequestSchema,
  experiencePlaygroundTimerRequestSchema,
  // Realtime round commit + model seam (RM-7) + round launch envelope (RM-10)
  experienceRoundCommitRequestSchema,
  experienceRoundModelRequestSchema,
  experienceRoundModelResponseSchema,
  experienceRoundParticipantSchema,
  experienceRoundConfigResponseSchema,
  // Bounded-JSON guard + bounds
  jsonBoundsError,
  boundedJsonValue,
  INTERACTIVE_SCHEMA_MAX_ID,
  INTERACTIVE_SCHEMA_MAX_LABEL,
  INTERACTIVE_SCHEMA_MAX_STRING,
  INTERACTIVE_SCHEMA_MAX_REQUEST_ID,
  INTERACTIVE_SCHEMA_MAX_DEPTH,
  INTERACTIVE_SCHEMA_MAX_STATE_BYTES,
  INTERACTIVE_SCHEMA_MAX_PAYLOAD_BYTES,
  INTERACTIVE_SCHEMA_MAX_PAYLOAD_SCHEMA_BYTES,
  INTERACTIVE_SCHEMA_MAX_PAYLOAD_SCHEMA_DEPTH,
  INTERACTIVE_SCHEMA_MAX_ACTIONS,
  INTERACTIVE_SCHEMA_MAX_EVENTS,
  INTERACTIVE_SCHEMA_MAX_PARTICIPANTS,
  INTERACTIVE_SCHEMA_MAX_CAPABILITIES,
  INTERACTIVE_SCHEMA_MAX_EFFECTS,
  INTERACTIVE_SCHEMA_MAX_REVISION,
  INTERACTIVE_SCHEMA_MAX_SETUP_FIELDS,
  INTERACTIVE_SCHEMA_MAX_SETUP_OPTIONS,
  INTERACTIVE_SCHEMA_MAX_CHATTER_TEXT,
  INTERACTIVE_SCHEMA_TICK_MS_MIN,
  INTERACTIVE_SCHEMA_TICK_MS_MAX,
  INTERACTIVE_SCHEMA_MAX_TEST_STEPS,
  INTERACTIVE_SCHEMA_MAX_ROUND_LOG_EVENTS,
  INTERACTIVE_SCHEMA_MAX_ROUND_SUMMARY_CHARS,
  // DTO types
  type ExperienceStartRequestDto,
  type ExperienceActionDto,
  type ExperienceFinishRequestDto,
  type ExperienceRestartRequestDto,
  type ExperienceManifestDto,
  type ExperienceDefinitionDto,
  type ExperienceStarterManifestDto,
  type ExperienceTestRunRequestDto,
  type ExperienceTestSimulateRequestDto,
  type ExperiencePlaygroundStartRequestDto,
  type ExperiencePlaygroundAdvanceRequestDto,
  type ExperiencePlaygroundTimerRequestDto,
  type ExperienceRoundCommitRequestDto,
  type ExperienceRoundModelRequestDto,
  type ExperienceRoundModelResponseDto,
  type ExperienceRoundParticipantDto,
  type ExperienceRoundConfigResponseDto,
  type ExperienceSetupFieldOptionDto,
  type ExperienceSetupFieldDto,
  type ExperienceSetupDefinitionDto,
  type ExperienceChatterRequestDto,
  type ExperienceChatterViewDto,
} from "./interactive-schema.js";

export {
  servicePromptFieldKeySchema,
  servicePromptOverridesSchema,
  servicePromptProfileSchema,
  createServicePromptProfileRequestSchema,
  updateServicePromptProfileRequestSchema,
  servicePromptProfileListResponseSchema,
  servicePromptProfileDetailResponseSchema,
  setActiveServicePromptProfileRequestSchema,
  reorderServicePromptProfilesSchema,
} from "./service-prompt-schema.js";
export type {
  ServicePromptFieldKeyValue,
  ServicePromptOverrides,
  ServicePromptProfile,
  CreateServicePromptProfileRequest,
  UpdateServicePromptProfileRequest,
  ServicePromptProfileListResponse,
  ServicePromptProfileDetailResponse,
  SetActiveServicePromptProfileRequest,
  ReorderServicePromptProfilesRequest,
} from "./service-prompt-schema.js";

export {
  imagePromptCellKeySchema,
  imagePromptCellOverrideSchema,
  imagePromptProfileOverridesSchema,
  imagePromptProfileSchema,
  createImagePromptProfileRequestSchema,
  updateImagePromptProfileRequestSchema,
  imagePromptProfileListResponseSchema,
  imagePromptProfileDetailResponseSchema,
  setActiveImagePromptProfileRequestSchema,
  reorderImagePromptProfilesSchema,
} from "./image-prompt-profile-schema.js";
export type {
  ImagePromptCellKeyValue,
  ImagePromptCellOverrideValue,
  ImagePromptProfileOverridesValue,
  ImagePromptProfileValue,
  CreateImagePromptProfileRequest,
  UpdateImagePromptProfileRequest,
  ImagePromptProfileListResponse,
  ImagePromptProfileDetailResponse,
  SetActiveImagePromptProfileRequest,
  ReorderImagePromptProfilesRequest,
} from "./image-prompt-profile-schema.js";

export {
  regexAssistArchetypeSchema,
  regexAssistRuleDraftSchema,
  regexAssistRequestSchema,
  regexAssistResponseSchema,
} from "./regex-assist-schema.js";
export type { RegexAssistArchetype, RegexAssistRuleDraft, RegexAssistRequest, RegexAssistResponse } from "./regex-assist-schema.js";

export { aiAssistantModeSchema, aiAssistantRequestSchema } from "./ai-assistant-schema.js";
export type { AiAssistantRequest, AiAssistantStreamChunk, AiAssistantTokenCount } from "./ai-assistant-schema.js";

export {
  canonicalUtcInstantSchema,
  canonicalDecimalSchema,
  providerQuotaWindowKindSchema,
  providerBalanceKindSchema,
  providerBalanceUnitSchema,
  providerQuotaNoneReasonSchema,
  providerQuotaWindowSchema,
  providerBalanceAmountSchema,
  providerQuotaSnapshotSchema,
  windowedProviderQuotaConfigSchema,
  balanceProviderQuotaConfigSchema,
  noneProviderQuotaConfigSchema,
  providerQuotaConfigSchema,
  updateProviderQuotaConfigSchema,
  utcDaySchema,
  openRouterNonNegativeUsdSchema,
  openRouterLocalFreeAttemptsSchema,
  chatOpenRouterSpendSummarySchema,
  chatOpenRouterLastReplySchema,
  chatOpenRouterQuotaQuerySchema,
  chatOpenRouterQuotaRecordSchema,
  chatOpenRouterManualWarmIntentSchema,
  chatOpenRouterManualWarmStartSchema,
  chatOpenRouterManualWarmStopSchema,
  manualWarmOutcomeSchema,
  manualWarmProviderErrorSchema,
  manualWarmUnavailableReasonSchema,
  manualWarmNotSentReasonSchema,
} from "./provider-quota-schema.js";
export type {
  OpenRouterLocalFreeAttempts,
  ChatOpenRouterSpendSummary,
  ChatOpenRouterLastReply,
  ChatOpenRouterQuotaQuery,
  ChatOpenRouterQuotaRecord,
  ChatOpenRouterManualWarmIntent,
  ChatOpenRouterManualWarmStart,
  ChatOpenRouterManualWarmStop,
  ChatOpenRouterManualWarmState,
  ChatOpenRouterManualWarmOutcome,
  ChatOpenRouterManualWarmProviderError,
  ChatOpenRouterManualWarmUnavailableReason,
  ChatOpenRouterManualWarmNotSentReason,
} from "./provider-quota-schema.js";
export { MAX_USER_THEME_BYTES, USER_THEME_SLUG_PATTERN, userThemeSlugSchema, uploadUserThemeSchema, userThemeSummarySchema, userThemeSchema } from "./user-theme-schema.js";
export type { UploadUserTheme, UserThemeSummary, UserTheme } from "./user-theme-schema.js";
export { diagnosticsSelectionSchema, diagnosticsPreviewRequestSchema, diagnosticsZipRequestSchema } from "./diagnostics-schema.js";
export type { DiagnosticsSelectionInput, DiagnosticsPreviewRequest, DiagnosticsZipRequest } from "./diagnostics-schema.js";
export {
  backupCreateRequestSchema,
  backupUploadStartRequestSchema,
  backupUploadChunkRequestSchema,
  backupUploadCompleteRequestSchema,
  backupValidateRequestSchema,
  backupRestoreRequestSchema,
} from "./backup-schema.js";
export type {
  BackupCreateRequest,
  BackupUploadStartRequest,
  BackupUploadChunkRequest,
  BackupUploadCompleteRequest,
  BackupValidateRequest,
  BackupRestoreRequest,
} from "./backup-schema.js";
export { storageTraceCleanupScopeSchema, storageTraceCleanupRunSchema, STORAGE_TRACE_CLEANUP_MAX_DAYS } from "./storage-schema.js";
export type { StorageTraceCleanupScope, StorageTraceCleanupRunRequest } from "./storage-schema.js";
export { RECOVERY_ARCHIVE_NAME_MAX_LENGTH, RECOVERY_TOKEN_HEADER, recoveryRestoreRequestSchema, recoveryStartupFailureSchema } from "./recovery-schema.js";
export type { RecoveryRestoreRequest, RecoveryStartupFailure } from "./recovery-schema.js";
export {
  DATA_DIRECTORY_INSPECT_ACTIONS,
  DATA_DIRECTORY_SAFE_TARGET_KINDS,
  DATA_DIRECTORY_LOCATION_KINDS,
  DATA_DIRECTORY_INSTALL_KINDS,
  dataDirectoryInspectActionSchema,
  dataDirectorySafeTargetKindSchema,
  dataDirectoryLocationKindSchema,
  dataDirectoryInstallKindSchema,
  dataDirectoryRefusalSchema,
  dataDirectoryCapabilitySchema,
  dataDirectoryInspectRequestSchema,
  dataDirectoryInspectedTargetSchema,
  dataDirectoryLibraryFactsSchema,
  DATA_DIRECTORY_LEFT_BEHIND_BACKUP_REASONS,
  dataDirectoryLeftBehindBackupSchema,
  dataDirectoryInspectAnswerSchema,
  dataDirectoryConfirmRequestSchema,
  dataDirectoryConfirmAnswerSchema,
  dataDirectoryRemoveOverrideRequestSchema,
  dataDirectoryRemoveOverrideAnswerSchema,
} from "./data-directory-schema.js";
export { DATA_DIRECTORY_OPERATION_PHASES, dataDirectoryOperationPhaseSchema, dataDirectoryOperationRequestSchema, dataDirectoryOperationStatusAnswerSchema, dataDirectoryCancelAnswerSchema, dataDirectorySwitchCancelAnswerSchema } from "./data-directory-schema.js";
export { DATA_DIRECTORY_RECOVERY_ACTIONS, DATA_DIRECTORY_RECOVERY_CONFIRM_ACTIONS, dataDirectoryRecoveryActionSchema, dataDirectoryRecoveryStatusSchema, dataDirectoryRecoveryActionRequestSchema, dataDirectoryRecoveryActionAnswerSchema } from "./data-directory-recovery-schema.js";
export { fsOpenPathRequestSchema } from "./fs-schema.js";
export type { FsOpenPathRequest } from "./fs-schema.js";
export type { DataDirectoryOperationPhase, DataDirectoryOperationRequest, DataDirectoryOperationStatusAnswer, DataDirectoryCancelAnswer, DataDirectorySwitchCancelAnswer } from "./data-directory-schema.js";
export type { DataDirectoryRecoveryAction, DataDirectoryRecoveryStatus, DataDirectoryRecoveryActionRequest, DataDirectoryRecoveryActionAnswer } from "./data-directory-recovery-schema.js";
export type {
  DataDirectoryInspectAction,
  DataDirectorySafeTargetKind,
  DataDirectoryLocationKind,
  DataDirectoryInstallKind,
  DataDirectoryRefusalCode,
  DataDirectoryRefusal,
  DataDirectoryCapability,
  DataDirectoryInspectRequest,
  DataDirectoryInspectedTarget,
  DataDirectoryLibraryFacts,
  DataDirectoryLeftBehindBackup,
  DataDirectoryInspectAnswer,
  DataDirectoryConfirmRequest,
  DataDirectoryConfirmAnswer,
  DataDirectoryRemoveOverrideRequest,
  DataDirectoryRemoveOverrideAnswer,
} from "./data-directory-schema.js";
// The image-description setting's record types stay domain-owned
// (`ImageDescriptionTarget`/`ImageDescriptionSelection`/`ImageDescriptionSetting`
// from @vibe-tavern/domain) — the schemas are annotated with them, so only the
// schemas are exported here; no parallel wire type vocabulary.
export {
  imageDescriptionTargetSchema,
  imageDescriptionSelectionSchema,
  imageDescriptionSettingSchema,
} from "./image-description-settings-schema.js";

export { openRouterEndpointsLookupSchema, openRouterEndpointSchema, openRouterEndpointsStatusSchema, type OpenRouterEndpointsLookup, type OpenRouterEndpointsStatusDto } from "./provider-schema.js";

export { sidebarChatPreviewRequestSchema, sidebarChatPreviewSchema, sidebarChatPreviewResponseSchema } from "./chat-sidebar-preview-schema.js";
export type { SidebarChatPreviewRequest, SidebarChatPreviewResponse } from "./chat-sidebar-preview-schema.js";
export { BULK_CONTENT_MAX_IDS, bulkContentIdSchema, bulkContentIdListSchema, bulkContentActionSchema, bulkLoreEntryActionSchema, bulkLoreEntryRoleSchema, bulkLorebookActionRequestSchema, bulkLoreEntryActionRequestSchema, bulkContentOutcomeSchema, bulkContentFailureReasonSchema, bulkContentCleanupWarningSchema, bulkContentItemResultSchema, bulkContentCountsSchema, bulkContentResultSchema, bulkContentConflictCodeSchema, bulkContentRequestConflictSchema, bulkContentResponseSchema } from "./bulk-content-schema.js";
export type { BulkContentAction, BulkLoreEntryAction, BulkLoreEntryRole, BulkLorebookActionRequest, BulkLoreEntryActionRequest, BulkContentOutcome, BulkContentFailureReason, BulkContentCleanupWarning, BulkContentItemResult, BulkContentCounts, BulkContentResult, BulkContentConflictCode, BulkContentRequestConflict, BulkContentResponse } from "./bulk-content-schema.js";
