import { createHash, randomUUID } from "node:crypto";
import { brandId, GENERATION_MODE, PROVIDER_AUTH_KIND, resolveProviderAuthorization, type ChatId, type MessageId, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import type { OpenRouterRequest, StoreContainer } from "@vibe-tavern/db";
import type { OpenRouterObservation, OpenRouterPreparedReplay } from "../../infrastructure/ai/provider-execution-types.js";
import { FLEX_BUDGET_MS } from "../../infrastructure/ai/openrouter-flex-retry.js";
import type { OpenRouterEndpointsRefresh } from "../providers/openrouter-endpoints-mirror.js";
import type { ProviderFetch } from "../providers/provider-fetch-factory.js";
import { isOfficialOpenRouterApiBaseUrl } from "../providers/provider-transport.js";
import { prepareManualDispatch } from "./openrouter-manual-dispatch.js";
import type { ManualReplayIntent } from "./openrouter-manual-replay.js";
import { warmReservationDenial, type OpenRouterWarmAllowance } from "./openrouter-replay-admission.js";
import type { ApprovedReplay, ObservedReplayOutcome } from "./openrouter-warm-replay-schedule.js";

export type ManualActionResult = { outcome: ObservedReplayOutcome | "not-sent"; costUsd: string | null; cachedTokens: number | null };
type Current = { profile: StoredProviderProfileWithAuthorization; keySpendLimit: OpenRouterWarmAllowance["keySpendLimit"] };
type PreparedInput = Parameters<typeof prepareManualDispatch>[0];
type Message = NonNullable<Awaited<ReturnType<StoreContainer["messages"]["getLastMessage"]>>>;
export interface OpenRouterManualActionsDeps {
  chatRuntime: PreparedInput["chatRuntime"];
  clock: { now(): number; schedule(at: number, run: () => void): () => void };
  resolveCurrent(scope: { chatId: string; branchId: string }): Promise<Current | null>;
  authority(chatId: string): Promise<string | null>;
  lastMessage(branchId: string): Promise<Message | null>;
  selectedVariant(messageId: string): Promise<{ id: string } | null>;
  blocked(chatId: string): boolean;
  resolveFetch(profile: Current["profile"]): Promise<ProviderFetch | undefined>;
  refresh(model: string, transport: ProviderFetch, signal: AbortSignal): Promise<OpenRouterEndpointsRefresh>;
  reservations(profileId: string, keyRevision: string): string;
  dispatch(chatId: string, branchId: string, candidate: OpenRouterPreparedReplay, controller: AbortController, transport: ProviderFetch, profile: Current["profile"],
    decision: ApprovedReplay, now: number, timeoutMs: number, classify: (value: unknown, receipt: OpenRouterObservation) => ObservedReplayOutcome):
    Promise<{ outcome: ObservedReplayOutcome; row?: OpenRouterRequest } | undefined>;
  changed(chatId: string, branchId: string, profileId: string, result?: ManualActionResult, intent?: ManualReplayIntent): void;
}
type Entry = { intent: ManualReplayIntent; binding: string; state?: "pending"; lastResult?: ManualActionResult };
const notSent: ManualActionResult = { outcome: "not-sent", costUsd: null, cachedTokens: null };
const sameIntent = (a: ManualReplayIntent, b: ManualReplayIntent) => a.actionId === b.actionId && a.requestId === b.requestId
  && a.branchId === b.branchId && a.profileId === b.profileId && a.model === b.model && a.route === b.route;

/** Process-local, single-use actions bound to the current assistant turn and prompt authority. */
export class OpenRouterManualActions {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, AbortController>();
  private disposed = false;
  constructor(private readonly deps: OpenRouterManualActionsDeps) {}
  ownPending(chatId: string): boolean { return this.pending.has(chatId); }
  busy(chatId: string): boolean { return this.pending.has(chatId) || this.deps.blocked(chatId); }
  cancel(chatId: string): void {
    this.pending.get(chatId)?.abort();
    const entry = this.entries.get(chatId);
    this.entries.delete(chatId);
    if (entry) this.deps.changed(chatId, entry.intent.branchId, entry.intent.profileId, undefined, entry.intent);
  }
  dispose(): void { this.disposed = true; for (const controller of this.pending.values()) controller.abort(); this.entries.clear(); }

  private async scope(chatId: string, branchId: string) {
    const [current, authority, message] = await Promise.all([this.deps.resolveCurrent({ chatId, branchId }), this.deps.authority(chatId), this.deps.lastMessage(branchId)]);
    const profile = current?.profile;
    const model = profile?.defaultModel;
    const route = model && profile?.openRouterModelPreferences?.[model]?.routeTag;
    const revision = profile && "keyRevision" in profile ? profile.keyRevision : undefined;
    if (!current || !profile || !authority || !message || message.role !== "assistant" || message.chatId !== chatId || message.branchId !== branchId
      || !model || !route || typeof revision !== "string" || !revision || !profile.apiKey || profile.providerPreset !== "openrouter" || profile.generationMode !== GENERATION_MODE.chat
      || !isOfficialOpenRouterApiBaseUrl(profile.endpoint) || resolveProviderAuthorization(profile.authorization).authKind !== PROVIDER_AUTH_KIND.apiKey) return undefined;
    const variant = await this.deps.selectedVariant(message.id);
    const { apiKey: _apiKey, updatedAt: _updatedAt, openRouterModelPreferences: preferences, ...settings } = profile;
    const preference = preferences?.[model];
    const manualPreference = preference && Object.fromEntries(Object.entries(preference).filter(([key]) => !key.startsWith("warming")));
    const binding = createHash("sha256").update(JSON.stringify([branchId, message, variant?.id, authority, settings, manualPreference])).digest("hex");
    return { current, message, binding, model, route, revision };
  }

  async getManualReplay(chatId: string, branchId: string) {
    if (this.disposed || this.deps.blocked(chatId)) return undefined;
    const previous = this.entries.get(chatId);
    const scope = await this.scope(chatId, branchId);
    if (this.disposed || this.deps.blocked(chatId)) return undefined;
    if (this.entries.get(chatId) !== previous && (!scope || this.entries.get(chatId)?.binding !== scope.binding)) return undefined;
    if (!scope) {
      if (previous?.intent.branchId === branchId && !this.pending.has(chatId)) this.entries.delete(chatId);
      return undefined;
    }
    let entry = this.entries.get(chatId);
    if (!entry || entry.binding !== scope.binding) {
      if (this.pending.has(chatId)) return undefined;
      if (!entry && this.entries.size >= 24) {
        const evict = [...this.entries.keys()].find((key) => !this.pending.has(key));
        if (!evict) return undefined;
        this.entries.delete(evict);
      }
      entry = { binding: scope.binding, intent: { actionId: randomUUID(), requestId: scope.message.id, branchId,
        profileId: scope.current.profile.id, model: scope.model, route: scope.route } };
      this.entries.set(chatId, entry);
    }
    return { intent: entry.intent, ...(entry.state ? { state: entry.state } : {}), ...(entry.lastResult ? { lastResult: entry.lastResult } : {}) };
  }

  async startManualReplay(chatId: string, intent: ManualReplayIntent) {
    const entry = this.entries.get(chatId);
    if (!entry || !sameIntent(entry.intent, intent) || this.disposed || this.busy(chatId)) return undefined;
    const current = await this.scope(chatId, intent.branchId);
    if (!current || current.binding !== entry.binding || this.entries.get(chatId) !== entry || !sameIntent(entry.intent, intent)
      || this.disposed || this.busy(chatId)) return undefined;
    const controller = new AbortController();
    this.pending.set(chatId, controller);
    entry.state = "pending";
    this.deps.changed(chatId, intent.branchId, intent.profileId, undefined, intent);
    const deadline = this.deps.clock.now() + FLEX_BUDGET_MS;
    const completion = Promise.withResolvers<ManualActionResult>();
    let dispatched = false;
    const cancelTimer = this.deps.clock.schedule(deadline, () => controller.abort());
    controller.signal.addEventListener("abort", () => completion.resolve(dispatched ? { ...notSent, outcome: "unknown" } : notSent), { once: true });
    const valid = async () => {
      if (controller.signal.aborted || this.disposed || this.deps.blocked(chatId) || this.entries.get(chatId) !== entry) return undefined;
      const current = await this.scope(chatId, intent.branchId);
      return !controller.signal.aborted && !this.disposed && !this.deps.blocked(chatId) && this.entries.get(chatId) === entry && current?.binding === entry.binding ? current : undefined;
    };
    const run = async (): Promise<ManualActionResult> => {
      const before = await valid();
      if (!before) return notSent;
      const transport = await this.deps.resolveFetch(before.current.profile) ?? fetch;
      if (!await valid()) return notSent;
      const pricesFreshSince = this.deps.clock.now();
      const refresh = await this.deps.refresh(intent.model, transport, controller.signal);
      const current = await valid();
      if (!current) return notSent;
      let lastAllowance: OpenRouterWarmAllowance | undefined;
      const prepared = await prepareManualDispatch({ chatId: brandId<ChatId>(chatId), branchId: intent.branchId, messageId: brandId<MessageId>(intent.requestId),
        profile: current.current.profile, chatRuntime: this.deps.chatRuntime, route: { refresh, pricesFreshSince }, now: this.deps.clock.now(),
        revalidate: async () => {
          const latest = await valid();
          const now = this.deps.clock.now();
          if (!latest || now >= deadline) return null;
          lastAllowance = { foregroundCompletedAt: now, settledWarmChargesUsd: "0", outstandingReservationsUsd: this.deps.reservations(intent.profileId, latest.revision), keySpendLimit: latest.current.keySpendLimit };
          return { now, allowance: lastAllowance };
        } });
      const now = this.deps.clock.now();
      if (!prepared || !lastAllowance || controller.signal.aborted || this.deps.blocked(chatId) || now >= deadline) return notSent;
      // Re-read shared reservations synchronously; dispatch registers the flight before yielding.
      if (warmReservationDenial({ ...lastAllowance, outstandingReservationsUsd: this.deps.reservations(intent.profileId, current.revision) },
        null, prepared.decision.reservationUsd)) return notSent;
      dispatched = true;
      const result = await this.deps.dispatch(chatId, intent.branchId, prepared.candidate, controller, transport, current.current.profile, prepared.decision, now, deadline - now, prepared.classify);
      return result ? { outcome: result.outcome, costUsd: result.row?.cost ?? null, cachedTokens: result.row?.cacheReadTokens ?? null } : notSent;
    };
    const running = run().catch(() => dispatched ? { ...notSent, outcome: "unknown" as const } : notSent);
    const done = Promise.race([completion.promise, running]).then((result) => {
      cancelTimer();
      if (!dispatched && this.pending.get(chatId) === controller) this.pending.delete(chatId);
      if (this.entries.get(chatId) === entry) {
        entry.state = undefined;
        entry.intent = { ...entry.intent, actionId: randomUUID() };
        entry.lastResult = result;
        this.deps.changed(chatId, intent.branchId, intent.profileId, result, intent);
      }
      else if (!dispatched) this.deps.changed(chatId, intent.branchId, intent.profileId, undefined, intent);
      return result;
    });
    void running.then((result) => {
      if (this.pending.get(chatId) === controller) this.pending.delete(chatId);
      if (controller.signal.aborted && this.entries.get(chatId) === entry && (result.costUsd !== null || result.cachedTokens !== null)) {
        entry.lastResult = result;
        this.deps.changed(chatId, intent.branchId, intent.profileId, result, intent);
      }
      else if (controller.signal.aborted) this.deps.changed(chatId, intent.branchId, intent.profileId, undefined, intent);
    });
    return { actionId: intent.actionId, done };
  }
}
