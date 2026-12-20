import { and, asc, between, count, desc, eq, isNotNull, lt, ne, sql } from 'drizzle-orm';
import type { AppDb } from '../db-connection.js';
import { messages, messageVariants } from '../db-schema.js';
import type { Message, MessageVariant } from './message-store-types.js';

export function mapMessageRow(row: typeof messages.$inferSelect): Message {
  return {
    id: row.id,
    chatId: row.chatId,
    branchId: row.branchId,
    role: row.role,
    authorType: row.authorType,
    position: row.position,
    content: row.content,
    state: row.state,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    attachmentsJson: row.attachmentsJson,
    toolCalls: row.toolCallsJson ? JSON.parse(row.toolCallsJson) : null,
    toolCallId: row.toolCallId,
  };
}

export function mapRowVariant(row: typeof messageVariants.$inferSelect): MessageVariant {
  return {
    id: row.id,
    messageId: row.messageId,
    variantIndex: row.variantIndex,
    content: row.content,
    isSelected: row.isSelected === 1,
    finishReason: row.finishReason,
    reasoning: row.reasoning,
    reasoningDurationMs: row.reasoningDurationMs,
    modelId: row.modelId,
    presetName: row.presetName,
    coauthorModuleId: row.coauthorModuleId,
    coauthorSkillId: row.coauthorSkillId,
    toolCalls: row.toolCallsJson ? JSON.parse(row.toolCallsJson) : null,
    toolCallId: row.toolCallId,
    sceneTracker: row.sceneTrackerJson ? JSON.parse(row.sceneTrackerJson) : null,
    ttsAnnotation: row.ttsAnnotation ?? null,
    attachmentsJson: row.attachmentsJson ?? null,
    createdAt: row.createdAt,
  };
}

/** Whether any message of the branch, or any variant of one, carries a non-empty
 *  attachment list (owner ruling 2026-12-18): the manual warm's early availability
 *  read answers with LIMIT-1 probes over the stored JSON columns — no rows
 *  materialized, no prompt assembly. Stored shape is `parseStoredAttachments`' JSON
 *  array, so null/empty means none; any other non-empty value counts — withholding
 *  an action is the safe side, and the preparation keeps its own assembled guard. */
export function branchHasAttachments(db: AppDb, branchId: string): boolean {
  const branch = eq(messages.branchId, branchId);
  const onMessage = and(branch, isNotNull(messages.attachmentsJson), ne(messages.attachmentsJson, ''), ne(messages.attachmentsJson, '[]'));
  if (db.select({ flag: sql`1` }).from(messages).where(onMessage).limit(1).get() !== undefined) return true;
  const onVariant = and(branch, isNotNull(messageVariants.attachmentsJson), ne(messageVariants.attachmentsJson, ''), ne(messageVariants.attachmentsJson, '[]'));
  return db.select({ flag: sql`1` }).from(messageVariants)
    .innerJoin(messages, eq(messageVariants.messageId, messages.id))
    .where(onVariant).limit(1).get() !== undefined;
}

export function readMessageRows(db: AppDb, branchId: string, range?: { from: number; to: number }): Message[] {
  return db.select().from(messages)
    .where(and(eq(messages.branchId, branchId), range && between(messages.position, range.from, range.to)))
    .orderBy(asc(messages.position)).all().map(mapMessageRow);
}

/** The branch's history-stamp rows: exactly the three columns the warm binding's stamp hashes
 *  (branchHistoryStamp — the id, position and update time of every message row; owner ruling
 *  2026-12-18) and nothing else — no content, no variants. The supervisor's acceptance (2026-12-18
 *  batch report) put the manual binding's and the automatic lanes' capture-time stamps on this
 *  read, so a readiness read never loads message bodies. Ordered by position, as the full row read
 *  it replaces was. */
export function readBranchHistoryStamps(db: AppDb, branchId: string): Array<Pick<Message, "id" | "position" | "updatedAt">> {
  return db.select({ id: messages.id, position: messages.position, updatedAt: messages.updatedAt })
    .from(messages).where(eq(messages.branchId, branchId)).orderBy(asc(messages.position)).all();
}

/** Range bodies plus the whole-branch clock and idle anchor, without reading
 * excluded text. Positions in this store are zero-based and inclusive. */
export function readSummaryHistory(db: AppDb, branchId: string, from: number, to: number) {
  const branch = eq(messages.branchId, branchId);
  const total = db.select({ count: count() }).from(messages).where(branch).get();
  const last = db.select({ position: messages.position }).from(messages).where(branch)
    .orderBy(desc(messages.position)).limit(1).get();
  const priorUser = last && db.select({ createdAt: messages.createdAt }).from(messages)
    .where(and(branch, eq(messages.role, 'user'), lt(messages.position, last.position)))
    .orderBy(desc(messages.position)).limit(1).get();

  return {
    messages: readMessageRows(db, branchId, { from, to }),
    turnCount: total?.count ?? 0,
    priorUserCreatedAt: priorUser?.createdAt ?? null,
  };
}
