/**
 * Scoped session deletion lifecycle for `AgentShell`
 * (SIDECHAT_SESSION_REMOVAL_REPORT, extended to all built-in AgentShell hosts).
 * Extracted from `AgentShell.tsx` to keep the shell under the arch-gate line
 * cap and isolate stale-response guards and per-thread store cleanup in one
 * testable module.
 *
 * Minimal embedded/test transports without `transport.deleteSession` pass no
 * handler into the switcher.
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { toast } from "sonner";
import type {
  AgentThreadEventWire,
  ExperienceCopilotContextLink,
  ExperienceCopilotMessageWire,
  ExperienceCopilotThreadWire,
  CopilotTodoItem,
} from "@vibe-tavern/api-contracts";
import type { AgentThreadOwner } from "@vibe-tavern/domain";
import { RpcError } from "../../../api/unwrap.js";
import type { useT } from "../../../i18n/context.js";
import { agentThreadKey, type AgentHostTransport, type AgentKind } from "../../../lib/agent-host-registry.js";
import { useAgentTurnStore } from "../../../stores/agent-turn-store.js";
import { useAgentLiveStreamStore } from "../../../stores/agent-live-stream-store.js";
import { useAgentPendingReviewStore } from "../../../stores/agent-pending-review-store.js";
import { useAgentReviewOutcomeStore } from "../../../stores/agent-review-outcome-store.js";
import { useAgentReviewRoundStore } from "../../../stores/agent-review-store.js";
import { useDirectorSwipeDraftStore } from "../../../stores/director-swipe-draft-store.js";

type TranslateFn = ReturnType<typeof useT>["t"];

export interface PendingAgentSessionDelete {
  readonly threadId: string;
  readonly label: string;
  readonly isActive: boolean;
  readonly isLast: boolean;
  readonly error: string | null;
}

export interface UseAgentSessionDeleteArgs {
  kind: AgentKind;
  ownerRef: MutableRefObject<AgentThreadOwner>;
  transport: Pick<AgentHostTransport, "deleteSession" | "listMessages">;
  sessions: ExperienceCopilotThreadWire[];
  threadId: string | null;
  isPagedFeed: boolean;
  isSending: boolean;
  deletedIdsRef: MutableRefObject<Set<string>>;
  beginSessionOperation: () => (threadId?: string | null) => boolean;
  setThreadId: Dispatch<SetStateAction<string | null>>;
  setContextLinks: Dispatch<SetStateAction<ExperienceCopilotContextLink[]>>;
  setThreadTodo: Dispatch<SetStateAction<CopilotTodoItem[] | undefined>>;
  setMessages: Dispatch<SetStateAction<ExperienceCopilotMessageWire[]>>;
  setEvents: Dispatch<SetStateAction<AgentThreadEventWire[]>>;
  setSessions: Dispatch<SetStateAction<ExperienceCopilotThreadWire[]>>;
  fetchEvents: (id: string) => Promise<AgentThreadEventWire[]>;
  fetchSessions: () => Promise<void>;
  loadSession: () => Promise<void>;
  t: TranslateFn;
}

export interface AgentSessionDeleteController {
  pendingDelete: PendingAgentSessionDelete | null;
  isDeleting: boolean;
  requestDelete: (targetThreadId: string, label: string) => void;
  cancelDelete: () => void;
  confirmDelete: () => Promise<void>;
}

/** Map deletion failures to localized user-facing copy without exposing raw
 *  English server messages or internal thread IDs. */
export function formatAgentSessionDeleteError(error: unknown, t: TranslateFn): string {
  if (error instanceof RpcError) {
    if (error.status === 404) return t("agent_delete_session_not_found");
    if (error.status === 409) {
      if (error.reason === "agent_run_active") return t("agent_delete_session_active_run");
      if (error.reason === "compaction_in_progress") return t("agent_delete_session_compacting");
      return t("agent_delete_session_conflict");
    }
  }
  return t("agent_delete_session_error");
}

/** Drop every client-side ephemeral entry keyed to one deleted thread without
 *  touching sibling threads or owner-scoped data (plans, quotes of siblings). */
export function clearDeletedAgentThreadState(kind: AgentKind, threadId: string): void {
  useAgentTurnStore.getState().clearThread(kind, threadId);
  useAgentLiveStreamStore.getState().clearLiveStreamText(kind, threadId);
  useAgentPendingReviewStore.getState().clear(kind, threadId);
  useAgentReviewOutcomeStore.getState().reset(kind, threadId);
  useAgentReviewRoundStore.getState().resetRound(kind, threadId);
  useDirectorSwipeDraftStore.getState().pruneMissing(agentThreadKey(kind, threadId), []);
}

export function useAgentSessionDelete({
  kind,
  ownerRef,
  transport,
  sessions,
  threadId,
  isPagedFeed,
  isSending,
  deletedIdsRef,
  beginSessionOperation,
  setThreadId,
  setContextLinks,
  setThreadTodo,
  setMessages,
  setEvents,
  setSessions,
  fetchEvents,
  fetchSessions,
  loadSession,
  t,
}: UseAgentSessionDeleteArgs): AgentSessionDeleteController {
  const [pendingDelete, setPendingDelete] = useState<PendingAgentSessionDelete | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const mountedRef = useRef(true);
  const deletingRef = useRef(false);
  const pendingRef = useRef<PendingAgentSessionDelete | null>(null);
  const threadIdRef = useRef(threadId);
  const sessionsRef = useRef(sessions);
  const isSendingRef = useRef(isSending);
  pendingRef.current = pendingDelete;
  threadIdRef.current = threadId;
  sessionsRef.current = sessions;
  isSendingRef.current = isSending;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const requestDelete = useCallback(
    (targetThreadId: string, label: string) => {
      if (!transport.deleteSession || deletingRef.current) return;
      if (targetThreadId === threadIdRef.current && isSendingRef.current) return;
      setPendingDelete({
        threadId: targetThreadId,
        label,
        isActive: targetThreadId === threadIdRef.current,
        isLast: sessionsRef.current.length <= 1,
        error: null,
      });
    },
    [transport.deleteSession],
  );

  const cancelDelete = useCallback(() => {
    if (deletingRef.current) return;
    setPendingDelete(null);
  }, []);

  const confirmDelete = useCallback(async () => {
    const deleteSession = transport.deleteSession;
    const target = pendingRef.current;
    if (!deleteSession || !target || deletingRef.current) return;
    if (target.threadId === threadIdRef.current && isSendingRef.current) {
      const message = t("agent_delete_session_active_run");
      setPendingDelete((current) => (current && current.threadId === target.threadId ? { ...current, error: message } : current));
      toast.error(message);
      return;
    }

    deletingRef.current = true;
    setIsDeleting(true);
    setPendingDelete((current) => (current && current.threadId === target.threadId ? { ...current, error: null } : current));
    // Invalidate older reads/switches immediately when deleting the active thread
    // so a late response can never restore the deleted session.
    const activeOp = target.threadId === threadIdRef.current ? beginSessionOperation() : null;
    try {
      const result = await deleteSession(ownerRef.current, target.threadId);
      if (!mountedRef.current) return;

      deletedIdsRef.current.add(result.deletedThreadId);
      clearDeletedAgentThreadState(kind, result.deletedThreadId);
      const nextSessions = result.sessions.filter((session) => !deletedIdsRef.current.has(session.id));
      setSessions(nextSessions);
      setPendingDelete(null);

      const currentId = threadIdRef.current;
      const activeGone = currentId !== null && !nextSessions.some((session) => session.id === currentId);
      if (!result.wasActive && currentId !== result.deletedThreadId && !activeGone) {
        return;
      }

      const guard = activeOp ?? beginSessionOperation();
      const nextActive =
        result.activeThread && !deletedIdsRef.current.has(result.activeThread.id) ? result.activeThread : null;
      if (!guard(nextActive?.id ?? null)) return;

      if (!nextActive) {
        setThreadId(null);
        setContextLinks([]);
        setThreadTodo(undefined);
        setMessages([]);
        setEvents([]);
        return;
      }

      setThreadId(nextActive.id);
      setContextLinks(nextActive.contextLinks ?? []);
      setThreadTodo(nextActive.todo);
      if (!isPagedFeed) {
        const nextMessages = await transport.listMessages(nextActive.id);
        if (!mountedRef.current || !guard()) return;
        setMessages(nextMessages);
        const nextEvents = await fetchEvents(nextActive.id);
        if (!mountedRef.current || !guard()) return;
        setEvents(nextEvents);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      const message = formatAgentSessionDeleteError(error, t);
      toast.error(message);
      if (error instanceof RpcError && error.status === 404) {
        deletedIdsRef.current.add(target.threadId);
        clearDeletedAgentThreadState(kind, target.threadId);
        setPendingDelete(null);
        if (target.threadId === threadIdRef.current) {
          await loadSession();
        }
        await fetchSessions();
      } else {
        setPendingDelete((current) =>
          current && current.threadId === target.threadId ? { ...current, error: message } : current,
        );
      }
    } finally {
      deletingRef.current = false;
      if (mountedRef.current) setIsDeleting(false);
    }
  }, [
    kind,
    ownerRef,
    transport,
    isPagedFeed,
    deletedIdsRef,
    beginSessionOperation,
    setThreadId,
    setContextLinks,
    setThreadTodo,
    setMessages,
    setEvents,
    setSessions,
    fetchEvents,
    fetchSessions,
    loadSession,
    t,
  ]);

  return { pendingDelete, isDeleting, requestDelete, cancelDelete, confirmDelete };
}
