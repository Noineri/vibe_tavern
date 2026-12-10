import { and, asc, between, count, desc, eq, lt } from 'drizzle-orm';
import type { AppDb } from '../db-connection.js';
import { messages } from '../db-schema.js';
import type { Message } from './message-store-types.js';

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

export function readMessageRows(db: AppDb, branchId: string, range?: { from: number; to: number }): Message[] {
  return db.select().from(messages)
    .where(and(eq(messages.branchId, branchId), range && between(messages.position, range.from, range.to)))
    .orderBy(asc(messages.position)).all().map(mapMessageRow);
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
