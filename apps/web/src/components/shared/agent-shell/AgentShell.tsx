import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import type {
  AgentThreadEventWire,
  ExperienceCopilotMessageWire,
  ExperienceCopilotThreadWire,
} from "@vibe-tavern/api-contracts";
import type { AgentThreadOwner } from "@vibe-tavern/domain";
import type { CopilotTodoItem } from "@vibe-tavern/api-contracts";
import { cn } from "../../../lib/cn.js";
import { Icons } from "../icons.js";
import { useT } from "../../../i18n/context.js";
import { agentOwnerKey, agentThreadKey, getAgentHost, scriptOwnerId, type AgentHostBridge, type AgentHostContext, type AgentKind } from "../../../lib/agent-host-registry.js";
import { useAgentController, type AgentSendOptions } from "./use-agent-controller.js";
import { useAgentThreadRefresh } from "./use-agent-thread-refresh.js";
import { useAgentShellFeed } from "./use-agent-shell-feed.js";
import { useAgentSessionAuthority } from "./use-agent-session-authority.js";
import { useAgentSessionDelete } from "./use-agent-session-delete.js";
import { AgentEventDetailProvider } from "./agent-event-detail.js";
import { AgentFeedFeedbackProvider } from "./agent-feed-scroller.js";
import { useVisibleAgentThread } from "../../../lib/agent-run-visibility.js";
import { useAgentPlan } from "../../../hooks/use-agent-plan.js";
import { useAgentModelBinding } from "./use-agent-model-binding.js";
import { useAgentPresetCatalog } from "./use-agent-preset-catalog.js";
import { useCopilotContext } from "../../../hooks/use-copilot-context.js";
import { listPersonas } from "../../../api/persona-api.js";
import { listAllLorebooks } from "../../../api/lorebook-api.js";
import { listAllScripts } from "../../../api/script-api.js";
import { listCopilotSkills } from "../../../api/copilot-skill-api.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { useAgentShellMobileTab } from "./use-agent-shell-mobile-tab.js";
import type { MentionAutocompleteItem } from "../mention-autocomplete-query.js";
import { AgentChatPane } from "./AgentChatPane.js";
import { AgentShellModals } from "./agent-shell-modals.js";
import { AgentProfileChip } from "./AgentProfileChip.js";
import { useAgentEmptyProfile } from "./use-agent-empty-profile.js";
import { useAgentInputPrefill } from "./use-agent-input-prefill.js";
import { useAgentCallDirector } from "./use-agent-call-director.js";
import { AgentShellTabButton } from "./AgentShellTabButton.js";
import { AgentShellDesktopTwoPane } from "./desktop-two-pane.js";
import { useAgentContextLinks } from "./use-agent-context-links.js";
import { useAgentCharacterAttachments } from "./use-agent-character-attachments.js";

/**
 * AgentShell (AGENT_SHELL_PLAN AS-6b2) — the GENERIC two-pane agent surface
 * every host reuses: chat-left (sessions, context, meter, todo + plan, feed,
 * input) and host-right (the host descriptor's editor pane). Extracted from
 * `ExperienceCopilotShell` with the mini-app's behavior byte-identical; the
 * experience-specific editor pane lives in the `experience` host module
 * (experience-agent-host.tsx).
 *
 * HOST CONTRACT (lib/agent-host-registry.ts): the shell knows a host ONLY
 * through its descriptor — the i18n key table (loading/empty states, the
 * mobile back label), `renderEditorPane(ctx)` (absent = CHAT-ONLY host: the
 * chat pane takes the full width and the mobile tab row is not rendered at
 * all), and `buildSendOptions(ctx)` fed from the live bridge session. The
 * BRIDGE (AgentHostBridge) is the shell↔host live seam: the host's editor
 * pane registers a session handle (dangling-review capture before each send
 * + the per-turn send options), and host surfaces prefill the chat input.
 *
 * Responsive pattern mirrors `CoauthorMode`: on mobile BOTH panes stay
 * MOUNTED across tab switches (only `hidden` toggles) so the CodeMirror
 * editor and the chat scroll positions survive. The shell owns NO canonical
 * buffer text — buffers are host props; the shell holds only session state
 * (threadId / messages / loading / error), the UI-only mobile tab selection,
 * and the profile modal open flag — the per-kind provider/model selection
 * lives in `use-agent-model-binding.ts` (SC-0e) and is only consumed here.
 *
 * Thread ids stay bare on the server; client stores use agentThreadKey.
 * An owner change remounts the session view so late reads/settles from the
 * previous owner cannot enter the new owner's local session or host bridge.
 */

export interface AgentShellProps {
  /** The registered host kind driving this shell (`getAgentHost(kind)`). */
  kind: AgentKind;
  /** False for a mounted but hidden host (closed pane/nonselected mobile tab). */
  visible?: boolean;
  /** The typed thread owner — both script hosts pass
   *  `{ kind: "script", scriptId }` (the unsaved mini-app draft passes its
   *  local draft id here, exactly as it passed it as `ownerId` before). */
  owner: AgentThreadOwner;
  isMobile: boolean;
  /** E6: mobile back-navigation affordance (a ← chevron folded into the
   *  tab-bar row). Desktop never passes it. Requires the host's
   *  `mobileBackLabelKey` to render. */
  onBack?: () => void;
  /** E6: the edit tab needs saving (dirty or save failed) — badge dot on the
   *  Edit tab while the user is on Chat, one-shot pulse on the clean→dirty
   *  edge. Mobile-only by design. */
  editTabDirty?: boolean;
  /** E6: management cluster rendered at the top of the mobile Edit tab.
   *  Desktop never passes it. */
  editTabHeader?: ReactNode;
  /** The agent profile assigned to this owner (`scripts.copilotProfileId`),
   *  or null (built-in seed). Drives the gear button's settings summary. */
  assignedProfileId?: string | null;
  /** Host-specific props, opaque to the shell — forwarded through
   *  `AgentHostContext.hostProps` to renderEditorPane/buildSendOptions. */
  hostProps?: unknown;
}

/** AFP-14: stable empty array for the paged path's unused legacy events prop
 *  — a fresh `[]` per render would re-run the list's model memo every shell
 *  render (LAG-3's contract). */
const EMPTY_PAGED_EVENTS: readonly AgentThreadEventWire[] = [];

export function AgentShell(props: AgentShellProps) {
  return <AgentShellSession key={`${props.kind}:${agentOwnerKey(props.owner)}`} {...props} />;
}

function AgentShellSession({
  kind,
  visible = true,
  owner,
  isMobile,
  onBack,
  editTabDirty = false,
  editTabHeader,
  assignedProfileId = null,
  hostProps,
}: AgentShellProps) {
  const host = getAgentHost(kind);
  // AS-6c-i: the transport seam — every send/observe API call below goes
  // through the descriptor, so this shell imports no kind-specific client.
  const transport = host.transport;
  const { t } = useT();

  // ── Session lifecycle state ──────────────────────────────────────────────
  const [threadId, setThreadId] = useState<string | null>(null);
  useVisibleAgentThread(kind, threadId, visible);
  const [messages, setMessages] = useState<ExperienceCopilotMessageWire[]>([]);
  // SC-19b: the thread's frozen context events (merged-timeline order) —
  // fetched whenever messages refetch, rendered as separators by the list.
  // A host without `transport.listEvents` leaves this empty forever, so its
  // feed renders exactly as today.
  const [events, setEvents] = useState<AgentThreadEventWire[]>([]);
  const [sessions, setSessions] = useState<ExperienceCopilotThreadWire[]>([]);
  const deletedIdsRef = useRef<Set<string>>(new Set());
  const [sessionLoading, setSessionLoading] = useState(true);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [mentionCatalog, setMentionCatalog] = useState<MentionAutocompleteItem[]>([]);
  // ── Session checklist todo (TAG-8, restored PM-7) ──────────────────────
  // The thread wire's `todo` — the session checklist living BESIDE the plan.
  // Held ONLY to seed the turn store's `todoByThread` via the controller
  // (TAG-7 effect); the live truth is the store (`todo` tool updates it).
  const [threadTodo, setThreadTodo] = useState<CopilotTodoItem[] | undefined>(undefined);
  // ── Agent plan (PM-6, EXPERIENCE_COPILOT_PLAN_MODE_PLAN) ─────────────────
  // ONE plan per owner (the `agent_plans` / `agent_branch_plans` row), the
  // durable document that survives sessions: the model maintains it through
  // the `plan`/`read_plan` tools, the user through the editor modal.
  // useAgentPlan is the single web-side cache; the controller feeds `plan`
  // tool results into the SAME cache (applyPlanToolResult), and
  // AgentPlanSection renders the panel + modal from it. Session
  // switching/archiving never touches it (it is not thread state).
  // SC-0i: the plan owner comes from the host descriptor (`planOwner`), NOT
  // from the thread owner — a host without the hook (absent) shows NO plan
  // block: the section below stays unmounted and the hook performs no fetch.
  // Both built-in hosts return their script owner, so their plan section
  // renders exactly as before this seam existed. SC-13a: the script id is
  // derived ONLY for a script owner — a chat owner carries no script id
  // (`scriptOwnerId` throws for it); the chat path passes its chatId to the
  // profile modal below instead. This is the shell's ONLY owner-kind branch.
  const scriptId = owner.kind === "script" ? scriptOwnerId(owner) : undefined;
  // The session effects key on the owner's logical identity, never on the
  // object identity — a fresh-but-equal owner literal must not refetch.
  const ownerKey = agentOwnerKey(owner);
  // The transport calls read the owner through a ref: wrappers pass inline
  // literals (a new object every render), so depending on the object would
  // refetch the session on every parent re-render (ScriptEditor pins this:
  // no second `active` GET across the mobile breakpoint). The KEY carries
  // the identity (effect deps), the ref carries the value (call args) — a
  // changed key still refetches with the current owner.
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const beginSessionOperation = useAgentSessionAuthority(host, owner);

  // ── AFP-14: paged feed lifecycle (the whole wiring lives in
  //  `use-agent-shell-feed.ts`, extracted by the file-size ratchet) ─────────
  const shellFeed = useAgentShellFeed({ kind, ownerKey, threadId, transport });
  const isPagedFeed = shellFeed.isPaged;
  const pageWindows = shellFeed.pageWindows;
  const feedMessages = shellFeed.messages;
  const feedRefresh = shellFeed.refresh;
  const feedOutcome = shellFeed.outcome;
  const detailSource = shellFeed.detailSource;
  const planOwner = host.planOwner?.({ owner });
  const agentPlan = useAgentPlan(planOwner);
  // DK-13a: StoryPlanStrip in PlayModeChatPane is the single owner of `chatBranch`
  // plans on both desktop and phone, so mobile sidechat drops its duplicate
  // AgentPlanSection; script/mini-app owners (kind "script") keep their section
  // on both viewports. The shell still loads `useAgentPlan(planOwner)` for
  // starter/handoff awareness.
  const showPlanSection = planOwner?.kind !== "chatBranch";

  // Characters come from the live snapshot store (already app-wide); the other
  // four catalog sources are fetched ONCE per shell mount (best-effort — a
  // transient failure simply leaves that type out of the picker, mirroring the
  // fetchSessions swallow-with-comment style).
  const allCharacters = useSnapshotStore((s) => s.allCharacters);
  // SC-23d: the sidechat's prompt-preset arm lives in the sibling hook (the
  // file-size ratchet keeps this shell at its budget — no catalog arms inline).
  const presetCatalog = useAgentPresetCatalog(kind);
  useEffect(() => {
    let cancelled = false;
    void Promise.allSettled([listPersonas(), listAllLorebooks(), listAllScripts(), listCopilotSkills(kind)]).then(
      ([personas, lorebooks, scripts, skills]) => {
        if (cancelled) return;
        const next: MentionAutocompleteItem[] = [];
        if (personas.status === "fulfilled") {
          for (const p of personas.value) next.push({ targetType: "persona", id: p.id, label: p.name, hint: p.description || undefined });
        }
        if (lorebooks.status === "fulfilled") {
          for (const l of lorebooks.value) {
            if (!l.enabled) continue; // a disabled lorebook contributes nothing when pinned
            next.push({ targetType: "lorebook", id: l.id, label: l.name, hint: l.description || undefined });
          }
        }
        if (scripts.status === "fulfilled") {
          for (const s of scripts.value) {
            if (!s.enabled) continue; // a disabled script contributes nothing when pinned
            next.push({ targetType: "script", id: s.id, label: s.name, hint: s.description || undefined });
          }
        }
        if (skills.status === "fulfilled") {
          for (const e of skills.value.entries) next.push({ targetType: "skill", id: e.id, label: e.name, hint: e.description || undefined });
        }
        setMentionCatalog(next);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [kind]);

  // The live character list is folded in reactively (it changes as the user
  // edits/creates characters elsewhere). Fixed order: characters, personas,
  // lorebooks, scripts, skills — prompt presets append last (sidechat only,
  // from the sibling hook).
  const catalog = useMemo<MentionAutocompleteItem[]>(() => {
    const characters: MentionAutocompleteItem[] = allCharacters.map((c) => ({
      targetType: "character",
      id: c.id,
      label: c.name,
      hint: c.subtitle || undefined,
    }));
    return [...characters, ...mentionCatalog, ...presetCatalog];
  }, [allCharacters, mentionCatalog, presetCatalog]);

  const { contextLinks, setContextLinks, pinnedContext, handlePinContext, handleUnpinContext, clearSubmittedPresets } =
    useAgentContextLinks(threadId, transport, catalog);
  const characterAttachments = useAgentCharacterAttachments(ownerKey, threadId, catalog);
  const handleSelectMention = useCallback(
    (item: MentionAutocompleteItem) => {
      if (host.characterAttachmentMode === "file" && item.targetType === "character") {
        characterAttachments.addCharacter(item);
        return;
      }
      handlePinContext(item);
    },
    [host.characterAttachmentMode, characterAttachments.addCharacter, handlePinContext],
  );

  // ── Toolbar modal open state (AP-27: the gear opens the settings summary,
  //  the profile modal is its child now) ───────────────────────────────────
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);

  // ── DR-6: the header's profile chip + its own profiles modal ──────────
  //  The chip's edit-profiles row (agent_settings_edit_profiles) opens the
  //  profiles modal straight from the header (standalone — no parentBack:
  //  it was not opened from a settings surface), so the shell owns a second
  //  controlled mount beside the settings summary's child one; only one is
  //  ever open.
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  // The chip's assignment hook reads the (chat, kind) row once per mount —
  // the sibling write surfaces (the settings summary's dropdown, both
  // profiles-modal footers) hold their own hook instances, so their writes
  // are invisible to the chip until it re-reads. Both surfaces are MODALS
  // (the chip is occluded while either is open), so bumping this epoch on
  // their close — remounting the chip with a fresh read — is enough to
  // keep the always-visible label correct; the modals themselves are
  // untouched (their own surfaces re-read on open, as before).
  const [profileChipEpoch, setProfileChipEpoch] = useState(0);
  // ONE bump, two causes (DR-6 + DR-7): a sibling assignment surface's
  // close (the comment above) AND this shell's own effective-profile
  // change (the DR-7 hand-off row's write, seen by the hook below) both
  // remount the chip with a fresh (chat, kind) read.
  const bumpProfileChipRead = useCallback(() => {
    setProfileChipEpoch((epoch) => epoch + 1);
  }, []);

  // ── DR-7: the ACTIVE profile drives the empty state; the OOC
  //  hand-off row writes it — the shell's OWN parked-choice instance
  //  (choose = exactly the DR-6 write) + the ONE built-in-presentation
  //  derivation. Lives in `use-agent-empty-profile.ts` (file-size
  //  ratchet); the plan comes from the same `useAgentPlan` cache the plan
  //  section renders from (events = tasks).
  const { effectiveProfileId: emptyStateProfileId, emptyPresentation, starterKeys, handoffRow } = useAgentEmptyProfile({
    kind,
    owner,
    scriptId,
    assignedProfileId,
    plan: agentPlan.plan,
    bumpProfileChip: bumpProfileChipRead,
    t,
  });

  // ── Provider / model selection (per-kind binding, SC-0e) ─────────────────
  // Each assistant kind remembers its own provider + model (the kind's
  // settings, not the global uiSettings copilot pair) — changing the model
  // in one assistant never changes another. Resolution and persistence live
  // in the hook; the shell only consumes the current selection.
  // DR-8: the empty-profile hook's EFFECTIVE profile id rides along (the
  // hook gates it to chat-target hosts itself) so an own profile model can
  // override the displayed pair + write path; `ownModelCaption` is the
  // composer's profile-model caption line (null = today's composer, byte-identical).
  const { providerProfileId, model, handleProviderChange, ownModelCaption } = useAgentModelBinding(
    kind,
    owner,
    emptyStateProfileId,
  );

  // UX 2026-08-16 remark 6 — the prefill bridge lives in
  //  `use-agent-input-prefill.ts` (file-size ratchet); a fresh object per
  //  pick retriggers the composers' effect, focusing lives in the pane.
  const { inputPrefill, setInputPrefill, handleStarterPick } = useAgentInputPrefill();

  // ── AS-6b2: the shell↔host bridge ────────────────────────────────────────
  // One stable object per shell; the host's editor pane assigns `session`
  // during its render, host surfaces call `setInputPrefill`. Created lazily
  // (setInputPrefill is a stable setState fn, so the object never needs to
  // be rebuilt).
  const bridgeRef = useRef<AgentHostBridge | null>(null);
  if (bridgeRef.current === null) {
    bridgeRef.current = { session: null, setInputPrefill };
  }
  const bridge = bridgeRef.current;
  // SC-19b: the events read is best-effort and host-optional — a failure (or
  // a host without the member) leaves the separators empty, never the
  // session. Called everywhere messages refetch (load / settle / switch);
  // a brand-new session starts with no events.
  const fetchEvents = useCallback(async (id: string): Promise<AgentThreadEventWire[]> => {
    if (!transport.listEvents) return [];
    try {
      return await transport.listEvents(id);
    } catch {
      // Best-effort — a transient events failure leaves the separators
      // empty rather than surfacing a spurious error.
      return [];
    }
  }, [transport]);

  // The active + archived list loads alongside the active session and refreshes
  // after switches and creation. Newer reads supersede older snapshots, including
  // the mount read started before an automatic session creation finishes.
  const sessionListSequence = useRef(0);
  const fetchSessions = useCallback(async () => {
    const sequence = ++sessionListSequence.current;
    try {
      const list = await transport.listSessions(ownerRef.current);
      if (sequence !== sessionListSequence.current) return;
      setSessions(list.filter((session) => !deletedIdsRef.current.has(session.id)));
    } catch {
      // Best-effort: retain the last-known list on a transient failure.
    }
  }, [ownerKey, transport]);

  // ── Session load (mount + retry) ─────────────────────────────────────────
  const loadSession = useCallback(async () => {
    const current = beginSessionOperation();
    setSessionLoading(true);
    setSessionError(null);
    try {
      const active = await transport.getActiveThread(ownerRef.current);
      if (!current(active?.id ?? null)) return;
      if (active) {
        setThreadId(active.id);
        setContextLinks(active.contextLinks ?? []); // CX-6: seed the pinned pills
        setThreadTodo(active.todo); // TAG-8 (restored PM-7): seed the checklist panel
        if (!isPagedFeed) {
          const msgs = await transport.listMessages(active.id);
          setMessages(msgs);
          setEvents(await fetchEvents(active.id));
        }
        // AFP-14 (paged host): the feed hook commits this thread's initial
        // page atomically on the `threadId` change above — no full-list read.
      } else {
        if (host.sessionLifecycle?.allowAutoCreate(ownerRef.current) === false) {
          setThreadId(null);
          return;
        }
        const thread = await transport.startSession(ownerRef.current);
        if (!current(thread.id)) return;
        // Publish the POST result immediately, even if the list refresh fails;
        // a newer list request also invalidates the pre-creation snapshot.
        setSessions((sessions) => [thread, ...sessions.filter((session) => session.id !== thread.id)]);
        void fetchSessions();
        setThreadId(thread.id);
        setContextLinks(thread.contextLinks ?? []); // CX-6: a fresh thread has no pins
        setThreadTodo(thread.todo); // TAG-8 (restored PM-7): a fresh thread has no checklist
        setMessages([]);
        setEvents([]);
      }
    } catch (error) {
      if (current()) setSessionError(error instanceof Error ? error.message : t("agent_load_session_error"));
    } finally {
      if (current()) setSessionLoading(false);
    }
  }, [ownerKey, transport, fetchEvents, fetchSessions, isPagedFeed, beginSessionOperation, host.sessionLifecycle]);

  // Hosts hydrate durable reviews once this load resolves their thread id;
  // their async preparation barrier also protects a send before that read ends.
  useEffect(() => {
    void loadSession();
    void fetchSessions();
  }, [loadSession, fetchSessions]);

  // ── Stream controller ────────────────────────────────────────────────────
  // The refresh/settle trio lives in `use-agent-thread-refresh.ts` (file-size
  // ratchet, DR-11): refetch persisted messages after each turn settles —
  // the live stream text is cleared (LAG-3) and the persisted assistant message
  // takes over.
  const { refreshThread, handleTurnSettled, refreshMessages } = useAgentThreadRefresh({
    transport,
    fetchEvents,
    setMessages,
    setEvents,
    feedRefresh, // AFP-14: present ⇒ every refresh above routes through the paged feed
    host,
    ownerRef,
    scriptId,
    threadId,
    hostProps,
    bridge,
  });

  // CM-8: context meter state per thread (metrics / auto-compact / compact).
  // `onCompacted` refetches messages so the newly appended digest message
  // renders as a card at its anchor boundary.
  const copilotContext = useCopilotContext({
    threadId,
    // A compaction is not a send (SC-18): the pending chips stay for the
    // next turn — the `false` outcome keeps them, the refetch still runs.
    onCompacted: () => handleTurnSettled(false),
    compactProvider: {
      ...(providerProfileId ? { providerProfileId } : {}),
      ...(model ? { model } : {}),
    },
  });

  const ctrl = useAgentController({
    prepareTurn: (id, signal) => bridge.session?.onBeforeSend(id, signal),
    kind,
    transport,
    threadId,
    providerProfileId,
    model,
    onTurnSettled: handleTurnSettled,
    onPromptAttachmentsSent: clearSubmittedPresets,
    onCharacterAttachmentsSaved: characterAttachments.consumeActiveSubmit,
    onMetrics: copilotContext.applyMetrics,
    applyPlanToolResult: agentPlan.applyToolResult, // PM-6: `plan` tool results → the plan cache
    threadTodo, // TAG-7 (restored PM-7): seeds the session-scoped todo panel state (mount/switch)
    // AP-10: the edit-last delete target resolves from the live list; AFP-14:
    // a paged host feeds the feed hook's covered-window rows instead (the
    // last user row and every regenerate-replaced row live in the newest
    // window) — legacy hosts keep the full-list state.
    threadMessages: isPagedFeed ? feedMessages : messages,
    feedOutcome, // AFP-14: turn-originated edits/deletes carry their rows into the invalidation path
    streamingMirrorKey: ownerKey, // DR-11: publish isSending for outside readers (the story strip)
  });

  // ── AS-6b2: the dispatch seam (host's dangling-review capture + options) ─
  // Reads the bridge AT CALL TIME (the host pane assigned the latest-render
  // handle); the descriptor's buildSendOptions forwards to that session.
  // AS-6c-ii: the options type lives in the host registry, so the descriptor
  // returns it directly — no narrowing cast (lib importing components is
  // banned, which is what forced the old `as AgentSendOptions`).
  const hostCtx: AgentHostContext = {
    owner,
    scriptId,
    threadId,
    contextLinks,
    isSending: ctrl.isSending,
    hostProps,
    bridge,
  };
  // Host options stay fresh at dispatch; the pane now renders composer slots
  // with its canonical ask mode.
  const sendWithOptions = (dispatch: (opts?: AgentSendOptions) => void) => {
    dispatch(host.buildSendOptions(hostCtx));
  };

  // DR-12: the pending director call (`story_plan_call_director`) —
  // `callDirector` queues it
  // after opening the panel; the shell sends it once its controller is
  // ready (the bootstrap above has created the session when none was
  // active). No-op for owners that never queued (every non-sidechat host).
  useAgentCallDirector({
    ownerKey,
    threadId,
    sessionLoading,
    isSending: ctrl.isSending,
    send: (content) => sendWithOptions((opts) => void ctrl.handleSend(content, opts)),
    t,
  });

  // ── Session switch / new (ER-12b) ────────────────────────────────────────
  // Both are NO-OP while a turn is streaming (the switcher is also visually
  // disabled via `disabled={ctrl.isSending}`): switching `threadId` mid-stream
  // would race the in-flight stream's settle-closure. On failure, `threadId` /
  // `messages` are left UNCHANGED (no half-switch) and an error toast surfaces.
  const handleActivate = useCallback(
    async (targetThreadId: string) => {
      if (ctrl.isSending) return;
      const current = beginSessionOperation();
      try {
        const activated = await transport.activateSession(targetThreadId);
        if (!current()) return;
        if (!activated) {
          toast.error(t("agent_switch_error"));
          return;
        }
        current(activated.id);
        setThreadId(activated.id);
        setContextLinks(activated.contextLinks ?? []); // CX-6: switch → that thread's pins
        setThreadTodo(activated.todo); // TAG-8 (restored PM-7): switch → that thread's checklist
        if (!isPagedFeed) {
          const msgs = await transport.listMessages(targetThreadId);
          setMessages(msgs);
          setEvents(await fetchEvents(targetThreadId));
        }
        // AFP-14 (paged host): the feed hook's session switch resets
        // synchronously and commits the new thread's first page atomically.
        await fetchSessions();
      } catch {
        // Best-effort — leave threadId/messages unchanged and surface the error.
        if (current()) toast.error(t("agent_switch_error"));
      }
    },
    [ctrl.isSending, fetchSessions, fetchEvents, transport, t, isPagedFeed, beginSessionOperation],
  );

  const handleNewSession = useCallback(async () => {
    if (ctrl.isSending) return;
    const current = beginSessionOperation();
    try {
      const thread = await transport.startSession(ownerRef.current);
      if (!current(thread.id)) return;
      setThreadId(thread.id);
      setContextLinks(thread.contextLinks ?? []); // CX-6: new session → no pins
      setThreadTodo(thread.todo); // TAG-8 (restored PM-7): new session → no checklist
      if (!isPagedFeed) {
        setMessages([]);
        setEvents([]); // a brand-new session has no frozen events yet
      }
      // AFP-14 (paged host): the fresh thread id swaps the feed state
      // atomically (empty until its own first page commits).
      await fetchSessions();
    } catch {
      // Best-effort — leave threadId/messages unchanged and surface the error.
      if (current()) toast.error(t("agent_new_session_error"));
    }
  }, [ctrl.isSending, ownerKey, transport, fetchSessions, t, isPagedFeed, beginSessionOperation]);

  // ── Session rename (2026-08-17) ──────────────────────────────────────────
  // Fire-and-refresh: the switcher exits rename mode immediately and the shell
  // re-fetches the session list so the new title lands. Unlike switch/new,
  // renaming is SAFE mid-stream (it touches only the title), so there is no
  // isSending guard here. On failure, refresh anyway so the label reverts.
  const handleRenameSession = useCallback(
    async (targetThreadId: string, title: string) => {
      try {
        await transport.renameSession(targetThreadId, title);
      } catch {
        toast.error(t("agent_rename_error"));
      } finally {
        await fetchSessions();
      }
    },
    [fetchSessions, transport, t],
  );
  const sessionDelete = useAgentSessionDelete({
    kind, ownerRef, transport, sessions, threadId, isPagedFeed, isSending: ctrl.isSending,
    deletedIdsRef, beginSessionOperation, setThreadId, setContextLinks, setThreadTodo,
    setMessages, setEvents, setSessions, fetchEvents, fetchSessions, loadSession, t,
  });

  // ── Mobile Chat/Edit tab: proposal auto-switch + E6 dirty pulse ─────────
  const { activeTab, setActiveTab, editTabPulse } = useAgentShellMobileTab(kind, threadId, isMobile, editTabDirty);

  // ── Pane content (shared between desktop/mobile, mounted by branch) ──────
  // AP-3b: the pane JSX lives in AgentChatPane.tsx (this shell sits at the
  // arch-gate line cap); the element below is built ONCE here and rendered
  // by every layout branch — mobile tabbed / mobile chat-only / desktop
  // chat-only / desktop two-pane — exactly the pre-split `chatPane` shape.
  // AFP-14: a paged host renders the pane inside the lazy-detail provider
  // (summaries ride in `pageWindows`; bodies open through `transport.feed
  // .detail` under the feed's history epoch), and the legacy `messages`/
  // `events` pair arrives EMPTY — the list takes its rows from the windows.
  const chatPaneContent = (
    <AgentChatPane
      kind={kind}
      isMobile={isMobile}
      host={host}
      hostCtx={hostCtx}
      sessionLoading={sessionLoading}
      sessionError={sessionError}
      threadId={threadId}
      loadSession={loadSession}
      sessions={sessions}
      messages={isPagedFeed ? feedMessages : messages}
      events={isPagedFeed ? EMPTY_PAGED_EVENTS : events}
      pageWindows={pageWindows}
      handleActivate={handleActivate}
      handleNewSession={handleNewSession}
      handleRenameSession={handleRenameSession}
      sessionDelete={transport.deleteSession !== undefined ? sessionDelete : undefined}
      setSettingsModalOpen={setSettingsModalOpen}
      profileChip={
        <AgentProfileChip
          // Remount on sibling-surface close = a fresh (chat, kind) read —
          // see `profileChipEpoch` above.
          key={profileChipEpoch}
          agentKind={kind}
          scriptId={scriptId}
          chatId={owner.kind === "chat" ? owner.chatId : undefined}
          assignedProfileId={assignedProfileId}
          onOpenProfiles={() => setProfileModalOpen(true)}
        />
      }
      copilotContext={copilotContext}
      ctrl={ctrl}
      sendWithOptions={sendWithOptions}
      planOwner={planOwner}
      showPlanSection={showPlanSection}
      inputPrefill={inputPrefill}
      providerProfileId={providerProfileId}
      model={model}
      handleProviderChange={handleProviderChange}
      modelCaption={ownModelCaption}
      catalog={catalog}
      pinnedContext={pinnedContext}
      handlePinContext={handleSelectMention}
      handleUnpinContext={handleUnpinContext}
      characterAttachments={host.characterAttachmentMode === "file" ? characterAttachments : undefined}
      onStarterPick={handleStarterPick}
      emptyPresentation={emptyPresentation}
      starterKeysOverride={starterKeys}
      handoffRow={handoffRow}
      refreshMessages={refreshMessages}
    />
  );
  const chatPane = <AgentFeedFeedbackProvider feed={isPagedFeed ? shellFeed.feed : null}>
    {detailSource !== null ? <AgentEventDetailProvider source={detailSource}>{chatPaneContent}</AgentEventDetailProvider> : chatPaneContent}
  </AgentFeedFeedbackProvider>;

  // The host's editor pane (absent descriptor = chat-only host: no pane, no
  // mobile tab row — see the layout branches below). Captured in a local so
  // the `!== undefined` guard narrows the CALL below (TS cannot narrow through
  // the intermediate `hasEditorPane` boolean).
  const renderEditorPane = host.renderEditorPane;
  const hasEditorPane = renderEditorPane !== undefined;
  const editorPane = hasEditorPane ? renderEditorPane(hostCtx) : null;

  // ── Toolbar modals (AP-27: the gear's settings summary; DR-6: the chip's
  //  standalone profiles modal) — the mounts live in `agent-shell-modals.tsx`
  //  (file-size ratchet, DR-8); their closers also bump the profile-chip
  //  read epoch (either modal's footers may write the (chat, kind) row
  //  behind the chip's back).
  const modals = (
    <AgentShellModals
      agentKind={kind}
      scriptId={scriptId}
      chatId={owner.kind === "chat" ? owner.chatId : undefined}
      assignedProfileId={assignedProfileId}
      providerProfileId={providerProfileId}
      model={model}
      onProviderChange={handleProviderChange}
      currentModel={{ providerProfileId, model }}
      settingsOpen={settingsModalOpen}
      profileOpen={profileModalOpen}
      onSettingsClose={() => {
        setSettingsModalOpen(false);
        bumpProfileChipRead();
      }}
      onProfileClose={() => {
        setProfileModalOpen(false);
        bumpProfileChipRead();
      }}
    />
  );

  if (isMobile) {
    /* 4a mobile fix: every flex item down this chain carries min-w-0 —
       without it a content-driven min-content width inside the chat pane
       (e.g. a wide tool-result card) inflates the whole column and pushes
       the Chat/Edit tablist off-screen (844px blow-out). The desktop branch
       below already pins widths (w-[440px] / min-w-0). */
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {hasEditorPane ? (
          <>
            {/* E6: back chevron folded into the tab-bar row (zero added height);
                the tablist proper keeps its role — the chevron is a plain row
                sibling, not a tab. Rendered only when the host provides a
                label key (the shell owns no back wording of its own). */}
            <div className="flex min-w-0 shrink-0 items-stretch border-b border-border bg-surface">
              {onBack && host.i18n.mobileBackLabelKey !== undefined && (
                <button
                  type="button"
                  aria-label={t(host.i18n.mobileBackLabelKey)}
                  data-testid="copilot-mobile-back"
                  onClick={onBack}
                  className="flex w-11 shrink-0 cursor-pointer items-center justify-center rounded text-t3 transition-colors hover:bg-s2 hover:text-t1"
                >
                  <Icons.Caret direction="l" />
                </button>
              )}
              <div
                className="flex min-w-0 flex-1"
                role="tablist"
                aria-label={t("agent_editor_aria")}
              >
                <AgentShellTabButton label={t("agent_tab_chat")} active={activeTab === "chat"} onClick={() => setActiveTab("chat")} />
                <AgentShellTabButton
                  label={t("agent_tab_edit")}
                  active={activeTab === "edit"}
                  onClick={() => setActiveTab("edit")}
                  badge={editTabDirty && activeTab !== "edit"}
                  pulse={editTabPulse}
                />
              </div>
            </div>

            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", activeTab !== "chat" && "hidden")} data-testid="copilot-pane-chat">
                {chatPane}
              </div>
              <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", activeTab !== "edit" && "hidden")} data-testid="copilot-pane-edit">
                {/* E6: the management cluster that moved out of the desktop-only
                    top bar renders at the top of the mobile Edit tab. */}
                {editTabHeader && (
                  <div className="flex shrink-0 flex-col border-b border-border bg-surface" data-testid="copilot-edit-tab-header">
                    {editTabHeader}
                  </div>
                )}
                {editorPane}
              </div>
            </div>
          </>
        ) : (
          /* Chat-only host (no editor pane): the chat pane takes the full
             width and the mobile tab row is not rendered at all — there is
             nothing to switch to, and the back chevron is folded into the
             tab-bar row that no longer exists (a host needing mobile back
             navigation supplies its own header control). */
          <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="copilot-pane-chat">
            {chatPane}
          </div>
        )}
        {modals}
      </div>
    );
  }

  if (!hasEditorPane) {
    return (
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{chatPane}</div>
        {modals}
      </div>
    );
  }

  // SC-16c: the desktop two-pane layout (resizable + collapsible assistant
  // pane, per-kind memory) lives in the sibling module — this shell keeps
  // the shared pane content, the mobile branch and the chat-only branch.
  return (
    <div className="flex min-h-0 flex-1">
      <AgentShellDesktopTwoPane kind={kind} chatPane={chatPane} editorPane={editorPane} />
      {modals}
    </div>
  );
}
