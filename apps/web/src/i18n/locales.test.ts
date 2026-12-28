/**
 * Locale parity — every locale registered in `registry.ts` stays whole against
 * English.
 *
 * `bun run i18n:check` (extraction + status) runs in `bun run check` but in no
 * CI workflow and in neither of the owner's gate tools, so nothing that runs on
 * every push compares two locale files. This file is that comparison: for
 * every locale of `LOCALES` other than `DEFAULT_LOCALE`, `locales/<id>.json`
 * must carry every English key; a key English lacks must be a plural form of
 * an English key family; no value may be empty or blank; every simple
 * `{identifier}` of an English value — not `{{user}}`, not `{{char}}` — must
 * occur in the translation; and `{{user}}` / `{{char}}` must occur as often as
 * in English. A key forgotten in a locale nobody on the project writes by hand
 * would otherwise ship silently.
 *
 * Iterating `LOCALES` at run time is the point: a locale registered later
 * joins this test with no edit here — its `locales/<id>.json` is loaded by the
 * registry id (the filename contract `LocaleDef.id` documents).
 *
 * All checks are one pure function over two locale objects
 * ({@link localeParityProblems}); the first block proves the harness fires by
 * injecting each defect it must catch, and the second runs the same function
 * over the real files. `i18n.test.ts` keeps its own boundary — interpolation
 * hygiene and plurals.
 *
 * Runner: bun:test — discovered by scripts/test-web.ts's recursive
 * `*.test.{ts,tsx}` pattern over `apps/web/src`, so it runs in `bun run test`.
 */
import { describe, it, expect } from "bun:test";
import { LOCALES, DEFAULT_LOCALE } from "./registry.js";
import en from "./locales/en.json";

/** One locale file: flat literal keys (`keySeparator: false`, see i18n.ts), string values. */
type LocaleData = Readonly<Record<string, string>>;

/**
 * i18next plural suffixes (`pluralSeparator: "_"`, i18n.ts). The only keys a
 * translation may carry beyond the English set are these forms of a family
 * English knows — the bare base OR any sibling form, because a family can
 * exist in English through `_one`/`_other` alone (e.g.
 * `coauthor.tracker_template.review.objectives_*` has no bare `objectives`
 * key in `en.json`).
 */
const PLURAL_SUFFIXES = ["_zero", "_one", "_two", "_few", "_many", "_other"] as const;

/** SillyTavern macro hints — rendered literally by the single-brace config (see i18n.test.ts). */
const LITERAL_MACROS = ["{{user}}", "{{char}}"] as const;

/** A simple interpolation variable: `{identifier}` under the i18n.ts `{`/`}` interpolation config. */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Mask `{{...}}` (macros, never interpolation) before scanning for single-brace variables. */
function maskDoubleBraces(value: string): string {
	return value.replace(/\{\{[^{}]*\}\}/g, "\u0000");
}

/** The simple `{identifier}` variables of one value; code-shaped `{ … }` braces are not variables. */
function simpleVariables(value: string): Set<string> {
	const out = new Set<string>();
	for (const match of maskDoubleBraces(value).matchAll(/\{([^{}]*)\}/g)) {
		const inner = match[1];
		if (IDENTIFIER.test(inner)) out.add(inner);
	}
	return out;
}

function countOccurrences(haystack: string, needle: string): number {
	let count = 0;
	let at = haystack.indexOf(needle);
	while (at !== -1) {
		count++;
		at = haystack.indexOf(needle, at + needle.length);
	}
	return count;
}

/**
 * One pure check of a locale against the English reference: the problems a
 * locale file has against it, as human-readable strings (empty = whole).
 * Injected-defect cases in this file prove each report fires before the real
 * files are trusted with the same function.
 */
export function localeParityProblems(reference: LocaleData, locale: LocaleData): string[] {
	const problems: string[] = [];
	const referenceKeys = new Set(Object.keys(reference));

	for (const key of Object.keys(reference)) {
		if (!Object.hasOwn(locale, key)) problems.push(`missing key: ${key}`);
	}

	for (const key of Object.keys(locale)) {
		if (referenceKeys.has(key)) continue;
		const suffix = PLURAL_SUFFIXES.find((s) => key.endsWith(s));
		const base = suffix === undefined ? null : key.slice(0, key.length - suffix.length);
		const familyKnown =
			base !== null &&
			(referenceKeys.has(base) || PLURAL_SUFFIXES.some((s) => referenceKeys.has(base + s)));
		if (!familyKnown) {
			problems.push(`key English lacks, and no plural family of it exists there: ${key}`);
		}
	}

	for (const [key, value] of Object.entries(locale)) {
		if (value.trim().length === 0) problems.push(`empty or blank value: ${key}`);
	}

	for (const [key, referenceValue] of Object.entries(reference)) {
		const translated = locale[key];
		if (translated === undefined) continue; // already reported as missing
		const translatedVariables = simpleVariables(translated);
		for (const name of simpleVariables(referenceValue)) {
			if (!translatedVariables.has(name)) problems.push(`lost variable {${name}}: ${key}`);
		}
		for (const macro of LITERAL_MACROS) {
			if (countOccurrences(referenceValue, macro) !== countOccurrences(translated, macro)) {
				problems.push(`${macro} count differs from English: ${key}`);
			}
		}
	}

	return problems;
}

describe("locale parity — the harness fires on injected defects", () => {
	it("reports a key English has and the locale lacks", () => {
		const problems = localeParityProblems({ alpha: "Alpha", beta: "Beta" }, { alpha: "alpha-t" });
		expect(problems).toEqual(["missing key: beta"]);
	});

	it("reports a key English lacks that is no plural form of an English key family", () => {
		const problems = localeParityProblems(
			{ alpha: "Alpha" },
			{ alpha: "alpha-t", rogue: "rogue-t", ghost_one: "ghost-t" },
		);
		expect(problems).toEqual([
			"key English lacks, and no plural family of it exists there: rogue",
			"key English lacks, and no plural family of it exists there: ghost_one",
		]);
	});

	it("accepts a plural form of a family English carries through any sibling", () => {
		const problems = localeParityProblems(
			{ items_one: "{n} item", items_other: "{n} items", scene_open: "Open" },
			{
				items_one: "{n} predmet",
				items_other: "{n} predmetov",
				items_few: "{n} predmeta",
				items_many: "{n} predmetov-many",
				scene_open: "Otkryt",
			},
		);
		expect(problems).toEqual([]);
	});

	it("reports an empty value and a blank one", () => {
		const problems = localeParityProblems(
			{ alpha: "Alpha", beta: "Beta", gamma: "Gamma" },
			{ alpha: "alpha-t", beta: "", gamma: "   " },
		);
		expect(problems).toEqual(["empty or blank value: beta", "empty or blank value: gamma"]);
	});

	it("reports a lost interpolation variable", () => {
		const problems = localeParityProblems(
			{ save_prompt: "Save {file} to {dir}?" },
			{ save_prompt: "Save it." },
		);
		expect(problems).toEqual(["lost variable {file}: save_prompt", "lost variable {dir}: save_prompt"]);
	});

	it("treats {{user}}/{{char}} as macros, not variables (masked before the variable scan)", () => {
		const problems = localeParityProblems(
			{ hint: "{{user}} has {count} tokens" },
			{ hint: "{{user}} ({count})" },
		);
		expect(problems).toEqual([]);
	});

	it("reports {{user}}/{{char}} occurring less often than in English", () => {
		const problems = localeParityProblems(
			{ hint: "{{user}} meets {{user}} and {{char}}" },
			{ hint: "{{user}} alone" },
		);
		expect(problems).toEqual([
			"{{user}} count differs from English: hint",
			"{{char}} count differs from English: hint",
		]);
	});
});

describe("locale parity — every registered locale against the real files", () => {
	for (const def of LOCALES) {
		if (def.id === DEFAULT_LOCALE) continue;
		it(`${def.id} carries every English key, no empty value, every variable and macro kept`, async () => {
			const { default: locale }: { default: LocaleData } = await import(`./locales/${def.id}.json`);
			expect(localeParityProblems(en, locale), `${def.id} drifted from English`).toEqual([]);
		});
	}
});
