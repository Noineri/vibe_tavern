/**
 * SQC-1: selected-sidechat search wire contracts.
 * Query semantics come ONLY from the dependency-leaf domain grammar.
 * Response schemas describe server output, like agent-feed-schema.ts;
 * they do not introduce a second response parser into the runtime path.
 */
import { parseSidechatSearchQuery } from "@vibe-tavern/domain";
import { z } from "zod";
import { agentFeedOrderPositionSchema } from "./agent-feed-schema.js";

export const SIDECHAT_SEARCH_POLICY = {
  defaultLimit: 30,
  maxLimit: 100,
  cursorVersion: 1,
  maxCursorCharacters: 8192,
  /** Protocol ceiling, not a required excerpt length or a UI line count. */
  maxSnippetCharacters: 512,
  order: "newest-first",
} as const;

const searchTextSchema = z.string().superRefine((input, ctx) => {
  const result = parseSidechatSearchQuery(input);
  if (!result.ok) {
    ctx.addIssue({
      code: "custom",
      message: `Invalid sidechat search query: ${result.error}`,
      params: { sidechatSearchQueryError: result.error },
    });
  }
});
const opaqueCursorSchema = z.string().min(1).max(SIDECHAT_SEARCH_POLICY.maxCursorCharacters).regex(/^\S+$/u);
const epochSchema = z.number().int().nonnegative();
const searchHeadSchema = agentFeedOrderPositionSchema.extend({
  id: z.string().min(1),
  createdAt: z.string().min(1),
});
const messagePositionSchema = searchHeadSchema.extend({ record: z.literal("message") });

/** Query of GET /api/agent/threads/:threadId/search (wire strings). */
export const sidechatSearchQuerySchema = z.object({
  q: searchTextSchema,
  before: opaqueCursorSchema.optional(),
  limit: z.string().regex(/^[0-9]+$/u).transform(Number)
    .pipe(z.number().int().min(1).max(SIDECHAT_SEARCH_POLICY.maxLimit))
    .default(SIDECHAT_SEARCH_POLICY.defaultLimit),
}).strict();
export type SidechatSearchQuery = z.infer<typeof sidechatSearchQuerySchema>;

/**
 * Server-only decoded continuation; never client-owned scope or an OFFSET.
 * Compare the domain-parsed key of `query` with the current request key,
 * then check thread/order/epoch/head before consuming the resume position.
 * `position` is the LAST EXAMINED candidate, even on a zero-result bounded
 * short-term scan; pure suffix appends stay outside the captured head.
 * Shape validation does not itself authorize a thread or check its epoch.
 */
export const sidechatSearchCursorPayloadSchema = z.object({
  v: z.literal(SIDECHAT_SEARCH_POLICY.cursorVersion),
  threadId: z.string().min(1),
  query: searchTextSchema,
  order: z.literal(SIDECHAT_SEARCH_POLICY.order),
  epoch: epochSchema,
  head: searchHeadSchema,
  position: messagePositionSchema,
}).strict();
export type SidechatSearchCursorPayload = z.infer<typeof sidechatSearchCursorPayloadSchema>;

const snippetSchema = z.string().min(1).refine((text) => (
  text.length <= SIDECHAT_SEARCH_POLICY.maxSnippetCharacters * 2
  && Array.from(text).length <= SIDECHAT_SEARCH_POLICY.maxSnippetCharacters
), "Search snippet exceeds its Unicode character ceiling");
const matchSchema = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
}).strict();

function utf16Boundary(text: string, index: number): boolean {
  const left = text.charCodeAt(index - 1);
  const right = text.charCodeAt(index);
  return !(left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff);
}

/**
 * Snippets are PLAIN TEXT, never trusted HTML or a full-message payload.
 * Matches use half-open UTF-16 indices into this EXACT snippet, not a
 * normalized string or the rendered message DOM; overlapping terms are
 * allowed, and the highlighter renders their union without nested markup.
 * Match metadata is capped by the excerpt's character ceiling as well.
 */
export const sidechatSearchResultSchema = z.object({
  messageId: z.string().min(1),
  role: z.enum(["user", "assistant"]),
  createdAt: z.string().min(1),
  position: messagePositionSchema,
  snippet: snippetSchema,
  matches: z.array(matchSchema).max(SIDECHAT_SEARCH_POLICY.maxSnippetCharacters),
}).strict().superRefine((result, ctx) => {
  if (result.messageId !== result.position.id || result.createdAt !== result.position.createdAt) {
    ctx.addIssue({ code: "custom", path: ["position"], message: "Search hit and reveal position must identify the same message" });
  }
  for (const [index, match] of result.matches.entries()) {
    if (match.start >= match.end || match.end > result.snippet.length
      || !utf16Boundary(result.snippet, match.start) || !utf16Boundary(result.snippet, match.end)) {
      ctx.addIssue({ code: "custom", path: ["matches", index], message: "Invalid UTF-16 snippet match range" });
    }
  }
});
export type SidechatSearchResult = z.infer<typeof sidechatSearchResultSchema>;

/**
 * scanComplete means the SNAPSHOT candidate set is exhausted, not merely
 * that one server scan returned. A budget-limited empty page MUST retain
 * hasMore + nextCursor and scanComplete:false; it is not 'no matches'.
 */
export const sidechatSearchResponseSchema = z.object({
  threadId: z.string().min(1),
  historyEpoch: epochSchema,
  head: searchHeadSchema.nullable(),
  results: z.array(sidechatSearchResultSchema).max(SIDECHAT_SEARCH_POLICY.maxLimit),
  hasMore: z.boolean(),
  nextCursor: opaqueCursorSchema.nullable(),
  scanComplete: z.boolean(),
}).strict().superRefine((page, ctx) => {
  if (page.hasMore !== (page.nextCursor !== null) || page.scanComplete === page.hasMore) {
    ctx.addIssue({ code: "custom", message: "Search completion must preserve its continuation" });
  }
  if (page.head === null && (page.results.length > 0 || page.hasMore)) {
    ctx.addIssue({ code: "custom", path: ["head"], message: "Search results and continuation require a snapshot head" });
  }
  if (new Set(page.results.map((result) => result.messageId)).size !== page.results.length) {
    ctx.addIssue({ code: "custom", path: ["results"], message: "Search results must not repeat a persisted message" });
  }
});
export type SidechatSearchResponse = z.infer<typeof sidechatSearchResponseSchema>;

/** HTTP 409 for an invalidated search snapshot; never silently restart. */
export const sidechatSearchStaleErrorSchema = z.object({
  error: z.string().min(1),
  code: z.literal("SIDECHAT_SEARCH_STALE"),
  historyEpoch: epochSchema,
}).strict();
export type SidechatSearchStaleError = z.infer<typeof sidechatSearchStaleErrorSchema>;
