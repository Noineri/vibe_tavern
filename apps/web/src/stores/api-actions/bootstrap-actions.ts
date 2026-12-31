import { bootstrapApp, updateUiSettings, type UiSettingsPatch } from "../../api/settings-api.js";
import { patchAgentKindSettings as defaultPatchAgentKindSettings } from "../../api/agent-kind-settings-api.js";
import { fetchChat } from "../../api/chat-api.js";
import { listPersonas } from "../../api/persona-api.js";
import type { AppSnapshot, AppCharacterEntry, PersonaRecord, UiSettingsRecord } from "../../api/types.js";
import type { AgentKindSettingsPatchRequest, AgentKindSettingsWire } from "@vibe-tavern/api-contracts";
import type { ChatId, PromptPresetDto } from "@vibe-tavern/domain";
import { useChatStore } from "../chat-store.js";
import { useSnapshotStore } from "../snapshot-store.js";
import { useNavigationStore } from "../navigation-store.js";
import { create } from "zustand";

export interface BootstrapData {
  initialChatId: ChatId | null;
  snapshot: AppSnapshot | null;
  isFirstRun: boolean;
  allCharacters: AppCharacterEntry[];
  promptPresets: PromptPresetDto[];
  uiSettings: UiSettingsRecord;
  /** Per-kind remembered model settings (SIDECHAT_PLAN SC-0d/0e) — keyed by
   *  kind id; the server always sends every REGISTERED kind (a kind without
   *  a row carries the legacy `ui_settings` copilot pair). The per-kind
   *  binding hook subscribes to its own entry. */
  agentKindSettings: Record<string, AgentKindSettingsWire>;
  isArmServer: boolean;
}

export interface BootstrapState {
  data: BootstrapData | null;
  personas: PersonaRecord[] | null;
  isLoading: boolean;
}

export const useBootstrapStore = create<BootstrapState>(() => ({
  data: null,
  personas: null,
  isLoading: false,
}));

export async function syncBootstrapSnapshotForActiveChat(
  boot: Pick<BootstrapData, "initialChatId" | "snapshot">,
  fetchSnapshot: (chatId: ChatId) => Promise<AppSnapshot> = fetchChat,
): Promise<void> {
  if (!boot.initialChatId || !boot.snapshot) return;

  const activeChatId = useChatStore.getState().activeChatId;
  if (!activeChatId || activeChatId === boot.initialChatId) {
    useSnapshotStore.getState().ingestSnapshot(boot.snapshot);
    return;
  }

  try {
    const activeSnapshot = await fetchSnapshot(activeChatId);
    if (
      useChatStore.getState().activeChatId === activeChatId &&
      activeSnapshot.activeChat?.id === activeChatId
    ) {
      useSnapshotStore.getState().ingestSnapshot(activeSnapshot);
    }
  } catch {
    // Leave the existing active snapshot intact; callers that delete or
    // switch chats manage activeChatId explicitly before bootstrapping.
  }
}

let messageEditorSelectionRevision = 0;

/** Invalidate settings snapshots that started before an editor selection changed. */
export function recordMessageEditorSelectionChange(): void {
  messageEditorSelectionRevision += 1;
}

function preserveNewerMessageEditorSelection(
  settings: UiSettingsRecord,
  current: UiSettingsRecord | undefined,
  revisionAtStart: number,
): UiSettingsRecord {
  if (!current || revisionAtStart === messageEditorSelectionRevision) return settings;
  return {
    ...settings,
    messageEditorProviderId: current.messageEditorProviderId,
    messageEditorModelName: current.messageEditorModelName,
  };
}

export async function fetchBootstrapAction(options?: { silent?: boolean; skipSnapshotSync?: boolean }): Promise<void> {
  if (!options?.silent) useBootstrapStore.setState({ isLoading: true });
  const revisionAtStart = messageEditorSelectionRevision;
  try {
    const boot = await bootstrapApp();
    const currentSettings = useBootstrapStore.getState().data?.uiSettings;
    const appliedBoot = {
      ...boot,
      uiSettings: preserveNewerMessageEditorSelection(boot.uiSettings, currentSettings, revisionAtStart),
    };

    // Update the bootstrap store with the new data
    useBootstrapStore.setState({ data: appliedBoot });

    // Sync snapshot if present into the canonical snapshot store.
    // Bootstrap always returns the server's initial chat, but the frontend may
    // already have a different active chat. Never let a silent/global bootstrap
    // overwrite the active snapshot with another chat, or AppShell will briefly
    // see activeChat.id !== activeChatId and render the empty/select state.
    //
    // `skipSnapshotSync` is for callers that already hold the authoritative
    // snapshot for the active chat (e.g. character import returns the new
    // chat's snapshot directly) and only need the global lists refreshed.
    // Without this, a race emerges: the server moves initialChatId to the new
    // chat while activeChatId still points at the old one, so
    // syncBootstrapSnapshotForActiveChat re-fetches the OLD chat and clobbers
    // the just-imported snapshot.
    if (!options?.skipSnapshotSync) {
      await syncBootstrapSnapshotForActiveChat(boot);
    }

    // Assuming useChatStore is used to set the active chat ID during bootstrap
    if (boot.initialChatId && !useChatStore.getState().activeChatId) {
      useChatStore.getState().setActiveChatId(boot.initialChatId);
    }
  } finally {
    if (!options?.silent) useBootstrapStore.setState({ isLoading: false });
  }
}

export async function fetchPersonasAction(): Promise<void> {
  const personas = await listPersonas();
  useBootstrapStore.setState({ personas });
}

/**
 * Patch one or more UI settings fields on the server and atomically merge the
 * returned record into the live bootstrap store, so modal/top-bar/input
 * subscribers update immediately without a full bootstrap refetch. Accepts
 * explicit null to clear a field (e.g. coauthor binding reset).
 */
/**
 * Patch one agent kind's remembered model settings on the server and merge
 * the returned row into the live bootstrap store's per-kind map (SIDECHAT_PLAN
 * SC-0e), so only that kind's subscribers update — a sibling assistant keeps
 * its own choice. Accepts explicit null to clear a field. Store reads go
 * through `useBootstrapStore.getState()` — render closures hold pre-action
 * state.
 */
export async function patchAgentKindSettingsAction(
  kind: string,
  patch: AgentKindSettingsPatchRequest,
  updateFn: (kind: string, input: typeof patch) => Promise<AgentKindSettingsWire> = defaultPatchAgentKindSettings,
): Promise<AgentKindSettingsWire> {
  const updated = await updateFn(kind, patch);
  const current = useBootstrapStore.getState().data;
  if (current) {
    useBootstrapStore.setState({ data: { ...current, agentKindSettings: { ...current.agentKindSettings, [kind]: updated } } });
  }
  return updated;
}

export async function patchUiSettingsAction(
  patch: UiSettingsPatch,
  updateFn: typeof updateUiSettings = updateUiSettings,
): Promise<UiSettingsRecord> {
  const updatesEditorSelection = "messageEditorProviderId" in patch || "messageEditorModelName" in patch;
  if (updatesEditorSelection) recordMessageEditorSelectionChange();
  const revisionAtStart = messageEditorSelectionRevision;
  const updated = await updateFn(patch);
  if (updatesEditorSelection) recordMessageEditorSelectionChange();
  const current = useBootstrapStore.getState().data;
  if (current) {
    const uiSettings = updatesEditorSelection
      ? updated
      : preserveNewerMessageEditorSelection(updated, current.uiSettings, revisionAtStart);
    useBootstrapStore.setState({ data: { ...current, uiSettings } });
  }
  return updated;
}
