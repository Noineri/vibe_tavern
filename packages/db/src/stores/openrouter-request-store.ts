import { normalizeOpenRouterMoney, sumOpenRouterMoney } from '@vibe-tavern/domain';
import { and, eq, gt, gte, inArray, isNull, lt, or } from 'drizzle-orm';
import type { AppDb, DbTransaction } from '../db-connection.js';
import { openRouterRequests } from '../db-schema.js';

export type OpenRouterRequest = typeof openRouterRequests.$inferSelect;
export type OpenRouterDispatch = Pick<OpenRouterRequest, 'requestId' | 'providerProfileId' | 'keyRevision' | 'chatId' | 'branchId' | 'purpose' | 'sentAt' | 'freeAttempt'>;
export type OpenRouterSettlement = Partial<Pick<OpenRouterRequest, 'generationId' | 'provider' | 'serviceTier' | 'endpointTag' | 'cost' | 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'firstResponseAt' | 'pinMismatch' | 'cachePolicy' | 'cacheRequestTtl' | 'cachePrefixIdentity' | 'cacheRouteTag' | 'cacheModel' | 'cacheEventAt'>>;

/** Dispatches are independent of messages and survive trace and branch pruning. */
export class OpenRouterRequestStore {
  constructor(private readonly db: AppDb | DbTransaction) {}

  dispatch(input: OpenRouterDispatch): boolean {
    return this.db.insert(openRouterRequests).values(input).onConflictDoNothing().returning().all().length > 0;
  }

  get(requestId: string): OpenRouterRequest | null {
    return this.db.select().from(openRouterRequests).where(eq(openRouterRequests.requestId, requestId)).get() ?? null;
  }

  /** A generation already attributed to another dispatch is not charged twice. */
  settle(requestId: string, observation: OpenRouterSettlement): boolean {
    return this.db.transaction((tx) => {
      const existing = tx.select().from(openRouterRequests).where(eq(openRouterRequests.requestId, requestId)).get();
      if (!existing) return false;
      if (observation.generationId) {
        const owner = tx.select().from(openRouterRequests).where(eq(openRouterRequests.generationId, observation.generationId)).get();
        if (owner && owner.requestId !== requestId) return false;
      }
      if (existing.generationId && observation.generationId && existing.generationId !== observation.generationId) return false;
      const cost = observation.cost == null ? null : normalizeOpenRouterMoney(observation.cost);
      tx.update(openRouterRequests).set({
        generationId: existing.generationId ?? observation.generationId,
        provider: existing.provider ?? observation.provider,
        serviceTier: existing.serviceTier ?? observation.serviceTier,
        endpointTag: existing.endpointTag ?? observation.endpointTag,
        cost: existing.cost ?? cost,
        inputTokens: existing.inputTokens ?? observation.inputTokens,
        cacheReadTokens: existing.cacheReadTokens ?? observation.cacheReadTokens,
        cacheWriteTokens: existing.cacheWriteTokens ?? observation.cacheWriteTokens,
        cachePolicy: existing.cachePolicy ?? observation.cachePolicy,
        cacheRequestTtl: existing.cacheRequestTtl ?? observation.cacheRequestTtl,
        cachePrefixIdentity: existing.cachePrefixIdentity ?? observation.cachePrefixIdentity,
        cacheRouteTag: existing.cacheRouteTag ?? observation.cacheRouteTag,
        cacheModel: existing.cacheModel ?? observation.cacheModel,
        cacheEventAt: existing.cacheEventAt ?? observation.cacheEventAt,
        firstResponseAt: existing.firstResponseAt ?? observation.firstResponseAt,
        pinMismatch: existing.pinMismatch ?? observation.pinMismatch,
      }).where(eq(openRouterRequests.requestId, requestId)).run();
      return true;
    });
  }

  listByChat(chatId: string): OpenRouterRequest[] {
    return this.db.select().from(openRouterRequests).where(eq(openRouterRequests.chatId, chatId)).all();
  }

  /** One chat and branch's dispatch rows, oldest first — the per-branch walk the
   *  implicit-cache backfill reads (IMPLICIT_CACHE_HIT_WINDOW_REPORT step 3b).
   *  `sentAt` is millisecond ISO text from one store clock, so lexicographic
   *  order is chronological — the same contract as the trace store's createdAt
   *  reads; requestId breaks same-millisecond ties deterministically. Rows of
   *  other branches stay out, and null-branch rows (their branch was deleted)
   *  stay out too: they belong to no surviving branch's request sequence.
   *  `sentAfter` (inclusive ISO cutoff) bounds the read to the caller's
   *  lookback window. */
  listByChatBranch(chatId: string, branchId: string, sentAfter?: string): OpenRouterRequest[] {
    return this.db
      .select()
      .from(openRouterRequests)
      .where(
        and(
          eq(openRouterRequests.chatId, chatId),
          eq(openRouterRequests.branchId, branchId),
          sentAfter === undefined ? undefined : gte(openRouterRequests.sentAt, sentAfter),
        ),
      )
      .orderBy(openRouterRequests.sentAt, openRouterRequests.requestId)
      .all();
  }

  /** Settled and in-flight warm rows of the given credential revisions, across every chat — the
   * key-pooled spend view the automatic warming limits read (owner ruling 2026-12-18). With an
   * observation time, only the rows a reading does not yet reflect come back: a row's own
   * settlement time is the clock for the between-readings window — the moment the provider's
   * answer with its cost arrived — so rows settled at or before the observation already reflect
   * in it and stay out, and a row without a settlement time (an error answer that still carried a
   * cost) has no provable settlement time and counts against every reading, because undercounting
   * risks the owner's money while overcounting costs one deferred automatic warm. */
  listWarmCharges(keyRevisions: readonly string[], unreflectedSinceMs?: number): OpenRouterRequest[] {
    if (keyRevisions.length === 0) return [];
    return this.db.select().from(openRouterRequests)
      .where(and(eq(openRouterRequests.purpose, 'warm'), inArray(openRouterRequests.keyRevision, [...keyRevisions]),
        unreflectedSinceMs === undefined ? undefined
          : or(isNull(openRouterRequests.firstResponseAt), gt(openRouterRequests.firstResponseAt, unreflectedSinceMs)))).all();
  }

  chatTotal(chatId: string): { knownCost: string; unknownCount: number } {
    const rows = this.listByChat(chatId);
    return { knownCost: sumOpenRouterMoney(rows.flatMap((row) => row.cost === null ? [] : [row.cost])), unknownCount: rows.filter((row) => row.cost === null).length };
  }

  countFreeAttempts(providerProfileId: string, keyRevision: string, utcDay: string): number {
    const start = `${utcDay}T00:00:00.000Z`;
    const next = new Date(Date.parse(start) + 86400000).toISOString();
    return this.db.select().from(openRouterRequests).where(and(eq(openRouterRequests.providerProfileId, providerProfileId), eq(openRouterRequests.keyRevision, keyRevision), eq(openRouterRequests.freeAttempt, true), gte(openRouterRequests.sentAt, utcDay), lt(openRouterRequests.sentAt, next))).all().length;
  }
}
