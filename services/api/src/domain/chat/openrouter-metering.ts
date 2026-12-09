import { randomUUID } from "node:crypto";
import type { OpenRouterDispatch, OpenRouterRequestStore } from "@vibe-tavern/db";
import { log, type ChatBranchId, type ChatId, type EventBus } from "@vibe-tavern/domain";
import type { OpenRouterReceiptSink, ProviderExecutionInput } from "../../infrastructure/ai/provider-execution-types.js";

type MeteredDispatch = Omit<OpenRouterDispatch, "requestId" | "sentAt"> & { sentAt: number; model?: string };

export class OpenRouterMetering {
  constructor(
    private readonly requests: OpenRouterRequestStore,
    private readonly events?: EventBus,
  ) {}

  private notifyChatUpdated(attempt: MeteredDispatch): void {
    if (!attempt.chatId || !this.events) return;
    this.events.emit("chat.notification", {
      chatId: attempt.chatId,
      kind: "openrouter.quota.updated",
      providerProfileId: attempt.providerProfileId,
      branchId: attempt.branchId,
      purpose: attempt.purpose,
    });
  }

  /** A request belongs to a profile credential and purpose, never to a generated message. */
  dispatch(attempt: MeteredDispatch): OpenRouterReceiptSink {
    const requestId = randomUUID();
    const { model, ...dispatch } = attempt;
    const inserted = this.requests.dispatch({ ...dispatch, requestId, sentAt: new Date(attempt.sentAt).toISOString() });
    if (inserted) this.notifyChatUpdated(attempt);
    return ({ sentAt: _sentAt, ...receipt }) => {
      try {
        // Cache facts (policy, requested TTL, prefix identity, route tag) ride the receipt
        // contract and persist here at settle; the model comes from the metering dispatch
        // input (dispatch-time context — the observation contract stays model-free).
        const settled = this.requests.settle(requestId, { ...receipt, ...(receipt.cachePolicy ? { cacheModel: model } : {}) });
        if (settled) this.notifyChatUpdated(attempt);
      } catch (error) {
        log.tag("openrouter-metering").error("Failed to settle request %s: %s", requestId, error instanceof Error ? error.message : String(error));
      }
    };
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
