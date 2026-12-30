/**
 * i18next instance + synchronous initialization.
 *
 * This is the runtime core that {@link "./context.tsx"} (useT) and
 * {@link "./locale-helpers.ts"} (getT) wrap, preserving the pre-migration
 * `useT()`/`getT()`/`getLocale()` surface so the ~1300 `t()` call sites are
 * not mass-rewritten.
 *
 * ## Why these options
 *
 * - **`keySeparator: false`** — the locale JSON is FLAT: `coauthor.review.hunk_n`
 *   is a literal key, not a path. Disabling the separator makes i18next do
 *   literal lookups instead of descending a nested object.
 * - **`nsSeparator: false`** — single namespace (`translation`); no `:` splitting.
 * - **`interpolation.prefix/suffix = "{"/"}"`** — the existing 1264 JSON values
 *   use `{var}` (e.g. `"Turn {n}"`). Matching the delimiters preserves every
 *   value verbatim — zero value rewrites.
 * - **`initAsync: false`** — i18next sets `isInitialized` and resolves the init
 *   callback synchronously, so `i18next.t` works the moment {@link initI18n}
 *   returns. This is what lets `getT()` serve early store actions BEFORE React
 *   mounts (the `useEffect`-driven dynamic `import()` of the old layer could
 *   not). NOTE: `initAsync` replaced the removed `initImmediate` option (v24
 *   rename; v26 removed the deprecated alias entirely).
 * - **Bundled `resources`** (static import, not lazy) — no backend, so a locale
 *   switch is an in-memory swap with no loading gap and thus no flash of raw
 *   keys (the old `LocaleProvider` reproduced this by keeping previous strings
 *   on a failed load; here it is inherent because nothing loads async).
 *
 * The default-locale resources are imported statically so they are available
 * synchronously at module-eval time; every secondary locale is bundled too
 * (en/ru/zh-cn today), which keeps a switch instant and flash-free. The third
 * locale is the bundle's largest single resource: zh-cn.json, 5 189 keys,
 * 341 KB as committed and 93 KB gzipped (measured on the committed file).
 */

import i18next, { type InitOptions } from "i18next";
import { initReactI18next } from "react-i18next";
import { LOCALES, DEFAULT_LOCALE, type Locale } from "./registry.js";
import en from "./locales/en.json";
import ru from "./locales/ru.json";
import zhCn from "./locales/zh-cn.json";

/**
 * Bundled translation resources, keyed by locale → namespace. The namespace is
 * the i18next default `translation`. Kept exported so tests and the CLI config
 * can reference the same source of truth.
 */
export const RESOURCES = {
	en: { translation: en },
	ru: { translation: ru },
	"zh-cn": { translation: zhCn },
} as const;

let initialized = false;

/**
 * The init options the application renders with, as one object — exported so
 * the resolution tests pin the REAL options on a fresh i18next instance,
 * never a replica (the interpolation test pins the same options end-to-end
 * through the shared instance).
 */
export function i18nInitOptions(lng: Locale): InitOptions {
	return {
		lng,
		fallbackLng: DEFAULT_LOCALE,
		supportedLngs: LOCALES.map((l) => l.id),
		resources: RESOURCES,
		ns: ["translation"],
		defaultNS: "translation",
		// The registry's locale ids are lower case by the plan's decision
		// (`zh-cn`, ZH_CN_LOCALE_PLAN.md). i18next canonicalizes such an id to
		// `zh-CN`, then rejects it against `supportedLngs` and silently serves
		// the English fallback for every key — found in the running app during
		// ZH-21's font self-check; the lower-case comparison makes the id the
		// registry stores resolve as themselves.
		lowerCaseLng: true,
		// FLAT keys — the `.` in e.g. "coauthor.review.hunk_n" is part of the
		// key name, not a nesting separator.
		keySeparator: false,
		nsSeparator: false,
		// Preserve the existing "{var}" interpolation syntax verbatim.
		// escapeValue:false — React owns HTML escaping (it escapes rendered
		// text itself); i18next's default escaper would leak literal entities
		// into the UI (a URL's / became &#x2F; in the local-status endpoint).
		interpolation: { prefix: "{", suffix: "}", escapeValue: false },
		// Synchronous init — `i18next.t` is usable the instant init returns,
		// which is what `getT()` relies on for pre-React-mount store actions.
		initAsync: false,
		// Plural suffix joins the literal flat key via the default `_` (e.g.
		// `summary_messages_count_one`). Works with keySeparator:false because
		// plural rules append to the whole key, not along a separator path.
		pluralSeparator: "_",
		// Do not log missing keys to stderr in production — the fallback chain
		// (current → en → key-as-value) already mirrors the old `strings[key] ?? key`.
		saveMissing: false,
	};
}

/**
 * Initialize the shared i18next instance synchronously. Idempotent — safe to
 * call from both the module-level boot in `main.tsx` and the `LocaleProvider`
 * mount effect. `lng` seeds the initial language from the synchronously
 * hydrated interface-settings store (saved choice, then browser detection).
 */
export function initI18n(lng: Locale = DEFAULT_LOCALE): void {
	if (initialized) return;
	i18next.use(initReactI18next).init(i18nInitOptions(lng));
	initialized = true;
}

export { i18next };
