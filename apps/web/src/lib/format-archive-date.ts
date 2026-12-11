/**
 * Backup-archive timestamps — ONE formatter for every archive row (the
 * recovery screen's dialog and the Data section's list). Moved VERBATIM
 * from RecoveryRestoreDialog.tsx (BR-10): the Data section's archive rows
 * render the same date the recovery dialog's rows do, so the derivation is
 * one function, not a second hand-written copy.
 */
import { getLocale } from "../i18n/locale-helpers.js";

/**
 * The archive's date and time in the user's locale, MINUTE precision — the
 * seconds are gone (owner's answer of 2026-12-07: the seconds only, nothing
 * else in the look may change), so every field is numeric exactly as the
 * default rendering was, with the year kept because archives can lie months
 * apart. A bad timestamp shows raw, never "Invalid Date"
 * (formatTraceTimestamp's fallback).
 */
export function formatArchiveDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleString(getLocale(), { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
}
