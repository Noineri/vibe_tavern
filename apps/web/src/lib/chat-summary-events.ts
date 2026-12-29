import type { ChatNotification } from "@vibe-tavern/domain";

export type ChatSummaryBusEvent =
  | ChatNotification
  | { readonly chatId: string; readonly kind: "summary.gap" };

/** Live fanout from the unified notification client, not a second transport
 * or a persisted event cache. Modal listeners exist only while their scope is open. */
const listeners = new Set<(event: ChatSummaryBusEvent) => void>();

export function publishChatSummaryEvent(event: ChatSummaryBusEvent): void {
  for (const listener of listeners) listener(event);
}

export function subscribeChatSummaryEvents(listener: (event: ChatSummaryBusEvent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
