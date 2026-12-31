/**
 * The agent-host registry (AGENT_SHELL_PLAN, Wave 2 / AS-5) — the FRONTEND
 * counterpart of the backend agent-kind registry
 * (`services/api/src/domain/agent/agent-kind-registry.ts`): an
 * insertion-ordered Map of per-kind host descriptors, `registerAgentHost()`
 * returning an UNSUBSCRIBE, and a typed getter. Host modules self-register at
 * module init; the composition root side-effect-imports each built-in host
 * module so the registry is populated at startup (AS-6 wires the experience
 * host).
 *
 * A host descriptor is everything the generic agent shell needs to render a
 * kind WITHOUT kind-switches: the i18n KEY table (keys, not strings — the
 * shell resolves them through `useT`), the buffer specs, the transport
 * (every send/observe API call, AS-6c-i), the optional editor
 * pane (absent = chat-only host), the send-options builder, the optional
 * toolbar/mobile slots, and the per-recordType fallback-card renderers for
 * record proposals.
 */
import type { ComponentType, ReactNode } from "react";
import type {
  AgentChatSessionDeleteResult,
  AgentReviewSnapshot,
  AgentThreadEventWire,
  ExperienceCopilotLaunchContext,
  ExperienceCopilotContextLink,
  ExperienceCopilotStep,
  ExperienceCopilotThreadWire,
  RecordProposal,
} from "@vibe-tavern/api-contracts";
import type { AgentPlanOwner, AgentThreadOwner, Attachment } from "@vibe-tavern/domain";
import type Resources from "../i18n/resources.js";
import type { AgentComposerDispatch } from "./agent-composer-dispatch.js";
import type { AgentToolActivity } from "../stores/agent-turn-store.js";
import type { ProviderProfileRecord } from "../api/types.js";
// AS-6c-i: type-only — the thread-scoped transport members mirror today's
// experience client fns exactly (the compiler keeps the host's delegation
// honest), so the generic shell/controller never import the kind-specific
// client. No runtime edge: these imports are erased. (The three owner-scoped
// lifecycle members take the typed owner instead — SC-0c.)
import type {
  activateExperienceCopilotSession,
  answerCopilotAsk,
  deleteCopilotTurn,
  editCopilotMessage,
  listExperienceCopilotMessages,
  renameExperienceCopilotSession,
  setExperienceCopilotContextLinks,
  streamExperienceCopilot,
} from "../api/experience-copilot-api.js";
import type { getAgentEventDetail, getAgentFeedPage } from "../api/agent-feed-api.js";
import type { getSidechatSearchPage } from "../api/sidechat-search-api.js";

/** A host tried to register under a kind that is already taken. */
export class AgentHostAlreadyRegisteredError extends Error {
  readonly code = "AGENT_HOST_ALREADY_REGISTERED";
  constructor(readonly kind: string) {
    super(`Agent host "${kind}" is already registered.`);
    this.name = "AgentHostAlreadyRegisteredError";
  }
}

/** No host is registered under the requested kind. */
export class UnknownAgentHostError extends Error {
  readonly code = "UNKNOWN_AGENT_HOST";
  constructor(readonly kind: string) {
    super(`No agent host registered under "${kind}".`);
    this.name = "UnknownAgentHostError";
  }
}

/**
 * The agent-kind id. Today only `"experience"` is registered (the
 * experience host in `build/editors/copilot/experience-agent-host.tsx`); a
 * second kind arrives in AS-7+. A plain string alias — the registry keys
 * hosts by it, and the agent stores qualify their per-thread map keys
 * through {@link agentThreadKey}.
 */
export type AgentKind = string;

/**
 * The per-kind store key for an agent thread (AS-6c-ii, decision AS-5/
 * Option A: the kind parameter lands atomically with this helper and the
 * selector migration — never in a commit where store keys are still bare).
 *
 * PERSISTENCE CONTRACT: neither agent store uses zustand `persist`, but the
 * experience draft envelope (`lib/experience-copilot-draft.ts`,
 * `vt:experience-copilot-draft:<threadId>`, v2) persists per-thread review
 * state in localStorage under the LEGACY BARE threadId. Returning a prefixed
 * key for `"experience"` would orphan every pre-6c-ii draft (silent data
 * loss with zero migration code), so the experience kind keeps the bare
 * threadId and only later kinds are namespaced (`${kind}:${threadId}`).
 * Server-side keys (API/DB) stay bare always — only the in-client store
 * maps re-key.
 *
 * Single source (DRY): both agent stores and every selector call site key
 * through this function — no second hand-written derivation.
 */
export function agentThreadKey(kind: AgentKind, threadId: string): string {
  return kind === "experience" ? threadId : `${kind}:${threadId}`;
}

/**
 * The logical-identity key of a thread owner (SC-0c) — the shell's session
 * effects depend on THIS string, never on the owner object's identity, so a
 * fresh-but-equal owner literal (a wrapper re-render, a new snapshot-store
 * object) never refetches the session. Server-issued threadIds are globally
 * unique, so equal keys always mean the same owner; two branches never share
 * client state through `agentThreadKey` either way.
 */
export function agentOwnerKey(owner: AgentThreadOwner): string {
  return owner.kind === "script"
    ? `script:${owner.scriptId}`
    : `chat:${owner.chatId}:${owner.branchId}:${owner.agentKind}`;
}

/**
 * SC-0c: the one-line map-back — script-owned hosts narrow the typed owner
 * to the script id their client fns take. A chat owner here is a wiring bug
 * (the sidechat host is the chat-owned one — SC-13b), so it throws instead
 * of silently serving the wrong owner's threads.
 */
export function scriptOwnerId(owner: AgentThreadOwner): string {
  if (owner.kind !== "script") throw new Error(`Agent host cannot serve a chat-owned thread (kind "${owner.agentKind}")`);
  return owner.scriptId;
}

/**
 * SC-13b: the one-line map-back for chat-owned hosts — the twin of
 * {@link scriptOwnerId}. A script owner here is a wiring bug, so it throws
 * instead of silently serving the wrong owner's threads.
 */
export function chatOwnerTriple(owner: AgentThreadOwner): { chatId: string; branchId: string; agentKind: string } {
  if (owner.kind !== "chat") throw new Error(`Agent host cannot serve a script-owned thread (script "${owner.scriptId}")`);
  return { chatId: owner.chatId, branchId: owner.branchId, agentKind: owner.agentKind };
}

/**
 * Live draft buffers + active authoring step to send with an agent message
 * (AS-6c-ii: moved here from use-agent-controller.ts — lib importing a
 * components module is banned, which is what forced the shell's
 * `as AgentSendOptions` cast; the controller re-exports this type for
 * compatibility). The model sees the current (possibly unsaved) source and
 * knows which buffer the user is editing.
 */
export interface AgentSendOptions {
  rules?: string;
  visual?: string;
  /** AS-8b — the script kind's single LIVE `code` buffer (the merged draft the
   *  editor shows; never a stale DB read). */
  code?: string;
  /** AS-8b — the script's runtime kind, sent on the body as advisory
   *  telemetry (the STORED script kind is authoritative server-side). */
  scriptKind?: "prompt" | "dice";
  /** AS-8b — whether the `code` buffer is saved (mirrors rulesSaved). */
  codeSaved?: boolean;
  step?: ExperienceCopilotStep;
  /** AS-8e3 — the script panel's current character/persona at send time.
   *  Carried on the body so the backend renders their full cards (the old
   *  modal's scopeContext parity); absent = not sent. */
  contextCharacterId?: string;
  /** AS-8e3 — the script panel's current persona at send time (absent when
   *  the panel has none). */
  contextPersonaId?: string;
  /** The latest test/simulate digest the user sent back from the test panel
   *  (ER-14). Carried on the body as `testFeedback` and rendered as a JSON
   *  context section by the backend (surviving history compaction). */
  testFeedback?: Record<string, unknown> | null;
  /** Latest Try-panel execution context; backend tools use it verbatim. */
  launchContext?: ExperienceCopilotLaunchContext;
  reviewSnapshot?: AgentReviewSnapshot;
  rulesSaved?: boolean;
  visualSaved?: boolean;
  /** SC-18 — RP variants attached to this turn as plain (messageId,
   *  variantId) pairs (wire twin of the api-contracts `attachedVariants`;
   *  the pair carries NO selected marker — the server reads the RP's own
   *  selection at freeze time, the schema rejects anything else). Only the
   *  `sidechat-ooc` kind reads the field; the other kinds ignore it. */
  attachedVariants?: { messageId: string; variantId: string }[];
  /** Pending sidechat prompt preset identities, resolved at send time. */
  promptAttachments?: { presetId: string }[];
  /** Pending sidechat character identities, snapshotted as markdown files at send time. */
  characterAttachments?: { characterId: string }[];
  /** CA-4e3 — the composer's draft attachments for this turn (full domain
   *  `Attachment` objects; the controller maps them onto the send body via
   *  the ONE send mapper `toSendAttachment`). An attachment-only send omits
   *  `content`. Answers (ask/permission) never carry the field. */
  attachments?: readonly Attachment[];
}

export interface AgentComposerContentRefusal {
  readonly ok: false;
  readonly reason: string;
  readonly message: string | null;
}
export type AgentComposerContentInspection = Readonly<{ ok: true; content: string }> | AgentComposerContentRefusal;
export type AgentComposerContentPrepared = Readonly<{
  ok: true;
  content: string;
  /** Null keeps the ordinary sender's clearing/default behavior. */
  dispatch: AgentComposerDispatch | null;
}> | AgentComposerContentRefusal;

export interface AgentComposerContentCallbacks {
  readonly onSubmitted?: () => void;
  /** Composer clearing may follow this actual own receipt, never completion
   * or a refusal/ambiguous POST. The original row identity stays lossless. */
  readonly onSaved?: (messageId: string) => void;
}
/** Optional host-owned content source, not a second editor/draft cache. */
export interface AgentComposerContentAdapter {
  /** Stable opaque identity for useSyncExternalStore; callers never read it. */
  readonly getSnapshot: () => unknown;
  readonly subscribe: (notify: () => void) => () => void;
  /** Read-only derived display/validation; cannot lock or prepare a send. */
  readonly inspect: (typedText: string, hasAttachments: boolean) => AgentComposerContentInspection;
  /** Synchronously freezes one send before any draft or attachment clearing.
   * Callbacks belong only to a non-null ticket's own attempt/actual save. */
  readonly prepare: (typedText: string, hasAttachments: boolean, callbacks?: AgentComposerContentCallbacks) => AgentComposerContentPrepared;
}

/**
 * The minimal-plus-live context a host descriptor receives. AS-5 shipped
 * only { ownerId, scriptId } (deliberately narrow); SC-0c typed the owner
 * ({ owner, scriptId }); AS-6b2 grew it with the
 * live thread/streaming state and the shell↔host bridge the split shell
 * needs — hosts still receive, they never construct it.
 */
export interface AgentHostContext {
  /** SC-0c: the typed thread owner — hosts narrow it back to a script id in
   *  one line (`scriptOwnerId`) where their client fns need one. */
  owner: AgentThreadOwner;
  scriptId?: string;
  /** AS-6b2: the live thread the shell renders (null while the session
   *  loads) — buffer hosts key review rounds and draft persistence by it. */
  threadId: string | null;
  /** Current optimistic context selections. */
  contextLinks?: readonly ExperienceCopilotContextLink[];
  /** AS-6b2: true while the host's turn is streaming — freeze/lock
   *  affordances and the review-enable gate read it. */
  isSending: boolean;
  /** The pane supplies its canonical ask mode when rendering composer slots. */
  answeringAsk?: boolean;
  /** AS-6b2: the wrapper's host-specific props, opaque to the shell — the
   *  host narrows the type at its own boundary (wrapper and host are a
   *  pair; the shell only forwards). */
  hostProps?: unknown;
  /** AS-6b2: the live shell↔host bridge — the host's editor pane registers
   *  its session handle here, host surfaces prefill the chat input. */
  bridge: AgentHostBridge;
}

/** One named buffer the host's editor pane edits (label resolved via i18n). */
export interface AgentHostBufferSpec {
  id: string;
  labelKey: AgentI18nKey;
  language: string;
}

/**
 * AS-6b2: the live handle a host's editor pane assigns to
 * {@link AgentHostBridge.session} every render. `onBeforeSend` runs inside
 * the controller's re-entrancy guard and may await durable review writes
 * before the turn store is cleared; `buildSendOptions`
 * returns the host's per-turn send options (AS-6c-ii: typed — the options
 * type lives in this registry now, so no narrowing cast is needed).
 */
export interface AgentHostSessionHandle {
  onBeforeSend: (threadId: string, signal: AbortSignal) => void | Promise<void>;
  buildSendOptions: () => AgentSendOptions;
}

/**
 * AS-6b2: the stable mutable bridge the shell owns and hands the host through
 * {@link AgentHostContext}. The host's editor pane assigns `session` during
 * its render (latest-render closures — the same ref pattern the shell's
 * capture-dangling code already used); the shell reads it at send time.
 * `setInputPrefill` hands text from a host surface (e.g. a "send to
 * copilot" button) to the chat input — object identity is the trigger.
 */
export interface AgentHostBridge {
  session: AgentHostSessionHandle | null;
  setInputPrefill: (prefill: { text: string } | null) => void;
}

/** Props a per-recordType record-proposal renderer receives. SC-13a: the card
 *  resolves against its thread (accept/reject land in SC-13c), so the thread
 *  id rides the props — the fallback ignores it until then.
 *  2026-11 remount-resurrection guard: onResolved fires after the row's
 *  status changed SERVER-side (successful apply/reject, or the typed 409
 *  another tab's resolution produced) — the host patches its live-feed
 *  cache, whose stale pending copy otherwise shadows the refetched history
 *  on remount (AgentMessageList dedupes by toolCallId, live wins). */
export interface RecordProposalCardProps {
  proposal: RecordProposal;
  threadId: string;
  onResolved?: (proposal: RecordProposal) => void;
}

/**
 * AS-6c-i: the TRANSPORT seam — every API call the generic shell and its
 * controller make to send and observe agent turns, so neither imports a
 * kind-specific client. Each member's type mirrors the experience client fn
 * it delegates to today (`api/experience-copilot-api.ts`), which makes the
 * host's delegation compiler-checked — until AS-6c-ii's kind parameter +
 * type unification generalize these behind per-kind wire types.
 */
export interface AgentHostTransport {
  /** Server-owned run lifecycle. Built-in hosts all wire this; transports for
   * embedded/synchronous clients may omit background-run support. */
  runs?: typeof import("../api/agent-run-api.js").agentThreadRuns;
  /** Stream one agent turn for a thread (the send path). */
  sendStream: typeof streamExperienceCopilot;
  /** Answer a pending `ask_user` question — the split-turn continuation
   *  (no new user row; the answer replaces the awaiting tool-result row). */
  answerAsk: typeof answerCopilotAsk;
  /** AP-10: delete the turn resolved around a message id (`POST
   *  .../turns/delete`) — the turn-action row's delete. REQUIRED (not
   *  optional like `listEvents`): a host that forgets it is a compile break,
   *  not a silent no-op. Hosts pass their thread-scoped client fn (the
   *  script host its own twin — structurally identical, so it stays
   *  assignable to this `typeof`). The fetch itself stays in the API
   *  client; the controller refetches on settle through `onTurnSettled`. */
  deleteTurn: typeof deleteCopilotTurn;
  /** AP-31: edit ONE assistant text row's text in place (`PATCH
   *  .../messages/:messageId` — AP-30's route): replaces the stored content,
   *  nothing regenerated. REQUIRED like `deleteTurn` (a host that forgets
   *  it is a compile break, not a silent no-op); hosts pass their
   *  thread-scoped client fn (the script host its own twin — structurally
   *  identical, so it stays assignable to this `typeof`). The controller
   *  settles+refetches on success through `onTurnSettled` (the delete's
   *  refetch); a failure settles nothing. */
  editMessage: typeof editCopilotMessage;
  /** The single active thread for an owner, or null when none exists.
   *  SC-0c: takes the typed owner (chat owners route to the SC-0b client,
   *  script owners map back to the script id in one line). */
  getActiveThread: (owner: AgentThreadOwner) => Promise<ExperienceCopilotThreadWire | null>;
  /** All messages for a thread, oldest → newest. */
  listMessages: typeof listExperienceCopilotMessages;
  /** SC-19b: a thread's frozen context events in merged-timeline order
   *  (`GET /api/agent/threads/:threadId/events`) — the shell fetches it
   *  whenever it refetches messages and renders each event as a timeline
   *  separator around the feed. OPTIONAL: only the sidechat host wires it;
   *  hosts without the member render exactly as today (no separators). */
  listEvents?: (threadId: string) => Promise<AgentThreadEventWire[]>;
  /** AFP-12: the ADDITIVE paged feed/detail read family
   *  (`api/agent-feed-api.ts` — thread-scoped, one client for every kind).
   *  OPTIONAL and ATOMIC (both members or neither): a transport without it
   *  keeps the legacy full-list fallback (`listMessages` + `listEvents`)
   *  until explicitly migrated, and a host can never serve summaries whose
   *  details it cannot open. The built-in hosts wire the client fns by
   *  IDENTITY — no wrapper — so the paged path never falls back to a
   *  full-thread fetch (AFP-13/14 build the windowed consumer on top). */
  feed?: {
    page: typeof getAgentFeedPage;
    detail: typeof getAgentEventDetail;
  };
  /** SQC-4: bounded selected-session search, independently opt-in (sidechat
   * only today). Omission preserves existing hosts and legacy reads; it is
   * never emulated by downloading or filtering listMessages/feed results. */
  search?: typeof getSidechatSearchPage;
  /** Archive the current active thread (if any) and start a fresh one. */
  startSession: (owner: AgentThreadOwner, title?: string) => Promise<ExperienceCopilotThreadWire>;
  /** All sessions (active + archived) for an owner, newest first. */
  listSessions: (owner: AgentThreadOwner) => Promise<ExperienceCopilotThreadWire[]>;
  /** Resume an archived session (archiving its active sibling, if any), or
   *  a no-op when already active. Null when the thread does not exist. */
  activateSession: typeof activateExperienceCopilotSession;
  /** Rename a session (empty title clears to the auto-numbered fallback).
   *  Null when the thread does not exist. */
  renameSession: typeof renameExperienceCopilotSession;
  /** Delete one session within this owner and return the authoritative
   *  surviving list and active thread. All built-in hosts wire this
   *  (`sidechat-ooc`, `experience`, `script`); optional only for embedded or
   *  test transports that omit session deletion. */
  deleteSession?: (owner: AgentThreadOwner, threadId: string) => Promise<AgentChatSessionDeleteResult>;
  /** Full-replace a thread's pinned-context links (max 64, schema-enforced). */
  setContextLinks: typeof setExperienceCopilotContextLinks;
}

/**
 * The context a host's optional model default sees (SIDECHAT_PLAN SC-0e).
 * The shell validates the proposal (a dangling profile id falls through),
 * so the hook only proposes — it never touches the network and must stay pure.
 */
export interface AgentDefaultModelContext {
  /** The typed thread owner the shell renders for. */
  owner: AgentThreadOwner;
  /** The currently available provider profiles (for proposal-time checks). */
  profiles: ProviderProfileRecord[];
}

/**
 * The context a host's optional plan owner sees (SIDECHAT_PLAN SC-0i) — the
 * typed thread owner the shell renders for. Narrow on purpose (the
 * SC-0e `AgentDefaultModelContext` precedent): plan ownership derives from
 * the owner alone — thread/session state is irrelevant, and the hook must
 * stay pure (it runs on every shell render, before the session loads).
 */
export interface AgentPlanOwnerContext {
  /** The typed thread owner the shell renders for. */
  owner: AgentThreadOwner;
}

/**
 * One host-proposed model binding (SIDECHAT_PLAN SC-0e) — the provider the
 * kind prefers plus, optionally, the model on it. Both ids are validated
 * against the live lists by the shell; unknown ids are ignored.
 */
export interface AgentDefaultModelBinding {
  providerProfileId: string;
  modelName?: string | null;
}

/**
 * AS-6c-i: re-exported so the controller (and any transport consumer) types
 * its stream callbacks and ask answers through the registry instead of the
 * experience client — the single spelling stays the client's (wire types are
 * untouched by AS-6c-ii; per-kind wire types arrive with a later unit).
 */
export type { CopilotAskAnswerInput, CopilotPermissionAnswerInput, CopilotAnswerInput, CopilotStreamOpts } from "../api/experience-copilot-api.js";

/** A strict i18n key — the generated en-locale union (`i18n/resources`), so a
 *  typo'd key in a host descriptor is a compile error, same as a literal `t()`
 *  call. The descriptor fields below carry KEYS, never translated strings. */
export type AgentI18nKey = keyof Resources["en"];

/**
 * AP-2: per-host message markup — which Markdown variant the shell renders
 *  for this kind's bubbles (`rp-colors` → `agent-rp`: RP colors without RP
 *  sizes, the sidechat; `plain` → `agent-plain`: plain typography, the two
 *  buffer hosts). Required on every descriptor, so a host that forgets it
 *  is a compile break, not a silent default.
 */
export type AgentMessageMarkup = "rp-colors" | "plain";

/**
 * SC-16: one per-message action rendered under ASSISTANT bubbles only (user
 *  bubbles never carry actions). The label key resolves through `useT` (the
 *  tooltip + aria-label), the icon is an `Icons.*` entry, and the handler
 *  receives the message text. The block renders the row only when the array
 *  is present and non-empty — hosts that omit it render byte-identically.
 */
export interface AgentMessageAction {
  labelKey: AgentI18nKey;
  icon: ComponentType<{ className?: string }>;
  onSelect: (text: string) => void;
  testId: string;
}

/**
 * SC-0g: where a host's assistant-profile choice is written — the single
 * seam the shared profile modal branches on (no kind literal in the shell).
 * Script-owned hosts write `scripts.copilot_profile_id` (the modal's
 * long-standing single action); chat-owned hosts write the (chat, kind)
 * settings row ("use here") or the kind default ("use by default").
 * Existing hosts are `script` (adding the field changes no behavior — the
 * script modal path is byte-identical).
 */
export type AgentProfileAssignment = { target: "script" } | { target: "chat" };

/** Everything the generic shell needs to host one agent kind. */
export interface AgentHostDescriptor {
  kind: AgentKind;
  /** Optional for embedded hosts without app navigation; every built-in host
   * supplies this destination for background-run notification actions. */
  open?: (owner: AgentThreadOwner) => void | Promise<void>;
  /** i18n KEYS (not strings) — the shell resolves them through `useT`. */
  i18n: {
    title: AgentI18nKey;
    /** AP-17: the kind's heading label key (RU: the mini-apps / scripts /
     *  sidechat kind labels) — the strip/modal kind heading the shell renders
     *  beside the host-neutral `title` ("AI assistant"), so a surface listing
     *  the kinds never hand-types the label. Required on every descriptor
     *  (AP-2 pattern): a host that forgets it is a compile break, not a
     *  silent fallback. Rendered by AP-18; nothing reads it yet. */
    kindLabel: AgentI18nKey;
    subtitle?: AgentI18nKey;
    placeholder: AgentI18nKey;
    loading: AgentI18nKey;
    emptyTitle: AgentI18nKey;
    /** Optional per-kind empty-chat subtitle key (AS-8c3a): the shell
     *  resolves it through `useT` and passes the string to the message
     *  list's `emptySub` prop — omitted falls back to the shared
     *  `agent_subtitle` line the list rendered before this seam existed. */
    emptySub?: AgentI18nKey;
    /** AS-6b2: the mobile tab-row back chevron's aria-label key. Optional —
     *  a host that omits it renders no chevron even when `onBack` is passed
     *  (the chevron is folded into the tab-bar row, which a chat-only host
     *  does not render at all). */
    mobileBackLabelKey?: AgentI18nKey;
  };
  /** AP-17: the kind's FOUR starter-prompt keys (AGENT_SHELL_POLISH mockup
   *  §3 — the empty-session prompt chips). A fixed-length tuple, not an open
   *  array: the mockup draws exactly four per host, so the length is part of
   *  the contract and the compiler enforces it at every registration site
   *  (AP-2 required-field pattern). The shell resolves each key through
   *  `useT` and a click fills the composer (never sends) — rendered by
   *  AP-18; nothing reads this field yet. */
  starterPromptKeys: readonly [AgentI18nKey, AgentI18nKey, AgentI18nKey, AgentI18nKey];
  /** The toggleable tool keys of this kind's assistant profiles (the keys of a
   *  profile's `toolSet`). The shared profile modal renders its toggles from
   *  here, so it never branches on the kind. */
  toolKeys: readonly string[];
  /** SC-0g: where this host's profile choice is written — the modal renders
   *  its single-action (script) or dual-action (chat) variant purely from
   *  this field, never from a kind literal. */
  profileAssignment: AgentProfileAssignment;
  /** Optional `@` character pick behavior. Absent keeps persistent thread
   *  `contextLinks`; `"file"` attaches a one-turn markdown snapshot instead. */
  characterAttachmentMode?: "file";
  bufferSpecs: AgentHostBufferSpec[];
  /** AS-6c-i: the transport — the send/observe API seam. Every agent-turn
   *  call the shell (session load/switch/new/rename, context pins, message
   *  refetch) and the controller (stream + ask-answer) make goes through
   *  here, so the generic modules never import a kind-specific client. */
  transport: AgentHostTransport;
  /** Optional destination state follows real session authority, never a pane
   * remount or an inferred session. Hosts without it retain auto-creation. */
  sessionLifecycle?: {
    /** Revision changes on actual canonical ownership transitions, including
     * A-B-A transitions batched before React can mount the intermediate host. */
    ownership: { subscribe: (notify: () => void) => () => void; getSnapshot: () => number };
    onOwner: (owner: AgentThreadOwner) => void;
    onResolved: (owner: AgentThreadOwner, threadId: string | null) => void;
    allowAutoCreate: (owner: AgentThreadOwner) => boolean;
  };
  /** Read-only access to the mounted composer's actual local text. The
   * returned cleanup releases only that reader, never the draft itself. */
  bindComposerDraft?: (ctx: AgentHostContext, read: () => string) => () => void;
  /** Optional normal-message content preflight/ticket. Ask answers and other
   * action paths bypass it; absent hosts preserve their current defaults.
   * The adapter reads actual local text only when its consumer calls it. */
  composerContent?: (ctx: AgentHostContext) => AgentComposerContentAdapter;
  /** Absent = chat-only host (no editor pane). */
  renderEditorPane?: (ctx: AgentHostContext) => ReactNode;
  /** The per-turn send options. AS-6b2: the live options come from the host
   *  session via `ctx.bridge` (the descriptor is a module constant and
   *  cannot close over component state); AS-6c-ii types them as
   *  {@link AgentSendOptions} (owned by this registry). */
  buildSendOptions: (ctx: AgentHostContext) => AgentSendOptions;
  /** SC-18: the send-outcome hook — the shell calls it after every turn
   *  settles (both the composer send and the ask-answer continuation) with
   *  whether the stream completed. Lets a host clear per-turn attachments
   *  on success while keeping them for a retry on failure. Absent = the
   *  host holds no per-turn send state (both built-in script hosts omit
   *  it, so their surfaces stay byte-identical). */
  onSendSettled?: (ctx: AgentHostContext, ok: boolean) => void;
  /** SC-18: an optional row rendered inside the composer's input card above
   *  the textarea (beside the pinned-context pills) — the host's per-turn
   *  attachments (the sidechat's variant chips). Absent = no row (both
   *  built-in script hosts omit it). Pure: runs during the pane's render
   *  with its canonical ask mode; no hooks inside the function body itself
   *  (the returned component owns its hooks). */
  composerTopSlot?: (ctx: AgentHostContext) => ReactNode;
  /** AS-8e5: optional per-tool caption — the host translates a machine-shaped
   *  activity (the script `run_script_test` JSON envelope) into an i18n title
   *  key plus an optional detail line. SC-13a: the title may carry
   *  interpolation params (`titleParams`, rendered through `t(key, params)`);
   *  `detail` stays the error line — never a normal caption. Undefined = the
   *  shell keeps today's fallback (the model summary / raw tool-result text). */
  toolCaption?: (activity: AgentToolActivity) => { titleKey: AgentI18nKey; titleParams?: Record<string, string | number>; detail?: string } | undefined;
  /** SC-0e: optional per-kind model default — consulted ONLY when the kind
   *  has no usable saved binding (no row pair whose profile still exists).
   *  No built-in host defines it in this unit (both keep today's
   *  first-available fallback); it exists for future kinds (the sidechat's
   *  RP-model default lands here in SC-13). Must stay pure. */
  defaultModelBinding?: (ctx: AgentDefaultModelContext) => AgentDefaultModelBinding | undefined;
  /** SC-0i: optional plan owner — the shell's plan section (`AgentPlanSection`
   *  + the controller's `plan` tool-result feed) renders ONLY from what this
   *  hook returns. Absent = the host shows NO plan block. Both built-in hosts
   *  return their script owner (their plan section renders exactly as before
   *  this seam existed); a future chat host may return a branch owner (SC-13
   *  decides). Must stay pure — it runs on every shell render. */
  planOwner?: (ctx: AgentPlanOwnerContext) => AgentPlanOwner | undefined;
  /** SC-0j: optional kind-provided meter segment labels — existing i18n KEYS
   *  (never strings) for the `segments` the kind's metrics carry, keyed by
   *  segment key. The shell passes the map to `AgentContextMeter`, which
   *  resolves each key through `useT`. No built-in host defines it in this
   *  unit (the first consumer is the sidechat kind, Wave 1 — SC-6); absent =
   *  the meter renders its fixed system/digest/history segments as today. */
  meterSegmentLabels?: Record<string, AgentI18nKey>;
  /** AP-2: this kind's message markup — the list resolves it and the block
   *  renders the matching Markdown variant from it. */
  messageMarkup: AgentMessageMarkup;
  /** SC-16: optional message actions under assistant bubbles (absent = no
   *  row — both built-in hosts omit it, so their surfaces stay
   *  byte-identical). */
  messageActions?: AgentMessageAction[];
  toolbarSlot?: (ctx: AgentHostContext) => ReactNode;
  mobileEditTabHeader?: (ctx: AgentHostContext) => ReactNode;
  recordProposalRenderers: Record<string, ComponentType<RecordProposalCardProps>>;
}

// Insertion-ordered: registration order is the documented precedence for any
// future first-match resolution over kinds.
const hosts = new Map<string, AgentHostDescriptor>();

/**
 * Register one agent host. Throws {@link AgentHostAlreadyRegisteredError} on
 * a duplicate kind. Returns an UNSUBSCRIBE that removes THIS registration (a
 * later re-registration under the same kind survives a stale unsubscribe
 * call — the guard compares the stored descriptor by identity) — this is the
 * cleanup seam tests use; there is no registry reset.
 */
export function registerAgentHost(descriptor: AgentHostDescriptor): () => void {
  if (hosts.has(descriptor.kind)) throw new AgentHostAlreadyRegisteredError(descriptor.kind);
  hosts.set(descriptor.kind, descriptor);
  return () => {
    if (hosts.get(descriptor.kind) === descriptor) hosts.delete(descriptor.kind);
  };
}

/** The registered host under `kind` — {@link UnknownAgentHostError} if absent. */
export function getAgentHost(kind: AgentKind): AgentHostDescriptor {
  const host = hosts.get(kind);
  if (host === undefined) throw new UnknownAgentHostError(kind);
  return host;
}
