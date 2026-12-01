// Search-only read model. Eligibility belongs to sidechat_search_source;
// ordering/range arithmetic belongs to AFP, not a second search comparator.
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { parseSidechatSearchQuery, type ParsedSidechatSearchQuery, type SidechatSearchQueryError } from '@vibe-tavern/domain';
import type { AppDb } from '../db-connection.js';
import { SIDECHAT_SEARCH_MATCH_FUNCTION } from '../sidechat-search-functions.js';
import { agentFeedRangeSql, compareAgentFeedPositions, type AgentFeedPosition, type AgentFeedSql } from './agent-feed-order.js';

/** Internal work/excerpt budgets, not transport defaults or browser controls. */
export const SIDECHAT_SEARCH_SCAN_POLICY = {
  maxCandidates: 512,
  snippetCodePoints: 384,
  snippetContextCodePoints: 64,
  maxMatchRanges: 64,
} as const;

/** The wire layer owns encoding, protocol version, order and request limits. */
export interface SidechatSearchCursor {
  threadId: string;
  query: string;
  epoch: number;
  head: AgentFeedPosition;
  position: AgentFeedPosition;
}
export interface SidechatSearchRequest {
  q: string;
  limit: number;
  cursor?: SidechatSearchCursor;
  /** Server-derived assertion, never browser/query ownership hints. */
  expectedOwner?: Readonly<{ chatId: string; branchId: string }>;
}
export interface SidechatSearchMatch {
  messageId: string;
  role: 'user' | 'assistant';
  createdAt: string;
  position: AgentFeedPosition;
  snippet: string;
  matches: Array<{ start: number; end: number }>;
}
export type SidechatSearchPageResult =
  | { status: 'missing-thread' }
  | { status: 'invalid-query'; error: SidechatSearchQueryError }
  | { status: 'invalid-cursor' }
  | { status: 'stale-window'; historyEpoch: number }
  | {
    status: 'ready'; threadId: string; historyEpoch: number;
    head: AgentFeedPosition | null; results: SidechatSearchMatch[];
    hasMore: boolean; nextCursor: SidechatSearchCursor | null; scanComplete: boolean;
  };

function nativeExpression(query: ParsedSidechatSearchQuery | undefined): string | null {
  if (!query) return null;
  // SQLite's folding table differs from JS (e.g. dotted I, Mtavruli).
  // These stable ASCII/basic-Russian runs are only necessary conditions;
  // every complete parsed term is still checked by the domain SQL function.
  const anchors = new Set(query.terms.flatMap((term) => term.match(/[\x20-\x7e\u0401\u0410-\u044f\u0451]{3,}/gu) ?? []));
  return anchors.size ? [...anchors].map((term) => `"${term.replaceAll('"', '""')}"`).join(' AND ') : null;
}

/** Exact production coordinate statement, exported for real EXPLAIN pins. */
export function buildSidechatSearchCandidateQuery(threadId: string, options: {
  query?: ParsedSidechatSearchQuery; nullSeq: boolean; limit: number;
  before?: AgentFeedPosition; head?: AgentFeedPosition;
}): AgentFeedSql | null {
  const before = agentFeedRangeSql('message', options.nullSeq, 'before', options.before);
  const head = agentFeedRangeSql('message', options.nullSeq, 'before', options.head, true);
  if (!before || !head) return null;
  const expression = nativeExpression(options.query);
  const params: SQLQueryBindings[] = [threadId];
  if (expression !== null) params.push(expression);
  return {
    // The inner alias exposes AFP's actual column names without duplicating
    // its NULL-lane/keyset rules or replacing canonical order with FTS rank.
    // Only coordinates leave this statement, never all candidate bodies.
    text: `SELECT id, seq, created_at AS createdAt FROM (
      SELECT source.message_id AS id, source.seq, source.created_at
      FROM sidechat_search_source AS source
      ${expression === null ? '' : `JOIN sidechat_search_documents AS document ON document.message_id = source.message_id
      JOIN sidechat_message_search ON sidechat_message_search.rowid = document.id`}
      WHERE source.thread_id = ?${expression === null ? '' : ' AND sidechat_message_search MATCH ?'}
    ) AS candidate
    WHERE seq IS ${options.nullSeq ? '' : 'NOT '}NULL${before.text}${head.text}
    ORDER BY ${options.nullSeq ? '' : 'seq DESC, '}created_at DESC, id DESC LIMIT ?`,
    params: [...params, ...before.params, ...head.params, options.limit],
  };
}

function coordinates(client: Database, threadId: string, count: number, query?: ParsedSidechatSearchQuery,
  before?: AgentFeedPosition, head?: AgentFeedPosition): AgentFeedPosition[] {
  const positions: AgentFeedPosition[] = [];
  // Every sequenced row is newer than the entire legacy NULL prefix.
  for (const nullSeq of [false, true]) {
    const sql = buildSidechatSearchCandidateQuery(threadId, { query, nullSeq, limit: count - positions.length, before, head });
    if (sql) {
      const rows = client.query<Omit<AgentFeedPosition, 'record'>, SQLQueryBindings[]>(sql.text).all(...sql.params);
      positions.push(...rows.map((row) => ({ ...row, record: 'message' as const })));
    }
    if (positions.length === count) break;
  }
  return positions;
}

function ownsPosition(client: Database, threadId: string, position: AgentFeedPosition): boolean {
  if (position.record !== 'message' || position.seq !== null && (!Number.isSafeInteger(position.seq) || position.seq < 0)) return false;
  const actual = client.query<Omit<AgentFeedPosition, 'record'>, [string, string]>(
    'SELECT message_id AS id, seq, created_at AS createdAt FROM sidechat_search_source WHERE thread_id = ? AND message_id = ?',
  ).get(threadId, position.id);
  return actual !== null && actual.seq === position.seq && actual.createdAt === position.createdAt;
}

function excerpt(content: string, query: ParsedSidechatSearchQuery): Pick<SidechatSearchMatch, 'snippet' | 'matches'> {
  const folded = content.toLowerCase();
  const first = Math.min(...query.terms.map((term) => folded.indexOf(term)).filter((index) => index >= 0));
  let foldedOffset = 0;
  let firstPoint = 0;
  for (const point of content) {
    const width = point.toLowerCase().length;
    if (foldedOffset + width > first) break;
    foldedOffset += width;
    firstPoint++;
  }
  const startPoint = Math.max(0, firstPoint - SIDECHAT_SEARCH_SCAN_POLICY.snippetContextCodePoints);
  const endPoint = startPoint + SIDECHAT_SEARCH_SCAN_POLICY.snippetCodePoints;
  const starts: number[] = [];
  const ends: number[] = [];
  let pointIndex = 0;
  let rawOffset = 0;
  let rawStart = 0;
  let rawEnd = 0;
  let foldedStart = 0;
  foldedOffset = 0;
  for (const point of content) {
    if (pointIndex >= endPoint) break;
    const width = point.toLowerCase().length;
    if (pointIndex < startPoint) {
      foldedStart += width;
      rawStart += point.length;
    } else {
      // A lowercase expansion or astral pair maps back to the WHOLE source
      // code point. Sigma's context changes spelling but not these widths.
      for (let unit = 0; unit < width; unit++) {
        starts.push(rawOffset - rawStart);
        ends.push(rawOffset + point.length - rawStart);
      }
    }
    rawOffset += point.length;
    rawEnd = rawOffset;
    foldedOffset += width;
    pointIndex++;
  }
  const snippet = content.slice(rawStart, rawEnd);
  const matches: SidechatSearchMatch['matches'] = [];
  const seen = new Set<string>();
  for (const term of query.terms) {
    let from = Math.max(0, foldedStart - term.length + 1);
    while (matches.length < SIDECHAT_SEARCH_SCAN_POLICY.maxMatchRanges) {
      const at = folded.indexOf(term, from);
      if (at < 0 || at >= foldedOffset) break;
      const right = Math.min(at + term.length, foldedOffset);
      const left = Math.max(at, foldedStart);
      if (right > left) {
        const start = starts[left - foldedStart]!;
        const end = ends[right - foldedStart - 1]!;
        const key = `${start}:${end}`;
        if (!seen.has(key)) { seen.add(key); matches.push({ start, end }); }
      }
      from = at + 1;
    }
  }
  matches.sort((a, b) => a.start - b.start || a.end - b.end);
  return { snippet, matches };
}

export function readSidechatMessageSearch(db: AppDb, threadId: string, request: SidechatSearchRequest): SidechatSearchPageResult {
  if (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > SIDECHAT_SEARCH_SCAN_POLICY.maxCandidates) {
    throw new RangeError('Search hit limit must be a positive integer within the candidate budget');
  }
  const parsed = parseSidechatSearchQuery(request.q);
  if (!parsed.ok) return { status: 'invalid-query', error: parsed.error };
  const client = db.$client;
  // Native transactions support nested savepoints too. All epoch/ownership,
  // head, candidates, current bodies and index reads share this snapshot.
  return client.transaction((): SidechatSearchPageResult => {
    const thread = client.query<{
      historyEpoch: number; agentKind: string | null; chatId: string; branchId: string;
      scriptId: string | null; draftSessionId: string | null;
    }, [string]>(`SELECT thread.history_epoch AS historyEpoch, thread.agent_kind AS agentKind,
      thread.chat_id AS chatId, thread.branch_id AS branchId,
      thread.script_id AS scriptId, thread.draft_session_id AS draftSessionId
      FROM experience_copilot_threads AS thread
      JOIN chats AS owner_chat ON owner_chat.id = thread.chat_id
      JOIN chat_branches AS owner_branch ON owner_branch.id = thread.branch_id AND owner_branch.chat_id = owner_chat.id
      WHERE thread.id = ?`).get(threadId);
    if (!thread || thread.agentKind !== 'sidechat-ooc' || thread.scriptId !== null || thread.draftSessionId !== null
      || request.expectedOwner && (thread.chatId !== request.expectedOwner.chatId || thread.branchId !== request.expectedOwner.branchId)) {
      return { status: 'missing-thread' };
    }
    const { historyEpoch } = thread;
    const cursor = request.cursor;
    if (cursor) {
      const previous = parseSidechatSearchQuery(cursor.query);
      if (cursor.threadId !== threadId || !previous.ok || previous.query.key !== parsed.query.key
        || !Number.isSafeInteger(cursor.epoch) || cursor.epoch < 0) return { status: 'invalid-cursor' };
      if (cursor.epoch !== historyEpoch) return { status: 'stale-window', historyEpoch };
      if (!ownsPosition(client, threadId, cursor.head) || !ownsPosition(client, threadId, cursor.position)
        || compareAgentFeedPositions(cursor.position, cursor.head) > 0) return { status: 'invalid-cursor' };
    }
    const head = cursor?.head ?? coordinates(client, threadId, 1)[0] ?? null;
    const candidates = head === null ? [] : coordinates(client, threadId,
      SIDECHAT_SEARCH_SCAN_POLICY.maxCandidates + 1, parsed.query, cursor?.position, head);
    const match = client.query<{ role: 'user' | 'assistant'; content: string }, [string, string, string]>(
      `SELECT role, content FROM sidechat_search_source
       WHERE thread_id = ? AND message_id = ? AND ${SIDECHAT_SEARCH_MATCH_FUNCTION}(content, ?) = 1 LIMIT 1`,
    );
    const results: SidechatSearchMatch[] = [];
    let lastExamined: AgentFeedPosition | null = null;
    let examined = 0;
    for (const position of candidates) {
      if (examined === SIDECHAT_SEARCH_SCAN_POLICY.maxCandidates || results.length === request.limit) break;
      const row = match.get(threadId, position.id, request.q);
      lastExamined = position;
      examined++;
      // Projection happens only after SQL has accepted this bounded hit.
      if (row) results.push({ messageId: position.id, role: row.role, createdAt: position.createdAt,
        position, ...excerpt(row.content, parsed.query) });
    }
    const hasMore = lastExamined !== null && examined < candidates.length;
    return {
      status: 'ready', threadId, historyEpoch, head, results, hasMore, scanComplete: !hasMore,
      nextCursor: hasMore && lastExamined && head ? {
        threadId, query: cursor?.query ?? request.q, epoch: historyEpoch, head, position: lastExamined,
      } : null,
    };
  })();
}

/** Explicit maintenance only: rebuild derived state, never source rows/epochs. */
export function rebuildSidechatSearchIndex(db: AppDb): void {
  const client = db.$client;
  client.transaction(() => {
    client.exec('DELETE FROM sidechat_message_search');
    client.exec('DELETE FROM sidechat_search_documents');
    client.exec('INSERT INTO sidechat_search_documents(message_id) SELECT message_id FROM sidechat_search_source');
    client.exec("INSERT INTO sidechat_message_search(sidechat_message_search) VALUES('integrity-check')");
  })();
}
