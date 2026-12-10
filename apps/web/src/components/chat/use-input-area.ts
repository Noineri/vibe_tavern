// Shared data layer for the chat input area. Both the desktop branch
// (InputArea.tsx) and the mobile branch (MobileInputArea.tsx) consume the
// same controllers / store reads / file handlers / token buckets so that the
// viewport fork stays a pure presentational split — no duplicated state, no
// divergent wiring.
//
// This hook is the "everything before the `if (isMobile)` check" from the
// pre-fork InputArea, formalised. UI-only state (dropdown open-flags and
// the mobile textarea auto-grow ref) is co-located with the branch
// that owns it; this hook holds only data + behaviour shared by both.

import { useCallback, useEffect, useMemo } from "react";
import { toast } from "sonner";
import type { PromptLayerDto } from "@vibe-tavern/domain";
import { effectiveContextBudget, resolvePerSendPrefillSupport } from "@vibe-tavern/domain";
import { useT } from "../../i18n/context.js";
import { useTokenCount } from "../../hooks/use-token-count.js";
import { useAttachmentDraft, VALID_AUDIO_TYPES } from "../../hooks/use-attachment-draft.js";
import { estimateAttachmentOverflow } from "../../hooks/attachment-overflow.js";
import { useImageRouteWarning } from "../../hooks/use-image-route-warning.js";
import { fetchChatImageRoute } from "../../api/image-route-api.js";
import { useChatController, diceSendBlockReason } from "../../hooks/use-chat-controller.js";
import { useCharacterController } from "../../hooks/use-character-controller.js";
import { useProviderProfiles } from "../../hooks/use-provider-profiles.js";
import { useProviderModels } from "../../hooks/use-provider-models.js";
import { usePresetController } from "../../hooks/use-preset-controller.js";
import { enqueueGenerateMore } from "../../hooks/use-generation-queue.js";
import { randomUUID } from "../../lib/uuid.js";
import { useChatStore, useProviderStore, useIsSending } from "../../stores/index.js";
import { useDiceLanes, useDiceStore } from "../../stores/dice-store.js";
import { useActiveTrace, useChatMeta, useActiveStreamingMessageId } from "../../stores/chat-selectors.js";
import { useBootstrapStore } from "../../stores/api-actions/bootstrap-actions.js";
import { uploadAsset } from "../../api/asset-api.js";

export function useInputArea() {
  const { t } = useT();

  // --- Sub-hooks ---
  const chat = useChatController();
  const character = useCharacterController();
  const provider = useProviderProfiles();
  const preset = usePresetController();
  const bootstrapData = useBootstrapStore((s) => s.data);

  // --- Store subscriptions ---
  const draft = useChatStore((s) => s.draft);
  const setDraft = useChatStore((s) => s.setDraft);
  const isSending = useIsSending();
  const activeChatId = useChatStore((s) => s.activeChatId);
  const chatMeta = useChatMeta();
  const connection = useProviderStore((s) => s.connection);

  const personas = useBootstrapStore((s) => s.personas) ?? [];
  const activePromptTrace = useActiveTrace(useChatStore((s) => s.selectedTraceId));
  // Owner ruling 2026-12-09: the background connection probe is diagnostic
  // only. Its failure colors the TopBar provider dot red but must NEVER gate
  // sending — the send itself surfaces real provider errors, and the probe
  // lands asynchronously, so gating on it killed the button "through time"
  // until a manual model-list refresh. The button needs a send TARGET: an
  // active profile with a default model; without one, handleSend's backstop
  // toasts the localized no-provider message on click.
  const hasSendTarget = provider.canSendViaActiveProfile;

  const activePersonaId = chatMeta?.persona?.id ?? null;
  const promptPresets = bootstrapData?.promptPresets ?? [];
  const activePromptPresetId = chatMeta?.activeChat.promptPresetId ?? null;
  // RP_QUICK_SWITCH_MODEL_SETTINGS_REPORT step 2: the counter's budget and max
  // output read the ACTIVE model's overlay-resolved effective settings (base
  // values when binding is OFF / no overlay row exists), not the raw base.
  // LS-1d: the effective context size mirrors the server's compaction budget
  // (contextBudget minus the tokenPadding safety margin), so meter percentages
  // match generation-time trimming.
  const effectiveProfile = provider.activeModelEffectiveProfile;
  const contextSize = effectiveContextBudget(effectiveProfile?.contextBudget, effectiveProfile?.tokenPadding) ?? 0;
  const maxTokens = effectiveProfile?.maxTokens ?? 0;
  const favoriteModels = provider.activeProviderProfile ? (provider.favoriteModelsByProfile[provider.activeProviderProfile.id] ?? []) : [];
  const activeModelId = provider.activeProviderProfile?.defaultModel ?? connection.model ?? null;

  // The provider's current model list for the active profile (cache-first —
  // the same source the Co-Author switch reads). Used to resolve the chosen
  // model's LIVE context length on a star quick-switch: never the favorite's
  // star-time snapshot (report step 1).
  const activeModelList = useProviderModels(provider.activeProviderProfile?.id ?? null);
  const handleSelectFavoriteModel = (modelId: string): void => {
    const profile = provider.activeProviderProfile;
    if (!profile) return;
    const contextLength = activeModelList.models.find((model) => model.id === modelId)?.contextLength;
    void provider.handleSelectFavoriteProviderModel(profile.id, modelId, contextLength);
  };

  // GMR (Generate-More Relocation): the in-flight streaming target for the
  // active chat. The composer's "Generate more" button (relocated from the
  // message header — see GENERATE_MORE_RELOCATION) enqueues another variant
  // onto THIS message. Null on idle → `showGenerateMore` is simply
  // `streamingMessageId !== null` (which also implies isSending, so the
  // Send/Cancel cluster is showing Cancel whenever this is true).
  const streamingMessageId = useActiveStreamingMessageId();
  const showGenerateMore = streamingMessageId !== null;
  // Snapshot model + preset as KEYS at enqueue time (Q1a — values resolve live
  // at pop). Same model resolution as the former MessageBlock handler: the
  // active provider profile's default model, falling back to the connection
  // model. Guarded — can't queue without a target message + model.
  const handleGenerateMore = (): void => {
    if (!streamingMessageId || !activeModelId) return;
    enqueueGenerateMore(streamingMessageId, activeModelId, activePromptPresetId);
  };

  // --- Attachments ---
  const addDraftAttachment = useChatStore((s) => s.addDraftAttachment);
  const draftAttachments = useChatStore((s) => s.draftAttachments);
  const removeDraftAttachment = useChatStore((s) => s.removeDraftAttachment);
  const attachmentDraft = useAttachmentDraft({
    attachments: draftAttachments,
    add: addDraftAttachment,
    remove: removeDraftAttachment,
    allowedKinds: ["image", "audio", "file"],
    getAttachments: () => useChatStore.getState().draftAttachments,
  });
  const imageRouteKey = JSON.stringify([activeChatId, provider.activeProviderProfile?.id, activeModelId, effectiveProfile?.visionModel]);
  const attachmentVisionWarning = useImageRouteWarning(draftAttachments, imageRouteKey, () =>
    activeChatId ? fetchChatImageRoute(activeChatId) : Promise.reject(new Error("No active chat")));

  /** Voice-record button landing (STT_PLAN ST-6): upload the recorded clip
   *  and add it as a voice-purpose audio draft attachment. Returns false on a
   *  rejection so the caller can surface the recorder/upload error. */
  const handleVoiceRecorded = useCallback(async (blob: Blob, durationMs: number): Promise<boolean> => {
    if (draftAttachments.length >= 5) {
      toast.error(t("max_attachments"));
      return false;
    }
    const mime = blob.type.split(";", 1)[0].trim().toLowerCase();
    if (!VALID_AUDIO_TYPES.includes(mime)) {
      toast.error(t("unsupported_audio_format"));
      return false;
    }
    const ext = mime === "audio/mpeg" || mime === "audio/mp3" ? "mp3"
      : mime === "audio/ogg" ? "ogg"
      : mime === "audio/mp4" || mime === "audio/x-m4a" || mime === "audio/m4a" ? "m4a"
      : mime === "audio/wav" || mime === "audio/x-wav" ? "wav"
      : mime === "audio/flac" ? "flac"
      : "webm";
    try {
      const { assetId } = await uploadAsset(new File([blob], `voice-message.${ext}`, { type: mime }));
      addDraftAttachment({
        id: randomUUID(),
        assetId,
        type: "audio",
        purpose: "voice",
        durationMs,
        name: t("voice_message_name"),
        mimeType: mime,
        sizeBytes: blob.size,
      });
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Upload failed");
      return false;
    }
  }, [draftAttachments.length, addDraftAttachment, t]);

  // --- Dice send gate (DICE-F3) ---
  // Subtractive-only: when Dice is disabled, the lane is absent/empty, or there
  // is nothing bindable, diceBlockReason is null and canSend is byte-identical
  // to before. Dice can only ever subtract from canSend, never add.
  const diceEnabled = chatMeta?.activeChat?.insightsConfig.diceEnabled ?? false;
  const diceMode = chatMeta?.activeChat?.insightsConfig.diceMode ?? "normal";
  const activeBranchId = chatMeta?.activeBranch?.id ?? null;
  const activeCharacterId = chatMeta?.activeChat?.characterId ?? null;
  // Establish the pending-lane scope for dice-enabled chats so the gate (and the
  // F6 panel) reads a loaded lane. No-op (no fetch) for non-dice chats.
  useEffect(() => {
    if (!diceEnabled || !activeChatId || !activeBranchId) return;
    useDiceStore.getState().setScope(activeChatId, activeBranchId);
  }, [diceEnabled, activeChatId, activeBranchId]);
  const diceLanes = useDiceLanes(diceEnabled ? activeChatId : null, activeBranchId);
  const activeDiceLane = diceEnabled && diceLanes ? diceLanes[diceMode] : null;
  const diceBlockReason = diceSendBlockReason(activeDiceLane, activePersonaId, activeCharacterId);

  // Not gated on connection.status — see hasSendTarget above (owner ruling
  // 2026-12-09): a draft + not sending + no dice block keeps the button
  // enabled; the click surfaces any real error itself.
  const canSend = Boolean(draft.trim() || draftAttachments.length > 0) && !isSending && diceBlockReason === null;

  // --- Token counting from backend prompt trace layers ---
  const TEMPORARY_TYPES = new Set(["chat_history", "compaction"]);
  const buckets = useMemo(() => {
    const layers: PromptLayerDto[] = activePromptTrace?.layers ?? [];
    let system = 0, character = 0, persona = 0, lore = 0, memory = 0, tools = 0, history = 0;
    for (const layer of layers) {
      if (!layer.enabled || layer.position === "hidden_system") continue;
      const tokens = layer.tokenCount;
      if (TEMPORARY_TYPES.has(layer.sourceType)) {
        history += tokens;
      } else {
        switch (layer.sourceType) {
          case "prompt_preset":           system += tokens; break;
          case "character_system_prompt": system += tokens; break;
          case "character":               character += tokens; break;
          case "persona":                 persona += tokens; break;
          case "lore_entry":              lore += tokens; break;
          case "summary_memory":          memory += tokens; break;
          case "retrieval_memory":        memory += tokens; break;
          case "tool_profile":            tools += tokens; break;
          default:                        system += tokens; break;
        }
      }
    }
    return { system, character, persona, lore, memory, tools, history };
  }, [activePromptTrace?.layers]);

  const inputTokens = useTokenCount(draft);
  const permanent = buckets.system + buckets.character + buckets.persona + buckets.lore + buckets.memory + buckets.tools;
  const totalUsed = permanent + buckets.history + inputTokens;
  const availableBudget = Math.max(0, contextSize - maxTokens);
  const attachmentOverflow = estimateAttachmentOverflow({ totalUsed, availableBudget, attachments: draftAttachments });
  const usageRatio = availableBudget > 0 ? totalUsed / availableBudget : 0;
  const tokenState: "ok" | "mid" | "warn" = usageRatio > 0.95 ? "warn" : usageRatio > 0.75 ? "mid" : "ok";

  return {
    t,
    chat, character, provider, preset,
    draft, setDraft, isSending, activeChatId, chatMeta, hasSendTarget,
    personas, activePersonaId, promptPresets, activePromptPresetId,
    contextSize, maxTokens, favoriteModels, activeModelId, handleSelectFavoriteModel,
    ...attachmentDraft, draftAttachments, handleVoiceRecorded,
    canSend, buckets, inputTokens, permanent, availableBudget, tokenState, attachmentOverflow, attachmentVisionWarning,
    showGenerateMore, handleGenerateMore,
    // LS-4b/LS-8: the per-send prefill entry point renders only when BOTH
    // gates pass — the shared fail-closed capability resolution in
    // @vibe-tavern/domain (local backends only, no cloud surfacing) AND the
    // active prompt preset's opt-in toggle (perSendPrefillEnabled, LS-8).
    perSendPrefillSupported: resolvePerSendPrefillSupport(
      provider.activeProviderProfile?.providerPreset,
      provider.activeProviderProfile?.endpoint,
    ).supported && (promptPresets.find((p) => p.id === activePromptPresetId)?.perSendPrefillEnabled ?? false),
  };
}

export type InputAreaData = ReturnType<typeof useInputArea>;
