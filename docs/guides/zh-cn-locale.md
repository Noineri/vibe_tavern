# The Simplified Chinese locale (zh-cn)

> Companion to [Adding a new language](./adding-a-language.md) and [Frontend Architecture — i18n](../architecture/frontend.md#i18n).
> The scope decisions are the owner's, of 2026-12-25; the plan is `plans/ZH_CN_LOCALE_PLAN.md` in the plan repository.

Vibe Tavern ships in three languages: English, Russian and Simplified Chinese (`zh-cn`).
This guide is for the next key, the next font change and the next translator: what exists, how a key is added, how the Chinese is written, and when the fonts are built again.

## What exists

- `apps/web/src/i18n/locales/zh-cn.json` — the whole locale, one key for every key of `en.json`, in the English key order: 5,189 keys at its landing.
- Registration — `{ id: "zh-cn", label: "简体中文", match: ["zh-cn", "zh-hans", "zh-sg"] }` in `apps/web/src/i18n/registry.ts`, after Russian; `DEFAULT_LOCALE` stays `en`.
  A Simplified browser starts in Chinese; `zh-TW`, `zh-HK`, `zh-Hant` and a bare `zh` start in English and pick 简体中文 by hand.
- `apps/web/src/i18n/locales.test.ts` — the parity test: every registered locale against English (a missing key, a key English lacks, an empty value, a lost `{variable}`, a lost `{{user}}` or `{{char}}`).
  It runs in `bun run test`, and a key added to `en.json` alone turns it red.
- `apps/web/src/i18n/registry.test.ts` — the detection rule.
- `apps/web/src/i18n/i18n.ts` — `i18nInitOptions(lng)` carries `lowerCaseLng: true`.
  i18next canonicalizes the lower-case id `zh-cn` to `zh-CN` and, without the option, rejects it against `supportedLngs` and serves English for every key; `i18n.test.ts` pins the resolution on a fresh instance built with the real options.
- `apps/web/src/i18n/context.tsx` — the document's `lang` follows the interface locale; `apps/web/index.html` declares `lang="en"`.
- `apps/web/public/fonts/zh-cn/` — the bundled open fonts; `apps/web/src/styles/zh-cn-fonts.css` — their `@font-face` rules, imported by `apps/web/src/styles.css`, which sets the two families under `html:lang(zh)` alone.
- `apps/web/src/lib/is-text-composing.ts` — the guard that keeps a key pressed during a Chinese composition from acting; `apps/web/src/lib/is-text-composing.test.ts` sweeps every raw text field of `apps/web/src/`.
- Documents: `README.zh-cn.md` and `docs/android-setup-zh-cn.md`.

## Adding a key

From the landing of the locale on, a key is added to all three files in the same change — never to `en.json` alone.
The parity test is the proof, and `bun run i18n:check` is the second gate.

1. Add the English value to `apps/web/src/i18n/locales/en.json`, the Russian to `ru.json` and the Chinese to `zh-cn.json`, each at the same place in its file: the three files keep the English key order.
2. `bun run i18n:types` — the types are generated from `en.json` alone.
3. `bun run i18n:check` — never while a key is missing: `extract` without `--ci` rewrites the locale files.
   It is green when `extract --ci` reports no change and `status` shows every locale at 100 %.
4. `bun run test:file -- apps/web/src/i18n/locales.test.ts` — the parity test over the real files.

A count-bearing key has the English forms `_one` and `_other`; Chinese carries the same keys with the same value in every form, and Russian its own forms.
A key removed from English is removed from all three files.

## How the Chinese is written

The whole glossary — every term with its source, SillyTavern's `zh-cn.json` first — is `reference/ZH_CN_GLOSSARY.md` in the plan repository.
Sixteen rules hold for every value:

1. 您 for the user; never 你.
2. A space between Chinese and Latin letters or digits: `API 密钥`, `共 3 个`.
3. Full-width punctuation inside a Chinese sentence: ，。：；！？（）“”; a label or a button carries no end punctuation.
4. Parentheses: full-width around Chinese text; half-width with a leading space around Latin-only content — `最大回复长度 (Token)`.
5. Kept as they are: brands, `{{user}}` and `{{char}}`, every `{variable}`, code, file names, commands, URLs, sampler names, and the words Token and API.
6. A variable may move to where Chinese grammar wants it; its name never changes.
7. One Chinese for every plural form of a family.
8. Digits as in English; `90%` without a space before the sign.
9. Quotes inside a sentence are “ ”.
10. Nothing is left in English except what rule 5 keeps.
11. The voice stays direct and calm; an exclamation mark appears only where the English has one.
12. Chinese is shorter than English; a string is never padded to match.
13. Names of the interface in a document come from `zh-cn.json`.
14. A dash between clauses is `——`, with no space around it.
15. The ellipsis is one `…` — never `...` and never `……`.
16. A `{variable}` meets Chinese without a space at its brace — `选择{plan}`; a variable that stands for a number, a Latin string or a path gets one — `{count} 个`, `在 {path} 内`.

The terms that recur most: 角色 (character), 角色卡 (character card), 用户设定 (persona), 聊天 (chat), 分支 (branch), 回复 (reply), 消息 (message), 备选回复 (a variant, a swipe), 重新生成 (regenerate), 续写 (continue), AI 帮答 (impersonate), 总结 (summary), 上下文 (context), 世界书 (lorebook), 数据文件夹 (data folder), 设置 (settings), 备份 (backup), 恢复 (restore).
Before a new term is coined, read how `zh-cn.json` already names the thing; a term the glossary does not hold is recorded there.

## Layout

AD-022 holds for Chinese as for Russian: no fixed width on translated text.
Chinese is shorter than English, so a label that fits in Russian fits in Chinese; but Chinese breaks between any two characters, so a sentence in a narrow column wraps where English and Russian do not.
Look at a new sentence at 375 px in the Chinese interface.

## The fonts

- Sources, pinned in `apps/web/public/fonts/zh-cn/VERSION`: Noto Sans SC (variable) from `notofonts/noto-cjk` at `f8d157532fbfaeda587e826d4cd5b21a49186f7c`, and LXGW WenKai Regular from `lxgw/LxgwWenKai` v1.530, each with its SHA-256 and size.
  Both are OFL 1.1, and both license texts travel beside the slices they license.
- Coverage: the interface face `VT Sans SC` covers the 6,763 GB2312 ideographs plus the punctuation and symbol ranges; the reading face `VT WenKai` covers all 20,992 ideographs of the basic block plus the same ranges, because a name outside a narrower set would break the typeface on every mention.
- Slices: woff2 files of 256 code points, every `@font-face` rule with its `unicode-range` and `font-display: swap`.
  No file exceeds 120 KB, and the interface-face files that together hold every character of the values of `zh-cn.json` total at most 600 KB — 363 KB over 10 files, measured on 2026-12-29.
  The whole folder is 121 files, about 8.6 MB.
- Why no system font: the owner's ruling of 2026-12-25 — open fonts that travel with the application.
  The system faces (`PingFang SC`, `Microsoft YaHei`, `Songti SC`, `SimSun`) stay the last fallback for a character outside the bundled coverage.
- English and Russian request nothing from `/fonts/zh-cn/`: the families enter the stacks under `html:lang(zh)` alone.
- When to build again: `bun scripts/build-zh-cn-fonts.ts` — after `zh-cn.json` gains values (the `vt-sans-sc-ui-*` slices derive from them) or a source is bumped.
  The generator downloads the two sources into `node_modules/.cache/`, verifies their SHA-256, slices them, and rewrites the folder and the stylesheet; it runs offline again while the cache holds both files.
- The drift test, `bun run test:file -- scripts/zh-cn-fonts.test.ts`: `VERSION` names the two pinned sources, every file the stylesheet names exists and no file lies outside it, each face declares the planned coverage, the two size limits hold, and `styles.css` reaches the faces under `html:lang(zh)` alone.
- The license texts carry upstream's lines verbatim, WenKai's Chinese reserved font names included; a landed license has no trailing whitespace.
  The CSS family names are Vibe Tavern's own, so no reserved font name is presented to a user.

## Typing Chinese

While an input method is composing, a keydown belongs to the method: Enter confirms the candidate, and some engines report the key as `keyCode: 229`.
`isTextComposing(event)` of `apps/web/src/lib/is-text-composing.ts` is the one predicate.
The shared primitives — `TextInput`, `AutoTextarea`, `InlineRenameInput`, `SearchInput`, `ChipInput`, `NumberInput` — run neither their own key actions nor a caller's `onKeyDown` while it is true, and leave the event neither prevented nor stopped.

A new text field uses a primitive.
A raw `<input>` or `<textarea>` with an `onKeyDown` of its own reads the predicate first: `apps/web/src/lib/is-text-composing.test.ts` parses every non-test `.tsx` under `apps/web/src/` with TypeScript's parser and fails on one that compares a key with Enter or Tab without it.
`NON_TEXT_ALLOWLIST` in that file names the elements that are not text, each with its reason; a text element is never listed.

## The Android launcher

The native Android launcher (`mobile/android/app/src/main/java/com/vibetavern/launcher/`) speaks the same three languages with texts of its own — it has no i18next and no JSON.
A text of its screen is a `tr(en, ru, zh)` call in `MainActivity.kt`, built in `applyLaunchTexts()` and the functions beside it, and built again when the language dialog's choice changes.
A text that leaves the activity is a `LauncherText(en, ru, zh)` of `LauncherLanguage.kt`, resolved where the line that shows it is built, in the language of that moment — the service's notification is built while the activity is closed.

- The language: `resolveLauncherLanguage(saved, systemTag)` — the saved choice of the language dialog wins; otherwise the system tag selects Russian by its `ru` prefix and Chinese by one of `SIMPLIFIED_CHINESE_PREFIXES` (`zh-cn`, `zh-hans`, `zh-sg`), the web registry's `match` list; everything else, a bare `zh` included, is English.
  `LauncherLanguageTest.kt` reads `registry.ts` and holds the two lists together.
- The dialog: `LAUNCHER_LANGUAGE_ENTRIES` — Russian, English, 简体中文 — each language named in itself; the button reads its label in the interface's language and the name in the language's own.
- A failure's reason: `MigrationException` carries a `LauncherText` of `MigrationReasons.kt` (the migration's 24); `LauncherException` carries one of the payload extraction's (`LauncherException.kt`, four); `ApkUpdateManager.kt` holds the download's six failure reasons, the download start's three and the downloaded APK's four rejections (`ApkRejectionReason`); `ReleaseUpdate.kt` the update check's five fallbacks.
  An exception's own `message` stays the English, what a log line and a plain-JVM test read; `MainActivity.failureText` resolves the reason for the screen.
  A message that is the system's own — an I/O error's — shows verbatim in every language: `systemMessageOr(message, fallback)` of `LauncherLanguage.kt` is the one place of that rule.
- The sweeps: `LauncherServiceTextsTest.kt` fails on a bare string literal passed to a call that takes a user-visible text in `ServerService.kt`, `ApkUpdateManager.kt` and `RestartDecision.kt`; `LegacyMigrationTest.kt` does the same for the migration's throws.
  `LauncherReasonsLanguageTest.kt` proves that every reason of the three later kinds reads in all three languages.
- The documents: `docs/android-setup.md`, `docs/android-setup-ru.md` and `docs/android-setup-zh-cn.md`.
- The gate, beside the whole one: `bun run build:android-native`, then `./gradlew.bat testDebugUnitTest assembleDebug` in `mobile/android` — both with the temp variables set to the scratch folder (AGENTS.md, §4).
- The terms the launcher and the documents share: 启动器 (launcher), 服务器文件 (the bundled payload), 预热 (warming up), 最近任务列表 (the recent-apps list), 忽略电池优化 (to ignore battery optimization — the system dialog's own words), 激活 (to activate data or a payload), 全新开始 (start fresh).
