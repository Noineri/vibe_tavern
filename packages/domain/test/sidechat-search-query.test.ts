import { describe, expect, test } from "bun:test";
import {
  SIDECHAT_SEARCH_QUERY_ERROR,
  SIDECHAT_SEARCH_QUERY_LIMITS,
  matchesSidechatSearchQuery,
  parseSidechatSearchQuery,
} from "../src/sidechat-search-query.js";

// L1: (1) relative imports; (2) no global/registry/env/i18n mutations;
// (3) synchronous pure assertions, no waits; (4) no OS/file-order assumptions;
// (5) no doubles; (6) stable parse/match values; (7) no DB or filesystem setup.

const ruI = "\u044f";
const ruHe = "\u043e\u043d";
const ruYou = "\u0442\u044b";
const ruAnd = "\u0438";
const ruHouse = "\u0434\u043e\u043c";
const ruHouseUpper = "\u0414\u041e\u041c";

function parsed(input: string) {
  const result = parseSidechatSearchQuery(input);
  if (!result.ok) throw new Error(`Invalid query fixture: ${result.error}`);
  return result.query;
}

describe("parseSidechatSearchQuery", () => {
  test("owns the whole-query Unicode bounds", () => {
    expect(SIDECHAT_SEARCH_QUERY_LIMITS).toEqual({ minCharacters: 3, maxCharacters: 256 });
  });

  test("splits whitespace-separated terms without imposing order on their matches", () => {
    const query = parsed("  Alpha\tBETA\nGamma  ");
    expect(query.terms).toEqual(["alpha", "beta", "gamma"]);
    expect(matchesSidechatSearchQuery("gamma, then ALPHABET, then beta", query)).toBe(true);
    expect(matchesSidechatSearchQuery("alpha and gamma only", query)).toBe(false);
  });

  test("preserves short terms in a valid multi-term query", () => {
    const query = parsed(`${ruI} ${ruHouse}`);
    expect(query.terms).toEqual([ruI, ruHouse]);
    expect(matchesSidechatSearchQuery(`${ruHouseUpper} ... ${ruI}`, query)).toBe(true);
    expect(matchesSidechatSearchQuery(ruHouse, query)).toBe(false);
  });

  test("accepts a valid query made entirely of short terms", () => {
    const query = parsed(`${ruI} ${ruHe}`);
    expect(query.terms).toEqual([ruI, ruHe]);
    expect(matchesSidechatSearchQuery(`${ruHe} ... ${ruI}`, query)).toBe(true);
    expect(matchesSidechatSearchQuery(ruHe, query)).toBe(false);
    expect(parsed("a b").terms).toEqual(["a", "b"]);
  });

  test("keeps the owner's short-word phrase as one contiguous needle", () => {
    const query = parsed(`"${ruI} ${ruHouse}"`);
    expect(query.terms).toEqual([`${ruI} ${ruHouse}`]);
    expect(matchesSidechatSearchQuery(`before ${ruI} ${ruHouseUpper} after`, query)).toBe(true);
    expect(matchesSidechatSearchQuery(`${ruI} ... ${ruHouse}`, query)).toBe(false);
    expect(matchesSidechatSearchQuery(`${ruHouse} ${ruI}`, query)).toBe(false);
    expect(parsed(`"${ruYou} ${ruAnd} ${ruI}"`).terms).toEqual([`${ruYou} ${ruAnd} ${ruI}`]);
  });

  test("combines phrases and separate terms with AND", () => {
    const query = parsed('alpha "beta gamma" z');
    expect(query.terms).toEqual(["alpha", "beta gamma", "z"]);
    expect(matchesSidechatSearchQuery("Z before beta gamma and alphabet", query)).toBe(true);
    expect(matchesSidechatSearchQuery("z alpha beta ... gamma", query)).toBe(false);
  });

  test("preserves whitespace inside phrases", () => {
    const query = parsed('"alpha  beta"');
    expect(query.terms).toEqual(["alpha  beta"]);
    expect(matchesSidechatSearchQuery("ALPHA  BETA", query)).toBe(true);
    expect(matchesSidechatSearchQuery("alpha beta", query)).toBe(false);
  });

  test("decodes doubled quotation marks only inside phrases", () => {
    const query = parsed('a "say ""hi""" now');
    expect(query.terms).toEqual(["a", 'say "hi"', "now"]);
    expect(matchesSidechatSearchQuery('A: SAY "HI", now', query)).toBe(true);
    expect(matchesSidechatSearchQuery("a say hi now", query)).toBe(false);
  });

  test("keeps repeated terms rather than silently removing them", () => {
    const query = parsed("alpha alpha");
    expect(query.terms).toEqual(["alpha", "alpha"]);
    expect(matchesSidechatSearchQuery("alpha", query)).toBe(true);
  });

  test("uses a canonical identity for equivalent parsed literal needles", () => {
    expect(parsed(" ALPHA\t beta ").key).toBe(parsed("alpha beta").key);
    expect(parsed('"ALPHA"').key).toBe(parsed("alpha").key);
    expect(parsed('"alpha beta"').key).not.toBe(parsed("alpha beta").key);
    expect(JSON.parse(parsed('"say ""hi"""').key)).toEqual(['say "hi"']);
  });

  test.each(["", " ", "\t\n"])('rejects blank input %j', (input) => {
    expect(parseSidechatSearchQuery(input)).toEqual({ ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.Empty });
  });

  test.each(["ab", '"ab"', '" a  "', "  ab  ", "\u{1f600}\u{1f600}"])(
    "does not manufacture the minimum with quotes, padding or UTF-16 width: %j",
    (input) => {
      expect(parseSidechatSearchQuery(input)).toEqual({ ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.TooShort });
    },
  );

  test.each(['""', '" \t "', 'alpha ""'])("rejects an empty phrase: %j", (input) => {
    expect(parseSidechatSearchQuery(input)).toEqual({ ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.EmptyPhrase });
  });

  test.each(['"alpha', 'alpha "beta', '"alpha""'])("rejects an unterminated phrase: %j", (input) => {
    expect(parseSidechatSearchQuery(input)).toEqual({ ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.UnterminatedQuote });
  });

  test.each(['alpha"beta"', '"alpha"beta', '"alpha" "beta"gamma'])("requires term boundaries: %j", (input) => {
    expect(parseSidechatSearchQuery(input)).toEqual({ ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.QuoteBoundary });
  });

  test("bounds the raw input in Unicode code points, including syntax", () => {
    const max = SIDECHAT_SEARCH_QUERY_LIMITS.maxCharacters;
    expect(parseSidechatSearchQuery("a".repeat(max)).ok).toBe(true);
    expect(parseSidechatSearchQuery("\u{1f600}".repeat(max)).ok).toBe(true);
    expect(parseSidechatSearchQuery(`"${"a".repeat(max - 2)}"`).ok).toBe(true);
    expect(parseSidechatSearchQuery("a".repeat(max + 1))).toEqual({ ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.TooLong });
    expect(parseSidechatSearchQuery("\u{1f600}".repeat(max + 1))).toEqual({ ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.TooLong });
    expect(parseSidechatSearchQuery(`"${"a".repeat(max - 1)}"`)).toEqual({ ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.TooLong });
    expect(parseSidechatSearchQuery(" ".repeat(100_000))).toEqual({ ok: false, error: SIDECHAT_SEARCH_QUERY_ERROR.TooLong });
  });

  test("does not count a surrogate pair as two search characters", () => {
    expect(parsed("\u{1f600}\u{1f600}\u{1f600}").terms).toEqual(["\u{1f600}\u{1f600}\u{1f600}"]);
  });
});

describe("matchesSidechatSearchQuery", () => {
  test("matches infixes in mixed-case English and Russian", () => {
    expect(matchesSidechatSearchQuery("Before alphabet after", parsed("PHAB"))).toBe(true);
    expect(matchesSidechatSearchQuery(`prefix ${ruHouseUpper} suffix`, parsed(ruHouse))).toBe(true);
    expect(matchesSidechatSearchQuery("unrelated", parsed(ruHouse))).toBe(false);
  });

  test.each([
    ["foo*", "foobar"],
    ["100%", "1000"],
    ["a_b", "a-b"],
    ["[ab]", "a"],
    ["x:y", "xy"],
    ["-cat", "cat"],
  ])("treats punctuation as literal text: %s", (needle, nonLiteral) => {
    const query = parsed(needle);
    expect(matchesSidechatSearchQuery(`before ${needle} after`, query)).toBe(true);
    expect(matchesSidechatSearchQuery(nonLiteral, query)).toBe(false);
  });

  test("does not give OR, NOT or NEAR operator semantics", () => {
    const query = parsed("OR NOT NEAR");
    expect(query.terms).toEqual(["or", "not", "near"]);
    expect(matchesSidechatSearchQuery("near, NOT, or", query)).toBe(true);
    expect(matchesSidechatSearchQuery("or near", query)).toBe(false);
  });

  test("preserves accents, yo distinctions and Unicode normalization", () => {
    expect(matchesSidechatSearchQuery("caf\u00e9", parsed("cafe"))).toBe(false);
    expect(matchesSidechatSearchQuery("CAF\u00c9", parsed("caf\u00e9"))).toBe(true);
    expect(matchesSidechatSearchQuery("cafe\u0301", parsed("caf\u00e9"))).toBe(false);
    expect(matchesSidechatSearchQuery("\u0451\u043b\u043a\u0430", parsed("\u0435\u043b\u043a\u0430"))).toBe(false);
  });

  test("uses deterministic Unicode lowercase outside the BMP", () => {
    expect(matchesSidechatSearchQuery("\u{10428}\u{10429}\u{1042a}", parsed("\u{10400}\u{10401}\u{10402}"))).toBe(true);
  });

  test("never broadens an invalid empty parsed term list into match-all", () => {
    expect(matchesSidechatSearchQuery("anything", { terms: [], key: "[]" })).toBe(false);
  });
});
