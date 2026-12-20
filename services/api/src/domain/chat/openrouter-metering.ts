import { randomUUID } from "node:crypto";
import type { OpenRouterDispatch, OpenRouterRequest, OpenRouterRequestStore } from "@vibe-tavern/db";
import { log, type ChatBranchId, type ChatId, type EventBus } from "@vibe-tavern/domain";
import type { OpenRouterForegroundCandidate, OpenRouterObservation, OpenRouterReceiptSink, ProviderExecutionInput } from "../../infrastructure/ai/provider-execution-types.js";

type MeteredDispatch = Omit<OpenRouterDispatch, "requestId" | "sentAt"> & { sentAt: number; model?: string; warmCandidate?: OpenRouterForegroundCandidate };
type ForegroundCapture = (chatId: string, requestId: string, candidate: OpenRouterForegroundCandidate | undefined) => void;

export class OpenRouterMetering {
  constructor(
    private readonly requests: OpenRouterRequestStore,
    private readonly events?: EventBus,
  ) {}

  notifyManualWarmState(chatId: string, branchId: string | null, providerProfileId: string): void {
    this.notifyChatUpdated({ chatId, branchId, providerProfileId, purpose: "warm" });
  }

  private notifyChatUpdated(attempt: Pick<MeteredDispatch, "chatId" | "branchId" | "providerProfileId" | "purpose">): void {
    if (!attempt.chatId || !this.events) return;
    this.events.emit("chat.notification", {
      chatId: attempt.chatId,
      kind: "openrouter.quota.updated",
      providerProfileId: attempt.providerProfileId,
      branchId: attempt.branchId,
      purpose: attempt.purpose,
    });
  }

  private foregroundCapture?: ForegroundCapture;
  private readonly foregroundSettlements = new Set<(chatId: string, requestId: string, receipt: OpenRouterObservation) => void>();

  observeForegroundDispatch(capture: ForegroundCapture): () => void {
    this.foregroundCapture = capture;
    return () => { if (this.foregroundCapture === capture) this.foregroundCapture = undefined; };
  }

  observeForegroundSettlement(observer: (chatId: string, requestId: string, receipt: OpenRouterObservation) => void): () => void {
    this.foregroundSettlements.add(observer);
    return () => { this.foregroundSettlements.delete(observer); };
  }

  cacheReceipts(chatId: string) { return this.requests.listByChat(chatId); }

  /** Warm rows of the given credential revisions across every chat — the key-pooled view the
   * automatic warming limits read (owner ruling 2026-12-18). With an observation time only the
   * rows a reading does not yet reflect come back; the query owns the between-readings predicate. */
  warmCharges(keyRevisions: readonly string[], unreflectedSinceMs?: number): OpenRouterRequest[] {
    return this.requests.listWarmCharges(keyRevisions, unreflectedSinceMs);
  }

  /** One ledger row by id — the actual input tokens of a previous dispatch are read back from it. */
  receipt(requestId: string): OpenRouterRequest | null {
    return this.requests.get(requestId);
  }

  /** A request belongs to a profile credential and purpose, never to a generated message. */
  dispatch(attempt: MeteredDispatch): OpenRouterReceiptSink {
    return this.begin(attempt).settle;
  }

  begin(attempt: MeteredDispatch): { requestId: string; settle: OpenRouterReceiptSink } {
    const requestId = randomUUID();
    const { model, warmCandidate, ...dispatch } = attempt;
    const inserted = this.requests.dispatch({ ...dispatch, requestId, sentAt: new Date(attempt.sentAt).toISOString() });
    if (attempt.purpose === "chat" && attempt.chatId) this.foregroundCapture?.(attempt.chatId, requestId, warmCandidate);
    if (inserted) this.notifyChatUpdated(attempt);
    const settle: OpenRouterReceiptSink = ({ sentAt: _sentAt, ...receipt }) => {
      try {
        // Cache facts (policy, requested TTL, prefix identity, route tag) ride the receipt
        // contract and persist here at settle; the model comes from the metering dispatch
        // input (dispatch-time context — the observation contract stays model-free).
        const settled = this.requests.settle(requestId, { ...receipt, ...(receipt.cachePolicy ? { cacheModel: model } : {}) });
        if (settled) {
          if (attempt.purpose === "chat" && attempt.chatId) {
            for (const observer of this.foregroundSettlements) {
              try { observer(attempt.chatId, requestId, { sentAt: _sentAt, ...receipt }); }
              catch (error) { log.tag("openrouter-metering").error("Foreground settlement observer failed: %s", error instanceof Error ? error.message : String(error)); }
            }
          }
          this.notifyChatUpdated(attempt);
        }
      } catch (error) {
        log.tag("openrouter-metering").error("Failed to settle request %s: %s", requestId, error instanceof Error ? error.message : String(error));
      }
    };
    return { requestId, settle };
  }
}

export function withOpenRouterChatMetering(
  metering: OpenRouterMetering | undefined,
  scope: { generationBranch(chatId: ChatId): ChatBranchId | undefined },
  chatId: ChatId,
  input: ProviderExecutionInput,
): ProviderExecutionInput {
  if (!metering || !input.rpRouting) return input;
  const { profile } = input;
  if (!("keyRevision" in profile) || typeof profile.keyRevision !== "string") return input;
  // Use the revision of the resolved credential, not a second lookup after a possible rotation.
  const { id: providerProfileId, keyRevision } = profile;
  const branchId = scope.generationBranch(chatId) ?? null;
  return {
    ...input,
    openRouterDispatch: (attempt) => metering.dispatch({ ...attempt, providerProfileId, keyRevision, chatId, branchId, purpose: "chat", model: input.model }),
  };
}
