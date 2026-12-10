import { brandId, type CharacterId, type ChatId, type ChatBranchId, type MessageId, type MessageVariantId, type PersonaId, type PromptPresetId, type PromptTraceRecordDto, type ModelSettingsOverlay } from "@vibe-tavern/domain";
import type { ChatBranch, LoreEntry, Message, MessageVariant, Attachment, SceneTrackerRecord, DiceRollSnapshot, ExperienceMessageReport, MessageStoryCardSnapshot } from "@vibe-tavern/domain";
import { parseStoredAttachments, PROVIDER_AUTH_KIND, PROVIDER_PLAN_BINDING_KIND, resolveProviderAuthorization, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import type { Chat as DbChat, ChatBranch as DbChatBranch, PromptTrace as DbPromptTrace, Message as DbMessage, MessageVariant as DbMessageVariant, ProviderOAuthRegistration, ProviderOAuthLink } from "@vibe-tavern/db";
import type {
	ChatDto,
	ClientProviderAuthorization,
	ClientProviderProfileRecord,
	CachedProviderModelsRecord,
	FavoriteProviderModelRecord,
	ProviderModelSettingsRecord,
	ClientProxyRecord,
} from "@vibe-tavern/api-contracts";
import { countTokensDefault } from "../../infrastructure/ai/tokenizer-service.js";

// Re-export canonical types — single source of truth.
// The wire-DTO interfaces live in @vibe-tavern/api-contracts (shared with the
// frontend) so drift becomes a compile error. Re-exported here so existing
// backend importers (provider-profile-service, runtime-api, provider-adapter)
// keep resolving without changing their import paths.
export type { StoredProviderProfileRecord } from "@vibe-tavern/domain";
export type {
	ClientProviderProfileRecord,
	CachedProviderModelsRecord,
	FavoriteProviderModelRecord,
	ProviderModelSettingsRecord,
	ClientProxyRecord,
};

/** Wire variant — the domain {@link MessageVariant} plus the cl100k count
 *  of ITS own content (TOKEN_COUNT_ONCE_PLAN TC-4). A DTO-level type on
 *  purpose: the domain/db entity shapes stay unchanged; the count exists
 *  only on the wire. */
export interface MessageVariantDto extends MessageVariant {
  /** cl100k_base count of this variant's `content`. Computed once in
   *  {@link mapMessageDto} (the single funnel) through the Wave-1 layered
   *  cache — consumers read it, never re-encode it. */
  tokenCount: number;
}

export interface MessageDto extends Message {
  variants: MessageVariantDto[];
  selectedVariantIndex: number | null;
  /** cl100k_base count of the message's wire `content` (the selected
   *  variant's content when one is selected, else the row's own). Counts
   *  travel WITH the message (TOKEN_COUNT_ONCE_PLAN TC-4) so the browser
   *  reads a number instead of encoding; computed once in the funnel
   *  through the Wave-1 layered cache. */
  tokenCount: number;
  modelId: string | null;
  /** Active Scene record — mirrors the currently selected variant (like
   *  `modelId`/`content`), so selecting a variant swaps Scene data without a
   *  fetch. Null when the selected variant has no record. (SCENE_TRACKER_PLAN.) */
  sceneTracker: SceneTrackerRecord | null;
  coauthorModuleId?: string | null;
  coauthorSkillId?: string | null;
  attachments?: Attachment[];
  /** IG-CF10b: the message ROW's own attachment set, sent ONLY when the
   *  selected-variant projection hides it (an image slot with a
   *  variant-level set active). The client's optimistic swipe back to the
   *  slot's base variant (null attachments) reads this instead of keeping
   *  the previous variant's image on screen (owner defect 2026-09-29:
   *  identical content on swipes 1 and 2 in the Karl test chat). Absent
   *  otherwise — never a duplicate of `attachments`. */
  messageLevelAttachments?: Attachment[];
  /** Message-bound Dice results (user messages only; absent on assistant
   *  messages and on user messages with no bound rolls). The immutable
   *  snapshot the message-meta badge and historical rendering read — never
   *  recomputed from the (possibly renamed/deleted) script. (DICE.) */
  diceRolls?: DiceRollSnapshot[];
  /** Bounded public reports bound to this user message; no session/checkpoint data. */
  experienceReports?: ExperienceMessageReport[];
  /** Immutable Story Deck cards bound to this user message (Wave 5, DK-21c). */
  storyCards?: MessageStoryCardSnapshot[];
}

export function mapPromptTraceRecord(trace: DbPromptTrace): PromptTraceRecordDto {
  return {
    id: trace.id,
    chatId: brandId<ChatId>(trace.chatId),
    branchId: brandId<ChatBranchId>(trace.branchId),
    messageId: brandId<MessageId>(trace.messageId),
    variantId: trace.variantId ? brandId<MessageVariantId>(trace.variantId) : null,
    model: trace.model,
    presetName: trace.presetName,
    latencyMs: trace.latencyMs,
    createdAt: trace.createdAt,
    layers: trace.assembledLayers as PromptTraceRecordDto["layers"],
    tokenAccounting: trace.tokenAccounting,
    activatedLoreEntries: (trace.activatedLoreEntries ?? []) as string[],
    activatedLoreDetail: trace.activatedLoreDetail ?? [],
    scriptInjections: (trace.scriptInjections ?? []) as PromptTraceRecordDto["scriptInjections"],
    retrievedMemories: (trace.retrievedMemories ?? []) as Array<Record<string, unknown>>,
    finalPayload: trace.finalPayload,
    prefill: trace.prefill ?? null,
    compactionSummary: trace.compactionSummary ?? null,
    sentConfig: trace.sentConfig ?? undefined,
    providerResponse: trace.providerResponse ?? undefined,
  };
}

/** Store chat → wire chat. The store's server-internal JSON columns (lore activation, script state) stay on the server. */
export function mapChatDto(chat: DbChat): ChatDto {
  return {
    id: brandId<ChatId>(chat.id),
    characterId: brandId<CharacterId>(chat.characterId),
    personaId: chat.personaId === null ? null : brandId<PersonaId>(chat.personaId),
    title: chat.title,
    summary: chat.summary,
    messageHistoryLimit: chat.messageHistoryLimit,
    autoSummaryConfig: chat.autoSummaryConfig,
    insightsConfig: chat.insightsConfig,
    insightsObjectiveState: chat.insightsObjectiveState,
    status: chat.status,
    mode: chat.mode,
    selectedGreetingIndex: chat.selectedGreetingIndex,
    activeBranchId: brandId<ChatBranchId>(chat.activeBranchId),
    promptPresetId: chat.promptPresetId === null ? null : brandId<PromptPresetId>(chat.promptPresetId),
    coauthorContextLinks: chat.coauthorContextLinks,
    coauthorModuleId: chat.coauthorModuleId,
    dynamicPrompt: chat.dynamicPrompt,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
  };
}

export function mapChatBranch(branch: DbChatBranch): ChatBranch {
  return {
    id: brandId<ChatBranchId>(branch.id),
    chatId: brandId<ChatId>(branch.chatId),
    parentBranchId: branch.parentBranchId === null ? null : brandId<ChatBranchId>(branch.parentBranchId),
    forkedFromMessageId: branch.forkedFromMessageId === null ? null : brandId<MessageId>(branch.forkedFromMessageId),
    label: branch.label,
    createdAt: branch.createdAt,
    ...(branch.messageCount === undefined ? {} : { messageCount: branch.messageCount }),
  };
}

export function mapMessageDto(message: Message, variants: MessageVariant[], diceRolls?: DiceRollSnapshot[], experienceReports?: ExperienceMessageReport[], storyCards?: MessageStoryCardSnapshot[]): MessageDto;
export function mapMessageDto(message: DbMessage, variants: DbMessageVariant[], diceRolls?: DiceRollSnapshot[], experienceReports?: ExperienceMessageReport[], storyCards?: MessageStoryCardSnapshot[]): MessageDto;
export function mapMessageDto(message: Message | DbMessage, variants: MessageVariant[] | DbMessageVariant[], diceRolls?: DiceRollSnapshot[], experienceReports?: ExperienceMessageReport[], storyCards?: MessageStoryCardSnapshot[]): MessageDto {
  // Normalize once: store variants (plain-string ids) and domain variants are
  // structurally identical apart from phantom id brands, so a single cast carries
  // the per-variant Scene record through unchanged. Reading the selection off the
  // typed array keeps `selectedVariant.sceneTracker` correctly typed.
  const domainVariants = variants as MessageVariant[];
  const selectedVariant = domainVariants.find((variant) => variant.isSelected) ?? null;
  // TC-4: counts are derived HERE and nowhere else — every wire path
  // (snapshot, bootstrap, message/variant/branch/switch/create responses,
  // the insights scene patch) flows through this single funnel, so no route
  // can re-derive them. `countTokensDefault` is the pure cl100k ladder with
  // no ambient provider-exact context: the number is deterministic cl100k
  // for the exact string, which is what the contract pins.
  const variantDtos = domainVariants.map((variant) => ({
    ...variant,
    tokenCount: countTokensDefault(variant.content),
  }));
  const content = selectedVariant?.content ?? message.content;
  // IG-18a merge point: an image-gen slot's variants carry their own
  // attachments (regenerate-as-variant); the selected variant's set
  // overrides the message row's. Null variant attachments (every text
  // variant, and slot variant 0 for legacy slots) fall through to the
  // message's attachmentsJson — bit-identical legacy projection.
  const attachments = parseStoredAttachments(
    selectedVariant?.attachmentsJson ?? ('attachmentsJson' in message ? message.attachmentsJson : null) ?? null,
  );
  // IG-CF10b: expose the row set when (and only when) the merge above hides
  // it behind a variant-level set. On text messages and base-variant-selected
  // slots `attachments` already IS the row set — no duplication on the wire.
  const rowAttachments = parseStoredAttachments(
    'attachmentsJson' in message ? message.attachmentsJson : null,
  );
  const rowSetHidden = selectedVariant?.attachmentsJson != null && rowAttachments != null;
  return {
    id: message.id as MessageId,
    chatId: message.chatId as ChatId,
    branchId: message.branchId as ChatBranchId,
    role: message.role as Message['role'],
    authorType: message.authorType as Message['authorType'],
    position: message.position,
    content,
    modelId: selectedVariant?.modelId ?? null,
    sceneTracker: selectedVariant?.sceneTracker ?? null,
    coauthorModuleId: selectedVariant?.coauthorModuleId ?? null,
    coauthorSkillId: selectedVariant?.coauthorSkillId ?? null,
    state: message.state as Message['state'],
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
    tokenCount: countTokensDefault(content),
    variants: variantDtos,
    selectedVariantIndex: selectedVariant?.variantIndex ?? null,
    ...(attachments ? { attachments } : {}),
    ...(rowSetHidden ? { messageLevelAttachments: rowAttachments } : {}),
    ...(diceRolls && diceRolls.length > 0 ? { diceRolls } : {}),
    ...(experienceReports?.length ? { experienceReports } : {}),
    ...(storyCards?.length ? { storyCards } : {}),
  } satisfies MessageDto;
}

export function entryMatchesRecentText(entry: LoreEntry, lowerText: string): boolean {
  if (!entry.enabled) {
    return false;
  }

  const primaryMatched =
    entry.keys.length === 0
      ? Boolean((entry.metadata.stConstant as boolean | undefined) ?? false)
      : entry.keys.some((key) => lowerText.includes(key.toLowerCase()));

  if (!primaryMatched) {
    return false;
  }

  if (entry.secondaryKeys.length === 0) {
    return true;
  }

  const matchedSecondary = entry.secondaryKeys.filter((key) =>
    lowerText.includes(key.toLowerCase()),
  );

  switch (entry.logic) {
    case "and_all":
      return matchedSecondary.length === entry.secondaryKeys.length;
    case "not_all":
      return matchedSecondary.length < entry.secondaryKeys.length;
    case "not_any":
      return matchedSecondary.length === 0;
    case "and_any":
    default:
      return matchedSecondary.length > 0;
  }
}

export type ProviderConnectionMetadata =
  | { account: Pick<ProviderOAuthRegistration, "id" | "email" | "displayLabel"> | null }
  | { link: Pick<ProviderOAuthLink, "id" | "alias" | "revokedAt" | "localAccountId"> | null };

function toClientProviderAuthorization(profile: StoredProviderProfileWithAuthorization, metadata?: ProviderConnectionMetadata): ClientProviderAuthorization {
  const auth = resolveProviderAuthorization(profile.authorization);
  if (auth.authKind === PROVIDER_AUTH_KIND.apiKey) return { authKind: auth.authKind };
  const { authKind, planBinding } = auth;
  if (planBinding.kind === PROVIDER_PLAN_BINDING_KIND.local) {
    const account = metadata && "account" in metadata && metadata.account?.id === planBinding.accountId
      ? metadata.account : null;
    // Verified account metadata alone does not prove that this install has an eligible token set.
    return { authKind, planBinding: { kind: planBinding.kind, accountId: planBinding.accountId }, readiness: "needs_sign_in", displayLabel: account?.displayLabel ?? null, email: account?.email ?? null };
  }
  const link = metadata && "link" in metadata && metadata.link?.id === planBinding.linkId && metadata.link.localAccountId === null
    ? metadata.link : null;
  return { authKind, planBinding: { kind: planBinding.kind, linkId: planBinding.linkId }, readiness: link?.revokedAt ? "helper_revoked" : "helper_offline", displayLabel: link?.alias ?? null };
}

export function toClientProviderProfile(profile: StoredProviderProfileWithAuthorization & { openRouterModelPreferences?: import("@vibe-tavern/domain").OpenRouterModelPreferences }, metadata?: ProviderConnectionMetadata): ClientProviderProfileRecord {
  const authorization = toClientProviderAuthorization(profile, metadata);
  return {
    id: profile.id,
    name: profile.name,
    providerPreset: profile.providerPreset,
    coauthorTransport: profile.coauthorTransport,
    endpoint: profile.endpoint,
    defaultModel: profile.defaultModel,
    visionModel: profile.visionModel,
    contextBudget: profile.contextBudget,
    pinContextBudget: profile.pinContextBudget,
    tokenPadding: profile.tokenPadding,
    generationMode: profile.generationMode,
    bindPerModel: profile.bindPerModel,
    ...(profile.openRouterModelPreferences && Object.keys(profile.openRouterModelPreferences).length > 0
      ? { openRouterModelPreferences: profile.openRouterModelPreferences } : {}),
    modelFreeOnly: profile.modelFreeOnly,
    modelGroupByOwner: profile.modelGroupByOwner,
    maxTokens: profile.maxTokens,
    temperature: profile.temperature,
    topP: profile.topP,
    topK: profile.topK,
    minP: profile.minP,
    topA: profile.topA,
    typicalP: profile.typicalP,
    tfsZ: profile.tfsZ,
    adaptiveTarget: profile.adaptiveTarget,
    adaptiveDecay: profile.adaptiveDecay,
    dynatempRange: profile.dynatempRange,
    dynatempExponent: profile.dynatempExponent,
    topNSigma: profile.topNSigma,
    smoothingFactor: profile.smoothingFactor,
    repeatLastN: profile.repeatLastN,
    mirostat: profile.mirostat,
    mirostatTau: profile.mirostatTau,
    mirostatEta: profile.mirostatEta,
    dryMultiplier: profile.dryMultiplier,
    dryBase: profile.dryBase,
    dryAllowedLength: profile.dryAllowedLength,
    drySequenceBreakers: profile.drySequenceBreakers,
    bannedStrings: profile.bannedStrings,
    dryPenaltyLastN: profile.dryPenaltyLastN,
    xtcThreshold: profile.xtcThreshold,
    xtcProbability: profile.xtcProbability,
    frequencyPenalty: profile.frequencyPenalty,
    presencePenalty: profile.presencePenalty,
    repetitionPenalty: profile.repetitionPenalty,
    unifiedLinear: profile.unifiedLinear,
    unifiedQuad: profile.unifiedQuad,
    unifiedConf: profile.unifiedConf,
    repetitionPenaltySlope: profile.repetitionPenaltySlope,
    phraseRepPen: profile.phraseRepPen,
    thinkingMode: profile.thinkingMode,
    stopSequences: profile.stopSequences,
    logitBias: profile.logitBias,
    seed: profile.seed,
    reasoningEffort: profile.reasoningEffort,
    showReasoning: profile.showReasoning,
    streamResponse: profile.streamResponse,
    customSamplers: profile.customSamplers,
    proxyMode: profile.proxyMode,
    proxyId: profile.proxyId,
    samplerSetId: profile.samplerSetId,
    generationFormat: profile.generationFormat ?? null,
    hasStoredApiKey: authorization.authKind === PROVIDER_AUTH_KIND.apiKey && !!profile.apiKey,
    authorization,
    isActive: profile.isActive,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}

export function resolveStoredApiKey(input: unknown, fallback: string | null): string | null {
  if (input === null) {
    return null;
  }

  if (typeof input === "string") {
    const trimmed = input.trim();
    return trimmed || fallback;
  }

  return fallback;
}

/** Security projection of a stored proxy record for the client. The secret
 *  `password` is replaced by the boolean `hasStoredPassword` — the actual
 *  value never crosses the wire boundary. */
export function toClientProxyRecord(proxy: import("@vibe-tavern/domain").StoredProxyRecord): ClientProxyRecord {
  return {
    id: proxy.id,
    name: proxy.name,
    url: proxy.url,
    username: proxy.username,
    hasStoredPassword: !!proxy.password,
    sortOrder: proxy.sortOrder,
    createdAt: proxy.createdAt,
    updatedAt: proxy.updatedAt,
  };
}

/** Resolve a write-only password input against an existing stored value.
 *  Mirrors `resolveStoredApiKey`: omitted/empty string preserves, null clears,
 *  non-empty replaces. */
export function resolveStoredPassword(input: unknown, fallback: string | null): string | null {
  if (input === null) {
    return null;
  }

  if (typeof input === "string") {
    const trimmed = input.trim();
    return trimmed || fallback;
  }

  return fallback;
}
