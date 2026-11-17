import type {
  CharacterId,
  CharacterVersionId,
  ChatBranchId,
  ChatId,
  ChatSummaryId,
  DiceRollId,
  ExperienceAttachmentId,
  ExperienceContextBundleId,
  ExperienceEffectId,
  ExperienceSessionId,
  ExperienceStepId,
  ExperienceVisualId,
  LoreEntryId,
  LorebookId,
  MessageId,
  MessageVariantId,
  PersonaId,
  PromptPresetId,
  PromptTraceId,
  RegexPresetId,
  RegexProfileId,
  RetrievedMemoryHitId,
  ScriptId,
  SttProfileId,
  ImageGenProfileId,
  SummaryMemorySnapshotId,
  ToolProfileId,
  TtsProfileId,
} from "./ids.js";

import type { ImagePromptFamilyId } from "./image-prompt-families.js";
import type { ImageGenWorkflowFamilyId } from "./imagegen-workflow-families.js";

import type {
  CardFormat,
  LoreScopeType,
  ChatStatus,
  ChatMode,
  MessageRole,
  AuthorType,
  MessageState,
  SummaryKind,
  ChatSummarySource,
  ToolProfileMode,
  LoreLogic,
  LoreEntryRole,
  LoreMatchSource,
  LoreEntryPosition,
  PromptLayerPosition,
  ObjectiveTaskStatus,
  ObjectiveMode,
  OBJECTIVE_MODE,
} from "./platform-constants.js";

import type {
  SceneAutoMode,
  ScenePromptFormat,
  SceneTrackerDsl,
} from "./scene-tracker-constants.js";
import type {
  ScriptKind,
  DiceMode,
  DiceActorType,
  DiceResolution,
  DiceFinalizationPolicy,
  DiceFaceShape,
} from "./platform-constants.js";
import type {
  ExperienceCapability,
  ExperienceContextMode,
  ExperienceController,
  ExperienceEffectKind,
  ExperienceEffectStatus,
  ExperienceEventVisibility,
  ExperienceSessionStatus,
  ExperienceViewerKind,
} from "./platform-constants.js";

export type Timestamp = string;

export {
  CardFormat,
  LoreScopeType,
  ChatStatus,
  MessageRole,
  AuthorType,
  MessageState,
  SummaryKind,
  ChatSummarySource,
  ToolProfileMode,
  LoreLogic,
  LoreEntryRole,
  LoreMatchSource,
  LoreEntryPosition,
  PromptLayerPosition,
};

/**
 * Core character entity.
 *
 * `characterBook` is a `Record` because its internal structure depends on the
 * card format (ST v2, ST v3, etc.).
 * `status` tracks the lifecycle: `active`, `draft`, or `archived`.
 */
export interface Character {
  id: CharacterId;
  slug: string;
  name: string;
  description: string;
  personalitySummary: string | null;
  defaultScenario: string | null;
  firstMessage: string | null;
  mesExample: string | null;
  mesExampleMode: string;
  mesExampleDepth: number;
  alternateGreetings: string[];
  postHistoryInstructions: string | null;
  creatorNotes: string | null;
  characterBook: Record<string, unknown> | null;
  depthPrompt: string | null;
  depthPromptDepth: number | null;
  depthPromptRole: string | null;
  extensions: Record<string, unknown>;
  systemPrompt: string | null;
  tags: string[];
  avatarAssetId: string | null;
  avatarFullAssetId: string | null;
  avatarCropJson: string | null;
  /** Extension of the folder-resident *thumbnail* (crop) avatar at data/characters/{id}/avatar.{avatarExt}. Null = legacy flat avatar (avatarAssetId) or none. Backed by the CFS migration (C1+). */
  avatarExt: string | null;
  /** Extension of the folder-resident *full* (uncropped) avatar at data/characters/{id}/avatar-full.{avatarFullExt}. Null = no separate full (the thumbnail avatar is itself uncropped, or none). Backed by the avatar-full folder migration. */
  avatarFullExt: string | null;
  /** Gallery row id the avatar was last set from (setAvatarFromGallery). Null when the avatar came from a direct upload or was never set from a gallery image. Used by the next avatar switch to skip salvage when the prior avatar's bytes already live in the gallery under this id (prevents gallery duplication). */
  avatarSourceAssetId: string | null;
  /** When true, the character's described gallery images are injected as a text prompt layer. */
  includeGalleryInPrompt: boolean;
  /** When true, the avatar appearance description is injected as a text prompt layer. */
  includeAvatarInPrompt: boolean;
  /** Vision-generated or user-edited avatar appearance description. Null = not described. */
  avatarDescription: string | null;
  status: "active" | "draft" | "archived";
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * A branchable character version (VTF Phase 3 folder-snapshot model).
 *
 * Content lives in FILES under data/characters/{id}/versions/{versionId}/ — this
 * row is META ONLY (no content columns, no definition blob). The active
 * version's content is swapped into the character folder root and read via
 * CharacterStore.getById(). See plans/VIBE_TAVERN_FORMAT.md (Phase 3).
 */
export interface CharacterVersion {
  id: CharacterVersionId;
  characterId: CharacterId;
  title: string;
  isActive: boolean;
  createdAt: Timestamp;
}

/** Structured pronoun declensions. Populated only for the custom pronoun case;
 * preset pronouns resolve via a lookup table at prompt time (see pronoun-forms.ts in the pipeline package). */
export interface PronounForms {
  subjective: string;
  objective: string;
  /** Possessive determiner (his/her/their/its) — {{poss}}. */
  possessive: string;
  /** Possessive pronoun (his/hers/theirs/its) — {{poss_p}}. */
  possessivePronoun: string;
  reflexive: string;
}

export interface Persona {
  id: PersonaId;
  name: string;
  description: string;
  pronouns: string | null;
  /** Structured pronoun declensions (custom case only); null for presets and unset. */
  pronounForms: PronounForms | null;
  avatarAssetId: string | null;
  avatarFullAssetId: string | null;
  avatarCropJson: string | null;
  /** Extension of the folder-resident *thumbnail* (crop) avatar at data/personas/{id}/avatar.{avatarExt}. Null = legacy flat avatar (avatarAssetId) or none. Backed by the CFS migration (C1+). */
  avatarExt: string | null;
  /** Extension of the folder-resident *full* (uncropped) avatar at data/personas/{id}/avatar-full.{avatarFullExt}. Null = no separate full (the thumbnail avatar is itself uncropped, or none). Backed by the avatar-full folder migration. */
  avatarFullExt: string | null;
  /** When true, the persona avatar appearance description is injected as a text prompt layer. */
  includeAvatarInPrompt: boolean;
  /** Vision-generated or user-edited avatar appearance description. Null = not described. */
  avatarDescription: string | null;
  defaultForNewChats: boolean;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * SillyTavern-parity defaults for a newly authored lorebook (scan depth, token
 * budget, recursive scanning off). Single source of truth consumed by BOTH the
 * co-author draft engine (services/api) and the Apply transaction (db) — import
 * from `@vibe-tavern/domain` rather than re-literalizing 10 / 1000 / false.
 */
export const LOREBOOK_DEFAULTS = {
  scanDepth: 10,
  tokenBudget: 1000,
  tokenBudgetCap: 0,
  recursiveScanning: false,
} as const;

export interface Lorebook {
  id: LorebookId;
  name: string;
  description: string;
  scopeType: LoreScopeType;
  scanDepth: number;
  tokenBudget: number;
  /** Null = fixed token-budget mode (use tokenBudget). 0-100 = percent of model context. See lorebook-st-parity-audit.md §1.4. */
  tokenBudgetPercent: number | null;
  /** Absolute ceiling for percent mode (ST's world_info_budget_cap, scoped to the book). 0 = no cap; applies only when tokenBudgetPercent is set. Fixed mode is already absolute. */
  tokenBudgetCap: number;
  recursiveScanning: boolean;
  /** Book-level default for entry.useGroupScoring (ST's global switch, scoped to the book). Effective flag: entry.useGroupScoring ?? book.useGroupScoring. See LOREBOOK_GROUP_SCORING_PARITY_REPORT. */
  useGroupScoring: boolean;
  /** Book-level default for entry.caseSensitive when the entry is set to Inherit (ST resolves per-entry null against its global world-info setting; VT scopes that default to the book). Effective flag: entry.caseSensitive ?? book.caseSensitive. */
  caseSensitive: boolean;
  /** Book-level default for entry.matchWholeWords when the entry is set to Inherit — see caseSensitive above. */
  matchWholeWords: boolean;
  maxRecursionSteps: number;
  includeNames: boolean;
  minActivations: number;
  minActivationsDepthMax: number;
  overflowAlert: boolean;
  characterStrategy: number;
  sortOrder: number;
  enabled: boolean;
  characterId: string | null;
  personaId: string | null;
  chatId: string | null;
  extensions: Record<string, unknown>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * One element of a lorebook entry's `characterFilter`.
 *
 * `id` is a stable `CharacterId` when the filter is bound to a known character
 * (survives renames), or `null` for a *ghost* — a name-only reference (legacy
 * `string[]` data, or a name imported from a SillyTavern card whose character
 * isn't in this database). Ghosts match the activation engine by name only
 * (see `lore-activation-engine.ts`); binding a ghost to a real character in
 * the UI upgrades it to an id-bound entry.
 */
export interface CharacterFilterEntry {
	id: string | null;
	name: string;
}

/**
 * A single lorebook entry.
 *
 * `keys` are activation triggers; `secondaryKeys` provide additional conditions
 * combined via `logic`.
 * `stickyWindow` and `cooldownWindow` control time-based activation
 * behaviour (Phase 2). `minChatMessages` is an absolute chat-length gate
 * (ST parity, the old VT-only `delayWindow` mechanic was removed —
 * LOREBOOK_ST_PARITY_RESWEEP_2026-09, owner ruling 2026-09-24).
 */
export interface LoreEntry {
  id: LoreEntryId;
  lorebookId: LorebookId;
  title: string;
  content: string;
  keys: string[];
  secondaryKeys: string[];
  logic: LoreLogic;
  position: LoreEntryPosition;
  depth: number;
  priority: number;
  // Time windows
  stickyWindow: number;
  cooldownWindow: number;
  /** Absolute chat-length gate (ST `delay`): while the current message count
   * is below this value the entry is fully suppressed — constants, sticky
   * windows and @@activate decorators included, exactly ST's `isDelay`
   * continue (world-info.js #checkDelayEffect). 0 = off. */
  minChatMessages: number;
  // Extended ST fields
  constant: boolean;
  probability: number;
  ignoreBudget: boolean;
  role: LoreEntryRole;
  // Inclusion group
  groupName: string;
  groupWeight: number;
  prioritizeInclusion: boolean;
  /** Tri-state (ST parity): null = inherit the book-level useGroupScoring default, true/false = explicit per-entry override. See LOREBOOK_GROUP_SCORING_PARITY_REPORT. */
  useGroupScoring: boolean | null;
  // Recursion
  excludeRecursion: boolean;
  preventRecursion: boolean;
  delayUntilRecursion: boolean;
  recursionLevel: number;
  scanDepthOverride: number | null;
  // Matching
  /** Tri-state (ST parity): null = inherit the book-level caseSensitive default, true/false = explicit per-entry override. */
  caseSensitive: boolean | null;
  /** Tri-state (ST parity): null = inherit the book-level matchWholeWords default, true/false = explicit per-entry override. */
  matchWholeWords: boolean | null;
  /** Plain keys that use the opt-in Russian case-forms compiler. Stored in entry metadata so the visible key arrays remain clean. */
  caseFormsKeys?: string[];
  characterFilter: CharacterFilterEntry[];
  characterFilterExclude: boolean;
  matchSources: LoreMatchSource[];
  // Meta
  enabled: boolean;
  sortOrder: number;
  automationId: string;
  metadata: Record<string, unknown>;
}

/**
 * Why a lorebook entry activated on a given turn. Discriminated union so the
 * trace UI can render each case distinctly. Surfaced in the prompt trace via
 * `ActivatedLoreDetail` (reports/lorebook-trace-conditions.md).
 *
 * Scope is ACTIVATED entries only (per noineri 2026-06-21). Skip reasons
 * (cooldown / no-key-match / character-filter / probability-failed / ...) are
 * computed inside the engine for `console.debug` but deliberately NOT
 * surfaced here — they would bloat every trace row.
 */
export type LoreActivationReason =
  /** `constant: true` entry — always active (step 4 in the engine). */
  | { kind: "constant" }
  /** Previously activated, still inside its `stickyWindow` (step 5). */
  | { kind: "sticky"; turnsSinceActivation: number; window: number }
  /** LEGACY — the `delayWindow` mechanic was removed (resweep step 1,
   * 2026-09-29); the engine no longer produces this reason. Kept in the union
   * so prompt traces persisted before the removal still render in the trace UI. */
  | { kind: "delay_fulfilled" }
  /** `@@activate` decorator forced activation without a key match (step 8/12). */
  | { kind: "decorator" }
  /** A primary key matched the scan text (step 12). */
  | { kind: "key_match"; matchedKeys: string[]; matchCount: number; scanState: "normal" | "recursion" };

/**
 * Per-entry activation detail persisted on the prompt trace and rendered in
 * the trace UI. `id` matches the LoreEntryId in `activatedLoreEntries`.
 */
export interface ActivatedLoreDetail {
  id: string;
  title: string;
  reason: LoreActivationReason;
}

/**
 * A `LoreEntry` annotated with the live activation result — what
 * `listActiveLoreEntries` returns up the assembly pipeline. The extra fields
 * carry the structured activation reason (for the prompt trace) alongside the
 * already-computed key-match details. Consumers that only need the base
 * `LoreEntry` shape (pipeline layers, script sandbox) ignore the extras.
 */
export type ActiveLoreEntry = LoreEntry & {
  activationReason: LoreActivationReason;
  matchedKeys: string[];
  matchCount: number;
  /** Resolved ST source-block order for final prompt insertion. */
  insertionOrder: number;
};

/** P21 (overflowAlert): a lorebook whose token budget overflowed during a
 *  resolve. `dropped` = entries removed by the N5 latch; `alert` = the book's
 *  overflowAlert setting at resolve time (the live-turn finish event filters
 *  on it server-side; the trace keeps the full list). */
export interface OverflowedLorebook {
  lorebookId: string;
  name: string;
  dropped: number;
  alert: boolean;
}

/** Result of PromptAssemblyResolver.listActiveLoreEntries (P21 widened the
 *  plain ActiveLoreEntry[] return with the per-book overflow report). */
export interface ActiveLoreEntriesResult {
  entries: ActiveLoreEntry[];
  overflowedLorebooks: OverflowedLorebook[];
  /** Activated ST outlet entries, grouped by their outlet name and joined with
   * a newline like ST's CUSTOM_WI_OUTLET extension prompts. They are excluded
   * from the normal lore stream and are available to {{outlet::name}}. */
  outletEntries: Record<string, string>;
}

export interface Script {
  id: ScriptId;
  name: string;
  description: string;
  code: string;
  /** Runtime contract of this script (`prompt` or `dice`). Defaults to `prompt`
   *  for every legacy row/import/request so existing prompt scripts are
   *  unchanged. Prompt assembly loads only prompt scripts; Dice actions load
   *  only dice scripts — the two runtimes are isolated by kind (Wave B1). */
  scriptKind: ScriptKind;
  enabled: boolean;
  scopeType: LoreScopeType;
  sortOrder: number;
  characterId: string | null;
  personaId: string | null;
  chatId: string | null;
  extensions: Record<string, unknown>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// ─── Regex presets (REGEX_EXTENSION_PLAN, RX-1) ────────────────────────
//
// Named SillyTavern-parity find/replace scripts (ST `RegexScriptData`). The
// engine that runs them lives in `packages/prompt-pipeline` (pure); the store
// and the chat-context resolver live in `packages/db`. Binding targets are
// characters and prompt presets only (persona excluded by design) via the
// `regexLinks` junction — the third instance of the lorebook/script link
// pattern.

/** ST regex placement codes, preserved numerically for card/preset import
 *  parity. `SlashCommand` is reserved: VT has no slash-command surface today
 *  (REGEX_EXTENSION_PLAN constraint). */
export const REGEX_PLACEMENT = {
  UserInput: 1,
  AiOutput: 2,
  SlashCommand: 3,
  WorldInfo: 5,
  Reasoning: 6,
} as const;
export type RegexPlacement = (typeof REGEX_PLACEMENT)[keyof typeof REGEX_PLACEMENT];

/** How macros are substituted into the find pattern (ST `substituteRegex`). */
export const REGEX_SUBSTITUTE = {
  None: 0,
  Raw: 1,
  Escaped: 2,
} as const;
export type RegexSubstituteMode = (typeof REGEX_SUBSTITUTE)[keyof typeof REGEX_SUBSTITUTE];

/** Binding targets for a regex preset — character and prompt preset only
 *  (same vocabulary the `lorebookLinks`/`scriptLinks` junctions use). */
export const REGEX_TARGET_TYPE = {
  Character: "character",
  Preset: "preset",
} as const;
export type RegexTargetType = (typeof REGEX_TARGET_TYPE)[keyof typeof REGEX_TARGET_TYPE];

/**
 * One named SillyTavern-parity regex script (ST `RegexScriptData`).
 *
 * `markdownOnly` / `promptOnly` are ST's ephemerality flags; their four
 * combinations are the apply-target modes (see {@link RegexApplyTarget}):
 * default = persist into the message, `markdownOnly` = display-only,
 * `promptOnly` = prompt-only, both = display+prompt without ever writing the
 * stored message.
 *
 * `placement` lists the hooks the preset runs at (see {@link REGEX_PLACEMENT}).
 * Depth targeting follows ST: depth 0 is the last message, counting backward;
 * `null` min/max means unlimited.
 */
export interface RegexPreset {
  id: RegexPresetId;
  name: string;
  /** Find pattern in ST's `/pattern/flags` notation. */
  findRegex: string;
  /** Replacement; supports `{{match}}`, `$1`.. capture groups and `$<name>`. */
  replaceString: string;
  /** Substrings stripped from each match before replacement (ST "Trim Out"). */
  trimStrings: string[];
  substituteRegex: RegexSubstituteMode;
  disabled: boolean;
  markdownOnly: boolean;
  promptOnly: boolean;
  runOnEdit: boolean;
  minDepth: number | null;
  maxDepth: number | null;
  placement: RegexPlacement[];
  /** Applies to every chat regardless of bindings (like global lorebooks). */
  isGlobal: boolean;
  sortOrder: number;
  /** The profile this rule belongs to (R-13), or null for a standalone rule. */
  profileId: RegexProfileId | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * A regex profile (R-13) — an ordered bundle of regex rules with a single
 * binding + master enable switch (the lorebook analogy). A member rule fires
 * only if the profile is enabled AND bound (or global); the rule's own
 * `isGlobal`/`regexLinks` are inert while it is a member (preserved in the DB
 * and reactivated on detach). Persona is excluded as a binding target by
 * design — same vocabulary as `RegexPreset`.
 */
export interface RegexProfile {
  id: RegexProfileId;
  name: string;
  /** Master switch — when disabled, NO member rule fires. */
  disabled: boolean;
  /** Applies to every chat regardless of bindings (like global lorebooks). */
  isGlobal: boolean;
  /** Application order within the flat list (shared sort space with presets). */
  sortOrder: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** Many-to-many binding for a regex profile — the fourth instance of the
 *  lorebook/script junction pattern ({entityId, targetType, targetId}). */
export interface RegexProfileLink {
  regexProfileId: RegexProfileId;
  targetType: RegexTargetType;
  targetId: string;
}

/** Many-to-many binding mirroring `lorebookLinks`/`scriptLinks` — the third
 *  instance of that junction pattern ({entityId, targetType, targetId}). */
export interface RegexLink {
  regexPresetId: RegexPresetId;
  targetType: RegexTargetType;
  targetId: string;
}

/** UI-facing union of the four markdownOnly/promptOnly combinations. */
export type RegexApplyTarget = "persist" | "display" | "prompt" | "display_prompt";

/** Maps the ST ephemerality flags to the apply-target mode. */
export function regexApplyTargetOf(
  preset: Pick<RegexPreset, "markdownOnly" | "promptOnly">,
): RegexApplyTarget {
  if (preset.markdownOnly && preset.promptOnly) return "display_prompt";
  if (preset.markdownOnly) return "display";
  if (preset.promptOnly) return "prompt";
  return "persist";
}

/** Inverse of {@link regexApplyTargetOf}: maps an apply-target mode back to
 *  the ST ephemerality flags. */
export function applyTargetFlags(target: RegexApplyTarget): { markdownOnly: boolean; promptOnly: boolean } {
  switch (target) {
    case "persist":
      return { markdownOnly: false, promptOnly: false };
    case "display":
      return { markdownOnly: true, promptOnly: false };
    case "prompt":
      return { markdownOnly: false, promptOnly: true };
    case "display_prompt":
      return { markdownOnly: true, promptOnly: true };
  }
}

// ─── TTS profiles (TTS_PLAN TS-1) ──────────────────────────────────────────
//
// Named text-to-speech voices ("Kokoro — Sarah", "Gemini — Kore"), each pairing
// a backend with its config + selected voice. TTS config deliberately lives
// here, NOT on provider profiles — `providerProfiles` is LLM-generation-
// specific (TTS_DESIGN Resolution, locked). `config` is a loose record on
// purpose: per-backend shapes are owned by the backend registry's contracts
// (TS-2+); the domain entity only guarantees JSON round-tripping.

/** Backend discriminators for the v1 roster (TTS_DESIGN tier ladder). */
export const TTS_BACKEND = {
  /** Tier 0 — in-browser Kokoro via kokoro-js (Web Worker, no server). */
  Kokoro: "kokoro",
  /** Tier 3/1 — any OpenAI-compatible `/v1/audio/speech` endpoint (cloud or local server). */
  OpenAiCompatible: "openai-compatible",
  /** Tier 1 — native Gemini TTS (Interactions API). */
  Gemini: "gemini",
  /** Tier 2 — native ElevenLabs. */
  ElevenLabs: "elevenlabs",
  /** TPE-4 — native Cartesia (Sonic; first Wave A clone-capable provider). */
  Cartesia: "cartesia",
  /** TPE-5 — native Inworld (Realtime TTS; IVC cloning, steering tags). */
  Inworld: "inworld",
  /** TPE-6 — native LMNT (Blizzard; instant cloning, top_p/temperature tuning). */
  Lmnt: "lmnt",
  /** TPE-7 — native MiniMax (speech-2.8; two-step clone, interjection tags). */
  MiniMax: "minimax",
  /** TPE-9 — native Volcengine/Doubao (seed-tts; async seed-icl cloning). */
  Volcengine: "volcengine",
  /** TPE-10 — native Deepgram Aura (model==voice, live /v1/models catalog). */
  Deepgram: "deepgram",
  /** TPE-12 — native Azure Speech (region+key REST, live voices/list, SSML). */
  Azure: "azure",
  /** TPE-13 — native Amazon Polly (SigV4 REST, live DescribeVoices roster). */
  Polly: "polly",
  /** TPE-14 — native Google Cloud TTS (service-account JWT-bearer, live voices.list). */
  GoogleCloud: "google-cloud",
  /** TPE-15 — native xAI Grok Voice TTS (direct /v1/tts, live voice roster). */
  Xai: "xai",
  /** TPE-16 — native Mistral Voxtral Mini TTS (direct /v1/audio/speech, clone-capable). */
  Mistral: "mistral",
} as const;
export type TtsBackendSlug = (typeof TTS_BACKEND)[keyof typeof TTS_BACKEND];

/** Voice-map binding targets for a TTS profile — character and persona. The
 *  voice map answers "who speaks with which voice", so unlike the regex /
 *  lorebook junctions (character + prompt preset) it carries persona (the
 *  user's own voice) and has no preset target. */
export const TTS_TARGET_TYPE = {
  Character: "character",
  Persona: "persona",
} as const;
export type TtsTargetType = (typeof TTS_TARGET_TYPE)[keyof typeof TTS_TARGET_TYPE];

/** Voice-map binding mode (TTS_PLAN TS-9a-foundation). `voice` = the target
 *  speaks with the linked profile; `disabled` = the target is explicitly
 *  excluded from narration (the design's disable-per-character marker —
 *  expressed as a link row against the DEFAULT profile so the junction keeps
 *  its FK shape; the resolver treats any disabled-link-on-target as a skip
 *  regardless of profile). Additive to the TS-1 junction: rows written
 *  before this column default to `voice`. */
export const TTS_LINK_MODE = {
  Voice: "voice",
  Disabled: "disabled",
} as const;
export type TtsLinkMode = (typeof TTS_LINK_MODE)[keyof typeof TTS_LINK_MODE];

/** Backend-specific config bag (model, endpoint, sliders, ...). `unknown`
 *  values are correct at this type-erased boundary: the real shapes live in
 *  the per-backend zod contracts + backend registry (TS-2+). The SECRET
 *  apiKey lives in the typed `TtsProfile.apiKey` column (TE2-16) — it never
 *  travels inside this bag; store writes strip it defensively. */
export type TtsProfileConfig = Record<string, unknown>;

/** One named TTS voice profile. */
export interface TtsProfile {
  id: TtsProfileId;
  /** Human-readable profile name ("Kokoro — Sarah"). */
  name: string;
  /** Backend discriminator (see {@link TTS_BACKEND}). */
  backend: TtsBackendSlug;
  /** Backend-specific config bag, persisted as JSON — carries NO secret (the
   *  key lives in the typed {@link TtsProfile.apiKey} column; TE2-16). */
  config: TtsProfileConfig;
  /** Write-only API key for the backend — typed column (TE2-16), never
   *  serialized to the client; the wire record reports `hasStoredApiKey`
   *  instead. Empty string or null = no own key (local servers, or profiles
   *  that resolve their key from {@link TtsProfile.providerRef}). */
  apiKey: string | null;
  /** Optional `providerProfiles.id` link (TE2-16): when set and the profile
   *  has no own key, synthesis/test requests resolve key + baseUrl from the
   *  provider store SERVER-SIDE — the provider key never crosses the API
   *  boundary either. */
  providerRef: string | null;
  /** Selected voice id — backend-specific ("af_heart", "Kore", ElevenLabs
   *  voice_id, ...); empty until the user picks one (the editor gates
   *  "ready" / preview on it). */
  voiceId: string;
  /** Optional narrator voice id for dual-voice profiles — when non-null, quoted
   *  spans use `voiceId` and the rest uses this id; null = single-voice mode. */
  narratorVoiceId: string | null;
  /** Language hint (BCP-47-ish); English-first per owner decision. */
  lang: string;
  /** Deterministic order in the profile list. */
  sortOrder: number;
  /** The voice map's [Default Voice] — at most one profile at a time
   *  (store-maintained pointer; the fallback voice when no override binds). */
  isDefault: boolean;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** Many-to-many voice-map binding — which characters/personas speak with
 *  which profile. Junction-pattern instance with a persona-aware target
 *  vocabulary (see {@link TTS_TARGET_TYPE}). `mode` distinguishes a voice
 *  binding from an explicit narration-disable for the target. */
export interface TtsProfileLink {
  ttsProfileId: TtsProfileId;
  targetType: TtsTargetType;
  targetId: string;
  mode: TtsLinkMode;
}

// ─── TTS backend capabilities (TTS_PLAN TS-2) ───────────────────────────────
//
// Static capability flags per backend slug. The exhaustive Record means adding
// a TTS_BACKEND slug without flags fails typecheck — the same lock-step
// prevention property as the providers protocol registry.

export const TTS_TRANSPORT = {
  Inbrowser: "inbrowser",
  Local: "local",
  Cloud: "cloud",
} as const;
export type TtsTransport = (typeof TTS_TRANSPORT)[keyof typeof TTS_TRANSPORT];

export interface TtsBackendCapabilities {
  transport: TtsTransport;
  openaiCompatible: boolean;
  supportsStreaming: boolean;
  supportsCloning: boolean;
  supportsVoiceList: boolean;
  supportsSpeed: boolean;
  requiresApiKey: boolean;
}

export const TTS_BACKEND_CAPABILITIES: Record<TtsBackendSlug, TtsBackendCapabilities> = {
  [TTS_BACKEND.Kokoro]: {
    transport: TTS_TRANSPORT.Inbrowser,
    openaiCompatible: false,
    supportsStreaming: true,
    supportsCloning: false,
    supportsVoiceList: true,
    supportsSpeed: true,
    requiresApiKey: false,
  },
  [TTS_BACKEND.OpenAiCompatible]: {
    transport: TTS_TRANSPORT.Local,
    openaiCompatible: true,
    supportsStreaming: true,
    supportsCloning: false,
    supportsVoiceList: true,
    supportsSpeed: true,
    requiresApiKey: false,
  },
  [TTS_BACKEND.Gemini]: {
    transport: TTS_TRANSPORT.Cloud,
    openaiCompatible: false,
    supportsStreaming: false,
    supportsCloning: false,
    supportsVoiceList: true,
    supportsSpeed: false,
    requiresApiKey: true,
  },
  [TTS_BACKEND.ElevenLabs]: {
    transport: TTS_TRANSPORT.Cloud,
    openaiCompatible: false,
    supportsStreaming: false,
    supportsCloning: false,
    supportsVoiceList: true,
    supportsSpeed: true,
    requiresApiKey: true,
  },
  [TTS_BACKEND.Cartesia]: {
    transport: TTS_TRANSPORT.Cloud,
    openaiCompatible: false,
    // Bytes endpoint streams the HTTP body, but our generate() buffers —
    // the capability flag describes OUR transport, not Cartesia's.
    supportsStreaming: false,
    supportsCloning: true,
    supportsVoiceList: true,
    supportsSpeed: true,
    requiresApiKey: true,
  },
  [TTS_BACKEND.Inworld]: {
    transport: TTS_TRANSPORT.Cloud,
    openaiCompatible: false,
    // generate() buffers the JSON/base64 response — no streaming on our
    // side (the streaming endpoint exists, but the buffered path is what
    // the profile editor's preview/synthesis use).
    supportsStreaming: false,
    supportsCloning: true,
    supportsVoiceList: true,
    supportsSpeed: true,
    requiresApiKey: true,
  },
  [TTS_BACKEND.Lmnt]: {
    transport: TTS_TRANSPORT.Cloud,
    openaiCompatible: false,
    // The bytes endpoint streams, but generate() buffers it whole.
    supportsStreaming: false,
    supportsCloning: true,
    supportsVoiceList: true,
    // LMNT has NO speed parameter — its tuning surface is top_p
    // (stability) + temperature (expressiveness) instead.
    supportsSpeed: false,
    requiresApiKey: true,
  },
  [TTS_BACKEND.MiniMax]: {
    transport: TTS_TRANSPORT.Cloud,
    openaiCompatible: false,
    // stream:false on the t2a endpoint; generate() buffers the hex audio.
    supportsStreaming: false,
    supportsCloning: true,
    supportsVoiceList: true,
    supportsSpeed: true,
    requiresApiKey: true,
  },
  [TTS_BACKEND.Volcengine]: {
    transport: TTS_TRANSPORT.Cloud,
    openaiCompatible: false,
    // The unidirectional endpoint streams chunked JSON, but generate()
    // buffers the base64 chunks into one clip (same contract as minimax).
    supportsStreaming: false,
    supportsCloning: true,
    // No list-voices endpoint exists for the synthesis credentials
    // (get_voice = single-speaker status; ListSpeakers = IAM console API)
    // — the editor's manual floor applies (TPE-9a owner rule).
    supportsVoiceList: false,
    // audio_params.speech_rate [-50,100].
    supportsSpeed: true,
    requiresApiKey: true,
  },
  [TTS_BACKEND.Deepgram]: {
    transport: TTS_TRANSPORT.Cloud,
    openaiCompatible: false,
    // The speak endpoint streams audio bytes, but generate() buffers the
    // whole clip (same contract as every native backend here).
    supportsStreaming: false,
    // No cloning in Deepgram's TTS product (docs re-verified 2026-09-02)
    // — the profile editor's clone section stays hidden (wave-B pin).
    supportsCloning: false,
    // Live catalog: GET /v1/models carries the tts array (aura voices) —
    // the strong form of the TPE-9a owner rule (no hardcoded roster).
    supportsVoiceList: true,
    // REST `speed` query param, documented range 0.7–1.5.
    supportsSpeed: true,
    requiresApiKey: true,
  },
  [TTS_BACKEND.Azure]: {
    transport: TTS_TRANSPORT.Cloud,
    openaiCompatible: false,
    // The REST endpoint answers the synthesized audio file; generate()
    // buffers the whole clip (same contract as every native backend).
    supportsStreaming: false,
    // Custom Neural Voice is an application-gated program, not self-serve
    // cloning — supportsCloning false keeps the clone section hidden.
    supportsCloning: false,
    // Live catalog: GET …/cognitiveservices/voices/list returns the full
    // per-region roster (no hardcoded voice list — owner rule).
    supportsVoiceList: true,
    // SSML prosody `rate` (documented relative percentage form).
    supportsSpeed: true,
    requiresApiKey: true,
  },
  [TTS_BACKEND.Polly]: {
    transport: TTS_TRANSPORT.Cloud,
    openaiCompatible: false,
    // The REST endpoint answers the synthesized audio stream; generate()
    // buffers the whole clip (same contract as every native backend).
    supportsStreaming: false,
    // The Polly REST API exposes no cloning surface — supportsCloning
    // false keeps the editor's clone section hidden.
    supportsCloning: false,
    // Live catalog: GET /v1/voices (DescribeVoices) paginates the full
    // per-region roster (no hardcoded voice list — owner rule).
    supportsVoiceList: true,
    // SSML prosody `rate` (absolute % — documented range 20–200).
    supportsSpeed: true,
    requiresApiKey: true,
  },
  [TTS_BACKEND.GoogleCloud]: {
    transport: TTS_TRANSPORT.Cloud,
    openaiCompatible: false,
    // Synchronous synthesize returns the full clip as base64
    // audioContent — same buffered contract as every native backend.
    supportsStreaming: false,
    // Custom Voice is an AutoML enterprise program (gated) — no cloning
    // surface for a self-hoster; keeps the editor's clone section hidden.
    supportsCloning: false,
    // Live catalog: GET /v1/voices returns the full roster in ONE
    // response (no pagination documented; no hardcoded voice list —
    // owner rule).
    supportsVoiceList: true,
    // audioConfig.speakingRate (documented multiplier range 0.25–2.0).
    supportsSpeed: true,
    requiresApiKey: true,
  },
  [TTS_BACKEND.Xai]: {
    transport: TTS_TRANSPORT.Cloud,
    openaiCompatible: false,
    // POST /v1/tts returns the clip as raw audio bytes — our generate()
    // buffers, same contract as every native backend. A bidirectional
    // WebSocket streaming endpoint exists upstream but stays unwired.
    supportsStreaming: false,
    // Custom Voices API (POST /v1/custom-voices) is Enterprise-gated and
    // US-only (docs warning, verified 2026-09-10) — same ruling as Google
    // Cloud's gated program: clone section hidden, already-created custom
    // voices still listed via GET /v1/custom-voices in listVoices().
    supportsCloning: false,
    // Live catalog: GET /v1/tts/voices (built-ins) + GET /v1/custom-voices
    // (team customs, paginated) — no hardcoded voice list (owner rule).
    supportsVoiceList: true,
    // REST body `speed` — documented range 0.7–1.5, default 1.
    supportsSpeed: true,
    requiresApiKey: true,
  },
  [TTS_BACKEND.Mistral]: {
    transport: TTS_TRANSPORT.Cloud,
    openaiCompatible: false,
    // Non-stream POST /v1/audio/speech returns {audio_data: base64}; the
    // SSE stream=true lane (speech.audio.delta/done, float32 PCM) exists
    // upstream but stays unwired — buffered first per the plan row.
    supportsStreaming: false,
    // POST /v1/audio/voices (name + base64 sample_audio) is open to every
    // account — the first wave-D native WITH a clone section.
    supportsCloning: true,
    // Live catalog: GET /v1/audio/voices (offset pagination, type=all —
    // presets + customs in one list) — no hardcoded voice list (owner
    // rule).
    supportsVoiceList: true,
    // SpeechRequest exposes no speed knob — nothing to tune.
    supportsSpeed: false,
    requiresApiKey: true,
  },
};

/**
 * Classify the transport of an OpenAI-compatible TTS endpoint by URL host.
 *
 * Local loopback hosts (localhost / 127.0.0.1 / [::1], any port) are
 * classified as "local"; everything else and unparseable input as "cloud".
 * Failing toward the stricter tier is intentional: an ambiguous endpoint
 * should surface cloud-key expectations rather than silently assuming a local
 * server that is not running.
 */
export function classifyOpenAiCompatTransport(endpoint: string): TtsTransport {
  try {
    const url = new URL(endpoint);
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
      return TTS_TRANSPORT.Local;
    }
    return TTS_TRANSPORT.Cloud;
  } catch {
    return TTS_TRANSPORT.Cloud;
  }
}

// ─── STT profiles (STT_PLAN ST-1) ────────────────────────────────────────────
//
// Named speech-to-text profiles ("Whisper — small", "Local faster-whisper"),
// each pairing a backend with its config. STT config deliberately lives here,
// NOT on provider profiles — the same rule as TTS config (TTS_DESIGN
// Resolution, locked; STT_DESIGN Conclusion 1). `config` is a per-backend
// discriminated union owned by the v1 roster; `apiKey` is a typed optional
// top-level field and NEVER travels inside `config` (the TE2-16 key rule
// applied to STT — see the stt_profiles table comment).

/** Backend discriminators for the STT roster (STT_DESIGN tiers + the
 *  ST-7 Gemini audio-understanding backend; native vendors beyond it are a
 *  separate post-base decision). */
export const STT_BACKENDS = {
  /** Tier 0 — in-browser Whisper via transformers.js (Web Worker, no server). */
  WhisperBrowser: "whisper-browser",
  /** Tier 3/2 — any OpenAI-compatible `/v1/audio/transcriptions` endpoint (cloud or local server). */
  OpenAiCompat: "openai-compat",
  /** ST-7 — Google Gemini batch audio understanding: transcript + optional
   *  tone/emotion annotation in ONE pass over the clip (Interactions REST,
   *  inline base64 audio — NOT the Live websocket). */
  Gemini: "gemini",
  /** SPE-4 — native Deepgram batch transcription (`POST /v1/listen`,
   *  raw-binary body, `Authorization: Token` — NOT the OpenAI-compat
   *  multipart surface; wire contract in STT_PROVIDER_EXPANSION_REPORT). */
  Deepgram: "deepgram",
  /** SPE-5 — native ElevenLabs Scribe batch transcription (`POST
   *  /v1/speech-to-text` multipart, `xi-api-key` — NOT the OpenAI-compat
   *  surface; wire contract in STT_PROVIDER_EXPANSION_REPORT). */
  ElevenLabs: "elevenlabs",
  /** SPE-6 — NVIDIA hosted omni chat-audio transcription (`POST
   *  /v1/chat/completions` with an `audio_url` data-URI content part,
   *  `Bearer nvapi-…`). EN-ONLY per the model card — built for roster
   *  completeness (owner decision 2026-09-05); the RU path is OpenRouter
   * or the local Riva preset. */
  Nvidia: "nvidia",
  /** SPE-9 — the whisper.cpp project's OWN local server surface
   *  (`examples/server`, `POST /inference` multipart `file` field — NOT
   *  OpenAI-compatible). Keyless localhost; the model is bound at server
   *  start (`-m`), so the config carries only the endpoint. Also serves
   *  whisperfile (the llamafile wraps the same server). Wire contract in
   * STT_PROVIDER_EXPANSION_REPORT. */
  WhisperCpp: "whisper-cpp",
} as const;
export type SttBackendType = (typeof STT_BACKENDS)[keyof typeof STT_BACKENDS];

/** Which backends can annotate tone/emotion alongside the transcript
 *  (ST-7 capability seam). PURE DATA, shared by the server registry
 *  (STT_BACKEND_CAPABILITIES) and the web editor (the toggle renders only
 *  for capable backends; non-capable backends force the flag off — the
 *  adapter enforces that server-side too). Single source: no divergent
 *  client/server copies. */
export const STT_BACKEND_EMOTION_CAPABILITY: Record<SttBackendType, boolean> = {
  [STT_BACKENDS.WhisperBrowser]: false,
  [STT_BACKENDS.OpenAiCompat]: false,
  [STT_BACKENDS.Gemini]: true,
  // Pure ASR — Deepgram's sentiment feature is per-segment polarity
  // labels, not a tone phrase in the ST-7 seam's shape, so the seam stays
  // off (SPE-4).
  [STT_BACKENDS.Deepgram]: false,
  // Pure ASR (SPE-5) — Scribe's diarize/tag_audio_events are not the ST-7
  // tone-phrase seam.
  [STT_BACKENDS.ElevenLabs]: false,
  // Chat-audio transcription (SPE-6) — a bare transcript model, no tone
  // seam; EN-only per the model card.
  [STT_BACKENDS.Nvidia]: false,
  // Pure ASR (SPE-9) — the local whisper.cpp server returns a bare
  // transcript; no tone seam.
  [STT_BACKENDS.WhisperCpp]: false,
};

/** Default Gemini STT model (ST-7) — the current docs' flash example; the
 *  model field stays free text (no hardcoded catalog), this is only the
 *  switch-into-backend prefill and the empty-field fallback. */
export const DEFAULT_GEMINI_STT_MODEL = "gemini-3.8-flash";

/** Default Deepgram STT model (SPE-4) — nova-3, the current docs' primary
 *  transcribe model (RU-capable since the 2025-11 monolingual wave). Same
 *  role as {@link DEFAULT_GEMINI_STT_MODEL}: switch-into-backend prefill and
 *  empty-field fallback; the live picker (`GET /v1/models` → `stt[]`) is the
 *  real roster. */
export const DEFAULT_DEEPGRAM_STT_MODEL = "nova-3";

/** Default ElevenLabs STT model (SPE-5) — scribe_v2, the reference's own
 *  example model. Same role as {@link DEFAULT_GEMINI_STT_MODEL}: no
 *  discovery endpoint exists for the Scribe roster, so the static preset
 *  list (SPE-7) is the picker and this is the prefill/fallback. */
export const DEFAULT_ELEVENLABS_STT_MODEL = "scribe_v2";

/** Default NVIDIA STT model (SPE-6) — the hosted omni model of the verified
 *  reference example (EN-only). Same role as {@link DEFAULT_GEMINI_STT_MODEL}:
 *  the hosted /v1/models catalog does not mark audio capability, so the
 *  static omni list (SPE-7) is the picker and this is the prefill/fallback. */
export const DEFAULT_NVIDIA_STT_MODEL = "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning";

/** Backend-specific STT config — a per-backend discriminated union (the
 *  profile's `backend` field discriminates). The Gemini arm (ST-7) is
 *  structurally identical to the whisper-browser arm (`{ model, language? }` —
 *  the endpoint is a fixed Gemini API constant, so no endpoint field), so it
 *  has no separate member here or in the Zod union: the whisper shape IS its
 *  validation. Only NON-SECRET fields live here; the apiKey is the typed
 *  top-level `SttProfile.apiKey` and never rides inside config (ST-1, TE2-16
 *  rule). */
export type SttProfileConfig =
  | {
      /** OpenAI-compatible `/v1/audio/transcriptions` endpoint config. */
      endpoint: string;
      /** Model slug ("whisper-1", "gpt-4o-transcribe", ...). P8: optional —
       *  the model is a LEVEL-2 outer setting (fetched picker), so a fresh
       *  connection saves without one; the backend factory defaults it
       *  ("whisper-1" / DEFAULT_GEMINI_STT_MODEL) until a pick lands. */
      model?: string;
      /** Optional language hint (BCP-47-ish). */
      language?: string;
    }
  | {
      /** transformers.js model id ("Xenova/whisper-small", ...). Always
       *  stamped by the form (roster default on every backend switch); the
       *  optional mirrors the contract arm after P8. */
      model?: string;
      /** Optional language hint (BCP-47-ish). */
      language?: string;
    };

/** One named STT profile (transcription backend + config + switches). */
export interface SttProfile {
  id: SttProfileId;
  /** Human-readable profile name ("Whisper — small"). */
  name: string;
  /** Backend discriminator (see {@link STT_BACKENDS}). */
  backend: SttBackendType;
  /** Backend-specific config — carries NO secret (the key lives in the typed
   *  {@link SttProfile.apiKey} column; ST-1). */
  config: SttProfileConfig;
  /** Write-only API key for the backend — typed column (ST-1), never
   *  serialized to the client (the wire record reports `hasStoredApiKey`
   *  instead). Absent = no own key (in-browser Whisper uses none; server
   *  profiles may resolve their key via auto-key reuse at the adapter). */
  apiKey?: string;
  /** When true, the backend annotates tone/emotion into the transcript
   *  (ST-7 capability seam — v1 pure-ASR backends force it off). */
  emotionAnnotation: boolean;
  /** The fallback pointer (mirrors tts_profiles.isDefault) — at most one
   *  profile at a time (store-maintained; used when neither scenario
   *  pointer is set). */
  isDefault: boolean;
  /** Manual list order. New profiles append in creation order. */
  sortOrder: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// ─── Image generation entities (IMAGE_GENERATION_PLAN IG-1) ─────────────
//
// Standalone image-gen profiles — the Providers-modal "image" category
// (design IMAGE_GENERATION_DESIGN). Same standalone-entity rule as
// ttsProfiles/sttProfiles: NOT providerProfiles (LLM-specific). The
// `backend` discriminator selects the server-side adapter protocol from the
// IMAGE_GEN_BACKENDS roster (the frontend preset table maps its presets onto
// these slugs); `presetId` is the UI-side preset slug kept for round-tripping
// the editor form (absent for Custom).

/** v1 image-gen adapter protocol roster (owner-locked scope): OpenRouter
 *  (chat-completions transport), the OpenAI-images protocol (the OpenAI
 *  preset + the PE-1 cloud family, see backends/openai-images-family.ts),
 *  its Custom arm `openai-images-custom` (a bare user endpoint: free W×H,
 *  no OpenAI grid — owner ruling 2026-10-15), and the A1111-compatible
 *  local dialect (owner's Forge-Neo). Further providers arrive in later
 *  owner-approved batches. */
export const IMAGE_GEN_BACKENDS = {
  OpenRouter: "openrouter",
  OpenAiImages: "openai-images",
  OpenAiImagesCustom: "openai-images-custom",
  A1111: "a1111",
  ComfyUI: "comfyui",
  TogetherAi: "togetherai",
  SiliconFlow: "siliconflow",
  NanoGpt: "nanogpt",
  ElectronHub: "electronhub",
  Pollinations: "pollinations",
  DeepInfra: "deepinfra",
  Recraft: "recraft",
  Zai: "zai",
  MiniMax: "minimax",
  Volcengine: "volcengine",
  Dashscope: "dashscope",
  Nim: "nim",
  Chutes: "chutes",
  Hf: "hf",
  Google: "google",
  Stability: "stability",
  Ideogram: "ideogram",
  Cloudflare: "cloudflare",
  Aihorde: "aihorde",
  Bfl: "bfl",
  Fal: "fal",
  Replicate: "replicate",
  Leonardo: "leonardo",
  Luma: "luma",
  Novita: "novita",
  Krea: "krea",
  NovelAi: "novelai",
} as const;
export type ImageGenBackendType = (typeof IMAGE_GEN_BACKENDS)[keyof typeof IMAGE_GEN_BACKENDS];

/** The generation-mode recipes (design taxonomy adapted from ST's): each
 *  mode binds an Images-tab template + a per-mode size preset. Modes are
 *  recipes only — no special delivery mechanism.
 *
 *  IPT (IMAGE_PROMPT_TEMPLATES_PLAN Wave 0): Selfie and Avatar joined as
 *  COMPLEMENTS, never replacements (owner 2026-09-19) — the six v1 modes
 *  keep their identities and the community button vocabulary maps onto
 *  them: face close-up = portrait, verbatim = free, scenario =
 *  scene-illustration (anchored on the greeting, MR-13; the RU labels
 *  live in i18n, not here). The two new modes append here;
 *  their menu complement positions (selfie after portrait, avatar after
 *  character) are the FRONTEND list order, wired at IPT Wave 5.
 *
 *  IF-3 (IMAGEGEN_FOLLOWUP_REPORT): the avatar slot is now the REACTION
 *  mode (RU label «Реакция» rides i18n) — a close-up emotional reaction
 *  at the anchored moment. The `avatar` SLUG deliberately stays: it is
 *  persisted in `modeSizePresets` and stored attachments, and a slug
 *  rename would orphan that data for zero user value. */
export const IMAGE_GENERATION_MODES = {
  SceneBackground: "scene-background",
  Portrait: "portrait",
  Character: "character",
  UserPersona: "user-persona",
  SceneIllustration: "scene-illustration",
  Free: "free",
  Selfie: "selfie",
  Avatar: "avatar",
} as const;
export type ImageGenerationMode = (typeof IMAGE_GENERATION_MODES)[keyof typeof IMAGE_GENERATION_MODES];

/** How a backend constrains output sizes: a closed vendor-set (cloud vendors
 *  with fixed size enums — values are `"WxH"` strings) or free width/height
 *  (local backends). Decides the editor's size UI shape. */
export type ImageGenSizeSupport =
  | { kind: "vendor-set"; sizes: string[] }
  | { kind: "free" };

/** A closed numeric range for one image-gen advanced slider param
 *  (IMAGE_GENERATION_PLAN IG-CF5): the min/max/step triple the editor's
 *  slider+number pair renders from. */
export interface ImageGenParamRange {
  min: number;
  max: number;
  step: number;
}

/** Per-backend slider-range overrides for the advanced numeric params
 *  (IMAGE_GENERATION_PLAN IG-CF5). EVERY member optional: an absent member
 *  (or an absent/empty `paramRanges` outright) falls back to the global
 *  {@link IMAGE_GEN_PARAM_RANGES} defaults in `imagegen-capabilities.ts`.
 *  No vendor exports machine-readable limits today — the mechanism ships
 *  now, values arrive in a future batch. */
export interface ImageGenParamRanges {
  steps?: ImageGenParamRange;
  cfgScale?: ImageGenParamRange;
  cfgRescale?: ImageGenParamRange;
  clipSkip?: ImageGenParamRange;
}

/** Adapter capability mirror, snapshotted onto the profile so the editor UI
 *  renders provider-gated controls without a live registry round-trip.
 *  `supportsImg2img`/`supportsInpaint` are RESERVED schema fields (design:
 *  img2img is deferred beyond v1) — adapters stamp false, no UI reads them. */
export interface ImageGenCapabilityFlags {
  supportsNegativePrompt: boolean;
  supportsSamplers: boolean;
  supportsSeed: boolean;
  sizeSupport: ImageGenSizeSupport;
  /** Preset flag: the backend needs no API key (free/keyless cloud). */
  noApiKey: boolean;
  /** Local live-progress streaming (GET /progress on A1111-compat). */
  supportsLiveProgress: boolean;
  /** Execution locality (owner 2026-09-14): LOCAL backends (self-hosted
   *  servers) have NO generation timeout — explicit cancel only; cloud
   *  backends time out at IMAGE_GENERATION_CLOUD_TIMEOUT_MS. */
  localExecution: boolean;
  /** Reserved for later batches — unused in v1. */
  supportsImg2img: boolean;
  /** Reserved for later batches — unused in v1. */
  supportsInpaint: boolean;
  /** LoRA selection (CG-C2 / FINE_TUNING_CHIP_REBUILD FT-A4): the backend
   *  owns a LoRA list source and a payload mechanism — ComfyUI
   *  (LoraLoader nodes) and the A1111 dialect (<lora:> tags, FT-A4);
   *  future cloud fine-tune adapters flip it and bring their own
   *  wire. OPTIONAL by design: absent = false, so the flag can graduate
   *  per backend without touching every row (owner 2026-09-17:
   *  capability-gated, never local-hardcoded). */
  supportsLoras?: boolean;
  /** Advanced scalar controls (steps / CFG scale / CLIP skip): each backend
   *  exposes only the request fields it actually wires. OPTIONAL by design:
   *  absent = false, so capability-gated controls never local-hardcode a
   *  vendor surface (owner precedent 2026-09-17). */
  supportsSteps?: boolean;
  supportsCfgScale?: boolean;
  supportsClipSkip?: boolean;
  /** Hires-fix second pass (FT-A4): the backend exposes a hires surface —
   *  the A1111 dialect (enable_hr + hr_* processing fields) today. The
   *  OPTIONAL-by-design twin of supportsLoras: absent = false, existing
   *  profile snapshots stay inert until re-saved. */
  supportsHiresFix?: boolean;
  /** Per-backend advanced-slider ranges (IG-CF5) — optional by design:
   *  absent or partially empty falls back to the global
   *  `IMAGE_GEN_PARAM_RANGES` defaults (see {@link ImageGenParamRanges}). */
  paramRanges?: ImageGenParamRanges;
  /** The backend's own default prompt family (NOVELAI_PROVIDER_PLAN
   *  NAI-6a): the resolution tier between a fresh auto detection and the
   *  universal prose default — NovelAI models prompt in NovelAI's tag
   *  dialect unless pinned. OPTIONAL by design: absent = no backend
   *  default, resolution falls to prose exactly as before. Read from the
   *  STATIC registry table at generation time (the static-table rule),
   *  never from this save-time mirror. */
  defaultPromptFamily?: ImagePromptFamilyId;
}

/** Profile-level default generation params. EVERY field optional by design
 *  (owner's hardcoded-parameters ban, 2026-09-07): no value ships as code —
 *  empty means "send nothing, use the vendor default". */
/** Hires-fix block shared by the set payload, the profile base params,
 *  and the per-model overlay (IF-7b): `enabled` decides whether the block
 *  rides the generation request at all — the chip-draft rung's
 *  presence-semantics twin for STORED blocks. Stock sets ship the block
 *  CONFIGURED but disabled (owner: opt-in by the user, never
 *  auto-enabled). */
export interface ImageGenHiresBlock {
  enabled: boolean;
  upscaler?: string;
  steps?: number;
  scale?: number;
  denoisingStrength?: number;
}

export interface ImageGenDefaultParams {
  /** Sampling steps (local backends). */
  steps?: number;
  /** CFG scale (local backends). */
  cfgScale?: number;
  /** CFG-rescale multiplier (local dialects only; 0/absent = disabled). */
  cfgRescale?: number;
  /** Sampler name (samplers-capable backends only). */
  sampler?: string;
  /** Fixed seed; absent = vendor-random. */
  seed?: number;
  /** CLIP skip (A1111-compat dialect). */
  clipSkip?: number;
  /** Schedule type — the A1111-dialect sampler schedule (PG-3): rides the
   *  txt2img payload per request; absent = the server's own default
   *  (empty = vendor default, the CF5 no-silent-defaults rule). NOT part
   *  of the sampler-set payload (the set concept stays the five LS-5
   *  scalars). */
  scheduler?: string;
  /** Text-encoder file for the ComfyUI DiT template (CG-A2, comfyui
   *  dialect only): the CLIPLoader sidecar of a bare diffusion model.
   *  Absent = adapter-side canonical resolution against the live folder. */
  encoderName?: string;
  /** VAE file for the ComfyUI DiT template (CG-A2, comfyui dialect only):
   *  the VAELoader sidecar. Absent = adapter-side canonical resolution. */
  vaeName?: string;
  /** Manual ComfyUI base-workflow selection carried by a sampler-set pick.
   * A1111 ignores it. */
  workflowFamily?: ImageGenWorkflowFamilyId;
  /** VAE override for dialects with a SWAPPABLE VAE slot (IF-7b): A1111 →
   *  `override_settings.sd_vae`, ComfyUI checkpoint template → the
   *  VAELoader swap replacing the bundled third output. DiT-family
   *  templates keep their family-fixed VAE (`vaeName` above) — this field
   *  never applies there. Absent = the dialect's own default. */
  vae?: string;
  /** Hires-fix second pass on the profile base (IF-7b): `enabled` gates
   *  the request rung — a configured-but-disabled block ships nothing.
   *  The chip-draft override outranks both stored rungs at generation. */
  hires?: ImageGenHiresBlock;
  /** ADetailer / face-detailer second pass on the profile base — BOTH
   *  local dialects (A1111: the extension toggle; ComfyUI: the IF-6
   *  FaceDetailer chain). `false`/absent ships nothing; `true` enables
   *  the face-fix rung. The pane row renders in BOTH bind arms (the bind
   *  toggle routes writes, it never hides controls). */
  adetailer?: boolean;
  /** Detector model of the face-fix rung — absent = the dialect's own
   *  default (A1111: the extension's bundled lightweight detector;
   *  ComfyUI: the live-probed detector list's pick). */
  adetailerModel?: string;
  /** Explicit detail-pass steps; absent inherits the base generation steps. */
  adetailerSteps?: number;
  /** Krea K2 params — the BASE rung of the two-rung ladder (the per-model
   *  overlay's `krea` block rides on top; absent overlay fields inherit
   *  these). Only the krea dialect reads the block; other backends ignore
   *  it. Owner ruling: the pane's Krea 2 section is NOT gated behind the
   *  per-model bind toggle — the controls write the ACTIVE arm (the base
   *  when unbound, the overlay when bound), like every other scalar. */
  krea?: ImageGenKreaParams;
}

/** Per-mode width/height preset on the profile. Optional members — an unset
 *  mode simply sends no size (vendor default) or, for Free mode, whatever the
 *  request overrides carry. */
export interface ImageGenModeSizePreset {
  width?: number;
  height?: number;
}

/** User-added vendor-size entry (IG-20a): extends a vendor-set size table
 *  with a pair the VENDOR announced but our static table lacks (owner
 *  2026-09-14: the user enters what the vendor communicated until our table
 *  catches up — the grid never invents values). `ratio` is required by
 *  ratio-wire backends (OpenRouter's wire accepts only aspect-ratio strings;
 *  its pixel grids do NOT reduce to them — 864×1184 is "3:4" upstream but
 *  reduces to "27:37") and ignored by pixel-wire backends (the OpenAI-images
 *  family sends "WxH" verbatim). */
export interface ImageGenUserSizeEntry {
  width: number;
  height: number;
  ratio?: string;
}

/** Size presets keyed by generation mode — only modes the user configured
 *  carry entries. */
export type ImageGenModeSizePresets = Partial<Record<ImageGenerationMode, ImageGenModeSizePreset>>;

/** One named image-gen profile (backend protocol + config + defaults +
 *  per-mode sizes + LLM-assist choice). */
export interface ImageGenProfile {
  id: ImageGenProfileId;
  /** Human-readable profile name ("Forge — local"). */
  name: string;
  /** Adapter protocol discriminator (see {@link IMAGE_GEN_BACKENDS}). */
  backend: ImageGenBackendType;
  /** UI preset slug from the frontend preset table (round-trips the editor
   *  form); absent for Custom profiles. */
  presetId?: string;
  /** Base URL the adapter talks to (preset baseUrl on preset picks; bare
   *  endpoint for Custom/local). */
  endpoint: string;
  /** Write-only API key (ST-1 typed-column rule): never serialized to the
   *  client (the wire record reports `hasStoredApiKey` instead). Absent for
   *  keyless backends (noApiKey). */
  apiKey?: string;
  /** Selected model (level-2 outer setting; a fresh connection may save
   *  without one — the STT P8 pattern). */
  modelId?: string;
  /** Default generation params — all optional, no code defaults. */
  defaultParams: ImageGenDefaultParams;
  /** IF-7a: the sampler set the BASE params were last applied from — the
   *  profile-level twin of the overlay row's `samplerSetId` (provenance
   *  only; copy-on-select, never a live link). Absent/null = no set. */
  defaultParamsSetId?: string | null;
  /** Per-mode size presets (width/height). */
  modeSizePresets: ImageGenModeSizePresets;
  /** User-added vendor-size entries (IG-20a) — extend the vendor-set grid
   *  until our static table catches up; absent/empty = table only. */
  userSizes?: ImageGenUserSizeEntry[];
  /** LLM-assisted image-prompt writing (owner decision 7.3): explicit
   *  per-profile toggle; when on, the quiet pre-pass writes the image prompt
   *  using this LLM provider profile + model (saved on the profile). */
  llmAssistEnabled: boolean;
  llmProviderProfileId?: string;
  llmModelId?: string;
  /** IMAGEGEN_ASSIST_REFUSAL_REPORT step 3: conscious opt-in (default
   *  false) for exactly ONE silent assist retry when the assist output is
   *  a refusal — the retry rides a hardened instruction append; a second
   *  refusal fails the run with the honest error. */
  assistRetryOnRefusal: boolean;
  /** IPT-2 (IMAGE_PROMPT_TEMPLATES_PLAN): the manually pinned prompt
   *  family — authoritative when set; absent = the auto path applies. */
  familyOverride?: ImagePromptFamilyId;
  /** IPT-2: the last auto-detection result; absent = never detected.
   *  Freshness is judged by the consumer against `familyDetectedForModel`
   *  (a model swap marks a stale detection unusable — the assembly falls
   *  back to prose). */
  familyDetected?: ImagePromptFamilyId;
  /** IPT-2: the model id the detection ran against (stale marker for
   *  `familyDetected`). */
  familyDetectedForModel?: string;
  /** IPT-2: how the family currently resolves — DERIVED at read
   *  (override → manual, detected → auto, neither → none), never stored:
   *  a stored value would silently go stale on model swaps. */
  familySource: ImageGenFamilySource;
  /** IPT-2: profile-level quality-layer toggle — the tag-dialect quality
   *  block joins the prompt ONLY when explicitly on (default false). */
  qualityLayerEnabled: boolean;
  /** Capability snapshot mirrored from the adapter at save time. */
  capabilities: ImageGenCapabilityFlags;
  /** MR-12 (the TTS/STT `isDefault` twin, owner report 2026-09-19): the
   *  GLOBAL active-profile pointer persisted server-side — at most one row,
   *  store-maintained. Deviation from the twins, named: the wire's create/
   *  PATCH paths canNOT flip it (no UI producer exists); the ONLY mutation
   *  path is the store's `setDefault` behind the dedicated route — so the
   *  exclusivity invariant cannot be raced through the CRUD surface. */
  isDefault: boolean;
  /** Stable list ordering in the editor. */
  sortOrder: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** Link-target vocabulary for the image-gen profile junction (design: a
 *  profile may be global or tailored to specific characters). The targetType
 *  column keeps the TTS voice-map junction shape so widening later (e.g.
 *  personas) is additive. */
export const IMAGE_GEN_TARGET_TYPE = {
  Character: "character",
} as const;
export type ImageGenTargetType = (typeof IMAGE_GEN_TARGET_TYPE)[keyof typeof IMAGE_GEN_TARGET_TYPE];

/** IPT-2: how a profile's prompt family currently resolves. The value is
 *  derived from the profile's family columns at read time (see
 *  `ImageGenProfile.familySource`) — it is never a stored field. */
export const IMAGE_GEN_FAMILY_SOURCES = {
  /** Nothing pinned and nothing detected: the profile resolves to the
   *  universal default family (prose). */
  None: "none",
  /** An auto-detection result is present (its freshness vs the current
   *  modelId is judged separately via familyDetectedForModel). */
  Auto: "auto",
  /** A manual pin is present — authoritative. */
  Manual: "manual",
} as const;
export type ImageGenFamilySource = (typeof IMAGE_GEN_FAMILY_SOURCES)[keyof typeof IMAGE_GEN_FAMILY_SOURCES];

/** Character-scoped image-gen profile binding (`image_gen_links` junction —
 *  the TTS voice-map pattern). */
export interface ImageGenProfileLink {
  imageGenProfileId: ImageGenProfileId;
  targetType: ImageGenTargetType;
  targetId: string;
}

/** Per-model settings overlay for an image-gen profile (IG-12b, the LLM
 *  `ModelSettingsOverlay` mechanic composed with image fields per the
 *  design): applied when the profile's selected model matches the overlay's
 *  modelId, merged OVER the profile base. EVERY field optional — absent
 *  means "inherit the profile base" (the provider-twin semantics, no code
 *  defaults per the hardcoded-parameters ban). */
export interface ImageGenModelSettingsOverlay {
  steps?: number;
  cfgScale?: number;
  cfgRescale?: number;
  sampler?: string;
  /** Schedule type (PG-3) — the sampler's schedule on the A1111 dialect;
   *  the overlay twin of `ImageGenDefaultParams.scheduler`. */
  scheduler?: string;
  /** Text-encoder file for the ComfyUI DiT template (CG-A2) — the overlay
   *  twin of `ImageGenDefaultParams.encoderName`. */
  encoderName?: string;
  /** VAE file for the ComfyUI DiT template (CG-A2) — the overlay twin of
   *  `ImageGenDefaultParams.vaeName`. */
  vaeName?: string;
  /** Manual ComfyUI base-workflow selection — the overlay twin of
   * `ImageGenDefaultParams.workflowFamily`; A1111 ignores it. */
  workflowFamily?: ImageGenWorkflowFamilyId;
  /** VAE override for swappable-slot dialects (IF-7b) — the overlay twin
   *  of `ImageGenDefaultParams.vae`. */
  vae?: string;
  /** Hires-fix second pass on the per-model overlay (IF-7b) — the overlay
   *  twin of `ImageGenDefaultParams.hires`. */
  hires?: ImageGenHiresBlock;
  seed?: number;
  clipSkip?: number;
  /** ADetailer face-fix switch (IG-CF15/PG-4 v1, A1111-family only):
   *  true = the generation for this model sends the ADetailer
   *  alwayson script with the face-model preset. The availability probe
   *  (server extensions) gates the UI, not the stored flag. */
  adetailer?: boolean;
  /** Face-model preset for ADetailer (one of IMAGE_GEN_ADETAILER_FACE_MODELS;
   *  absent = the default entry). Ignored unless `adetailer` is true. */
  adetailerModel?: string;
  /** Explicit detail-pass steps; absent inherits the profile base steps. */
  adetailerSteps?: number;
  /** Krea K2 params (IF-11) — the OVERLAY rung of the two-rung ladder:
   *  creativity (prompt-expansion mode; absent = inherit the profile
   *  base, then the VT policy default "raw") + the generative sliders
   *  (absent = inherit, then unsent vendor-neutral 0). Only krea-2
   *  models read it (the backend filters per the model's own schema). */
  krea?: ImageGenKreaParams;
  /** Per-mode size presets for this model (the same shape as the profile's;
   *  a mode absent here falls back to the profile's own preset). */
  modeSizePresets?: ImageGenModeSizePresets;
}

/** Krea per-model params (IF-11) — the domain twin of
 *  `imageGenKreaParamsSchema` (api-contracts). Sliders are integers
 *  −100..100 with 0 neutral; validation lives on the wire schema, the
 *  domain type stays structural. */
export interface ImageGenKreaParams {
  creativity?: "raw" | "low" | "medium" | "high";
  intensity?: number;
  complexity?: number;
  movement?: number;
}

/** Starred model row (IG-12b, the LLM model-favorites mechanic). DEVIATION
 *  from the provider twin, named: no `scope` (image-gen has ONE consumption
 *  surface — the pane picker and later the chat fine-tuning chip — while the
 *  LLM scope exists to separate rp/coauthor/copilot surfaces) and no
 *  `contextLength` (no context concept for image models). `label` keeps the
 *  display-name enrichment from the fetched catalog. */
export interface ImageGenModelFavorite {
  id: string;
  imageGenProfileId: ImageGenProfileId;
  modelId: string;
  label: string | null;
  createdAt: Timestamp;
}

/** Write input for starring a model (label optional — the picker may star an
 *  offline/manual-entry model with no catalog row). */
export interface ImageGenModelFavoriteData {
  modelId: string;
  label?: string;
}

/** Persisted per-model overlay row (`image_gen_model_settings`). */
export interface ImageGenModelSettings {
  id: string;
  imageGenProfileId: ImageGenProfileId;
  modelId: string;
  settings: ImageGenModelSettingsOverlay;
  /** The applied sampler set's id (IG-CF15, the LLM `samplerSetId` twin on
   *  provider profiles): provenance for the pane's set row (dropdown
   *  pre-selection + dirty dot), NOT a live link — applying a set copies the
   *  values in (copy-on-select); editing the set later never rewrites this
   *  row. Cleared when that set is deleted. */
  samplerSetId: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** Sampler-set payload for image-gen (IG-CF15, the LLM
 *  `SamplerSetPayload` twin). The generation params a set can carry —
 *  `modeSizePresets` deliberately NOT here (the owner's set concept is
 *  "sampler settings"; sizes are the profile/model layer's own surface,
 *  IG-CF14). An inert template: applying copies the values into the target
 *  overlay; no value ships as code. IF-7b grew the payload beyond the five
 *  LS-5 scalars: `scheduler` (Krea presets need it), a `vae` name (owner
 *  2026-09-25: presets carry the encoders/VAE the model needs — applies
 *  only where the target dialect has a swappable VAE slot), and a
 *  configured-but-disabled `hires` block (the owner's opt-in ruling). */
export interface ImageGenSamplerSetPayload {
  steps?: number;
  cfgScale?: number;
  cfgRescale?: number;
  sampler?: string;
  seed?: number;
  clipSkip?: number;
  scheduler?: string;
  /** Text-encoder pin carried with a manual ComfyUI workflow selection. */
  encoderName?: string;
  /** Manual ComfyUI base-workflow selection; A1111 ignores it. */
  workflowFamily?: ImageGenWorkflowFamilyId;
  vae?: string;
  hires?: ImageGenHiresBlock;
  /** Face-fix second pass (ADetailer / FaceDetailer) — configured,
   *  opt-in only: a set ships `adetailer: false` and the user flips it;
   *  the detector model stays unset (the dialect's own default fills it,
   *  no hardcoded names). Both LOCAL dialects consume the pair. */
  adetailer?: boolean;
  adetailerModel?: string;
}

/** Persisted named image-gen sampler set row (`image_gen_sampler_sets`). */
export interface ImageGenSamplerSet {
  id: string;
  name: string;
  sortOrder: number;
  payload: ImageGenSamplerSetPayload;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// ─── Dice system entities (DICE_SYSTEM_BACKEND_PLAN, Wave B1) ──────────────
//
// The pure notation/rolling/arith-validators live in `dice.ts`; these are the
// immutable, message-bindable entity shapes the API/DB layers use. A completed
// pending roll is an immutable rules snapshot: script/check/actor rename,
// edit, disable, unlink, or delete after the roll never rewrites it — the
// captured labels + revision + rules stay on the result. (The authoritative
// roll/service paths arrive in Wave B3; B1 only defines the shapes.)

/**
 * Frozen actor identity+label captured on a roll. Stored verbatim on the
 * result so it survives actor rename/edit/delete — historical labels remain.
 * (The richer frozen actor *state* the Dice VM reads at roll time is a Wave
 * B2 concern and reuses this identity triple.)
 */
export interface DiceActorSnapshot {
  actorType: DiceActorType;
  actorId: string;
  actorLabel: string;
}

/**
 * One authorized roll of a check. A Normal check has exactly one attempt;
 * Immersive may accumulate several inside one result envelope. `faces.length`
 * matches the dice count in the notation; each value is a validated face in
 * `[1..sides]`. The server validates `subtotal === sum(faces)` and
 * `total === subtotal + modifier` before persisting (per-face arithmetic).
 */
export interface DiceAttempt {
  attemptId: string;
  faces: number[];
  modifier: number;
  subtotal: number;
  total: number;
  /** Script-provided reason this extra attempt was granted (Immersive only). */
  grantReason?: string;
  /** True on the attempt the user/script finalized as the result (choose policy). */
  chosenFinal?: boolean;
}

/**
 * The adjudicated final of a strict check. `outcome` (success/failure/...) is
 * binding adjudication the model must honor; `degree` and `constraint` qualify
 * it. Narrative checks never carry a `final` — they persist mechanical facts
 * (faces/total) without authoritative success/failure.
 */
export interface DiceRollFinal {
  total: number;
  outcome?: string;
  degree?: string;
  constraint?: string;
}

/**
 * A resolvable check published by a Dice script for one chat (Wave B2 VM
 * discovery). `actors` restricts who can roll it; `notation` is the bounded
 * `[N]dS[+/-M]` / `d%` the script declared; `faceShape` drives per-die
 * visualization. B1 defines the canonical type; the VM + resolver arrive later.
 */
export interface DiceCheckDefinition {
  id: string;
  label: string;
  notation: string;
  actors: readonly DiceActorType[];
  resolution: DiceResolution;
  faceShape: DiceFaceShape;
  /** Optional short rule-help string shown in the composer tray (F8). Absent
   *  when the script did not register help; never recomputed from the
   *  (possibly edited) script source after registration. */
  help?: string;
}

/**
 * The immutable, message-bindable Dice result snapshot. One per actor+check
 * per draft turn. `mode` and `resolution` are orthogonal: mode governs attempt
 * persistence, resolution governs adjudication. `boundMessageId` is set when
 * the result binds to a committed user message; null/absent while pending.
 */
export interface DiceRollSnapshot {
  rollId: DiceRollId;
  /** DB-unique idempotency key: rapid clicks, retries, process recovery, and
   *  two tabs cannot produce a duplicate authoritative roll. */
  requestId: string;
  actor: DiceActorSnapshot;
  scriptId: string;
  scriptLabel: string;
  /** Script revision captured at roll time — a later edit does not invalidate
   *  this snapshot; new attempts resolve current eligibility/rules. */
  scriptRevision: number;
  checkId: string;
  checkLabel: string;
  notation: string;
  faceShape: DiceFaceShape;
  resolution: DiceResolution;
  mode: DiceMode;
  /** Immersive include/exclude-from-binding (server-persisted, with undo). */
  included: boolean;
  /** The attempt id chosen as the final result, or null while unchosen. */
  finalAttemptId: string | null;
  attempts: DiceAttempt[];
  /** Present on strict checks; always absent on narrative checks. */
  final?: DiceRollFinal;
  /** Script-provided retry reason/policy channel (e.g. "Second chance: Lucky"). */
  retryReason?: string;
  policy?: DiceFinalizationPolicy;
  boundMessageId?: MessageId | null;
  createdAt: Timestamp;
}

// ─── Interactive Runtime entities (INTERACTIVE_RUNTIME_FOUNDATION_PLAN, Wave 1)
//
// Canonical envelopes for the Interactive Runtime. The pure synchronous VM and
// kernel arrive in IR-12; the durable persistence in Wave 2. These shapes are
// the authoritative semantic contract every later layer mirrors — the bounded
// WIRE schemas live in api-contracts/interactive-schema.ts. A registered
// experience owns JSON-safe state and the meaning of its actions; the host owns
// identity, branch/session linkage, monotonic revisions, request idempotency,
// atomic persistence, deterministic effect delivery, snapshots, trust, and the
// visual/RP bridges.

/**
 * Identity + name a registered experience publishes. `apiVersion` is the host
 * protocol version the script targets; it lives on the registration/definition
 * and session, not on the manifest itself (mirrors the design's
 * `register({ apiVersion, manifest, … })` shape).
 */
/** The interaction mode a manifest declares (RM-1): turn-based (the default,
 *  host-mediated advance calls) or realtime (fixed-timestep ticks, frame-side
 *  loop). Mirrors `experienceManifestSchema`'s enum in api-contracts. */
export type ExperienceManifestMode = "turn" | "realtime";

export interface ExperienceManifest {
  id: string;
  name: string;
  /** Interaction mode. Absent on stored turn-based sessions (pre-RM-1 data);
  *  discovery output always carries it (the schema defaults it to "turn"). */
  mode?: ExperienceManifestMode;
  /** The realtime fixed timestep in ms — present IFF mode is "realtime"
  *  (16..1000, enforced by the contracts schema's iff rule). */
  tickMs?: number;
}

/**
 * A capability a package declares it may use, with an optional bounded reason
 * shown in the per-session grant UI. Only declared AND user-granted
 * capabilities reach the VM `context`.
 */
export interface ExperienceDeclaredCapability {
  capability: ExperienceCapability;
  reason?: string;
}

// ─── Setup descriptor (IR-70F) ───────────────────────────────────────────────
//
// A package may declare an OPTIONAL bounded setup-field list (IR-70F). The host
// renders these as validated settings before launch (IR-73A); the rules `create`
// method receives the submitted values as `settings`. This is discovery metadata
// only — it does not add a lifecycle method and does not affect runtime
// create/project/actions/reduce/choose/flavor behavior. A package with no setup
// descriptor registers nothing here and remains byte-for-byte valid. These
// canonical shapes are readonly-compatible (frozen at the kernel boundary after
// schema normalization).

/** One option of a select setup field. Value is a bounded nonblank id; label is
 *  human-facing. */
export interface ExperienceSetupFieldOption {
  value: string;
  label: string;
}

/** Base fields every setup field carries (id/label/description). */
interface ExperienceSetupFieldBase {
  id: string;
  label: string;
  description?: string;
}

/** A free-text setup field. Length bounds are integers in 0..2000; min<=max; a
 *  declared default must satisfy the declared bounds. */
export interface ExperienceSetupFieldText extends ExperienceSetupFieldBase {
  kind: "text";
  placeholder?: string;
  required?: boolean;
  default?: string;
  minLength?: number;
  maxLength?: number;
}

/** A numeric setup field. All numbers finite; step > 0; min<=max; a declared
 *  default must lie within the declared min/max. */
export interface ExperienceSetupFieldNumber extends ExperienceSetupFieldBase {
  kind: "number";
  required?: boolean;
  default?: number;
  min?: number;
  max?: number;
  step?: number;
}

/** A boolean toggle setup field. */
export interface ExperienceSetupFieldBoolean extends ExperienceSetupFieldBase {
  kind: "boolean";
  default?: boolean;
}

/** A single-choice setup field. Options are 1..64; option values are bounded
 *  nonblank unique ids; a declared default must equal one of the option values. */
export interface ExperienceSetupFieldSelect extends ExperienceSetupFieldBase {
  kind: "select";
  required?: boolean;
  default?: string;
  options: ExperienceSetupFieldOption[];
}

/** A single declared setup field — discriminated by `kind`. */
export type ExperienceSetupField =
  | ExperienceSetupFieldText
  | ExperienceSetupFieldNumber
  | ExperienceSetupFieldBoolean
  | ExperienceSetupFieldSelect;

/** The optional setup descriptor a package registers: a bounded list of fields
 *  (at most 32) with unique ids. Omitted by packages with no setup surface. */
export interface ExperienceSetupDefinition {
  fields: ExperienceSetupField[];
}

/** A participant seat declared by an experience's settings. */
export interface ExperienceParticipant {
  id: string;
  label: string;
  controller: ExperienceController;
  /**
   * Pinned provider profile for a model-controlled seat (IR-70E). Present only
   * when `controller === "model"`, alongside {@link modelId}. A new start
   * request must pin BOTH for every model seat; a legacy persisted participant
   * with neither field falls back to the active provider/default model at
   * effect time. Always absent for human/script seats.
   */
  providerProfileId?: string;
  /**
   * Pinned model id for a model-controlled seat (IR-70E). Present only when
   * `controller === "model"`, alongside {@link providerProfileId}. See that
   * field for the legacy-fallback + malformed-rejection semantics.
   */
  modelId?: string;
  /**
   * User-pulled library character behind this seat (report item 6b). Present
   * only on model-controlled seats (the start schema enforces that). The live
   * id rides along for per-character prompt-override lookup at effect time;
   * the frozen card snapshot lives in {@link character}.
   */
  characterId?: string;
  /**
   * Frozen character-card snapshot captured at session start (report item
   * 6b). The session keeps answering with this identity even after the source
   * character is deleted from the library. Server-authoritative: built by the
   * lifecycle at start, never accepted from a client start request.
   */
  character?: ExperienceSeatCharacter;
}

/** A frozen character-card snapshot for a model seat (report item 6b).
 * Structurally compatible with the prompt-pipeline's context character
 * snapshot (defined there because prompt-pipeline imports DOWN into domain —
 * the domain copy is the authority for the persisted participant shape). */
export interface ExperienceSeatCharacter {
  id: string;
  name: string;
  description: string;
  scenario?: string | null;
  personality?: string | null;
}

/**
 * The viewer a `project`/`actions` call is computed for. Hidden information is
 * enforced by projecting per-viewer: a seat (human/script/model) carries its
 * `participantId`; an observer view carries none and sees no private data.
 */
export interface ExperienceViewer {
  kind: ExperienceViewerKind;
  participantId?: string;
}

/**
 * An immutable snapshot of a rules or visual resource captured at session
 * start. Edits and deletes of the source row never corrupt an active or
 * historical session because the exact source + hash + revision are frozen
 * here (the snapshot-isolation invariant).
 */
export interface ExperienceSourceSnapshot {
  id: string;
  label: string;
  revision: number;
  source: string;
  sourceHash: string;
}

/**
 * One typed intention a viewer may submit. Returned by `actions()` as a
 * descriptor and submitted to `reduce()` (carrying `requestId` +
 * `expectedRevision`) as an action. `payloadSchema` is a bounded JSON-schema-ish
 * description the kernel validates submitted payloads against; `allowsText` is
 * true only when the package permits free text (model controllers).
 */
export interface ExperienceActionDescriptor {
  type: string;
  participantId?: string;
  label?: string;
  payloadSchema?: unknown;
  allowsText?: boolean;
}

/** A submitted action intention. Carries idempotency + revision for CAS. */
export interface ExperienceAction {
  type: string;
  requestId: string;
  expectedRevision: number;
  participantId?: string;
  payload?: unknown;
}

/**
 * An event emitted by a transition. `public` events reach the visual, the
 * queued report, and the Writer; `private` events never leave the
 * authoritative runtime — the literal that makes hidden-state absence provable.
 */
export interface ExperienceEvent {
  visibility: ExperienceEventVisibility;
  type: string;
  /** Optional actor id; report rendering resolves its label from the frozen roster. */
  participantId?: string;
  detail?: unknown;
}

/**
 * A durable effect a reducer requests as data. The host persists the request
 * `pending` before running the capability work, then feeds success, failure,
 * cancellation, or retry back through the same state-machine boundary. V1's
 * only effect kind is `model` (atomic model generation).
 */
export interface ExperienceEffectRequest {
  kind: ExperienceEffectKind;
  request: unknown;
}

/**
 * The output of `reduce`: the next authoritative state, post-move session
 * status (`active` or `completed` — `interrupted` is host-only), emitted
 * events, and optional durable effect requests. The host never trusts this
 * blindly: state must round-trip as bounded JSON, status is schema-narrowed,
 * and persistence applies it via compare-and-swap on the revision.
 */
export interface ExperienceTransition {
  state: unknown;
  status: ExperienceSessionStatus;
  events: ExperienceEvent[];
  effects?: ExperienceEffectRequest[];
  message?: string;
}

/**
 * The per-viewer projection `project` returns and the visual/bridge receive:
 * projected state, legal actions at this revision, the revision, and status.
 * Never carries hidden state for the viewer it was computed for.
 */
export interface ExperienceProjectedView {
  state: unknown;
  actions: ExperienceActionDescriptor[];
  revision: number;
  status: ExperienceSessionStatus;
}

/**
 * The canonical persisted experience session. Scoped by chatId + branchId with
 * at most one active session per branch (`activeSlot`, unique per branch). Pins
 * the exact rules/visual source snapshots so edits/deletes do not corrupt it;
 * holds current state, monotonic revision, participants, granted capabilities,
 * RP-context mode, report frontier, and the deterministic-random seed/cursor.
 * The DB table + store arrive in Wave 2; this is the canonical shape.
 */
export interface ExperienceSession {
  sessionId: ExperienceSessionId;
  chatId: ChatId;
  branchId: ChatBranchId;
  /** Pinned rules source snapshot (exact hash/revision). */
  rules: ExperienceSourceSnapshot;
  /** Pinned visual source snapshot, or null when no visual is bound. */
  visual: ExperienceSourceSnapshot | null;
  /** Host protocol version the rules registered. */
  apiVersion: number;
  /** Discovered manifest (id/name) frozen at start. */
  manifest: ExperienceManifest;
  /** Initial authoritative settings — a replay input (deterministic rebuild). */
  initialSettings: unknown;
  /** Current authoritative state (bounded JSON, round-trips). */
  currentState: unknown;
  /** Post-last-transition session status. */
  status: ExperienceSessionStatus;
  /** Monotonic revision; increments on every applied transition. */
  revision: number;
  /** Participant roster. */
  participants: ExperienceParticipant[];
  /** User-approved capabilities (subset of declared). */
  capabilityGrants: ExperienceCapability[];
  /** RP-context mode for model-controlled seats. */
  contextMode: ExperienceContextMode;
  /** Highest revision frozen into a queued/bound report. */
  reportFrontier: number;
  /** Deterministic-random seed + cursor (for deterministic_random capability). */
  randomSeed: string;
  randomCursor: number;
  /** Active slot within the branch (nullable; {branchId, activeSlot} is unique). */
  activeSlot: number | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * A durable effect record persisted before execution. Process interruption
 * after `running` reconciles to `unknown`; only an explicit user retry creates a
 * new attempt (incrementing `attemptCount`), preserving the original effect id
 * and audit history.
 */
export interface ExperienceEffect {
  effectId: ExperienceEffectId;
  sessionId: ExperienceSessionId;
  kind: ExperienceEffectKind;
  status: ExperienceEffectStatus;
  /** The revision at which the reducer requested this effect. */
  originatingRevision: number;
  /** Bounded JSON request payload. */
  request: unknown;
  /** Bounded JSON result payload (present when succeeded). */
  result?: unknown;
  /** Stable error string (present when failed/unknown). */
  error?: string;
  /** Number of attempts; only explicit user retry increments. */
  attemptCount: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// ─── RP report binding (IR-52, Wave 5) ───────────────────────────────────────

/**
 * One public event inside a frozen RP report. This is the Writer-visible half
 * of an {@link ExperienceEvent}: the `visibility` discriminator is stripped at
 * freeze time because a bound report is ALL public by construction (hidden
 * events never leave the reducer). The ordinary RP Writer reads these as
 * resolved facts and narrates them; it never chooses moves or receives tools.
 */
export interface ExperienceReportEvent {
  /** Bounded event type id from the reducer (e.g. "round", "move", "score"). */
  type: string;
  /** Optional actor id, independent of the human-readable detail payload. */
  participantId?: string;
  /** Optional bounded detail payload — the script's prompt-efficient prose or
   *  structured facts for this event. String details are prefixed with the actor label. */
  detail?: unknown;
}

/**
 * The self-describing public report stored as `publicEventsJson` on a bound
 * experience attachment. A bound attachment has NO foreign key to its session
 * (it survives session deletion — see `experience_attachments.sessionId`), so
 * the report MUST carry its own title and public events rather than joining a
 * session row that may no longer exist. It NEVER carries hidden state — the
 * hidden checkpoint lives in the separate `hiddenStateCheckpointJson` column
 * and is read only on branch-fork restore, never on prompt assembly.
 */
export interface ExperiencePublicReport {
  /** Identifies the experience (manifest/game name) for the Writer. */
  title: string;
  /** Optional one-line setup/context line (e.g. "Round 3 — X to move"). */
  summary?: string;
  /** Frozen actor labels; absent on legacy report envelopes. */
  participants?: ReadonlyArray<{ id: string; label: string }>;
  /** Ordered public events the Writer narrates as authoritative facts. */
  events: ReadonlyArray<ExperienceReportEvent>;
}

/**
 * The message-scoped projection of a bound experience attachment that the
 * prompt-pipeline formatter consumes. Produced by mapping a stored
 * `ExperienceAttachmentRow` (parsing its `publicEventsJson` defensively);
 * the formatter is pure and read-only over this. Mirrors {@link DiceRollSnapshot}
 * in role: an already-bound immutable snapshot that assembly never re-executes.
 */
export interface ExperienceReportSnapshot {
  /** Attachment kind: "report" (public events) | "transcript" (future Messenger
   *  alternating dialogue). Selects the formatter wrapper. */
  kind: string;
  /** Session revision at the freeze point (for reference; the snapshot is
   *  immutable regardless of later session advances). */
  sessionRevision: number;
  /** The parsed self-describing public report. */
  title: string;
  /** Optional one-line summary, lifted from the report envelope. */
  summary?: string;
  /** Frozen actor labels, lifted from the report envelope when present. */
  participants?: ReadonlyArray<{ id: string; label: string }>;
  /** Public events the Writer narrates. */
  events: ReadonlyArray<ExperienceReportEvent>;
}

/**
 * A visual resource: an editable, user-owned HTML/CSS/JS bundle that runs
 * sandboxed in an iframe and communicates only through the versioned
 * `VibeExperience` bridge. Scope metadata mirrors Script so a visual can be
 * global or owned by a character/persona/chat.
 */
export interface ExperienceVisual {
  visualId: ExperienceVisualId;
  name: string;
  /** The visual source bundle (editable; Wave 6 ships starters). */
  source: string;
  sourceHash: string;
  /** Bridge API version this visual targets. */
  apiVersion: number;
  /** Manifest ids this visual is compatible with (loose coupling). */
  compatibleManifestIds: string[];
  scopeType: LoreScopeType;
  characterId: string | null;
  personaId: string | null;
  chatId: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * A chat session bound to a character, persona, and prompt preset.
 *
 * `activeBranchId` points to the currently selected conversation branch.
 */

/** CE-C1: the kinds of entities a co-author chat can pin as Level-1 context.
 *  Mirrors the shared `LinkBindingTargetType` (apps/web) so the picker and the
 *  persisted shape use one vocabulary. The co-author prompt renders each
 *  pinned entity's full content as a read-only reference block. */
export const COAUTHOR_CONTEXT_TARGET_TYPES = [
  "character",
  "persona",
  "lorebook",
  "script",
] as const;
export type CoauthorContextTargetType =
  (typeof COAUTHOR_CONTEXT_TARGET_TYPES)[number];

/** CE-C1: a single pinned Level-1 context entity (type + id). Generalizes the
 *  CA-13 lorebook-id-only list so any of the four referenceable kinds can be
 *  pinned. Persisted as `coauthor_context_links_json` (SQL column retains its
 *  legacy `coauthor_lorebook_ids_json` name — no migration; legacy rows storing
 *  a bare `string[]` are lifted to `[{targetType:"lorebook",targetId}]` on read). */
export interface CoauthorContextLink {
  targetType: CoauthorContextTargetType;
  targetId: string;
}

export interface Chat {
  id: ChatId;
  characterId: CharacterId;
  personaId: PersonaId | null;
  title: string;
  status: ChatStatus;
  mode: ChatMode;
  activeBranchId: ChatBranchId;
  promptPresetId: PromptPresetId | null;
  /** @deprecated Greeting selection is now stored as the selected variant on the first assistant message. */
  selectedGreetingIndex: number;
  /** Co-author mode only (CE-C1): entities the user explicitly pinned to
   *  this chat as read-only Level-1 editor context (right-panel picker). Any
   *  of character/persona/lorebook/script; the prompt renders each entity's
   *  full content as a reference block. NOT RP keyword activation. Empty for
   *  RP chats. */
  coauthorContextLinks: CoauthorContextLink[];
  /** Co-author mode only: the active author module ID. */
  coauthorModuleId: string | null;
  /** Per-chat dynamic prompt — content editable via the advanced prompt canvas
   *  `chatDynamicPrompt` slot. Position/role/depth are controlled by the preset's
   *  `PromptOrderEntry`. Persisted as a chat-row column. */
  dynamicPrompt: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface ChatBranch {
  id: ChatBranchId;
  chatId: ChatId;
  parentBranchId: ChatBranchId | null;
  forkedFromMessageId: MessageId | null;
  label: string;
  createdAt: Timestamp;
  messageCount?: number;
}

export interface ChatSummary {
  id: ChatSummaryId;
  chatId: ChatId;
  branchId: ChatBranchId;
  label: string;
  summarizedFrom: number;
  summarizedTo: number;
  includeInContext: boolean;
  excludeSummarized: boolean;
  source: ChatSummarySource;
  sortOrder: number;
  contentHash: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** Per-chat auto-summary settings. Stored as JSON in chats.auto_summary_config_json; read through `normalizeAutoSummaryConfig`. */
export interface AutoSummaryConfig {
  enabled: boolean;
  everyN: number;
  useChatModel: boolean;
  excludeSummarized: boolean;
  /** Include preceding summaries as read-only continuity context. */
  includePriorSummaries: boolean;
  /** How many of the most recent preceding summaries to include. */
  maxPriorSummaries: number;
  providerProfileId?: string;
  model?: string;
}

/** Per-chat Insights toggles and nested Scene Tracker config. Stored as JSON in chats.insights_config_json; read through `normalizeInsightsConfig`. */
export interface InsightsConfig {
  objectiveEnabled: boolean;
  trackerEnabled: boolean;
  /** Story Plan / Twist Deck / Calendar chat add-on toggle; OFF by default (disabling hides only the UI entry without deleting plan/deck data). */
  storyPlanEnabled: boolean;
  diceEnabled: boolean;
  diceMode: DiceMode;
  /** `null` = inherit the resolver union; an array = exactly those script ids. */
  diceScriptIds: string[] | null;
  /** `null` = each check uses its declared actors; a record overrides per script. */
  diceActorBindings: Record<string, DiceActorType[]> | null;
  /** Absent until the Scene Tracker is first configured; readers apply defaults via `normalizeSceneTrackerConfig`. */
  tracker?: SceneTrackerConfig;
}

export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
  /** Opaque AI SDK replay metadata (for example Gemini 3 thoughtSignature). */
  providerOptions?: unknown;
}

export interface Message {
  id: MessageId;
  chatId: ChatId;
  branchId: ChatBranchId;
  role: MessageRole;
  authorType: AuthorType;
  position: number;
  content: string;
  state: MessageState;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  toolCalls?: ToolCall[];
  toolCallId?: string | null;
}

/**
 * An alternative response ("swipe") for a message.
 *
 * `isSelected` marks which variant is currently displayed.
 * `reasoning` and `reasoningDurationMs` capture chain-of-thought output
 * from thinking/reasoning models.
 */
export interface MessageVariant {
  id: MessageVariantId;
  messageId: MessageId;
  variantIndex: number;
  content: string;
  isSelected: boolean;
  finishReason: string | null;
  reasoning?: string;
  reasoningDurationMs?: number;
  modelId?: string | null;
  presetName?: string | null;
  toolCalls?: ToolCall[];
  toolCallId?: string | null;
  coauthorModuleId?: string | null;
  coauthorSkillId?: string | null;
  createdAt: Timestamp;
  /** Canonical per-variant Scene record (SCENE_TRACKER_PLAN); null/undefined
   *  when the variant has none. Owned by this variant's immutable id. */
  sceneTracker?: SceneTrackerRecord | null;
  /** TTS narration annotation (TPE-1, AN-1): the annotated copy of this
   *  variant's content — expressive tags inserted, text otherwise identical.
   *  Null/undefined = not annotated; narration then reads the content itself.
   *  A persisted fact: content edits do NOT clear it. */
  ttsAnnotation?: string | null;
  /** IG-18a: image-gen slot variants carry their image attachments here
   * (raw JSON column, the messages table's attachmentsJson discipline —
   * parse with parseStoredAttachments). Null = this variant carries none;
   * the DTO layer merges (selected variant overrides the message's
   * attachments), so ordinary text variants stay null forever. */
  attachmentsJson?: string | null;
}

export interface SummaryMemorySnapshot {
  id: SummaryMemorySnapshotId;
  chatId: ChatId;
  branchId: ChatBranchId;
  kind: SummaryKind;
  summary: string;
  coversThroughMessageId: MessageId;
  createdAt: Timestamp;
}

/**
 * A single hit from a RAG retrieval pass (Phase 3).
 *
 * `score` indicates relevance; `matchedKeys` lists the keys that triggered
 * the match.
 */
export interface RetrievedMemoryHit {
  id: RetrievedMemoryHitId;
  chatId: ChatId;
  sourceType: "lore_entry" | "character_section" | "message" | "summary";
  sourceId: string;
  score: number;
  matchedKeys: string[];
  content: string;
  createdAt: Timestamp;
}

/** JSON-safe value persisted in prompt traces and downloadable without custom serializers. */
// Recursion goes through interfaces: a self-referencing type alias makes Hono's
// `JSONParsed` instantiate without bound (TS2589) on every response that carries a trace.
export type TraceJsonValue = string | number | boolean | null | TraceJsonArray | TraceJsonObject;
export interface TraceJsonArray extends Array<TraceJsonValue> {}
export interface TraceJsonObject {
  [key: string]: TraceJsonValue;
}

/** One provider call inside a traced turn. Tool loops can produce multiple steps. */
export interface ProviderResponseStep {
  response?: {
    id?: string;
    timestamp?: string;
    modelId?: string;
    /** Response headers with credential-bearing fields removed. */
    headers?: Record<string, string>;
    /** Raw HTTP response body when the provider exposes one. */
    body?: TraceJsonValue;
  };
  providerMetadata?: TraceJsonValue;
  finishReason?: string;
  rawFinishReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
  /** Raw provider SSE payloads for this streaming step. */
  rawChunks?: TraceJsonValue[];
}

/** Provider response captured alongside the outbound prompt payload. */
export interface ProviderResponseTrace {
  mode: "nonstream" | "stream";
  steps: ProviderResponseStep[];
}

/**
 * Full audit record of an assembled prompt, used for debugging only — never
 * consumed at runtime.
 *
 * `assembledLayers` lists every layer that was included.
 * `finalPayload` is the exact JSON sent to the provider.
 * `providerResponse` records what the provider returned for each model step.
 */
export interface PromptTrace {
  id: PromptTraceId;
  chatId: ChatId;
  branchId: ChatBranchId;
  messageId: MessageId;
  model: string;
  presetName: string;
  assembledLayers: Array<{
    id: string;
    sourceType: string;
    sourceId: string;
    sourceName: string;
    position: "before_prompt" | "in_prompt" | "in_chat" | "hidden_system";
    priority: number;
    enabled: boolean;
    reason: string;
    tokenCount: number;
    text: string;
    injectionDepth?: number;
    modes?: string[];
  }>;
  tokenAccounting: Record<string, number>;
  activatedLoreEntries: LoreEntryId[];
  /** Per-entry activation reasons parallel to `activatedLoreEntries`. */
  activatedLoreDetail: ActivatedLoreDetail[];
  /** P21: books whose budget overflowed on this generation (full list,
   *  alert-off included). Absent on previews and traces persisted before
   *  the column existed. */
  overflowedLorebooks?: OverflowedLorebook[];
  scriptInjections: Array<{
    scriptId: string;
    scriptName: string;
    personalityMutation: string;
    scenarioMutation: string;
    error?: string;
  }>;
  retrievedMemories: Array<Record<string, unknown>>;
  finalPayload: Record<string, unknown>;
  /** Absent on previews and traces persisted before response capture existed. */
  providerResponse?: ProviderResponseTrace | null;
  latencyMs: number;
  prefill?: string | null;
  compactionSummary?: string | null;
  sentConfig?: {
    systemRole: string | undefined;
    samplerConfig: Record<string, unknown>;
    messageCount: number;
    visionDescriptions?: Array<{
      attachmentId: string;
      name: string;
      type: "image" | "video" | "audio";
      description: string;
    }>;
  } | null;
  createdAt: Timestamp;
}

export interface ToolProfile {
  id: ToolProfileId;
  name: string;
  mode: ToolProfileMode;
  instructions: string | null;
  metadata: Record<string, unknown>;
}

export interface PromptPreset {
  id: PromptPresetId;
  name: string;
  system: string;
  jailbreak: string;
  summary: string;
  tools: string;
  scriptAiSystemPrompt: string;
  aiAssistantPrompts: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** A single task in the objective route tree (INSIGHTS_PLAN). Flat array — order is the route order. */
export interface ObjectiveTask {
  id: string;
  description: string;
  status: ObjectiveTaskStatus;
}

/**
 * Goals mode (OGM): the enduring long-term goal. Always injected into the RP
 * prompt while its status is `pending`/`active`; skipped once `completed`/`abandoned`.
 * Singular — there is at most one long-term goal per chat.
 */
export interface ObjectiveLongTermGoal {
  description: string;
  status: ObjectiveTaskStatus;
}

/**
 * Goals mode (OGM): a short-term goal. Flat list — independent and unordered
 * relative to each other. Exactly one is `active` (the selected/injected one) at
 * a time; the rest are `pending`/`completed`/`abandoned`. Reuses the task status
 * set + the selectActiveTask invariant (first `active`, else first `pending`).
 */
export interface ObjectiveShortTermGoal {
  id: string;
  description: string;
  status: ObjectiveTaskStatus;
}

/** The full objective state for a chat (INSIGHTS_PLAN). Stored as JSON in chats.insights_objective_state_json. */
export interface ObjectiveState {
  /** Tracker mode — `route` (original ordered task route) or `goals` (long-term + short-term goals, OGM). */
  mode: ObjectiveMode;
  /** User's high-level goal. */
  objectiveDescription: string;
  /** Flat ordered task list — the route (route mode). */
  tasks: ObjectiveTask[];
  /** Goals mode: the enduring long-term goal, or null when unset. */
  longTermGoal: ObjectiveLongTermGoal | null;
  /** Goals mode: flat list of independent short-term goals (one active at a time). */
  shortTermGoals: ObjectiveShortTermGoal[];
  /** DR-3a (story-plan sync): the id of the branch whose plan currently drives
   *  the goals (`null` = the tracker is NOT plan-driven — manual/foreign goals;
   *  follow-back and reconcile skip it). Always present after
   *  `normalizeObjectiveState`; in-memory literals may omit it (treated as null). */
  planProjectedFromBranchId?: string | null;
  /** How often to auto-check completion (in qualifying assistant events). 0 = manual only. */
  autoCheckFrequency: number;
  /** Persisted qualifying assistant events accumulated since the last completed auto-check. */
  autoCheckEventCount: number;
  /** Number of recent branch messages supplied to the Objective model. */
  contextWindow: number;
  /** in_chat injectionDepth for the active-task layer; default 1 (just before the latest user message). */
  injectionDepth: number;
  /** Custom LLM prompts for generate / check / inject. */
  generatePrompt: string;
  checkPrompt: string;
  injectPrompt: string;
  /**
   * Secondary model selection (mirrors AutoSummaryConfig). When `useChatModel`
   * is true the objective generate/check runs on the chat's active provider +
   * its default model; when false, the pinned `providerProfileId` + `model`
   * are used. The insight call runs in parallel with the streaming chat (own
   * profile/signal), never blocking it.
   */
  useChatModel: boolean;
  providerProfileId: string | null;
  model: string | null;
}

/**
 * The full Scene Tracker config for a chat (SCENE_TRACKER_PLAN). Stored as JSON
 * under `chats.insights_config_json.tracker`, isolated from the Objective
 * config: a Scene config PATCH deep-merges only this sub-object and never
 * touches the Objective toggles or Objective state.
 *
 * `schema` is the user-authored shape grammar; `revision` is a monotonic
 * counter incremented on edit; `schemaHash` is the canonical hash of `schema`,
 * recomputed whenever the DSL changes, so records generated under an old schema
 * become invisible until regenerated. Defaults are fixed — see
 * `createDefaultSceneTrackerConfig`.
 */
export interface SceneTrackerConfig {
  /** The bounded shape grammar describing the scene state the model must fill. */
  schema: SceneTrackerDsl;
  /** When to auto-generate (after each assistant response, or manual only). */
  autoMode: SceneAutoMode;
  /** Number of recent branch messages supplied to the Scene generation model. */
  contextWindow: number;
  /** How many previous valid selected-variant records feed continuity input. */
  continuityLastN: number;
  /** in_chat injectionDepth for the sceneState prompt layer; default 1. */
  injectionDepth: number;
  /** How many of the latest valid selected-variant scenes to inject. */
  injectLastN: number;
  /** Serialization of the validated sceneState block for main-model injection. */
  promptFormat: ScenePromptFormat;
  /** Run Scene generation on the chat's active provider+model when true. */
  useChatModel: boolean;
  /** Custom generate prompt override (empty → the scene-generate.md asset default). */
  generatePrompt: string;
  /** Custom inject prompt override (empty → default). */
  injectPrompt: string;
  /** Per-chat scene tracker rules appended to the generate prompt base (empty → none). */
  rulesPrompt: string;
  /** Pinned provider for Scene generation when `useChatModel` is false. */
  providerProfileId: string | null;
  /** Pinned model for Scene generation when `useChatModel` is false. */
  model: string | null;
  /** Internal monotonic config revision; stamped on generated records for freshness. */
  revision: number;
  /** Canonical hash of `schema`; stamped on generated records so old-schema output is detectable. */
  schemaHash: string;
}

/**
 * One generated Scene record, canonical per immutable message variant. Stored
 * on `message_variants.scene_tracker_json` (SCN-3); `chats.insights_current_scene_json`
 * is a derived/rebuildable cache only.
 *
 * A record is a PERSISTED FACT, not a cache entry of the current generation
 * recipe: changing the tracker config (schema/model/provider/prompt/render/injection)
 * NEVER hides, invalidates, or deletes an already-saved record. Each record
 * carries its own `schema` + `promptFormat` snapshot so it stays self-describing
 * and renderable/injectable even after the live config moves on. Different-schema
 * records coexist in the same branch; their mass replacement happens only via an
 * explicit rebuild/backfill, never automatically.
 *
 * The stamped metadata serves two distinct roles:
 *  - `sourceHash` is a CORRECTNESS GUARD: a record whose source content drifted
 *    (the variant was edited while the LLM was working) is discarded at commit.
 *  - `schemaHash`/`configRevision` are IDENTITY + TRACE, never a visibility gate:
 *    `schemaHash` is reused only as a coherence check (whether a record may act
 *    as a continuity baseline or be injected into the current-schema prompt),
 *    and `configRevision` is pure trace. Neither makes a record invisible.
 *
 * `schema`/`promptFormat` are optional only because records persisted before this
 * contract carried no snapshot; they are ALWAYS set on newly generated/edited
 * records, and legacy readers fall back to the live config when absent.
 */
export interface SceneTrackerRecord {
  /** The immutable variant this record was generated for (ownership identity). */
  variantId: MessageVariantId;
  /** The config `schemaHash` captured at generation time (identity + coherence check; NOT a visibility gate). */
  schemaHash: string;
  /** The config `revision` captured at generation time (pure trace; NOT a visibility gate). */
  configRevision: number;
  /** Hash of the variant source content captured at generation time (correctness guard against content drift). */
  sourceHash: string;
  /** The schema DSL (with labels) this record was generated/edited under — its self-describing snapshot for rendering/injection. Absent only on legacy records (fall back to live config). */
  schema?: SceneTrackerDsl;
  /** The prompt format captured at generation time. Absent only on legacy records (fall back to live config). */
  promptFormat?: ScenePromptFormat;
  /** The validated scene state, matching the record's own `schema` snapshot. */
  sceneState: Record<string, unknown>;
  /** The model that produced this record (for trace). */
  modelId: string | null;
  generatedAt: Timestamp;
}

/** Outcome of one frozen manifest item in a Scene history-backfill run
 *  (SCENE_TRACKER_PLAN SCN-14). `skipped` = bypassed without an LLM call (the
 *  variant vanished, or its frozen source/schema/config fingerprint drifted
 *  since the run started); `failed` = an LLM/parse/persistence error. Succeeded
 *  items are NOT listed — they are implied by `processed - errors.length`. */
export interface SceneBackfillErrorEntry {
  /** Manifest index of the item. */
  index: number;
  variantId: string;
  messageId: string;
  kind: "failed" | "skipped";
  message: string;
}

/** Partial-success summary written when a backfill run reaches a terminal
 *  status (SCN-14). `succeeded` + `skipped` + `failed` is the count of items
 *  processed so far (the manifest total minus any unprocessed tail after a
 *  cancel). */
export interface SceneBackfillSummary {
  total: number;
  succeeded: number;
  skipped: number;
  failed: number;
}
