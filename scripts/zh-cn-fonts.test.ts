/**
 * Drift test for the bundled zh-cn web fonts (plan ZH-21; precedent:
 * `apps/web/src/lib/katex-assets.test.ts` for the vendored KaTeX copy).
 *
 * Pins the generator's landed output to the plan's fixed decisions:
 *   — VERSION names the two pinned sources, by identifier, path and SHA-256;
 *   — every woff2 the generated CSS names exists, and no woff2 lies outside
 *     the CSS (the only other files are VERSION and the two OFL license texts);
 *   — each face's declared `unicode-range` union is EXACTLY the planned
 *     coverage and the rules of one family are disjoint;
 *   — the landed license texts are sweep-clean: no line ends in a space or a
 *     tab (the batch gate reds on one via `git diff --check`; upstream WenKai
 *     v1.530's OFL.txt carried a trailing space, so the generator strips
 *     line-end padding when it lands a license);
 *   — the two size limits hold: no slice file over 120 KB, and the
 *     interface-face files holding every character of the zh-cn.json values
 *     total at most 600 KB (the totals print every run);
 *   — the GB2312 derivation is the standard set (count + boundary anchors),
 *     so a Bun update silently changing its GBK tables turns this red;
 *   — src/styles.css reaches the faces only under html:lang(zh): the default
 *     @theme stacks name no VT family, so English and Russian pages request
 *     nothing from /fonts/zh-cn/ (the plan's Preserved line, mechanically).
 */
import { describe, expect, it } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
	basicBlockChars,
	FONT_SOURCES,
	gb2312Hanzi,
	MAX_FILE_BYTES,
	PUNCT_RANGES,
	SANS_SC_FAMILY,
	UI_BUDGET_BYTES,
	WENKAI_FAMILY,
} from "./build-zh-cn-fonts.js";

const ROOT = join(import.meta.dir, "..");
const FONTS_DIR = join(ROOT, "apps", "web", "public", "fonts", "zh-cn");
const CSS_PATH = join(ROOT, "apps", "web", "src", "styles", "zh-cn-fonts.css");
const STYLES_PATH = join(ROOT, "apps", "web", "src", "styles.css");
const ZH_JSON = join(ROOT, "apps", "web", "src", "i18n", "locales", "zh-cn.json");

interface FaceRule {
	readonly family: string;
	readonly file: string;
	readonly weight: string;
	readonly display: string;
	readonly cps: ReadonlySet<number>;
}

function parseUnicodeRange(decl: string): Set<number> {
	const cps = new Set<number>();
	for (const part of decl.split(",")) {
		const m = /^U\+([0-9A-F]+)(?:-([0-9A-F]+))?$/.exec(part.trim());
		if (!m) throw new Error(`unparseable unicode-range token: ${part}`);
		const lo = Number.parseInt(m[1]!, 16);
		const hi = m[2] ? Number.parseInt(m[2], 16) : lo;
		for (let c = lo; c <= hi; c++) cps.add(c);
	}
	return cps;
}

async function readFaceRules(): Promise<FaceRule[]> {
	const css = await Bun.file(CSS_PATH).text();
	const rules: FaceRule[] = [];
	for (const block of css.match(/@font-face \{[^}]*\}/g) ?? []) {
		const family = /font-family: '([^']+)';/.exec(block)![1]!;
		const file = /url\('\/fonts\/zh-cn\/([^']+)'\)/.exec(block)![1]!;
		const weight = /font-weight: ([^;]+);/.exec(block)![1]!;
		const display = /font-display: ([^;]+);/.exec(block)![1]!;
		const decl = /unicode-range: ([^;]+);/.exec(block)![1]!;
		rules.push({ family, file, weight, display, cps: parseUnicodeRange(decl) });
	}
	return rules;
}

/** The text of a `{ … }` block that opens at `openIdx` (brace-counted). */
function blockBody(source: string, openIdx: number): string {
	let depth = 0;
	for (let i = openIdx; i < source.length; i++) {
		if (source[i] === "{") depth++;
		else if (source[i] === "}") {
			depth--;
			if (depth === 0) return source.slice(openIdx + 1, i);
		}
	}
	throw new Error("unbalanced block");
}

describe("zh-cn fonts — the bundled slices match the plan", () => {
	it("the GB2312 derivation is the standard set", () => {
		const hanzi = gb2312Hanzi();
		expect(hanzi.length).toBe(6763);
		expect(hanzi[0]).toBe("啊"); // 0xB0A1 — zone 1 first
		expect(hanzi[3754]).toBe("座"); // 0xD7F9 — zone 1 last
		expect(hanzi[3755]).toBe("亍"); // 0xD8A1 — zone 2 first
		expect(hanzi[6762]).toBe("齄"); // 0xF7FE — last
	});

	it("VERSION names the two pinned sources", async () => {
		const version = await Bun.file(join(FONTS_DIR, "VERSION")).text();
		for (const src of FONT_SOURCES) {
			expect(version).toContain(src.id);
			expect(version).toContain(src.path);
			expect(version).toContain(src.font.sha256);
		}
	});

	it("every file the CSS names exists and no woff2 lies outside the CSS", async () => {
		const css = await Bun.file(CSS_PATH).text();
		const cssFiles = new Set([...css.matchAll(/url\('\/fonts\/zh-cn\/([^']+)'\)/g)].map((m) => m[1]!));
		expect(cssFiles.size).toBeGreaterThan(0);

		const disk = await readdir(FONTS_DIR);
		const diskWoff2 = new Set(disk.filter((f) => f.endsWith(".woff2")));
		const others = disk.filter((f) => !f.endsWith(".woff2")).sort();
		expect(others).toEqual(["OFL-LXGWWenKai.txt", "OFL-NotoSansSC.txt", "VERSION"]);

		expect([...cssFiles].sort()).toEqual([...diskWoff2].sort());
		for (const f of cssFiles) expect(await Bun.file(join(FONTS_DIR, f)).exists()).toBe(true);
	});

	it("the landed license texts carry no trailing whitespace", async () => {
		// `git diff --check` flags added lines that end in a space or a tab, and the
		// upstream WenKai v1.530 OFL.txt carried one; the generator strips line-end
		// padding when it lands a license, and this pin holds that landed state.
		for (const name of ["OFL-NotoSansSC.txt", "OFL-LXGWWenKai.txt"]) {
			const text = await Bun.file(join(FONTS_DIR, name)).text();
			const offenders = text
				.split("\n")
				.map((line, i) => [i + 1, line] as const)
				.filter(([, line]) => /[ \t]+$/.test(line));
			expect(offenders).toEqual([]);
		}
	});

	it("each face declares exactly the planned coverage, disjoint per family", async () => {
		const rules = await readFaceRules();
		expect(rules.length).toBeGreaterThan(0);

		const rangeCps = new Set<number>();
		for (const [lo, hi] of PUNCT_RANGES) for (let c = lo; c <= hi; c++) rangeCps.add(c);

		const expected = new Map<string, ReadonlySet<number>>([
			[SANS_SC_FAMILY, new Set([...gb2312Hanzi().map((c) => c.codePointAt(0)!), ...rangeCps])],
			[WENKAI_FAMILY, new Set([...basicBlockChars().map((c) => c.codePointAt(0)!), ...rangeCps])],
		]);

		for (const [family, want] of expected) {
			const familyRules = rules.filter((r) => r.family === family);
			expect(familyRules.length).toBeGreaterThan(0);
			const union = new Set<number>();
			let declaredCount = 0;
			for (const rule of familyRules) {
				expect(rule.display).toBe("swap");
				expect(rule.weight).toBe(family === SANS_SC_FAMILY ? "100 900" : "400");
				declaredCount += rule.cps.size;
				for (const c of rule.cps) union.add(c);
			}
			expect(declaredCount).toBe(union.size); // no code point claimed twice
			expect(union).toEqual(new Set(want)); // and nothing missing, nothing extra
		}
	});

	it("the two size limits hold (cap per file; interface budget for the zh-cn.json values)", async () => {
		const rules = await readFaceRules();
		const zh = (await Bun.file(ZH_JSON).json()) as Record<string, string>;
		const valueCps = new Set<number>();
		for (const value of Object.values(zh)) {
			for (const ch of value) valueCps.add(ch.codePointAt(0)!);
		}

		const kb = (n: number): string => `${(n / 1024).toFixed(1)} KB`;
		let largest = { name: "", bytes: 0 };
		const budgetFiles: { name: string; bytes: number }[] = [];
		const totals = new Map<string, { files: number; bytes: number }>();

		for (const rule of rules) {
			const bytes = Bun.file(join(FONTS_DIR, rule.file)).size;
			expect(bytes).toBeLessThanOrEqual(MAX_FILE_BYTES);
			if (bytes > largest.bytes) largest = { name: rule.file, bytes };
			const acc = totals.get(rule.family) ?? { files: 0, bytes: 0 };
			acc.files++;
			acc.bytes += bytes;
			totals.set(rule.family, acc);
			if (rule.family === SANS_SC_FAMILY && [...rule.cps].some((c) => valueCps.has(c))) {
				budgetFiles.push({ name: rule.file, bytes });
			}
		}

		const budget = budgetFiles.reduce((n, f) => n + f.bytes, 0);
		expect(budget).toBeLessThanOrEqual(UI_BUDGET_BYTES);
		for (const [family, t] of totals) console.log(`${family}: ${t.files} files, ${kb(t.bytes)}`);
		console.log(`largest slice: ${largest.name} ${kb(largest.bytes)} (cap ${kb(MAX_FILE_BYTES)})`);
		console.log(`zh-cn.json interface budget: ${kb(budget)} over ${budgetFiles.length} files (cap ${kb(UI_BUDGET_BYTES)})`);
	});

	it("styles.css reaches the faces under html:lang(zh) alone", async () => {
		const styles = await Bun.file(STYLES_PATH).text();
		expect(styles).toContain('@import "./styles/zh-cn-fonts.css";');

		const themeAt = styles.indexOf("@theme");
		expect(themeAt).toBeGreaterThan(-1);
		const theme = blockBody(styles, styles.indexOf("{", themeAt));
		for (const token of ["--font-ui:", "--font-body:"]) {
			const value = new RegExp(`${token}[^;]*;`).exec(theme)![0];
			expect(value).not.toContain(SANS_SC_FAMILY);
			expect(value).not.toContain(WENKAI_FAMILY);
		}

		const zhAt = styles.indexOf("html:lang(zh)");
		expect(zhAt).toBeGreaterThan(-1);
		const zhBlock = blockBody(styles, styles.indexOf("{", zhAt));
		expect(zhBlock).toContain(`'${SANS_SC_FAMILY}'`);
		expect(zhBlock).toContain(`'${WENKAI_FAMILY}'`);
		expect(zhBlock).toContain("--font-ui:");
		expect(zhBlock).toContain("--font-body:");
		expect(zhBlock).not.toContain("--font-mono:"); // the mono stack stays as it is
	});
});
