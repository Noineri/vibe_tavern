/**
 * Runtime ownership for the model oracle (MCE-2f).
 *
 * create() hydrates local files only and projects an already saved snapshot
 * onto existing cache rows (offline, same merge as a refresh) before any
 * consumer can read a profile. start() binds the one owned reader and
 * schedules due work only with saved opt-in consent; it never awaits HTTP.
 * A manual refresh uses saved proxy policy independently of automation.
 * Settings changes cancel/reschedule timers, not an already-authorized load.
 * Replacement/disposal cancels timers, unsubscribes and aborts owner I/O;
 * guarded completions cannot publish/cache facts for a retired runtime.
 *
 * Both discovery and post-refresh persistence use the existing shared merge.
 * Explicit readers keep request snapshots and isolated data roots independent
 * of a later process-binding replacement. No method selects the RP profile
 * or substitutes its settings for an already-captured request connection.
 */
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { MODEL_ORACLE_DEFAULTS } from "@vibe-tavern/domain";
import type { CachedModel, CachedModelData, StoreContainer, UiSettings } from "@vibe-tavern/db";
import type { ModelCatalogError, ModelCatalogStatus, ModelOracleNotice } from "@vibe-tavern/api-contracts";
import { ModelCatalogMirror, type ModelCatalogMirrorOptions } from "./model-catalog-mirror.js";
import { ModelEffortCache, type ModelEffortScope } from "./model-effort-cache.js";
import { findModelCatalogEntry } from "./model-catalog-parser.js";
import { enrichModelFacts, enrichModelRecords, isCatalogModelPreset } from "./model-enrichment-service.js";
import {
  getModelOracleRuntime, replaceModelOracleRuntime, resetModelOracleRuntime,
  type ModelOracleRuntime, type ModelPolicyInput, type ModelPolicySnapshot,
} from "./model-oracle-runtime.js";

type Preferences = Pick<UiSettings, "modelCatalogAutoRefresh" | "modelCatalogUseProxy" | "reasoningEffortFallbackDirection">;

export interface ModelOracleServiceOptions {
  stores: Pick<StoreContainer, "providers" | "uiSettings" | "proxies">;
  dataDir: string;
  /** Supplied by server-runtime; not a second cadence default in this module. */
  freshnessMs: number;
  now?: () => Date;
  transport?: ModelCatalogMirrorOptions["transport"];
  factory?: ModelCatalogMirrorOptions["factory"];
  /** Clock/timer boundary: cancellation must remove the scheduled delivery. */
  schedule?: (run: () => Promise<void>, delayMs: number) => () => void;
}

export class ModelOracleService implements ModelOracleRuntime {
  private preferences: Preferences = { ...MODEL_ORACLE_DEFAULTS };
  private preferenceRevision = 0;
  private unsubscribeSettings: (() => void) | undefined;
  private cancelTimer: (() => void) | undefined;
  private running = false;
  private disposed = false;
  private inFlight: Promise<ModelCatalogStatus> | null = null;
  private controller: AbortController | undefined;
  private retryAt = 0;
  private operationError: ModelCatalogError | null = null;
  private readonly listeners = new Set<(notice: ModelOracleNotice) => void>();
  private readonly learnedNotices = new Set<string>();
  private readonly now: () => Date;
  private readonly schedule: NonNullable<ModelOracleServiceOptions["schedule"]>;

  private constructor(
    private readonly options: ModelOracleServiceOptions,
    private readonly mirror: ModelCatalogMirror,
    /** Separate learned authority, never folded into catalog truth or model-list rows. */
    readonly effortCache: ModelEffortCache,
  ) {
    this.now = options.now ?? (() => new Date());
    this.schedule = options.schedule ?? ((run, delay) => {
      const timer = setTimeout(() => {
        // Timer delivery is detached from HTTP. A store failure must not become
        // an unhandled process rejection or a zero-delay retry loop.
        void run().catch(() => console.warn("[model-oracle] Scheduled refresh failed."));
      }, delay);
      timer.unref();
      return () => clearTimeout(timer);
    });
  }

  /** Hydration and reading consent never authorize network I/O. */
  static async create(options: ModelOracleServiceOptions): Promise<ModelOracleService> {
    if (!Number.isFinite(options.freshnessMs) || options.freshnessMs <= 0) {
      throw new Error("Model catalog freshness must be a positive interval.");
    }
    const [mirror, effortCache] = await Promise.all([
      ModelCatalogMirror.create({
        dataDir: options.dataDir, proxyLookup: options.stores.proxies,
        transport: options.transport, factory: options.factory, now: options.now,
      }),
      ModelEffortCache.create({ dataDir: options.dataDir, now: options.now }),
    ]);
    const service = new ModelOracleService(options, mirror, effortCache);
    // Subscribe before the awaited read: a newer committed update wins over
    // a pending initial read, including tests that park the store boundary.
    service.unsubscribeSettings = options.stores.uiSettings.subscribe((settings) => {
      service.preferenceRevision += 1;
      service.applyPreferences(settings);
    });
    const revision = service.preferenceRevision;
    try {
      const settings = await options.stores.uiSettings.get();
      if (revision === service.preferenceRevision) service.applyPreferences(settings);
    } catch (error) {
      service.dispose();
      throw error;
    }
    // MCE-6d: a snapshot saved by an earlier session must repair pre-upgrade
    // cache rows before the first authoritative profile read, through the
    // SAME changed-only, concurrency-fenced merge a manual/opted-in refresh
    // runs (a second merge would be a defect). Cold/invalid snapshots
    // project nothing; a failure retains the rows and surfaces in status
    // exactly like a refresh's cache-write failure. Pure DB work: no catalog
    // refetch, no vendor sweep, no selection or preference change.
    if (service.mirror.getStatus().snapshot !== null) {
      try {
        await service.reenrichCaches();
      } catch {
        service.operationError = "cache-write-failed";
      }
    }
    return service;
  }

  /** Bind before consumers run; due HTTP is a timer delivery, never awaited startup work. */
  start(): void {
    this.assertLive();
    if (this.running) return;
    this.running = true;
    replaceModelOracleRuntime(this);
    this.reschedule();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    this.cancelScheduled();
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = undefined;
    this.controller?.abort();
    this.listeners.clear();
    // A late teardown for the previous app cannot clear the replacement.
    if (getModelOracleRuntime() === this) resetModelOracleRuntime();
  }

  getStatus(): ModelCatalogStatus {
    const status = this.mirror.getStatus();
    return { ...status, loading: this.inFlight !== null, error: this.operationError ?? status.error };
  }

  findCatalogEntry(modelId: string, owner?: string) {
    return this.mirror.findEntry(modelId, owner);
  }

  /** The next settings feature subscribes here; observers receive no private config/errors. */
  subscribe(listener: (notice: ModelOracleNotice) => void): () => void {
    this.assertLive();
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async learnEffortFallback(scope: ModelEffortScope, accepted: string): Promise<void> {
    if (this.disposed) return;
    const modelKey = JSON.stringify([scope.providerProfileId, scope.modelId]);
    const first = !this.learnedNotices.has(modelKey) && !this.effortCache.hasLearnedForModel(scope.providerProfileId, scope.modelId);
    this.learnedNotices.add(modelKey);
    try { await this.effortCache.record(scope, accepted); }
    catch { console.warn("[model-oracle] Accepted effort could not be persisted."); }
    if (first && !this.disposed) this.emit({
      kind: "effort-fallback", eventId: randomUUID(), providerProfileId: scope.providerProfileId,
      modelId: scope.modelId, requested: scope.requested, accepted,
    });
  }

  /** Explicit manual load (or admitted due work); saved proxy policy is the only route input. */
  refresh(): Promise<ModelCatalogStatus> {
    if (this.disposed) return Promise.reject(new Error("Model oracle is disposed."));
    if (this.inFlight) return this.inFlight;
    this.cancelScheduled();
    this.operationError = null;
    const controller = new AbortController();
    this.controller = controller;
    const useProxy = this.preferences.modelCatalogUseProxy;
    const run = this.runRefresh(useProxy, controller.signal).then(() => {
      this.inFlight = null;
      this.controller = undefined;
      const status = this.getStatus();
      if (!this.disposed) {
        // Failed automatic attempts use the same injected cadence, not a hot
        // loop on a cold cache; manual retry is always immediately available.
        this.retryAt = status.error ? this.now().getTime() + this.options.freshnessMs : 0;
        this.reschedule();
        this.emit({ kind: "status", status });
      }
      return status;
    });
    this.inFlight = run;
    this.emit({ kind: "status", status: this.getStatus() });
    return run;
  }

  /** Freeze the supplied request authority before any later SDK operation can run. */
  async capturePolicySnapshot(input: ModelPolicyInput): Promise<ModelPolicySnapshot> {
    this.assertLive();
    const { profile, modelId, transport } = structuredClone(input);
    const direction = this.preferences.reasoningEffortFallbackDirection;
    const entries = this.mirror.getEntries();
    const reader: ModelOracleRuntime = { findCatalogEntry: (id, owner) => findModelCatalogEntry(entries, id, owner) };
    const rows = profile.id ? await this.options.stores.providers.getCachedModels(profile.id) : [];
    const cached = rows.find((row) => row.modelSlug === modelId);
    const facts = enrichModelFacts({
      providerPreset: profile.providerPreset, modelId,
      vendor: {
        ...(cached?.contextLength != null ? { contextLength: cached.contextLength } : {}),
        ...(cached?.capabilities ? { capabilities: cached.capabilities } : {}),
      },
    }, reader);
    const configuration = createHash("sha256").update(JSON.stringify([
      profile.providerPreset, profile.endpoint, profile.apiKey,
      profile.generationMode, profile.proxyMode, profile.proxyId, facts,
    ])).digest("hex");
    return freeze(structuredClone({
      providerProfileId: profile.id ?? null, providerPreset: profile.providerPreset,
      modelId, transport, requested: profile.reasoningEffort, direction, configuration, facts,
    }));
  }

  private async runRefresh(useProxy: boolean, signal: AbortSignal): Promise<void> {
    try {
      const status = await this.mirror.refresh({ useProxy, signal });
      if (this.disposed || status.error) return;
      await this.reenrichCaches();
    } catch {
      // Mirror transport/parse errors are already safe statuses. Failures in
      // post-refresh persistence are also displayable, never raw DB messages.
      if (!this.disposed) this.operationError = "cache-write-failed";
    }
  }

  private async reenrichCaches(): Promise<void> {
    const changed: string[] = [];
    try {
      for (const profile of await this.options.stores.providers.listAll()) {
        if (this.disposed) break;
        if (!isCatalogModelPreset(profile.providerPreset)) continue;
        const rows = await this.options.stores.providers.getCachedModels(profile.id);
        const before = cacheData(rows);
        const enriched = enrichModelRecords(rows.map((row) => ({
          id: row.modelSlug, label: row.modelName,
          ...(row.contextLength != null ? { contextLength: row.contextLength } : {}),
          capabilities: row.capabilities,
        })), profile.providerPreset, this);
        const after: CachedModelData[] = enriched.map((row) => ({
          modelSlug: row.id, modelName: row.label,
          contextLength: row.contextLength, capabilities: row.capabilities ?? {},
        }));
        // DB parsing and merge construction order object keys differently;
        // semantic equality avoids churning identical rows and their notice ids.
        if (isDeepStrictEqual(before, after)) continue;
        // Do not land an old projection over a newly discovered list or an
        // edited/deleted profile while an awaited read was pending.
        const latest = await this.options.stores.providers.getById(profile.id);
        if (!latest || latest.updatedAt !== profile.updatedAt || latest.endpoint !== profile.endpoint ||
            latest.apiKey !== profile.apiKey || latest.providerPreset !== profile.providerPreset) continue;
        const current = await this.options.stores.providers.getCachedModels(profile.id);
        if (this.disposed || !isDeepStrictEqual(cacheData(current), before)) continue;
        await this.options.stores.providers.saveCachedModels(profile.id, after);
        changed.push(profile.id);
      }
    } finally {
      // Each profile save is transactional, not the whole pass. Announce the
      // committed subset even when a later profile fails; never stale UI state.
      if (!this.disposed && changed.length) this.emit({ kind: "cache-changed", providerProfileIds: changed });
    }
  }

  private applyPreferences(settings: Preferences): void {
    const routeChanged = settings.modelCatalogUseProxy !== this.preferences.modelCatalogUseProxy;
    const automationChanged = settings.modelCatalogAutoRefresh !== this.preferences.modelCatalogAutoRefresh;
    this.preferences = {
      modelCatalogAutoRefresh: settings.modelCatalogAutoRefresh,
      modelCatalogUseProxy: settings.modelCatalogUseProxy,
      reasoningEffortFallbackDirection: settings.reasoningEffortFallbackDirection,
    };
    if (routeChanged) this.retryAt = 0;
    if (routeChanged || automationChanged) this.reschedule();
  }

  private dueIn(): number {
    const last = this.mirror.getStatus().snapshot?.lastSuccessAt;
    const parsed = last ? Date.parse(last) : NaN;
    const due = Number.isFinite(parsed) ? parsed + this.options.freshnessMs : 0;
    return Math.max(0, Math.max(due, this.retryAt) - this.now().getTime());
  }

  private reschedule(): void {
    this.cancelScheduled();
    if (!this.running || this.disposed || !this.preferences.modelCatalogAutoRefresh || this.inFlight) return;
    this.cancelTimer = this.schedule(async () => {
      this.cancelTimer = undefined;
      if (!this.running || this.disposed || !this.preferences.modelCatalogAutoRefresh) return;
      if (this.dueIn() > 0) this.reschedule();
      else await this.refresh();
    }, this.dueIn());
  }

  private cancelScheduled(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  private emit(notice: ModelOracleNotice): void {
    for (const listener of this.listeners) {
      try { listener(structuredClone(notice)); }
      catch { console.warn("[model-oracle] A status observer failed."); }
    }
  }

  private assertLive(): void {
    if (this.disposed) throw new Error("Model oracle is disposed.");
  }
}

function cacheData(rows: CachedModel[]): CachedModelData[] {
  return rows.map((row) => ({
    modelSlug: row.modelSlug, modelName: row.modelName,
    contextLength: row.contextLength ?? undefined, capabilities: row.capabilities,
  }));
}

/** Request metadata has no mutable aliases into the profile, DB projection or mirror. */
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
