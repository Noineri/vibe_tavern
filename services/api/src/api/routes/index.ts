import { Hono } from "hono";
import { createUserThemeRoutes } from "./user-theme.js";
import type { RuntimeApi } from "../contract/runtime-api.js";
import { createDebugRoutes } from "./debug.js";
import { createChatRoutes } from "./chat.js";
import { createCharacterRoutes } from "./character.js";
import { createPersonaRoutes } from "./persona.js";
import { createLorebookRoutes } from "./lorebook.js";
import { createScriptRoutes } from "./script.js";
import { createRegexRoutes } from "./regex.js";
import { createTtsRoutes } from "./tts.js";
import { createSttRoutes } from "./stt.js";
import { createImageGenRoutes } from "./image-gen.js";
import { createServicePromptRoutes } from "./service-prompts.js";
import { createImagePromptProfileRoutes } from "./image-prompt-profiles.js";
import { createProviderRoutes } from "./provider.js";
import { createProviderOAuthRoutes } from "./provider-oauth.js";
import { createProxyRoutes } from "./proxy.js";
import { createPresetRoutes } from "./preset.js";
import { createImportRoutes } from "./import.js";
import { createAssetRoutes } from "./asset.js";
import { createSettingsRoutes } from "./settings.js";
import { createMobileAccessRoutes } from "./mobile-access.js";
import { createInsightsRoutes } from "./insights.js";
import { createRuntimeRoutes } from "./runtime.js";
import { createFsRoutes } from "./fs.js";
import { createDiagnosticsRoutes } from "./diagnostics.js";
import { createBackupRoutes } from "./backup.js";
import { createStorageRoutes } from "./storage.js";
import { createCoauthorSkillRoutes } from "./coauthor-skill.js";
import { createCopilotSkillRoutes } from "./copilot-skill.js";
import { createCopilotProfileRoutes } from "./copilot-profile.js";
import { createAgentPlanRoutes } from "./agent-plan.js";
import { createAgentBranchPlanRoutes } from "./agent-branch-plan.js";
import { createAgentBranchDeckRoutes } from "./agent-branch-deck.js";
import { createSamplerSetRoutes } from "./sampler-set.js";
import { createFormatTemplateRoutes } from "./format-template.js";
import { createAiInstructionTemplateRoutes } from "./ai-instruction-template.js";
import { createDiceRoutes } from "./dice.js";
import { createExperienceRoutes } from "./experience.js";
import { createExperienceCopilotRoutes } from "./experience-copilot.js";
import { createAgentChatSessionsRoutes } from "./agent-chat-sessions.js";
import { createAgentKindSettingsRoutes } from "./agent-kind-settings.js";
import { createAgentChatSettingsRoutes } from "./agent-chat-settings.js";
import { createAgentThreadProposalRoutes } from "./agent-thread-proposals.js";
import { createAgentThreadEventsRoutes } from "./agent-thread-events.js";
import { createAgentFeedRoutes } from "./agent-feed.js";
import { createSidechatSearchRoutes } from "./sidechat-search.js";
import { createAgentBranchSidechatRoutes } from "./agent-branch-sidechat.js";
import { createDataDirectoryActionRoutes } from "./data-directory.js";

export type { RuntimeApi } from "../contract/runtime-api.js";

export function createApiRouter(runtime: RuntimeApi) {
  return new Hono()
    .route("/", createUserThemeRoutes(runtime.userThemes))
    .route("/", createDebugRoutes({ bootstrap: runtime.bootstrap }))
    .route("/", createChatRoutes(runtime.chat))
    .route("/", createCharacterRoutes(runtime.character))
    .route("/", createPersonaRoutes(runtime.persona))
    .route("/", createLorebookRoutes(runtime.lorebook))
    .route("/", createScriptRoutes(runtime.script))
    .route("/", createServicePromptRoutes(runtime.servicePrompts))
    .route("/", createImagePromptProfileRoutes(runtime.imagePromptProfiles))
    .route("/", createRegexRoutes(runtime.regex))
    .route("/", createTtsRoutes(runtime.tts))
    .route("/", createSttRoutes(runtime.stt))
    .route("/", createImageGenRoutes(runtime.imageGen))
    .route("/", createProviderRoutes(runtime.provider))
    .route("/", createProviderOAuthRoutes(runtime.providerOAuth))
    .route("/", createProxyRoutes(runtime.proxy))
    .route("/", createPresetRoutes(runtime.preset))
    .route("/", createImportRoutes(runtime.importExport))
    .route("/", createAssetRoutes(runtime.asset))
    .route("/", createSettingsRoutes(runtime.settings))
    .route("/", createMobileAccessRoutes(runtime.mobileAccess))
    .route("/", createInsightsRoutes(runtime.insights))
    .route("/", createDiceRoutes(runtime.dice))
    .route("/", createExperienceRoutes(runtime.experience))
    .route("/", createExperienceCopilotRoutes(runtime.experienceCopilot))
    .route("/", createAgentChatSessionsRoutes(runtime.experienceCopilot))
    .route("/", createAgentKindSettingsRoutes(runtime.experienceCopilot))
    .route("/", createAgentChatSettingsRoutes(runtime.experienceCopilot))
    .route("/", createAgentThreadProposalRoutes(runtime.agentThreadProposals))
    .route("/", createAgentThreadEventsRoutes(runtime.experienceCopilot))
    .route("/", createAgentFeedRoutes(runtime.agentFeed))
    .route("/", createSidechatSearchRoutes(runtime.sidechatSearch))
    .route("/", createAgentBranchSidechatRoutes(runtime.experienceCopilot))
    .route("/", createRuntimeRoutes())
    .route("/", createFsRoutes(runtime.system))
    .route("/", createDiagnosticsRoutes(runtime.diagnostics))
    .route("/", createBackupRoutes(runtime.backup))
    .route("/", createStorageRoutes(runtime.storage))
    .route("/", createCoauthorSkillRoutes(runtime.coauthorSkills))
    .route("/", createCopilotSkillRoutes(runtime.copilotSkills))
    .route("/", createCopilotProfileRoutes(runtime.copilotProfiles))
    .route("/", createAgentPlanRoutes(runtime.agentPlan))
    .route("/", createAgentBranchPlanRoutes(runtime.agentPlan))
    .route("/", createAgentBranchDeckRoutes(runtime.storyDeck))
    .route("/", createSamplerSetRoutes(runtime.samplerSets))
    .route("/", createFormatTemplateRoutes(runtime.formatTemplates))
    .route("/", createAiInstructionTemplateRoutes(runtime.aiInstructionTemplates))
    .route("/", createDataDirectoryActionRoutes(runtime.dataDirectory))
  ;
}

export type AppType = ReturnType<typeof createApiRouter>;
