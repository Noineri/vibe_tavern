/**
 * @module api-contracts/wire-types
 *
 * Wire-format output types shared between the backend (which produces them)
 * and the frontend (which consumes them). These are the single source of
 * truth for the shapes that cross the RPC boundary — defining them here (in a
 * package both sides import) makes drift a **compile error** instead of a
 * silent runtime bug.
 *
 * These are NOT DB types and NOT Zod input schemas. DB/domain types live in
 * `@vibe-tavern/domain`; input validation schemas live alongside in
 * `./schemas/`. The types here are the RESPONSE shapes (output DTOs):
 *
 * - `ClientProviderProfileRecord` — a security **wire projection** of the
 *   stored profile: `apiKey` (stored) → `hasStoredApiKey` (wire). The secret
 *   never crosses the boundary. Importing `StoredProviderProfileRecord`
 *   (domain) here would be a security lie (it would assert `apiKey` exists on
 *   the wire).
 * - `PersonaRecord`, `ChatListItem` — previously each side re-declared its
 *   own copy; the duplication had already drifted once (bindPerModel).
 *
 * Dependency policy: use browser-safe domain types or types inferred from local
 * schemas. Never import `@vibe-tavern/db` — that would pull `bun:sqlite` into
 * the web graph. Mapper functions that need DB row types stay backend-side.
 */

import type { AutoSummaryConfig, Chat, InsightsConfig, ObjectiveState, SceneBackfillErrorEntry, SceneBackfillMode, SceneBackfillRunStatus, SceneBackfillSummary, SceneTrackerConfig } from "@vibe-tavern/domain";
import type { OpenRouterModelPreferences } from "@vibe-tavern/domain";
import type { ModelCapabilities } from "@vibe-tavern/domain";
import type { CharacterId, ChatId, ChatMode, CoauthorTransport, ExperienceController, GenerationMode, ModelFavoriteScope, ModelSettingsOverlay, PhraseRepPen, PronounForms, ProviderGenerationFormat, ProviderProxyMode, ProviderQuotaConfig, ProviderQuotaErrorKind, ProviderQuotaKind, ProviderQuotaNoneReason, ProviderQuotaSnapshot, ThinkingMode } from "@vibe-tavern/domain";
import type { ClientProviderAuthorization } from "./schemas/provider-oauth-schema.js";
import type { OpenRouterLocalFreeAttempts } from "./schemas/provider-quota-schema.js";

// ─── Provider ──────────────────────────────────────────────────────────

/**
 * Provider profile as sent to the client. Security projection of
 * `StoredProviderProfileRecord`: the secret `apiKey` is replaced by the
 * boolean `hasStoredApiKey`.
 *
 * NOTE: `bindPerModel` is serialized here (and set by `toClientProviderProfile`)
 * so the frontend's "Bind per model" toggle persists across modal open/close.
 * (Previously omitted — the toggle silently reset to off every time.)
 */
export interface ClientProviderProfileRecord {
	id: string;
	name: string;
	providerPreset: string;
	coauthorTransport: CoauthorTransport;
	endpoint: string;
	defaultModel: string | null;
	visionModel: string | null;
	contextBudget: number | null;
	pinContextBudget: boolean;
	/** Token padding (LS-1d): safety margin subtracted from the context budget.
	 *  Profile-level — see `effectiveContextBudget` in @vibe-tavern/domain. */
	tokenPadding: number;
	/** Generation mode (LS-2a): `chat` (default) vs raw text `completion`.
	 *  Profile-level — see `GENERATION_MODE` in @vibe-tavern/domain. */
	generationMode: GenerationMode;
	bindPerModel: boolean;
	openRouterModelPreferences?: OpenRouterModelPreferences;
	/** Model-list display prefs (MODEL_LIST_FILTERS) — pure UI, round-trip like bindPerModel. */
	modelFreeOnly: boolean;
	modelGroupByOwner: boolean;
	maxTokens: number;
	temperature: number;
	topP: number;
	topK: number;
	minP: number;
	topA: number;
	typicalP: number;
	tfsZ: number;
	/** Adaptive-p (llama.cpp/KoboldCPP): target probability; −1 = disabled. */
	adaptiveTarget: number;
	/** Adaptive-p decay rate (0.0–0.99); applies only when adaptiveTarget ≥ 0. */
	adaptiveDecay: number;
	/** DynaTemp range (llama-server); 0 = disabled (upstream default). */
	dynatempRange: number;
	/** DynaTemp exponent (llama-server); applies only when dynatempRange > 0. */
	dynatempExponent: number;
	/** Top n-sigma (llama-server); 0 = disabled (upstream default). */
	topNSigma: number;
	/** Smoothing factor (llama-server); 0 = disabled (upstream default). */
	smoothingFactor: number;
	repeatLastN: number;
	mirostat: number;
	mirostatTau: number;
	mirostatEta: number;
	dryMultiplier: number;
	dryBase: number;
	dryAllowedLength: number;
	drySequenceBreakers: string[];
	/** DRY penalty window (llama-server); −1 = disabled (field omitted — llama-server rejects −1), 0 = zero window (DRY inert), > 0 = real window. */
	dryPenaltyLastN: number;
	xtcThreshold: number;
	xtcProbability: number;
	frequencyPenalty: number;
	presencePenalty: number;
	repetitionPenalty: number;
	/** Unified Linear (NovelAI native); 1 = off (not applied). */
	unifiedLinear: number;
	/** Unified Quad (NovelAI native); 0 = off. */
	unifiedQuad: number;
	/** Unified Conf (NovelAI native); 0 = off. */
	unifiedConf: number;
	/** Repetition penalty slope (NovelAI native `repetition_penalty_slope`); 0 = off. */
	repetitionPenaltySlope: number;
	/** Phrase repetition penalty (NovelAI native `phrase_rep_pen`); "off" = not applied. */
	phraseRepPen: PhraseRepPen;
	/** Thinking toggle (NovelAI `/oa/v1` `enable_thinking`); "auto" = not sent. */
	thinkingMode: ThinkingMode;
	stopSequences: string[];
	/** Antislop phrase banning (KoboldCPP only, native `banned_strings` request field); exact-match phrases, leading/trailing spaces significant. */
	bannedStrings: string[];
	logitBias: Array<{ tokenId: number; bias: number; text?: string; sourceText?: string; model?: string }>;
	seed: string | null;
	reasoningEffort: string;
	showReasoning: boolean;
	streamResponse: boolean;
	customSamplers: boolean;
	proxyMode: ProviderProxyMode;
	proxyId: string | null;
	isActive: boolean;
	/** Last-applied named sampler set (LOCAL_SUPPORT_PLAN LS-5a) — panel dropdown pre-selection + dirty-dot baseline. */
	samplerSetId: string | null;
	/** LS-10: the provider-side generation format (the format block in provider
	 *  settings). Null = unset — the active preset's format keeps applying as
	 *  the fallback source (supervisor decision (c) 2026-09-09). */
	generationFormat: ProviderGenerationFormat | null;
	createdAt: string;
	updatedAt: string;
	hasStoredApiKey: boolean;
	/** Absent on older API-key responses. Plan metadata carries no registration internals. */
	authorization?: ClientProviderAuthorization;
	cachedModels?: CachedProviderModelsRecord;
}

export interface CachedProviderModelsRecord {
	models: Array<{
		id: string;
		label: string;
		contextLength?: number;
		capabilities?: ModelCapabilities;
	}>;
	cachedAt: string;
}

export interface FavoriteProviderModelRecord {
	id: string;
	providerProfileId: string;
	modelId: string;
	scope: ModelFavoriteScope;
	label: string | null;
	contextLength: number | null;
	createdAt: string;
}

// ─── Proxy ───────────────────────────────────────────────────────────

/**
 * Named proxy profile as sent to the client. Security projection of the
 * stored proxy record: the secret `password` is replaced by the boolean
 * `hasStoredPassword` (mirrors ClientProviderProfileRecord.hasStoredApiKey).
 */
export interface ClientProxyRecord {
	id: string;
	name: string;
	url: string;
	username: string | null;
	/** Replaces the stored password — never sends the secret across the wire. */
	hasStoredPassword: boolean;
	sortOrder: number;
	createdAt: string;
	updatedAt: string;
}

/**
 * Per-model sampler/context overlay (DTO mirror of the store row). Absent
 * fields in `settings` = inherit the profile base (see resolveEffectiveSettings).
 */
export interface ProviderModelSettingsRecord {
	id: string;
	providerProfileId: string;
	modelId: string;
	settings: ModelSettingsOverlay;
	createdAt: string;
	updatedAt: string;
}

/**
 * Per-connection Co-Author generation set (COAUTHOR_OWN_GENERATION_SETTINGS_PLAN
 * CG-1; DTO mirror of the `coauthor_connection_settings` row). `settings` is
 * the set exactly as STORED — complete when written through the API, possibly
 * partial for the CG-1 seed row; consumers complete it with the shared domain
 * derivation `resolveCoauthorGenerationSettings` (@vibe-tavern/domain), never a
 * second local default. `modelName` null = no model chosen yet. GET returns
 * `null` for a known connection with no saved set (defaults apply).
 */
export interface CoauthorConnectionSettingsRecord {
	providerProfileId: string;
	modelName: string | null;
	settings: ModelSettingsOverlay;
	sortOrder?: number | null;
	createdAt: string;
	updatedAt: string;
}

// ─── Provider errors ──────────────────────────────────────────────────

/**
 * Stable category for a provider/LLM execution failure. Carried on the wire in
 * two places so the UI can show category-appropriate feedback instead of raw
 * HTTP text: (1) the SSE `error` event `{ message, category }` on the streaming
 * endpoints, and (2) the JSON error body `error.details.category` returned by
 * the non-streaming endpoints (`POST /api/chats/:chatId/messages`).
 *
 * The backend classifies via `classifyProviderError` (services/api) at the
 * execution boundary and the SSE/HTTP emit sites; the frontend reads it in
 * `sse-parser.ts` / `use-chat-controller.ts`. `unknown` means "no signal
 * matched — show the raw message".
 */
export type ProviderErrorCategory =
	| "network"
	| "authentication"
	| "subscription_required"
	| "rate_limit"
	| "invalid_request"
	| "server_error"
	| "timeout"
	| "aborted"
	| "empty_response"
	| "parse_error"
	// ── ChatGPT plan route states (SUBSCRIPTION_OAUTH_SIWC wave 3 item 6) ──
	// Classified by the provider's typed `subscription_sharing_*` codes and by
	// VT's own typed SIWC failures; one code and status shape survives the
	// pre-stream JSON, SSE (`response.failed`), and account roads. An ordinary
	// rate limit stays `rate_limit` — a plan limit is never a transient
	// "try again later" state.
	| "plan_usage_limit"
	| "plan_authorization"
	| "plan_consent_required"
	| "plan_ineligible"
	| "plan_unsupported"
	| "plan_provider_unavailable"
	| "plan_helper_unavailable"
	| "unknown";

/**
 * The ChatGPT plan route's recovery states, one wire code each:
 *
 * - `plan_usage_limit` — the ChatGPT plan usage window is exhausted
 *   (provider `subscription_sharing_usage_limit_exceeded`, HTTP 429, or the
 *   same code mid-stream in a `response.failed` frame). Recovery: the official
 *   **Manage usage** action (`https://chatgpt.com/settings/usage`) — never a
 *   guessed reset time, never an automatic retry or silent replay. Automatic
 *   retries treat this state as terminal.
 * - `plan_authorization` — revoked or expired authorization (provider
 *   `subscription_sharing_invalid_user`, the token manager's
 *   `needs_sign_in`/`terminal_grant` outcomes). Recovery: **Sign in again**
 *   with the saved registration; do not loop OAuth.
 * - `plan_consent_required` — a permission the user must grant deliberately:
 *   the plan scope was never granted (identity-only credential) or background
 *   use is not permitted for the binding. Recovery: an explicit consent
 *   action, not an automatic re-attempt.
 * - `plan_ineligible` — the account/workspace cannot use the plan route
 *   (provider `subscription_sharing_user_not_eligible`). Recovery: explain;
 *   never loop sign-in.
 * - `plan_unsupported` — the input, capability, or route is not supported on
 *   the plan route (provider `subscription_sharing_unsupported_capability` /
 *   `subscription_sharing_route_not_supported`, VT's pre-request tool
 *   refusal). Recovery: drop the offending input; never retry the same body.
 * - `plan_provider_unavailable` — a temporary provider failure (provider
 *   `subscription_sharing_usage_unavailable` / `subscription_sharing_user_unavailable`,
 *   transient token outcomes). Recovery: bounded retry allowed — this is the
 *   ONE plan state that keeps the SDK's bounded retry.
 * - `plan_helper_unavailable` — the local-helper link is unavailable
 *   (reserved for the wave-4 helper transport; until then only the pre-helper
 *   gates route here). Recovery: **Reconnect helper**.
 */

// ─── Persona ───────────────────────────────────────────────────────────

/**
 * Canonical persona shape — the single source of truth for the backend
 * (returned by `PersonaRuntime.list/create/duplicate`, used as
 * `SessionSnapshot.persona`) and the frontend alike.
 */
export interface PersonaRecord {
	id: string;
	name: string;
	description: string;
	pronouns: string | null;
	/** Structured pronoun declensions (custom case only); null for presets and unset. */
	pronounForms: PronounForms | null;
	avatarAssetId: string | null;
	avatarFullAssetId: string | null;
	avatarCropJson: string | null;
	avatarExt: string | null;
	avatarFullExt: string | null;
	defaultForNewChats: boolean;
	/** Vision-generated appearance description of the avatar. Null = undescribed. */
	avatarDescription: string | null;
	/** Whether the avatar appearance is injected into the prompt. */
	includeAvatarInPrompt: boolean;
	/** ISO timestamp of the last row update; avatar cache-bust key (symmetric with `CharacterRecord.updatedAt`). */
	updatedAt: string;
}

// ─── TTS ──────────────────────────────────────────────────────────────

/** TTS profile as sent to the client — security projection of the stored
 *  domain row (mirrors `ClientProviderProfileRecord`): the secret lives in
 *  the typed api_key column (TE2-16) and is reported as `hasStoredApiKey`;
 *  `config` never carries it. The projection lives here so BOTH sides
 *  compile against the same wire truth (drift = compile error, not runtime
 *  bug). */
export interface ClientTtsProfileRecord {
	id: string;
	name: string;
	backend: import("@vibe-tavern/domain").TtsBackendSlug;
	/** Backend-specific bag — never carries the apiKey (see {@link hasStoredApiKey}). */
	config: Record<string, unknown>;
	/** True when the typed api_key column holds a non-empty key. */
	hasStoredApiKey: boolean;
	/** Optional providerProfiles.id link — key + baseUrl resolve server-side
	 *  at synthesis/test time (TE2-16); the provider key never crosses either. */
	providerRef: string | null;
	/** Provider profile name whose endpoint auto-matches (default-on key
	 *  reuse) — UI hint only; the key itself never crosses the boundary. */
	autoKeyProviderName: string | null;
	voiceId: string;
	narratorVoiceId: string | null;
	lang: string;
	sortOrder: number;
	isDefault: boolean;
	createdAt: string;
	updatedAt: string;
}

// ─── Speech-to-text ───────────────────────────────────────────────────

/** Client-facing STT profile record (STT_PLAN ST-5b) — the TE2-16 wire
 *  projection of the stored SttProfile: the secret lives in the typed
 *  `api_key` column and is reported as `hasStoredApiKey`; `config` comes
 *  back exactly as stored (never carried a key; ST-1). The endpoint-matching
 *  hint mirrors ClientTtsProfileRecord.autoKeyProviderName. */
export interface ClientSttProfileRecord {
	id: string;
	name: string;
	backend: import("@vibe-tavern/domain").SttBackendType;
	/** Backend-specific config — carries NO secret (see {@link hasStoredApiKey}). */
	config: Record<string, unknown>;
	/** True when the typed api_key column holds a non-empty key. */
	hasStoredApiKey: boolean;
	/** Provider profile name whose endpoint auto-matches (default-on key
	 *  reuse) — UI hint only; the key itself never crosses the boundary. */
	autoKeyProviderName: string | null;
	/** ST-7 capability seam — never true for the v1 pure-ASR backends. */
	emotionAnnotation: boolean;
	/** The fallback pointer (store-maintained invariant, at most one). */
	isDefault: boolean;
	createdAt: string;
	updatedAt: string;
}

// ─── Chat ──────────────────────────────────────────────────────────────

/** Sidebar chat-list entry. `characterId` is branded on the wire. */
export interface ChatListItem {
	id: ChatId;
	title: string;
	characterId: CharacterId;
	characterName: string;
	subtitle: string;
	activeBranchLabel: string;
	/** Chat mode — drives the sidebar grouping (rp chats vs co-author chats) and the AppShell surface derivation. */
	mode: ChatMode;
	messageCount: number;
	/** ISO timestamp of the most recent message in the active branch; falls back to `updatedAt` when the branch is empty. Drives the "recent" sort for chats and characters. */
	lastMessageAt: string;
	updatedAt: string;
}

/** Character entry in the sidebar / build-mode character list. */
export interface CharacterListEntry {
	id: string;
	name: string;
	subtitle: string;
	tags: string[];
	avatarAssetId: string | null;
	avatarFullAssetId: string | null;
	avatarCropJson: string | null;
	avatarExt: string | null;
	avatarFullExt: string | null;
	/** Bumped on every avatar upload; used as the `?v=` cache-buster. */
	updatedAt: string;
}

/**
 * Scene history-backfill run status. `processed` is the durable cursor;
 * `current` is the item generating right now (in-memory only, null after a
 * restart until the run reattaches).
 */
export interface SceneBackfillStatus {
	runId: string;
	chatId: string;
	mode: SceneBackfillMode;
	status: SceneBackfillRunStatus;
	total: number;
	processed: number;
	current: { messageId: string; variantId: string } | null;
	errors: SceneBackfillErrorEntry[];
	summary: SceneBackfillSummary | null;
	cancelRequested: boolean;
}

export type { AutoSummaryConfig, InsightsConfig };

/**
 * Active chat as sent to the client. The JSON-column fields are normalized by
 * the chat store on read, so every field is present with its default.
 */
export interface ChatDto extends Chat {
	summary: string;
	messageHistoryLimit: number;
	autoSummaryConfig: AutoSummaryConfig;
	insightsConfig: InsightsConfig;
	insightsObjectiveState: ObjectiveState;
}

// ─── Runtime / self-update ─────────────────────────────────────────────
//
// Phase enum is duplicated (by name) between the backend orchestrator and
// this wire-type file. That is intentional: the backend keeps its runtime
// values narrow and private to its own module, while this file owns the
// shapes the SPA deserialises. The backend maps its internal phase into
// RuntimeUpdateStatus.phase before serialising; if the two drift, the
// frontend's exhaustive switch will fail to typecheck.

export type RuntimeInstallKind = "standalone" | "inno-setup" | "docker" | "npm" | "android" | "dev";

export interface RuntimeInfo {
	currentVersion: string;
	canSelfUpdate: boolean;
	installKind: RuntimeInstallKind;
}

/**
 * Why the server answered the way it did. Distinguishing these is the point of
 * moving the check server-side: "there is no build for your architecture" is a
 * different problem from "GitHub is unreachable", and the browser could not
 * tell them apart.
 */
export type RuntimeUpdateCheckReason =
	| "up-to-date"
	| "update-available"
	| "offline"
	| "no-asset-for-platform"
	| "unsupported-install";

export interface RuntimeUpdateCheck {
	available: boolean;
	currentVersion: string;
	latestVersion: string | null;
	latestTag: string | null;
	releaseUrl: string | null;
	releaseNotes: string;
	canSelfUpdate: boolean;
	installKind: RuntimeInstallKind;
	reason: RuntimeUpdateCheckReason;
}

export type RuntimeUpdatePhase =
	| "idle"
	| "checking"
	| "preflight"
	| "downloading-archive"
	| "downloading-sums"
	| "verifying"
	| "extracting"
	| "swapping"
	/** npm channel only — `bun add -g` is one opaque step with no byte progress. */
	| "installing-package"
	| "done"
	| "error";

export type RuntimeUpdateFailureKind = "soft" | "fatal";

export interface RuntimeUpdateFailure {
	kind: RuntimeUpdateFailureKind;
	message: string;
	phase: RuntimeUpdatePhase;
	stack: string | null;
	raw: string | null;
}

export interface RuntimeDownloadProgress {
	receivedBytes: number;
	totalBytes: number | null;
}

export interface RuntimeUpdateStatus {
	phase: RuntimeUpdatePhase;
	startedAt: number | null;
	currentVersion: string;
	targetVersion: string | null;
	downloadProgress: RuntimeDownloadProgress | null;
	error: RuntimeUpdateFailure | null;
}

export interface RuntimeVersionInfo {
	version: string;
}

export interface RuntimeTriggerResult {
	accepted: boolean;
	reason?: string;
}

// ─── Provider quota ────────────────────────────────────────────────────

/**
 * Response of `GET /api/providers/:providerId/quota-capability`.
 *
 * Answers "can this profile be tracked at all, and by what". `capabilityId` /
 * `capabilityVersion` / `pollIntervalMs` are non-null exactly when `kind` is
 * pollable (`windowed` or `balance`); `reason` is non-null exactly when it is
 * `none`. No endpoint or credential material is ever included.
 */
export interface ProviderQuotaCapabilityRecord {
	providerProfileId: string;
	kind: ProviderQuotaKind;
	capabilityId: string | null;
	capabilityVersion: number | null;
	pollIntervalMs: number | null;
	reason: ProviderQuotaNoneReason | null;
}

/**
 * Response of `GET /api/providers/:providerId/quota` and of a successful
 * `PUT /api/providers/:providerId/quota-config`.
 *
 * `config` is always present — a profile with no persisted row reports its
 * capability kind's defaults. `snapshot` is null until the first successful
 * poll, and `lastError` is non-null when the most recent poll failed; the two
 * are independent (a stale snapshot alongside a fresh error is normal).
 */
export interface ProviderQuotaRecord {
	providerProfileId: string;
	config: ProviderQuotaConfig;
	snapshot: ProviderQuotaSnapshot | null;
	lastError: ProviderQuotaErrorKind | null;
	/** When the stored poll result was last written; null when nothing is stored. */
	updatedAt: string | null;
	/**
	 * Local VT `:free`/free-router dispatch count for the current key revision
	 * and UTC day when no current valid OpenRouter `/key` daily counter exists.
	 */
	openRouterFreeAttempts?: OpenRouterLocalFreeAttempts;
}

// ─── Interactive experience (tester response fragments) ─────────────────────

/**
 * One roster seat's legal actions at an interactive test run's final state
 * (EXPERIENCE_TURN_LEGALITY_DIAGNOSTICS_REPORT step 3). Backend-produced; the
 * frontend renders it as the per-seat legality matrix so "the human seat has
 * ZERO actions" is a first-class fact instead of an empty list only the
 * projection viewer shows — the classic seat-mapping bug (state ids that never
 * match the roster ids) is visible at a glance.
 */
export interface ExperienceSeatLegality {
	participantId: string;
	label: string;
	/** Who controls the seat (`human` / `script` / `model`). */
	controller: ExperienceController;
	/** Deduped legal action types for this seat, in descriptor order. Empty
	 *  when the seat cannot act at this state — or cannot EVER act (the
	 *  seat-mapping bug). */
	actionTypes: string[];
	/** Legal-action descriptor count for this seat (pre-dedup). */
	count: number;
	/** Present only when `actions()` failed for this seat's viewer: the kernel
	 *  error message. Distinguishes "cannot act" from "blew up". */
	error?: string;
}

/**
 * The per-seat legality matrix at a run's final state. `turnOwners` lists the
 * participantIds whose legal set is non-empty — the seats that currently own
 * the turn; empty on a terminal status (seats may still advertise post-game
 * actions like a rematch offer, which the per-seat entries keep showing).
 */
export interface ExperienceSeatLegalityMatrix {
	seats: ExperienceSeatLegality[];
	turnOwners: string[];
}
