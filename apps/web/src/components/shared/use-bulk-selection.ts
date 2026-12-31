import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

/**
 * Shared explicit-selection state machine for all five bulk content surfaces
 * (BULK_CONTENT_ACTIONS_PLAN.md, Wave 1 unit BC-12): lorebooks, lore entries,
 * RP transcript messages, characters, and whole RP chats.
 *
 * Guarantees:
 * - Explicit mode: `toggle`, `selectAll`, `toggleAll` and `requestConfirm`
 *   do nothing outside selection mode.
 * - Stable ID snapshots: `selectAll` snapshots deduplicated IDs from the
 *   caller's full rendered dataset (`visibleIds`), never DOM nodes or a
 *   virtualized viewport, and never expands when new rows arrive.
 * - Scope/filter reset: changing `scopeKey` synchronously clears the
 *   selection and drops any pending confirmation with no stale frame and no
 *   resurrection on A -> B -> A transitions.
 * - Frozen confirm with duplicate-confirm guard: `requestConfirm` captures an
 *   immutable ID snapshot plus `scopeKey`; `consumeConfirm` atomically claims
 *   it once through a ref mutex so a double-click cannot submit twice.
 */

const EMPTY_ID_SET: ReadonlySet<string> = new Set<string>();

export interface FrozenBulkConfirm {
  /** Explicit scope/filter key active when the confirmation opened. */
  readonly scopeKey: string;
  /** Immutable, deduplicated, ordered ID snapshot captured at open time. */
  readonly ids: readonly string[];
  /** Number of IDs in `ids`. */
  readonly count: number;
}

export interface UseBulkSelectionOptions {
  /** Explicit scope + filter identity (e.g. "entries:<bookId>:<query>"). */
  scopeKey: string;
  /** Stable IDs of the full current list/filter (never a virtualized window). */
  visibleIds: readonly string[];
  /** When true, changing `scopeKey` also exits selection mode (default false:
   *  clears selection while staying in selection mode, matching search filters). */
  exitOnScopeChange?: boolean;
}

export interface BulkSelectionState {
  readonly active: boolean;
  readonly selectedIds: ReadonlySet<string>;
  readonly orderedSelectedIds: readonly string[];
  readonly totalCount: number;
  readonly selectedCount: number;
  readonly allSelected: boolean;
  readonly isMixed: boolean;
  readonly pendingConfirm: FrozenBulkConfirm | null;
  enter: () => void;
  exit: () => void;
  toggle: (id: string) => void;
  selectAll: () => void;
  toggleAll: () => void;
  clear: () => void;
  replaceSelection: (ids: readonly string[]) => void;
  requestConfirm: () => FrozenBulkConfirm | null;
  cancelConfirm: () => void;
  consumeConfirm: () => FrozenBulkConfirm | null;
}

interface InternalSelectionState {
  scopeKey: string;
  active: boolean;
  selectedIds: ReadonlySet<string>;
  pendingConfirm: FrozenBulkConfirm | null;
}

function dedupeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  return unique;
}

function orderSelectedIds(
  uniqueVisibleIds: readonly string[],
  selectedIds: ReadonlySet<string>,
): readonly string[] {
  if (selectedIds.size === 0) return [];
  const ordered: string[] = [];
  const emitted = new Set<string>();
  for (const id of uniqueVisibleIds) {
    if (selectedIds.has(id)) {
      ordered.push(id);
      emitted.add(id);
    }
  }
  for (const id of selectedIds) {
    if (!emitted.has(id)) ordered.push(id);
  }
  return ordered;
}

function createResetState(
  scopeKey: string,
  keepActive: boolean,
): InternalSelectionState {
  return {
    scopeKey,
    active: keepActive,
    selectedIds: EMPTY_ID_SET,
    pendingConfirm: null,
  };
}

export function useBulkSelection({
  scopeKey,
  visibleIds,
  exitOnScopeChange = false,
}: UseBulkSelectionOptions): BulkSelectionState {
  const uniqueVisibleIds = useMemo(() => dedupeIds(visibleIds), [visibleIds]);

  const [state, setState] = useState<InternalSelectionState>(() =>
    createResetState(scopeKey, false),
  );

  // React's documented previous-prop state adjustment prevents a stale-frame
  // render under a new scope and ensures A -> B -> A never resurrects old IDs.
  let current = state;
  if (state.scopeKey !== scopeKey) {
    current = createResetState(scopeKey, exitOnScopeChange ? false : state.active);
    setState(current);
  }

  // Refs guard synchronous re-entry (e.g. double-clicking Confirm in the same
  // tick) and keep callbacks reading the latest scope/visible snapshot.
  const latestScopeRef = useRef(scopeKey);
  const latestVisibleRef = useRef(uniqueVisibleIds);
  const activeConfirmRef = useRef<FrozenBulkConfirm | null>(null);
  const activeStateRef = useRef(current);

  useLayoutEffect(() => {
    const scopeChanged = latestScopeRef.current !== scopeKey;
    latestScopeRef.current = scopeKey;
    latestVisibleRef.current = uniqueVisibleIds;
    activeStateRef.current = current;
    if (scopeChanged) {
      activeConfirmRef.current = null;
    }
  }, [scopeKey, uniqueVisibleIds, current]);

  const totalCount = uniqueVisibleIds.length;
  const selectedCount = current.selectedIds.size;

  const visibleSelectedCount = useMemo(() => {
    if (current.selectedIds.size === 0 || uniqueVisibleIds.length === 0) return 0;
    let count = 0;
    for (const id of uniqueVisibleIds) {
      if (current.selectedIds.has(id)) count += 1;
    }
    return count;
  }, [uniqueVisibleIds, current.selectedIds]);

  const allSelected = totalCount > 0 && visibleSelectedCount === totalCount;
  const isMixed = selectedCount > 0 && !allSelected;

  const orderedSelectedIds = useMemo(
    () => orderSelectedIds(uniqueVisibleIds, current.selectedIds),
    [uniqueVisibleIds, current.selectedIds],
  );

  const enter = useCallback(() => {
    activeConfirmRef.current = null;
    const next = createResetState(latestScopeRef.current, true);
    activeStateRef.current = next;
    setState(next);
  }, []);

  const exit = useCallback(() => {
    activeConfirmRef.current = null;
    const next = createResetState(latestScopeRef.current, false);
    activeStateRef.current = next;
    setState(next);
  }, []);

  const toggle = useCallback((id: string) => {
    const liveScope = latestScopeRef.current;
    const prev = activeStateRef.current;
    if (prev.scopeKey !== liveScope || !prev.active) return;
    const nextIds = new Set(prev.selectedIds);
    if (nextIds.has(id)) nextIds.delete(id);
    else nextIds.add(id);
    activeConfirmRef.current = null;
    const next: InternalSelectionState = {
      scopeKey: liveScope,
      active: true,
      selectedIds: nextIds,
      pendingConfirm: null,
    };
    activeStateRef.current = next;
    setState(next);
  }, []);

  const selectAll = useCallback(() => {
    const liveScope = latestScopeRef.current;
    const prev = activeStateRef.current;
    if (prev.scopeKey !== liveScope || !prev.active) return;
    const snapshot = latestVisibleRef.current;
    activeConfirmRef.current = null;
    const next: InternalSelectionState = {
      scopeKey: liveScope,
      active: true,
      selectedIds: snapshot.length > 0 ? new Set(snapshot) : EMPTY_ID_SET,
      pendingConfirm: null,
    };
    activeStateRef.current = next;
    setState(next);
  }, []);

  const clear = useCallback(() => {
    const liveScope = latestScopeRef.current;
    const prev = activeStateRef.current;
    if (prev.scopeKey !== liveScope || !prev.active) return;
    activeConfirmRef.current = null;
    const next: InternalSelectionState = {
      scopeKey: liveScope,
      active: true,
      selectedIds: EMPTY_ID_SET,
      pendingConfirm: null,
    };
    activeStateRef.current = next;
    setState(next);
  }, []);

  const toggleAll = useCallback(() => {
    const liveScope = latestScopeRef.current;
    const prev = activeStateRef.current;
    if (prev.scopeKey !== liveScope || !prev.active) return;
    const liveVisible = latestVisibleRef.current;
    const currentlyAll =
      liveVisible.length > 0 && liveVisible.every((id) => prev.selectedIds.has(id));
    activeConfirmRef.current = null;
    const next: InternalSelectionState = {
      scopeKey: liveScope,
      active: true,
      selectedIds:
        currentlyAll || liveVisible.length === 0 ? EMPTY_ID_SET : new Set(liveVisible),
      pendingConfirm: null,
    };
    activeStateRef.current = next;
    setState(next);
  }, []);

  const replaceSelection = useCallback((ids: readonly string[]) => {
    const liveScope = latestScopeRef.current;
    const unique = dedupeIds(ids);
    activeConfirmRef.current = null;
    const next: InternalSelectionState = {
      scopeKey: liveScope,
      active: true,
      selectedIds: unique.length > 0 ? new Set(unique) : EMPTY_ID_SET,
      pendingConfirm: null,
    };
    activeStateRef.current = next;
    setState(next);
  }, []);

  const requestConfirm = useCallback((): FrozenBulkConfirm | null => {
    const liveScope = latestScopeRef.current;
    const liveState = activeStateRef.current;
    if (liveState.scopeKey !== liveScope || !liveState.active) return null;
    if (activeConfirmRef.current !== null) return null;
    const frozenIds = Object.freeze(
      orderSelectedIds(latestVisibleRef.current, liveState.selectedIds),
    );
    if (frozenIds.length === 0) return null;
    const snapshot: FrozenBulkConfirm = Object.freeze({
      scopeKey: liveScope,
      ids: frozenIds,
      count: frozenIds.length,
    });
    activeConfirmRef.current = snapshot;
    const next: InternalSelectionState = {
      scopeKey: liveScope,
      active: true,
      selectedIds: liveState.selectedIds,
      pendingConfirm: snapshot,
    };
    activeStateRef.current = next;
    setState(next);
    return snapshot;
  }, []);

  const cancelConfirm = useCallback(() => {
  const liveScope = latestScopeRef.current;
    const prev = activeStateRef.current;
    activeConfirmRef.current = null;
    if (prev.scopeKey !== liveScope || prev.pendingConfirm === null) return;
    const next: InternalSelectionState = {
      ...prev,
      pendingConfirm: null,
    };
    activeStateRef.current = next;
    setState(next);
  }, []);

  const consumeConfirm = useCallback((): FrozenBulkConfirm | null => {
    const liveScope = latestScopeRef.current;
    const snapshot = activeConfirmRef.current;
    if (snapshot === null) return null;
    activeConfirmRef.current = null;
    const prev = activeStateRef.current;
    if (prev.pendingConfirm !== null) {
      const next: InternalSelectionState = {
        ...prev,
        pendingConfirm: null,
      };
      activeStateRef.current = next;
      setState(next);
    }
    if (snapshot.scopeKey !== liveScope) return null;
    return snapshot;
  }, []);

  return {
    active: current.active,
    selectedIds: current.selectedIds,
    orderedSelectedIds,
    totalCount,
    selectedCount,
    allSelected,
    isMixed,
    pendingConfirm: current.pendingConfirm,
    enter,
    exit,
    toggle,
    selectAll,
    toggleAll,
    clear,
    replaceSelection,
    requestConfirm,
    cancelConfirm,
    consumeConfirm,
  };
}
