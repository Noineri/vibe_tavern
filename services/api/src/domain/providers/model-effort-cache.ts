/**
 * @module providers/model-effort-cache
 *
 * The learned accepted-effort cache — MODEL_CAPABILITY_ORACLE_REPORT unit
 * MCE-2d ("durable catalog mirror and learned-mapping cache"), consumed by
 * the MCE-4d refusal-retry learning.
 *
 * Remembers, SEPARATELY from catalog truth, which native effort value an
 * endpoint actually ADMITTED for one exact scope:
 * profile/model/transport/configuration + the requested VT value + the
 * fallback direction in force (owner ruling: the direction preference is part
 * of the mapping's authority, so a direction change cannot silently reuse the
 * other direction's learning).
 *
 * - Pure local state: never fetches, no provider store involved — a model
 *   absent from provider listings needs no fabricated cached-model row
 *   («a model absent from the provider list must not require a fabricated
 *   visible cached-model row»).
 * - Records carry ONLY scope identity + the accepted native token + the
 *   learned-at instant: no API keys, no prompt bodies, no model-list rows.
 * - Persistence is best-effort and memory-first: a failed disk write rejects
 *   AFTER the mapping is already learned for this session, so a successful
 *   generation never loses its learning (only restart durability is lost).
 * - `invalidate(filter)` drops stale scopes (narrowing by any subset of the
 *   scope fields, down to an exact mapping or the whole cache) instead of
 *   touching profile settings.
 *
 * Hydration validates every row against the domain-owned scale/direction
 * values and skips invalid rows rather than discarding the file.
 */

import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  isRecord,
  REASONING_EFFORT,
  REASONING_EFFORT_FALLBACK_DIRECTION,
  type ReasoningEffort,
  type ReasoningEffortFallbackDirection,
} from "@vibe-tavern/domain";

// ─── Public surface ───────────────────────────────────────────────────────

/** File name of the durable cache, relative to the runtime data directory. */
const EFFORT_CACHE_FILE = "model-effort-cache.json";

/** VT scale ids a profile can request as an enabled level (Auto sends nothing; Off disables). */
export type EnabledReasoningEffort = Exclude<ReasoningEffort, "auto" | "off">;

/** Derived from the domain-owned scale — the single source of requestable values. */
const ENABLED_EFFORTS: ReadonlySet<string> = new Set<EnabledReasoningEffort>([
  REASONING_EFFORT.lowest,
  REASONING_EFFORT.low,
  REASONING_EFFORT.medium,
  REASONING_EFFORT.high,
  REASONING_EFFORT.max,
]);

const DIRECTIONS: ReadonlySet<string> = new Set<string>([
  REASONING_EFFORT_FALLBACK_DIRECTION.lower,
  REASONING_EFFORT_FALLBACK_DIRECTION.higher,
]);

/** The exact identity a learned mapping is scoped to. */
export interface ModelEffortScope {
  providerProfileId: string;
  modelId: string;
  /** Transport identity (e.g. protocol id) the admission was proven on. */
  transport: string;
  /** Provider configuration identity (e.g. endpoint fingerprint) the admission was proven on. */
  configuration: string;
  /** The VT scale value that was requested when the fallback happened. */
  requested: EnabledReasoningEffort;
  /** The global fallback direction in force at the time of the learning. */
  direction: ReasoningEffortFallbackDirection;
}

/** One learned mapping: the scope plus the native value the endpoint admitted. */
export interface LearnedEffortMapping extends ModelEffortScope {
  /** The native effort token the endpoint actually accepted. */
  accepted: string;
  /** Canonical UTC instant of the successful operation that proved the mapping. */
  learnedAt: string;
}

export interface ModelEffortCacheOptions {
  /** Runtime data root; the cache persists to `<dataDir>/model-effort-cache.json`. */
  dataDir: string;
  /** Clock seam for deterministic learned-at instants; defaults to real time. */
  now?: () => Date;
}

// ─── Cache ────────────────────────────────────────────────────────────────

export class ModelEffortCache {
  private readonly mappings = new Map<string, LearnedEffortMapping>();
  /** Serializes snapshots so concurrent records cannot land a stale file last. */
  private writeChain: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly dataDir: string,
    private readonly now: () => Date,
  ) {}

  /** Create the cache and hydrate the disk file. Never performs network I/O. */
  static async create(options: ModelEffortCacheOptions): Promise<ModelEffortCache> {
    const cache = new ModelEffortCache(options.dataDir, options.now ?? (() => new Date()));
    await cache.hydrate();
    return cache;
  }

  /** Exact-scope lookup: `null` when nothing was learned for this identity. */
  lookup(scope: ModelEffortScope): LearnedEffortMapping | null {
    return this.mappings.get(scopeKey(scope)) ?? null;
  }

  hasLearnedForModel(providerProfileId: string, modelId: string): boolean {
    return [...this.mappings.values()].some(row => row.providerProfileId === providerProfileId && row.modelId === modelId);
  }

  /** A stale response may evict only the exact mapping it tried. */
  async forget(mapping: LearnedEffortMapping): Promise<void> {
    const key = scopeKey(mapping);
    if (this.mappings.get(key) !== mapping) return;
    this.mappings.delete(key);
    await this.persist();
  }

  /** Number of learned mappings (test/observability seam). */
  size(): number {
    return this.mappings.size;
  }

  /**
   * Record a learned mapping. Memory is updated BEFORE persistence: a failed
   * disk write rejects after the mapping is already learned for this session
   * (restart durability is the only loss). Re-recording an exact scope
   * replaces the accepted value and learned-at instant.
   */
  async record(scope: ModelEffortScope, accepted: string): Promise<LearnedEffortMapping> {
    if (typeof accepted !== "string" || accepted.trim().length === 0) {
      throw new Error("A learned effort mapping requires a non-empty accepted value.");
    }
    const mapping: LearnedEffortMapping = { ...scope, accepted, learnedAt: this.now().toISOString() };
    this.mappings.set(scopeKey(scope), mapping);
    await this.persist();
    return mapping;
  }

  /**
   * Invalidate stale scopes by any subset of the scope fields: narrowing by
   * profile, profile+model, an exact scope, or `{}` to clear everything.
   * Returns how many mappings were removed. Persistence failures reject after
   * the memory removal (same memory-first contract as {@link record}).
   */
  async invalidate(filter: Partial<ModelEffortScope>): Promise<number> {
    let removed = 0;
    for (const [key, mapping] of this.mappings) {
      if (matchesFilter(mapping, filter)) {
        this.mappings.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) await this.persist();
    return removed;
  }

  // ─── Internals ──────────────────────────────────────────────────────────

  /** Load persisted mappings, skipping rows that fail domain-value validation. */
  private async hydrate(): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(await Bun.file(join(this.dataDir, EFFORT_CACHE_FILE)).text());
    } catch {
      return; // Absent, unreadable or unparsable — cold start.
    }
    if (!isRecord(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.mappings)) return;
    for (const row of raw.mappings) {
      const mapping = readLearnedMapping(row);
      if (mapping) this.mappings.set(scopeKey(mapping), mapping);
    }
  }

  /** Persist the current mappings atomically (staged rename, same volume). */
  private persist(): Promise<void> {
    // The chain tail settles to void on both outcomes; the FAILURE is rethrown
    // to the awaiting caller through `run` — the chain itself must stay usable.
    const run = this.writeChain.then(() => this.writeSnapshot());
    this.writeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async writeSnapshot(): Promise<void> {
    const target = join(this.dataDir, EFFORT_CACHE_FILE);
    const staging = join(dirname(target), `.${EFFORT_CACHE_FILE}.${randomUUID()}.tmp`);
    try {
      await mkdir(dirname(target), { recursive: true });
      await Bun.write(staging, JSON.stringify({ schemaVersion: 1, mappings: [...this.mappings.values()] }));
      await rename(staging, target);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}

// ─── Scope helpers ────────────────────────────────────────────────────────

/** Deterministic exact-scope key: fixed field order, JSON-escaped values. */
function scopeKey(scope: ModelEffortScope): string {
  return JSON.stringify([
    scope.providerProfileId,
    scope.modelId,
    scope.transport,
    scope.configuration,
    scope.requested,
    scope.direction,
  ]);
}

/** A mapping matches a filter when every PRESENT filter field equals it. */
function matchesFilter(mapping: LearnedEffortMapping, filter: Partial<ModelEffortScope>): boolean {
  for (const [field, value] of Object.entries(filter)) {
    if (value !== undefined && mapping[field as keyof ModelEffortScope] !== value) return false;
  }
  return true;
}

/** Validate one untrusted persisted row; `null` rows are skipped on hydrate. */
function readLearnedMapping(row: unknown): LearnedEffortMapping | null {
  if (!isRecord(row)) return null;
  const scope = readScope(row);
  if (!scope) return null;
  if (typeof row.accepted !== "string" || row.accepted.trim().length === 0) return null;
  if (typeof row.learnedAt !== "string" || row.learnedAt.length === 0) return null;
  return { ...scope, accepted: row.accepted, learnedAt: row.learnedAt };
}

/** Validate the scope fields of an untrusted row against the domain-owned values. */
function readScope(row: Record<string, unknown>): ModelEffortScope | null {
  if (typeof row.providerProfileId !== "string" || row.providerProfileId.length === 0) return null;
  if (typeof row.modelId !== "string" || row.modelId.length === 0) return null;
  if (typeof row.transport !== "string" || row.transport.length === 0) return null;
  if (typeof row.configuration !== "string" || row.configuration.length === 0) return null;
  if (typeof row.requested !== "string" || !ENABLED_EFFORTS.has(row.requested)) return null;
  if (typeof row.direction !== "string" || !DIRECTIONS.has(row.direction)) return null;
  return {
    providerProfileId: row.providerProfileId,
    modelId: row.modelId,
    transport: row.transport,
    configuration: row.configuration,
    requested: row.requested as EnabledReasoningEffort,
    direction: row.direction as ReasoningEffortFallbackDirection,
  };
}
