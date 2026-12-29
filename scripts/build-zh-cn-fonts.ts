/**
 * Builds the bundled Simplified-Chinese web fonts — `apps/web/public/fonts/zh-cn/`
 * (woff2 slices + VERSION + the two OFL license texts) — and the generated
 * `@font-face` stylesheet `apps/web/src/styles/zh-cn-fonts.css` that serves them.
 * Precedent: `scripts/copy-katex-assets.ts` (generator + VERSION stamp + drift
 * test, `scripts/zh-cn-fonts.test.ts`).
 *
 * Owner ruling 2026-12-25 (plan repo, `plans/ZH_CN_LOCALE_PLAN.md`): the Chinese
 * locale renders in open fonts that travel with the application — Noto Sans SC
 * for the interface, LXGW WenKai for the text of messages — and no system face
 * is the face of the locale; system faces stay the LAST fallback for a character
 * outside the bundled coverage. `src/styles.css` wires the families in under
 * `html:lang(zh)` alone, so English and Russian pages request nothing from
 * `/fonts/zh-cn/`.
 *
 * Coverage (both faces): CJK punctuation U+3000–U+303F, fullwidth forms
 * U+FF00–U+FFEF, general punctuation U+2000–U+206F, arrows U+2190–U+21FF,
 * math operators U+2200–U+22FF, enclosed/box/dingbat symbols U+2460–U+27BF.
 * The reading face (VT WenKai) additionally covers ALL 20,992 ideographs of
 * the basic block U+4E00–U+9FFF, because a name outside a narrower set would
 * break the typeface on every mention. The interface face (VT Sans SC) covers
 * the 6,763 GB2312 ideographs instead of the whole block (2.0 MB vs 6.35 MB —
 * the interface's own strings sit well inside GB2312).
 *
 * Slicing: one `@font-face` per file, each with `unicode-range` and
 * `font-display: swap`; no slice file exceeds 120 KB; the interface-face files
 * that together hold every character of the values of `zh-cn.json` total at most
 * 600 KB, so the Chinese interface itself loads few files (measured 2026-12-29:
 * 363 KB over 10 files). The `vt-sans-sc-ui-*` slices are the ones derived from
 * `zh-cn.json` — re-run this script whenever that file gains values.
 *
 * OFL 1.1 compliance: both sources are OFL 1.1 and the slices are Modified
 * Versions, so (condition 2) each license text ships beside the files it
 * licenses, and (condition 5) the slices stay under the OFL. The CSS family
 * names are Vibe Tavern's own — `VT Sans SC`, `VT WenKai` — so no reserved
 * font name is presented to users. WenKai's `OFL.txt` reserves its upstream
 * names but carries an ADDITIONAL PERMISSION explicitly allowing subsetting
 * and WOFF/WOFF2 conversion for web font delivery, provided the result is
 * not made available as an installable desktop font — exactly this script's
 * output (woff2 web slices only, never an installable face).
 *
 * Sources are pinned by exact revision and SHA-256 and download only from
 * `raw.githubusercontent.com` into `node_modules/.cache/zh-cn-fonts/`. The
 * hash is verified before a byte of a source is used; a cached file with the
 * right hash short-circuits the download, so a re-run works offline.
 *
 * Run from the repo root: `bun scripts/build-zh-cn-fonts.ts`.
 */
import subsetFont from "subset-font";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const CACHE_DIR = join(ROOT, "node_modules", ".cache", "zh-cn-fonts");
const FONTS_DEST = join(ROOT, "apps", "web", "public", "fonts", "zh-cn");
const CSS_DEST = join(ROOT, "apps", "web", "src", "styles", "zh-cn-fonts.css");
const ZH_JSON = join(ROOT, "apps", "web", "src", "i18n", "locales", "zh-cn.json");

/** CSS family names — Vibe Tavern's own, not the upstream reserved names. */
export const SANS_SC_FAMILY = "VT Sans SC";
export const WENKAI_FAMILY = "VT WenKai";

/** Plan limit: no single slice file larger than this. */
export const MAX_FILE_BYTES = 120 * 1024;
/** Plan limit: interface-face files holding every `zh-cn.json` value character total at most this. */
export const UI_BUDGET_BYTES = 600 * 1024;

/** Punctuation, arrow and symbol ranges both faces cover (plan, ZH-21). */
export const PUNCT_RANGES: readonly (readonly [number, number])[] = [
	[0x3000, 0x303f], // CJK symbols and punctuation
	[0xff00, 0xffef], // halfwidth and fullwidth forms
	[0x2000, 0x206f], // general punctuation
	[0x2190, 0x21ff], // arrows
	[0x2200, 0x22ff], // mathematical operators
	[0x2460, 0x27bf], // enclosed alphanumerics, box drawing, dingbats
];

/** A pinned upstream file: the SHA-256 decides whether the right bytes arrived. */
export interface PinnedFile {
	readonly url: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly cacheName: string;
	/** Committed name under apps/web/public/fonts/zh-cn/, or null for the fonts themselves (sliced, not copied). */
	readonly destName: string | null;
}

/** One bundled face: its pinned font, its pinned license, its CSS family. */
export interface ZhFontSource {
	/** `<owner>/<repo>@<revision>` — the immutable source identifier. */
	readonly id: string;
	/** In-repository path at that revision, as VERSION names it. */
	readonly path: string;
	readonly font: PinnedFile;
	readonly license: PinnedFile;
	readonly family: string;
}

const NOTO_CJK_REV = "f8d157532fbfaeda587e826d4cd5b21a49186f7c";
const WENKAI_TAG = "v1.530";

/** The two faces this script builds, in interface-then-reading order. */
export const FONT_SOURCES: readonly [ZhFontSource, ZhFontSource] = [
	{
		id: `notofonts/noto-cjk@${NOTO_CJK_REV}`,
		path: "Sans/Variable/OTF/Subset/NotoSansSC-VF.otf",
		font: {
			url: `https://raw.githubusercontent.com/notofonts/noto-cjk/${NOTO_CJK_REV}/Sans/Variable/OTF/Subset/NotoSansSC-VF.otf`,
			sha256: "d13ed01ec8aa45d6178999b648e96fb92150683e9f8e2a581f2acf208dcbe44b",
			bytes: 15_054_748,
			cacheName: "NotoSansSC-VF.otf",
			destName: null,
		},
		license: {
			url: `https://raw.githubusercontent.com/notofonts/noto-cjk/${NOTO_CJK_REV}/Sans/LICENSE`,
			sha256: "6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2",
			bytes: 4_301,
			cacheName: "LICENSE-NotoSansSC.txt",
			destName: "OFL-NotoSansSC.txt",
		},
		family: SANS_SC_FAMILY,
	},
	{
		id: `lxgw/LxgwWenKai@${WENKAI_TAG}`,
		path: "fonts/TTF/LXGWWenKai-Regular.ttf",
		font: {
			url: `https://raw.githubusercontent.com/lxgw/LxgwWenKai/${WENKAI_TAG}/fonts/TTF/LXGWWenKai-Regular.ttf`,
			sha256: "2d73eea94ad808999d90c0000c239a84a33b09d4bc6ab6c5b8bbf1eda8a7fc8b",
			bytes: 25_928_940,
			cacheName: "LXGWWenKai-Regular.ttf",
			destName: null,
		},
		license: {
			url: `https://raw.githubusercontent.com/lxgw/LxgwWenKai/${WENKAI_TAG}/OFL.txt`,
			sha256: "1a25e35da1031c6c3436fde545bb9cb5aca954e9873afe510c834b8b79bd21a0",
			bytes: 5_171,
			cacheName: "OFL-WenKai.txt",
			destName: "OFL-LXGWWenKai.txt",
		},
		family: WENKAI_FAMILY,
	},
];

/**
 * The 6,763 GB2312 ideographs, derived positionally: zone 1 (pinyin order) is
 * rows 0xB0–0xD7 with row 0xD7 filled only to column 0xF9 (40×94−5 = 3,755),
 * zone 2 (radical order) is rows 0xD8–0xF7 (32×94 = 3,008). The WHATWG
 * `gb2312` label is a GBK decoder — a SUPERSET that also maps the five unused
 * cells and everything GBK added — so the positional cutoff is what keeps the
 * set exactly GB2312's. Anchors (pinned by the drift test): first 啊 U+554A,
 * zone-1 last 座 U+5EA7, zone-2 first 亍 U+4E8D, last 齄 U+9F44.
 */
export function gb2312Hanzi(): string[] {
	const dec = new TextDecoder("gb2312");
	const chars: string[] = [];
	const row = (hi: number, loMax: number): void => {
		for (let lo = 0xa1; lo <= loMax; lo++) {
			const s = dec.decode(new Uint8Array([hi, lo]));
			const c = s.codePointAt(0) ?? 0;
			if (s.length !== 1 || c < 0x4e00 || c > 0x9fff) {
				throw new Error(`GB2312 cell ${hi.toString(16)}:${lo.toString(16)} is not a basic-block ideograph`);
			}
			chars.push(s);
		}
	};
	for (let hi = 0xb0; hi <= 0xd6; hi++) row(hi, 0xfe);
	row(0xd7, 0xf9);
	for (let hi = 0xd8; hi <= 0xf7; hi++) row(hi, 0xfe);
	if (chars.length !== 6763) {
		throw new Error(`GB2312 enumeration found ${chars.length} ideographs, expected 6763`);
	}
	return chars;
}

/** All 20,992 ideographs of the CJK Unified Ideographs basic block. */
export function basicBlockChars(): string[] {
	const chars: string[] = [];
	for (let c = 0x4e00; c <= 0x9fff; c++) chars.push(String.fromCodePoint(c));
	return chars;
}

const rangeChars = ([lo, hi]: readonly [number, number]): string[] => {
	const out: string[] = [];
	for (let c = lo; c <= hi; c++) out.push(String.fromCodePoint(c));
	return out;
};

/** `U+XXXX` list — an exact, disjoint claim: only code points the file holds. */
const hexList = (chars: readonly string[]): string =>
	chars.map((c) => `U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase()}`).join(",");

/** Consecutive-run compression of a code-point-sorted list into `U+X-Y` spans. */
const spanList = (chars: readonly string[]): string => {
	const hex = (n: number): string => n.toString(16).toUpperCase();
	const cps = chars.map((c) => c.codePointAt(0) ?? 0);
	const parts: string[] = [];
	let start = cps[0] ?? 0;
	let prev = start;
	for (const c of cps.slice(1)) {
		if (c === prev + 1) {
			prev = c;
			continue;
		}
		parts.push(start === prev ? `U+${hex(start)}` : `U+${hex(start)}-${hex(prev)}`);
		start = prev = c;
	}
	parts.push(start === prev ? `U+${hex(start)}` : `U+${hex(start)}-${hex(prev)}`);
	return parts.join(",");
};

/** How the CSS declares a slice's coverage. */
type DeclStyle = "exact" | "spans";

interface SlicePlan {
	/** File name without extension, e.g. `vt-sans-sc-ui-01`. */
	readonly name: string;
	readonly chars: readonly string[];
	readonly declStyle: DeclStyle;
	readonly family: string;
}

interface LandedSlice {
	readonly name: string;
	readonly bytes: number;
	readonly decl: string;
	readonly family: string;
	/** True when any char of a `zh-cn.json` value is in this slice — the UI-budget unit. */
	readonly holdsUiChar: boolean;
}

const chunk = (arr: readonly string[], n: number): string[][] => {
	const out: string[][] = [];
	for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
	return out;
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

const cpOf = (c: string): number => c.codePointAt(0) ?? 0;

function sha256Of(data: ArrayBuffer | Uint8Array): string {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(data);
	return hasher.digest("hex");
}

/** Cache-first fetch of a pinned file: a hash-verified cache hit never touches the network. */
async function ensureCached(pinned: PinnedFile): Promise<void> {
	const dest = join(CACHE_DIR, pinned.cacheName);
	const existing = await Bun.file(dest).arrayBuffer().catch(() => null);
	if (existing && sha256Of(existing) === pinned.sha256 && existing.byteLength === pinned.bytes) return;

	const res = await fetch(pinned.url);
	if (!res.ok) throw new Error(`download failed: ${pinned.url} → HTTP ${res.status}`);
	const buf = await res.arrayBuffer();
	if (buf.byteLength !== pinned.bytes || sha256Of(buf) !== pinned.sha256) {
		throw new Error(
			`pinned file mismatch for ${pinned.url}: got ${buf.byteLength} bytes ` +
				`(sha256 ${sha256Of(buf)}), expected ${pinned.bytes} (sha256 ${pinned.sha256})`,
		);
	}
	await Bun.write(dest, buf);
}

/**
 * Subsets one slice plan to woff2 and writes it. A slice over the 120 KB cap
 * splits in half (deterministic a/b suffixes) — the plan's cap is a hard rule,
 * not a target; a single code point over the cap (impossible for these
 * sources) would throw.
 */
async function emitSlice(buf: Buffer, plan: SlicePlan, uiSet: ReadonlySet<string>, landed: LandedSlice[]): Promise<void> {
	const out = await subsetFont(buf, plan.chars.join(""), { targetFormat: "woff2" });
	if (out.byteLength > MAX_FILE_BYTES && plan.chars.length > 1) {
		const mid = plan.chars.length >> 1;
		await emitSlice(buf, { ...plan, name: `${plan.name}a`, chars: plan.chars.slice(0, mid) }, uiSet, landed);
		await emitSlice(buf, { ...plan, name: `${plan.name}b`, chars: plan.chars.slice(mid) }, uiSet, landed);
		return;
	}
	if (out.byteLength > MAX_FILE_BYTES) {
		throw new Error(`slice ${plan.name} is ${out.byteLength} bytes for a single code point — over the ${MAX_FILE_BYTES} cap`);
	}
	await Bun.write(join(FONTS_DEST, `${plan.name}.woff2`), out);
	landed.push({
		name: plan.name,
		bytes: out.byteLength,
		decl: plan.declStyle === "exact" ? hexList(plan.chars) : spanList(plan.chars),
		family: plan.family,
		holdsUiChar: plan.chars.some((c) => uiSet.has(c)),
	});
}

/** The Noto Sans SC source is a variable font whose fvar weight axis runs 100–900
 * (parsed from the pinned file 2026-12-29); WenKai Regular is a static 400. */
function fontFaceRule(slice: LandedSlice): string {
	const weight = slice.family === SANS_SC_FAMILY ? "100 900" : "400";
	return [
		"@font-face {",
		`  font-family: '${slice.family}';`,
		`  src: url('/fonts/zh-cn/${slice.name}.woff2') format('woff2');`,
		`  font-weight: ${weight};`,
		"  font-style: normal;",
		"  font-display: swap;",
		`  unicode-range: ${slice.decl};`,
		"}",
	].join("\n");
}

async function main(): Promise<void> {
	await mkdir(CACHE_DIR, { recursive: true });
	for (const src of FONT_SOURCES) {
		await ensureCached(src.font);
		await ensureCached(src.license);
	}

	// The UI slices derive from the locale's own values, so the interface text
	// renders in the bundled face from the very first paint.
	const zh = (await Bun.file(ZH_JSON).json()) as Record<string, string>;
	const uiSet = new Set<string>();
	for (const value of Object.values(zh)) {
		for (const ch of value) uiSet.add(ch);
	}

	const gb = gb2312Hanzi();
	const gbSet = new Set(gb);
	const uiHanzi = [...uiSet].filter((c) => gbSet.has(c)).sort((a, b) => cpOf(a) - cpOf(b));
	const restHanzi = gb.filter((c) => !uiSet.has(c)).sort((a, b) => cpOf(a) - cpOf(b));

	// VT Sans SC — interface face. Hanzi slices claim their exact code points
	// (GB2312 is sparse inside U+4E00–U+9FFF; a span claim would promise glyphs
	// the file does not hold and push rare-hanzi labels to the system face).
	// UI-value hanzi get their own slices so the whole interface loads ≤600 KB.
	const sansScPlans: SlicePlan[] = [];
	let seq = 0;
	for (const part of chunk(uiHanzi, 256)) {
		sansScPlans.push({ name: `vt-sans-sc-ui-${pad2(++seq)}`, chars: part, declStyle: "exact", family: SANS_SC_FAMILY });
	}
	seq = 0;
	for (const part of chunk(restHanzi, 256)) {
		sansScPlans.push({ name: `vt-sans-sc-gb-${pad2(++seq)}`, chars: part, declStyle: "exact", family: SANS_SC_FAMILY });
	}
	for (const r of PUNCT_RANGES) {
		sansScPlans.push({ name: `vt-sans-sc-p-${r[0].toString(16)}`, chars: rangeChars(r), declStyle: "spans", family: SANS_SC_FAMILY });
	}

	// VT WenKai — reading face. The basic block is covered whole, so span
	// claims are exact: every code point in a declared span is in the file.
	const wenkaiPlans: SlicePlan[] = [];
	for (const part of chunk(basicBlockChars(), 256)) {
		const first = part[0] ? cpOf(part[0]) : 0;
		wenkaiPlans.push({ name: `vt-wenkai-cjk-${first.toString(16)}`, chars: part, declStyle: "spans", family: WENKAI_FAMILY });
	}
	for (const r of PUNCT_RANGES) {
		wenkaiPlans.push({ name: `vt-wenkai-p-${r[0].toString(16)}`, chars: rangeChars(r), declStyle: "spans", family: WENKAI_FAMILY });
	}

	// Regenerate from scratch: no stale slice survives a source or plan change.
	await rm(FONTS_DEST, { recursive: true, force: true });
	await mkdir(FONTS_DEST, { recursive: true });

	const landed: LandedSlice[] = [];
	const [notoSrc, wenkaiSrc] = FONT_SOURCES;
	const notoBuf = Buffer.from(await Bun.file(join(CACHE_DIR, notoSrc.font.cacheName)).arrayBuffer());
	for (const plan of sansScPlans) await emitSlice(notoBuf, plan, uiSet, landed);
	const wenkaiBuf = Buffer.from(await Bun.file(join(CACHE_DIR, wenkaiSrc.font.cacheName)).arrayBuffer());
	for (const plan of wenkaiPlans) await emitSlice(wenkaiBuf, plan, uiSet, landed);

	// The landed license is the upstream text with each line's trailing
	// whitespace stripped: `git diff --check` flags such lines on commit, and
	// the upstream WenKai v1.530 OFL.txt carries one (its "embedded," line).
	// The license's words stay verbatim; its line-end padding does not.
	for (const src of FONT_SOURCES) {
		if (!src.license.destName) continue;
		const text = await Bun.file(join(CACHE_DIR, src.license.cacheName)).text();
		await Bun.write(join(FONTS_DEST, src.license.destName), text.replace(/[ \t]+(?=\r?\n)|[ \t]+$/g, ""));
	}

	await Bun.write(
		join(FONTS_DEST, "VERSION"),
		[
			"zh-cn web fonts — sliced by scripts/build-zh-cn-fonts.ts (subset-font, woff2, slices of 256 code points)",
			"",
			...FONT_SOURCES.flatMap((src) => [
				`${src.id} ${src.path}`,
				`  sha256 ${src.font.sha256}  ${src.font.bytes} bytes  → ${src.family}`,
			]),
			"",
			"Licenses: OFL-NotoSansSC.txt, OFL-LXGWWenKai.txt (OFL 1.1; WenKai's adds a permission for web-font subsetting).",
			"Re-run the generator after zh-cn.json changes (the vt-sans-sc-ui-* slices derive from its values) or a source bump.",
			"",
		].join("\n"),
	);

	// The generated CSS: one @font-face per file, grouped by family. The
	// absolute /fonts/… URLs keep the bundler from inlining font data into
	// the built CSS (files land via the public/ copy, as the four base faces do).
	const sansRules = landed.filter((s) => s.family === SANS_SC_FAMILY).map(fontFaceRule).join("\n\n");
	const wenkaiRules = landed.filter((s) => s.family === WENKAI_FAMILY).map(fontFaceRule).join("\n\n");
	await Bun.write(
		CSS_DEST,
		[
			"/* Generated by scripts/build-zh-cn-fonts.ts — DO NOT EDIT; re-run the generator instead.",
			"   Sliced from the pinned sources named in apps/web/public/fonts/zh-cn/VERSION.",
			"   Reached only through the html:lang(zh) font stacks in src/styles.css, so English",
			"   and Russian pages request nothing from /fonts/zh-cn/. */",
			"",
			`/* ${SANS_SC_FAMILY} — interface face, Noto Sans SC (variable, weight 100–900):`,
			"   the 6,763 GB2312 ideographs plus punctuation/symbol ranges; the ui-* slices",
			"   hold the characters of the zh-cn.json values. */",
			sansRules,
			"",
			`/* ${WENKAI_FAMILY} — reading face, LXGW WenKai Regular (weight 400):`,
			"   all 20,992 ideographs of the basic block plus the same ranges. */",
			wenkaiRules,
			"",
		].join("\n"),
	);

	// Plan limits, verified on the landed bytes and printed every run.
	const kb = (n: number): string => `${(n / 1024).toFixed(1)} KB`;
	const byFamily = (family: string): LandedSlice[] => landed.filter((s) => s.family === family);
	const total = (slices: readonly LandedSlice[]): number => slices.reduce((n, s) => n + s.bytes, 0);
	const largest = landed.reduce((a, b) => (b.bytes > a.bytes ? b : a));
	const uiFiles = byFamily(SANS_SC_FAMILY).filter((s) => s.holdsUiChar);
	const uiBudget = total(uiFiles);
	if (uiBudget > UI_BUDGET_BYTES) {
		throw new Error(
			`the interface files holding the zh-cn.json characters total ${kb(uiBudget)} — over the ${kb(UI_BUDGET_BYTES)} plan limit`,
		);
	}
	console.log(`${SANS_SC_FAMILY}: ${byFamily(SANS_SC_FAMILY).length} files, ${kb(total(byFamily(SANS_SC_FAMILY)))} (GB2312 ${gb.length} + ${PUNCT_RANGES.length} ranges)`);
	console.log(`${WENKAI_FAMILY}: ${byFamily(WENKAI_FAMILY).length} files, ${kb(total(byFamily(WENKAI_FAMILY)))} (basic block 20992 + ${PUNCT_RANGES.length} ranges)`);
	console.log(`largest file: ${largest.name}.woff2 ${kb(largest.bytes)} (cap ${kb(MAX_FILE_BYTES)})`);
	console.log(`zh-cn.json interface budget: ${kb(uiBudget)} over ${uiFiles.length} files (cap ${kb(UI_BUDGET_BYTES)})`);
	const fileCount = (await readdir(FONTS_DEST)).length;
	console.log(`wrote ${fileCount} files → apps/web/public/fonts/zh-cn/ + src/styles/zh-cn-fonts.css`);
}

if (import.meta.main) {
	await main();
}
