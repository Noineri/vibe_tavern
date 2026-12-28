/**
 * Browser-language detection — the Simplified-Chinese selection rule.
 *
 * {@link detectBrowserLocale} maps `navigator.language` onto a registered id
 * through each locale's `match` prefixes. The `zh-cn` entry matches the three
 * Simplified prefixes alone (`zh-cn`, `zh-hans`, `zh-sg`): a bare `zh` prefix
 * would also capture `zh-TW` and `zh-HK`, and the owner chose English for a
 * Traditional-Chinese browser (owner's choice, 2026-12-25). This file pins
 * both halves of that rule — every Simplified tag lands in `zh-cn`; every
 * Traditional tag and a bare `zh` fall back to the default locale — plus the
 * untouched Russian prefix match.
 *
 * The picker entries and their order are the registry consumers' boundary
 * (`interface-settings-body.tsx` renders `LOCALES` as-is); the parity of
 * `locales/zh-cn.json` itself is `locales.test.ts`'s boundary, which joins any
 * registered locale with no edit there.
 */
import { describe, it, expect } from "bun:test";
import { detectBrowserLocale } from "./registry.js";

describe("detectBrowserLocale — the Simplified-Chinese selection rule", () => {
	it("selects zh-cn for the Simplified tags alone", () => {
		expect(detectBrowserLocale("zh-CN")).toBe("zh-cn");
		expect(detectBrowserLocale("zh-Hans-CN")).toBe("zh-cn");
		expect(detectBrowserLocale("zh-SG")).toBe("zh-cn");
	});

	it("starts a Traditional tag or a bare zh in the default locale (en)", () => {
		expect(detectBrowserLocale("zh-TW")).toBe("en");
		expect(detectBrowserLocale("zh-HK")).toBe("en");
		expect(detectBrowserLocale("zh-Hant")).toBe("en");
		expect(detectBrowserLocale("zh")).toBe("en");
	});

	it("keeps the Russian prefix match as it is", () => {
		expect(detectBrowserLocale("ru-RU")).toBe("ru");
	});
});
