import type {
  BootstrapRuntimeApi, ServicePromptRuntimeApi, ImagePromptProfileRuntimeApi,
  ChatRuntimeApi, CharacterRuntimeApi, CharacterAssetRuntimeApi, PersonaRuntimeApi,
  LorebookRuntimeApi, ScriptRuntimeApi, RegexRuntimeApi, TtsRuntimeApi, SttRuntimeApi,
  ImageGenRuntimeApi, ProviderRuntimeApi, ProxyRuntimeApi, PresetRuntimeApi,
  ImportExportRuntimeApi, AssetRuntimeApi, CoauthorSkillsRuntimeApi,
  CopilotSkillsByKindRuntimeApi, AiAssistantRuntimeApi, SettingsRuntimeApi,
  MobileAccessRuntimeApi, InsightsRuntimeApi, DiceRuntimeApi, ExperienceRuntimeApi,
  ExperienceCopilotRuntimeApi, AgentThreadProposalsRuntimeApi, CopilotProfileRuntimeApi,
  AgentPlanRuntimeApi, SamplerSetRuntimeApi, FormatTemplateRuntimeApi, AiInstructionTemplateRuntimeApi,
  StoryDeckRuntimeApi,
} from "./runtime-api.js";
import type { TrackerTemplateApi } from "./tracker-template-api.js";
import type { DataDirectoryRuntimeApi } from "./data-directory-api.js";
import type { AgentFeedRuntimeApi } from "./agent-feed-api.js";
import type { SidechatSearchRuntimeApi } from "./sidechat-search-api.js";
import type { UserThemeRuntimeApi } from "./user-theme-api.js";
import type { SystemRuntimeApi } from "./system-api.js";
import type { DiagnosticsRuntimeApi } from "./diagnostics-api.js";
import type { BackupRuntimeApi } from "./backup-api.js";
import type { StorageRuntimeApi } from "./storage-api.js";
import type { ProviderOAuthRuntimeApi } from "./provider-oauth-api.js";

/** Composition only; feature contracts remain independently importable. */
export interface RuntimeApi extends TrackerTemplateApi {
  userThemes: UserThemeRuntimeApi;
  system: SystemRuntimeApi;
  diagnostics: DiagnosticsRuntimeApi;
  /** The whole-install .vtbackup download (BR-3); the restore flow arrives
   * with BR-4/BR-5 on its own slice. */
  backup: BackupRuntimeApi;
  /** BR-9: the usage report and the explicitly user-requested trace cleanup
   *  (preview + run); traces only, never chats or messages. */
  storage: StorageRuntimeApi;
  bootstrap: BootstrapRuntimeApi["bootstrap"];
  servicePrompts: ServicePromptRuntimeApi;
  imagePromptProfiles: ImagePromptProfileRuntimeApi;
  chat: ChatRuntimeApi;
  character: CharacterRuntimeApi & CharacterAssetRuntimeApi;
  persona: PersonaRuntimeApi;
  lorebook: LorebookRuntimeApi;
  script: ScriptRuntimeApi;
  regex: RegexRuntimeApi;
  tts: TtsRuntimeApi;
  stt: SttRuntimeApi;
  imageGen: ImageGenRuntimeApi;
  provider: ProviderRuntimeApi;
  /** The ChatGPT-plan sign-in slice (SO-24) — sanitized status plus
   * local-admin-gated login/launch/cancel and account operations. */
  providerOAuth: ProviderOAuthRuntimeApi;
  proxy: ProxyRuntimeApi;
  preset: PresetRuntimeApi;
  importExport: ImportExportRuntimeApi;
  asset: AssetRuntimeApi;
  coauthorSkills: CoauthorSkillsRuntimeApi;
  /** Copilot skills (CP-5, AS-8d1) — same wire contract as coauthorSkills,
   * keyed by agent kind: each kind with a skill library answers `?kind=`. */
  copilotSkills: CopilotSkillsByKindRuntimeApi;
  aiAssistant: AiAssistantRuntimeApi;
  settings: SettingsRuntimeApi;
  mobileAccess: MobileAccessRuntimeApi;
  insights: InsightsRuntimeApi;
  dice: DiceRuntimeApi;
  experience: ExperienceRuntimeApi;
  experienceCopilot: ExperienceCopilotRuntimeApi;
  /** Thread proposal resolution (SC-11) — the sidechat objective proposals'
   * apply/reject slice (its own adapter, like every sub-interface). */
  agentThreadProposals: AgentThreadProposalsRuntimeApi;
  /** Agent-feed paged reads (AFP-11) — the additive feed/detail pair over the
   * AFP-10 domain projection; the legacy full-list reads stay untouched. */
  agentFeed: AgentFeedRuntimeApi;
  /** Existing-session, bounded sidechat-only message search (SQC-3b). */
  sidechatSearch: SidechatSearchRuntimeApi;
  copilotProfiles: CopilotProfileRuntimeApi;
  agentPlan: AgentPlanRuntimeApi;
  /** The per-branch story deck pair (DK-3) — its own adapter, like every
   *  sub-interface. */
  storyDeck: StoryDeckRuntimeApi;
  samplerSets: SamplerSetRuntimeApi;
  formatTemplates: FormatTemplateRuntimeApi;
  aiInstructionTemplates: AiInstructionTemplateRuntimeApi;
  /** The Data block's action slice (DATA_DIRECTORY_SWITCH_PLAN DS-12): the
   *  capability, the ONE preview, the confirm and the operation lifecycle
   *  with its cancels — the routes the composed boot serves. The RECOVERY
   *  slice (readRecoveryStatus/runRecoveryAction) is deliberately NOT here:
   *  it mounts where the boot refused (the recovery app's data-directory
   *  routes), never on the main app. */
  dataDirectory: Pick<
    DataDirectoryRuntimeApi,
    | "readCapability"
    | "inspectDataDirectory"
    | "confirmDataDirectory"
    | "readOperationStatus"
    | "cancelOperation"
    | "cancelPendingSwitch"
    | "removeOverrideVariable"
  >;
}
