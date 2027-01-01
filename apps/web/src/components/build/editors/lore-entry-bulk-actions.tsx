import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { bulkMutateLoreEntries, listLoreEntries } from "../../../api/lorebook-api.js";
import type { LoreEntryRecord } from "../../../api/types.js";
import type { TFunc } from "../../../i18n/locale-helpers.js";
import { runBulkContentMutation } from "../../../lib/bulk-content-mutation.js";
import { invalidateActiveContextPreview } from "../../../stores/context-preview-store.js";
import { BulkDeleteConfirmModal, BulkSelectionBar, getBulkConflictMessageKey, getBulkFailureReasonMessageKey } from "../../shared/bulk-selection-bar.js";
import { useBulkSelection } from "../../shared/use-bulk-selection.js";
import { LoreBulkActionButtons } from "./lore-bulk-action-buttons.js";

interface Args {
  bookId: string;
  bookName: string;
  filterKey: string;
  entries: readonly LoreEntryRecord[];
  isMobile: boolean;
  externalBusy: boolean;
  onBusyChange: (bookId: string, busy: boolean) => void;
  t: TFunc;
  beforeBulk: (bookId: string) => Promise<{ ok: boolean; release: () => void }>;
  reconcile: (bookId: string, rows: LoreEntryRecord[]) => void;
  setEntries: (rows: LoreEntryRecord[]) => void;
}

/** Selection is scoped to one accordion's rendered filter, not its DOM. */
export function useLoreEntryBulkActions(args: Args) {
  const { bookId, bookName, filterKey, entries, beforeBulk, reconcile, setEntries, t } = args;
  const scope = JSON.stringify([bookId, filterKey]);
  const liveScope = useRef(scope);
  liveScope.current = scope;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const ids = useMemo(() => entries.map((entry) => entry.id), [entries]);
  const selection = useBulkSelection({ scopeKey: scope, visibleIds: ids });
  const [localBusy, setBusy] = useState(false);
  const busy = localBusy || args.externalBusy;
  const lock = useRef(false);
  const [saveError, setSaveError] = useState(false);

  const run = async (action: "enable" | "disable" | "delete", selected: readonly string[], capturedScope: string) => {
    if (lock.current || args.externalBusy || selected.length === 0) return;
    lock.current = true;
    args.onBusyChange(bookId, true);
    setBusy(true);
    setSaveError(false);
    const stale = () => !mounted.current || liveScope.current !== capturedScope;
    let readAttempted = false;
    let readSucceeded = false;
    const read = async () => {
      readAttempted = true;
      const rows = await listLoreEntries(bookId);
      readSucceeded = true;
      if (!stale()) setEntries(rows);
      reconcile(bookId, rows);
      return rows;
    };
    let release: (() => void) | undefined;
    try {
      const admission = await beforeBulk(bookId);
      release = admission.release;
      if (!admission.ok) {
        if (!stale()) setSaveError(true);
        return;
      }
      if (stale()) return;
      const result = await runBulkContentMutation({
        ids: selected,
        scope: `lore-entries:${capturedScope}`,
        send: (chunk) => bulkMutateLoreEntries(bookId, action === "delete"
          ? { lorebookId: bookId, action, entryIds: [...chunk] }
          : { lorebookId: bookId, action, entryIds: [...chunk], enabled: action === "enable" }),
        rereadScope: async (submitted) => {
          const rows = await read();
          const byId = new Map(rows.map((row) => [row.id, row]));
          return submitted.filter((id) => action === "delete" ? !byId.has(id) : byId.get(id)?.enabled === (action === "enable"));
        },
        isStale: stale,
      });
      if (result.status === "busy") { if (!stale()) toast.info(t("bulk_conflict_busy")); return; }
      try { if (!readAttempted) await read(); } catch { /* Report the failed refresh below. */ }
      invalidateActiveContextPreview();
      if (result.status === "stale" || stale()) return;
      if (!readSucceeded) { toast.warning(t("bulk_result_refresh_failed")); return; }
      if (result.status === "ambiguous") {
        const remaining = [...result.failedIds, ...result.unresolvedIds, ...result.notSubmittedIds];
        selection.replaceSelection(remaining);
        toast.warning(remaining.length ? t("bulk_result_ambiguous", { n: remaining.length }) : t("bulk_result_ambiguous_settled"));
        return;
      }
      const remaining = [...result.failedIds, ...result.notSubmittedIds];
      if (remaining.length) selection.replaceSelection(remaining); else selection.clear();
      if (result.conflict) { toast.error(t(getBulkConflictMessageKey(result.conflict.code))); return; }
      const summary = t("bulk_result_summary", { applied: result.counts.applied, unchanged: result.counts.unchanged, absent: result.counts.alreadyAbsent, failed: result.counts.failed });
      const failure = result.items.find((item) => item.outcome === "failed");
      if (failure?.reason) toast.error(`${summary} ${t(getBulkFailureReasonMessageKey(failure.reason))}`);
      else toast.success(summary);
    } finally {
      release?.();
      lock.current = false;
      args.onBusyChange(bookId, false);
      if (mounted.current) setBusy(false);
    }
  };
  const confirm = selection.pendingConfirm;
  const ui = selection.active ? <>
    <BulkSelectionBar ariaLabel={t("bulk_entry_selection_label")} selectedCount={selection.selectedCount} totalCount={selection.totalCount}
      allSelected={selection.allSelected} isMixed={selection.isMixed} onToggleAll={selection.toggleAll} onClear={selection.clear}
      onDelete={() => selection.requestConfirm()} onExit={selection.exit} compactLabel={args.isMobile} busy={busy}
      rowClassName="!pl-[15px]"
      warning={saveError ? t("bulk_entry_save_failed") : undefined}
      actions={<LoreBulkActionButtons disabled={busy || selection.selectedCount === 0} t={t}
        onEnable={() => void run("enable", [...selection.orderedSelectedIds], scope)}
        onDisable={() => void run("disable", [...selection.orderedSelectedIds], scope)} />} />
    {confirm && <BulkDeleteConfirmModal title={t("bulk_entry_delete_title")} scopeLabel={bookName} count={confirm.count}
      consequence={t("bulk_entry_delete_consequence")} onCancel={selection.cancelConfirm} onConfirm={() => {
        const frozen = selection.consumeConfirm();
        if (frozen) void run("delete", frozen.ids, frozen.scopeKey);
      }} />}
  </> : <button type="button" aria-label={t("bulk_selection_enter_entries_aria")}
    onClick={selection.enter} className="self-start rounded px-2 py-1 font-ui text-[calc(var(--ui-fs)-2px)] text-t3 hover:bg-s2 hover:text-t1">
    {t("bulk_selection_enter")}
  </button>;
  return { selection, busy, ui };
}
