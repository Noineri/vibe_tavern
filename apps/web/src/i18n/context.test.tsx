/**
 * The document's language follows the interface locale (ZH-20).
 *
 * Browsers pick the shape of a Han glyph and the voice of a screen reader by
 * the `lang` attribute — with `lang="ru"` on a Chinese interface a reader can
 * be shown Japanese-shaped glyphs — so `LocaleProvider` keeps
 * `document.documentElement.lang` equal to the active locale, in all three
 * registered languages. The static `index.html` declares only the default
 * (`en`) until React mounts; the provider owns every change from then on.
 *
 * Real i18n (R13): mounting the real `LocaleProvider` initializes the shared
 * i18next instance; `afterAll` restores the default language so no sibling
 * file sharing this process observes another locale.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { useDomEnv } from "../../test/dom-env.js";

useDomEnv();

let render: typeof import("@testing-library/react").render;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let LocaleProvider: typeof import("./context.js").LocaleProvider;
let useT: typeof import("./context.js").useT;
let i18next: typeof import("./i18n.js").i18next;

beforeAll(async () => {
	({ render, fireEvent } = await import("@testing-library/react"));
	const context = await import("./context.js");
	LocaleProvider = context.LocaleProvider;
	useT = context.useT;
	({ i18next } = await import("./i18n.js"));
});

// R13: the i18next instance is process-global and the provider's real one;
// restore the default language so later files sharing this worker render
// key fallbacks, not a foreign locale (the isInitialized guard keeps `-t`
// subsets that never mounted the provider from crashing inside the restore).
afterAll(async () => {
	if (i18next.isInitialized) await i18next.changeLanguage("en");
});

/** Button pair exposing `setLocale` — the switch the attribute must follow. */
function LocaleSwitcher() {
	const { setLocale } = useT();
	return (
		<>
			<button type="button" data-testid="switch-zh-cn" onClick={() => setLocale("zh-cn")}>
				switch zh-cn
			</button>
			<button type="button" data-testid="switch-ru" onClick={() => setLocale("ru")}>
				switch ru
			</button>
		</>
	);
}

describe("document lang follows the interface locale", () => {
	test("on mount the attribute is the initial locale", () => {
		render(
			<LocaleProvider initialLocale="ru">
				<LocaleSwitcher />
			</LocaleProvider>,
		);
		expect(document.documentElement.getAttribute("lang")).toBe("ru");
	});

	test("on setLocale the attribute follows every registered locale", () => {
		const { getByTestId } = render(
			<LocaleProvider>
				<LocaleSwitcher />
			</LocaleProvider>,
		);
		// No initialLocale prop — the DEFAULT_LOCALE mount path.
		expect(document.documentElement.getAttribute("lang")).toBe("en");
		fireEvent.click(getByTestId("switch-zh-cn"));
		expect(document.documentElement.getAttribute("lang")).toBe("zh-cn");
		fireEvent.click(getByTestId("switch-ru"));
		expect(document.documentElement.getAttribute("lang")).toBe("ru");
	});
});
