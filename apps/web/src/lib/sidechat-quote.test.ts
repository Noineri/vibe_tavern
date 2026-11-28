import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { createElement } from "react";
import { experienceCopilotStreamRequestSchema } from "@vibe-tavern/api-contracts";
import { useDomEnv } from "../../test/dom-env.js";
import { installReactMarkdownSeam, seamCalls } from "../../test/react-markdown-seam.js";
import { createSidechatQuote, formatSidechatQuotes, validateSidechatQuoteContent } from "./sidechat-quote.js";

// L1: 1 relative imports/no disk; 2 canonical renderer seam, no process-global
// mutation/real i18n; 3 resolved renderer output, no sleeps/timers; 4 no OS/order
// assumptions; 5 real Markdown/grammar, no narrowing doubles; 6 exact settled
// rendered text and stable pure results; 7 no DB/provider/filesystem setup.
useDomEnv({ failOnNetwork: true });
installReactMarkdownSeam();
afterEach(() => { seamCalls.length = 0; });
afterAll(() => { seamCalls.length = 0; });
const { render, waitFor } = await import("@testing-library/react");
const { Markdown } = await import("./markdown.js");
const source = { kind: "rp" as const, chatId: "chat", branchId: "branch", messageId: "message", variantId: "variant-2" };
function quote(text: string, label = "Speaker / RP / variant 2") {
  return createSidechatQuote("quote-1", { text, label, source });
}
it("copies and freezes source identity, label and exact visible selection, never a live source pointer", () => {
  const input = { text: "  selected\nfragment\t", label: "Original speaker", source: { ...source } };
  const result = createSidechatQuote("local", input);
  input.text = "changed"; input.label = "renamed"; input.source.variantId = "swiped";
  expect(result).toEqual({ id: "local", text: "  selected\nfragment\t", label: "Original speaker", source });
  expect(result.source).not.toBe(input.source); expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result.source)).toBe(true);
});
it("keeps insertion order and duplicate explicit selections while preserving typed text byte-for-byte", () => {
  const a = quote("first"), b = createSidechatQuote("quote-2", { text: "second", label: "You", source: { kind: "sidechat", threadId: "thread", messageId: "m2" } });
  const final = formatSidechatQuotes([a, b, a], "  typed *question*\n");
  expect(final.indexOf("first")).toBeLessThan(final.indexOf("second"));
  expect(final.lastIndexOf("first")).toBeGreaterThan(final.indexOf("second"));
  expect(final.endsWith("\n\n  typed *question*\n")).toBe(true);
  expect(formatSidechatQuotes([], "  draft\n")).toBe("  draft\n");
  expect(validateSidechatQuoteContent([a], "").ok).toBe(true);
  expect(formatSidechatQuotes([a], "").endsWith("first</p>")).toBe(true);
});
describe.each(["agent-rp", "agent-plain"] as const)("safe literal Markdown in %s", (variant) => {
  it.each([
    "  leading and trailing  ", "\n\nfirst\n\nlast\n", "tabs\t  spaces\r\nend",
    '**bold** _italics_ ~~gone~~ `code` $x^2$',
    '> quote\n# heading\n- item\n```html\n<script>bad()</script>\n```',
    '![image](https://example.invalid/img) [link](javascript:bad) www.example.invalid https://example.invalid user@example.invalid',
    '<img src="https://example.invalid/img" onerror="bad()"><style>body{display:none}</style>&lt;b&gt; &amp; &#35;',
    '\\backslash | table |\n---|---\n[x] [tag: value] <custom_tag>literal</custom_tag>',
    '\u042f \u0414\u041e\u041c \ud83d\ude00 e\u0301 \u2028',
  ])("round-trips literal selection %j without activating its markup", async (text) => {
    const label = 'Speaker <img src="invalid"> [literal]';
    const content = formatSidechatQuotes([quote(text, label)], "Question");
    expect(content.startsWith("> ")).toBe(true);
    const view = render(createElement(Markdown, { text: content, variant }));
    await waitFor(() => expect(view.container.querySelector("blockquote")).not.toBeNull());
    const block = view.container.querySelector("blockquote")!;
    expect(block.querySelectorAll("p")).toHaveLength(2);
    expect(block.querySelectorAll("p")[0]?.textContent).toBe(label);
    expect(block.querySelectorAll("p")[1]?.textContent).toBe(text);
    expect(block.querySelector("a,img,pre,code,script,style,h1,ul,table,em,strong,del,.katex,.scene-meta")).toBeNull();
    expect(view.container.textContent?.endsWith("Question")).toBe(true);
  });
});
it("uses the actual request content schema including escapes, label, separators and UTF-16 units", () => {
  for (const text of ["", "a", "a".repeat(50_000), "a".repeat(50_001), "\ud83d\ude00".repeat(25_001)]) {
    expect(validateSidechatQuoteContent([], text).ok).toBe(experienceCopilotStreamRequestSchema.shape.content.safeParse(text).success);
  }
  const q = quote("<".repeat(10_000));
  expect(q.text).toHaveLength(10_000);
  expect(validateSidechatQuoteContent([q], "")).toEqual({ ok: false, reason: "too-long" });
  const small = quote("text"); const overhead = formatSidechatQuotes([small], "").length + 2;
  const exact = validateSidechatQuoteContent([small], "x".repeat(50_000 - overhead));
  expect(exact.ok).toBe(true);
  if (exact.ok) expect(exact.content.length).toBe(50_000);
  expect(validateSidechatQuoteContent([small], "x".repeat(50_001 - overhead))).toEqual({ ok: false, reason: "too-long" });
});
