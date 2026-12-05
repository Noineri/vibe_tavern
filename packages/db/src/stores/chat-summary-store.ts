import { and, asc, eq, max } from 'drizzle-orm';
import { chatSummaries } from '../db-schema.js';
import type { AppDb } from '../db-connection.js';
import { resolveStoreRuntime, type StoreClock, type StoreIdGenerator } from '../persistence.js';

export interface ChatSummary {
  id: string;
  chatId: string;
  branchId: string;
  label: string;
  content: string;
  summarizedFrom: number;
  summarizedTo: number;
  includeInContext: boolean;
  excludeSummarized: boolean;
  source: 'manual' | 'auto';
  sortOrder: number;
  contentHash: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateChatSummaryData {
  chatId: string;
  branchId: string;
  label?: string;
  content?: string;
  summarizedFrom: number;
  summarizedTo: number;
  includeInContext?: boolean;
  excludeSummarized?: boolean;
  source?: 'manual' | 'auto';
  sortOrder?: number;
}

export interface UpdateChatSummaryData {
  label?: string;
  content?: string;
  summarizedFrom?: number;
  summarizedTo?: number;
  includeInContext?: boolean;
  excludeSummarized?: boolean;
  sortOrder?: number;
}

type ChatSummaryRow = typeof chatSummaries.$inferSelect;
type ChatSummaryInsert = typeof chatSummaries.$inferInsert;

/**
 * SU-6/A (STORAGE_UNIFICATION_PLAN wave 3): the summary's body text lives in
 * chat_summaries.content — this store is its only reader and writer and
 * touches no file. The newline the file-era ContentStore.writeText appended to
 * every summaries/<id>.md now lives IN the column: writes store the text
 * verbatim with a trailing newline appended when missing (withStoredNewline),
 * so the text a user saw before the move is byte-identical after it — the
 * reconcile pass copied the file text verbatim, newline included. A NULL
 * column (a legacy row the pass has not filled) reads as '' — the old
 * missing-file read. contentHash keeps the file-era semantics: sha256 of the
 * UTF-8 bytes of the STORED text, so stamps written before the move stay
 * comparable (the divergence audit reads them until SU-7/SU-8).
 */
export class ChatSummaryStore {
  private readonly db: AppDb;
  private readonly clock: StoreClock;
  private readonly idGen: StoreIdGenerator;

  constructor(db: AppDb, options?: { clock?: StoreClock; idGenerator?: StoreIdGenerator }) {
    this.db = db;
    const runtime = resolveStoreRuntime(options);
    this.clock = runtime.clock;
    this.idGen = runtime.idGenerator;
  }

  async listByChatBranch(chatId: string, branchId: string): Promise<ChatSummary[]> {
    const rows = await this.db
      .select()
      .from(chatSummaries)
      .where(and(eq(chatSummaries.chatId, chatId), eq(chatSummaries.branchId, branchId)))
      .orderBy(asc(chatSummaries.sortOrder), asc(chatSummaries.summarizedFrom), asc(chatSummaries.createdAt))
      .all();
    return rows.map((row) => this.mapRow(row));
  }

  async getById(id: string): Promise<ChatSummary | null> {
    const row = await this.db.select().from(chatSummaries).where(eq(chatSummaries.id, id)).get();
    if (!row) return null;
    return this.mapRow(row);
  }

  async getContent(id: string): Promise<string> {
    const row = await this.db
      .select({ content: chatSummaries.content })
      .from(chatSummaries)
      .where(eq(chatSummaries.id, id))
      .get();
    return row?.content ?? '';
  }

  async create(data: CreateChatSummaryData): Promise<ChatSummary> {
    const id = this.idGen.next('chat_summary');
    const now = this.clock.now();
    const content = withStoredNewline(data.content ?? '');
    const contentHash = hashStoredText(content);

    // SUM-3: new summaries land at the END of the branch's list until
    // manually reordered. sortOrder auto-increments past the current
    // branch max (default 0 on an empty branch) — the old `?? 0` default
    // wedged every new full-range draft between existing entries (ordering
    // is asc(sortOrder), asc(summarizedFrom), asc(createdAt)).
    let sortOrder = data.sortOrder;
    if (sortOrder === undefined) {
      const [maxRow] = await this.db
        .select({ maxSortOrder: max(chatSummaries.sortOrder) })
        .from(chatSummaries)
        .where(and(eq(chatSummaries.chatId, data.chatId), eq(chatSummaries.branchId, data.branchId)))
        .all();
      sortOrder = (maxRow?.maxSortOrder ?? -1) + 1;
    }

    const values: ChatSummaryInsert = {
      id,
      chatId: data.chatId,
      branchId: data.branchId,
      label: data.label ?? '',
      summarizedFrom: normalizeFrom(data.summarizedFrom),
      summarizedTo: normalizeTo(data.summarizedTo),
      includeInContext: (data.includeInContext ?? true) ? 1 : 0,
      excludeSummarized: (data.excludeSummarized ?? true) ? 1 : 0,
      source: data.source ?? 'manual',
      sortOrder,
      contentHash,
      content,
      createdAt: now,
      updatedAt: now,
    };

    const [row] = await this.db.insert(chatSummaries).values(values).returning();
    return this.mapRow(row!);
  }

  async update(id: string, data: UpdateChatSummaryData): Promise<ChatSummary> {
    const values: Partial<ChatSummaryInsert> = { updatedAt: this.clock.now() };
    if (data.label !== undefined) values.label = data.label;
    if (data.summarizedFrom !== undefined) values.summarizedFrom = normalizeFrom(data.summarizedFrom);
    if (data.summarizedTo !== undefined) values.summarizedTo = normalizeTo(data.summarizedTo);
    if (data.includeInContext !== undefined) values.includeInContext = data.includeInContext ? 1 : 0;
    if (data.excludeSummarized !== undefined) values.excludeSummarized = data.excludeSummarized ? 1 : 0;
    if (data.sortOrder !== undefined) values.sortOrder = data.sortOrder;
    if (data.content !== undefined) {
      const content = withStoredNewline(data.content);
      values.content = content;
      values.contentHash = hashStoredText(content);
    }

    const [row] = await this.db.update(chatSummaries).set(values).where(eq(chatSummaries.id, id)).returning();
    if (!row) throw new Error(`Chat summary '${id}' not found after update`);
    return this.mapRow(row);
  }

  async updateContent(id: string, text: string): Promise<void> {
    const content = withStoredNewline(text);
    await this.db
      .update(chatSummaries)
      .set({ content, contentHash: hashStoredText(content), updatedAt: this.clock.now() })
      .where(eq(chatSummaries.id, id))
      .run();
  }

  // SU-6/A: no file delete here — files already on disk stay until SU-8 moves
  // them into backups/pre-unification-<date>/.
  async delete(id: string): Promise<void> {
    await this.db.delete(chatSummaries).where(eq(chatSummaries.id, id)).run();
  }

  async reorder(chatId: string, branchId: string, orderedIds: string[]): Promise<void> {
    const now = this.clock.now();
    // Synchronous callback (ASYNC_TRANSACTION_AUDIT step 6): drizzle-orm +
    // bun:sqlite commits at the end of the callback's synchronous prefix, so an
    // async callback's post-await throw is never rolled back. Keeping this
    // synchronous means a mid-reorder failure rolls the earlier updates back —
    // the prior complete order survives.
    this.db.transaction((tx) => {
      for (const [index, id] of orderedIds.entries()) {
        tx
          .update(chatSummaries)
          .set({ sortOrder: index, updatedAt: now })
          .where(and(eq(chatSummaries.id, id), eq(chatSummaries.chatId, chatId), eq(chatSummaries.branchId, branchId)))
          .run();
      }
    });
  }

  private mapRow(row: ChatSummaryRow): ChatSummary {
    return {
      id: row.id,
      chatId: row.chatId,
      branchId: row.branchId,
      label: row.label,
      content: row.content ?? '',
      summarizedFrom: row.summarizedFrom,
      summarizedTo: row.summarizedTo,
      includeInContext: row.includeInContext === 1,
      excludeSummarized: row.excludeSummarized === 1,
      source: row.source === 'auto' ? 'auto' : 'manual',
      sortOrder: row.sortOrder,
      contentHash: row.contentHash,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}

/**
 * The stored form of a summary's text: verbatim, with the trailing newline the
 * file-era ContentStore.writeText appended when missing. Keeping the rule here
 * byte-identical keeps every read (getContent / ChatSummary.content) identical
 * across the file → column move.
 */
function withStoredNewline(text: string): string {
  return text.endsWith('\n') ? text : `${text}\n`;
}

/** sha256 hex of the UTF-8 bytes of the stored text — the file-era contentHash rule. */
function hashStoredText(text: string): string {
  return new Bun.CryptoHasher('sha256').update(new TextEncoder().encode(text)).digest('hex');
}

function normalizeFrom(value: number): number {
  return Math.max(1, Math.floor(value));
}

function normalizeTo(value: number): number {
  return Math.max(0, Math.floor(value));
}
