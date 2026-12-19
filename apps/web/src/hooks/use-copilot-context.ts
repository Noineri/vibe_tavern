/**
 * Copilot context meter state (COPILOT_CONTEXT_METER_PLAN, Wave 3 / CM-8).
 *
 * Owns the per-thread context state the meter renders and the compact flow:
 *  - `metrics` + `autoCompact` are fetched from `GET .../context` on mount and
 *    on every thread switch (reset to a clean unmetered state first, so a stale
 *    sibling thread's numbers never flash on the new thread).
 *  - `applyMetrics` is the live SSE feed: the shell passes the `finish` event's
 *    metrics straight in, so the meter updates immediately without a refetch
 *    round-trip (the controller validates the wire shape before calling it).
 *  - `compact` POSTs the manual compaction and, on success, bumps metrics from
 *    the response and calls `onCompacted` (the shell refetches messages so the
 *    digest card appears). Errors propagate to the caller (the meter surfaces a
 *    toast) — the hook holds no toast policy. Each run owns ONE `AbortController`
 *    whose signal rides the request; `cancelCompact` aborts it.
 *  - `cancelCompact` aborts the in-flight manual compaction and frees the
 *    compacting state SYNCHRONOUSLY (the meter's button is the cancel while
 *    `isCompacting`). A cancel is not a failure: the cancelled run's `compact`
 *    promise resolves instead of rejecting, so the caller's `.catch` toast
 *    never fires. The aborted request's late settle (resolve or reject) is
 *    ignored — it changes no metrics, calls no `onCompacted`, and cannot
 *    override a newer run started after the cancel. A compaction that COMPLETED
 *    before the cancel lands keeps its result (that compaction really
 *    happened); cancelling with no run in flight is a no-op. Nothing is aborted
 *    on unmount or thread switch — an in-flight compaction outlives both.
 *  - `setAutoCompact` PATCHes the toggle optimistically and reverts on failure,
 *    rethrowing so the caller can toast.
 *
 * The hook is thread-scoped: passing a new `threadId` re-runs the fetch effect
 * and clears prior state. A `threadId` of null (no session yet) is a no-op.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { ExperienceCopilotContextMetrics } from "@vibe-tavern/api-contracts";
import {
  getExperienceCopilotContext,
  patchExperienceCopilotContext,
  compactExperienceCopilot,
} from "../api/experience-copilot-api.js";

export interface UseCopilotContextArgs {
  threadId: string | null;
  /** Called after a successful manual compact so the shell can refetch messages
   *  (the newly appended digest message must appear as a card at the boundary). */
  onCompacted?: () => void;
  /** The copilot input's CURRENT provider/model selection, forwarded to the
   *  compact call — WITHOUT it the backend falls back to the thread's LAST-USED
   *  pair (the provider of the previous turn), which silently compacts with a
   *  different profile than the user sees selected. */
  compactProvider?: { providerProfileId?: string; model?: string };
}

export interface CopilotContextController {
  metrics: ExperienceCopilotContextMetrics | null;
  autoCompact: boolean;
  isCompacting: boolean;
  /** Live SSE feed — the shell passes the finish event's validated metrics. */
  applyMetrics: (metrics: ExperienceCopilotContextMetrics | null) => void;
  /** Manual compaction. Rejects on failure (the caller toasts); resolves when
   *  the run was cancelled via `cancelCompact` (a cancel is not a failure). */
  compact: () => Promise<void>;
  /** Abort the in-flight manual compaction (no-op when none runs). Frees the
   *  compacting state synchronously; the aborted request's late settle is
   *  ignored (see the header). */
  cancelCompact: () => void;
  /** Toggle auto-compact. Optimistic; reverts + rethrows on failure. */
  setAutoCompact: (enabled: boolean) => Promise<void>;
}

/** One in-flight manual compaction: its request controller plus the cancel
 *  marker. The ref holds the CURRENT run — `cancelCompact` marks it cancelled
 *  without clearing it, so a late settle knows its run was closed even before
 *  a newer run replaces the ref. */
interface CompactRun {
  controller: AbortController;
  cancelled: boolean;
}

export function useCopilotContext({ threadId, onCompacted, compactProvider }: UseCopilotContextArgs): CopilotContextController {
  const [metrics, setMetrics] = useState<ExperienceCopilotContextMetrics | null>(null);
  const [autoCompact, setAutoCompactState] = useState(true);
  const [isCompacting, setIsCompacting] = useState(false);
  const isCompactingRef = useRef(false);
  const compactRunRef = useRef<CompactRun | null>(null);

  const onCompactedRef = useRef(onCompacted);
  onCompactedRef.current = onCompacted;

  const compactProviderRef = useRef(compactProvider);
  compactProviderRef.current = compactProvider;

  useEffect(() => {
    // Reset first so a sibling thread's metrics never flash on the new thread,
    // then fetch the fresh state.
    setMetrics(null);
    setAutoCompactState(true);
    if (!threadId) return;

    let cancelled = false;
    getExperienceCopilotContext(threadId)
      .then((state) => {
        if (cancelled) return;
        setMetrics(state.metrics);
        setAutoCompactState(state.autoCompact);
      })
      .catch(() => {
        // Best-effort: a transient context-fetch failure leaves the meter in its
        // unmetered state (same swallow policy as the session-list fetch).
      });

    return () => {
      cancelled = true;
    };
  }, [threadId]);

  const applyMetrics = useCallback((m: ExperienceCopilotContextMetrics | null) => {
    setMetrics(m);
  }, []);

  const compact = useCallback(async () => {
    if (!threadId || isCompactingRef.current) return;
    const run: CompactRun = { controller: new AbortController(), cancelled: false };
    compactRunRef.current = run;
    isCompactingRef.current = true;
    setIsCompacting(true);
    try {
      const sel = compactProviderRef.current ?? {};
      const result = await compactExperienceCopilot(
        threadId,
        {
          ...(sel.providerProfileId ? { providerProfileId: sel.providerProfileId } : {}),
          ...(sel.model ? { model: sel.model } : {}),
        },
        run.controller.signal,
      );
      // A cancelled (or superseded) run's late resolve is ignored — the server
      // may have finished, but the user asked out of it and a newer run may own
      // the meter now.
      if (run.cancelled || compactRunRef.current !== run) return;
      setMetrics(result.metrics);
      onCompactedRef.current?.();
    } catch (err) {
      // A cancel is not a failure: the hook's own controller aborted the
      // request, so `compact()` resolves and the caller's `.catch` toast never
      // fires. A settle of a superseded run (a cancel closed it, a newer run
      // started) is likewise swallowed — it must neither toast nor touch the
      // newer run's state.
      if (run.cancelled || compactRunRef.current !== run) return;
      throw err;
    } finally {
      // `cancelCompact` already freed the flags synchronously for a cancelled
      // run; a superseded run must not touch the newer run's flags.
      if (compactRunRef.current === run && !run.cancelled) {
        isCompactingRef.current = false;
        setIsCompacting(false);
      }
      if (compactRunRef.current === run) compactRunRef.current = null;
    }
  }, [threadId]);

  const cancelCompact = useCallback(() => {
    const run = compactRunRef.current;
    if (!run || run.controller.signal.aborted) return;
    run.cancelled = true;
    // Free the button at once — the aborted request's settle is ignored.
    isCompactingRef.current = false;
    setIsCompacting(false);
    run.controller.abort();
  }, []);

  const setAutoCompact = useCallback(async (enabled: boolean) => {
    if (!threadId) return;
    setAutoCompactState(enabled);
    try {
      const state = await patchExperienceCopilotContext(threadId, { autoCompact: enabled });
      setAutoCompactState(state.autoCompact);
    } catch (err) {
      // Revert to the last-known server value; rethrow for the caller's toast.
      setAutoCompactState(!enabled);
      throw err;
    }
  }, [threadId]);

  return { metrics, autoCompact, isCompacting, applyMetrics, compact, cancelCompact, setAutoCompact };
}
