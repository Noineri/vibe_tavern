import { experienceCopilotStreamRequestSchema } from "@vibe-tavern/api-contracts";

export type SidechatQuoteSource =
  | Readonly<{ kind: "rp"; chatId: string; branchId: string; messageId: string; variantId: string }>
  | Readonly<{ kind: "sidechat"; threadId: string; messageId: string }>;
export interface SidechatQuoteInput {
  readonly text: string;
  readonly label: string;
  readonly source: SidechatQuoteSource;
}
export interface SidechatQuote extends SidechatQuoteInput { readonly id: string }

/** A snapshot, never a Range, DOM node, attachment or mutable history pointer.
 * Destination ownership lives once on the store scope containing this batch. */
export function createSidechatQuote(id: string, input: SidechatQuoteInput): SidechatQuote {
  return Object.freeze({ id, text: input.text, label: input.label, source: Object.freeze({ ...input.source }) });
}

/** Encode the snapshot as text inside fixed safe HTML paragraphs in an ordinary
 * Markdown blockquote. GFM's decoded-text autolink transform defeats punctuation
 * escaping alone; HTML blocks bypass that transform (no renderer changes).
 * Embedded newlines remain in ONE paragraph; md-content p already uses pre-wrap
 * so leading/trailing/blank-line/tab whitespace remains visible. No snapshot
 * character can become HTML, Markdown, math, a custom tag or a live resource. */
function literalQuoteText(text: string): string {
  return text.replace(/[\u0000-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007f]/gu,
    (character) => `&#${character.codePointAt(0)};`);
}
export function formatSidechatQuotes(quotes: readonly SidechatQuote[], typedText: string): string {
  if (quotes.length === 0) return typedText;
  const blocks = quotes.map((quote) => `> <p>${literalQuoteText(quote.label)}</p>\n>\n> <p>${literalQuoteText(quote.text)}</p>`);
  if (typedText !== "") blocks.push(typedText);
  return blocks.join("\n\n");
}
export type SidechatQuoteContent = { ok: true; content: string } | { ok: false; reason: "empty" | "too-long" };
/** The request contract is the only content-budget authority (UTF-16 units).
 * Labels, escaping, separators, quote bodies and typed text all count. */
export function validateSidechatQuoteContent(quotes: readonly SidechatQuote[], typedText: string): SidechatQuoteContent {
  const content = formatSidechatQuotes(quotes, typedText);
  return experienceCopilotStreamRequestSchema.shape.content.safeParse(content).success
    ? { ok: true, content } : { ok: false, reason: content.length === 0 ? "empty" : "too-long" };
}
