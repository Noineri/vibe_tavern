# Adding a new language

> Companion to [Frontend Architecture](../architecture/frontend.md) and [AD-021](../architecture/decisions.md#ad-021-locale-registry-over-scattered-type-literals-for-i18n) / [AD-022](../architecture/decisions.md#ad-022-flexible-layouts-over-fixed-widths-for-translated-text).

Localization is **registry-driven**, exactly like theming.
There is one source of truth for available languages — `apps/web/src/i18n/registry.ts` — and every consumer (the `Locale` type, storage validation, browser-language detection, and both language controls in `InterfaceSettingsBody`) derives from it.
Adding a language is four mechanical steps: create its translation JSON, register its id, bundle its resource in `i18n/i18n.ts`, and include its id in the `i18next-cli` config.
Resources are bundled synchronously; `LocaleProvider` needs no change.

The two things that are *not* automatic — layout breakage from longer strings, and the pre-React placeholder exception — are documented below; read those sections before you translate.

---

## Where things live (orientation)

```
apps/web/src/
├── i18n/
│   ├── registry.ts                ← LOCALES array — the single source of truth
│   ├── i18n.ts                     static imports + RESOURCES — edit to bundle a language
│   ├── context.tsx                 LocaleProvider + useT() hook
│   ├── locale-helpers.ts           getT()/getLocale() for non-React contexts
│   ├── locales.test.ts             parity: every registered locale against English
│   ├── registry.test.ts            the detection rule
│   └── locales/
│       ├── en.json                 flat key → string (copy this, translate every value)
│       ├── ru.json
│       └── zh-cn.json              Simplified Chinese — see zh-cn-locale.md beside this guide
└── (consumers — no edits needed when adding a language)
    ├── main.tsx                    initializes i18next from the hydrated preference store
    ├── stores/interface-settings-store.ts   saved locale validation + browser fallback
    ├── lib/local-storage.ts        DEFAULT_TWEAKS.lang = DEFAULT_LOCALE
    └── components/settings/interface-settings-body.tsx   shared compact/mobile language controls
```

The consumers adapt automatically; only the registry, bundled resources and CLI locale list need registration edits.
**Do not touch the consumers when adding a language.**

---

## The 4 steps

### 1. Create the translation JSON

Copy `apps/web/src/i18n/locales/en.json` to `<id>.json` (e.g. `de.json`) and translate **every** value. The format is a flat `key → string` map — no nesting, no arrays:

```json
{
  "tweaks_title": "Einstellungen",
  "tweaks_language": "Sprache",
  "loading_app": "Vibe Tavern wird geladen …",
  "..."
}
```

The filename **must** match the `id` you register in step 2 and bundle in step 3.
Leave no untranslated values behind: missing translations fall back to English, and a key absent from both the selected locale and English renders as the key itself.

> **Don't merge partial translations incrementally into `en.json`.** New keys are added to `en.json` first (English is the source), then propagated to every other locale file. If you are adding keys as part of a feature, add them to *all* locale files in the same change — a key present in `en.json` but absent in `ru.json` falls back to English in Russian — and, since the parity test landed with the third locale, turns `apps/web/src/i18n/locales.test.ts` red.
That test compares every registered locale with English and fails on a missing key, a key English lacks, an empty value, or a lost `{variable}` or `{{user}}`/`{{char}}`; run it per file while you work: `bun run test:file -- apps/web/src/i18n/locales.test.ts`.

### 2. Register it

Append a `LocaleDef` to the `LOCALES` array in `apps/web/src/i18n/registry.ts`:

```ts
export const LOCALES: readonly LocaleDef[] = [
  { id: "en", label: "English" },
  { id: "ru", label: "Русский", match: ["ru"] },
  { id: "de", label: "Deutsch", match: ["de"] },  // ← new
];
```

The registry entry adds the language to both shared controls and to preference validation/browser detection.
Complete the bundled-resource and validation steps below before shipping it.

| Field | What it is |
|-------|------------|
| `id` | Persistent id (`state.settings.lang` inside the `vibe-tavern.interface-settings` localStorage envelope) and the JSON filename. **Lowercase, no region suffix** unless you ship region variants (`pt-br` is fine; `de-DE` is not — use `de`). |
| `label` | Native-language name shown in the picker — **write it in that language**, not English ("Deutsch", not "German"). |
| `match` | BCP-47 prefixes matched against `navigator.language` for auto-detection, case-insensitive. `["de"]` matches both `de` and `de-AT`. **Omit for locales that should never auto-select** (e.g. a deliberately-added language a user must pick explicitly). Without `match`, the locale is reachable only via the picker. |

> **Order matters:** the array order is the display order in both pickers.
>
> **The default** is controlled by `DEFAULT_LOCALE` in the same file (currently `"en"`), not by array position. Most additions should leave the default alone.

### 3. Bundle the translation resource

Add a static import and a matching `RESOURCES` entry in `apps/web/src/i18n/i18n.ts`:

```ts
import de from "./locales/de.json";

export const RESOURCES = {
  en: { translation: en },
  ru: { translation: ru },
  de: { translation: de },
} as const;
```

Initialization and language switches use these in-memory resources, not dynamic JSON imports.
`main.tsx` seeds i18next from the synchronously hydrated `interface-settings-store.ts`: a valid saved choice wins over browser detection, then the default.
The store migrates the legacy `vibe-tavern.tweaks` locale without deleting the legacy key.
The shared body updates both the persisted preference and the active locale context.

### 4. Add it to the validation gate's locale list

Append the same `id` to the `locales` array in `apps/web/i18next.config.ts`:

```ts
export default defineConfig({
  locales: ["en", "ru", "de"],  // ← add the new id here
  // ...
});
```

This is the config the `i18next-cli` gate consumes (`bun run i18n:check`).
If the id is missing here, the gate will not extract into or check the new locale file, so a key forgotten in `de.json` would ship silently.
The runtime registry (step 2), bundled `RESOURCES` (step 3) and this array must list the same ids — the registry drives available languages, resources supply their strings, and this array drives the CI gate.

---

## Validation: `bun run i18n:check`

The steps above are mechanical, but copying a JSON file by hand is exactly where drift creeps in — a key forgotten in the new locale, a value left empty, or a feature merged later that adds a key to `en.json` but not to yours. The i18next-cli gate exists to catch all of that before a user sees a raw `tweaks_title` string where a label should be. It runs as part of `bun run check`; invoke it directly with `bun run i18n:check`.

`i18n:check` runs two commands in sequence (configured in `apps/web/i18next.config.ts`):

```sh
cd apps/web && bunx i18next-cli extract --ci && bunx i18next-cli status
```

| Command | Level | What it catches |
|---------|-------|-----------------|
| `extract --ci` | **HARD** (exit 1 if files would change) | a `t("key")` call in code with no matching entry in the JSON (the key would be added → exit 1), or any phantom key that would be added. After running, re-run `extract` (without `--ci`) to write the missing keys into the locale files, then translate them. |
| `status` | **HARD** (exit 1 on incomplete) | a key present but with an empty value in any non-primary locale. Also reports per-locale progress. **Plural-aware**: it understands that English needs only `_one`/`_other` while Russian needs `_one`/`_few`/`_many`/`_other`, so it does not flag the suffix divergence as a parity error. |

`en.json` is the source of truth (the primary locale). `extract` adds new keys to every locale in the `locales` array with a derived placeholder value; you then fill in real translations and `status` confirms nothing is empty.

When adding a language, your loop is: create the JSON, register and bundle it (steps 1–4), run `bun run i18n:types`, then run `bun run i18n:check`, and fix until both commands pass — `extract --ci` prints `✅ No files were updated` and `status` shows your locale at `100%`.
Empty-value errors from `status` mean a key you left untranslated (or the derived placeholder you forgot to replace); `extract --ci` failures mean a key used in code is missing from your file.

> **Count-bearing keys and CLDR plurals.** A key called as `t("summary_messages_count", { count: n })` is pluralized automatically: the tool expects `summary_messages_count_one`/`_other` (English) and `summary_messages_count_one`/`_few`/`_many`/`_other` (Russian, Polish, etc.). When you copy `en.json`, copy the `_one`/`_other` plural pairs too, and add the extra `_few`/`_many` forms your language's CLDR rule requires. The plural suffix separator is `_` (set via `pluralSeparator` in the config). If your language has a count-bearing call site the extractor hasn't seen, `extract` will generate the right suffix set for your locale automatically — just translate the values.

> **What the old custom checker did that this gate does not.** The retired `scripts/i18n-check.ts` also ran advisory `[unused]` (dead-key detection), `[dynamic]` (unresolvable `t()` calls), and `[hardcoded]` (raw user-facing strings) warnings, plus a strict same-key-set `[parity]` check that broke on CLDR plural divergence. The i18next-cli gate replaces the hard checks (plural-aware) and drops those advisories. Dynamic keys (`t(\`prefix_${x}\`)`, registry-driven `t(labelKey)`) are preserved by `removeUnusedKeys: false` rather than flagged.

> **Advisory hardcoded-string scan: `bun run i18n:lint`.** A separate, non-blocking `i18next-cli lint` command is available for catching raw user-facing strings that bypass i18n (`<button>Cancel</button>` instead of `{t("cancel")}`). It is **not** part of `bun run check` (its signal-to-noise is too low to gate on — ~38 residual findings are legitimate non-translatable content: font-sample "Aa", units "px", emojis, brand names, demo/preview copy). Run it on demand during a translation pass and eyeball the output for genuine new hardcoded strings. `dev/**` is excluded (not shipped UI); SillyTavern-macro literals (`{{char}}`/`{{user}}` shown verbatim in hints) are suppressed via `checkInterpolationParams: false` in the config.

---

## Layout & text length

**Read [AD-022](../architecture/decisions.md#ad-022-flexible-layouts-over-fixed-widths-for-translated-text) for the full rationale.** The short version: translated text is longer than English — Russian runs ~20–30% longer, and every language breaks the layout in its own way. A layout sized to the English string will clip or overflow the moment a translator fills in a real value.

The rule, enforced by review (there is no linter): **no fixed widths on elements whose text comes from i18n keys.** Let containers size to their content.

```tsx
// ✗ BAD — fits "English" / "Русский" but clips "Українська" or "Deutsch (Sie-Form)"
<DropdownSelect className="w-[110px]" options={langOptions} ... />

// ✓ GOOD — grows with the longest label
<DropdownSelect className="min-w-[110px]" options={langOptions} ... />
```

Concrete guidance:

- **Selectors, buttons, labels:** `w-auto` / `inline-flex` / `flex` + `gap`. Use `min-w` only to guarantee a tap target (e.g. `min-h-[40px]`), never to fit a specific word.
- **Segment controls with equal-width siblings:** `flex-1` on each so they grow together to the widest, instead of pinning one to a fixed width.
- **`truncate` + `max-w`:** only for genuinely unbounded content (user input, message bodies, entity names) — never for fixed UI labels, where hiding the text hides the meaning.
- **Pair a label with a control via `flex` + `gap`,** not by pixel-padding the label to push the control over.

When you add or move UI text, **verify at mobile width in both `en` and your new locale** before considering it done — the narrow viewport surfaces length problems fastest. Use the Playwright MCP server (`browser_resize` to mobile → `browser_snapshot`), or `bun run dev:web` with the viewport toggled. Russian is the stress test: if it fits at 375px wide in Russian, it fits in any current locale.

---

## The pre-React / pre-SPA exception

Two surfaces render **before** the SPA bundle parses and therefore **cannot read the registry or load locale JSON**:

- `services/api/src/server/loading-placeholder.ts` — the server-boot branded page (shown while Bun opens the DB, scans assets, probes providers).
- `apps/web/index.html` `#vt-splash` — the first-paint splash shown until React mounts.

Both intentionally show **only the animated logo, no text.** This is the resolution to the trade-off in [AD-021](../architecture/decisions.md#ad-021-locale-registry-over-scattered-type-literals-for-i18n): any user-visible text here would have to be duplicated inline and hand-synced per language (the i18n JSON is loaded by React at runtime, not available statically), so instead there is nothing to localize. **Do not add a "Loading…" caption to either surface** — it would silently stay English for every non-English user unless you hand-maintain a per-locale inline table alongside the registry, which defeats the single-source-of-truth goal.

The one loading string that *is* localized — `loading_app` — lives in `apps/web/src/app.tsx` and renders inside React, so it flows through the registry like any other key.

---

## Per-locale content logic (not registration)

A few components branch on the active locale for **linguistic or content** reasons that i18n keys can't express:

- `components/build/editors/LorebookEditor.tsx` — a `locale === "ru"` branch for locale-specific UI behavior.
- `toLocaleString(locale)` — number/date formatting driven by the locale string, which works for any registered id automatically.
- Count-bearing strings need NO per-locale branch — the REFERENCE implementation is the `token_count` plural family (`BuildMode.tsx` `formatTokenCount`): `t("token_count", { count })` with `_one`/`_few`/`_many`/`_other` suffix keys, plus the bare base key carrying the "other" value in BOTH locales (the i18n:types union keys off the base). The number itself is grouped separately via `toLocaleString(locale)`, so the key values hold the bare word. (The former hand-rolled `locale === "ru"` ladder in `BuildMode.tsx` was migrated to this mechanism — do not reintroduce per-locale plural ladders.)
- A count-bearing sentence that shows the number inside the sentence keeps two values apart: `count` is the raw number — it alone chooses the plural form — and the grouped spelling travels in its own interpolation variable.
  - Reference: the restore share `settings_data_restore_progress_files` (`RestoreProgressDetail` in `settings/backup-restore/restore-progress.tsx`) passes `count` as the share's raw total, and `done` and `total` as its two numbers through `formatGroupedNumber` (`lib/format-grouped-number.ts`).
  - Why: a pre-formatted string handed as `count` never selects a form — the translation silently falls back to the base sentence — and a large total hides it, because every form of a large number reads the same.
  - Incident: the share read the many-form noun after 21 in Russian for one commit (7b1e8f980 → 5e5ca85d3, 2026-12-16); its test now pins totals of 21 and 1.

These are **legitimate per-locale logic, not registration sites.** They do not need editing when you add a language *unless your new language has the same kind of need* (e.g. Polish and Czech share Russian's three-form plural rule; Arabic has six). If it does, add a parallel branch — but prefer a general rule over `locale === "x"` ladders where possible (e.g. a plural-form table keyed by locale scales better than nested `if`s). Number/date formatting via `toLocaleString` already scales for free.

---

## A language in another script

The four steps above are all a Latin-script language needs.
A language that writes in another script brings four things more, and the first of them is Chinese — [The Simplified Chinese locale](./zh-cn-locale.md) is the guide for each as it stands today.

- **Fonts.** The system faces of an operating system are not open and do not travel with the application; the owner's ruling of 2026-12-25 is open fonts, bundled.
  `apps/web/public/fonts/zh-cn/` holds Noto Sans SC and LXGW WenKai as woff2 slices with `unicode-range`, declared in the generated `apps/web/src/styles/zh-cn-fonts.css`; `styles.css` sets the two families under `html:lang(zh)` alone.
  The drift test `scripts/zh-cn-fonts.test.ts` holds the coverage and the size limits.
- **The id's case.** i18next canonicalizes a lower-case region suffix (`zh-cn` to `zh-CN`) and then rejects the id against `supportedLngs` — every key falls back to English, silently.
  `i18nInitOptions(lng)` in `apps/web/src/i18n/i18n.ts` carries `lowerCaseLng: true`, and `i18n.test.ts` pins the resolution; a locale id with a region suffix depends on that option.
- **The input method.** While a Chinese, Japanese or Korean input method is composing, a keydown belongs to the method: Enter confirms the candidate, and some engines report the key as `keyCode: 229`.
  Every text field reads `isTextComposing(event)` (`apps/web/src/lib/is-text-composing.ts`) before it acts on a key — the shared primitives already do, and `apps/web/src/lib/is-text-composing.test.ts` fails on a raw `<input>` or `<textarea>` whose `onKeyDown` compares a key with Enter or Tab without it.
- **The page's language.** `LocaleProvider` sets `document.documentElement.lang` to the active locale; the `html:lang(zh)` rule above and a screen reader both read it from there.

---

## Checklist

- [ ] New `apps/web/src/i18n/locales/<id>.json` with **every** key from `en.json` translated (including `_one`/`_other` plural pairs — and the extra `_few`/`_many` forms your language's CLDR rule requires); no English values left behind, no raw keys missing.
- [ ] One `LocaleDef` appended to `LOCALES` in `registry.ts`; `id` matches the JSON filename; `label` in the native language; `match` set if the browser language should auto-detect it.
- [ ] Static JSON import and matching `RESOURCES` entry added in `apps/web/src/i18n/i18n.ts`.
- [ ] Same `id` appended to the `locales` array in `apps/web/i18next.config.ts` (so the gate checks the new locale).
- [ ] `DEFAULT_LOCALE` left as `"en"` unless this is an intentional default change.
- [ ] No fixed-width (`w-[…px]`, `w-[…ch]`) containers on i18n strings touched or added in the same change (AD-022).
- [ ] No "Loading…" text added to `loading-placeholder.ts` or `index.html` (pre-React exception).
- [ ] `bun run i18n:check` green for the new locale — `extract --ci` reports `✅ No files were updated` and `status` shows the locale at `100%`.
- [ ] `bun run typecheck` green.
- [ ] `bun run i18n:types` regenerated the resource types.
- [ ] `bun run test:file -- apps/web/src/i18n/locales.test.ts` green — the new locale holds every key of `en.json`.
- [ ] The language follows the rules of its script — for Chinese, the sixteen rules of [its guide](./zh-cn-locale.md#how-the-chinese-is-written).
- [ ] Verified in `bun run dev`: the new option appears in **both** the desktop Tweaks panel and mobile settings; it persists across reload; selecting it switches the UI text; with the browser language set to match `match[]`, a fresh profile auto-detects it.
- [ ] Checked at mobile width (375px) in the new locale — no clipping, wrapping, or overflow in the areas the change touches.
