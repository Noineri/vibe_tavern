import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { canonicalUtcInstantSchema } from "@vibe-tavern/api-contracts";
import { isRecord } from "@vibe-tavern/domain";
import { writeFileAtomic } from "@vibe-tavern/db";
import { parseOpenRouterEndpoints, type OpenRouterEndpointsCatalog } from "./openrouter-endpoints-parser.js";

export type OpenRouterEndpointsError = "fetch-failed" | "invalid-catalog" | "cache-write-failed";
export interface OpenRouterEndpointsStatus {
  loading: boolean;
  snapshot: { lastSuccessAt: string; catalog: OpenRouterEndpointsCatalog } | null;
  error: OpenRouterEndpointsError | null;
}
export const OPENROUTER_ENDPOINTS_REFRESH = Symbol("openrouter-endpoints-refresh");
export type OpenRouterEndpointsRefresh = OpenRouterEndpointsStatus & { readonly [OPENROUTER_ENDPOINTS_REFRESH]: true };
type Snapshot = NonNullable<OpenRouterEndpointsStatus["snapshot"]>;
type State = { snapshot: Snapshot | null; error: OpenRouterEndpointsError | null; inFlight: Promise<OpenRouterEndpointsStatus> | null };

/** Standalone per-model mirror. The caller supplies its authorized transport and URL policy. */
export class OpenRouterEndpointsMirror {
  private readonly states = new Map<string, State>();
  private readonly hydration = new Map<string, Promise<State>>();
  constructor(private readonly dataDir: string, private readonly now: () => Date = () => new Date(), private readonly timeoutMs = 30_000) {}

  private file(modelId: string): string {
    return join(this.dataDir, "openrouter-endpoints", `${createHash("sha256").update(modelId).digest("hex")}.json`);
  }

  private async state(modelId: string): Promise<State> {
    const existing = this.states.get(modelId);
    if (existing) return existing;
    const pending = this.hydration.get(modelId);
    if (pending) return pending;
    const load = this.hydrate(modelId);
    this.hydration.set(modelId, load);
    try { return await load; } finally { this.hydration.delete(modelId); }
  }

  private async hydrate(modelId: string): Promise<State> {
    const state: State = { snapshot: null, error: null, inFlight: null };
    try {
      const raw: unknown = JSON.parse(await Bun.file(this.file(modelId)).text());
      if (isRecord(raw) && raw.schemaVersion === 1 && typeof raw.lastSuccessAt === "string" && canonicalUtcInstantSchema.safeParse(raw.lastSuccessAt).success) {
        const catalog = parseOpenRouterEndpoints(raw.payload);
        if (catalog.modelId === modelId) state.snapshot = { lastSuccessAt: raw.lastSuccessAt, catalog };
      }
    } catch {
      // Missing or corrupt cache is cold, not a refresh failure.
    }
    this.states.set(modelId, state);
    return state;
  }

  async getStatus(modelId: string): Promise<OpenRouterEndpointsStatus> {
    const state = await this.state(modelId);
    return { loading: state.inFlight !== null, snapshot: state.snapshot, error: state.error };
  }

  async refresh(modelId: string, fetchPayload: (signal: AbortSignal) => Promise<unknown>, signal?: AbortSignal): Promise<OpenRouterEndpointsRefresh> {
    const state = await this.state(modelId);
    if (state.inFlight) return { ...await state.inFlight, [OPENROUTER_ENDPOINTS_REFRESH]: true };
    const run = this.runRefresh(modelId, state, fetchPayload, signal);
    state.inFlight = run;
    try { return { ...await run, [OPENROUTER_ENDPOINTS_REFRESH]: true }; } finally { state.inFlight = null; }
  }

  private async runRefresh(modelId: string, state: State, fetchPayload: (signal: AbortSignal) => Promise<unknown>, ownerSignal?: AbortSignal): Promise<OpenRouterEndpointsStatus> {
    const fail = (error: OpenRouterEndpointsError): OpenRouterEndpointsStatus => {
      state.error = error;
      return { loading: false, snapshot: state.snapshot, error };
    };
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = ownerSignal ? AbortSignal.any([timeout, ownerSignal]) : timeout;
    let payload: unknown;
    try {
      signal.throwIfAborted();
      payload = await Promise.race([fetchPayload(signal), new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      })]);
      signal.throwIfAborted();
    } catch { return fail("fetch-failed"); }
    let catalog: OpenRouterEndpointsCatalog;
    try {
      catalog = parseOpenRouterEndpoints(payload);
      if (catalog.modelId !== modelId) throw new Error("Mismatched model");
    } catch { return fail("invalid-catalog"); }
    const lastSuccessAt = this.now().toISOString();
    const target = this.file(modelId);
    const directory = join(this.dataDir, "openrouter-endpoints");
    const staging = join(directory, `.${randomUUID()}.tmp`);
    try {
      await mkdir(directory, { recursive: true });
      signal.throwIfAborted();
      // The ONE atomic write, never a hand-rolled Bun.write + rename (the
      // standing rule on writeFileAtomic, file-store.ts): on Windows a bare
      // rename over a just-written or scanner-held path fails with EPERM
      // milliseconds before it would succeed, and one such transient under
      // suite load refused a verified pin as "cache-write-failed" — the ds-8
      // gate's B2.4 flake (2026-12-26), pinned in
      // openrouter-endpoints-mirror.test.ts.
      await writeFileAtomic(staging, target, JSON.stringify({ schemaVersion: 1, lastSuccessAt, payload }));
    } catch { return fail("cache-write-failed"); }
    finally { await rm(staging, { force: true }).catch(() => undefined); }
    state.snapshot = { lastSuccessAt, catalog };
    state.error = null;
    return { loading: false, snapshot: state.snapshot, error: null };
  }
}
