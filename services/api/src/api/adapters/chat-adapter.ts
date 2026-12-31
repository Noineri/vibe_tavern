import { getSidebarChatPreviews } from "../../domain/chat/chat-sidebar-preview.js";
import type { ChatRuntimeApi, SttRuntimeApi } from "../contract/runtime-api.js";
import type { ChatSendBody } from "../contract/chat-runtime-contracts.js";
import { brandId, parseStoredAttachments, resolveEffectiveSettings, resolveCoauthorGenerationProfile, normalizeSceneTrackerConfig, applySceneTrackerConfigPatch, findInvalidXmlKeys, SCENE_PROMPT_FORMAT, COAUTHOR_TRANSPORT, PROVIDER_AUTH_KIND, resolveProviderAuthorization, type ChatId, type ChatBranchId, type MessageId, type MessageVariantId, type PromptPresetId, type SceneTrackerConfigPatch, type CoauthorContextLink, type CoauthorTransport, type StoredProviderProfileRecord, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import { rebuildCurrentSceneCache } from "../../domain/insights/scene-cache.js";
import type { Attachment } from "@vibe-tavern/domain";
import type { StoreContainer } from "@vibe-tavern/db";
import { validation, notFound } from "../../shared/errors.js";
import { logSendDebug } from "../../shared/send-debug-log.js";
import type { SessionRuntime } from "../../runtime/session/session-runtime.js";
import type { VariantResponse, ChatSwitchResponse, ChatCreateResponse, ChatListResponse, ConfigPatchResponse, ContextPreviewResponse } from "../contract/session-types.js";
import type { LiveChatOrchestrator } from "../../domain/chat/live-chat-orchestrator.js";
import type { ChatSummaryService } from "../../domain/chat/chat-summary-service.js";
import type { ProviderProfileService } from "../../domain/providers/provider-profile-service.js";
import type { AssetService } from "../../domain/asset/asset-service.js";
import { resolveCachedModels } from "../../domain/providers/model-cache-service.js";
import { resolveProviderFetchForProfile } from "../../domain/providers/provider-fetch-factory.js";
import { resolveVisionDescribePrompt } from "../../infrastructure/ai/vision-gate.js";
import type { RegenerateOverride, CoauthorModuleCreate, CoauthorModuleUpdate, CoauthorModule } from "@vibe-tavern/api-contracts";
import { isTextMime } from "@vibe-tavern/domain";
import { createChatAttachmentActions, type AttachmentSummaryExecutor } from "./chat-attachment-actions.js";
import { resolveChatDescribeTarget, resolveChatImageRoute } from "./chat-image-route.js";
import { ChatGenerationQueueAdapter } from "./chat-generation-queue-adapter.js";
import { createChatSummaryActions } from "./chat-summary-actions.js";
import { resolveDiceCommit, resolveExperienceCommit, resolveStoryCardCommit } from "./chat-send-commit.js";
import type { AgentRunRegistry } from "../../domain/agent/agent-run-registry.js";
import type { AgentRunOwner } from "@vibe-tavern/domain";
import type { ChatGenerationTurn } from "../contract/chat-runtime-contracts.js";
import { CoauthorReviewService } from "../../domain/chat/coauthor-review-service.js";
import { createBranchPinnedSwipeRun } from "./chat-director-swipe-run.js";
import { coauthorModelRequired, toCoauthorModule } from "./chat-coauthor-wire.js";
import type { DirectorSwipeGenerationService } from "../../domain/director/director-swipe-delegate.js";

export class ChatAdapter extends ChatGenerationQueueAdapter implements ChatRuntimeApi {
	constructor(
		private readonly stores: StoreContainer,
		private readonly sessionRuntime: SessionRuntime,
		private readonly liveChatOrchestrator: LiveChatOrchestrator,
		chatSummaryService: ChatSummaryService,
		private readonly providerProfileService: ProviderProfileService,
		private readonly assetService: AssetService,
		/** STT_PLAN ST-6: the SttAdapter's profile-bound transcription path —
		 *  injected here (not reached via imports) so the adapter graph stays
		 *  acyclic; the voice-message profile pointer resolves from ui_settings
		 *  with the isDefault fallback. */
		private readonly transcribeSttAudio: SttRuntimeApi["transcribeSttAudio"],
		private readonly executeAttachmentSummary?: AttachmentSummaryExecutor,
		agentRuns?: AgentRunRegistry<AgentRunOwner>,
	) {
		super(stores, agentRuns);
		this.summaryActions = createChatSummaryActions(stores, sessionRuntime, chatSummaryService);
		// DMT-24: the Director swipe delegate's generation service (the narrow
		// `DirectorSwipeGenerationService` domain seam) — the internal
		// branch-pinned RP regeneration (chat-director-swipe-run.ts, extracted
		// at the size cap): the normal `chat:<chatId>` reservation, the target
		// thread's branch, the ordinary streaming regenerate with the DMT-13
		// `requestInstruction`. Assigned in the constructor body (parameter
		// properties only exist there — the deleteTurnForRegenerate precedent).
		const swipeRun = createBranchPinnedSwipeRun({
			stores: this.stores,
			resolveProfile: async (chatId) => this.resolveEffectiveProfileOrThrow({ chatId }),
			resolveMedia: (profile) => this.resolveReplyMediaAssets(profile),
			regenerateStream: (input) => this.liveChatOrchestrator.regenerateMessageStream(input),
			startGeneration: (request, turn) =>
				this.startOwnedChatGeneration(
					request.chatId,
					{ operation: "regenerate", messageId: request.messageId },
					turn,
					undefined,
					request.branchId,
					true,
				),
		});
		this.runBranchPinnedRegeneration = (request) => swipeRun.runBranchPinnedRegeneration(request);
	}

	/** DMT-24: the swipe delegate's narrow generation-service member — the ONE
	 *  branch-pinned RP regeneration an allowed `request_message_swipe` runs
	 *  through (the runtime composition passes this adapter as the domain
	 *  delegate's `generation` service). */
	readonly runBranchPinnedRegeneration: DirectorSwipeGenerationService["runBranchPinnedRegeneration"];

	private openRouterWarm?: import("../../domain/chat/openrouter-cache-warm-service.js").OpenRouterCacheWarmService;

	private invalidateWarm<T>(chatId: string, mutation: () => T): T {
		this.openRouterWarm?.invalidateChat(chatId);
		return mutation();
	}

	bindOpenRouterWarm(warm: NonNullable<ChatAdapter["openRouterWarm"]>): void {
		this.openRouterWarm = warm;
		warm.bindForegroundRuns(this.agentRuns);
	}

	protected override runGenerationTurn(chatId: string, branchId: string, turn: ChatGenerationTurn, signal: AbortSignal, native = false) {
		// The run gate has already cancelled the warm. Join its bounded abort before touching the provider:
		// overlapping requests make receipts and sliding cache writes nondeterministic. Foreground always wins.
		const join = this.openRouterWarm?.waitForWarm(chatId);
		const authority = this.openRouterWarm?.prepareForegroundAuthority(chatId, branchId);
		const events = join || authority ? (async function* () { if (join) await join; if (authority) await authority; yield* turn(signal); })() : turn(signal);
		return this.sessionRuntime.chatRuntime.withGenerationScope(brandId<ChatId>(chatId), brandId<ChatBranchId>(branchId), events, !native);
	}

	getCoauthorReview: ChatRuntimeApi["getCoauthorReview"] = (id) => new CoauthorReviewService(this.stores).get(id);
	putCoauthorReview: ChatRuntimeApi["putCoauthorReview"] = (id, envelope) => new CoauthorReviewService(this.stores).put(id, envelope);
	deleteCoauthorReview: ChatRuntimeApi["deleteCoauthorReview"] = (id) => new CoauthorReviewService(this.stores).delete(id);

	// ─── Lifecycle ──────────────────────────────────────────────────────

	getSidebarChatPreviews: ChatRuntimeApi["getSidebarChatPreviews"] = (body) => getSidebarChatPreviews(this.stores, body);

	getChatSnapshot = async (chatId: string): Promise<ChatSwitchResponse> => {
		return this.sessionRuntime.chatLifecycle.switchChat(brandId<ChatId>(chatId));
	};

	createChatForCharacter = (characterId: string, mode?: import("@vibe-tavern/domain").ChatMode): Promise<ChatCreateResponse> =>
		this.sessionRuntime.chatLifecycle.createChatForCharacter(characterId, mode);

	listCoauthorChats = (characterId: string): Promise<import("../contract/session-types.js").ChatListItem[]> =>
		this.sessionRuntime.listCoauthorChats(characterId as import("@vibe-tavern/domain").CharacterId);

	applyCoauthorDraft = (
		chatId: string,
		body: import("@vibe-tavern/api-contracts").CoauthorApplyRequest,
	): Promise<import("../contract/session-types.js").CoauthorApplyResponse> =>
		this.sessionRuntime.applyCoauthorDraft(chatId as import("@vibe-tavern/domain").ChatId, body);

	cloneChat = (chatId: string) =>
		this.sessionRuntime.chatRuntime.cloneChat(chatId);

	deleteChat = (chatId: string) =>
		this.invalidateWarm(chatId, () => this.sessionRuntime.chatRuntime.deleteChat(chatId));

	clearChat = (chatId: string): Promise<ChatCreateResponse> =>
		this.invalidateWarm(chatId, () => this.sessionRuntime.chatLifecycle.clearChat(brandId<ChatId>(chatId)));

	renameChat = (chatId: string, title: string): Promise<ChatListResponse> =>
		this.sessionRuntime.chatRuntime.renameChat(chatId, title);

	setGreetingIndex = async (chatId: string, greetingIndex: number): Promise<VariantResponse> => {
		return this.invalidateWarm(chatId, () => this.sessionRuntime.setGreetingIndex(brandId<ChatId>(chatId), greetingIndex));
	};

	setCoauthorContextLinks = async (chatId: string, links: CoauthorContextLink[]): Promise<VariantResponse> => {
		return this.sessionRuntime.setCoauthorContextLinks(brandId<ChatId>(chatId), links);
	};

	setChatPersona = (chatId: string, personaId: string) =>
		this.invalidateWarm(chatId, () => this.sessionRuntime.persona.setChatPersona(brandId<ChatId>(chatId), personaId));

	setChatPromptPreset = (chatId: string, promptPresetId: string) =>
		this.invalidateWarm(chatId, () => this.sessionRuntime.chatLifecycle.setChatPromptPreset(brandId<ChatId>(chatId), promptPresetId));

	setCoauthorModule = (chatId: string, moduleId: string | null) =>
		this.sessionRuntime.chatLifecycle.setCoauthorModule(brandId<ChatId>(chatId), moduleId);

	listCoauthorModules = async () => {
		const { getCoauthorModules } = await import("../../domain/coauthor/modules/module-registry.js");
		const userModules = await this.stores.coauthorModules.list();
		return getCoauthorModules(userModules);
	};

	createCoauthorModule = async (input: CoauthorModuleCreate): Promise<CoauthorModule> => {
		return toCoauthorModule(await this.stores.coauthorModules.create(input));
	};

	updateCoauthorModule = async (id: string, input: CoauthorModuleUpdate): Promise<CoauthorModule> => {
		return toCoauthorModule(await this.stores.coauthorModules.update(id, input));
	};

	deleteCoauthorModule = async (id: string) => {
		// Deletion of the active module on any chat falls back to default at
		// resolve time (getCoauthorModule's tail branch), so no chat rewiring is
		// needed here — null/unknown ids resolve to the default seed module.
		return this.stores.coauthorModules.delete(id);
	};

	reorderCoauthorModules = async (updates: Array<{ id: string; sortOrder: number }>): Promise<CoauthorModule[]> => {
		const { getCoauthorModules } = await import("../../domain/coauthor/modules/module-registry.js");
		const userModules = await this.stores.coauthorModules.reorder(updates);
		return getCoauthorModules(userModules);
	};

	// ─── Branches ───────────────────────────────────────────────────────

	branchChat = (chatId: string, messageId: string) =>
		this.invalidateWarm(chatId, () => this.sessionRuntime.chatRuntime.forkBranch(brandId<ChatId>(chatId), messageId));

	forkBranch = (chatId: string, fromMessageId?: string) =>
		this.invalidateWarm(chatId, () => this.sessionRuntime.chatRuntime.forkBranch(brandId<ChatId>(chatId), fromMessageId));

	activateBranch = (chatId: string, branchId: string) =>
		this.invalidateWarm(chatId, () => this.sessionRuntime.chatRuntime.activateBranch(brandId<ChatId>(chatId), brandId<ChatBranchId>(branchId)));

	deleteBranch = (chatId: string, branchId: string) =>
		this.invalidateWarm(chatId, () => this.sessionRuntime.chatRuntime.deleteBranch(chatId, branchId));

	renameBranch = (chatId: string, branchId: string, label: string) =>
		this.sessionRuntime.chatRuntime.renameBranch(brandId<ChatId>(chatId), branchId, label);

	// ─── Messages (AI) ──────────────────────────────────────────────────

	getImageRoute = (chatId: string) =>
		resolveChatImageRoute(this.stores, chatId, (id) => this.resolveEffectiveProfileOrThrow({ chatId: id }));

	/** STT_PLAN ST-6: resolve the voice-message transcription seam. Pointer in
	 *  ui_settings wins; the isDefault STT profile is the fallback (the ST-1
	 *  pointer contract). Absent profile → undefined → an undescribed voice
	 *  note fails at assembly with the honest configuration error. */
	private async resolveVoiceTranscriber(): Promise<import("../../infrastructure/ai/stt-gate.js").VoiceTranscriber | undefined> {
		const settings = await this.stores.uiSettings.get();
		const profileId = settings.activeVoiceMessageProfileId ?? (await this.stores.stt.getDefault())?.id ?? null;
		if (profileId === null) return undefined;
		const transcribe = this.transcribeSttAudio;
		return async (audio) => {
			const result = await transcribe(profileId, audio);
			if (result === null) throw new Error(`STT profile not found: ${profileId}`);
			return {
				transcript: result.text,
				...(result.annotation !== undefined ? { annotation: result.annotation } : {}),
			};
		};
	}

	private async resolveReplyMediaAssets(profile: StoredProviderProfileRecord) {
		return {
			visionAssets: {
				cachedModels: await resolveCachedModels(this.stores, profile),
				visionModel: profile.visionModel,
				assetLoader: (assetId: string) => this.assetService.loadBuffer(assetId),
				visionDescribePrompt: await this.resolveVisionDescribePromptFromPreset(),
			},
			voiceTranscriber: await this.resolveVoiceTranscriber(),
			// NI-32: the adopted image-description policy rides EVERY RP/Co-Author
			// send path from its OWN effective profile — never the RP default.
			imageDescriptionSetting: (await this.stores.uiSettings.get()).imageDescriptionSetting,
			imageDescriptionProfiles: this.stores.providers,
		};
	}

	sendMessage = async (chatId: string, body: ChatSendBody & { experienceAttachmentId?: string; experienceQueueRevision?: number; experienceSessionRevision?: number }, requestSignal?: AbortSignal) => this.runNativeGeneration(chatId, { operation: "send", messageId: null }, requestSignal, async (signal) => {
		logSendDebug("api.runtime.send.start", { chatId, contentLength: body.content?.length ?? 0 });
		const { profile, transport } = await this.resolveEffectiveProfileOrThrow({ chatId });
		logSendDebug("api.runtime.send.profile", {
			chatId,
			profileId: profile.id,
			providerType: profile.providerPreset,
			endpoint: profile.endpoint,
			model: profile.defaultModel,
			contextBudget: profile.contextBudget,
		});
		const result = await this.liveChatOrchestrator.sendMessage({
			chatId,
			content: body.content,
			attachments: body.attachments,
			profile,
			model: profile.defaultModel,
			transport,
			signal,
			// LS-4b: the one-shot per-send prefill override (validated by
			// sendMessageSchema). Absent ⇒ the preset prefill cascade unchanged.
			prefill: body.prefill,
			diceCommit: resolveDiceCommit(body),
			experienceCommit: resolveExperienceCommit(body),
			storyCardCommit: resolveStoryCardCommit(body),
			coauthorEditorState: body.coauthorEditorState,
			...await this.resolveReplyMediaAssets(profile),
		});
		logSendDebug("api.runtime.send.success", {
			chatId,
			replyLength: result.reply.length,
			preparedMessageCount: result.preparedMessageCount,
			promptMessageCount: result.promptMessageCount,
		});
		return result.snapshot;
	});

	sendMessageStream = async function* (this: ChatAdapter, chatId: string, body: ChatSendBody & { experienceAttachmentId?: string; experienceQueueRevision?: number; experienceSessionRevision?: number }, signal?: AbortSignal) {
		const { profile, transport } = await this.resolveEffectiveProfileOrThrow({ chatId });
		try {
			yield* this.liveChatOrchestrator.sendMessageStream({
				chatId,
				content: body.content,
				attachments: body.attachments,
				profile,
				model: profile.defaultModel,
				transport,
				signal,
				// LS-4b: the one-shot per-send prefill override. See sendMessage.
				prefill: body.prefill,
				diceCommit: resolveDiceCommit(body),
				experienceCommit: resolveExperienceCommit(body),
				storyCardCommit: resolveStoryCardCommit(body),
				coauthorEditorState: body.coauthorEditorState,
				...await this.resolveReplyMediaAssets(profile),
			});
		} catch (err) {
			if (err instanceof (await import("../../infrastructure/ai/vision-gate.js")).VisionNotSupportedError) {
				yield { event: "error", data: JSON.stringify({ type: "vision_not_supported", message: err.message, attachments: err.attachmentNames }) };
				return;
			}
			if (err instanceof (await import("../../infrastructure/ai/stt-gate.js")).VoiceTranscribeUnavailableError) {
				yield { event: "error", data: JSON.stringify({ type: "voice_transcribe_unavailable", message: err.message, attachments: err.attachmentNames }) };
				return;
			}
			throw err;
		}
	};

	regenerateMessage = async (chatId: string, messageId: string, override?: RegenerateOverride, requestSignal?: AbortSignal) => this.runNativeGeneration(chatId, { operation: "regenerate", messageId }, requestSignal, async (signal) => {
		const { profile, transport } = await this.resolveEffectiveProfileOrThrow({ chatId, modelOverride: override?.model });
		const result = await this.liveChatOrchestrator.regenerateMessage({
			chatId,
			messageId,
			profile,
			model: profile.defaultModel,
			transport,
			presetId: override?.promptPresetId ? brandId<PromptPresetId>(override.promptPresetId) : undefined,
			signal,
			...await this.resolveReplyMediaAssets(profile),
		});
		return result.snapshot;
	});

	regenerateMessageStream = async function* (this: ChatAdapter, chatId: string, messageId: string, override?: RegenerateOverride, signal?: AbortSignal) {
		const { profile, transport } = await this.resolveEffectiveProfileOrThrow({ chatId, modelOverride: override?.model });
		yield* this.liveChatOrchestrator.regenerateMessageStream({
			chatId,
			messageId,
			profile,
			model: profile.defaultModel,
			transport,
			presetId: override?.promptPresetId ? brandId<PromptPresetId>(override.promptPresetId) : undefined,
			signal,
			...await this.resolveReplyMediaAssets(profile),
		});
	};

	/** LS-4a: continue the target assistant message from its SELECTED variant's
	 *  text. The variant text resolves server-side (message.content IS the
	 *  selected variant's content — see MessageStore.mapRowMessage) so the
	 *  client never ships it. Prefill capability is the same registry gate the
	 *  executor pushes under; a capability-less provider cannot accept a
	 *  continuation, so the request fails honestly instead of silently
	 *  generating a fresh reply. */
	continueMessage = async (chatId: string, messageId: string, requestSignal?: AbortSignal) => this.runNativeGeneration(chatId, { operation: "continue", messageId }, requestSignal, async (signal) => {
		const message = await this.stores.messages.getMessageById(messageId);
		if (!message || message.chatId !== chatId) {
			throw notFound("Message", `Message '${messageId}' was not found in chat '${chatId}'.`);
		}
		if (message.role !== "assistant") {
			throw validation("Only assistant messages can be continued.");
		}
		const continuationText = message.content;
		if (!continuationText.trim()) {
			throw validation("The selected variant has no content to continue from.");
		}
		const { profile, transport } = await this.resolveEffectiveProfileOrThrow({ chatId });
		const result = await this.liveChatOrchestrator.continueMessage({
			chatId,
			messageId,
			continuationText,
			profile,
			model: profile.defaultModel,
			transport,
			signal,
			...await this.resolveReplyMediaAssets(profile),
		});
		return result.snapshot;
	});

	continueMessageStream = async function* (this: ChatAdapter, chatId: string, messageId: string, signal?: AbortSignal) {
		const message = await this.stores.messages.getMessageById(messageId);
		if (!message || message.chatId !== chatId) {
			throw notFound("Message", `Message '${messageId}' was not found in chat '${chatId}'.`);
		}
		if (message.role !== "assistant") {
			throw validation("Only assistant messages can be continued.");
		}
		const continuationText = message.content;
		if (!continuationText.trim()) {
			throw validation("The selected variant has no content to continue from.");
		}
		const { profile, transport } = await this.resolveEffectiveProfileOrThrow({ chatId });
		yield* this.liveChatOrchestrator.continueMessageStream({
			chatId,
			messageId,
			continuationText,
			profile,
			model: profile.defaultModel,
			transport,
			signal,
			...await this.resolveReplyMediaAssets(profile),
		});
	};

	generateReply = async (chatId: string, requestSignal?: AbortSignal) => this.runNativeGeneration(chatId, { operation: "generate", messageId: null }, requestSignal, async (signal) => {
		const { profile, transport } = await this.resolveEffectiveProfileOrThrow({ chatId });
		const result = await this.liveChatOrchestrator.generateReply({
			chatId,
			profile,
			model: profile.defaultModel,
			transport,
			signal,
			...await this.resolveReplyMediaAssets(profile),
		});
		return result.snapshot;
	});

	generateReplyStream = async function* (this: ChatAdapter, chatId: string, signal?: AbortSignal) {
		const { profile, transport } = await this.resolveEffectiveProfileOrThrow({ chatId });
		yield* this.liveChatOrchestrator.generateReplyStream({
			chatId,
			profile,
			model: profile.defaultModel,
			transport,
			signal,
			...await this.resolveReplyMediaAssets(profile),
		});
	};

	// ─── Messages (CRUD) ────────────────────────────────────────────────

	selectVariant = (chatId: string, messageId: string, variantIndex: number) =>
		this.invalidateWarm(chatId, () => this.sessionRuntime.chatRuntime.selectMessageVariant(brandId<ChatId>(chatId), brandId<MessageId>(messageId), variantIndex));

	setVariantTtsAnnotation = (chatId: string, messageId: string, variantIndex: number, text: string | null) =>
		this.sessionRuntime.chatRuntime.setVariantTtsAnnotation(brandId<ChatId>(chatId), brandId<MessageId>(messageId), variantIndex, text);

	addEditorVariant = (
		chatId: string,
		messageId: string,
		body: {
			readonly content: string;
			readonly sourceVariantIds: readonly MessageVariantId[];
			readonly modelId?: string;
			readonly promptPresetId?: string;
			readonly finishReason?: string;
		},
	) => this.invalidateWarm(chatId, () => this.sessionRuntime.chatRuntime.addEditorVariant(
		brandId<ChatId>(chatId),
		brandId<MessageId>(messageId),
		body,
	));

	deleteVariant = (chatId: string, messageId: string, variantIndex: number) =>
		this.invalidateWarm(chatId, () => this.sessionRuntime.chatRuntime.deleteMessageVariant(brandId<ChatId>(chatId), brandId<MessageId>(messageId), variantIndex));

	editMessage = (chatId: string, messageId: string, content: string, expectedVariantId?: MessageVariantId) =>
		this.invalidateWarm(chatId, () => this.sessionRuntime.chatRuntime.editMessage(brandId<ChatId>(chatId), messageId, content, expectedVariantId));

	updateAttachmentDescription = async (chatId: string, messageId: string, attachmentId: string, description: string) => {
		this.openRouterWarm?.invalidateChat(chatId);
		await this.sessionRuntime.chatApp.updateSingleAttachmentDescription(messageId, attachmentId, description);
		return { ok: true };
	};

	/**
	 * Set the per-image "include in prompt" opt-in on a generated-image slot
	 * attachment (IMAGE_GENERATION_PLAN IG-18). Enabling requires a textual
	 * identity for the slot: a filled vision description OR the CF6-stamped
	 * generation prompt (IG-CF9, owner 2026-09-16: `description ??
	 * provenance.prompt` — the prompt satisfies the gate, so an opt-in costs
	 * zero AI calls; assembly backfills the description from it when needed).
	 * Without either, the non-vision RP path would still fail with
	 * VisionNotSupportedError. Restricted to image-gen slots: ordinary user
	 * image uploads keep their always-included semantics; text files use the
	 * shared attachment-actions service.
	 */
	updateAttachmentIncludeInPrompt = async (chatId: string, messageId: string, attachmentId: string, includeInPrompt: boolean) => {
		this.openRouterWarm?.invalidateChat(chatId);
		// MR-4: the merged-set lookup (message row + variant rows — the DTO
		// merge's write-path twin) replaces the message-row-only read; a
		// swiped-to regenerate slot validates like the original one.
		const att = await this.sessionRuntime.chatApp.findAttachment(messageId, attachmentId);
		if (!att) throw notFound("Attachment not found.");
		if (att.imageGen === undefined && att.type === "file" && isTextMime(att.mimeType)) {
			return this.attachmentActions.setIncluded(messageId, attachmentId, includeInPrompt);
		}
		if (att.imageGen === undefined) {
			throw validation("Only generated image slots have an include-in-prompt toggle.");
		}
		if (includeInPrompt && !att.description?.trim() && !att.imageGen.prompt?.trim()) {
			throw validation("Describe the image before including it in the prompt.");
		}
		await this.sessionRuntime.chatApp.updateSingleAttachmentIncludeInPrompt(messageId, attachmentId, includeInPrompt);
		return { ok: true };
	};

	summarizeAttachment: ChatRuntimeApi["summarizeAttachment"] = (...args) =>
		this.invalidateWarm(args[0], () => this.attachmentActions.summarizeAttachment(...args));
	clearAttachmentSummary: ChatRuntimeApi["clearAttachmentSummary"] = (...args) =>
		this.invalidateWarm(args[0], () => this.attachmentActions.clearAttachmentSummary(...args));

	/** MR-9: rewrite the generation prompt on a generated-image slot (the
	 *  accordion editor's save, owner 2026-09-18). Slots only; the new text
	 *  must be non-empty — the CF9 include gate reads `description ??
	 *  provenance.prompt` and the assembly's description backfill depends on
	 *  it. MR-4: variant-row slots resolve exactly like message-row ones. */
	updateAttachmentPrompt = async (chatId: string, messageId: string, attachmentId: string, prompt: string) => {
		this.openRouterWarm?.invalidateChat(chatId);
		const att = await this.sessionRuntime.chatApp.findAttachment(messageId, attachmentId);
		if (!att) throw notFound("Attachment not found.");
		if (att.imageGen === undefined) {
			throw validation("Only generated image slots have an editable prompt.");
		}
		if (!prompt.trim()) {
			throw validation("The generation prompt cannot be empty.");
		}
		await this.sessionRuntime.chatApp.updateSingleAttachmentPrompt(messageId, attachmentId, prompt);
		return { ok: true };
	};

	/**
	 * Force re-describe a single attachment via the configured description
	 * target, ignoring any existing (possibly hand-edited) description. Uses
	 * the SAME frozen operation as send (NI-32): the legacy visionModel while
	 * unset, the adopted exact pair once set + the `vision_describe` prompt.
	 * Exposed for the lightbox "regenerate" button so the auto-describe cache
	 * (skip-if-described) stays non-destructive.
	 */
	regenerateAttachmentDescription = async (chatId: string, messageId: string, attachmentId: string): Promise<{ description: string }> => {
		this.openRouterWarm?.invalidateChat(chatId);
		// MR-4: the same merged-set lookup — variant-row attachments describe
		// exactly like message-row ones.
		const att = await this.sessionRuntime.chatApp.findAttachment(messageId, attachmentId);
		if (!att) throw notFound("Attachment not found.");
		if (att.type !== "image" && att.type !== "video") {
			throw validation("Only image or video attachments can be described.");
		}

		const { profile } = await this.resolveEffectiveProfileOrThrow({ chatId });
		// NI-32: the lightbox describe resolves the SAME frozen operation as the
		// send — legacy visionModel while unset, adopted pair once set.
		const target = await resolveChatDescribeTarget(this.stores, profile);

		const { describeAttachments } = await import("../../infrastructure/ai/vision-gate.js");
		const prompt = await this.resolveVisionDescribePromptFromPreset();
		const assetLoader = (assetId: string) => this.assetService.loadBuffer(assetId);
		const providerFetch = await resolveProviderFetchForProfile(target.profile);

		const descriptions = await describeAttachments(
			[att],
			target.model,
			target.profile,
			assetLoader,
			prompt,
			undefined,
			providerFetch,
		);
		const description = descriptions.get(att.id)?.trim() ?? "";
		await this.sessionRuntime.chatApp.updateSingleAttachmentDescription(messageId, attachmentId, description);
		return { description };
	};

	/** Delete a single attachment from a message. Removes it from the
	 *  message's attachments JSON and cleans up the underlying stored asset
	 *  file (each attachment owns a unique assetId — promote-from-gallery and
	 *  upload both create a fresh copy — so deleting the file is safe and avoids
	 *  orphaning it on disk). Idempotent: no-op if the attachment id is gone. */
	deleteAttachment = async (chatId: string, messageId: string, attachmentId: string) => {
		this.openRouterWarm?.invalidateChat(chatId);
		const removed = await this.sessionRuntime.chatApp.removeAttachment(messageId, attachmentId);
		if (removed) this.assetService.cleanup(removed.assetId);
		return { ok: true };
	};

	deleteMessage = async (chatId: string, messageId: string) => {
		this.openRouterWarm?.invalidateChat(chatId);
		// Clean up attachment asset files so they aren't orphaned on disk. Each
		// attachment owns a unique assetId (see deleteAttachment), so the files
		// are safe to remove. Read before deleting — the row is gone afterwards.
		const message = await this.stores.messages.getMessageById(messageId);
		const attachments = parseStoredAttachments(message?.attachmentsJson) ?? [];
		const result = await this.sessionRuntime.chatRuntime.deleteMessage(brandId<ChatId>(chatId), messageId);
		for (const att of attachments) this.assetService.cleanup(att.assetId);
		return result;
	};

	// ─── Export ─────────────────────────────────────────────────────────

	exportChat = (chatId: string, format: import("@vibe-tavern/domain").ChatExportFormat) =>
		this.sessionRuntime.exportChat(chatId, format);

	exportPromptTrace = (traceId: string) =>
		this.sessionRuntime.exportPromptTrace(traceId);

	listPromptTraces = (chatId: string, opts?: { messageId?: string; branchId?: string }) =>
		this.sessionRuntime.listPromptTraces(brandId<ChatId>(chatId), opts);

	getContextPreview = async (chatId: string, branchId: string): Promise<ContextPreviewResponse> => {
		const typedChatId = brandId<ChatId>(chatId);
		const typedBranchId = brandId<ChatBranchId>(branchId);
		const preview = await this.sessionRuntime.getContextPreview(typedChatId, typedBranchId);
		return { target: { chatId, branchId }, preview };
	};

	private readonly summaryActions: ReturnType<typeof createChatSummaryActions>;
	listChatSummaries: ChatRuntimeApi["listChatSummaries"] = (...args) => this.summaryActions.listChatSummaries(...args);
	reorderChatSummaries: ChatRuntimeApi["reorderChatSummaries"] = (...args) => this.invalidateWarm(args[0], () => this.summaryActions.reorderChatSummaries(...args));
	createChatSummary: ChatRuntimeApi["createChatSummary"] = (...args) => this.invalidateWarm(args[0], () => this.summaryActions.createChatSummary(...args));
	updateChatSummaryRecord: ChatRuntimeApi["updateChatSummaryRecord"] = (...args) => this.invalidateWarm(args[0], () => this.summaryActions.updateChatSummaryRecord(...args));
	deleteChatSummaryRecord: ChatRuntimeApi["deleteChatSummaryRecord"] = (...args) => this.invalidateWarm(args[0], () => this.summaryActions.deleteChatSummaryRecord(...args));
	estimateChatSummaryBudget: ChatRuntimeApi["estimateChatSummaryBudget"] = (...args) => this.summaryActions.estimateChatSummaryBudget(...args);
	generateChatSummary: ChatRuntimeApi["generateChatSummary"] = (...args) => this.summaryActions.generateChatSummary(...args);
	getManualSummaryRun: ChatRuntimeApi["getManualSummaryRun"] = (...args) => this.summaryActions.getManualSummaryRun(...args);
	stopManualSummary: ChatRuntimeApi["stopManualSummary"] = (...args) => this.summaryActions.stopManualSummary(...args);
	summarizeChat: ChatRuntimeApi["summarizeChat"] = (...args) => this.summaryActions.summarizeChat(...args);
	saveChatSummary: ChatRuntimeApi["saveChatSummary"] = (...args) => this.invalidateWarm(args[0], () => this.summaryActions.saveChatSummary(...args));
	updateMemorySettings: ChatRuntimeApi["updateMemorySettings"] = (...args) => this.invalidateWarm(args[0], () => this.summaryActions.updateMemorySettings(...args));

	updateInsightsConfig: ChatRuntimeApi["updateInsightsConfig"] = async (chatId, body) => {
		this.openRouterWarm?.invalidateChat(chatId);
		const existing = await this.stores.chats.getById(chatId);
		if (!existing) throw notFound("Chat", `Chat '${chatId}' was not found.`);
		const patch = body.insightsConfig;

		// Toggle PATCH: shallow-merge onto the current config, preserving the
		// tracker sub-object and every other key (the store replaces wholesale).
		if (patch && (patch.objectiveEnabled !== undefined || patch.trackerEnabled !== undefined || patch.storyPlanEnabled !== undefined || patch.diceEnabled !== undefined || patch.diceMode !== undefined || patch.diceScriptIds !== undefined || patch.diceActorBindings !== undefined)) {
			const merged = {
				...existing.insightsConfig,
				...(patch.objectiveEnabled !== undefined ? { objectiveEnabled: patch.objectiveEnabled } : {}),
				...(patch.trackerEnabled !== undefined ? { trackerEnabled: patch.trackerEnabled } : {}),
				...(patch.storyPlanEnabled !== undefined ? { storyPlanEnabled: patch.storyPlanEnabled } : {}),
				...(patch.diceEnabled !== undefined ? { diceEnabled: patch.diceEnabled } : {}),
				...(patch.diceMode !== undefined ? { diceMode: patch.diceMode } : {}),
				// diceScriptIds: null returns to inherit, an array sets the override,
				// absent preserves the stored value (partial-merge).
				...(patch.diceScriptIds !== undefined ? { diceScriptIds: patch.diceScriptIds } : {}),
			// diceActorBindings: null clears the actor override, a record sets it,
			// absent preserves the stored value (partial-merge). (Rework R1)
			...(patch.diceActorBindings !== undefined ? { diceActorBindings: patch.diceActorBindings } : {}),
			};
			await this.stores.chats.updateInsightsConfig(chatId, { insightsConfig: merged });
		}

		// Scene config PATCH: deep-merge field-by-field via the store (atomic
		// revision/schemaHash bump; preserves toggles). Runs after the toggle
		// write so it re-reads the freshly-toggled config. Objective state lives
		// in a separate column and is never touched here.
		if (patch?.tracker !== undefined) {
			// Defense-in-depth: the route validates the PATCH in isolation (no
			// cross-field check is possible there — `schema` and `promptFormat` may
			// arrive in separate PATCHes), so re-check the MERGED config here before
			// it persists. Under XML format, every schema key must be an XML Name or
			// the serializer would emit malformed tags (`<first name>`, `<123>`).
			const mergedTracker = applySceneTrackerConfigPatch(
				normalizeSceneTrackerConfig(existing.insightsConfig.tracker),
				patch.tracker,
			);
			if (mergedTracker.promptFormat === SCENE_PROMPT_FORMAT.xml) {
				const bad = findInvalidXmlKeys(mergedTracker.schema);
				if (bad.length > 0) {
					throw validation(
						`XML format requires ASCII field names (letters, digits, "_", "-", "."); invalid: ${bad.join(", ")}.`,
						{ invalidKeys: bad },
					);
				}
			}
			await this.stores.chats.updateSceneTrackerConfig(chatId, patch.tracker);
			// A schema/revision change can stale the current-Scene cache (a record
			// generated under the old schema is no longer current) — re-project it
			// from the live selection so the cache never drifts (SCN-6).
			await rebuildCurrentSceneCache(this.stores, brandId<ChatId>(chatId));
		}

		// insightsConfig lives on the chat row → return activeChat so the Insights
		// panel (and the tracker config editor) refreshes.
		return this.sessionRuntime.buildConfigPatchResponse(brandId<ChatId>(chatId), { activeChat: true });
	};

	updateDynamicPrompt = async (chatId: string, body: { content: string }) => {
		this.openRouterWarm?.invalidateChat(chatId);
		const chat = await this.stores.chats.getById(chatId);
		if (!chat) throw notFound("Chat", `Chat '${chatId}' was not found.`);
		await this.stores.chats.updateDynamicPrompt(chatId, body.content);
		return this.sessionRuntime.buildConfigPatchResponse(brandId<ChatId>(chatId), { activeChat: true });
	};

	// ─── Private helpers ────────────────────────────────────────────────

	private get attachmentActions() {
		return createChatAttachmentActions({
			chatApp: this.sessionRuntime.chatApp, messages: this.stores.messages,
			resolveProfile: (chatId) => this.resolveEffectiveProfileOrThrow({ chatId }),
			assetLoader: (assetId) => this.assetService.loadBuffer(assetId), execute: this.executeAttachmentSummary,
		});
	}

	private async resolveVisionDescribePromptFromPreset(): Promise<string> {
		return resolveVisionDescribePrompt(this.stores.db);
	}

	private async resolveActiveProfileOrThrow(): Promise<StoredProviderProfileWithAuthorization & { defaultModel: string }> {
		const profile = await this.providerProfileService.resolveActiveProviderProfile();
		if (!profile) {
			throw validation("No active provider profile. Activate one in Provider settings.");
		}
		if (!profile.defaultModel) {
			throw validation("Active provider profile has no default model. Pick a model and save the profile.");
		}
		return { ...profile, defaultModel: profile.defaultModel as string };
	}

	/**
	 * Resolve the base profile for a chat's mode. A Co-Author chat must have a
	 * live bound connection: its identity comes from that profile and every
	 * generation field comes from its own connection-settings row. RP remains
	 * on its existing active-profile and per-model-overlay path.
	 */
	private async resolveProfileForMode(chatId?: string, modelOverride?: string | null): Promise<
		| { mode: "coauthor"; profile: StoredProviderProfileWithAuthorization & { defaultModel: string }; transport: CoauthorTransport }
		| { mode: "rp"; profile: StoredProviderProfileWithAuthorization & { defaultModel: string }; transport: CoauthorTransport }
	> {
		if (chatId) {
			const chat = await this.stores.chats.getById(chatId);
			if (chat?.mode === "coauthor") {
				const settings = await this.stores.uiSettings.get();
				const providerId = settings.coauthorProviderId;
				if (!providerId) throw coauthorModelRequired();

				const bound = await this.providerProfileService.getProviderProfileForActivity(providerId, "activity");
				if (!bound) throw coauthorModelRequired();

				const coauthorSettings = await this.stores.coauthorSettings.getByProviderId(providerId);
				const model = modelOverride ?? coauthorSettings?.modelName ?? bound.defaultModel;
				if (!model) throw coauthorModelRequired();

				return {
					mode: "coauthor",
					profile: resolveCoauthorGenerationProfile(bound, model, coauthorSettings?.settings),
					// A plan binding is save-locked to `responses` by SO-14's route validation, so the stored transport is already the plan route.
					transport: bound.coauthorTransport,
				};
			}
		}
		const profile = await this.resolveActiveProfileOrThrow();
		return {
			mode: "rp",
			profile,
			transport: resolveProviderAuthorization(profile.authorization).authKind === PROVIDER_AUTH_KIND.chatgptPlan ? COAUTHOR_TRANSPORT.responses : COAUTHOR_TRANSPORT.chatCompletions, // SO-32 fill twin of resolveModel's plan-transport guard
		};
	}

	/**
	 * Resolve the EFFECTIVE provider profile for generation. Co-Author bypasses
	 * RP per-model binding entirely; its connection-settings row owns generation
	 * values and its model unless a regenerate request explicitly overrides it.
	 * The RP path below is intentionally unchanged.
	 */
	private async resolveEffectiveProfileOrThrow(options?: {
		chatId?: string;
		modelOverride?: string | null;
	}): Promise<{ profile: StoredProviderProfileRecord & { defaultModel: string }; transport: CoauthorTransport }> {
		const modelOverride = options?.modelOverride ?? null;
		const resolved = await this.resolveProfileForMode(options?.chatId, modelOverride);
		if (resolved.mode === "coauthor") return { profile: resolved.profile, transport: resolved.transport };

		const finalModel = modelOverride ?? resolved.profile.defaultModel;
		const effective = !resolved.profile.bindPerModel
			? { ...resolved.profile, defaultModel: finalModel }
			: { ...resolveEffectiveSettings(resolved.profile, (await this.providerProfileService.getProviderModelSettings(resolved.profile.id, finalModel))?.settings ?? null), defaultModel: finalModel };
		return { profile: effective, transport: resolved.transport };
	}
}
