/**
 * subset-font 2.10.0 ships no TypeScript declarations (plain `main: index.js`).
 * Only the surface this repo uses is declared; the upstream options object is
 * wider (variationAxes, keepFeatures, dropTables, …) — extend here when a use
 * appears, never `as any` at a call site.
 */
declare module "subset-font" {
	interface SubsetFontOptions {
		/** Output container format. The zh-cn font slices are woff2. */
		readonly targetFormat?: "sfnt" | "truetype" | "woff" | "woff2";
	}

	/**
	 * Subsets `originalFont` down to the glyphs reachable from `text` and
	 * converts the result. The buffer must be a Node `Buffer`: fontverter's
	 * signature detection calls `buffer.toString("ascii", 0, 4)`, which a bare
	 * Uint8Array stringifies to "79,84,84,79" and rejects.
	 */
	function subsetFont(originalFont: Buffer, text: string, options?: SubsetFontOptions): Promise<Buffer>;

	export default subsetFont;
}
