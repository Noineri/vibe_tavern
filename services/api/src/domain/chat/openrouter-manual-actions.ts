import { createHash, randomUUID } from "node:crypto";
import { brandId, GENERATION_MODE, PROVIDER_AUTH_KIND, resolveProviderAuthorization, type ChatId, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import type { ChatOpenRouterManualWarmNotSentReason, ChatOpenRouterManualWarmOutcome, ChatOpenRouterManualWarmProviderError, ChatOpenRouterManualWarmUnavailableReason } from "@vibe-tavern/api-contracts";
import type { OpenRouterRequest, StoreContainer } from "@vibe-tavern/db";
import type { OpenRouterObservation, OpenRouterPreparedReplay } from "../../infrastructure/ai/provider-execution-types.js";
import { FLEX_BUDGET_MS } from "../../infrastructure/ai/openrouter-flex-retry.js";
import type { OpenRouterEndpointsRefresh } from "../providers/openrouter-endpoints-mirror.js";
import type { ProviderFetch } from "../providers/provider-fetch-factory.js";
import { isOfficialOpenRouterApiBaseUrl } from "../providers/provider-transport.js";
import { prepareManualDispatch } from "./openrouter-manual-dispatch.js";
import type { ManualWarmMedia } from "./openrouter-manual-warm-prepare.js";
import type { ManualReplayIntent } from "./openrouter-manual-replay.js";
import type { ApprovedManualReplay, ObservedReplayOutcome, WarmDispatchResult } from "./openrouter-warm-replay-schedule.js";

/** The manual warm's settlement as the Quota route reports it: OpenRouter's statistics alone — the
 * reported cached count and the reported cost, never a local estimate and never an invented zero.
 * `provider-error` carries the provider's own failure answer; a request that was not sent carries
 * no statistics at all — unless the preparation itself refused it, and then it names why
 * (`notSentReason`, ORR-108): the warm runs no describe or transcribe step (owner ruling
 * 2026-12-18), so those stays-unsent causes are named instead of silently folded into the plain
 * not-sent line. */
export type ManualActionResult =
  | { outcome: Exclude<ChatOpenRouterManualWarmOutcome, "provider-error" | "not-sent">; costUsd: string | null; cachedTokens: number | null }
  | { outcome: "provider-error"; costUsd: string | null; cachedTokens: number | null; providerError: ChatOpenRouterManualWarmProviderError }
  | { outcome: "not-sent"; costUsd: null; cachedTokens: null; notSentReason?: ChatOpenRouterManualWarmNotSentReason };
type Current = { profile: StoredProviderProfileWithAuthorization };
/** The absence the scope read itself can name without assembling anything (ORR-108): the two
 * conditions the resolver sees — a non-RP chat and no active provider profile. The scope adds
 * `unsupported-profile` on top; the union of all three is the contract's. */
export type ManualScopeAbsence = { unavailable: Extract<ChatOpenRouterManualWarmUnavailableReason, "non-rp-chat" | "no-profile"> };
type PreparedInput = Parameters<typeof prepareManualDispatch>[0];
type Message = NonNullable<Awaited<ReturnType<StoreContainer["messages"]["getLastMessage"]>>>;
/** One scope answer: the action's bound inputs, the first absence the scope read can name
 * (ORR-108), or `undefined` — no offer and no name, when the chat or the active branch moved
 * under the read and nothing user-facing can be claimed. */
type Scope = {
  current: Current;
  message: Message | null;
  binding: string;
  model: string;
  route: string;
  revision: string;
  authority: string;
  history: string;
};
type ScopeAnswer = Scope | { unavailable: ChatOpenRouterManualWarmUnavailableReason } | undefined;
export interface OpenRouterManualActionsDeps {
  chatRuntime: PreparedInput["chatRuntime"];
  clock: { now(): number; schedule(at: number, run: () => void): () => void };
  /** Validity of the local route catalogue for a manual warm; the pin accepts a catalogue observed
   * no earlier than now minus this window. */
  catalogueValidMs: number;
  resolveCurrent(scope: { chatId: string; branchId: string }): Promise<Current | ManualScopeAbsence | null>;
  authority(chatId: string): Promise<string | null>;
  lastMessage(branchId: string): Promise<Message | null>;
  selectedVariant(messageId: string): Promise<{ id: string } | null>;
  /** The branch's history stamp (branchHistoryStamp over its message rows): a change
   *  to any earlier message, to any variant, to the branch or to the history's shape
   *  moves the binding, so a mutation during a preparation ends the request not sent
   *  and a readiness read after one re-mints the action (owner ruling 2026-12-18). */
  historyStamp(branchId: string): Promise<string>;
  /** The attachment media seam the warm's serialization needs (openrouter-manual-warm-prepare.ts),
   *  resolved once per click's scope profile: the model's image-input capability over the
   *  profile's cached catalogue facts plus the send path's asset loader. Absent — a branch with
   *  attachments stays unsent; nothing is stripped to make a warm possible. */
  media?(profile: Current["profile"]): Promise<ManualWarmMedia | undefined>;
  blocked(chatId: string): boolean;
  resolveFetch(profile: Current["profile"]): Promise<ProviderFetch | undefined>;
  /** Where one manual click's catalogue comes from: the local snapshot while valid, otherwise exactly one
   * keyless lookup; null when no verified catalogue is available, so nothing is sent. Only a pinned
   * click consults it — a verified pin needs a verified catalogue, an Auto click needs no catalogue
   * (ORR-109) and is never asked. */
  catalogue(model: string, transport: ProviderFetch, signal: AbortSignal, now: number): Promise<OpenRouterEndpointsRefresh | null>;
  dispatch(chatId: string, branchId: string, candidate: OpenRouterPreparedReplay, controller: AbortController, transport: ProviderFetch, profile: Current["profile"],
    decision: ApprovedManualReplay, now: number, timeoutMs: number, authority: string, history: string, classify: (value: unknown, receipt: OpenRouterObservation) => ObservedReplayOutcome):
    Promise<WarmDispatchResult | undefined>;
  changed(chatId: string, branchId: string, profileId: string, result?: ManualActionResult, intent?: ManualReplayIntent): void;
}
type Entry = { intent: ManualReplayIntent; binding: string; state?: "pending"; lastResult?: ManualActionResult };
const notSent: Extract<ManualActionResult, { outcome: "not-sent" }> = { outcome: "not-sent", costUsd: null, cachedTokens: null };
const deadlineUnknown = { outcome: "unknown", costUsd: null, cachedTokens: null } as const;
const cancelledAfterDispatch = { outcome: "cancelled", costUsd: null, cachedTokens: null } as const;
/** The user's cancel's answer: the action id that was cancelled and its outcome, read back at once. */
type CancelAnswer = { actionId: string; outcome: "not-sent" | "cancelled" };
type CancelStop = () => CancelAnswer | undefined;
const sameIntent = (a: ManualReplayIntent, b: ManualReplayIntent) => a.actionId === b.actionId && a.requestId === b.requestId
  && a.branchId === b.branchId && a.profileId === b.profileId && a.model === b.model && a.route === b.route;

/** The binding's stamp of the branch's history (owner ruling 2026-12-18): the id,
 * position and update time of every message row on the branch. The store bumps a
 * message row's `updatedAt` on every content, variant and attachment write to it
 * (editMessage, addVariant, selectVariant, deleteVariant, updateMessageAttachments)
 * and a write that adds or removes rows changes the id set — so this list moves on
 * every history mutation, including the store-level paths that reach neither the
 * adapter's invalidation nor the binding's other inputs. */
export function branchHistoryStamp(messages: ReadonlyArray<Pick<Message, "id" | "position" | "updatedAt">>): string {
  return createHash("sha256").update(JSON.stringify(messages.map(({ id, position, updatedAt }) => [id, position, updatedAt]))).digest("hex");
}

/** Process-local, single-use actions bound to the branch's current state and prompt authority. */
export class OpenRouterManualActions {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, AbortController>();
  private readonly cancelStops = new Map<string, CancelStop>();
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
  /** The user's cancel of the pending manual action (owner ruling 2026-12-18). Before dispatch the
   * request ends not sent, with no charge; after dispatch the transport is aborted and the request
   * ends as `cancelled` — a charge the provider still reports stays under the original request. The
   * controller leaves `pending` at once, the entry stays and rotates its action id, so the result is
   * read back and the button is free. Nothing happens when no pending action matches the intent. */
  cancelManualReplay(chatId: string, intent: ManualReplayIntent): CancelAnswer | undefined {
    const entry = this.entries.get(chatId);
    if (!entry || !sameIntent(entry.intent, intent)) return undefined;
    return this.cancelStops.get(chatId)?.();
  }
  dispose(): void {
    this.disposed = true;
    this.cancelStops.clear();
    for (const controller of this.pending.values()) controller.abort();
    this.entries.clear();
  }

  private async scope(chatId: string, branchId: string): Promise<ScopeAnswer> {
    const [resolved, authority, message, history] = await Promise.all([this.deps.resolveCurrent({ chatId, branchId }), this.deps.authority(chatId),
      this.deps.lastMessage(branchId), this.deps.historyStamp(branchId)]);
    // The absence the resolver itself names (ORR-108), in the packet's order first: a non-RP chat,
    // then no active provider profile. A bare null — the chat row or the active branch moved under
    // the read — is no offer and no name.
    if (resolved && "unavailable" in resolved) return { unavailable: resolved.unavailable };
    if (!resolved) return undefined;
    const current = resolved;
    const profile = current.profile;
    const model = profile.defaultModel;
    // The pinned route's tag, or the empty string for Auto (ORR-109): a model whose preference has
    // no `routeTag` — no preference object at all, or a null tag — sends the warm where OpenRouter
    // routes it, exactly as an ordinary generation under Auto does.
    const route = (model && profile.openRouterModelPreferences?.[model]?.routeTag) ?? "";
    const revision = "keyRevision" in profile ? profile.keyRevision : undefined;
    // No assistant-reply condition (owner ruling 2026-12-23): the warm is offered wherever an
    // ordinary generation can be sent from the chat, so an empty branch stands in the scope with
    // `message` undefined, and a present message only has to belong to this branch. No attachment
    // condition either (ORR-107, the same ruling): the warm is the request the generation sends,
    // attachments included, so an attachment anywhere on the branch withholds nothing. The binding
    // still hashes the message: in its JSON `undefined` serializes as `null` and a message as an
    // object, so an empty branch and a message can never collide.
    // A null authority is a store inconsistency or a race — the chat row or its character row
    // moved under the read (a chat cannot outlive its character: `chats.characterId` is `notNull`
    // with `onDelete: "cascade"`) — and no user-facing sentence can claim it, so it is no offer
    // and no name. A last message that does not belong to this branch is the same kind of
    // inconsistency and stays unnamed too.
    if (!authority) return undefined;
    if (message && (message.chatId !== chatId || message.branchId !== branchId)) return undefined;
    // The profile the request is built on: the official OpenRouter preset and address, Chat
    // Completions, an API key with its revision and the model. No pinned route is demanded (ORR-109):
    // the empty route is Auto, an ordinary request that needs no endpoint named.
    if (!model || typeof revision !== "string" || !revision || !profile.apiKey || profile.providerPreset !== "openrouter" || profile.generationMode !== GENERATION_MODE.chat
      || !isOfficialOpenRouterApiBaseUrl(profile.endpoint) || resolveProviderAuthorization(profile.authorization).authKind !== PROVIDER_AUTH_KIND.apiKey) return { unavailable: "unsupported-profile" };
    const variant = message ? await this.deps.selectedVariant(message.id) : undefined;
    const { apiKey: _apiKey, updatedAt: _updatedAt, openRouterModelPreferences: preferences, ...settings } = profile;
    const preference = preferences?.[model];
    const manualPreference = preference && Object.fromEntries(Object.entries(preference).filter(([key]) => !key.startsWith("warming")));
    const binding = createHash("sha256").update(JSON.stringify([branchId, message, variant?.id, authority, settings, manualPreference, history])).digest("hex");
    // The authority hash and the history stamp ride the scope result (the report's step 7): a
    // series started from the click reads its staleness against the inputs the dispatched prompt
    // was bound to, so neither leaves the action unused today.
    return { current, message, binding, model, route, revision, authority, history };
  }

  async getManualReplay(chatId: string, branchId: string): Promise<{
    intent: ManualReplayIntent; state?: "pending"; lastResult?: ManualActionResult;
  } | { unavailable: ChatOpenRouterManualWarmUnavailableReason } | undefined> {
    if (this.disposed || this.deps.blocked(chatId)) return undefined;
    const previous = this.entries.get(chatId);
    const scope = await this.scope(chatId, branchId);
    if (this.disposed || this.deps.blocked(chatId)) return undefined;
    if (this.entries.get(chatId) !== previous && (!scope || "unavailable" in scope || this.entries.get(chatId)?.binding !== scope.binding)) return undefined;
    // An absence is handed out with the other answers (ORR-108): a stale entry for this branch is
    // dropped the same way, and the quota projection renders the named cause.
    if (scope && "unavailable" in scope) {
      if (previous?.intent.branchId === branchId && !this.pending.has(chatId)) this.entries.delete(chatId);
      return { unavailable: scope.unavailable };
    }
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
      entry = { binding: scope.binding, intent: { actionId: randomUUID(), requestId: scope.message?.id ?? null, branchId,
        profileId: scope.current.profile.id, model: scope.model, route: scope.route } };
      this.entries.set(chatId, entry);
    }
    return { intent: entry.intent, ...(entry.state ? { state: entry.state } : {}), ...(entry.lastResult ? { lastResult: entry.lastResult } : {}) };
  }

  async startManualReplay(chatId: string, intent: ManualReplayIntent) {
    const entry = this.entries.get(chatId);
    if (!entry || !sameIntent(entry.intent, intent) || this.disposed || this.busy(chatId)) return undefined;
    const current = await this.scope(chatId, intent.branchId);
    if (!current || !("binding" in current) || current.binding !== entry.binding || this.entries.get(chatId) !== entry || !sameIntent(entry.intent, intent)
      || this.disposed || this.busy(chatId)) return undefined;
    const controller = new AbortController();
    this.pending.set(chatId, controller);
    entry.state = "pending";
    this.deps.changed(chatId, intent.branchId, intent.profileId, undefined, intent);
    const deadline = this.deps.clock.now() + FLEX_BUDGET_MS;
    const completion = Promise.withResolvers<ManualActionResult>();
    let dispatched = false;
    // The user's cancel goes through this closure so the outcome can be answered at once from the
    // dispatch state only the running action knows.
    let cancelResult: ManualActionResult | undefined;
    const stop: CancelStop = () => {
      if (this.pending.get(chatId) !== controller) return undefined;
      const result = dispatched ? cancelledAfterDispatch : notSent;
      cancelResult = result;
      controller.abort();
      return { actionId: intent.actionId, outcome: result.outcome };
    };
    this.cancelStops.set(chatId, stop);
    const cancelTimer = this.deps.clock.schedule(deadline, () => controller.abort());
    // The request stops owning the chat the moment the controller aborts — by the deadline, by the
    // user's cancel, by foreground work, by a branch change or by dispose — whatever was dispatched
    // (owner ruling 2026-12-18): the action is free for the next click while the transport may still
    // run on, and the ledger alone keeps whatever the transport later reports.
    controller.signal.addEventListener("abort", () => {
      if (this.pending.get(chatId) === controller) this.pending.delete(chatId);
      completion.resolve(cancelResult ?? (dispatched ? deadlineUnknown : notSent));
    }, { once: true });
    const valid = async () => {
      if (controller.signal.aborted || this.disposed || this.deps.blocked(chatId) || this.entries.get(chatId) !== entry) return undefined;
      const current = await this.scope(chatId, intent.branchId);
      return !controller.signal.aborted && !this.disposed && !this.deps.blocked(chatId) && this.entries.get(chatId) === entry
        && current && "binding" in current && current.binding === entry.binding ? current : undefined;
    };
    const run = async (): Promise<ManualActionResult> => {
      const before = await valid();
      if (!before) return notSent;
      const transport = await this.deps.resolveFetch(before.current.profile) ?? fetch;
      if (!await valid()) return notSent;
      // Only a pinned click consults the catalogue (ORR-109): a verified pin needs a verified
      // catalogue — no verified catalogue, no paid request, the pin is never asserted against an
      // unverified view — while an Auto click goes straight to the preparation and is never asked.
      const catalogue = intent.route !== "" ? await this.deps.catalogue(intent.model, transport, controller.signal, this.deps.clock.now()) : null;
      const current = await valid();
      if (!current || (intent.route !== "" && !catalogue)) return notSent;
      // One clock reading after the catalogue step dates the pin's verification and bounds how old the
      // catalogue may be: the pin accepts it as an observation no older than the local-catalogue window.
      const catalogueAt = this.deps.clock.now();
      // The attachment media seam resolves once per click, on the fresh scope's profile.
      const media = this.deps.media ? await this.deps.media(current.current.profile) : undefined;
      const prepared = await prepareManualDispatch({ chatId: brandId<ChatId>(chatId), branchId: intent.branchId, message: current.message ?? null,
        profile: current.current.profile, chatRuntime: this.deps.chatRuntime, media,
        route: catalogue ? { refresh: catalogue, pricesFreshSince: catalogueAt - this.deps.catalogueValidMs } : undefined, now: catalogueAt,
        revalidate: async () => {
          const latest = await valid();
          const now = this.deps.clock.now();
          if (!latest || now >= deadline) return null;
          return { now };
        } });
      const now = this.deps.clock.now();
      if (!prepared || controller.signal.aborted || this.deps.blocked(chatId) || now >= deadline) return notSent;
      // A named preparation refusal (ORR-108) settles the not-sent result with its reason; every
      // older cause — a changed authority, a missing catalogue, the deadline, an abort — keeps the
      // bare one.
      if ("notSentReason" in prepared) return { ...notSent, notSentReason: prepared.notSentReason };
      dispatched = true;
      const result = await this.deps.dispatch(chatId, intent.branchId, prepared.candidate, controller, transport, current.current.profile, prepared.decision, now, deadline - now,
        current.authority, current.history, prepared.classify);
      // Assembled from the settled row's cost and cacheReadTokens — the provider's statistics; a
      // provider error additionally carries the provider's own failure answer from the dispatch.
      return result ? (result.outcome === "provider-error"
        ? { outcome: "provider-error", costUsd: result.row?.cost ?? null, cachedTokens: result.row?.cacheReadTokens ?? null, providerError: result.providerError }
        : { outcome: result.outcome, costUsd: result.row?.cost ?? null, cachedTokens: result.row?.cacheReadTokens ?? null }) : notSent;
    };
    const running = run().catch(() => dispatched ? deadlineUnknown : notSent);
    const done = Promise.race([completion.promise, running]).then((result) => {
      cancelTimer();
      if (this.cancelStops.get(chatId) === stop) this.cancelStops.delete(chatId);
      if (this.pending.get(chatId) === controller) this.pending.delete(chatId);
      if (this.entries.get(chatId) === entry) {
        entry.state = undefined;
        entry.intent = { ...entry.intent, actionId: randomUUID() };
        entry.lastResult = result;
        this.deps.changed(chatId, intent.branchId, intent.profileId, result, intent);
      }
      else if (!dispatched) this.deps.changed(chatId, intent.branchId, intent.profileId, undefined, intent);
      return result;
    });
    // No late-settlement handler on `running`: a transport that settles after the abort writes nothing
    // on any action — the ledger keeps the charge exactly once, under the request and branch that sent
    // it, and nothing else shows it (owner ruling 2026-12-18).
    return { actionId: intent.actionId, done };
  }
}
