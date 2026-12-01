import {
  SIDECHAT_SEARCH_POLICY, sidechatSearchCursorPayloadSchema,
} from "@vibe-tavern/api-contracts";
import type {
  AgentFeedOrderPosition, SidechatSearchCursorPayload, SidechatSearchQuery,
  SidechatSearchResponse, SidechatSearchResult, SidechatSearchStaleError,
} from "@vibe-tavern/api-contracts";
import type { ChatStore, ExperienceCopilotStore } from "@vibe-tavern/db";
import { parseSidechatSearchQuery } from "@vibe-tavern/domain";
import { conflict, internal, notFound, validation } from "../../shared/errors.js";
import { decodeCursorToken, encodeCursorToken } from "../agent/agent-cursor-token.js";
import { isChatOwnedAgentThread } from "../agent/agent-thread-owner.js";

/** Read-only dependencies: no providers, full-history reads or session creation. */
export interface SidechatSearchDeps {
  readonly store: Pick<ExperienceCopilotStore, "getById" | "searchMessages">;
  readonly chats: Pick<ChatStore, "getById" | "getBranch">;
}

type SearchPage = Extract<Awaited<ReturnType<ExperienceCopilotStore["searchMessages"]>>, { status: "ready" }>;

function decodeSearchCursor(raw: string): SidechatSearchCursorPayload {
  // Buffer's legacy decoder tolerates padding/junk. Search emits and accepts
  // canonical base64url only; leave feed/detail compatibility untouched.
  if (raw.length > SIDECHAT_SEARCH_POLICY.maxCursorCharacters
    || !/^[A-Za-z0-9_-]+$/u.test(raw)
    || Buffer.from(raw, "base64url").toString("base64url") !== raw) {
    throw validation("The sidechat search cursor is not a canonical cursor token.");
  }
  const result = sidechatSearchCursorPayloadSchema.safeParse(decodeCursorToken(raw, "The sidechat search cursor"));
  if (!result.success) throw validation("The sidechat search cursor payload failed its contract.");
  return result.data;
}

function messagePosition(position: AgentFeedOrderPosition): SidechatSearchResult["position"] {
  if (position.record !== "message") throw internal("Sidechat search returned a non-message position.");
  return { record: position.record, id: position.id, seq: position.seq, createdAt: position.createdAt };
}

function projectPage(page: SearchPage): SidechatSearchResponse {
  const cursor = page.nextCursor;
  const payload: SidechatSearchCursorPayload | null = cursor === null ? null : {
    v: SIDECHAT_SEARCH_POLICY.cursorVersion,
    order: SIDECHAT_SEARCH_POLICY.order,
    threadId: cursor.threadId,
    query: cursor.query,
    epoch: cursor.epoch,
    head: messagePosition(cursor.head),
    position: messagePosition(cursor.position),
  };
  const nextCursor = payload === null ? null : encodeCursorToken(payload);
  if (nextCursor !== null && nextCursor.length > SIDECHAT_SEARCH_POLICY.maxCursorCharacters) {
    throw internal("Sidechat search produced a cursor beyond its transport bound.");
  }
  // Explicit field projection, including nested positions/ranges and cursor
  // payloads: internal/full-body metadata cannot escape via object spreads.
  return {
    threadId: page.threadId,
    historyEpoch: page.historyEpoch,
    head: page.head === null ? null : messagePosition(page.head),
    results: page.results.map((hit) => ({
      messageId: hit.messageId, role: hit.role, createdAt: hit.createdAt,
      position: messagePosition(hit.position), snippet: hit.snippet,
      matches: hit.matches.map((range) => ({ start: range.start, end: range.end })),
    })),
    hasMore: page.hasMore,
    nextCursor,
    scanComplete: page.scanComplete,
  };
}

/** Consumes the parsed wire query; no response re-parser or alternate grammar. */
export async function loadSidechatSearch(
  deps: SidechatSearchDeps, threadId: string, query: SidechatSearchQuery,
): Promise<SidechatSearchResponse> {
  const missing = () => notFound("ExperienceCopilotThread", `Sidechat thread '${threadId}' was not found.`);
  const thread = await deps.store.getById(threadId);
  if (thread === null || !isChatOwnedAgentThread(thread) || thread.agentKind !== "sidechat-ooc"
    || thread.branchId === null || thread.scriptId !== null || thread.draftSessionId !== null) throw missing();
  const owner = { chatId: thread.chatId, branchId: thread.branchId };
  const chat = await deps.chats.getById(owner.chatId);
  if (chat === null) throw missing();
  const branch = await deps.chats.getBranch(owner.branchId);
  if (branch === null || branch.chatId !== chat.id) throw missing();

  const parsed = parseSidechatSearchQuery(query.q);
  if (!parsed.ok) throw validation("Invalid sidechat search query.", { sidechatSearchQueryError: parsed.error });
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > SIDECHAT_SEARCH_POLICY.maxLimit) {
    throw validation("The sidechat search limit is outside its transport policy.");
  }
  const result = await deps.store.searchMessages(threadId, {
    q: query.q, limit: query.limit, expectedOwner: owner,
    ...(query.before === undefined ? {} : { cursor: decodeSearchCursor(query.before) }),
  });
  switch (result.status) {
    case "missing-thread": throw missing();
    case "invalid-query": throw validation("Invalid sidechat search query.", { sidechatSearchQueryError: result.error });
    case "invalid-cursor": throw validation("The sidechat search cursor does not belong to this query/thread snapshot.");
    case "stale-window": throw conflict("The sidechat search snapshot changed; explicitly refresh the search.", {
      code: "SIDECHAT_SEARCH_STALE", historyEpoch: result.historyEpoch,
    } satisfies Omit<SidechatSearchStaleError, "error">);
    case "ready": return projectPage(result);
  }
}
