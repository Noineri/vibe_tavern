import type { ChatId, CharacterId, ChatBranchId, CoauthorContextTargetType } from "@vibe-tavern/domain";
import type { StoredProviderProfileRecord } from "@vibe-tavern/domain";
import type { EventBus } from "@vibe-tavern/domain";
import type { ChatMode } from "@vibe-tavern/domain";
import type { ToolSet } from "ai";
import type { CoauthorEditorState } from "@vibe-tavern/api-contracts";
import type { Character, Message as DbMessage, Chat as DbChat, AppDb } from "@vibe-tavern/db";
import type {
  AssemblePromptForChatInput,
  AssemblePromptForChatResult,
  PromptAssemblyService,
} from "../prompt/prompt-assembly-service.js";
import { assembleCoauthorPrompt, estimateCoauthorSummaryInputTokens } from "./coauthor-prompt.js";

// ────────────────────────────────────────────────────────────────────────────
// ChatModeStrategy — defines how a chat mode prepares and processes turns.
// ────────────────────────────────────────────────────────────────────────────
// Each mode (RP, Novel, Group, CoAuthor) implements this interface.
// The orchestrator delegates mode-specific decisions to the active strategy.
//
// Design principle: the strategy does NOT own the execution loop.
// It only provides hooks for the parts that differ between modes.
// The orchestrator still owns: provider execution, streaming, SSE, error handling.
// ────────────────────────────────────────────────────────────────────────────

/**
 * The set of supported chat modes.
 * Stored in `chats.mode`, defaults to "rp" for all existing chats.
 *
 * The canonical type lives in `@vibe-tavern/domain` (CHAT_MODE) so the db
 * layer, the api strategy registry, and wire types all share one source of
 * truth; it is re-exported here for call-site convenience.
 */
export type { ChatMode };

/**
 * Raw state access for strategies that build their own prompt (co-author)
 * instead of delegating to {@link PromptAssemblyService.assembleForChat} (RP).
 * RP ignores this; co-author reads the character, its canonical profile.md,
 * and the chat's own message history to assemble an editor prompt.
 *
 * Carried on {@link ChatModeAssembleInput} so strategies stay stateless;
 * the caller (SessionRuntime.assemblePrompt) constructs it from its stores.
 */
/** CE-C1: one resolved Level-1 context entity (or one lorebook entry) for the
 *  co-author prompt's read-only reference section. Lorebooks expand to N items
 *  (one per enabled entry); character/persona/script resolve to a single item.
 *  `type` drives the per-kind block header in `renderContextBlocks`. */
export interface CoauthorContextItem {
  type: CoauthorContextTargetType;
  /** Entity id, or the lore ENTRY id when `type === "lorebook"` (an entry block). */
  id: string;
  title: string;
  content: string;
}

/** CE-C2: one enabled entry in bound-lorebook awareness. The stable id is
 * intentionally paired with its title: cross-turn edit/re-delegation tools
 * require `entryId`, while awareness stays content-free (Level 2). */
export interface CoauthorBoundLoreEntry {
  id: string;
  title: string;
}

/** CE-C2: a lorebook M:N-bound to the character, surfaced to the co-author
 * model as AWARENESS ONLY — the book's name plus enabled-entry titles and
 * stable ids (a table of contents), NOT entry content. Full content is Level 1
 * (`getCoauthorContextItems`) when the user explicitly pins the book. */
export interface CoauthorBoundLorebook {
  id: string;
  name: string;
  entries: CoauthorBoundLoreEntry[];
}

/** CE-C3: a script M:N-bound to the character, surfaced as AWARENESS ONLY —
 *  name + description (summary). The script's CODE is not injected; if the
 *  model needs the code, the user pins it as Level-1 context. */
export interface CoauthorBoundScript {
  id: string;
  name: string;
  summary: string;
}

/** CE-C2/C3: the character's bound lorebooks + scripts as awareness metadata. */
export interface CoauthorBoundResources {
  lorebooks: CoauthorBoundLorebook[];
  scripts: CoauthorBoundScript[];
}

export interface ChatModeAssembleLoaders {
  /** Active-branch messages for the chat (position-ascending); `limit` takes the last N. */
  getMessages(chatId: ChatId, branchId?: ChatBranchId, limit?: number): Promise<DbMessage[]>;
  /** The chat row being assembled. */
  getChat(chatId: ChatId): Promise<DbChat>;
  /** The character row this chat edits (serializes + greeting context). */
  getCharacter(chatId: ChatId): Promise<Character>;
  /** Canonical `profile.md` text for the character (the edit target). */
  getProfileMdText(characterId: CharacterId): Promise<string>;
  /**
   * Co-author pinned Level-1 context (CE-C1; generalizes CA-13): the entities
   * the user EXPLICITLY pinned to this chat via the right-panel picker,
   * resolved to read-only reference blocks — character (profile.md) /
   * persona (description) / lorebook (enabled entries) / script (description +
   * code). NOT RP keyword activation — co-author is an editor, not a roleplay.
   * The closure resolves `chat.coauthorContextLinks` per kind; lorebooks expand
   * to one item per enabled entry. The active chat's character is skipped
   * (already rendered as `currentCard`) to avoid 2x-token duplication.
   * Returns `CoauthorContextItem[]` — no activation reason / windows.
   */
  getCoauthorContextItems(chatId: ChatId): Promise<CoauthorContextItem[]>;
  /**
   * Co-author bound Level-2/3 awareness (CE-C2/C3): the lorebooks + scripts
   * M:N-linked to the character (via `lorebook_links` / `script_links`),
   * surfaced to the model as a compact table of contents — lorebook NAME +
   * enabled entry TITLES, script NAME + description. NOT full content (that is
   * Level 1 when pinned) and NOT RP keyword activation. Lets the model know
   * these resources exist and reference them by name without spending the
   * tokens their full content would cost. Returns empty arrays when the
   * character has no bound resources.
   */
  getCoauthorBoundResources(characterId: CharacterId): Promise<CoauthorBoundResources>;
  /** Gets chat summaries bound to this branch. */
  getChatSummaries(chatId: ChatId, branchId: ChatBranchId): Promise<Array<{
    id: string;
    source: string;
    content: string;
    includeInContext: boolean;
    excludeSummarized: boolean;
    summarizedFrom: number;
    summarizedTo: number;
  }>>;
  /**
   * User-created Co-Author modules (CS-24), as stored rows WITHOUT `isBuiltIn`
   * (the registry stamps that during the seed+user merge). Returned only when
   * the chat's bound module is NOT a seed id — callers gate on
   * `isSeedModule(chat.coauthorModuleId)` to skip the DB read for the common
   * built-in case. Seed modules never come from here.
   */
  getCoauthorUserModules(): Promise<Array<Omit<import("@vibe-tavern/api-contracts").CoauthorModule, "isBuiltIn">>>;
  /**
   * The merged Co-Author skill catalog (built-in + user, user precedence) for
   * the system prompt's 'Available skills' section and for read_skill_file
   * path resolution (CTX-S4). Each entry carries discovery metadata plus the
   * ABSOLUTE skill dir (used only server-side to derive the skill roots; the
   * wire DTO strips it). Returns an empty array when no skills are installed.
   */
  getSkillCatalog(): Promise<import("../coauthor/skills/skill-scanner.js").SkillCatalogEntry[]>;
}

/**
 * Input to {@link ChatModeStrategy.assemble}. Extends the RP assembly input
 * with the {@link PromptAssemblyService} so strategies can delegate to the
 * existing RP loader (`RpModeStrategy`) or reuse its stores/resolver for their
 * own assembly (`CoauthorModeStrategy`). Carrying the service on the input
 * keeps strategies stateless and `getChatModeStrategy` free of constructor
 * deps; the caller (SessionRuntime.assemblePrompt) already holds the service.
 * `loaders` gives non-RP strategies raw state access (see {@link ChatModeAssembleLoaders}).
 */
export interface ChatModeAssembleInput extends AssemblePromptForChatInput {
  /** Optional live co-author editor snapshot. Prompt/tool consumption is mode-owned. */
  coauthorEditorState?: CoauthorEditorState;
  promptService: PromptAssemblyService;
  /** Service-prompt DB handle — when present, co-author base resolves via the active profile. */
  db?: AppDb;
  loaders: ChatModeAssembleLoaders;
  /**
   * Optional AI-delegation callback for lore tools (CTX-L2b). When present,
   * the co-author strategy injects it into `buildCoauthorTools` so the
   * `ai_write_lore_entry` / `ai_generate_lore_keys` tools can fire an isolated
   * one-shot LLM call. Absent when no provider profile is resolved (the
   * delegation tools then throw a clear error if invoked). RP mode ignores it.
   */
  loreDelegate?: import("../coauthor/lore/lore-delegate.js").LoreDelegate;
  /** Optional AI-delegation callback for tracker-template generation (CT-11). */
  trackerDelegate?: import("../coauthor/tracker/tracker-delegate.js").TrackerDelegate;
  /**
   * CE-B1: optional lookup that loads a persisted lore entity's current state
   * as a draft node, so the edit tools (edit_lorebook / edit_lore_entry /
   * add_lore_entry) and the re-delegation tools (ai_write_lore_entry /
   * ai_generate_lore_keys) can target previously-created entities across
   * turns, not just ones drafted this turn. The co-author strategy injects it
   * into `buildCoauthorTools`. Absent only in test contexts without a store;
   * production always supplies it.
   */
  loreEntityLookup?: import("../chat/coauthor-tools.js").LoreEntityLookup;
  /**
   * CE-D2: optional context-search session for indexed entity discovery.
   * Lazily projects canonical entities into FTS5 on first search; read
   * returns canonical full content. Absent when stores are not wired
   * (test contexts); search_context/read_context_item then throw a clear
   * error if invoked.
   */
  contextSearchSession?: import("../context/context-search-service.js").ContextSearchSession;
}

/** Re-exported so callers don't reach into the prompt service module. */
export type ChatModeAssembleResult = AssemblePromptForChatResult & {
  /**
   * AI SDK tools the strategy wants the executor to pass to streamText()/generateText().
   * RP leaves this undefined (no tool-calling); Co-Author supplies its editor tool set.
   * Tools propose edits — they never write to canonical storage (user-mediated Apply is the sole write path).
   */
  tools?: ToolSet;
  /** Max multi-step tool-calling rounds per generation. Only meaningful when `tools` is set. */
  maxSteps?: number;
  /** Emitted per turn in coauthor mode for UI badging (CS-28). */
  coauthorModuleId?: string;
  coauthorSkillId?: string | null;
};

/**
 * Strategy interface for chat mode behavior.
 * Implementations decide how prompts are assembled and what happens after responses.
 */
export interface ChatModeStrategy {
  /** Which mode this strategy handles. */
  readonly mode: ChatMode;

  /**
   * Resolve which provider profile and model to use for this chat.
   * Default: use the profile/model passed by the caller.
   * Override: Group mode may select a different provider per character.
   */
  resolveProvider(input: {
    chatId: string;
    profile: StoredProviderProfileRecord;
    model: string;
  }): Promise<{ profile: StoredProviderProfileRecord; model: string }>;

  /**
   * Assemble the prompt for a turn. This is the load-bearing mode seam: each
   * mode builds its own prompt here. RP delegates to the existing
   * `assembleForChat` unchanged (RP behavior literally does not move);
   * co-author builds an editor prompt over the serialized card. Returning the
   * standard assembled-prompt shape means streaming / abort / reasoning /
   * `drainStream` all work for every mode with no mode-specific branches in
   * the executor.
   */
  assemble(input: ChatModeAssembleInput): Promise<ChatModeAssembleResult>;

  /**
   * Called after an assistant message is appended to the chat.
   * Use for background work (auto-summary, objective checks, etc.)
   * that should run in parallel with the user's next action.
   */
  onMessageAppended(input: {
    chatId: string;
    messageId: string;
    events: EventBus;
  }): Promise<void>;
}

// ────────────────────────────────────────────────────────────────────────────
// RP Mode Strategy — current default behavior
// ────────────────────────────────────────────────────────────────────────────

export interface SummaryCapableChatMode extends ChatModeStrategy {
  /** Measure the cost at this mode's compaction boundary without a payload. */
  estimateSummaryInputTokens(input: ChatModeAssembleInput): Promise<number>;
}

/**
 * RP mode strategy. Pass-through for provider resolution.
 * Post-append hook is handled by EventBus subscribers (auto-summary, etc.)
 * so this strategy is intentionally minimal.
 */
export class RpModeStrategy implements SummaryCapableChatMode {
  readonly mode: ChatMode = "rp";

  async resolveProvider(input: {
    chatId: string;
    profile: StoredProviderProfileRecord;
    model: string;
  }): Promise<{ profile: StoredProviderProfileRecord; model: string }> {
    // RP mode: use whatever profile/model the caller selected
    return input;
  }

  async assemble(input: ChatModeAssembleInput): Promise<ChatModeAssembleResult> {
    // RP assembles through the existing pipeline, unchanged. The promptService
    // is pulled off the input and the rest is exactly AssemblePromptForChatInput.
    const { promptService, ...chatInput } = input;
    return promptService.assembleForChat(chatInput);
  }

  estimateSummaryInputTokens(input: ChatModeAssembleInput): Promise<number> {
    return input.promptService.estimateSummaryInputTokens(input);
  }

  async onMessageAppended(_input: {
    chatId: string;
    messageId: string;
    events: EventBus;
  }): Promise<void> {
    // RP mode: no additional post-append work beyond EventBus subscribers
    // (auto-summary is subscribed via events.on("message.appended") in server)
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Co-Author Mode Strategy (stub)
// ────────────────────────────────────────────────────────────────────────────
// Registered now so per-chat resolution (CA-3) is wired end-to-end before the
// real editor assembly lands in CA-5. assemble throws NOT_IMPLEMENTED until
// then; resolveProvider / onMessageAppended mirror RP (co-author reuses the
// universal chat pipeline, only the assembled prompt differs).

export class CoauthorModeStrategy implements SummaryCapableChatMode {
  readonly mode: ChatMode = "coauthor";

  async resolveProvider(input: {
    chatId: string;
    profile: StoredProviderProfileRecord;
    model: string;
  }): Promise<{ profile: StoredProviderProfileRecord; model: string }> {
    return input;
  }

  async assemble(input: ChatModeAssembleInput): Promise<ChatModeAssembleResult> {
    return assembleCoauthorPrompt(input);
  }

  estimateSummaryInputTokens(input: ChatModeAssembleInput): Promise<number> {
    return estimateCoauthorSummaryInputTokens(input);
  }

  async onMessageAppended(_input: {
    chatId: string;
    messageId: string;
    events: EventBus;
  }): Promise<void> {
    // Co-author has no post-append background work.
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Strategy factory
// ────────────────────────────────────────────────────────────────────────────

const strategies = new Map<ChatMode, () => SummaryCapableChatMode>([
  ["rp", () => new RpModeStrategy()],
  ["coauthor", () => new CoauthorModeStrategy()],
]);

/**
 * Get the strategy for a given chat mode.
 * Throws if the mode is not supported.
 */
export function getChatModeStrategy(mode: ChatMode): SummaryCapableChatMode {
  const factory = strategies.get(mode);
  if (!factory) throw new Error(`Unsupported chat mode: ${mode}`);
  return factory();
}
