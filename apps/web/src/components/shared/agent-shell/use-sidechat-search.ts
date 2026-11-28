/** SQC-5b: scoped search cache and reveal intent, not a feed loader or scroll
 * owner. Requests use the host capability; only useAgentFeed loads a hit's
 * neighborhood. No full bodies, automatic continuation or aggregate hit cap.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseSidechatSearchQuery, type ParsedSidechatSearchQuery } from "@vibe-tavern/domain";
import type { AgentKind } from "../../../lib/agent-host-registry.js";
import type { AgentFeedOrderPosition, SidechatSearchResponse, SidechatSearchResult } from "@vibe-tavern/api-contracts";
import { SidechatSearchStaleError, type getSidechatSearchPage } from "../../../api/sidechat-search-api.js";
import { compareAgentFeedOrderPositions, type AgentFeedReconcileState } from "./agent-feed-reconcile.js";
import { agentFeedSessionKey, type AgentFeedAroundOperation, type AgentFeedAroundOutcome, type UseAgentFeedResult } from "./use-agent-feed.js";

/** Clock boundary for deterministic tests; production uses native timers. */
export type SidechatSearchSchedule = (work: () => void, delay: number) => () => void;
const scheduleSearch: SidechatSearchSchedule = (work, delay) => {
  const timer = setTimeout(work, delay);
  return () => clearTimeout(timer);
};
const DEBOUNCE_MS = 200;
const EMPTY_RESULTS: readonly SidechatSearchResult[] = [];
type SearchPhase = "closed" | "unavailable" | "waiting" | "composing" | "empty" | "invalid" | "debouncing" | "loading" | "ready" | "error" | "stale";
type SearchSnapshot = Pick<SidechatSearchResponse, "historyEpoch" | "head"> & { queryKey: string };
type StaleReason = "epoch" | "head" | "cursor" | "hit" | "invalidated";
/** A completed owned neighborhood read, not proof of a mounted/matching row.
 * The navigation bridge still checks the current row/window before scrolling. */
export type SidechatSearchRevealIntent = Readonly<Extract<AgentFeedAroundOutcome, { status: "ready" }>> & {
  readonly id: number;
  readonly query: ParsedSidechatSearchQuery;
};
type RevealIdentity = { id: number; messageId: string };
type SearchReveal = RevealIdentity & (
  | { status: "loading" | "cancelled" | "missing" | "stale" | "changed" }
  | { status: "failure"; error: string }
  | { status: "ready" | "revealed"; intent: SidechatSearchRevealIntent }
);
type RevealReport = { status: "revealed" | "missing" | "changed" } | { status: "failure"; error: string };

export interface UseSidechatSearchArgs {
  kind: AgentKind;
  ownerKey: string;
  threadId: string | null;
  search: typeof getSidechatSearchPage | undefined;
  feed: Pick<AgentFeedReconcileState, "threadId" | "historyEpoch" | "head"> | null;
  loadAround: UseAgentFeedResult["loadAround"];
  schedule?: SidechatSearchSchedule;
}
interface Scope {
  sessionKey: string;
  threadId: string | null;
  search: typeof getSidechatSearchPage | undefined;
}
interface SearchState {
  scope: Scope;
  isOpen: boolean;
  query: string;
  composing: boolean;
  phase: SearchPhase;
  results: readonly SidechatSearchResult[];
  snapshot: SearchSnapshot | null;
  nextCursor: string | null;
  hasMore: boolean;
  scanComplete: boolean;
  loadingMore: boolean;
  error: string | null;
  moreError: string | null;
  staleReason: StaleReason | null;
  staleEpoch: number | null;
  reveal: SearchReveal | null;
}
interface FeedObservation { epoch: number; head: string; position: AgentFeedOrderPosition | null }
interface ReadRequest {
  scope: Scope;
  generation: number;
  controller: AbortController;
  snapshot: SearchSnapshot | null;
  observed: FeedObservation | null;
}
interface RevealRequest {
  scope: Scope;
  generation: number;
  id: number;
  messageId: string;
  epoch: number;
  query: ParsedSidechatSearchQuery;
  loader: UseAgentFeedResult["loadAround"];
  operation: AgentFeedAroundOperation | null;
}
const cacheReset = () => ({ results: EMPTY_RESULTS, snapshot: null, nextCursor: null, hasMore: false, scanComplete: false,
  loadingMore: false, error: null, moreError: null, staleReason: null, staleEpoch: null, reveal: null });
function initialState(scope: Scope, query = "", isOpen = false): SearchState {
  return { scope, query, isOpen, composing: false, phase: "closed", ...cacheReset() };
}
function headKey(head: AgentFeedOrderPosition | null): string {
  return head === null ? "null" : JSON.stringify([head.record, head.seq, head.createdAt, head.id]);
}
function observeFeed(args: UseSidechatSearchArgs): FeedObservation | null {
  const feed = args.feed;
  return feed === null || feed.threadId !== args.threadId || feed.historyEpoch === null
    ? null : { epoch: feed.historyEpoch, head: headKey(feed.head), position: feed.head };
}
function newestObservation(a: FeedObservation | null, b: FeedObservation | null): FeedObservation | null {
  if (a === null) return b;
  if (b === null) return a;
  if (a.epoch !== b.epoch) return a.epoch > b.epoch ? a : b;
  if (a.position === null) return b.position === null ? a : b;
  if (b.position === null) return a;
  return compareAgentFeedOrderPositions(a.position, b.position) >= 0 ? a : b;
}
function observationStaleness(snapshot: SearchSnapshot | null, previous: FeedObservation | null, next: FeedObservation): "epoch" | "head" | null {
  if (snapshot !== null) {
    if (next.epoch > snapshot.historyEpoch) return "epoch";
    // Eligible search head is not generally merged feed head. Equality does
    // prove catch-up, but inequality alone cannot prove an append occurred.
    if (previous?.epoch === snapshot.historyEpoch && next.epoch === snapshot.historyEpoch
      && previous.head !== next.head && next.head !== headKey(snapshot.head)) return "head";
  } else if (previous !== null && (previous.epoch !== next.epoch || previous.head !== next.head)) {
    return previous.epoch !== next.epoch ? "epoch" : "head";
  }
  return null;
}
const errorMessage = (error: unknown) => error instanceof Error ? error.message : "Sidechat search request failed";

export function useSidechatSearch(args: UseSidechatSearchArgs) {
  const sessionKey = agentFeedSessionKey(args.kind, args.ownerKey, args.threadId);
  // Reference identity, not key equality, rejects owner/session A-B-A closures.
  const scope = useMemo<Scope>(() => ({ sessionKey, threadId: args.threadId, search: args.search }), [sessionKey, args.threadId, args.search]);
  const observation = observeFeed(args), loadAround = args.loadAround;
  // Retain metadata, not an excess-property feed object with all its bodies.
  const latestRef = useRef({ loadAround, schedule: args.schedule, observation });
  latestRef.current = { loadAround, schedule: args.schedule, observation };
  const stateRef = useRef<SearchState>(initialState(scope));
  const [view, setView] = useState(stateRef.current);
  const activeScopeRef = useRef<Scope | null>(null);
  const generationRef = useRef(0);
  const revealSequenceRef = useRef(0);
  const readRef = useRef<ReadRequest | null>(null);
  const revealRef = useRef<RevealRequest | null>(null);
  const timerRef = useRef<{ cancel: () => void } | null>(null);
  const observationRef = useRef<FeedObservation | null>(null);

  const publish = useCallback(() => {
    if (activeScopeRef.current !== stateRef.current.scope) return;
    stateRef.current = { ...stateRef.current };
    setView(stateRef.current);
  }, []);
  const isCurrentScope = useCallback(() => activeScopeRef.current === scope && stateRef.current.scope === scope, [scope]);
  const stopRead = useCallback(() => {
    const timer = timerRef.current; timerRef.current = null; timer?.cancel();
    const request = readRef.current; readRef.current = null; request?.controller.abort();
  }, []);
  const stopReveal = useCallback(() => {
    const request = revealRef.current; revealRef.current = null; request?.operation?.cancel();
  }, []);
  const resetWork = useCallback((keepRows = false) => {
    generationRef.current += 1;
    stopRead(); stopReveal();
    const old = stateRef.current;
    stateRef.current = { ...old, ...cacheReset(), ...(keepRows ? { results: old.results, snapshot: old.snapshot } : {}) };
  }, [stopRead, stopReveal]);
  const markStale = useCallback((reason: StaleReason, epoch: number | null, revealStatus: "stale" | "missing" | "changed" | "cancelled" = "stale") => {
    generationRef.current += 1;
    stopRead(); stopReveal();
    const old = stateRef.current;
    stateRef.current = { ...old, phase: "stale", loadingMore: false, nextCursor: null, hasMore: false, scanComplete: false,
      error: null, moreError: null, staleReason: reason, staleEpoch: epoch,
      reveal: old.reveal === null ? null : { id: old.reveal.id, messageId: old.reveal.messageId, status: revealStatus } };
    publish();
  }, [stopRead, stopReveal, publish]);

  const requestPage = useCallback((more: boolean) => {
    if (!isCurrentScope() || readRef.current !== null) return;
    const old = stateRef.current;
    const query = old.query; // Do not retain the previous result cache in the async read.
    const parsed = parseSidechatSearchQuery(query);
    const search = scope.search, threadId = scope.threadId;
    if (!old.isOpen || old.composing || !parsed.ok || search === undefined || threadId === null) return;
    const cursor = more ? old.nextCursor : null;
    const expected = more ? old.snapshot : null;
    if (more && (old.phase !== "ready" || !old.hasMore || cursor === null || expected === null || expected.queryKey !== parsed.query.key)) return;
    const request: ReadRequest = { scope, generation: generationRef.current, controller: new AbortController(), snapshot: expected,
      observed: newestObservation(observationRef.current, latestRef.current.observation) };
    readRef.current = request;
    const current = () => activeScopeRef.current === request.scope && stateRef.current.scope === request.scope
      && readRef.current === request && request.generation === generationRef.current && !request.controller.signal.aborted;
    stateRef.current = { ...old, phase: more ? "ready" : "loading", loadingMore: more, error: null, moreError: null };
    publish();
    void (async () => {
      try {
        const response = await search(threadId, { q: query, ...(cursor === null ? {} : { before: cursor }) }, request.controller.signal);
        if (!current()) return;
        if (response.threadId !== threadId) throw new Error("The search response belongs to another thread.");
        const observed = newestObservation(newestObservation(request.observed, observationRef.current), latestRef.current.observation);
        if (observed !== null) {
          const changed = observationStaleness(expected, more ? observationRef.current : request.observed, observed);
          if (changed !== null) { markStale(changed, observed.epoch); return; }
        }
        if ((observed !== null && response.historyEpoch < observed.epoch) || (expected !== null && response.historyEpoch !== expected.historyEpoch)) {
          markStale("epoch", Math.max(response.historyEpoch, observed?.epoch ?? 0, expected?.historyEpoch ?? 0)); return;
        }
        if (expected !== null && headKey(response.head) !== headKey(expected.head)) { markStale("head", response.historyEpoch); return; }
        const retained = stateRef.current.results;
        const seen = new Set(more ? retained.map((row) => row.messageId) : []);
        const additions = response.results.filter((row) => { if (seen.has(row.messageId)) return false; seen.add(row.messageId); return true; });
        readRef.current = null;
        stateRef.current = { ...stateRef.current, phase: "ready", results: more ? additions.length === 0 ? retained : [...retained, ...additions] : additions,
          snapshot: more ? expected : { historyEpoch: response.historyEpoch, head: response.head, queryKey: parsed.query.key },
          nextCursor: response.nextCursor, hasMore: response.hasMore, scanComplete: response.scanComplete,
          loadingMore: false, error: null, moreError: null, staleReason: null, staleEpoch: null };
        publish();
      } catch (error) {
        if (!current()) return;
        if (error instanceof SidechatSearchStaleError) { markStale("cursor", error.historyEpoch); return; }
        readRef.current = null;
        stateRef.current = { ...stateRef.current, phase: more ? "ready" : "error", loadingMore: false,
          ...(more ? { moreError: errorMessage(error) } : { error: errorMessage(error) }) };
        publish();
      }
    })();
  }, [scope, isCurrentScope, markStale, publish]);

  const prepare = useCallback(() => {
    const state = stateRef.current;
    const parsed = parseSidechatSearchQuery(state.query);
    if (!state.isOpen) state.phase = "closed";
    else if (scope.search === undefined) state.phase = "unavailable";
    else if (scope.threadId === null) state.phase = "waiting";
    else if (state.composing) state.phase = "composing";
    else if (!parsed.ok) state.phase = parsed.error === "empty" ? "empty" : "invalid";
    else if (state.staleReason !== null) state.phase = "stale";
    else if (state.snapshot !== null) state.phase = "ready";
    else {
      state.phase = "debouncing";
      const generation = generationRef.current;
      const timer = { cancel: () => {} };
      timerRef.current = timer;
      timer.cancel = (latestRef.current.schedule ?? scheduleSearch)(() => {
        if (!isCurrentScope() || timerRef.current !== timer || generation !== generationRef.current) return;
        timerRef.current = null;
        requestPage(false);
      }, DEBOUNCE_MS);
    }
    publish();
  }, [scope, isCurrentScope, requestPage, publish]);

  useEffect(() => {
    const { query, isOpen } = stateRef.current;
    resetWork();
    activeScopeRef.current = scope;
    stateRef.current = initialState(scope, query, isOpen);
    observationRef.current = latestRef.current.observation;
    prepare();
    return () => {
      if (activeScopeRef.current !== scope) return;
      activeScopeRef.current = null;
      generationRef.current += 1;
      // Late, abort-ignoring adapters must not keep this result cache alive.
      const { query, isOpen } = stateRef.current;
      stateRef.current = initialState(scope, query, isOpen);
      observationRef.current = null;
      stopRead(); stopReveal();
    };
  }, [scope, resetWork, prepare, stopRead, stopReveal]);

  const observedEpoch = observation?.epoch ?? null, observedHead = observation?.head ?? null;
  useEffect(() => {
    if (!isCurrentScope()) return;
    const previous = observationRef.current;
    const request = readRef.current;
    const next = newestObservation(newestObservation(previous, request?.observed ?? null), latestRef.current.observation);
    if (next === null) return;
    observationRef.current = next;
    const state = stateRef.current;
    const snapshot = request === null ? state.snapshot : request.snapshot;
    if (state.isOpen && state.phase !== "stale" && (snapshot !== null || request !== null)) {
      const changed = observationStaleness(snapshot, request !== null && snapshot === null ? request.observed : previous, next);
      if (changed !== null) { markStale(changed, next.epoch); return; }
    }
    if (request !== null) request.observed = next;
  }, [scope, observedEpoch, observedHead, isCurrentScope, markStale]);

  useEffect(() => {
    const request = revealRef.current;
    if (!isCurrentScope() || request === null || request.loader === loadAround) return;
    stopReveal();
    stateRef.current = { ...stateRef.current, reveal: { id: request.id, messageId: request.messageId, status: "cancelled" } };
    publish();
  }, [scope, loadAround, isCurrentScope, stopReveal, publish]);

  const open = useCallback(() => {
    if (!isCurrentScope() || stateRef.current.isOpen) return;
    resetWork(); stateRef.current.isOpen = true; prepare();
  }, [isCurrentScope, resetWork, prepare]);
  const close = useCallback(() => {
    if (!isCurrentScope()) return;
    resetWork(); stateRef.current = { ...stateRef.current, isOpen: false, composing: false, phase: "closed" }; publish();
  }, [isCurrentScope, resetWork, publish]);
  const setQuery = useCallback((query: string) => {
    if (!isCurrentScope() || query === stateRef.current.query) return;
    resetWork(); stateRef.current.query = query; prepare();
  }, [isCurrentScope, resetWork, prepare]);
  const setComposing = useCallback((composing: boolean) => {
    if (!isCurrentScope() || composing === stateRef.current.composing) return;
    generationRef.current += 1; stopRead(); stopReveal();
    stateRef.current = { ...stateRef.current, composing, loadingMore: false, reveal: null };
    prepare();
  }, [isCurrentScope, stopRead, stopReveal, prepare]);
  const loadMore = useCallback(() => requestPage(true), [requestPage]);
  const refresh = useCallback(() => {
    if (!isCurrentScope() || !stateRef.current.isOpen) return;
    resetWork(true); requestPage(false);
  }, [isCurrentScope, resetWork, requestPage]);
  const retry = useCallback(() => {
    if (!isCurrentScope()) return;
    const state = stateRef.current;
    if (state.phase === "ready" && state.moreError !== null) requestPage(true);
    else if (state.phase === "error") { resetWork(true); requestPage(false); }
  }, [isCurrentScope, requestPage, resetWork]);

  const cancelReveal = useCallback((id?: number) => {
    if (!isCurrentScope()) return;
    const reveal = stateRef.current.reveal;
    if (reveal === null || (id !== undefined && id !== reveal.id)) return;
    stopReveal(); stateRef.current = { ...stateRef.current, reveal: { id: reveal.id, messageId: reveal.messageId, status: "cancelled" } }; publish();
  }, [isCurrentScope, stopReveal, publish]);
  // Bind activation to this cache lifetime even if a host reuses wire rows.
  // Callers pass the cached result itself, not a cloned/identifier-only row.
  const selectionSnapshot = view.scope === scope ? view.snapshot : null;
  const selectHit = useCallback((hit: SidechatSearchResult) => {
    if (!isCurrentScope()) return;
    const state = stateRef.current, parsed = parseSidechatSearchQuery(state.query);
    const threadId = scope.threadId, snapshot = state.snapshot;
    if (state.phase !== "ready" || state.composing || threadId === null || snapshot === null || snapshot !== selectionSnapshot || !parsed.ok
      || snapshot.queryKey !== parsed.query.key || !state.results.includes(hit)) return;
    stopReveal();
    const request: RevealRequest = { scope, generation: generationRef.current, id: ++revealSequenceRef.current, messageId: hit.messageId,
      epoch: snapshot.historyEpoch, query: parsed.query, loader: latestRef.current.loadAround, operation: null };
    revealRef.current = request;
    const current = () => activeScopeRef.current === request.scope && stateRef.current.scope === request.scope
      && revealRef.current === request && request.generation === generationRef.current && latestRef.current.loadAround === request.loader;
    stateRef.current = { ...stateRef.current, reveal: { id: request.id, messageId: request.messageId, status: "loading" } }; publish();
    void (async () => {
      try {
        const operation = request.loader(request.messageId, request.epoch);
        if (!current()) { operation.cancel(); return; }
        request.operation = operation;
        const outcome = await operation.completion;
        if (!current()) return;
        if (outcome.sessionKey !== scope.sessionKey || outcome.threadId !== threadId || outcome.messageId !== request.messageId) {
          throw new Error("The neighborhood completion belongs to another search target.");
        }
        if (outcome.status === "stale" || (outcome.status === "ready" && outcome.historyEpoch !== request.epoch)) {
          markStale("hit", outcome.historyEpoch); return;
        }
        if (outcome.status === "missing") { markStale("hit", outcome.historyEpoch, "missing"); return; }
        if (outcome.status === "cancelled" && outcome.reason === "invalidated") { markStale("invalidated", null, "cancelled"); return; }
        const identity = { id: request.id, messageId: request.messageId };
        if (outcome.status === "ready") {
          stateRef.current = { ...stateRef.current, reveal: { ...identity, status: "ready", intent: { ...outcome, id: request.id, query: request.query } } };
        } else if (outcome.status === "failure") {
          stateRef.current = { ...stateRef.current, reveal: { ...identity, status: "failure", error: outcome.error } };
        } else {
          stateRef.current = { ...stateRef.current, reveal: { ...identity, status: "cancelled" } };
        }
        publish();
      } catch (error) {
        if (!current()) return;
        stateRef.current = { ...stateRef.current, reveal: { id: request.id, messageId: request.messageId, status: "failure", error: errorMessage(error) } }; publish();
      }
    })();
  }, [scope, selectionSnapshot, isCurrentScope, stopReveal, markStale, publish]);
  const reportReveal = useCallback((id: number, report: RevealReport) => {
    if (!isCurrentScope()) return;
    const reveal = stateRef.current.reveal;
    if (reveal === null || reveal.id !== id || (reveal.status !== "ready" && reveal.status !== "revealed")) return;
    if (report.status === "changed" || report.status === "missing") { markStale("hit", reveal.intent.historyEpoch, report.status); return; }
    if (report.status === "failure") {
      stopReveal(); stateRef.current = { ...stateRef.current, reveal: { id, messageId: reveal.messageId, status: "failure", error: report.error } };
    } else {
      stateRef.current = { ...stateRef.current, reveal: { ...reveal, status: "revealed" } };
    }
    publish();
  }, [isCurrentScope, markStale, stopReveal, publish]);

  // Never render another owner/session's rows while its passive reset waits.
  const visible = view.scope === scope ? view : initialState(scope, view.query, view.isOpen);
  const validation = useMemo(() => parseSidechatSearchQuery(visible.query), [visible.query]);
  const { scope: _scope, ...state } = visible;
  return { ...state, validation, open, close, setQuery, setComposing, loadMore, refresh, retry, selectHit, cancelReveal, reportReveal };
}
