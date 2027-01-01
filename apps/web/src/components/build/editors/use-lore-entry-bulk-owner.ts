import { useState } from "react";
import { reorderLoreEntries, updateLoreEntry } from "../../../api/lorebook-api.js";
import type { LoreEntryRecord } from "../../../api/types.js";

/** Keeps reconciliation and in-flight ownership alive when an accordion remounts. */
export function useLoreEntryBulkOwner(
  reconcile: (bookId: string, rows: LoreEntryRecord[]) => void,
  runEntryMutation: <T>(bookId: string, operation: () => Promise<T>) => Promise<T>,
) {
  const [rowsByBook, setRowsByBook] = useState<Map<string, LoreEntryRecord[]>>(() => new Map());
  const [busyBooks, setBusyBooks] = useState<Set<string>>(() => new Set());
  const handleReorderEntries = async (
    lorebookId: string,
    updates: Array<{ id: string; sortOrder: number; position?: string }>
  ) => {
    return runEntryMutation(lorebookId, () => reorderLoreEntries(lorebookId, updates));
  };

  // Entry-level enabled toggle, called from the entry list row switch.
  // Returns the updated record so the accordion can patch its local list.
  const handleToggleEntryEnabled = async (
    lorebookId: string,
    entryId: string,
    enabled: boolean,
  ): Promise<LoreEntryRecord> => {
    return runEntryMutation(lorebookId, () => updateLoreEntry(lorebookId, entryId, { enabled }));
  };

  return {
    handleReorderEntries,
    handleToggleEntryEnabled,
    propsFor(bookId: string) {
      return {
        reconciledEntries: rowsByBook.get(bookId),
        bulkEntriesBusy: busyBooks.has(bookId),
        onBulkEntriesBusyChange: (id: string, busy: boolean) => setBusyBooks((prev) => {
          const next = new Set(prev);
          if (busy) next.add(id); else next.delete(id);
          return next;
        }),
        reconcileBulkEntries: (id: string, rows: LoreEntryRecord[]) => {
          setRowsByBook((prev) => new Map(prev).set(id, rows));
          reconcile(id, rows);
        },
      };
    },
  };
}
