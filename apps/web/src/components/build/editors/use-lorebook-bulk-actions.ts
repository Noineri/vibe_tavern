import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { BulkContentCleanupWarning } from "@vibe-tavern/api-contracts";
import { bulkMutateLorebooks } from "../../../api/lorebook-api.js";
import type {
  AppCharacterEntry,
  ChatListItem,
  LorebookLinkRecord,
  LorebookRecord,
  PersonaRecord,
} from "../../../api/types.js";
import type { TFunc } from "../../../i18n/locale-helpers.js";
import { runBulkContentMutation } from "../../../lib/bulk-content-mutation.js";
import { invalidateActiveContextPreview } from "../../../stores/context-preview-store.js";
import {
  getBulkCleanupWarningMessageKey,
  getBulkConflictMessageKey,
  getBulkFailureReasonMessageKey,
} from "../../shared/bulk-selection-bar.js";
import { useBulkSelection, type BulkSelectionState } from "../../shared/use-bulk-selection.js";
import type { Scope } from "./LorebookAccordion.js";
import { formatLorebookBindingLabel } from "./lorebook-selection-row.js";
import type { Tab } from "./use-lorebook-editor-state.js";

const MAX_DELETE_PREVIEW_ITEMS = 4;

export interface LorebookDeletePreview {
  readonly items: readonly { readonly id: string; readonly label: string }[];
  readonly extraCount: number;
}

interface UseLorebookBulkActionsArgs {
  tab: Tab;
  scope: Scope;
  ownerId: string | null;
  chatId: string | null;
  nameSearch: string;
  visibleLorebooks: readonly LorebookRecord[];
  lorebookLinksMap: ReadonlyMap<string, LorebookLinkRecord[]>;
  characters: readonly AppCharacterEntry[];
  personas: readonly PersonaRecord[];
  chatsById: Readonly<Record<string, ChatListItem>>;
  refreshLorebooks: () => Promise<LorebookRecord[]>;
  onBooksRemoved: (removedBookIds: ReadonlySet<string>) => void;
  t: TFunc;
}

export interface LorebookBulkActions {
  selection: BulkSelectionState;
  busy: boolean;
  pendingDeletePreview: LorebookDeletePreview | null;
  bindingLabelFor: (lorebook: LorebookRecord) => string;
  isUnboundEntity: (lorebook: LorebookRecord) => boolean;
  enterSelection: () => void;
  exitSelection: () => void;
  openDeleteConfirm: () => void;
  cancelDeleteConfirm: () => void;
  confirmDelete: () => void;
  handleEnableSelected: () => void;
  handleDisableSelected: () => void;
}

function collectWarningMessages(
  warningsById: ReadonlyMap<string, readonly BulkContentCleanupWarning[]>,
  t: TFunc,
): string | null {
  const unique = new Set<BulkContentCleanupWarning>();
  for (const list of warningsById.values()) {
    for (const code of list) unique.add(code);
  }
  if (unique.size === 0) return null;
  return Array.from(unique, (code) => t(getBulkCleanupWarningMessageKey(code))).join(" ");
}

/**
 * Owns bulk selection, frozen confirmation preview, batch execution, and
 * post-action reconciliation for the World & Lore book list (BC-23).
 */
export function useLorebookBulkActions({
  tab,
  scope,
  ownerId,
  chatId,
  nameSearch,
  visibleLorebooks,
  lorebookLinksMap,
  characters,
  personas,
  chatsById,
  refreshLorebooks,
  onBooksRemoved,
  t,
}: UseLorebookBulkActionsArgs): LorebookBulkActions {
  const scopeKey = useMemo(
    () =>
      JSON.stringify([
        "lorebooks",
        tab,
        scope,
        scope === "entity" ? ownerId : null,
        scope === "chat" || scope === "current" ? chatId : null,
        nameSearch.trim().toLocaleLowerCase(),
      ]),
    [tab, scope, ownerId, chatId, nameSearch],
  );

  const visibleIds = useMemo(
    () => visibleLorebooks.map((lorebook) => lorebook.id),
    [visibleLorebooks],
  );

  const selection = useBulkSelection({
    scopeKey,
    visibleIds,
    exitOnScopeChange: false,
  });

  const [inflightScopes, setInflightScopes] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [pendingDeletePreview, setPendingDeletePreview] =
    useState<LorebookDeletePreview | null>(null);

  const mountedRef = useRef(true);
  const liveScopeKeyRef = useRef(scopeKey);
  liveScopeKeyRef.current = scopeKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Drop frozen preview whenever scope resets or confirmation closes.
  useEffect(() => {
    if (selection.pendingConfirm === null) {
      setPendingDeletePreview(null);
    }
  }, [selection.pendingConfirm, scopeKey]);

  const busy = inflightScopes.has(scopeKey);

  const bindingLabelFor = useCallback(
    (lorebook: LorebookRecord) =>
      formatLorebookBindingLabel(
        lorebook,
        lorebookLinksMap.get(lorebook.id) ?? [],
        lorebookLinksMap.has(lorebook.id),
        characters,
        personas,
        chatsById,
        t,
      ),
    [lorebookLinksMap, characters, personas, chatsById, t],
  );

  const isUnboundEntity = useCallback(
    (lorebook: LorebookRecord) =>
      lorebook.scopeType === "entity" &&
      lorebookLinksMap.has(lorebook.id) &&
      (lorebookLinksMap.get(lorebook.id)?.length ?? 0) === 0,
    [lorebookLinksMap],
  );

  const enterSelection = useCallback(() => {
    selection.enter();
  }, [selection]);

  const exitSelection = useCallback(() => {
    setPendingDeletePreview(null);
    selection.exit();
  }, [selection]);

  const runAction = useCallback(
    async (action: "enable" | "disable" | "delete", ids: readonly string[]) => {
      if (ids.length === 0) return;
      const capturedScope = liveScopeKeyRef.current;
      const targetEnabled = action === "enable";
      const isStale = (token: string) =>
        !mountedRef.current || liveScopeKeyRef.current !== token;

      setInflightScopes((prev) => {
        const next = new Set(prev);
        next.add(capturedScope);
        return next;
      });

      try {
        const outcome = await runBulkContentMutation({
          ids,
          scope: capturedScope,
          send: (chunkIds) =>
            bulkMutateLorebooks(
              action === "delete"
                ? { action: "delete", lorebookIds: [...chunkIds] }
                : { action, lorebookIds: [...chunkIds], enabled: targetEnabled },
            ),
          rereadScope: async (submittedIds) => {
            if (isStale(capturedScope)) return [];
            const liveRows = await refreshLorebooks();
            const liveById = new Map(liveRows.map((row) => [row.id, row]));
            return submittedIds.filter((id) => {
              const live = liveById.get(id);
              if (action === "delete") return live === undefined;
              return live !== undefined && live.enabled === targetEnabled;
            });
          },
          isStale,
        });

        if (outcome.status === "stale") return;

        if (outcome.status === "busy") {
          toast.info(t("bulk_conflict_busy"));
          return;
        }

        if (outcome.status === "ambiguous") {
          if (action === "delete") {
            const removedIds = new Set([
              ...outcome.appliedIds,
              ...outcome.alreadyAbsentIds,
              ...outcome.resolvedIds,
            ]);
            if (removedIds.size > 0) onBooksRemoved(removedIds);
          }
          invalidateActiveContextPreview();
          const remaining = [
            ...outcome.failedIds,
            ...outcome.unresolvedIds,
            ...outcome.notSubmittedIds,
          ];
          if (remaining.length > 0) {
            selection.replaceSelection(remaining);
            toast.warning(t("bulk_result_ambiguous", { n: remaining.length }));
          } else {
            selection.clear();
            toast.warning(t("bulk_result_ambiguous_settled"));
          }
          return;
        }

        // Completed: close removed active book/entry before refresh settles UI.
        if (action === "delete") {
          const removedIds = new Set([
            ...outcome.appliedIds,
            ...outcome.alreadyAbsentIds,
          ]);
          if (removedIds.size > 0) onBooksRemoved(removedIds);
        }

        let refreshFailed = false;
        try {
          await refreshLorebooks();
        } catch {
          refreshFailed = true;
        }
        if (outcome.appliedIds.length > 0 || outcome.alreadyAbsentIds.length > 0) {
          invalidateActiveContextPreview();
        }

        if (outcome.conflict !== undefined) {
          const retryIds = [...outcome.failedIds, ...outcome.notSubmittedIds];
          if (retryIds.length > 0) selection.replaceSelection(retryIds);
          else selection.clear();
          // Raw conflict `detail` is a log diagnostic only — never render it.
          toast.error(t(getBulkConflictMessageKey(outcome.conflict.code)));
        } else if (outcome.failedIds.length > 0) {
          selection.replaceSelection(outcome.failedIds);
        } else {
          selection.clear();
        }

        const warningText = collectWarningMessages(outcome.warningsById, t);
        if (warningText !== null) {
          toast.warning(warningText);
        }
        if (refreshFailed) {
          toast.warning(t("bulk_result_refresh_failed"));
        }

        if (outcome.conflict === undefined) {
          const hasMixedOutcome =
            outcome.failedIds.length > 0 ||
            outcome.unchangedIds.length > 0 ||
            outcome.alreadyAbsentIds.length > 0;
          if (hasMixedOutcome) {
            const summary = t("bulk_result_summary", {
              applied: outcome.counts.applied,
              unchanged: outcome.counts.unchanged,
              absent: outcome.counts.alreadyAbsent,
              failed: outcome.counts.failed,
            });
            const firstFailure = outcome.items.find((item) => item.outcome === "failed");
            if (firstFailure?.reason !== undefined) {
              toast.error(`${summary} ${t(getBulkFailureReasonMessageKey(firstFailure.reason))}`);
            } else {
              toast.success(summary);
            }
          } else {
            const key =
              action === "delete"
                ? "bulk_result_deleted_toast"
                : action === "enable"
                  ? "bulk_result_enabled_toast"
                  : "bulk_result_disabled_toast";
            toast.success(t(key, { n: outcome.counts.applied }));
          }
        }
      } finally {
        setInflightScopes((prev) => {
          if (!prev.has(capturedScope)) return prev;
          const next = new Set(prev);
          next.delete(capturedScope);
          return next;
        });
      }
    },
    [refreshLorebooks, onBooksRemoved, selection, t],
  );

  const openDeleteConfirm = useCallback(() => {
    const frozen = selection.requestConfirm();
    if (frozen === null) return;
    const byId = new Map(visibleLorebooks.map((lb) => [lb.id, lb]));
    const items = frozen.ids.slice(0, MAX_DELETE_PREVIEW_ITEMS).map((id) => {
      const lb = byId.get(id);
      return {
        id,
        label: lb ? `${lb.name} · ${bindingLabelFor(lb)}` : id,
      };
    });
    setPendingDeletePreview({
      items,
      extraCount: Math.max(0, frozen.count - MAX_DELETE_PREVIEW_ITEMS),
    });
  }, [selection, visibleLorebooks, bindingLabelFor]);

  const cancelDeleteConfirm = useCallback(() => {
    setPendingDeletePreview(null);
    selection.cancelConfirm();
  }, [selection]);

  const confirmDelete = useCallback(() => {
    const frozen = selection.consumeConfirm();
    if (frozen === null) return;
    setPendingDeletePreview(null);
    void runAction("delete", frozen.ids);
  }, [selection, runAction]);

  const handleEnableSelected = useCallback(() => {
    if (busy || selection.orderedSelectedIds.length === 0) return;
    void runAction("enable", [...selection.orderedSelectedIds]);
  }, [busy, selection.orderedSelectedIds, runAction]);

  const handleDisableSelected = useCallback(() => {
    if (busy || selection.orderedSelectedIds.length === 0) return;
    void runAction("disable", [...selection.orderedSelectedIds]);
  }, [busy, selection.orderedSelectedIds, runAction]);

  return {
    selection,
    busy,
    pendingDeletePreview,
    bindingLabelFor,
    isUnboundEntity,
    enterSelection,
    exitSelection,
    openDeleteConfirm,
    cancelDeleteConfirm,
    confirmDelete,
    handleEnableSelected,
    handleDisableSelected,
  };
}
