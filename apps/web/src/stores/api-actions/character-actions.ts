import { archiveCharacter, createCharacter, deleteCharacter, duplicateCharacter, exportCharacter, unarchiveCharacter, updateCharacter, uploadCharacterAvatar, activateCharacterVersion, createCharacterVersion, deleteCharacterVersion, listCharacterVersions, renameCharacterVersion } from "../../api/character-api.js";
import { exportPromptTrace } from "../../api/chat-api.js";
import { exportChat, exportChatJsonl, type DownloadedChatExport } from "../../api/chat-export-api.js";
import type { ChatExportFormat } from "@vibe-tavern/domain";
import { importJson } from "../../api/import-api.js";
import type { AppCharacterVersion, AppSnapshot, ImportJsonResponse } from "../../api/types.js";
import { brandId, type ChatId } from "@vibe-tavern/domain";
import { useSnapshotStore } from "../snapshot-store.js";
import { invalidateActiveContextPreview } from "../context-preview-store.js";
import { useChatStore } from "../chat-store.js";
import { fetchBootstrapAction } from "./bootstrap-actions.js";
import { fetchChat } from "../../api/chat-api.js";
import { invalidateActiveRegexPresets } from "../../hooks/use-active-regex-presets.js";

// ---------------------------------------------------------------------------
// Character Actions
// ---------------------------------------------------------------------------

export async function saveCharacterAction(input: {
  characterId: string;
  patch: Parameters<typeof updateCharacter>[1];
}): Promise<void> {
  const snapshot = await updateCharacter(input.characterId, input.patch);
  useSnapshotStore.getState().ingestSnapshot(snapshot);
  // Character fields feed prompt layers — drop the cached live preview so lazy
  // hydration refetches (its response no longer embeds it).
  invalidateActiveContextPreview();
}

export async function createCharacterAction(
  input: Parameters<typeof createCharacter>[0]
): Promise<{ snapshot?: AppSnapshot; activeChatId: string }> {
  const result = await createCharacter(input);
  if (result.snapshot) {
    useSnapshotStore.getState().ingestSnapshot(result.snapshot);
  }
  // Activate the new character's initial chat. createFromScratch returns
  // snapshot = getSnapshot(createdChatId), so the snapshot's activeChat IS the
  // new chat — we only align the chat store's activeChatId. Mirrors
  // createChatAction (create-then-activate).
  useChatStore.getState().setActiveChatId(brandId<ChatId>(result.activeChatId));
  // Refresh global lists only. See importCharacterAction for why the active
  // snapshot sync is skipped (skipSnapshotSync): a syncing bootstrap could
  // re-fetch and clobber this just-written authoritative snapshot.
  await fetchBootstrapAction({ silent: true, skipSnapshotSync: true });
  return result;
}

export async function archiveCharacterAction(characterId: string): Promise<void> {
  await archiveCharacter(characterId);
  void fetchBootstrapAction({ silent: true });
}

export async function unarchiveCharacterAction(characterId: string): Promise<void> {
  await unarchiveCharacter(characterId);
  void fetchBootstrapAction({ silent: true });
}

export async function deleteCharacterAction(characterId: string): Promise<void> {
  await deleteCharacter(characterId);
  // Clear active chat/snapshot so AppShell shows placeholder instead of ghost chat
  useChatStore.getState().setActiveChatId(null);
  useSnapshotStore.getState().clear();
  void fetchBootstrapAction({ silent: true });
}

export async function avatarUploadAction(input: {
  file: File;
  originalFile?: File | null;
  characterId: string;
  chatId: ChatId;
}): Promise<void> {
  // Folder-resident upload (CFS migration): the crop is written to
  // {id}/avatar.{ext} (thumbnail, small slots) and the uncropped original to
  // {id}/avatar-full.{ext} (large slots: preview, editor). When originalFile is
  // absent (single-image upload) only the thumbnail is stored and large slots
  // fall back to it server-side.
  await uploadCharacterAvatar(input.characterId, input.file, input.originalFile ?? undefined);
  // Refresh bootstrap; syncBootstrapSnapshotForActiveChat re-fetches the active
  // chat's snapshot if it differs from bootstrap's initial chat, so the open
  // chat header picks up the new avatarExt.
  await fetchBootstrapAction({ silent: true });
}

export async function importCharacterAction(input: {
  fileName: string;
  jsonText?: string;
  monolithText?: string;
  chatId?: ChatId;
  importEmbeddedBook?: boolean;
  // Card `regex_scripts` Profile master switch (RXU-24): forwarded as-is —
  // omitted stays omitted, the server boundary owns the default (off).
  enableImportedRegexProfile?: boolean;
}): Promise<ImportJsonResponse> {
  const result = await importJson(input);
  if (result.snapshot) {
    useSnapshotStore.getState().ingestSnapshot(result.snapshot);
  }
  // Refresh global lists (allCharacters, promptPresets, personas) WITHOUT
  // syncing the active snapshot: the import response already holds the new
  // chat's authoritative snapshot, and the caller (handleImportFiles) writes
  // it. A fire-and-forget bootstrap here used to race the caller's
  // writeSnapshot — the server had moved initialChatId to the new chat while
  // activeChatId still pointed at the old one, so syncBootstrapSnapshotForActiveChat
  // re-fetched and ingested the OLD chat, corrupting the store.
  await fetchBootstrapAction({ silent: true, skipSnapshotSync: true });
  // A card import may have persisted an embedded regex_scripts Profile
  // bundle (RXU-23/24) — the chat-side resolved-presets cache must not keep
  // serving the pre-import union (owner report 2026-10-09: new rules needed
  // a page reload to appear).
  invalidateActiveRegexPresets();
  return result;
}

// ---------------------------------------------------------------------------
// Export Actions
// ---------------------------------------------------------------------------

export async function exportCharacterAction(characterId: string): Promise<Record<string, unknown>> {
  return await exportCharacter(characterId);
}

export async function duplicateCharacterAction(characterId: string): Promise<ImportJsonResponse & { disabledImportedScripts: number }> {
  const result = await duplicateCharacter(characterId);
  void fetchBootstrapAction({ silent: true });
  return result;
}

// ---------------------------------------------------------------------------
// Character Version Actions (VTF Phase 3)
// ---------------------------------------------------------------------------

/** List versions. Server lazily bootstraps an implicit "Base" if none exist. */
export async function listCharacterVersionsAction(characterId: string): Promise<AppCharacterVersion[]> {
  return await listCharacterVersions(characterId);
}

/** Branch: snapshot current root into the old active version, flip a new one active. */
export async function createCharacterVersionAction(characterId: string, title: string): Promise<AppCharacterVersion> {
  const version = await createCharacterVersion(characterId, title);
  // No snapshot reload — the new version starts as an identical copy of the
  // current root, so the open draft stays valid and editable.
  return version;
}

/** Activate a version: folder swap + flag flip, then reload the active snapshot. */
export async function activateCharacterVersionAction(characterId: string, versionId: string): Promise<AppCharacterVersion> {
  const version = await activateCharacterVersion(characterId, versionId);
  // The active version's content now lives at the root; reload the open chat's
  // snapshot so the editor reflects it. Only ingest if the user hasn't since
  // switched chats (avoids clobbering a different chat's state).
  const activeChatId = useChatStore.getState().activeChatId;
  if (activeChatId) {
    const snapshot = await fetchChat(activeChatId);
    if (useChatStore.getState().activeChatId === activeChatId) {
      useSnapshotStore.getState().ingestSnapshot(snapshot);
      // Version swap rewrote the character's prompt content — drop the cached
      // live preview so lazy hydration refetches.
      invalidateActiveContextPreview();
    }
  }
  return version;
}

/** Rename a version's title without touching content. */
export async function renameCharacterVersionAction(characterId: string, versionId: string, title: string): Promise<AppCharacterVersion> {
  return await renameCharacterVersion(characterId, versionId, title);
}

/** Delete a non-active version (refuses the active one server-side). */
export async function deleteCharacterVersionAction(characterId: string, versionId: string): Promise<void> {
  await deleteCharacterVersion(characterId, versionId);
}

export async function exportChatAction(chatId: ChatId, format: ChatExportFormat): Promise<DownloadedChatExport> {
  return await exportChat(chatId, format);
}

export async function exportChatJsonlAction(chatId: ChatId): Promise<string> {
  return await exportChatJsonl(chatId);
}

export async function exportPromptTraceAction(traceId: string): Promise<Record<string, unknown>> {
  return await exportPromptTrace(traceId);
}
