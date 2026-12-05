import type { CoauthorEditorState } from "@vibe-tavern/api-contracts";
import type { ChatBranchId, ChatId, MessageId, PromptPresetId, StoredProviderProfileRecord } from "@vibe-tavern/domain";
import { SYSTEM_RESOURCE_ID } from "@vibe-tavern/domain";
import type { StoreContainer } from "@vibe-tavern/db";
import type { ChatModeAssembleInput, ChatModeAssembleLoaders, ChatModeAssembleResult, SummaryCapableChatMode } from "../../domain/chat/chat-mode-strategy.js";
import type { LoreEntityLookup } from "../../domain/chat/coauthor-tools.js";
import type { ContextSearchSession } from "../../domain/context/context-search-service.js";
import type { LoreDelegate } from "../../domain/coauthor/lore/lore-delegate.js";
import type { TrackerDelegate } from "../../domain/coauthor/tracker/tracker-delegate.js";
import type { AssemblePromptForChatInput, PromptAssemblyService } from "../../domain/prompt/prompt-assembly-service.js";
import { runWithReadOnlyTokenCounts } from "../../infrastructure/ai/tokenizer-service.js";

export interface SessionPromptAssemblyOptions {
  excludeMessageIds?: MessageId[];
  model?: string;
  recentMessageLimit?: number;
  summary?: boolean;
  dryRun?: boolean;
  contextBudget?: number | null;
  responseReserve?: number;
  presetId?: PromptPresetId;
  /** DMT-13: the one-shot request instruction for a SINGLE directed
   *  regeneration (director message tools). A request-local ASSEMBLY INPUT —
   *  the pure pipeline builds its budgeted `user` `in_chat` depth-1 layer
   *  from it; absent/null/blank = unchanged output. Never persisted chat
   *  state, never inherited by a later assembly. */
  requestInstruction?: string | null;
  priorSummaries?: AssemblePromptForChatInput["priorSummaries"];
  summaryHistory?: AssemblePromptForChatInput["summaryHistory"];
  coauthorEditorState?: CoauthorEditorState;
}

export interface SessionPromptAssemblyDeps {
  stores?: StoreContainer;
  promptService: PromptAssemblyService;
  resolveChatModeStrategy: (chatId: ChatId) => Promise<SummaryCapableChatMode>;
  getActiveProviderProfile: () => Promise<StoredProviderProfileRecord | null>;
  buildChatModeLoaders: () => ChatModeAssembleLoaders;
  buildLoreDelegate: () => Promise<LoreDelegate | undefined>;
  buildTrackerDelegate: () => Promise<TrackerDelegate | undefined>;
  createLoreEntityLookup: () => LoreEntityLookup | undefined;
  buildContextSearchSession: (chatId: ChatId) => ContextSearchSession | undefined;
}

/** Runtime-owned wiring from a live turn into its selected mode strategy. */
export async function assembleSessionPrompt(
  deps: SessionPromptAssemblyDeps,
  chatId: ChatId,
  branchId?: ChatBranchId,
  options?: SessionPromptAssemblyOptions,
): Promise<ChatModeAssembleResult> {
  const { strategy, input } = await prepareSessionPrompt(deps, chatId, branchId, options);
  // Construct the lore AI-delegation callback (CTX-L2b) from Co-Author's
  // connection settings. A complete lore pair selects that connection; an
  // absent or dangling lore profile falls back to the Co-Author connection,
  // never the RP active profile.
  const loreDelegate = await deps.buildLoreDelegate();
  const trackerDelegate = await deps.buildTrackerDelegate();
  // CE-B1: lore entity lookup lets the edit / re-delegation tools target
  // previously-created (persisted) lore entities across turns, not just ones
  // drafted this turn. Built when a lorebook store is wired (production always
  // wires it); absent in minimal/test contexts — tools then report no lookup.
  const loreEntityLookup = deps.createLoreEntityLookup();
  // CE-D2: context-search session for indexed entity discovery. Lazily projects
  // canonical entities into FTS5 on first search; the next turn rebuilds it.
  const contextSearchSession = deps.buildContextSearchSession(chatId);
  return strategy.assemble({ ...input, loreDelegate, trackerDelegate, loreEntityLookup, contextSearchSession });
}

export async function estimateSessionSummaryInputTokens(
  deps: SessionPromptAssemblyDeps,
  chatId: ChatId,
  branchId: ChatBranchId,
  options: SessionPromptAssemblyOptions,
): Promise<number> {
  const { strategy, input } = await prepareSessionPrompt(deps, chatId, branchId, options);
  return runWithReadOnlyTokenCounts(() => strategy.estimateSummaryInputTokens(input));
}

async function prepareSessionPrompt(
  deps: SessionPromptAssemblyDeps,
  chatId: ChatId,
  branchId: ChatBranchId | undefined,
  options: SessionPromptAssemblyOptions | undefined,
) {
  const strategy = await deps.resolveChatModeStrategy(chatId);
  const profile = strategy.mode === "rp" ? await deps.getActiveProviderProfile() : null;
  const input: ChatModeAssembleInput = {
    promptService: deps.promptService,
    // SP-5: co-author resolves active service prompts when a DB is available.
    db: deps.stores?.db,
    loaders: deps.buildChatModeLoaders(),
    chatId,
    branchId,
    model: options?.model ?? SYSTEM_RESOURCE_ID.unresolvedModel,
    excludeMessageIds: options?.excludeMessageIds,
    recentMessageLimit: options?.recentMessageLimit,
    summary: options?.summary,
    dryRun: options?.dryRun,
    contextBudget: options?.contextBudget ?? null,
    responseReserve: options?.responseReserve,
    presetId: options?.presetId,
    requestInstruction: options?.requestInstruction,
    priorSummaries: options?.priorSummaries,
    summaryHistory: options?.summaryHistory,
    coauthorEditorState: options?.coauthorEditorState,
    // LS-10: the active profile's stored generation format; assembly resolves
    // profile-over-preset precedence and inlines custom-template selections.
    providerGenerationFormat: profile?.generationFormat ?? null,
  };
  return { strategy, input };
}
