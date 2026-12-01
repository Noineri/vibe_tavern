/**
 * SQC-1: the one query grammar and literal predicate shared by search
 * validation, SQL candidate filtering and the web controller.
 * No FTS syntax, SQL, browser state or workspace dependencies live here.
 */
export const SIDECHAT_SEARCH_QUERY_LIMITS = {
  minCharacters: 3,
  maxCharacters: 256,
} as const;

export const SIDECHAT_SEARCH_QUERY_ERROR = {
  Empty: "empty",
  TooShort: "too-short",
  TooLong: "too-long",
  EmptyPhrase: "empty-phrase",
  UnterminatedQuote: "unterminated-quote",
  QuoteBoundary: "quote-boundary",
} as const;
export type SidechatSearchQueryError = typeof SIDECHAT_SEARCH_QUERY_ERROR[keyof typeof SIDECHAT_SEARCH_QUERY_ERROR];

export interface ParsedSidechatSearchQuery {
  /** Lowercased literal AND needles; a phrase, including its spaces, is ONE needle. */
  readonly terms: readonly string[];
  /** Canonical parsed-query identity, not executable FTS/SQL syntax. */
  readonly key: string;
}

export type SidechatSearchParseResult =
  | { readonly ok: true; readonly query: ParsedSidechatSearchQuery }
  | { readonly ok: false; readonly error: SidechatSearchQueryError };

function whitespace(character: string): boolean {
  return /\s/u.test(character);
}

/**
 * Whitespace separates terms; ASCII double quotes delimit a contiguous
 * phrase and doubled quotes inside that phrase mean one literal quote.
 * Quotes must delimit a whole term: malformed input never becomes a
 * broader partial search. Operators and punctuation have no special role.
 *
 * The raw input ceiling counts Unicode code points, including syntax.
 * The minimum counts the WHOLE decoded search text (terms joined by one
 * separator), excluding outer padding and syntactic quotes. No term has
 * its own minimum, and no stop word or duplicate is silently removed.
 */
export function parseSidechatSearchQuery(input: string): SidechatSearchParseResult {
  const { minCharacters, maxCharacters } = SIDECHAT_SEARCH_QUERY_LIMITS;
  // Every Unicode code point uses at most two UTF-16 units. Refuse huge
  // input before allocating its code-point array, including huge padding.
  if (input.length > maxCharacters * 2) {
    return { ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.TooLong };
  }
  const characters = Array.from(input);
  if (characters.length > maxCharacters) {
    return { ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.TooLong };
  }

  const terms: string[] = [];
  let index = 0;
  while (index < characters.length) {
    if (whitespace(characters[index])) {
      index++;
      continue;
    }

    let text = "";
    if (characters[index] === '"') {
      index++;
      let closed = false;
      while (index < characters.length) {
        const character = characters[index++];
        if (character !== '"') {
          text += character;
        } else if (characters[index] === '"') {
          text += '"';
          index++;
        } else {
          closed = true;
          break;
        }
      }
      if (!closed) return { ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.UnterminatedQuote };
      if (text.trim().length === 0) return { ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.EmptyPhrase };
      if (index < characters.length && !whitespace(characters[index])) {
        return { ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.QuoteBoundary };
      }
    } else {
      while (index < characters.length && !whitespace(characters[index])) {
        if (characters[index] === '"') {
          return { ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.QuoteBoundary };
        }
        text += characters[index++];
      }
    }
    terms.push(text);
  }

  if (terms.length === 0) return { ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.Empty };
  if (Array.from(terms.join(" ").trim()).length < minCharacters) {
    return { ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.TooShort };
  }

  // Locale-independent Unicode lowercase; deliberately no accent/yo
  // folding, Unicode normalization, stemming or whitespace rewriting.
  const foldedTerms = terms.map((term) => term.toLowerCase());
  return { ok: true, query: { terms: foldedTerms, key: JSON.stringify(foldedTerms) } };
}

/** Literal case-insensitive infixes; every term must occur in ONE message. */
export function matchesSidechatSearchQuery(content: string, query: ParsedSidechatSearchQuery): boolean {
  if (query.terms.length === 0) return false;
  const foldedContent = content.toLowerCase();
  return query.terms.every((term) => term.length > 0 && foldedContent.includes(term));
}
