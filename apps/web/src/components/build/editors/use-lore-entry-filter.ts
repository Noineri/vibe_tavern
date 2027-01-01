import { useMemo, useState } from "react";
import type { LoreEntryRecord } from "../../../api/types.js";

/** Owns the accordion's name and activation-key filter. */
export function useLoreEntryFilter(entries: LoreEntryRecord[]) {
  // ── In-accordion search: name/content text query + activation-key tag
  //    filter. Owned here (not in the parent) because the accordion loads its
  //    own entries and the filter is a local view concern. Reuses ListSearchPanel
  //    (the sidebar character-search pattern); tag chips combine with AND.
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  // Secondary activation keys get their OWN combobox (a distinct input, not a
  // merged pool) so users can target them specifically — primary and secondary
  // are different activation surfaces in the lorebook model.
  const [selectedSecondaryKeys, setSelectedSecondaryKeys] = useState<string[]>([]);


  // Distinct activation keys across all entries — the tag pool for the
  // search combobox. Sorted for stable dropdown order.
  const availableKeys = useMemo(
    () =>
      Array.from(
        new Set(entries.flatMap((e) => e.keys).filter((k): k is string => !!k)),
      ).sort((a, b) => a.localeCompare(b)),
    [entries],
  );

  // Same for secondary keys — a separate pool for the separate input.
  const availableSecondaryKeys = useMemo(
    () =>
      Array.from(
        new Set(entries.flatMap((e) => e.secondaryKeys).filter((k): k is string => !!k)),
      ).sort((a, b) => a.localeCompare(b)),
    [entries],
  );

  // Filtered view of entries for the expanded list. Text query matches title
  // OR content (case-insensitive); primary key chips AND over entry.keys;
  // secondary key chips AND over entry.secondaryKeys. The primary and secondary
  // filters are independent (both must match). The header counter stays on the
  // full `entries.length` (total), not the filtered count.
  const isFiltering =
    searchQuery.trim() !== "" ||
    selectedKeys.length > 0 ||
    selectedSecondaryKeys.length > 0;
  const filteredEntries = useMemo(() => {
    if (!isFiltering) return entries;
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((e) => {
      if (q && !`${e.title} ${e.content}`.toLowerCase().includes(q)) return false;
      if (selectedKeys.length > 0 && !selectedKeys.every((k) => e.keys.includes(k)))
        return false;
      if (
        selectedSecondaryKeys.length > 0 &&
        !selectedSecondaryKeys.every((k) => e.secondaryKeys.includes(k))
      )
        return false;
      return true;
    });
  }, [entries, isFiltering, searchQuery, selectedKeys, selectedSecondaryKeys]);


  // Search panel disclosure (owner request 2026-09-29): the panel is
//    collapsed by default — the advanced-toggle pattern again. The badge on
//    the toggle keeps an ACTIVE filter visible while collapsed (a filtered
//    list with no visible reason is a trap).
  const [searchOpen, setSearchOpen] = useState(false);
  const activeFilterCount =
    (searchQuery.trim() !== "" ? 1 : 0) + selectedKeys.length + selectedSecondaryKeys.length;

  return { searchQuery, setSearchQuery, selectedKeys, setSelectedKeys, selectedSecondaryKeys, setSelectedSecondaryKeys, availableKeys, availableSecondaryKeys, isFiltering, filteredEntries, searchOpen, setSearchOpen, activeFilterCount };
}
