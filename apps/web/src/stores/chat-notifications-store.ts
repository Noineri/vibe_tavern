import { create } from "zustand";
import type { ActiveSummarySnapshot, ChatSummarySource } from "@vibe-tavern/domain";

// ────────────────────────────────────────────────────────────────────────────
// Chat notifications store — UI state for background server→browser events (W7)
// ────────────────────────────────────────────────────────────────────────────
// Fed by the unified notification client and settled once across either the
// manual summary POST result or its matching SSE event (keyed by attemptId).
// The memory badge mirrors manual and automatic summary lifecycles per chat:
//   idle       → green dot (nothing happening)
//   generating → spinner (a summary is being generated right now)
//   ready      → checkmark (a summary just landed; auto-reverts to idle)
//
// Plain (non-immer) zustand — this is ephemeral UI state, not canonical data.
// ────────────────────────────────────────────────────────────────────────────

export type SummaryBadgeStatus = "idle" | "generating" | "ready";

export interface SummaryReady {
  readonly summaryId: string;
  readonly label: string;
  /**
   * Monotonic counter so two summaries landing in quick succession each
   * re-trigger the ready animation. Components key off `seq`, not the id.
   */
  readonly seq: number;
}

export interface SummaryAttemptMeta {
  readonly attemptId?: string;
  readonly source?: ChatSummarySource;
  readonly seq?: number;
  readonly startedAt?: number;
  readonly from?: number;
  readonly to?: number;
  readonly label?: string;
}

export interface ActiveSummaryAttemptState {
  readonly attemptId: string;
  readonly source: ChatSummarySource;
  readonly startedAt: number;
  readonly from: number;
  readonly to: number;
  readonly label: string;
  readonly seq?: number;
}

export type HoldReleaseOutcome =
  | string
  | {
      readonly attemptId?: string;
      readonly summaryId?: string;
      readonly immediate?: boolean;
    };

interface ChatNotificationsState {
  byChat: Record<string, SummaryNotificationState>;
  /** Keep the channel while a local request is awaiting its first server event. */
  holdsByChat: Record<string, number>;
  /** Highest authoritative summary watermark observed from watch acknowledgements. */
  serverWatermark: number;
  retain: (chatId: string) => (outcome?: HoldReleaseOutcome) => void;
  setGenerating: (chatId: string, meta?: SummaryAttemptMeta) => boolean;
  setReady: (chatId: string, summaryId: string, label: string, meta?: SummaryAttemptMeta) => boolean;
  /** A failure/cancel settles one run, not another concurrently running summary. */
  settle: (chatId: string, meta?: SummaryAttemptMeta) => boolean;
  /** Reconcile authoritative active attempts for acknowledged chats; returns chats with detected gaps. */
  reconcileSnapshot: (
    acknowledgedChatIds: readonly string[],
    snapshot: ActiveSummarySnapshot,
    preserveAttemptIds?: ReadonlySet<string>,
  ) => string[];
  /** Dismiss only a ready checkmark; stale timers cannot clear a newer result. */
  setIdle: (chatId: string, expectedSeq?: number) => void;
}

interface SummaryNotificationState {
  status: SummaryBadgeStatus;
  ready: SummaryReady | null;
  pending: number;
  seq: number;
  /** Last received completion for each summary, including regenerated summaries. */
  received: Record<string, number>;
  /** Active server-tracked attempts keyed by attemptId (separate from summaryId). */
  attempts: Record<string, ActiveSummaryAttemptState>;
  /** Terminal attemptIds already settled by either POST result or SSE event. */
  settledAttempts: string[];
  /** Legacy untracked count for callers/events without attemptId. */
  legacyPending: number;
}

const SETTLED_ATTEMPT_LIMIT = 100;

const EMPTY: SummaryNotificationState = {
  status: "idle",
  ready: null,
  pending: 0,
  seq: 0,
  received: {},
  attempts: {},
  settledAttempts: [],
  legacyPending: 0,
};

function recordSettled(settled: readonly string[], attemptId: string): string[] {
  if (settled.includes(attemptId)) return [...settled];
  const next = [...settled, attemptId];
  return next.length > SETTLED_ATTEMPT_LIMIT ? next.slice(-SETTLED_ATTEMPT_LIMIT) : next;
}

function pendingCount(state: Pick<SummaryNotificationState, "attempts" | "legacyPending">): number {
  return Object.keys(state.attempts).length + state.legacyPending;
}

interface ReleasedHold {
  readonly chatId: string;
  readonly summaryId?: string;
  readonly startSeq: number;
  readonly release: () => void;
}

const releasedHolds = new Set<ReleasedHold>();

export const useChatNotifications = create<ChatNotificationsState>((set, get) => ({
  byChat: {},
  holdsByChat: {},
  serverWatermark: 0,
  retain: (chatId) => {
    const startSeq = get().byChat[chatId]?.seq ?? 0;
    set((state) => ({ holdsByChat: { ...state.holdsByChat, [chatId]: (state.holdsByChat[chatId] ?? 0) + 1 } }));
    let released = false;
    let decremented = false;
    const release = () => {
      if (decremented) return;
      decremented = true;
      set((state) => {
        const holdsByChat = { ...state.holdsByChat };
        const remaining = (holdsByChat[chatId] ?? 1) - 1;
        if (remaining > 0) holdsByChat[chatId] = remaining;
        else delete holdsByChat[chatId];
        return { holdsByChat };
      });
    };
    return (outcome) => {
      if (released) return;
      released = true;
      if (outcome === undefined) return release();
      if (typeof outcome === "object" && (outcome.immediate || outcome.attemptId)) return release();
      const completedSummaryId = typeof outcome === "string" ? outcome : outcome.summaryId;
      if (!completedSummaryId) return release();
      // Legacy fallback (when a server response omits attemptId): wait until the
      // matching summary event lands or a snapshot confirms no manual attempt remains.
      const received = () => (get().byChat[chatId]?.received[completedSummaryId] ?? 0) > startSeq;
      if (received()) return release();
      const entry: ReleasedHold = {
        chatId,
        summaryId: completedSummaryId,
        startSeq,
        release: () => {
          releasedHolds.delete(entry);
          unsubscribe();
          release();
        },
      };
      const unsubscribe = useChatNotifications.subscribe(() => {
        if (!received()) return;
        entry.release();
      });
      releasedHolds.add(entry);
    };
  },
  setGenerating: (chatId, meta) => {
    const current = get().byChat[chatId] ?? EMPTY;
    const attemptId = meta?.attemptId;
    if (attemptId) {
      if (current.settledAttempts.includes(attemptId)) return false;
      if (current.attempts[attemptId]) return false;
    }
    const attempts = attemptId
      ? {
          ...current.attempts,
          [attemptId]: {
            attemptId,
            source: meta?.source ?? "auto",
            startedAt: meta?.startedAt ?? Date.now(),
            from: meta?.from ?? 1,
            to: meta?.to ?? 1,
            label: meta?.label ?? "",
            ...(meta?.seq !== undefined ? { seq: meta.seq } : {}),
          },
        }
      : current.attempts;
    const legacyPending = attemptId ? current.legacyPending : current.legacyPending + 1;
    const pending = pendingCount({ attempts, legacyPending });
    set((state) => ({
      serverWatermark: meta?.seq !== undefined ? Math.max(state.serverWatermark, meta.seq) : state.serverWatermark,
      byChat: {
        ...state.byChat,
        [chatId]: {
          ...current,
          attempts,
          legacyPending,
          pending,
          status: "generating",
          ready: null,
        },
      },
    }));
    return true;
  },
  setReady: (chatId, summaryId, label, meta) => {
    const current = get().byChat[chatId] ?? EMPTY;
    const attemptId = meta?.attemptId;
    if (attemptId && current.settledAttempts.includes(attemptId)) return false;

    const attempts = { ...current.attempts };
    let legacyPending = current.legacyPending;
    let settledAttempts = current.settledAttempts;
    if (attemptId) {
      delete attempts[attemptId];
      settledAttempts = recordSettled(settledAttempts, attemptId);
    } else {
      legacyPending = Math.max(0, legacyPending - 1);
    }
    const pending = pendingCount({ attempts, legacyPending });
    const seq = current.seq + 1;
    set((state) => ({
      serverWatermark: meta?.seq !== undefined ? Math.max(state.serverWatermark, meta.seq) : state.serverWatermark,
      byChat: {
        ...state.byChat,
        [chatId]: {
          attempts,
          settledAttempts,
          legacyPending,
          pending,
          seq,
          received: { ...current.received, [summaryId]: seq },
          status: pending > 0 ? "generating" : "ready",
          ready: { summaryId, label, seq },
        },
      },
    }));
    return true;
  },
  settle: (chatId, meta) => {
    const current = get().byChat[chatId] ?? EMPTY;
    const attemptId = meta?.attemptId;
    if (attemptId && current.settledAttempts.includes(attemptId)) return false;

    const attempts = { ...current.attempts };
    let legacyPending = current.legacyPending;
    let settledAttempts = current.settledAttempts;
    if (attemptId) {
      delete attempts[attemptId];
      settledAttempts = recordSettled(settledAttempts, attemptId);
    } else {
      legacyPending = Math.max(0, legacyPending - 1);
    }
    const pending = pendingCount({ attempts, legacyPending });
    set((state) => ({
      serverWatermark: meta?.seq !== undefined ? Math.max(state.serverWatermark, meta.seq) : state.serverWatermark,
      byChat: {
        ...state.byChat,
        [chatId]: {
          ...current,
          attempts,
          settledAttempts,
          legacyPending,
          pending,
          status: pending > 0 ? "generating" : "idle",
          ready: null,
        },
      },
    }));
    return true;
  },
  reconcileSnapshot: (acknowledgedChatIds, snapshot, preserveAttemptIds) => {
    const activeByChat = new Map<string, Record<string, ActiveSummaryAttemptState>>();
    for (const attempt of snapshot.active) {
      const bucket = activeByChat.get(attempt.chatId) ?? {};
      bucket[attempt.attemptId] = attempt;
      activeByChat.set(attempt.chatId, bucket);
    }
    const gapChatIds: string[] = [];
    const currentByChat = get().byChat;
    const nextByChat: Record<string, SummaryNotificationState> = { ...currentByChat };
    let changed = false;

    for (const chatId of acknowledgedChatIds) {
      const current = currentByChat[chatId] ?? EMPTY;
      const incoming = activeByChat.get(chatId) ?? {};
      const nextAttempts: Record<string, ActiveSummaryAttemptState> = {};

      // Add server-active attempts unless this client already settled that attempt locally.
      for (const [attemptId, attempt] of Object.entries(incoming)) {
        if (current.settledAttempts.includes(attemptId)) continue;
        nextAttempts[attemptId] = attempt;
      }

      // Preserve attempts whose start arrived strictly after the snapshot watermark,
      // and flag vanished attempts as gaps requiring a quiet archive refresh.
      for (const [attemptId, attempt] of Object.entries(current.attempts)) {
        if (incoming[attemptId]) continue;
        if (preserveAttemptIds?.has(attemptId) || (attempt.seq !== undefined && attempt.seq > snapshot.watermark)) {
          nextAttempts[attemptId] = attempt;
          continue;
        }
        gapChatIds.push(chatId);
      }

      const pending = pendingCount({ attempts: nextAttempts, legacyPending: current.legacyPending });
      const nextStatus: SummaryBadgeStatus = pending > 0 ? "generating" : current.status === "ready" ? "ready" : "idle";
      if (
        pending !== current.pending
        || nextStatus !== current.status
        || Object.keys(nextAttempts).length !== Object.keys(current.attempts).length
        || Object.keys(nextAttempts).some((id) => !current.attempts[id])
      ) {
        nextByChat[chatId] = {
          ...current,
          attempts: nextAttempts,
          pending,
          status: nextStatus,
          ...(nextStatus === "generating" ? { ready: null } : {}),
        };
        changed = true;
      }

      const hasManualActive = Object.values(nextAttempts).some((a) => a.source === "manual");
      if (!hasManualActive) {
        for (const hold of [...releasedHolds]) {
          if (hold.chatId === chatId) hold.release();
        }
      }
    }

    const nextWatermark = Math.max(get().serverWatermark, snapshot.watermark);
    if (changed || nextWatermark !== get().serverWatermark) {
      set({ byChat: nextByChat, serverWatermark: nextWatermark });
    }
    return [...new Set(gapChatIds)];
  },
  setIdle: (chatId, expectedSeq) => set((state) => {
    const previous = state.byChat[chatId];
    if (previous?.status !== "ready" || (expectedSeq !== undefined && previous.ready?.seq !== expectedSeq)) return state;
    return { byChat: { ...state.byChat, [chatId]: { ...previous, status: "idle", ready: null } } };
  }),
}));
