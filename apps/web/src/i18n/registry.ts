/**
 * Locale registry — the single source of truth for available UI languages.
 *
 * Adding a new language requires:
 *   1. Create `apps/web/src/i18n/locales/<id>.json` with the translated keys
 *      (copy `en.json` and translate every value).
 *   2. Append a {@link LocaleDef} entry to {@link LOCALES} below.
 *   3. Bundle the resource in i18n.ts and include it in i18next.config.ts.
 *
 * Everything else — the `Locale` type, storage validation, browser-language
 * auto-detection, and both language controls in InterfaceSettingsBody —
 * derives from this array. Consumers need no edits; i18n.ts bundles resources
 * synchronously, and i18next.config.ts declares the validation locale list.
 *
 * ## Auto-detection
 *
 * {@link detectBrowserLocale} matches `navigator.language` against each
 * locale's {@link LocaleDef.match} prefixes (case-insensitive). A locale with
 * no `match` is never auto-selected — it is only reachable when the user picks
 * it explicitly. See interface-settings-store.ts for the full priority chain
 * (saved choice → browser → default).
 */

export interface LocaleDef {
  /**
   * Persistent id — stored in localStorage and used as the selector value.
   * Must match the `locales/<id>.json` filename: `i18n.ts` bundles that file
   * as the locale's resource (static import — resources are bundled, nothing
   * is dynamically loaded), and `locales.test.ts` resolves the file by this
   * id to check its parity against English.
   */
  id: string;
  /** Native-language label shown in the selector (e.g. "Русский"). */
  label: string;
  /**
   * BCP-47 prefixes matched against `navigator.language` for auto-detection
   * (e.g. `["ru"]` matches `ru` and `ru-RU`). Omit for locales that should
   * not be auto-selected from the browser language.
   */
  match?: readonly string[];
}

/**
 * Ordered list of available locales. Order = display order in the selector.
 * The first entry is NOT special — {@link DEFAULT_LOCALE} controls the
 * fallback.
 */
export const LOCALES: readonly LocaleDef[] = [
  { id: "en", label: "English" },
  { id: "ru", label: "Русский", match: ["ru"] },
  // Simplified alone: a bare "zh" prefix would also capture zh-TW/zh-HK, and
  // the owner chose English for a Traditional-Chinese browser (2026-12-25).
  { id: "zh-cn", label: "简体中文", match: ["zh-cn", "zh-hans", "zh-sg"] },
];

/** Union of all locale ids. The canonical `Locale` type. */
export type Locale = (typeof LOCALES)[number]["id"];

export const DEFAULT_LOCALE: Locale = "en";

/** True if `id` is a registered locale id. */
export function isLocale(id: string): id is Locale {
  return LOCALES.some((l) => l.id === id);
}

/**
 * Coerce an arbitrary stored value into a valid locale id, falling back to the
 * default locale. Used by the language switcher and any storage reader.
 */
export function normalizeLocale(id: string | null | undefined): Locale {
  return id && isLocale(id) ? id : DEFAULT_LOCALE;
}

/**
 * Match `navigator.language` against registered locales' `match` prefixes
 * (case-insensitive). Returns {@link DEFAULT_LOCALE} when nothing matches.
 */
export function detectBrowserLocale(navLang: string): Locale {
  const nav = navLang.toLowerCase();
  for (const l of LOCALES) {
    if (l.match?.some((p) => nav.startsWith(p.toLowerCase()))) return l.id;
  }
  return DEFAULT_LOCALE;
}
