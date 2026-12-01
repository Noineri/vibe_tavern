/**
 * @module providers/model-catalog-mirror
 *
 * The durable public-catalog mirror — MODEL_CAPABILITY_ORACLE_REPORT unit
 * MCE-2d ("durable catalog mirror and learned-mapping cache").
 *
 * ONE shared parsed snapshot of the keyless OpenRouter public model catalog
 * (`https://openrouter.ai/api/v1/models`), persisted atomically relative to
 * the runtime data directory:
 *
 * - Construction and cache hydration NEVER fetch (owner decision 2026-10-06/
 *   2026-11-29: manual loading only, auto-refresh off by default, no master
 *   switch). Network I/O happens only inside an explicitly authorized
 *   `refresh({ useProxy })` call — the manual Load action or enabled
 *   automation; never a side effect of model selection, pickers or
 *   generation.
 * - Proxy routing goes through the existing provider-fetch factory using the
 *   GLOBAL DEFAULT proxy. Requesting proxy routing with no default proxy
 *   configured FAILS CLOSED with the displayable `missing-default-proxy`
 *   reason — never a silent direct connection (owner decision: some setups
 *   need a proxy to reach OpenRouter; see the report for the verbatim
 *   quotes).
 * - The GET is keyless: no Authorization header, no profile keys, no
 *   conversation data and no model-specific queries reach the endpoint.
 * - The on-disk file stores the RAW endpoint payload; hydration re-parses it
 *   through the one shared `parseModelCatalog`, so the parser stays the
 *   single validation authority and a corrupt file is simply cold.
 * - Failures retain the last-good facts: a network/HTTP failure, an invalid
 *   catalog or an unwritable cache keeps the previous snapshot, entries and
 *   lastSuccessAt, and surfaces only the four displayable reasons from
 *   `modelCatalogErrorSchema`.
 * - Concurrent refreshes COALESCE onto one routed fetch (single flight); a
 *   bounded abort timeout keeps `loading` from sticking on a hung endpoint.
 *
 * The runtime (MCE-2f) owns the instance; MCE-2e enriches from
 * `getEntries()`/`findEntry()`; MCE-2g exposes `getStatus()`/`refresh()`
 * through the operated settings API.
 */

import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { isRecord, PROXY_MODE } from "@vibe-tavern/domain";
import { canonicalUtcInstantSchema, type ModelCatalogError, type ModelCatalogStatus } from "@vibe-tavern/api-contracts";

import { findModelCatalogEntry, parseModelCatalog, type ModelCatalogEntry } from "./model-catalog-parser.js";
import { getProviderFetchFactory, type ProviderFetch, type ProviderFetchFactory, type ProxyLookup } from "./provider-fetch-factory.js";

// ─── Public surface ───────────────────────────────────────────────────────

/** The keyless public OpenRouter model catalog endpoint. */
export const MODEL_CATALOG_URL = "https://openrouter.ai/api/v1/models";

/** File name of the durable snapshot, relative to the runtime data directory. */
const CATALOG_FILE = "model-catalog.json";

/** One refresh attempt is bounded so a hung endpoint cannot pin `loading` forever. */
const DEFAULT_TIMEOUT_MS = 30_000;

export interface ModelCatalogMirrorOptions {
  /** Runtime data root; the snapshot persists to `<dataDir>/model-catalog.json`. */
  dataDir: string;
  /** Proxy store subset — supplies the global default proxy id for fail-closed routing. */
  proxyLookup: ProxyLookup;
  /** Fetch factory for proxied routing; defaults to the process-wide binding resolved at refresh time. */
  factory?: ProviderFetchFactory;
  /** Direct transport used when proxy routing is off; defaults to the global fetch. */
  transport?: ProviderFetch;
  /** Abort bound for one refresh attempt (ms); defaults to {@link DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Clock seam for deterministic last-success instants; defaults to real time. */
  now?: () => Date;
}

/** Caller-authorized refresh input: `useProxy` mirrors the persisted modelCatalogUseProxy setting. */
export interface ModelCatalogRefreshInput {
  useProxy: boolean;
  /** Owning runtime's shutdown/replacement signal, combined with the refresh bound. */
  signal?: AbortSignal;
}

// ─── Mirror ───────────────────────────────────────────────────────────────

export class ModelCatalogMirror {
  private entries: ModelCatalogEntry[] = [];
  private lastSuccessAt: string | null = null;
  private error: ModelCatalogError | null = null;
  private inFlight: Promise<ModelCatalogStatus> | null = null;

  private constructor(
    private readonly dataDir: string,
    private readonly proxyLookup: ProxyLookup,
    private readonly factory: ProviderFetchFactory | undefined,
    private readonly transport: ProviderFetch | undefined,
    private readonly timeoutMs: number,
    private readonly now: () => Date,
  ) {}

  /** Create the mirror and hydrate the disk cache. Never performs network I/O. */
  static async create(options: ModelCatalogMirrorOptions): Promise<ModelCatalogMirror> {
    const mirror = new ModelCatalogMirror(
      options.dataDir,
      options.proxyLookup,
      options.factory,
      options.transport,
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options.now ?? (() => new Date()),
    );
    await mirror.hydrate();
    return mirror;
  }

  /** Current status facts: loading, last-success snapshot and the displayable error reason. */
  getStatus(): ModelCatalogStatus {
    return {
      loading: this.inFlight !== null,
      snapshot: this.lastSuccessAt === null
        ? null
        : { lastSuccessAt: this.lastSuccessAt, modelCount: this.entries.length },
      error: this.error,
    };
  }

  /** The parsed catalog rows (the one shared snapshot; do not mutate). */
  getEntries(): readonly ModelCatalogEntry[] {
    return this.entries;
  }

  /** Shared parser matching rules over the current snapshot (exact id first, documented suffixes). */
  findEntry(modelId: string, owner?: string): ModelCatalogEntry | undefined {
    return findModelCatalogEntry(this.entries, modelId, owner);
  }

  /**
   * Explicitly authorized refresh (manual Load or enabled automation).
   * Concurrent calls coalesce onto the single in-flight attempt and resolve
   * with its shared status. Any failure retains the last-good snapshot and
   * entries and returns the failure status.
   */
  async refresh(input: ModelCatalogRefreshInput): Promise<ModelCatalogStatus> {
    const existing = this.inFlight;
    if (existing !== null) return existing;
    const run = this.runRefresh(input);
    this.inFlight = run;
    try {
      return await run;
    } finally {
      this.inFlight = null;
    }
  }

  // ─── Internals ──────────────────────────────────────────────────────────

  /** Load the persisted raw payload and re-parse it through the shared parser. */
  private async hydrate(): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(await Bun.file(join(this.dataDir, CATALOG_FILE)).text());
    } catch {
      // Absent, unreadable or unparsable — cold start; the next successful
      // refresh rewrites the file.
      return;
    }
    if (!isRecord(raw) || raw.schemaVersion !== 1 || typeof raw.lastSuccessAt !== "string" ||
        !canonicalUtcInstantSchema.safeParse(raw.lastSuccessAt).success) {
      return;
    }
    let entries: ModelCatalogEntry[];
    try {
      entries = parseModelCatalog(raw.payload);
    } catch {
      return; // Corrupt payload — cold start, not a failed refresh.
    }
    this.entries = entries;
    this.lastSuccessAt = raw.lastSuccessAt;
  }

  private async runRefresh(input: ModelCatalogRefreshInput): Promise<ModelCatalogStatus> {
    let transport: ProviderFetch;
    try {
      transport = await this.resolveTransport(input.useProxy);
    } catch {
      // No default proxy, or the configured default cannot be resolved —
      // fail closed, never silently connect directly.
      return this.fail("missing-default-proxy");
    }

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
    let payload: unknown;
    try {
      signal.throwIfAborted();
      const response = await transport(MODEL_CATALOG_URL, {
        headers: { accept: "application/json" },
        signal,
      });
      if (!response.ok) return this.fail("fetch-failed");
      payload = await response.json();
      // Some transports ignore abort; a retired owner still cannot publish their late reply.
      signal.throwIfAborted();
    } catch {
      // Network error, non-OK status, timeout abort or unparsable transport.
      return this.fail("fetch-failed");
    }

    let entries: ModelCatalogEntry[];
    try {
      entries = parseModelCatalog(payload);
    } catch {
      return this.fail("invalid-catalog");
    }

    const lastSuccessAt = this.now().toISOString();
    try {
      await this.persist({ schemaVersion: 1, lastSuccessAt, payload }, signal);
    } catch {
      // The file was not replaced; the in-memory snapshot stays the last-good one.
      return this.fail("cache-write-failed");
    }

    this.entries = entries;
    this.lastSuccessAt = lastSuccessAt;
    this.error = null;
    return this.settledStatus();
  }

  /** Record the failure reason while retaining the last-good snapshot and entries. */
  private fail(reason: ModelCatalogError): ModelCatalogStatus {
    this.error = reason;
    return this.settledStatus();
  }

  /** Terminal status of one refresh attempt: the attempt is over, so loading is false. */
  private settledStatus(): ModelCatalogStatus {
    return {
      loading: false,
      snapshot: this.lastSuccessAt === null
        ? null
        : { lastSuccessAt: this.lastSuccessAt, modelCount: this.entries.length },
      error: this.error,
    };
  }

  /**
   * Direct routing uses the configured transport (global fetch by default);
   * proxied routing resolves the GLOBAL DEFAULT proxy through the existing
   * factory and fails closed when it is missing or unusable.
   */
  private async resolveTransport(useProxy: boolean): Promise<ProviderFetch> {
    if (!useProxy) return this.transport ?? fetch;
    const defaultProxyId = await this.proxyLookup.getDefaultProxyId();
    if (!defaultProxyId) throw new Error("No default proxy is configured for catalog loading.");
    const factory = this.factory ?? getProviderFetchFactory();
    const proxied = await factory.resolveFetch({ proxyMode: PROXY_MODE.proxy, proxyId: defaultProxyId });
    if (!proxied) throw new Error("Default proxy routing resolved to a direct transport.");
    return proxied;
  }

  /** Atomic staged-rename persistence (same directory, same volume). */
  private async persist(snapshot: { schemaVersion: number; lastSuccessAt: string; payload: unknown }, signal: AbortSignal): Promise<void> {
    const target = join(this.dataDir, CATALOG_FILE);
    const staging = join(dirname(target), `.${CATALOG_FILE}.${randomUUID()}.tmp`);
    try {
      await mkdir(dirname(target), { recursive: true });
      await Bun.write(staging, JSON.stringify(snapshot));
      signal.throwIfAborted();
      await rename(staging, target);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}
