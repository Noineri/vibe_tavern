import { eq, and, desc, gte, inArray, lt, sql } from 'drizzle-orm';
import { promptTraces, promptTraceChunks, promptTraceChunkRefs } from '../db-schema.js';
import type { ActivatedLoreDetail, OverflowedLorebook, ProviderResponseTrace } from '@vibe-tavern/domain';
import type { AppDb } from '../db-connection.js';
import { resolveStoreRuntime, type StoreClock, type StoreIdGenerator } from '../persistence.js';
import { deflateTraceValue, inflateTraceValue, collectMarkerIds, type TraceChunk } from '../trace-chunking.js';
import { compressTraceText, decodeTraceText } from '../trace-storage-codec.js';
import { isTraceStorageConversionRunning } from '../trace-storage-converter.js';

// ─── Return type ──────────────────────────────────────────────────────────────

/**
 * Store-level PromptTrace — domain PromptTrace projected from a DB row.
 * JSON columns are parsed into structured types.
 */
export interface PromptTrace {
  id: string;
  chatId: string;
  branchId: string;
  messageId: string;
  /** SC-23b: the swipe (message_variants row) this trace produced. Null =
   *  unknown producer (greeting traces, unresolved legacy traces, deleted
   *  variant — see the schema column comment). */
  variantId: string | null;
  model: string;
  presetName: string;
  assembledLayers: unknown[];
  tokenAccounting: Record<string, number>;
  finalPayload: Record<string, unknown>;
  activatedLoreEntries: string[];
  activatedLoreDetail: ActivatedLoreDetail[];
  overflowedLorebooks?: OverflowedLorebook[];
  retrievedMemories: Array<Record<string, unknown>>;
  scriptInjections: Array<Record<string, unknown>>;
  latencyMs: number;
  createdAt: string;
  prefill?: string | null;
  compactionSummary?: string | null;
  sentConfig?: {
    systemRole: string | undefined;
    samplerConfig: Record<string, unknown>;
    messageCount: number;
    visionDescriptions?: Array<{
      attachmentId: string;
      name: string;
      type: "image" | "video" | "audio";
      description: string;
      }>
  } | null;
  providerResponse?: ProviderResponseTrace | null;
}

// ─── Input type ───────────────────────────────────────────────────────────────

export interface SaveTraceData {
  chatId: string;
  branchId: string;
  messageId: string;
  /** SC-23b: the swipe this trace produced — the selected variant of the
   *  appended reply, or the newly added swipe variant. Null/undefined = the
   *  producing swipe is unknown (greeting traces). */
  variantId?: string | null;
  model: string;
  presetName: string;
  assembledLayers: unknown[];
  tokenAccounting: Record<string, number>;
  finalPayload?: Record<string, unknown>;
  activatedLoreEntries: string[];
  activatedLoreDetail: ActivatedLoreDetail[];
  overflowedLorebooks?: OverflowedLorebook[];
  retrievedMemories: Array<Record<string, unknown>>;
  scriptInjections: Array<Record<string, unknown>>;
  latencyMs: number;
  prefill?: string | null;
  compactionSummary?: string | null;
  sentConfig?: {
    systemRole: string | undefined;
    samplerConfig: Record<string, unknown>;
    messageCount: number;
    visionDescriptions?: Array<{
      attachmentId: string;
      name: string;
      type: "image" | "video" | "audio";
      description: string;
      }>
  } | null;
  providerResponse?: ProviderResponseTrace | null;
}

// ─── Cleanup estimate ─────────────────────────────────────────────────────────

/**
 * The compressed-byte accounting behind the trace cleanup's freed-space
 * preview (DATA_BACKUP_RESTORE_PLAN wave 6). Every number is ACTUAL stored
 * bytes — compressed payloads as stored, chunk `byte_size` — never inflated
 * text lengths. Per-row header/page overhead is excluded by design: VACUUM's
 * release is page-rounded, and this estimate is the honest byte sum the
 * user-facing numbers are built from, not a page-exact forecast.
 */
export interface TraceCleanupByteEstimate {
  /** The dying traces' own rows: every stored column's byte content (the
   *  payload columns are compressed skeletons — measured as stored). */
  traceRowBytes: number;
  /** The dying traces' `prompt_trace_chunk_refs` rows' stored bytes. */
  traceRefBytes: number;
  /** `byte_size` sum of the chunks ONLY the dying traces still reference —
   *  exactly what `reclaimChunksForTraces` frees when it runs now. Chunks
   *  with a surviving owner (or an orphan ref from an interrupted earlier
   *  reclaim) are excluded, mirroring the reclaim's own guard. */
  reclaimableChunkBytes: number;
  /** True while trace-storage v2 is repairing legacy refs: reclamation (and
   *  these chunk bytes) is DEFERRED to that pass — the caller must not claim
   *  them as freed by the cleanup itself. Same marker the reclaim checks. */
  chunkReclaimDeferred: boolean;
}

/**
 * What one scoped reclamation actually did (OF-2, owner decision 2026-12-13)
 * — the honest answer behind the trace cleanup's freed-space report: the
 * bytes ACTUALLY freed, never the bytes the run planned to free.
 */
export interface ChunkReclaimOutcome {
  /** Stored `byte_size` sum of the chunks actually deleted this run. */
  freedChunkBytes: number;
  /** Whether every ref row of the dying traces was removed. False (a failed
   *  refs phase, or the conversion's deferred no-op) tells the caller NOT to
   *  claim the dying refs' measured bytes — the boot sweep or the conversion
   *  pass reclaims the remainder later. */
  refsRemoved: boolean;
  /** True when any part of the reclamation failed — the caller must not
   *  report the un-freed remainder as freed. The conversion's deferred
   *  no-op is a deferral, never a failure: `failed` stays false there. */
  failed: boolean;
}

// ─── Store ────────────────────────────────────────────────────────────────────

/**
 * Prompt-trace CRUD.
 *
 * Extracted from ChatStore (CHAT_STORE_SPLIT_PLAN.md, Wave B, 2026-06-20).
 * Method bodies, signatures, and return types are preserved verbatim — this
 * is a move, not a rewrite. Consumers reach this via `stores.traces.*`
 * through the StoreContainer facade.
 */
export class PromptTraceStore {
  private readonly db: AppDb;
  private readonly clock: StoreClock;
  private readonly idGen: StoreIdGenerator;

  constructor(db: AppDb, options?: { clock?: StoreClock; idGenerator?: StoreIdGenerator }) {
    this.db = db;
    const runtime = resolveStoreRuntime(options);
    this.clock = runtime.clock;
    this.idGen = runtime.idGenerator;
  }

  // ─── Prompt traces ────────────────────────────────────────────────────────

  async saveTrace(data: SaveTraceData): Promise<PromptTrace> {
    const id = this.idGen.next('trace');
    const now = this.clock.now();

    // v2: ordered content-defined blocks plus compressed skeletons. Chunk ids
    // hash plaintext, so existing v1 chunks can still satisfy a shared block.
    const layers = deflateTraceValue(data.assembledLayers, 2);
    const final = deflateTraceValue(data.finalPayload ?? {}, 2);
    const response = data.providerResponse ? deflateTraceValue(data.providerResponse, 2) : null;
    const chunks = dedupeChunks([layers, final, ...(response ? [response] : [])]);
    const refPairs: Array<{ traceId: string; chunkId: string }> = [];
    for (const deflated of [layers, final, ...(response ? [response] : [])]) {
      for (const chunk of deflated.chunks) refPairs.push({ traceId: id, chunkId: chunk.id });
    }

    this.db.transaction((tx) => {
      if (chunks.length > 0) {
        tx.insert(promptTraceChunks)
          .values(chunks.map((chunk) => {
            const content = compressTraceText(chunk.content);
            return { id: chunk.id, byteSize: content.byteLength, content };
          }))
          .onConflictDoNothing()
          .run();
      }
      if (refPairs.length > 0) {
        tx.insert(promptTraceChunkRefs)
          .values(refPairs)
          .onConflictDoNothing()
          .run();
      }
      tx.insert(promptTraces)
        .values({
          id,
          chatId: data.chatId,
          branchId: data.branchId,
          messageId: data.messageId,
          variantId: data.variantId ?? null,
          model: data.model,
          presetName: data.presetName,
          assembledLayersJson: compressTraceText(JSON.stringify(layers.skeleton)),
          tokenAccountingJson: JSON.stringify(data.tokenAccounting),
          finalPayloadJson: compressTraceText(JSON.stringify(final.skeleton)),
          activatedLoreEntriesJson: JSON.stringify(data.activatedLoreEntries),
          activatedLoreDetailJson: JSON.stringify(data.activatedLoreDetail ?? []),
          overflowedLorebooksJson: JSON.stringify(data.overflowedLorebooks ?? []),
          retrievedMemoriesJson: JSON.stringify(data.retrievedMemories),
          scriptInjectionsJson: JSON.stringify(data.scriptInjections),
          prefill: data.prefill ?? null,
          compactionSummary: data.compactionSummary ?? null,
          sentConfigJson: data.sentConfig ? JSON.stringify(data.sentConfig) : null,
          providerResponseJson: response ? compressTraceText(JSON.stringify(response.skeleton)) : null,
          latencyMs: data.latencyMs,
          createdAt: now,
        })
        .run();
    });

    const row = await this.db
      .select()
      .from(promptTraces)
      .where(eq(promptTraces.id, id))
      .get();
    return this.mapRowTrace(row!, await this.hydrateChunkMap([row!]));
  }

  async getTrace(id: string): Promise<PromptTrace | null> {
    const row = await this.db
      .select()
      .from(promptTraces)
      .where(eq(promptTraces.id, id))
      .get();
    if (!row) return null;
    return this.mapRowTrace(row, await this.hydrateChunkMap([row]));
  }

  async getTracesByChat(chatId: string, branchId?: string, messageId?: string, limit?: number): Promise<PromptTrace[]> {
    const conditions = [eq(promptTraces.chatId, chatId)];
    if (branchId) conditions.push(eq(promptTraces.branchId, branchId));
    if (messageId) conditions.push(eq(promptTraces.messageId, messageId));

    const query = this.db
      .select()
      .from(promptTraces)
      .where(and(...conditions))
      // Secondary sort on id (monotonic per-prefix via IncrementingStoreIdGenerator)
      // so traces sharing the same createdAt millisecond have a deterministic
      // order: the most-recently-inserted id surfaces first. Without this,
      // three traces saved in quick succession can tie on createdAt and return
      // in arbitrary order (flaky `list-prompt-traces` test).
      .orderBy(desc(promptTraces.createdAt), desc(promptTraces.id));
    // LC-1: callers needing only the newest N rows push the limit into SQL —
    // loading the whole branch to slice in JS was the D1 cost
    // (LONG_CHAT_PERFORMANCE_REPORT). Same row set: the order above makes
    // `slice(0, n)` ≡ `LIMIT n`.
    const rows = limit === undefined
      ? await query.all()
      : await query.limit(limit).all();
    const chunkMap = await this.hydrateChunkMap(rows);
    return rows.map((row) => this.mapRowTrace(row, chunkMap));
  }

  /** LC-1: the NEWEST trace of a chat + branch — one row in SQL (LIMIT 1),
   *  not `getTracesByChat` + slice (which loaded and inflated EVERY trace of
   *  the branch to return one). Same newest-first order + id tie-break as
   *  `getTracesByChat`, so the returned row is exactly
   *  `getTracesByChat(chatId, branchId)[0]`; chunks are hydrated for that row
   *  only. Backs `MessageResponse.promptTrace` (buildMessageResponse); the
   *  full history stays lazy (GET /api/chats/:chatId/traces →
   *  apps/web/src/stores/trace-history-store.ts). */
  async getLatestTraceByChat(chatId: string, branchId: string): Promise<PromptTrace | null> {
    const row = await this.db
      .select()
      .from(promptTraces)
      .where(
        and(
          eq(promptTraces.chatId, chatId),
          eq(promptTraces.branchId, branchId),
        ),
      )
      .orderBy(desc(promptTraces.createdAt), desc(promptTraces.id))
      .limit(1)
      .get();
    if (!row) return null;
    return this.mapRowTrace(row, await this.hydrateChunkMap([row]));
  }

  /**
   * Lean trace listing for the boot backfills (IMPLICIT_CACHE_HIT_WINDOW_
   * REPORT step 3b): the identity/timing columns plus the DECODED
   * provider-response column — no payload columns, no chunk hydration.
   * Strings the chunker moved into `prompt_trace_chunks` stay encoded as
   * markers in the returned skeleton, so a boot pass can read every trace's
   * response id without inflating full payloads; only traces that pass the
   * caller's cheap gates are then loaded whole via `getTrace`. Oldest-first
   * with the same id tie-break as the reads above (same-millisecond
   * createdAt ties), so the order is chronological and deterministic;
   * `createdAfter` (inclusive ISO cutoff) bounds the read to the caller's
   * lookback window — the (chat_id, branch_id, created_at) index serves it.
   * The provider-response value is the stored JSON as parsed — shape-checked
   * by the caller, typed `unknown` because the skeleton may hold chunk
   * markers where the full value holds strings.
   */
  async listTraceResponseMeta(chatId: string, branchId: string, createdAfter?: string): Promise<Array<{
    id: string;
    chatId: string;
    branchId: string;
    model: string;
    createdAt: string;
    latencyMs: number;
    providerResponse: unknown;
  }>> {
    const conditions = [eq(promptTraces.chatId, chatId), eq(promptTraces.branchId, branchId)];
    if (createdAfter !== undefined) conditions.push(gte(promptTraces.createdAt, createdAfter));
    const rows = await this.db
      .select({
        id: promptTraces.id,
        chatId: promptTraces.chatId,
        branchId: promptTraces.branchId,
        model: promptTraces.model,
        createdAt: promptTraces.createdAt,
        latencyMs: promptTraces.latencyMs,
        providerResponseJson: promptTraces.providerResponseJson,
      })
      .from(promptTraces)
      .where(and(...conditions))
      .orderBy(promptTraces.createdAt, promptTraces.id)
      .all();
    return rows.map((row) => ({
      id: row.id,
      chatId: row.chatId,
      branchId: row.branchId,
      model: row.model,
      createdAt: row.createdAt,
      latencyMs: row.latencyMs,
      providerResponse: row.providerResponseJson ? JSON.parse(decodeTraceText(row.providerResponseJson)) : null,
    }));
  }

  /** SC-23e: the trace that PRODUCED one swipe — the newest row whose
   *  `variantId` link matches in this chat + branch (rows that predate
   *  SC-23b carry NULL and never match). Newest-first with the same id
   *  tie-break as `getTracesByChat`, so a re-swiped variant resolves to the
   *  most recent send that produced it. */
  async getTraceByVariant(chatId: string, branchId: string, variantId: string): Promise<PromptTrace | null> {
    const row = await this.db
      .select()
      .from(promptTraces)
      .where(
        and(
          eq(promptTraces.chatId, chatId),
          eq(promptTraces.branchId, branchId),
          eq(promptTraces.variantId, variantId),
        ),
      )
      .orderBy(desc(promptTraces.createdAt), desc(promptTraces.id))
      .get();
    if (!row) return null;
    return this.mapRowTrace(row, await this.hydrateChunkMap([row]));
  }

  /** Trace ids matching a deletion scope — captured BEFORE the delete, because
   *  the rows are then removed by FK cascades (message/branch/chat deletion)
   *  and their ids are gone. Same condition shape as getTracesByChat, but ids
   *  only: no hydration, no payload reads. The runtime feeds the result to
   *  reclaimChunksForTraces after the delete commits. */
  async listTraceIds(filter: { chatId: string; branchId?: string; messageId?: string }): Promise<string[]> {
    const conditions = [eq(promptTraces.chatId, filter.chatId)];
    if (filter.branchId) conditions.push(eq(promptTraces.branchId, filter.branchId));
    if (filter.messageId) conditions.push(eq(promptTraces.messageId, filter.messageId));
    const rows = await this.db
      .select({ id: promptTraces.id })
      .from(promptTraces)
      .where(and(...conditions))
      .all();
    return rows.map((row) => row.id);
  }

  /** Retention listing — EVERY trace's id (BR-9's "delete all" scope). The
   *  chat-scoped {@link listTraceIds} above cannot express this: it requires
   *  a chatId because its callers capture ids for FK-cascade reclamation,
   *  while the retention scopes address traces across all chats. Ids only:
   *  no hydration, no payload reads. */
  async listAllTraceIds(): Promise<string[]> {
    const rows = await this.db.select({ id: promptTraces.id }).from(promptTraces).all();
    return rows.map((row) => row.id);
  }

  /** Retention listing — traces created STRICTLY before the cutoff instant
   *  (BR-9's "older than N days" scope; the caller computes the ISO cutoff).
   *  `created_at` holds the store clock's ISO-8601 UTC strings
   *  (SystemStoreClock → toISOString), so lexicographic comparison is
   *  chronological and the cutoff compares as strictly-before. */
  async listTraceIdsBefore(cutoff: string): Promise<string[]> {
    const rows = await this.db
      .select({ id: promptTraces.id })
      .from(promptTraces)
      .where(lt(promptTraces.createdAt, cutoff))
      .all();
    return rows.map((row) => row.id);
  }

  /** The retention delete (BR-9): removes exactly the given trace ROWS.
   *  Traces are leaf rows — their outgoing FKs point at chats/branches/
   *  messages, nothing references a trace by FK — so a direct delete by id
   *  is cascade-safe. Refs and chunk reclamation are NOT part of this
   *  method: the runtime's documented order is capture (the listings above)
   *  → delete → reclaimChunksForTraces(ids) → VACUUM, keeping the delete
   *  itself as small and observable as the FK-cascade deletes it mirrors.
   *  Batched IN clauses (SQLite variable limits), one transaction. */
  async deleteTracesByIds(traceIds: readonly string[]): Promise<void> {
    if (traceIds.length === 0) return;
    this.db.transaction((tx) => {
      const BATCH = 500; // keep IN clauses inside SQLite variable limits
      for (let i = 0; i < traceIds.length; i += BATCH) {
        tx.delete(promptTraces)
          .where(inArray(promptTraces.id, traceIds.slice(i, i + BATCH)))
          .run();
      }
    });
  }

  /** The freed-space accounting for a cleanup scope (see
   *  {@link TraceCleanupByteEstimate} for the four numbers' contracts).
   *  Measured BEFORE any deletion — the dry-run preview and the real run
   *  call it on the same captured id set, which is what makes the preview
   *  equal the run's reported bytes. Ids stage into a TEMP table so the
   *  three measurements are plain SQL joins (no per-batch IN re-scans); the
   *  whole estimate is synchronous between CREATE and DROP — the
   *  single-threaded server cannot interleave another statement into the
   *  window — and the table is dropped on every path. */
  async estimateCleanupBytes(traceIds: readonly string[]): Promise<TraceCleanupByteEstimate> {
    const chunkReclaimDeferred = isTraceStorageConversionRunning(this.db);
    if (traceIds.length === 0) {
      return { traceRowBytes: 0, traceRefBytes: 0, reclaimableChunkBytes: 0, chunkReclaimDeferred };
    }
    const client = this.db.$client;
    client.exec('CREATE TEMP TABLE IF NOT EXISTS temp.trace_cleanup_ids (id TEXT PRIMARY KEY)');
    try {
      client.exec('DELETE FROM temp.trace_cleanup_ids');
      const insertId = client.query('INSERT INTO temp.trace_cleanup_ids(id) VALUES (?)');
      for (const id of traceIds) insertId.run(id);
      // Row bytes: every stored column of the dying rows. `length(CAST(x AS
      // BLOB))` is the byte length whatever the column's stored class — the
      // compressed skeletons count as the bytes they occupy.
      const rowBytes = client
        .query<{ bytes: number }, []>(
          `SELECT COALESCE(SUM(
            length(CAST(p.assembled_layers_json AS BLOB))
            + length(CAST(p.final_payload_json AS BLOB))
            + COALESCE(length(CAST(p.provider_response_json AS BLOB)), 0)
            + length(CAST(p.token_accounting_json AS BLOB))
            + length(CAST(p.activated_lore_entries_json AS BLOB))
            + COALESCE(length(CAST(p.activated_lore_detail_json AS BLOB)), 0)
            + length(CAST(p.overflowed_lorebooks_json AS BLOB))
            + length(CAST(p.retrieved_memories_json AS BLOB))
            + length(CAST(p.script_injections_json AS BLOB))
            + COALESCE(length(CAST(p.prefill AS BLOB)), 0)
            + COALESCE(length(CAST(p.compaction_summary AS BLOB)), 0)
            + COALESCE(length(CAST(p.sent_config_json AS BLOB)), 0)
            + length(CAST(p.id AS BLOB))
            + length(CAST(p.chat_id AS BLOB))
            + length(CAST(p.branch_id AS BLOB))
            + length(CAST(p.message_id AS BLOB))
            + COALESCE(length(CAST(p.variant_id AS BLOB)), 0)
            + length(CAST(p.model AS BLOB))
            + length(CAST(p.preset_name AS BLOB))
            + length(CAST(p.created_at AS BLOB))
          ), 0) AS bytes
          FROM prompt_traces p JOIN temp.trace_cleanup_ids c ON c.id = p.id`,
        )
        .get()!.bytes;
      const refBytes = client
        .query<{ bytes: number }, []>(
          `SELECT COALESCE(SUM(length(CAST(r.trace_id AS BLOB)) + length(CAST(r.chunk_id AS BLOB))), 0) AS bytes
          FROM prompt_trace_chunk_refs r JOIN temp.trace_cleanup_ids c ON c.id = r.trace_id`,
        )
        .get()!.bytes;
      // Chunk bytes, mirroring reclaimChunksForTraces' guard WITHOUT its
      // mutation: a candidate (referenced by a dying trace) counts only when
      // no ref from OUTSIDE the dying set remains. Orphan refs left by an
      // interrupted earlier reclaim block the same way the reclaim's own
      // NOT EXISTS blocks, so the estimate never promises more than the
      // reclaim will free.
      const chunkBytes = client
        .query<{ bytes: number }, []>(
          `SELECT COALESCE(SUM(ch.byte_size), 0) AS bytes
          FROM prompt_trace_chunks ch
          WHERE EXISTS (
            SELECT 1 FROM prompt_trace_chunk_refs r JOIN temp.trace_cleanup_ids c ON c.id = r.trace_id
            WHERE r.chunk_id = ch.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM prompt_trace_chunk_refs r2
            WHERE r2.chunk_id = ch.id
            AND r2.trace_id NOT IN (SELECT id FROM temp.trace_cleanup_ids)
          )`,
        )
        .get()!.bytes;
      return { traceRowBytes: Number(rowBytes), traceRefBytes: Number(refBytes), reclaimableChunkBytes: Number(chunkBytes), chunkReclaimDeferred };
    } finally {
      client.exec('DROP TABLE IF EXISTS temp.trace_cleanup_ids');
    }
  }

  // ─── Chunk maintenance ────────────────────────────────────────────────

  /**
   * Scoped chunk reclamation for one deletion (LONG_CHAT_PERFORMANCE_REPORT
   * step 8). Given the ids of the traces that JUST died (captured before the
   * delete via listTraceIds — the trace rows themselves were removed by FK
   * cascades inside it), delete exactly those traces' refs (PK left prefix)
   * and reclaim a candidate chunk only when NO surviving ref points at it
   * (per-candidate NOT EXISTS on idx_prompt_trace_chunk_refs_chunk). Chunks
   * are content-addressed and shared across traces/branches — the guard is
   * what keeps a surviving branch's shared chunks alive.
   *
   * Replaces the per-request global sweepOrphanedChunks anti-join, which
   * scanned the ENTIRE refs/chunks tables synchronously on the event loop
   * and froze the whole server on multi-GB DBs; the global pass survives as
   * best-effort boot-time maintenance (server-runtime.ts).
   *
   * Best-effort by design: a failure is logged and NEVER breaks the
   * user-visible delete that already committed (same contract as the sweep).
   * OF-2 (owner 2026-12-13) makes the answer honest: the chunk phase runs in
   * PER-BATCH transactions so one failing batch no longer rolls back the
   * bytes other batches really freed, and the returned outcome carries the
   * byte_size sum of the chunks ACTUALLY deleted plus the failure mark —
   * the caller prices the cleanup's answer from it, never from the preview's
   * plan. A failed batch's leftover chunks keep no refs (phase 1 already
   * removed them) — true orphans the boot sweep reclaims at the next start.
   */
  async reclaimChunksForTraces(traceIds: readonly string[]): Promise<ChunkReclaimOutcome> {
    if (traceIds.length === 0) return { freedChunkBytes: 0, refsRemoved: false, failed: false };
    const outcome: ChunkReclaimOutcome = { freedChunkBytes: 0, refsRemoved: false, failed: false };
    try {
      // Historical fork refs may be incomplete until the converter repairs
      // EVERY skeleton. The converter also reclaims refs for deleted traces.
      // The deferred no-op is a deferral, not a failure (see ChunkReclaimOutcome).
      if (isTraceStorageConversionRunning(this.db)) return { freedChunkBytes: 0, refsRemoved: false, failed: false };
      // Phase 1 — refs: candidates collected BEFORE their refs are deleted,
      // one transaction for the whole phase as before — a failure here leaves
      // refs and chunks untouched, and the outcome claims neither.
      const candidates = new Set<string>();
      const BATCH = 500; // keep IN clauses inside SQLite variable limits
      this.db.transaction((tx) => {
        for (let i = 0; i < traceIds.length; i += BATCH) {
          const idBatch = traceIds.slice(i, i + BATCH);
          const refRows = tx
            .select({ chunkId: promptTraceChunkRefs.chunkId })
            .from(promptTraceChunkRefs)
            .where(inArray(promptTraceChunkRefs.traceId, idBatch))
            .all();
          for (const row of refRows) candidates.add(row.chunkId);
          tx.delete(promptTraceChunkRefs)
            .where(inArray(promptTraceChunkRefs.traceId, idBatch))
            .run();
        }
      });
      outcome.refsRemoved = true;
      // Phase 2 — chunks, per-batch transactions. The freeable set and its
      // byte sum are read synchronously before each batch's delete; the
      // single-threaded server cannot interleave another statement into the
      // window (the estimateCleanupBytes precedent), so the outcome's sum is
      // exactly the rows the DELETE removed.
      const chunkList = [...candidates];
      for (let i = 0; i < chunkList.length; i += BATCH) {
        const chunkBatch = chunkList.slice(i, i + BATCH);
        try {
          const placeholders = chunkBatch.map(() => "?").join(", ");
          const freeable = this.db.$client
            .query<{ id: string; bytes: number }, string[]>(
              `SELECT id, byte_size AS bytes FROM prompt_trace_chunks
              WHERE id IN (${placeholders})
              AND NOT EXISTS (SELECT 1 FROM prompt_trace_chunk_refs WHERE chunk_id = prompt_trace_chunks.id)`,
            )
            .all(...chunkBatch);
          if (freeable.length === 0) continue;
          this.db.transaction((tx) => {
            tx.delete(promptTraceChunks)
              .where(inArray(promptTraceChunks.id, freeable.map((row) => row.id)))
              .run();
          });
          for (const row of freeable) outcome.freedChunkBytes += row.bytes;
        } catch (error: unknown) {
          // This batch's bytes stay; the other batches' freed bytes stand.
          outcome.failed = true;
          console.warn(`[db] prompt-trace chunk reclamation batch skipped: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error: unknown) {
      // The delete response is already committed; reclamation must not turn
      // it into a 500 (same best-effort contract as sweepOrphanedChunks).
      outcome.failed = true;
      console.warn(`[db] prompt-trace chunk reclamation skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
    return outcome;
  }

  /**
   * Reclaim chunks referenced only by traces that no longer exist. Traces
   * are removed exclusively via FK cascades (chat/branch/message deletion),
   * so the runtime calls this right after those operations. Chunks shared
   * with surviving traces stay — content addressing keeps them valid across
   * chats.
   */
  async sweepOrphanedChunks(): Promise<void> {
    try {
      if (isTraceStorageConversionRunning(this.db)) return;
      this.db.transaction((tx) => {
        tx.run(sql`DELETE FROM prompt_trace_chunk_refs WHERE trace_id NOT IN (SELECT id FROM prompt_traces)`);
        tx.run(sql`DELETE FROM prompt_trace_chunks WHERE id NOT IN (SELECT chunk_id FROM prompt_trace_chunk_refs)`);
      });
    } catch (error: unknown) {
      // Best-effort reclamation of already-orphaned rows; never break the
      // user-visible delete operation that triggered the sweep.
      console.warn(`[db] prompt-trace chunk sweep skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ─── Chunk hydration ─────────────────────────────────────────────────────

  /**
   * Batch-load every chunk referenced by the given rows' skeleton columns.
   * Chunk ids are harvested without a full JSON walk (raw substring scan for
   * the marker), then fetched via SELECT … IN in bounded batches. A referenced
   * chunk missing from the store makes the subsequent inflate throw —
   * chunks and rows commit in one transaction, so that is corruption, not a
   * race, and must surface loudly.
   */
  private async hydrateChunkMap(rows: Array<typeof promptTraces.$inferSelect>): Promise<Map<string, string>> {
    const ids = new Set<string>();
    for (const row of rows) {
      for (const column of [row.assembledLayersJson, row.finalPayloadJson, row.providerResponseJson]) {
        if (column) {
          for (const id of collectMarkerIds(column)) ids.add(id);
        }
      }
    }
    const map = new Map<string, string>();
    const idList = [...ids];
    const BATCH = 500; // keep the IN clause inside SQLite variable limits
    for (let i = 0; i < idList.length; i += BATCH) {
      const slice = idList.slice(i, i + BATCH);
      const found = await this.db
        .select({ id: promptTraceChunks.id, content: promptTraceChunks.content })
        .from(promptTraceChunks)
        .where(inArray(promptTraceChunks.id, slice))
        .all();
      for (const chunk of found) map.set(chunk.id, decodeTraceText(chunk.content));
    }
    return map;
  }

  // ─── Row mappers ──────────────────────────────────────────────────────────

  private mapRowTrace(row: typeof promptTraces.$inferSelect, chunkMap: Map<string, string>): PromptTrace {
    const lookup = (id: string): string | undefined => chunkMap.get(id);
    return {
      id: row.id,
      chatId: row.chatId,
      branchId: row.branchId,
      messageId: row.messageId,
      variantId: row.variantId ?? null,
      model: row.model,
      presetName: row.presetName,
      assembledLayers: inflateTraceValue(JSON.parse(decodeTraceText(row.assembledLayersJson)), lookup),
      tokenAccounting: JSON.parse(row.tokenAccountingJson),
      finalPayload: inflateTraceValue(JSON.parse(decodeTraceText(row.finalPayloadJson)), lookup),
      activatedLoreEntries: JSON.parse(row.activatedLoreEntriesJson),
      activatedLoreDetail: row.activatedLoreDetailJson ? JSON.parse(row.activatedLoreDetailJson) : [],
      overflowedLorebooks: row.overflowedLorebooksJson ? JSON.parse(row.overflowedLorebooksJson) : [],
      retrievedMemories: JSON.parse(row.retrievedMemoriesJson),
      scriptInjections: JSON.parse(row.scriptInjectionsJson),
      latencyMs: row.latencyMs,
      prefill: row.prefill ?? null,
      compactionSummary: row.compactionSummary ?? null,
      sentConfig: row.sentConfigJson ? JSON.parse(row.sentConfigJson) : null,
      providerResponse: row.providerResponseJson ? inflateTraceValue(JSON.parse(decodeTraceText(row.providerResponseJson)), lookup) : null,
      createdAt: row.createdAt,
    };
  }
}

function dedupeChunks(deflated: Array<{ chunks: TraceChunk[] }>): TraceChunk[] {
  const byId = new Map<string, TraceChunk>();
  for (const d of deflated) {
    for (const chunk of d.chunks) if (!byId.has(chunk.id)) byId.set(chunk.id, chunk);
  }
  return [...byId.values()];
}
