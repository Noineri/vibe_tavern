/**
 * i18n interpolation delimiter hygiene.
 *
 * The project config (`i18n.ts`) sets `interpolation: { prefix: "{", suffix: "}" }`
 * — SINGLE-brace, not the i18next default `{{ }}`. Consequences (verified empirically):
 *
 *   - `{n}`      → interpolated (the value of `n`).
 *   - `{{n}}`    → rendered LITERALLY as `{{n}}` (NOT interpolated — looks broken in the UI).
 *   - `{{user}}` → rendered LITERALLY as `{{user}}` (intentional: these are ST-macro hints
 *                  shown to the user as literal text, e.g. "the {{user}} identity").
 *
 * Bug fixed here (regression guarded): 9 `scn_hist_*` keys used `{{var}}` for interpolation,
 * which rendered the raw braces in the Scene history backfill UI. They now use `{var}`.
 *
 * The literal `{{user}}` / `{{char}}` macros (SillyTavern syntax hints) are intentionally kept
 * double-braced — they must stay literal, which is exactly what the single-brace config does.
 *
 * The last describe pins RUNTIME language resolution against the REAL init options
 * (`i18nInitOptions`): found in the running app during ZH-21's font self-check —
 * a zh-cn document served English because i18next canonicalized the registry's
 * lower-case id to `zh-CN` and rejected it against `supportedLngs`. Neither
 * `i18n:check` nor the locale parity test could see it: they compare files, they
 * never resolve a language.
 *
 * Runner: bun:test.
 */
import { describe, it, expect } from "bun:test";
import i18next from "i18next";
import en from "./locales/en.json";
import ru from "./locales/ru.json";
import zhCn from "./locales/zh-cn.json";
import { i18nInitOptions, initI18n } from "./i18n.js";

/** SillyTavern macro tokens that are meant to be shown as literal text, not interpolated. */
const LITERAL_MACROS = new Set(["user", "char"]);

interface DoubleBrace {
	locale: string;
	key: string;
	inner: string;
}

type LocaleValue = string | number | boolean | null | readonly LocaleValue[] | { readonly [key: string]: LocaleValue };

/** Recursively collect every `{{...}}` occurrence in a locale object's string values. */
function collectDoubleBraces(data: LocaleValue, locale: string, key = "<root>", out: DoubleBrace[] = []): DoubleBrace[] {
	if (typeof data === "string") {
		const re = /\{\{([^}]+)\}\}/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(data)) !== null) out.push({ locale, key, inner: m[1]! });
	} else if (data !== null && typeof data === "object") {
		for (const [k, v] of Object.entries(data)) {
			collectDoubleBraces(v, locale, key === "<root>" ? k : `${key}.${k}`, out);
		}
	}
	return out;
}

describe("i18n interpolation delimiter hygiene", () => {
	it("no key uses {{var}} for interpolation; only {{user}}/{{char}} literals are allowed", () => {
		const offenders = [
			...collectDoubleBraces(en, "en"),
			...collectDoubleBraces(ru, "ru"),
		].filter((m) => !LITERAL_MACROS.has(m.inner));
		expect(offenders, "non-literal {{...}} found (single-brace config renders it verbatim)").toEqual([]);
	});

	it("scn_hist_* keys interpolate via single-brace {var} (regression: they used {{var}})", async () => {
		const inst = i18next.createInstance();
		await inst.init({
			lng: "en",
			resources: { en: { translation: en } },
			interpolation: { prefix: "{", suffix: "}" },
		});
		expect(String(inst.t("scn_hist_count_fill", { n: 5 }))).toBe("Up to 5 assistant messages");
		expect(String(inst.t("scn_hist_estimate", { cost: "0.42" }))).toBe("≈ $0.42 estimated output cost");
		expect(String(inst.t("scn_hist_progress", { processed: 2, total: 5 }))).toBe("2 / 5");
	});

	it("{{user}} / {{char}} stay literal (ST-macro hints, not interpolation)", async () => {
		const inst = i18next.createInstance();
		await inst.init({
			lng: "en",
			resources: { en: { translation: en } },
			interpolation: { prefix: "{", suffix: "}" },
		});
		expect(String(inst.t("dialog_examples_placeholder", { user: "Bob" }))).toBe("{{user}}: Hi!");
	});

	it("the APP config interpolates verbatim — i18next's HTML escaper is off (a URL's / must not become &#x2F;)", () => {
		// initI18n configures the REAL global instance the app renders with —
		// this pins the production options, not a replica (owner 2026-09-17:
		// the local-status endpoint showed "http:&#x2F;&#x2F;127.0.0.1:7860").
		initI18n("en");
		expect(String(i18next.t("local_connection_endpoint", { url: "http://127.0.0.1:7860" }))).toBe(
			"http://127.0.0.1:7860",
		);
		// The escaper also mangled & < > ' " — pin those too.
		expect(String(i18next.t("local_connection_endpoint", { url: "a&b<c>'d\"e" }))).toBe("a&b<c>'d\"e");
	});
});

describe("i18n count pluralization", () => {
	async function makeInstance(lng: "en" | "ru") {
		const inst = i18next.createInstance();
		await inst.init({
			lng,
			resources: { en: { translation: en }, ru: { translation: ru } },
			interpolation: { prefix: "{", suffix: "}" },
		});
		return inst;
	}

	it("branch_count agrees with its number (regression: rendered '1 branches' / '1 веток')", async () => {
		const enInst = await makeInstance("en");
		expect(String(enInst.t("branch_count", { count: 1 }))).toBe("1 branch");
		expect(String(enInst.t("branch_count", { count: 3 }))).toBe("3 branches");

		const ruInst = await makeInstance("ru");
		expect(String(ruInst.t("branch_count", { count: 1 }))).toBe("1 ветка");
		expect(String(ruInst.t("branch_count", { count: 3 }))).toBe("3 ветки");
		expect(String(ruInst.t("branch_count", { count: 5 }))).toBe("5 веток");
		expect(String(ruInst.t("branch_count", { count: 21 }))).toBe("21 ветка");
	});

	it("settings skill parts decline (AP-27 follow-up: one plural-aware key per part)", async () => {
		const enInst = await makeInstance("en");
		for (const n of [1, 3, 5]) {
			expect(String(enInst.t("agent_settings_skills_builtin", { n, count: n }))).toBe(`${n} built-in`);
			expect(String(enInst.t("agent_settings_skills_custom", { n, count: n }))).toBe(`${n} custom`);
		}

		const ruInst = await makeInstance("ru");
		expect(String(ruInst.t("agent_settings_skills_builtin", { n: 1, count: 1 }))).toBe("1 встроенный");
		expect(String(ruInst.t("agent_settings_skills_builtin", { n: 3, count: 3 }))).toBe("3 встроенных");
		expect(String(ruInst.t("agent_settings_skills_builtin", { n: 5, count: 5 }))).toBe("5 встроенных");
		expect(String(ruInst.t("agent_settings_skills_custom", { n: 1, count: 1 }))).toBe("1 свой");
		expect(String(ruInst.t("agent_settings_skills_custom", { n: 3, count: 3 }))).toBe("3 своих");
		expect(String(ruInst.t("agent_settings_skills_custom", { n: 5, count: 5 }))).toBe("5 своих");
	});

	it("digest caption declines (AP-34: the separator label's count phrase)", async () => {
		const enInst = await makeInstance("en");
		expect(String(enInst.t("copilot_context_digest_caption", { n: 1, count: 1 }))).toBe("1 message");
		expect(String(enInst.t("copilot_context_digest_caption", { n: 5, count: 5 }))).toBe("5 messages");

		const ruInst = await makeInstance("ru");
		expect(String(ruInst.t("copilot_context_digest_caption", { n: 1, count: 1 }))).toBe("1 сообщение");
		expect(String(ruInst.t("copilot_context_digest_caption", { n: 3, count: 3 }))).toBe("3 сообщения");
		expect(String(ruInst.t("copilot_context_digest_caption", { n: 5, count: 5 }))).toBe("5 сообщений");
		expect(String(ruInst.t("copilot_context_digest_caption", { n: 21, count: 21 }))).toBe("21 сообщение");
	});

		it("the learned cache-window tooltip declines (the acceptance round: every form carried one text, so 21 read plural)", async () => {
		const enInst = await makeInstance("en");
		expect(String(enInst.t("quota_chat_cache_hint_learned", { count: 1, percent: 90 }))).toBe(
			"Learned from 1 earlier request on this route: 90% still hit within this time. An estimate, not a provider expiry.",
		);
		expect(String(enInst.t("quota_chat_cache_hint_learned", { count: 21, percent: 90 }))).toBe(
			"Learned from 21 earlier requests on this route: 90% still hit within this time. An estimate, not a provider expiry.",
		);

		const ruInst = await makeInstance("ru");
		// _one fires for 1 and 21 — dative singular ("по 21 прошлому запросу").
		expect(String(ruInst.t("quota_chat_cache_hint_learned", { count: 1, percent: 90 }))).toBe(
			"По 1 прошлому запросу на этом маршруте: в 90% случаев кэш ещё был жив в течение этого срока. Оценка, а не срок от провайдера.",
		);
		expect(String(ruInst.t("quota_chat_cache_hint_learned", { count: 21, percent: 90 }))).toBe(
			"По 21 прошлому запросу на этом маршруте: в 90% случаев кэш ещё был жив в течение этого срока. Оценка, а не срок от провайдера.",
		);
		expect(String(ruInst.t("quota_chat_cache_hint_learned", { count: 2, percent: 90 }))).toBe(
			"По 2 прошлым запросам на этом маршруте: в 90% случаев кэш ещё был жив в течение этого срока. Оценка, а не срок от провайдера.",
		);
		expect(String(ruInst.t("quota_chat_cache_hint_learned", { count: 5, percent: 90 }))).toBe(
			"По 5 прошлым запросам на этом маршруте: в 90% случаев кэш ещё был жив в течение этого срока. Оценка, а не срок от провайдера.",
		);
		// The learning hint declines its noun too ("наблюдение / наблюдения / наблюдений")
		// and carries the count in the clause: _one fires at 1 AND 21 (21 наблюдение —
		// correct), _few at 2–4, _many at 5–20.
		expect(String(ruInst.t("quota_chat_cache_hint_learning", { count: 1 }))).toBe(
			"Изучаем срок кэша по прошлым запросам на этом маршруте — пока 1 наблюдение.",
		);
		expect(String(ruInst.t("quota_chat_cache_hint_learning", { count: 2 }))).toBe(
			"Изучаем срок кэша по прошлым запросам на этом маршруте — пока 2 наблюдения.",
		);
		expect(String(ruInst.t("quota_chat_cache_hint_learning", { count: 5 }))).toBe(
			"Изучаем срок кэша по прошлым запросам на этом маршруте — пока 5 наблюдений.",
		);
		expect(String(ruInst.t("quota_chat_cache_hint_learning", { count: 21 }))).toBe(
			"Изучаем срок кэша по прошлым запросам на этом маршруте — пока 21 наблюдение.",
		);
		// The English learning hint agrees its noun with the count.
		expect(String(enInst.t("quota_chat_cache_hint_learning", { count: 1 }))).toBe(
			"Learning the cache lifetime on this route — 1 earlier request so far.",
		);
		expect(String(enInst.t("quota_chat_cache_hint_learning", { count: 21 }))).toBe(
			"Learning the cache lifetime on this route — 21 earlier requests so far.",
		);
	});
});

describe("i18n runtime language resolution", () => {
	// Fresh instances of the REAL options object (`i18nInitOptions`) — no shared
	// state, so nothing here needs the R13 restore. `sidebar_no_characters`
	// carries a distinct value in every locale, so a fallback is unmistakable.
	it("a zh-cn document resolves Chinese from boot", async () => {
		const inst = i18next.createInstance();
		await inst.init(i18nInitOptions("zh-cn"));
		expect(String(inst.t("sidebar_no_characters"))).toBe(zhCn.sidebar_no_characters);
	});

	it("switching to zh-cn at runtime resolves Chinese", async () => {
		const inst = i18next.createInstance();
		await inst.init(i18nInitOptions("en"));
		await inst.changeLanguage("zh-cn");
		expect(String(inst.t("sidebar_no_characters"))).toBe(zhCn.sidebar_no_characters);
	});

	it("Russian still resolves (the fix must not disturb the existing locales)", async () => {
		const inst = i18next.createInstance();
		await inst.init(i18nInitOptions("ru"));
		expect(String(inst.t("sidebar_no_characters"))).toBe(ru.sidebar_no_characters);
	});
});
