/**
 * Digit grouping for a display number, in the interface's language
 * (`Intl.NumberFormat`, the same idiom the chat quota's money display builds
 * in `hooks/chat-quota-model.ts`): the separators belong to the language, not
 * to the code — a Russian reader expects groups separated the way the Russian
 * formatter separates them (a no-break space), an English reader hers (the
 * comma). Callers take the language from the same place they take their
 * translations (the `locale` of `useT()`), so a switch re-groups with the
 * switch. ONE construction site: format here, never re-derive a separator at
 * a call site (and never hand-write one into a test — build the expected
 * text with this function for the same numbers).
 */
export function formatGroupedNumber(value: number, locale: string): string {
  return new Intl.NumberFormat(locale).format(value);
}
