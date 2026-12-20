import { and, desc, eq, inArray } from 'drizzle-orm';
import { sceneBackfillRuns } from '../db-schema.js';
import type { AppDb, DbTransaction } from '../db-connection.js';
import type { StoreClock, StoreIdGenerator } from '../persistence.js';
import type { SceneBackfillMode, SceneBackfillRunStatus } from '@vibe-tavern/domain';
import type { SceneBackfillRun } from './message-store-types.js';

// ─── Scene backfill runs (durable job state) ──────────────────────────────
// Tracks the backfill JOB only; never authoritative for Scene data. The run
// row lets Wave 7 resume/retry/report progress across reload and restart.
//
// Extracted from MessageStore (file-size ratchet): the methods, signatures and
// comments moved verbatim, sharing the owner store's clock and id generator so
// every run row timestamps from the same store runtime. MessageStore keeps
// delegating facade methods, so consumers stay on stores.messages.*.
export class SceneBackfillRunStore {
  constructor(private readonly db: AppDb | DbTransaction, private readonly clock: StoreClock, private readonly idGen: StoreIdGenerator) {}

  async createSceneBackfillRun(input: {
    chatId: string;
    mode?: SceneBackfillMode;
    manifestJson: string;
    totalItems: number;
  }): Promise<SceneBackfillRun> {
    const id = this.idGen.next('sbr');
    const now = this.clock.now();
    await this.db.insert(sceneBackfillRuns).values({
      id,
      chatId: input.chatId,
      mode: input.mode ?? 'fill-missing',
      status: 'pending',
      manifestJson: input.manifestJson,
      totalItems: input.totalItems,
      cursor: 0,
      errorsJson: '[]',
      cancelRequested: 0,
      summaryJson: null,
      createdAt: now,
      updatedAt: now,
    }).run();
    const row = await this.db.select().from(sceneBackfillRuns)
      .where(eq(sceneBackfillRuns.id, id)).get();
    return this.mapRowBackfillRun(row!);
  }

  async getSceneBackfillRun(id: string): Promise<SceneBackfillRun | null> {
    const row = await this.db.select().from(sceneBackfillRuns)
      .where(eq(sceneBackfillRuns.id, id)).get();
    return row ? this.mapRowBackfillRun(row) : null;
  }

  /** The chat's most recent non-terminal (pending/running) backfill run, or null
   *  (SCN-14). Start uses this to reattach to an in-flight run instead of
   *  starting a duplicate; status uses it for reload reattachment. A run that
   *  crashed mid-flight is still 'running' here — the service detects stale
   *  'running' (no in-memory handle) and resumes it. */
  async getActiveSceneBackfillRun(chatId: string): Promise<SceneBackfillRun | null> {
    const row = await this.db.select().from(sceneBackfillRuns)
      .where(and(
        eq(sceneBackfillRuns.chatId, chatId),
        inArray(sceneBackfillRuns.status, ['pending', 'running']),
      ))
      .orderBy(desc(sceneBackfillRuns.createdAt))
      .limit(1).get();
    return row ? this.mapRowBackfillRun(row) : null;
  }

  async updateSceneBackfillRun(id: string, patch: {
    status?: SceneBackfillRunStatus;
    cursor?: number;
    errorsJson?: string;
    cancelRequested?: boolean;
    summaryJson?: string | null;
  }): Promise<void> {
    const update: Record<string, unknown> = { updatedAt: this.clock.now() };
    if (patch.status !== undefined) update.status = patch.status;
    if (patch.cursor !== undefined) update.cursor = patch.cursor;
    if (patch.errorsJson !== undefined) update.errorsJson = patch.errorsJson;
    if (patch.cancelRequested !== undefined) update.cancelRequested = patch.cancelRequested ? 1 : 0;
    if (patch.summaryJson !== undefined) update.summaryJson = patch.summaryJson;
    await this.db.update(sceneBackfillRuns).set(update)
      .where(eq(sceneBackfillRuns.id, id)).run();
  }

  private mapRowBackfillRun(row: typeof sceneBackfillRuns.$inferSelect): SceneBackfillRun {
    return {
      id: row.id,
      chatId: row.chatId,
      mode: row.mode,
      status: row.status,
      manifestJson: row.manifestJson,
      totalItems: row.totalItems,
      cursor: row.cursor,
      errorsJson: row.errorsJson,
      cancelRequested: row.cancelRequested === 1,
      summaryJson: row.summaryJson,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
