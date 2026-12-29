import type { ChatId } from "@vibe-tavern/domain";
import type { AppSnapshot } from "../../api/types.js";
import { invalidateActiveContextPreview } from "../context-preview-store.js";
import { useChatStore } from "../chat-store.js";
import { useSnapshotStore } from "../snapshot-store.js";

// Single canonical backend snapshot cache.
export function syncSnapshot(snapshot: AppSnapshot): void {
  useSnapshotStore.getState().ingestSnapshot(snapshot);
  // Drop the cached live preview for the now-active (chatId, branchId) so the
  // lazy hydration refetches after a prompt-affecting mutation (message/variant/
  // summary/objective/memory/persona-switch edits). This is the action-boundary
  // seam, not the canonical store — `ingestSnapshot` itself never guesses
  // derived-query semantics. On branch fork/activate the active branch changed,
  // so this drops the new branch's (likely absent) entry — a harmless no-op; on
  // re-visiting a trace-less branch it may trigger one redundant background
  // refetch, accepted as a minor correct inefficiency.
  invalidateActiveContextPreview();
}

export function syncSelectedCharacterFromSnapshot(snapshot: AppSnapshot): void {
  const characterId = snapshot.character?.id ?? snapshot.activeChat?.characterId ?? null;
  if (characterId) {
    useChatStore.getState().setSelectedCharacterId(characterId);
  }
}

/** A background completion must not navigate: returning to its chat refetches it. */
export function syncChatSnapshotIfActive(chatId: ChatId, snapshot: AppSnapshot): void {
  // Read after the request settles, since the user may switch while it is in flight.
  if (useChatStore.getState().activeChatId !== chatId) return;
  syncSnapshot(snapshot);
  syncSelectedCharacterFromSnapshot(snapshot);
}
