import type { OpenRouterEndpointsMirror } from "../../domain/providers/openrouter-endpoints-mirror.js";
import type { RuntimeApi } from "../contract/runtime-api.js";
import { UserThemeAdapter } from "./user-theme-adapter.js";
import { UserThemeLibrary } from "../../domain/themes/user-theme-library.js";
import { SystemAdapter } from "./system-adapter.js";
import { DiagnosticsAdapter } from "./diagnostics-adapter.js";
import { BackupAdapter } from "./backup-adapter.js";
import { StorageAdapter } from "./storage-adapter.js";
import type { StoreContainer } from "@vibe-tavern/db";
import type { SessionRuntime } from "../../runtime/session/session-runtime.js";
import type { ProviderProfileService } from "../../domain/providers/provider-profile-service.js";
import type { LiveChatOrchestrator } from "../../domain/chat/live-chat-orchestrator.js";
import type { ChatSummaryService } from "../../domain/chat/chat-summary-service.js";
import type { PromptPresetService } from "../../domain/prompt/prompt-preset-service.js";
import type { AssetService } from "../../domain/asset/asset-service.js";
import type { AttachmentAssetLoader } from "../../infrastructure/ai/vision-gate.js";
import type { MobileAccessService } from "../../domain/mobile-access/mobile-access-service.js";
import { BootstrapAdapter } from "./bootstrap-adapter.js";
import { ChatAdapter } from "./chat-adapter.js";
import { CharacterAdapter } from "./character-adapter.js";
import { PersonaAdapter } from "./persona-adapter.js";
import { LorebookAdapter } from "./lorebook-adapter.js";
import { ScriptAdapter } from "./script-adapter.js";
import { RegexAdapter } from "./regex-adapter.js";
import { TtsAdapter } from "./tts-adapter.js";
import { NarrationLibraryService } from "../../domain/tts/narration-library.js";
import { SttAdapter } from "./stt-adapter.js";
import { ImageGenAdapter } from "./image-gen-adapter.js";
import { ProviderAdapter } from "./provider-adapter.js";
import { createUnavailableProviderOAuthApi, type ProviderOAuthAdapterInstance } from "./provider-oauth-adapter.js";
import type { ProviderOAuthRuntimeApi } from "../contract/provider-oauth-api.js";
import { ProxyAdapter } from "./proxy-adapter.js";
import { PresetAdapter } from "./preset-adapter.js";
import { ImportExportAdapter } from "./import-export-adapter.js";
import { AssetAdapter } from "./asset-adapter.js";
import { AiAssistantAdapter } from "./ai-assistant-adapter.js";
import { InsightsAdapter } from "./insights-adapter.js";
import type { ObjectiveService } from "../../domain/insights/objective-service.js";
import type { SceneTrackerService } from "../../domain/insights/tracker-service.js";
import { SettingsAdapter } from "./settings-adapter.js";
import { MobileAccessAdapter } from "./mobile-access-adapter.js";
import { CoauthorSkillAdapter } from "./coauthor-skill-adapter.js";
import { CopilotSkillAdapter, createCopilotSkillKindResolver } from "./copilot-skill-adapter.js";
import type { CopilotSkillsByKindRuntimeApi } from "../contract/runtime-api.js";
import { COAUTHOR_SKILL_LIBRARY } from "../contract/skill-contracts.js";
import type { AgentKindId } from "../../domain/agent/agent-kind.js";
import { CopilotProfileAdapter } from "./copilot-profile-adapter.js";
import { AgentPlanAdapter } from "./agent-plan-adapter.js";
import { StoryDeckAdapter } from "./story-deck-adapter.js";
import type { StoryPlanSync } from "../../domain/director/story-plan-sync.js";
import { SamplerSetAdapter } from "./sampler-set-adapter.js";
import { FormatTemplateAdapter } from "./format-template-adapter.js";
import { AiInstructionTemplateAdapter } from "./ai-instruction-template-adapter.js";
import { ServicePromptAdapter } from "./service-prompt-adapter.js";
import { ImagePromptProfileAdapter } from "./image-prompt-profile-adapter.js";
import { DiceAdapter } from "./dice-adapter.js";
import { ExperienceAdapter } from "./experience-adapter.js";
import { ExperienceCopilotAdapter } from "./experience-copilot-adapter.js";
import { AgentThreadProposalAdapter } from "./agent-thread-proposal-adapter.js";
import { AgentFeedAdapter } from "./agent-feed-adapter.js";
import { SidechatSearchAdapter } from "./sidechat-search-adapter.js";
import { runDirectorMessageEditorDelegate } from "../../domain/director/director-message-editor-delegate.js";
import { createDirectorSwipeGenerationDelegate } from "../../domain/director/director-swipe-delegate.js";
import { createServerBusyAnswer } from "../../server/server-busy.js";
import { createAiAssistantDeps } from "../../domain/ai-assistant/ai-assistant-deps.js";
import { brandId, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import { notFound, internal } from "../../shared/errors.js";
import type { SkillLibraryService } from "../../domain/coauthor/skills/skill-library.js";
import type { DiceService } from "../../domain/dice/dice-service.js";
import type { ExperienceService } from "../../domain/interactive/experience-service.js";
import type { ExperienceResourceService } from "../../domain/interactive/experience-resource-service.js";
import type { ExperienceReplayService } from "../../domain/interactive/experience-replay-service.js";
import type { ExperienceModelEffectService } from "../../domain/interactive/experience-model-effect-service.js";
import type { ExperienceContextService } from "../../domain/interactive/experience-context-service.js";

/**
 * Thin composite that wires domain adapters into the RuntimeApi contract.
 * No business logic lives here — every method is owned by a sub-adapter.
 *
 * This is the composition root for the adapter layer: it instantiates the 14
 * domain adapters and exposes them as the flat `RuntimeApi` shape that routes
 * consume. Each adapter is independently testable and owns its own store/service
 * dependencies. To add a new domain, create an adapter and wire it here.
 */
export class RuntimeApiAdapter implements RuntimeApi {
  readonly userThemes: UserThemeAdapter;
  readonly system: SystemAdapter;
  readonly diagnostics: DiagnosticsAdapter;
  readonly backup: BackupAdapter;
  readonly storage: StorageAdapter;
	readonly bootstrap: RuntimeApi["bootstrap"];
	readonly servicePrompts: ServicePromptAdapter;
	readonly imagePromptProfiles: ImagePromptProfileAdapter;
	readonly chat: ChatAdapter;
	readonly character: CharacterAdapter;
	readonly persona: PersonaAdapter;
	readonly lorebook: LorebookAdapter;
	readonly script: ScriptAdapter;
	readonly regex: RegexAdapter;
	readonly tts: TtsAdapter;
	readonly stt: SttAdapter;
	readonly imageGen: ImageGenAdapter;
	readonly provider: ProviderAdapter;
	readonly providerOAuth: ProviderOAuthRuntimeApi;
	readonly proxy: ProxyAdapter;
	readonly preset: PresetAdapter;
	readonly importExport: ImportExportAdapter;
	readonly asset: AssetAdapter;
	readonly aiAssistant: AiAssistantAdapter;
	readonly settings: SettingsAdapter;
	readonly mobileAccess: MobileAccessAdapter;
	readonly insights: InsightsAdapter;
	readonly coauthorSkills: CoauthorSkillAdapter;
	readonly copilotSkills: CopilotSkillsByKindRuntimeApi;
	readonly copilotProfiles: CopilotProfileAdapter;
	readonly agentPlan: AgentPlanAdapter;
	readonly storyDeck: StoryDeckAdapter;
	readonly samplerSets: SamplerSetAdapter;
	readonly formatTemplates: FormatTemplateAdapter;
	readonly aiInstructionTemplates: AiInstructionTemplateAdapter;
	readonly dice: DiceAdapter;
	readonly experience: ExperienceAdapter;
	readonly experienceCopilot: ExperienceCopilotAdapter;
	readonly agentThreadProposals: AgentThreadProposalAdapter;
	readonly agentFeed: AgentFeedAdapter;
	readonly sidechatSearch: SidechatSearchAdapter;
	/** The server's busy answer (BR-13b) — the ONE composition of
	 *  server-busy.ts's registry inventory, built ONCE in this constructor:
	 *  this backup adapter's merge gate reads it, and the data-directory
	 *  operations' deps receive it (server-runtime hands
	 *  `runtime.serverBusy` to the surface factory — never a second
	 *  composition of the inventory, the copy #2 rule). */
	readonly serverBusy: () => boolean;
	/** The Data block's action slice (DS-12) — the composed boot wires the
	 *  real surface AFTER construction (server-runtime): the surface reads
	 *  `runtime.serverBusy` above, which exists only once this constructor
	 *  has run. A harness without the late wiring fails closed. */
	dataDirectory: RuntimeApi["dataDirectory"];

	constructor(
		stores: StoreContainer,
		providerProfileService: ProviderProfileService,
	proxyService: import("../../domain/providers/proxy-service.js").ProxyService,
		liveChatOrchestrator: LiveChatOrchestrator,
		chatSummaryService: ChatSummaryService,
		sessionRuntime: SessionRuntime,
		promptPresetService: PromptPresetService,
		assetService: AssetService,
		mobileAccessService: MobileAccessService,
		objectiveService: ObjectiveService,
		trackerService: SceneTrackerService,
		skillLibraryService: SkillLibraryService,
		diceService: DiceService,
		experienceService: ExperienceService,
		experienceResourceService: ExperienceResourceService,
		experienceReplayService: ExperienceReplayService,
		experienceModelEffectService: ExperienceModelEffectService,
		experienceContextService: ExperienceContextService,
		copilotSkillService: SkillLibraryService,
		/** Script-agent skill library (AS-8d1) — the script kind's own roots
		 * (`<dataDir>/agent-script/skills` + the built-in asset root). Optional so
		 * lifecycle-only test harnesses can construct the adapter without it
		 * (a `?kind=script` request then answers the same unknown-kind 400 as an
		 * unregistered id). */
		scriptSkillService?: SkillLibraryService,
		/** Sidechat skill library (SIDECHAT_PLAN SC-5) — the `sidechat-ooc`
		 * kind's own roots (`<dataDir>/agent-sidechat/skills` + the built-in
		 * asset root). Optional for the same reason as the script one (a
		 * `?kind=sidechat-ooc` request then answers the unknown-kind-shaped
		 * 400). */
		sidechatSkillService?: SkillLibraryService,
		attachmentAssetLoader: AttachmentAssetLoader = (assetId) => assetService.loadBuffer(assetId),
		/** DR-3b: the story-plan sync the branch-plan PUT delegates to
		 * (StoryPlanSync.applyPlan — normalize-or-422 + save + ACTIVE-branch
		 * projection), DR-5's proposal apply reuses for the next-event
		 * insert (insertNextEvent), DK-4a's deck play route delegates to
		 * for playCard, and BR-13b's busy answer reads hasInFlightWork
		 * (the follow-back tail chain). Optional: harnesses without it keep
		 * the plain store save / the unavailability 404 and contribute
		 * "not busy" to the merge gate's busy answer; production
		 * (server-runtime) always injects the real sync. */
		storyPlanSync?: Pick<StoryPlanSync, "applyPlan" | "insertNextEvent" | "playCard" | "hasInFlightWork">,
		/** SM-6: the server's data directory for the system adapter's
		 * open-in-file-manager action. Optional so harnesses can omit it — the
		 * adapter then answers `{ available: false }`. */
		dataDir?: string,
		/** SO-24: the composed ChatGPT-plan sign-in slice. Optional so
		 * lifecycle-only harnesses can omit it — the member then fails closed
		 * on every call instead of silently misbehaving. Production
		 * (server-runtime) always injects the real adapter, whose `dispose`
		 * closes the flow manager's loopback listeners at shutdown. */
		providerOAuthApi?: ProviderOAuthAdapterInstance,
		endpointsMirror?: OpenRouterEndpointsMirror,
		/** DS-12: the composed data-directory action surface (the capability,
		 * the ONE preview, the confirm, the lifecycle and the cancels). Optional
		 * so lifecycle-only harnesses can omit it — the member then fails
		 * closed on every call instead of silently misbehaving. Production
		 * (server-runtime) always injects the real surface, composed over the
		 * boot's own facts. */
		dataDirectoryApi?: RuntimeApi["dataDirectory"],
	) {
		const bootstrapAdapter = new BootstrapAdapter(sessionRuntime);
		this.bootstrap = bootstrapAdapter.bootstrap;
    this.userThemes = new UserThemeAdapter(new UserThemeLibrary(stores.content.fileStore));
		this.system = new SystemAdapter({ dataDir: dataDir ?? "" });
		this.diagnostics = new DiagnosticsAdapter({ stores, dataDir: dataDir ?? "" });
		// BR-13b: the busy answer for the merge gate — the ONE composition of
		// every in-flight-write registry (server-busy.ts carries the inventory
		// and the named exclusions), built ONCE here as a local const and
		// handed to BOTH consumers: this backup adapter's merge gate and the
		// public `serverBusy` field (DS-12: the data-directory operations'
		// deps read the same answer — never a second composition).
		// The readers over `this.experienceCopilot` and `this.chat` close over
		// fields assigned LATER in this constructor; they run only when a
		// merge asks — after the wiring is complete — so the construction
		// order is safe. The optional `storyPlanSync` param is always wired in
		// production (server-runtime.ts); a harness without it simply
		// contributes "not busy".
		const serverBusy = createServerBusyAnswer({
			agentTurnsActive: () => this.experienceCopilot.agentRuns.active().length > 0,
			chatQueueLanesActive: () => this.chat.generationQueue.hasActiveLanes(),
			manualSummariesActive: () => chatSummaryService.hasInFlightWork(),
			objectiveBackgroundJobsActive: () => objectiveService.hasInFlightWork(),
			sceneBackgroundJobsActive: () => trackerService.hasInFlightWork(),
			storyPlanFollowBacksActive: () => storyPlanSync?.hasInFlightWork() ?? false,
		});
		this.serverBusy = serverBusy;
		// BR-3: the whole-install .vtbackup download; the DB path is resolved
		// inside the adapter through the runtime store seam, not here.
		this.backup = new BackupAdapter({
			stores,
			dataDir: dataDir ?? "",
			isBusy: serverBusy,
		});
		// BR-9: storage usage + the user-requested trace cleanup; the DB path
		// is resolved inside the adapter through the runtime store seam.
		this.storage = new StorageAdapter({ stores, dataDir: dataDir ?? "" });
		// STT first (ST-6): ChatAdapter receives the SttAdapter's bound
		// transcription path for voice-message attachments — the adapter graph
		// stays acyclic (no cross-imports, constructor injection only).
		const sttAdapter = new SttAdapter(stores);
		this.stt = sttAdapter;
		// IG-8 + IG-15: image-gen profiles + generation, with the LLM-assist
		// quiet-call seam wired to the provider profile service. The fetch seam
		// stays unset in production — the backends' global-fetch default applies
		// (the same seam can carry the proxy-aware provider fetch later, per-backend).
		this.imageGen = new ImageGenAdapter(stores, assetService, undefined, { providerProfiles: providerProfileService });
		this.character = new CharacterAdapter(sessionRuntime, stores, assetService, providerProfileService);
		this.persona = new PersonaAdapter(sessionRuntime, stores, assetService, providerProfileService);
		this.lorebook = new LorebookAdapter(stores);
		this.script = new ScriptAdapter(stores);
		this.servicePrompts = new ServicePromptAdapter(stores);
		this.imagePromptProfiles = new ImagePromptProfileAdapter(stores);
		this.regex = new RegexAdapter(stores);
		// TPE-18c: the narration library writes into the character's EXISTING
		// assets folder — same folder resolver the AssetService uses, so
		// narrations land next to avatars/gallery even post-HRF renames.
		const narrationLibrary = new NarrationLibraryService({
			content: stores.content,
			resolveCharacterFolder: (id) => stores.characters.resolveFolderName(id),
		});
		this.tts = new TtsAdapter(stores, narrationLibrary);
		this.provider = new ProviderAdapter(stores, providerProfileService, endpointsMirror);
		// SO-24: fail-closed when unwired (see the constructor param comment);
		// the real adapter owns the flow manager and its listener teardown.
		this.providerOAuth = providerOAuthApi ?? createUnavailableProviderOAuthApi("no provider OAuth runtime was wired");
		this.dataDirectory = dataDirectoryApi ?? createUnavailableDataDirectoryApi("no data-directory runtime was wired");
		this.proxy = new ProxyAdapter(proxyService);
		this.preset = new PresetAdapter(promptPresetService);
		this.importExport = new ImportExportAdapter(sessionRuntime);
		this.asset = new AssetAdapter(assetService);
		this.aiAssistant = new AiAssistantAdapter(stores, sessionRuntime);
		this.settings = new SettingsAdapter(stores);
		this.mobileAccess = new MobileAccessAdapter(mobileAccessService);
		this.insights = new InsightsAdapter(stores, sessionRuntime, objectiveService, trackerService);
		this.coauthorSkills = new CoauthorSkillAdapter(skillLibraryService, stores.skillOrders, COAUTHOR_SKILL_LIBRARY);
		// AS-8d1/SC-5: the copilot skill adapters keyed by agent kind —
		// experience keeps the CP-5 copilot library; the script kind gets its
		// own adapter over the script-agent roots and the sidechat kind over
		// the sidechat roots (each absent when no service was wired). ML-7: each
		// adapter's order key is its agent-kind id (the same string the
		// per-kind routes resolve through the registry) — one stored order per
		// kind's library.
		const copilotSkillServices: Array<[AgentKindId, SkillLibraryService]> = [
			["experience", copilotSkillService],
		];
		if (scriptSkillService !== undefined) copilotSkillServices.push(["script", scriptSkillService]);
		if (sidechatSkillService !== undefined) copilotSkillServices.push(["sidechat-ooc", sidechatSkillService]);
		this.copilotSkills = createCopilotSkillKindResolver(
			new Map(
				copilotSkillServices.map(([kind, service]) => [kind, new CopilotSkillAdapter(service, stores.skillOrders, kind)]),
			),
		);
		this.copilotProfiles = new CopilotProfileAdapter(stores);
		this.agentPlan = new AgentPlanAdapter(stores, storyPlanSync);
		this.storyDeck = new StoryDeckAdapter(stores, storyPlanSync);
		this.samplerSets = new SamplerSetAdapter(stores);
		this.formatTemplates = new FormatTemplateAdapter(stores);
		this.aiInstructionTemplates = new AiInstructionTemplateAdapter(stores);
		this.dice = new DiceAdapter(diceService);
		this.experience = new ExperienceAdapter(experienceService, experienceResourceService, experienceReplayService, experienceModelEffectService, experienceContextService, providerProfileService);
		this.experienceCopilot = new ExperienceCopilotAdapter(
			stores,
			providerProfileService,
			copilotSkillService,
			scriptSkillService,
			sidechatSkillService,
			attachmentAssetLoader,
			(assetId) => assetService.cleanup(assetId),
			undefined,
			undefined,
			({ name, content, mimeType }) => assetService.upload(new File([content], name, { type: mimeType })),
		);
		// AFP-11: the additive feed/detail reads over the AFP-10 domain
		// projection (store-only — no services, no orchestrators).
		this.agentFeed = new AgentFeedAdapter(stores);
		this.sidechatSearch = new SidechatSearchAdapter(stores);
		// One registry for every app-visible agent/chat generation and lifecycle.
		this.chat = new ChatAdapter(
			stores, sessionRuntime, liveChatOrchestrator,
			chatSummaryService, providerProfileService, assetService,
			sttAdapter.transcribeSttAudio, undefined, this.experienceCopilot.agentRuns,
		);
		// SC-11 + DR-5: the thread-proposal apply/reject slice, wired with the
		// REUSED seams — the insights runtime's add-task member (route mode),
		// the ObjectiveService's short-term adder (goals mode) and config
		// updater (A6's auto-check switch), StoryPlanSync (the story-plan apply
		// + R3's next-event insert), the insights adapter's shared tracker
		// template tail (tracker-scene), and the session runtime's config
		// patch (the reject companion). The branded ids enter at these seam
		// closures.
		this.agentThreadProposals = new AgentThreadProposalAdapter(stores, {
			addObjectiveTask: (chatId, body) => this.insights.addObjectiveTask(chatId, body),
			addShortTermGoal: (chatId, description) =>
				objectiveService.addShortTermGoal(brandId<ChatId>(chatId), description),
			insertNextStoryEvent: (chatId, branchId, event) => {
				if (!storyPlanSync) throw notFound("StoryPlanSync", "Story plan proposal resolution is unavailable (no story plan sync wired).");
				return storyPlanSync.insertNextEvent(brandId<ChatId>(chatId), brandId<ChatBranchId>(branchId), event);
			},
			applyStoryPlan: (chatId, branchId, plan) => {
				if (!storyPlanSync) throw notFound("StoryPlanSync", "Story plan proposal resolution is unavailable (no story plan sync wired).");
				return storyPlanSync.applyPlan(brandId<ChatId>(chatId), brandId<ChatBranchId>(branchId), plan);
			},
			updateObjectiveConfig: (chatId, patch) =>
				objectiveService.updateObjectiveConfig(brandId<ChatId>(chatId), patch),
			applyTrackerScene: (chatId, scene) => this.insights.applyTrackerSceneTemplate(chatId, scene),
			readInsightsPatch: (chatId) =>
				sessionRuntime.buildConfigPatchResponse(brandId<ChatId>(chatId), { activeChat: true }),
			// DMT-22: the message-edit / message-variant handlers run the
			// ordinary ChatApplicationService members — the guarded edit WITH
			// the reviewed base content, and the add-variant path (source
			// checks; a Director save passes no provenance). Plain string ids:
			// the chat application service is domain-level, brands enter at
			// route edges.
			editMessage: (messageId, content, expectedVariantId, expectedBaseContent) =>
				sessionRuntime.chatApp.editMessage(messageId, content, expectedVariantId, expectedBaseContent),
			addEditorVariant: (messageId, input) => sessionRuntime.chatApp.addEditorVariant(messageId, input),
		});
		// DMT-24: the Director message-tool delegates — the ONE composition of
		// the editor task and the branch-pinned swipe regeneration over THIS
		// adapter graph, injected into the copilot adapter's delegate slot
		// (post-construction: the chat adapter needs the copilot's shared run
		// registry). Exported below so tests wire the identical closures.
		wireDirectorMessageDelegates({ stores, sessionRuntime, chat: this.chat, experienceCopilot: this.experienceCopilot });
	}
}

/**
 * DMT-24 (DIRECTOR_MESSAGE_TOOLS_PLAN): wire the Director message-tool
 * delegates into the experience-copilot adapter's slot — the runtime
 * composition the production server AND the permission tests both call, so
 * the tested closures are byte-identical to the served ones.
 *
 * - The EDITOR delegate runs the DMT-14 `runDirectorMessageEditorDelegate`
 *   over the ordinary assistant deps (`createAiAssistantDeps` — the same
 *   seams the public editor request path uses; one derivation) and the saved
 *   editor settings (`getUiSettings` — the shared pair rule). Built lazily
 *   per tool call, so a turn that never edits pays nothing.
 * - The SWIPE delegate is the DMT-24 domain module bound over the real
 *   message store and the chat adapter's `runBranchPinnedRegeneration` (the
 *   normal `chat:<chatId>` reservation, the thread's branch, the ordinary
 *   streaming regenerate with the DMT-13 `requestInstruction`). Resolved
 *   lazily per allowed request (the DMT-23 seam's contract).
 */
/**
 * The data-directory action slice's fail-closed double (the SO-24
 * createUnavailableProviderOAuthApi precedent): a harness that omits the
 * surface gets a member that throws a labeled internal on every call —
 * never a silently wrong answer about where the user's data lives.
 */
export function createUnavailableDataDirectoryApi(reason: string): RuntimeApi["dataDirectory"] {
	const refuse = (): never => {
		throw internal(`The data-directory slice is not available in this process: ${reason}`);
	};
	return {
		readCapability: () => refuse(),
		inspectDataDirectory: () => refuse(),
		confirmDataDirectory: () => refuse(),
		readOperationStatus: () => refuse(),
		cancelOperation: () => refuse(),
		cancelPendingSwitch: () => refuse(),
		removeOverrideVariable: () => refuse(),
	};
}

export function wireDirectorMessageDelegates(deps: {
	readonly stores: StoreContainer;
	readonly sessionRuntime: SessionRuntime;
	readonly chat: ChatAdapter;
	readonly experienceCopilot: ExperienceCopilotAdapter;
}): void {
	deps.experienceCopilot.configureDirectorMessageDelegates({
		buildMessageEditorDelegate: async () => {
			const editorDeps = {
				...createAiAssistantDeps(deps.stores, deps.sessionRuntime),
				getUiSettings: () => deps.stores.uiSettings.get(),
			};
			return (input) => runDirectorMessageEditorDelegate(input, editorDeps);
		},
		buildSwipeGenerationDelegate: async () =>
			createDirectorSwipeGenerationDelegate({ messages: deps.stores.messages, generation: deps.chat }),
	});
}
