/** The event shape `isTextComposing` reads. Every keydown — a native DOM
 *  `KeyboardEvent` or a React synthetic event — satisfies this structurally,
 *  so the predicate takes either without a cast. */
export type TextComposingEvent = {
  readonly nativeEvent: KeyboardEvent;
};

/**
 * True while an input method (IME) is mid-composition — typing pinyin in the
 * Chinese locale, kana in Japanese, hangul in Korean. Such a keydown belongs
 * to the IME, not to the app: Enter confirms the candidate text instead of
 * sending, and some engines (Safari among them) report the key as the
 * placeholder `keyCode: 229` instead of the real code.
 *
 * A caller returns from the keydown before any key action of its own —
 * before the caller's handler AND before the component's own key handling —
 * and leaves the event neither prevented nor stopped: the input method must
 * keep it to finish its work. The same key after the composition has ended
 * behaves exactly as before (ZH_CN_LOCALE_PLAN, ZH-22).
 */
export function isTextComposing(event: TextComposingEvent): boolean {
  return event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
}
