import { randomUUID } from "node:crypto";
import type { OpenRouterDispatch, OpenRouterRequestStore } from "@vibe-tavern/db";
import { log, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import type { OpenRouterReceiptSink, ProviderExecutionInput } from "../../infrastructure/ai/provider-execution-types.js";

type MeteredDispatch = Omit<OpenRouterDispatch, "requestId" | "sentAt"> & { sentAt: number };

export class OpenRouterMetering {
  constructor(private readonly requests: OpenRouterRequestStore) {}

  /** A request belongs to a profile credential and purpose, never to a generated message. */
  dispatch(attempt: MeteredDispatch): OpenRouterReceiptSink {
    const requestId = randomUUID();
    this.requests.dispatch({ ...attempt, requestId, sentAt: new Date(attempt.sentAt).toISOString() });
    return ({ sentAt: _sentAt, ...receipt }) => {
      try {
        this.requests.settle(requestId, receipt);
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
    openRouterDispatch: (attempt) => metering.dispatch({ ...attempt, providerProfileId, keyRevision, chatId, branchId, purpose: "chat" }),
  };
}
