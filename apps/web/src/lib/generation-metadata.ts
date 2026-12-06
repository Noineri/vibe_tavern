import { PROVIDER_AUTH_KIND, resolveCoauthorGenerationSettings, type ChatMode } from "@vibe-tavern/domain";
import type { ProviderProfileRecord } from "../api/types.js";
import { useCoauthorBindingState } from "../hooks/use-coauthor-provider-binding.js";
import { getT } from "../i18n/locale-helpers.js";
import { resolveCoauthorBinding } from "./coauthor-provider-binding.js";
import { resolveActiveModelEffectiveProfile } from "./effective-provider-profile.js";
import { capturePlanRecoveryTarget } from "./provider-plan-presentation.js";
import { useBootstrapStore } from "../stores/api-actions/bootstrap-actions.js";
import { useProviderDataStore } from "../stores/provider-data-store.js";
import { useProviderStore } from "../stores/provider-store.js";
import { useSnapshotStore } from "../stores/snapshot-store.js";

export interface GenerationMetadata {
  modelId: string | null;
  presetName: string | null;
}

function activeRoleplayProfile(profiles: readonly ProviderProfileRecord[]) {
  return profiles.find(({ isActive }) => isActive);
}

/** Co-Author resolves its own connection/model, not the RP quick switch. */
export function useChatGenerationRoute() {
  const rpProfile = useProviderDataStore(({ profiles }) => activeRoleplayProfile(profiles));
  const mode = useSnapshotStore(({ activeChat }) => activeChat?.mode);
  const coauthor = useCoauthorBindingState();
  const streamResponse = useProviderStore(({ connection }) => connection.streamResponse);
  const profile = mode === "coauthor" ? coauthor.profile : rpProfile;
  // This selects the browser delivery route, not the plan's required upstream SSE.
  const planStreamResponse = useProviderDataStore(({ coauthorSettingsByProfile, modelSettingsByProfile }) => {
    if (profile?.authorization?.authKind !== PROVIDER_AUTH_KIND.chatgptPlan) return undefined;
    return mode === "coauthor"
      ? resolveCoauthorGenerationSettings(coauthorSettingsByProfile[profile.id]?.settings).streamResponse
      : resolveActiveModelEffectiveProfile(profile, profile.defaultModel, modelSettingsByProfile[profile.id]).streamResponse;
  });
  return {
    canSendViaActiveProfile: mode === "coauthor" ? coauthor.isReady : Boolean(rpProfile?.defaultModel),
    streamResponse: planStreamResponse ?? streamResponse,
  };
}

function readQuickSwitchBinding(mode?: ChatMode) {
  const { profiles, coauthorSettingsByProfile } = useProviderDataStore.getState();
  if (mode === "coauthor") {
    const profileId = useBootstrapStore.getState().data?.uiSettings.coauthorProviderId ?? null;
    return resolveCoauthorBinding({ coauthorProviderId: profileId,
      coauthorSettings: profileId ? coauthorSettingsByProfile[profileId] : undefined, profiles });
  }
  const profile = activeRoleplayProfile(profiles);
  return { profile, model: profile?.defaultModel || useProviderStore.getState().connection.model || null };
}

/** Snapshot the next-turn source at launch. A different chat's binding is
 * not inferred from the chat currently open on screen. */
export function captureGenerationPlanRecoveryTarget(chatId: string) {
  const chat = useSnapshotStore.getState().activeChat;
  return chat?.id === chatId ? capturePlanRecoveryTarget(readQuickSwitchBinding(chat.mode).profile) : undefined;
}

/** Snapshot the model and preset currently shown by the chat quick switches. */
export function captureQuickSwitchGenerationMetadata(chatId: string): GenerationMetadata {
  const chat = useSnapshotStore.getState().activeChat;
  const activeChat = chat?.id === chatId ? chat : null;
  const { model: modelId } = readQuickSwitchBinding(activeChat?.mode);
  const presetName = useBootstrapStore.getState().data?.promptPresets?.find((preset) => preset.id === activeChat?.promptPresetId)?.name
    ?? getT()("topbar_default");
  return { modelId, presetName };
}
