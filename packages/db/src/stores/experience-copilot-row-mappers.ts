// Row projections and mappers for the experience-copilot store (brandId at
// the DB edge only). Mappers moved here in SIDECHAT_PLAN SC-2c; their DTO
// interfaces follow in SQC-2b to keep the class below the arch-gate cap.
// The store preserves its historical type exports; callers and branding
// semantics are unchanged. Extraction moves ownership, not schema/data.

import { brandId, log, parseStoredAttachments, type Attachment, type PromptAttachment, type ExperienceCopilotThreadId, type ExperienceCopilotMessageId, type AgentThreadContextEventId } from '@vibe-tavern/domain';
import { experienceCopilotThreads, experienceCopilotMessages, agentThreadContextEvents } from '../db-schema.js';
import { parseContextMetrics, parseContextLinks, parseTodo, parsePromptAttachments } from './experience-copilot-row-parse.js';
import type { AgentThreadContextEvent } from './agent-thread-context-events.js';
import type { CopilotContextMetrics, CopilotContextLink, CopilotTodoItem } from './experience-copilot-row-parse.js';

// SQC-2b: own the projections beside their mappers; the store preserves its
// historical type exports. This is a move, not a second DTO definition.
/**
 * Store-level copilot thread — domain projection of an
 * `experience_copilot_threads` row. `scriptId` is a plain string (a cross-domain
 * soft link, kept unbranded to stay local/minimal per ER-3); the thread's own
 * id and the message's threadId reference ARE branded at the DB edge.
 */
export interface ExperienceCopilotThread {
  id: ExperienceCopilotThreadId;
  scriptId: string | null;
  draftSessionId: string | null;
  /** Chat-owner triple (SC-0a): set together on chat-owned threads, null on
   *  script-owned and draft rows. Plain strings, same as scriptId — the store
   *  projection keeps cross-domain links unbranded (ER-3). */
  chatId: string | null;
  branchId: string | null;
  /** Agent-shell kind slug on chat-owned threads; null on script/draft rows
   *  (their kind is derived from the script). */
  agentKind: string | null;
  title: string;
  /** NULL = the active session for this script_id; non-null ISO = archived. */
  archivedAt: string | null;
  /** Parsed context metrics from the last turn, or null before the first turn
   *  (or when the stored JSON is malformed — logged, never fatal). */
  contextMetrics: CopilotContextMetrics | null;
  /** Pinned-context links (CX-1); `[]` when none pinned or the stored JSON is
   *  malformed (logged, never fatal). */
  contextLinks: CopilotContextLink[];
  /** The model's session-scoped checklist (TAG-2, restored PM-7); `[]` until
   *  the first todo call or when the stored JSON is malformed (logged, never
   *  fatal). */
  todo: CopilotTodoItem[];
  /** The provider/model the thread last used (persisted from the stream finish
   *  path); null before the first turn. */
  lastProviderProfileId: string | null;
  lastModel: string | null;
  /** Auto-compact toggle (default on). */
  autoCompact: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ExperienceCopilotMessage {
  id: ExperienceCopilotMessageId;
  threadId: ExperienceCopilotThreadId;
  role: string;
  content: string;
  /** Full stored set, including excluded items; absent when empty. */
  attachments?: Attachment[];
  /** Frozen prompt snapshots; absent when none were recorded. */
  promptAttachments?: PromptAttachment[];
  toolCallsJson: string | null;
  toolCallId: string | null;
  /** AP-28: the turn's reasoning (first assistant row of the turn only);
   *  null on every other row, on turns without reasoning, and on rows
   *  written before the column existed (additive migration, no backfill). */
  reasoning: string | null;
  /** AP-28: summed per-burst reasoning elapsed ms; null whenever `reasoning`
   *  is null. */
  reasoningDurationMs: number | null;
  /** Frozen-context seq (SC-1): allocated from the thread's next_seq on
   *  chat-owned threads (interleaving with context events); NULL on
   *  script/draft threads and on rows written before SC-1. */
  seq: number | null;
  createdAt: string;
}

const logger = log.tag('experience-copilot-row-mappers');

export function mapThread(row: typeof experienceCopilotThreads.$inferSelect): ExperienceCopilotThread {
  return {
    id: brandId<ExperienceCopilotThreadId>(row.id),
    scriptId: row.scriptId,
    draftSessionId: row.draftSessionId,
    chatId: row.chatId,
    branchId: row.branchId,
    agentKind: row.agentKind,
    title: row.title,
    archivedAt: row.archivedAt,
    contextMetrics: parseContextMetrics(row.contextMetricsJson, row.id),
    contextLinks: parseContextLinks(row.contextLinksJson, row.id),
    todo: parseTodo(row.todoJson, row.id),
    lastProviderProfileId: row.lastProviderProfileId,
    lastModel: row.lastModel,
    autoCompact: row.autoCompact === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function mapMessage(row: typeof experienceCopilotMessages.$inferSelect): ExperienceCopilotMessage {
  const attachments = parseStoredAttachments(row.attachmentsJson);
  const promptAttachments = parsePromptAttachments(row.promptAttachmentsJson, row.id);
  return {
    id: brandId<ExperienceCopilotMessageId>(row.id),
    threadId: brandId<ExperienceCopilotThreadId>(row.threadId),
    role: row.role,
    content: row.content,
    toolCallsJson: row.toolCallsJson,
    toolCallId: row.toolCallId,
    reasoning: row.reasoning,
    reasoningDurationMs: row.reasoningDurationMs,
    seq: row.seq,
    createdAt: row.createdAt,
    ...(attachments?.length ? { attachments } : {}),
    ...(promptAttachments.length ? { promptAttachments } : {}),
  };
}

/** Map an event row (SC-1); null — after logger.warn — when payload_json is
 *  malformed, so the caller skips that row (listTimeline never throws on a
 *  corrupted event). A NULL column is not malformed: the event carries a
 *  null payload. */
export function mapEvent(row: typeof agentThreadContextEvents.$inferSelect): AgentThreadContextEvent | null {
  let payload: unknown = null;
  if (row.payloadJson !== null) {
    try {
      payload = JSON.parse(row.payloadJson);
    } catch (err) {
      logger.warn(
        'listTimeline: malformed payload_json on event %s of thread %s skipped (%s)',
        row.id,
        row.threadId,
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
  }
  return {
    id: brandId<AgentThreadContextEventId>(row.id),
    threadId: brandId<ExperienceCopilotThreadId>(row.threadId),
    seq: row.seq,
    kind: row.kind as AgentThreadContextEvent['kind'],
    payload,
    createdAt: row.createdAt,
  };
}
