import { useEffect, useRef, useState } from "react";
import { listLoreEntries } from "../../../api/lorebook-api.js";
import type { LoreEntryRecord } from "../../../api/types.js";

export function useLoreEntryListData({ bookId, reconciledEntries, onReorderEntries, onToggleEntryEnabled }: {
  bookId: string;
  reconciledEntries?: LoreEntryRecord[];
  onReorderEntries: (updates: Array<{ id: string; sortOrder: number; position?: string }>) => Promise<LoreEntryRecord[]>;
  onToggleEntryEnabled: (entryId: string, enabled: boolean) => Promise<LoreEntryRecord>;
}) {
  // ── Entries: loaded up front (for the counter and token estimate in the header),
  //    and remain available when expanded.
  const [entries, setEntries] = useState<LoreEntryRecord[]>([]);


  const entryLoadVersion = useRef(0);
  const previousReconciliation = useRef(reconciledEntries);
  useEffect(() => {
    const version = ++entryLoadVersion.current;
    listLoreEntries(bookId).then((data) => {
      if (entryLoadVersion.current === version) setEntries(data);
    });
    return () => { entryLoadVersion.current += 1; };
  }, [bookId]);
  useEffect(() => {
    if (reconciledEntries && previousReconciliation.current !== reconciledEntries) {
      entryLoadVersion.current += 1;
      setEntries(reconciledEntries);
    }
    previousReconciliation.current = reconciledEntries;
  }, [reconciledEntries]);

  const handleReorderEntries = async (
    updates: Array<{ id: string; sortOrder: number; position?: string }>
  ) => {
    const nextEntries = await onReorderEntries(updates);
    setEntries(nextEntries);
  };

  // Toggle a single entry's enabled flag. Optimistically updates the local
  // list so the switch flips immediately, then commits via the parent's
  // updateLoreEntry call. On error we refetch to reconcile.
  const handleToggleEntryEnabled = async (entryId: string, enabled: boolean) => {
    const prev = entries;
    setEntries((cur) => cur.map((e) => (e.id === entryId ? { ...e, enabled } : e)));
    try {
      const updated = await onToggleEntryEnabled(entryId, enabled);
      setEntries((cur) => cur.map((e) => (e.id === entryId ? updated : e)));
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error("Failed to toggle lore entry enabled", error);
      setEntries(prev);
    }
  };

  return { entries, setEntries, handleReorderEntries, handleToggleEntryEnabled };
}
