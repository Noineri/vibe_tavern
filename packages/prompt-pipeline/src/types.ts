import type { DiceRollSnapshot, ExperienceReportSnapshot, GenerationFormat, MessageStoryCardSnapshot, PromptLayerPosition, PronounForms, RegexPreset } from "@vibe-tavern/domain";
import type { MacroVariableScope } from "./macro-variable-scope.js";

export type { PromptLayerPosition };

/**
 * AI assistant operating modes.
 *
 * Each mode determines the system prompt, user message format, output parsing,
 * and which context layers are available.
 */
export type AiAssistantMode = "lore_entry" | "lore_keys" | "chat_impersonate" | "md_import" | "vision_describe" | "scene_schema" | "scene_rules" | "message_edit" | "message_merge" | "message_tts_annotate" | "regex" | "skill";

export interface PromptLayer {
  id: string;
  sourceType: string;
  sourceId: string;
  /** Human-readable label for the trace UI (e.g. lore entry keyword, "System Prompt"). */
  sourceName: string;
  position: PromptLayerPosition;
  priority: number;
  enabled: boolean;
  reason: string;
  tokenCount: number;
  text: string;
  /**
   * For `in_chat` layers: number of messages from the end of the history
   * where this layer should be inserted.
   * Undefined = treat as a block placed before the history.
   */
  injectionDepth?: number;
  /**
   * Sub-position for finer ordering within the same position group.
   * Lower = earlier in the prompt. Used for ST WI Anchor compatibility
   * (e.g. after_char=10, top_an=15, author_note=20, bottom_an=25, before_examples=30).
   * Layers without subPosition sort after those with it (by priority).
   */
  subPosition?: number;
  /**
   * Stable insertion order within the same position/sub-position bucket.
   * Used for SillyTavern World Info entries where per-entry insertion_order
   * must decide final prompt order independently of lorebook/link order.
   */
  insertionOrder?: number;
  /**
   * Message role for in_chat layers inserted into history.
   * Defaults to "system" if not specified.
   */
  role?: "system" | "user" | "assistant";
}

export interface RecentMessage {
  id: string;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** File attachments on this message. Currently only user messages have these. */
  attachments?: import("@vibe-tavern/domain").Attachment[];
  /** Bound immutable Dice result snapshots for this message (Wave B5 prompt
   *  projection). Present on user messages carrying bound rolls; absent
   *  otherwise. The pipeline formats these into a compact model-only block
   *  appended once to the message's effective content — it never executes
   *  Dice scripts or rolls. These are already-bound snapshots: assembly is
   *  read-only over them. */
  diceRolls?: DiceRollSnapshot[];
  /** Bound immutable experience report snapshots for this message (IR-52 prompt
   *  projection). Present on user messages carrying a frozen public report;
   *  absent otherwise. The pipeline formats these into a delimited
   *  authoritative block appended once to the message's effective content — it
   *  never executes experience scripts, never projects state, and never reads
   *  hidden checkpoints. Already-bound snapshots: assembly is read-only. */
  experienceReports?: ExperienceReportSnapshot[];
  /** Bound immutable Story Deck card snapshots for this message (Wave 5, DK-21a).
   *  Present on user messages carrying staged event and/or Tarot cards at send
   *  time. Only the TRAILING user message in the prompt window emits the
   *  dedicated `story_cards` layer (skipped on `summary: true`, never leaks to
   *  subsequent turns). */
  storyCards?: MessageStoryCardSnapshot[];
}

export interface PromptAssemblyContext {
  /** Optional scope created by the service to bridge lore activation and assembly. */
  macroVariableScope?: MacroVariableScope;
  identity: {
    chatId: string;
  };
  character: {
    id: string;
    name: string;
    description: string;
    scenario?: string | null;
    systemPrompt?: string | null;
    personality?: string | null;
    mesExample?: string | null;
    /** Controls when mes_example is included: "always" = every turn, "once" = first turn only, "depth" = inject at N messages from end. Defaults to "always". */
    mesExampleMode?: "always" | "once" | "depth" | "disabled" | null;
    /** When mesExampleMode is "depth": how many messages from end of history to inject. Defaults to 4. */
    mesExampleDepth?: number | null;
    postHistoryInstructions?: string | null;
    /** Character depth prompt — injected at a specific depth in chat. */
    depthPrompt?: string | null;
    depthPromptDepth?: number | null;
    depthPromptRole?: "system" | "user" | "assistant" | null;
    // ─── Media injection (A7) ────────────────────────────────────────
    /** Vision-generated appearance description of the character's avatar.
     *  Injected as a text layer only when `includeAvatarInPrompt` is set. */
    avatarDescription?: string | null;
    /** Whether to inject `avatarDescription` into the prompt. */
    includeAvatarInPrompt?: boolean;
    /** Described gallery rows (caller pre-filters to rows with a non-empty
     *  `description` — undescribed rows are skipped before reaching here).
     *  Injected as one combined text layer when `includeGalleryInPrompt` is set. */
    gallery?: Array<{ caption: string; description: string }> | null;
    /** Whether to inject `gallery` descriptions into the prompt. */
    includeGalleryInPrompt?: boolean;
  };
  persona?: {
    id: string;
    name: string;
    description: string;
    pronouns?: string | null;
    /** Structured pronoun declensions (custom case only); presets resolve via PRESET_PRONOUN_FORMS. */
    pronounForms?: PronounForms | null;
    // ─── Media injection (A7) ────────────────────────────────────────
    /** Vision-generated appearance description of the persona's avatar.
     *  Injected as a text layer only when `includeAvatarInPrompt` is set. */
    avatarDescription?: string | null;
    /** Whether to inject `avatarDescription` into the prompt. */
    includeAvatarInPrompt?: boolean;
  } | null;
  preset?: {
    id: string;
    name?: string;
    text: string;
    jailbreak?: string | null;
    summary?: string | null;
    tools?: string | null;
    prefill?: string | null;
    /** Author's note — a short blurb injected into the chat history at a specified depth. */
    authorsNote?: string | null;
    /** Main prompt from the user-selected default preset. */
    defaultSystemPrompt?: string | null;
    /** Author's note from the user-selected default preset. */
    defaultAuthorsNote?: string | null;
    /** How many messages from the end of history to insert the author's note at. Defaults to 4. */
    authorsNoteDepth?: number | null;
    /** Where to place the author's note: in_prompt (system block), in_chat (at depth), or after_chat (depth=0). Defaults to in_chat. */
    authorsNotePosition?: "in_prompt" | "in_chat" | "after_chat" | null;
    /** Chat-completion role for Author's Note. Defaults to system, matching SillyTavern. */
    authorsNoteRole?: "system" | "user" | "assistant" | null;
    /** NSFW / jailbreak-adjacent prompt block (ST identifier: nsfw). Placed after worldInfoAfter, before chatHistory by default. */
    nsfw?: string | null;
    /** Enhance Definitions prompt (ST identifier: enhanceDefinitions). Disabled by default in ST. Placed after scenario, before nsfw. */
    enhanceDefinitions?: string | null;
    /** Whether this preset is in advanced (canvas-driven) mode. `false`/`undefined` = simple mode (4 preset fields, no custom injections, `DEFAULT_PROMPT_ORDER` ordering). Mirrors `PromptPresetDto.advancedMode`. */
    advancedMode?: boolean | null;
    /** ST-parity final-payload transform: merge adjacent same-role text messages. */
    mergeConsecutiveRoles?: boolean | null;
    /** Custom injection blocks (advanced mode only — ignored when `advancedMode` is falsy). Content-only — positional state (zone/depth/order/enabled) lives on the matching `promptOrder` entry. */
    customInjections?: Array<{
      identifier?: string;
      name: string;
      content: string;
      role: string;
    }>;
    promptOrder?: Array<{ identifier: string; enabled: boolean; order?: number; kind?: "built_in" | "custom"; zone?: "before_chat" | "in_chat" | "after_chat"; depth?: number | null }>;
    /** Generation format (LOCAL_SUPPORT_PLAN LS-3a): the TC string-shape glue.
     *  Passed through untouched (no macros apply — sequences are template
     *  syntax, not prose). Absent = auto. */
    generationFormat?: GenerationFormat;
  } | null;
  /** AI assistant context. Only used when mode is "ai_assistant". */
  aiAssistant?: {
    /** Which assistant mode is active — determines system prompt, output format, etc. */
    mode: AiAssistantMode;
    /** Layer IDs the user toggled on (subset of available layers for this mode). */
    enabledLayers: string[];
    /** Current field content being edited/refined (auto-attached, not toggleable). */
    existingContent?: string;
    /** User's instruction / prompt text. */
    instruction: string;
    /** Resolved system prompt (after fallback chain: preset override → default .md). */
    systemPrompt: string;
  };
  /** Activated lore outlets for {{outlet::name}} macros. */
  outletEntries?: Record<string, string>;
  lore?: Array<{
    id: string;
    title: string;
    content: string;
    /** True when StaticPromptResolver already applied the full macro engine. */
    macrosResolved?: boolean;
    priority: number;
    position?: string;
    /** Injection depth for at_depth position. Defaults to 4. */
    depth?: number;
    /** Message role (system, user, assistant). Defaults to system. */
    role?: string;
    /** User-defined display order within the same lorebook. Lower = earlier. */
    sortOrder?: number;
    /** Resolver-derived ST source-block order for final prompt insertion. */
    insertionOrder?: number;
  }>;
  memory?: {
    summary?: Array<{
      id: string;
      kind: string;
      summary: string;
    }>;
    retrieval?: Array<{
      id: string;
      sourceType: string;
      content: string;
      score: number;
    }>;
  };
  chat: {
    recentMessages: RecentMessage[];
    /** Human-readable duration since the prior user message, computed by the service. */
    idleDuration?: string | null;
    /** Messages injected by scripts via context.chat.injectMessage() */
    scriptInjections?: Array<{ content: string; role: 'system' | 'user' | 'assistant' }>;
    /** Per-chat dynamic prompt — content edited via the advanced prompt canvas
     *  `chatDynamicPrompt` slot. Position/role/depth controlled by the preset's
     *  `PromptOrderEntry`. */
    dynamicPrompt?: string | null;
  };
  instructions?: {
    toolInstructions?: string | null;
  };
  /** Director message tools (DMT-12): the one-shot instruction for a SINGLE
   *  RP regeneration (request_message_swipe Allow) — the user-approved literal
   *  text. Assembled as a budgeted `user` `in_chat` layer at depth 1 so it is
   *  accounted by the compaction planner, visible in the stored layer trace,
   *  and placed by the ordinary depth rule; no wrapper label is added around
   *  the text. REQUEST-LOCAL by construction: this is an assembly INPUT, not
   *  chat state — it is never persisted, never inherited by a later assembly,
   *  and every other generation (later turns, manual swipes, summaries) simply
   *  omits it. Distinct from `chat.scriptInjections` (script-owned), preset
   *  injections (canvas slots) and history (persisted messages).
   *  Null/undefined/blank = no layer; the output is unchanged. */
  requestInstruction?: string | null;
  /** Resolved editable instructions for message-bound Story Deck cards (from
   *  the active service prompt profile or default assets). Absent/blank falls
   *  back to canonical defaults from `@vibe-tavern/domain`; fixed headers and
   *  card data lines stay non-editable in `story-cards-format.ts`. */
  storyCardsPrompts?: {
    eventInstruction?: string;
    tarotInstruction?: string;
  };
  /** Insights — Objective Tracker: the active task injected as an `in_chat` layer (priority 180). `null`/undefined = objective off or no active task. */
  objectiveTask?: { description: string; injectPrompt: string; injectionDepth: number } | null;
  /** Insights — Objective Tracker (OGM, goals mode): the enduring long-term goal injected as an `in_chat` layer (priority 178), just above the active short-term objective. `null`/undefined = goals mode off, no long-term goal, or the goal is completed/abandoned (completed goals are not injected). */
  objectiveLongTerm?: { description: string; injectPrompt: string; injectionDepth: number } | null;
  /** Insights — Scene Tracker: the last N validated scene states injected as an `in_chat` layer (priority 175). `entries` are oldest→newest; `format` is injection-only serialization (generation output stays strict JSON); `injectionDepth` mirrors the authorsNote / objectiveTask depth pattern; `injectPrompt` is the user's optional framing override ("" = default `[Scene state]` label). `null`/undefined = tracker off or no valid scene yet. */
  sceneState?: {
    entries: ReadonlyArray<Readonly<Record<string, unknown>>>;
    format: "json" | "xml";
    injectionDepth: number;
    injectPrompt: string;
  } | null;
  /** SUMMARY_PRIOR_CONTEXT_PLAN (SPC-2): preceding chat-summaries (the
   *  `summarizedFrom < from` chain, token-capped, oldest→newest) fed into the
   *  summary prompt as read-only continuity context. Absent / empty = no layer.
   *  The pipeline renders a single `prior_summaries_context` layer (in_prompt)
   *  ONLY under `config.summary` with non-empty priors — never on a chat turn.
   *  Loading + token-capping happens in `services/api`; this field is the pure
   *  hand-off from the lifecycle method. Read-only framing: the model must fold
   *  prior implications into a coherent continuation, NOT repeat or re-summarize
   *  the block (compounding drift guard lives in the default summary prompt). */
  priorSummaries?: Array<{ id: string; label?: string; content: string }>;
  /** Active regex presets for this chat (RX-13): the server resolves the full
   *  3-source union (global + character-bound + preset-bound, RX-4) and hands
   *  it here unfiltered by mode — the MODE filter is the pipeline's job and is
   *  authoritative: only prompt-affecting apply-targets (ST `promptOnly`, i.e.
   *  "prompt" and "display+prompt") transform history content during assembly;
   *  persist presets already applied at generation time (RX-5/8), display-only
   *  presets belong to the client render seam. Absent/empty = no transform. */
  regexPresets?: RegexPreset[];
  config?: {
    contextBudget?: number | null;
    /** Tokens reserved for the model's response. Subtracted from contextBudget during compaction. */
    responseReserve?: number;
    model?: string;
    /** Internal summary-strategy visibility selector. */
    summary?: boolean;
  };
}

export interface PromptAssemblyResult {
  layers: PromptLayer[];
  totalTokenEstimate: number;
  activatedLoreEntries: string[];
  usedMemoryBlocks: string[];
  /** Layers that were discarded during assembly (e.g. empty lore or memory content). */
  droppedLayers: Array<{
    id: string;
    reason: string;
  }>;
  finalPayload: Record<string, unknown>;
  /** Assistant prefill text, passed through from preset for executor use. */
  prefill?: string | null;
  /** Generation format of the preset assembly (LOCAL_SUPPORT_PLAN LS-3b) —
   *  exported like `prefill` so the orchestrator can thread it to the TC
   *  completion seam. Null/absent = auto (or no preset resolved). */
  completionFormat?: GenerationFormat | null;
  /** Human-readable compaction summary for the trace UI. Not sent to the model. */
  compactionSummary?: string | null;
}
