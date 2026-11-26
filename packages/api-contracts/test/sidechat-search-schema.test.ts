import { describe, expect, test } from "bun:test";
import { parseSidechatSearchQuery } from "@vibe-tavern/domain";
import {
  SIDECHAT_SEARCH_POLICY,
  sidechatSearchCursorPayloadSchema,
  sidechatSearchQuerySchema,
  sidechatSearchResponseSchema,
  sidechatSearchResultSchema,
  sidechatSearchStaleErrorSchema,
} from "../src/schemas/sidechat-search-schema.js";

// L1: (1) relative/workspace imports; (2) no global/registry/env/i18n mutations;
// (3) pure synchronous parses; (4) no OS/file-order assumptions; (5) no mocks;
// (6) stable schema outputs; (7) no DB, network or filesystem setup.

const createdAt = "2026-11-26T10:00:00.000Z";
const position = { record: "message" as const, seq: 10, createdAt, id: "m10" };
const head = { record: "event" as const, seq: 20, createdAt, id: "e20" };
const cursor = {
  v: 1,
  threadId: "thread-1",
  query: "alpha beta",
  order: "newest-first",
  epoch: 3,
  head,
  position,
} as const;

function hit(messageId = "m10") {
  return {
    messageId,
    role: "assistant" as const,
    createdAt,
    position: { ...position, id: messageId },
    snippet: "Alpha beta",
    matches: [{ start: 0, end: 5 }, { start: 6, end: 10 }],
  };
}

function response() {
  return {
    threadId: "thread-1",
    historyEpoch: 3,
    head,
    results: [hit()],
    hasMore: false,
    nextCursor: null,
    scanComplete: true,
  };
}

describe("sidechatSearchQuerySchema", () => {
  test("owns the result defaults and rejects instead of clamping", () => {
    expect(SIDECHAT_SEARCH_POLICY.defaultLimit).toBe(30);
    expect(SIDECHAT_SEARCH_POLICY.maxLimit).toBe(100);
    expect(sidechatSearchQuerySchema.parse({ q: "Alpha beta" })).toEqual({ q: "Alpha beta", limit: 30 });
    expect(sidechatSearchQuerySchema.parse({ q: "alpha", limit: "1" }).limit).toBe(1);
    expect(sidechatSearchQuerySchema.parse({ q: "alpha", limit: "100" }).limit).toBe(100);
  });

  test.each(["0", "101", "-1", "1.5", "1e2", "+1", "0x10", " 30", "30 ", "", "NaN", "Infinity", 30, true, null])(
    "rejects an invalid wire limit: %j",
    (limit) => {
      expect(sidechatSearchQuerySchema.safeParse({ q: "alpha", limit }).success).toBe(false);
    },
  );

  test("delegates syntax and Unicode bounds to the one domain parser", () => {
    const queries = [
      "alpha beta", '"alpha beta"', 'a "say ""hi"""',
      "\u044f \u0434\u043e\u043c", '"\u044f \u0434\u043e\u043c"', "\u044f \u043e\u043d",
      "\u{1f600}".repeat(256), "\u{1f600}".repeat(257),
      "", " ", "ab", '"ab"', '""', '"alpha', '"alpha"beta',
    ];
    for (const q of queries) {
      expect(sidechatSearchQuerySchema.safeParse({ q }).success).toBe(parseSidechatSearchQuery(q).ok);
    }
  });

  test("exposes the domain validation code without broadening the query", () => {
    const result = sidechatSearchQuerySchema.safeParse({ q: 'alpha "beta' });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected invalid query");
    expect(result.error.issues).toContainEqual(expect.objectContaining({
      code: "custom", path: ["q"], params: { sidechatSearchQueryError: "unterminated-quote" },
    }));
  });

  test("requires a string query and ignores no client owner/kind hints", () => {
    for (const value of [{}, { q: null }, { q: 123 }, { q: "alpha", ownerId: "foreign" }, { q: "alpha", kind: "script" }]) {
      expect(sidechatSearchQuerySchema.safeParse(value).success).toBe(false);
    }
  });

  test("bounds but does not decode an opaque continuation", () => {
    const max = SIDECHAT_SEARCH_POLICY.maxCursorCharacters;
    expect(sidechatSearchQuerySchema.parse({ q: "alpha", before: "c".repeat(max) }).before).toHaveLength(max);
    for (const before of ["", " ", "bad cursor", "c".repeat(max + 1)]) {
      expect(sidechatSearchQuerySchema.safeParse({ q: "alpha", before }).success).toBe(false);
    }
  });
});

describe("sidechatSearchCursorPayloadSchema", () => {
  test("carries version, thread, parsed-query source, order, epoch, head and resume position", () => {
    expect(SIDECHAT_SEARCH_POLICY.cursorVersion).toBe(1);
    expect(sidechatSearchCursorPayloadSchema.parse(cursor)).toEqual(cursor);
    expect(sidechatSearchCursorPayloadSchema.parse({ ...cursor, position: { ...position, seq: null } }).position.seq).toBeNull();
  });

  test("rejects missing ownership or ordering facts", () => {
    for (const key of ["v", "threadId", "query", "order", "epoch", "head", "position"]) {
      const incomplete: Record<string, unknown> = { ...cursor };
      delete incomplete[key];
      expect(sidechatSearchCursorPayloadSchema.safeParse(incomplete).success).toBe(false);
    }
  });

  test("rejects invalid cursor facts without inventing a new snapshot", () => {
    const invalid = [
      { ...cursor, v: 2 }, { ...cursor, threadId: "" }, { ...cursor, query: '"alpha' },
      { ...cursor, order: "oldest-first" }, { ...cursor, epoch: -1 }, { ...cursor, epoch: 0.5 },
      { ...cursor, head: null }, { ...cursor, position: { ...position, record: "event" } },
      { ...cursor, position: { ...position, id: "" } }, { ...cursor, position: { ...position, seq: 0.5 } },
      { ...cursor, ownerId: "browser-is-not-authority" },
    ];
    for (const payload of invalid) expect(sidechatSearchCursorPayloadSchema.safeParse(payload).success).toBe(false);
  });
});

describe("sidechatSearchResultSchema", () => {
  test("carries bounded plain text and real persisted-message identity", () => {
    expect(sidechatSearchResultSchema.parse(hit())).toEqual(hit());
    expect(sidechatSearchResultSchema.parse({ ...hit(), role: "user" }).role).toBe("user");
    const snippet = '<b>alpha</b> & "beta"';
    expect(sidechatSearchResultSchema.parse({ ...hit(), snippet, matches: [] }).snippet).toBe(snippet);
  });

  test("rejects non-conversation roles, hidden/full bodies and mismatched reveal identity", () => {
    for (const value of [
      { ...hit(), role: "tool" }, { ...hit(), role: "system" }, { ...hit(), role: "rp_sync" },
      { ...hit(), content: "full body" }, { ...hit(), reasoning: "hidden" },
      { ...hit(), messageId: "wrong-message" }, { ...hit(), createdAt: "wrong-time" },
    ]) expect(sidechatSearchResultSchema.safeParse(value).success).toBe(false);
  });

  test("bounds snippets in code points, not UTF-16 units", () => {
    const max = SIDECHAT_SEARCH_POLICY.maxSnippetCharacters;
    expect(sidechatSearchResultSchema.safeParse({ ...hit(), snippet: "\u{1f600}".repeat(max), matches: [] }).success).toBe(true);
    expect(sidechatSearchResultSchema.safeParse({ ...hit(), snippet: "\u{1f600}".repeat(max + 1), matches: [] }).success).toBe(false);
    expect(sidechatSearchResultSchema.safeParse({ ...hit(), snippet: "", matches: [] }).success).toBe(false);
  });

  test("validates UTF-16 snippet offsets without splitting surrogate pairs", () => {
    const result = { ...hit(), snippet: "\u{1f600}alpha", matches: [{ start: 2, end: 7 }] };
    expect(sidechatSearchResultSchema.safeParse(result).success).toBe(true);
    for (const match of [
      { start: -1, end: 2 }, { start: 2, end: 2 }, { start: 3, end: 2 },
      { start: 0, end: 8 }, { start: 0.5, end: 2 }, { start: 0, end: 1 }, { start: 1, end: 2 },
    ]) expect(sidechatSearchResultSchema.safeParse({ ...result, matches: [match] }).success).toBe(false);
  });

  test("bounds match metadata while allowing overlapping literal terms", () => {
    expect(sidechatSearchResultSchema.safeParse({ ...hit(), matches: [{ start: 0, end: 5 }, { start: 1, end: 4 }] }).success).toBe(true);
    const matches = Array.from({ length: SIDECHAT_SEARCH_POLICY.maxSnippetCharacters + 1 }, () => ({ start: 0, end: 1 }));
    expect(sidechatSearchResultSchema.safeParse({ ...hit(), matches }).success).toBe(false);
  });
});

describe("sidechatSearchResponseSchema", () => {
  test("parses a completed search snapshot and a genuinely empty thread", () => {
    expect(sidechatSearchResponseSchema.parse(response())).toEqual(response());
    expect(sidechatSearchResponseSchema.safeParse({ ...response(), results: [], head: null }).success).toBe(true);
  });

  test("distinguishes an empty incomplete candidate scan from no matches", () => {
    const incomplete = { ...response(), results: [], hasMore: true, nextCursor: "continue-scan", scanComplete: false };
    expect(sidechatSearchResponseSchema.parse(incomplete)).toEqual(incomplete);
  });

  test("rejects lost continuations, false completion and rows without a head", () => {
    for (const value of [
      { ...response(), hasMore: true },
      { ...response(), nextCursor: "unexpected" },
      { ...response(), scanComplete: false },
      { ...response(), hasMore: true, nextCursor: "next", scanComplete: true },
      { ...response(), head: null },
      { ...response(), results: [], head: null, hasMore: true, nextCursor: "next", scanComplete: false },
    ]) expect(sidechatSearchResponseSchema.safeParse(value).success).toBe(false);
  });

  test("caps response rows and rejects duplicate persisted IDs", () => {
    const max = SIDECHAT_SEARCH_POLICY.maxLimit;
    const results = Array.from({ length: max }, (_, index) => hit(`m${index}`));
    expect(sidechatSearchResponseSchema.safeParse({ ...response(), results }).success).toBe(true);
    expect(sidechatSearchResponseSchema.safeParse({ ...response(), results: [...results, hit("extra")] }).success).toBe(false);
    expect(sidechatSearchResponseSchema.safeParse({ ...response(), results: [hit(), hit()] }).success).toBe(false);
  });

  test("requires scope and rejects negative epochs or hidden extra output", () => {
    const missingScope: Record<string, unknown> = { ...response() };
    delete missingScope["threadId"];
    for (const value of [missingScope, { ...response(), historyEpoch: -1 }, { ...response(), events: [] }]) {
      expect(sidechatSearchResponseSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe("sidechatSearchStaleErrorSchema", () => {
  test("pins the typed 409 outcome without a silent restart", () => {
    const stale = { error: "Search snapshot changed", code: "SIDECHAT_SEARCH_STALE", historyEpoch: 4 } as const;
    expect(sidechatSearchStaleErrorSchema.parse(stale)).toEqual(stale);
    expect(sidechatSearchStaleErrorSchema.safeParse({ ...stale, code: "AGENT_FEED_STALE_WINDOW" }).success).toBe(false);
    expect(sidechatSearchStaleErrorSchema.safeParse({ ...stale, historyEpoch: -1 }).success).toBe(false);
  });
});
