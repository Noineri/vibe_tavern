import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import * as buildConfig from "../build-config.js";
import { PROVIDER_PROFILE_GENERATION_DEFAULTS as D, PROVIDER_TYPE } from "@vibe-tavern/domain";
import type { RecoveryStatusResponse } from "@vibe-tavern/api";
import { fetchRecoveryStatus } from "../api/recovery-api.js";
import { fetchDataDirectoryRecoveryStatus, type FirstUseRecoveryStatus, type LocationRecoveryStatus } from "../api/data-directory-recovery-api.js";
import { getT } from "../i18n/locale-helpers.js";
import type { ConnectionState } from "../components/layout/app-shell-types.js";
import { normalizeOpenAiCompatibleBaseUrl } from "../openai-compatible.js";
import { useProviderStore, useChatStore } from "../stores/index.js";
import { useInterfaceSettingsStore } from "../stores/interface-settings-store.js";
import { useBootstrapStore, fetchBootstrapAction, fetchPersonasAction } from "../stores/api-actions/bootstrap-actions.js";
import { restoreNavigationSession } from "../stores/navigation-persistence.js";
import { useSnapshotStore } from "../stores/snapshot-store.js";
import { MESSAGE_WIDTH_MAP } from "../lib/local-storage.js";
import { useInterfaceTheme } from "./use-interface-theme.js";
import { useModelOracleEvents } from "./use-model-oracle-events.js";
import { extractTokenFromHash, saveMobileToken, clearMobileToken } from "../lib/mobile-token.js";

function createInitialConnectionState(): ConnectionState {
  const envDefaults = {
    providerLabel: buildConfig.DEFAULT_PROVIDER_LABEL,
    baseUrl: buildConfig.DEFAULT_BASE_URL,
    model: buildConfig.DEFAULT_MODEL,
  };
  const normalizedBaseUrl = normalizeOpenAiCompatibleBaseUrl(envDefaults.baseUrl);

  return {
    providerLabel: envDefaults.providerLabel,
    baseUrl: normalizedBaseUrl,
    apiKey: "",
    model: envDefaults.model,
    visionModel: "",
    activeProviderProfileId: null,
    hasStoredApiKey: false,
    status: "idle",
    error: "",
    models: [],
    providerType: PROVIDER_TYPE.openaiCompat,
    providerPreset: "",
    temperature: D.temperature,
    topP: D.topP,
    minP: D.minP,
    topK: D.topK,
    topA: D.topA,
    frequencyPenalty: D.frequencyPenalty,
    presencePenalty: D.presencePenalty,
    repetitionPenalty: D.repetitionPenalty,
    maxTokens: D.maxTokens,
    stopSequences: [...D.stopSequences],
    seed: D.seed,
    reasoningEffort: D.reasoningEffort,
    showReasoning: D.showReasoning,
    streamResponse: D.streamResponse,
    customSamplers: D.customSamplers,
  };
}

/**
 * What App draws after a failed bootstrap (SU-11/C1): while the one recovery
 * status request is in flight the hook is `checking` (the loading screen
 * stays up — the generic error must not flash first and be replaced a moment
 * later); `recovery`/`remote` hand the recovery screen its state; `idle`
 * means not recovery mode — the generic error exactly as before.
 */
export type RecoveryState =
	| { readonly kind: "idle" }
	| { readonly kind: "checking" }
	| { readonly kind: "recovery"; readonly status: RecoveryStatusResponse }
	| { readonly kind: "first-use"; readonly status: FirstUseRecoveryStatus }
	| { readonly kind: "location"; readonly status: LocationRecoveryStatus }
	| { readonly kind: "remote" };

/**
 * Thin bootstrap hook: loads persisted state, runs theme/CSS effects,
 * provides bootstrap query data for App.tsx loading/error screens.
 *
 * All business logic lives in sub-hooks:
 *   useChatController, useCharacterController, useProviderProfiles, usePresetController
 * Components import sub-hooks directly — not through this hook.
 */
export function useVibeTavernApp() {
  useInterfaceTheme();
  const [loadError, setLoadError] = useState("");
  const [recoveryState, setRecoveryState] = useState<RecoveryState>({ kind: "idle" });

  const isLoading = useBootstrapStore((s) => s.isLoading);
  const bootstrapData = useBootstrapStore((s) => s.data);
  useModelOracleEvents(Boolean(bootstrapData) && !isLoading && !loadError);

  const load = useCallback(async () => {
    setLoadError("");
    setRecoveryState({ kind: "idle" });
    try {
      // Extract mobile token from URL hash if present
      const hashToken = extractTokenFromHash();
      if (hashToken) {
        saveMobileToken(hashToken);
      }

      await Promise.all([
        fetchBootstrapAction(),
        fetchPersonasAction(),
      ]);

      // F5 restore (BUILD_MODE_F5_RESTORE_REPORT A): only after the INITIAL
      // bootstrap (silent re-bootstraps from imports/edits must not fight live
      // navigation), and only with an active chat — build without a character
      // has nothing to edit, so a chat-less session stays on play.
      restoreNavigationSession(useChatStore.getState().activeChatId !== null);
    } catch (err) {
      // If 401 and we have a stored token, it's invalid — clear it
      if (err instanceof Error && (err.message.includes("401") || err.message.includes("Unauthorized"))) {
        clearMobileToken();
      }
      const message = err instanceof Error ? err.message : getT()("could_not_load_app_state");
      // The server may be in recovery mode (SU-11/C1): ask it what happened
      // BEFORE the generic error may show — while this one request is in
      // flight the loading screen stays up (no error flash), then the answer
      // picks the screen. `none` means not recovery mode: the generic error
      // exactly as before, one extra request the only difference.
      setRecoveryState({ kind: "checking" });
      const status = await fetchRecoveryStatus();
      if (status.kind === "recovery") {
        // DS-14: the refused boot's NAMED state — the recovery app serves the
        // pre-store data-directory surface beside the old status (the same
        // direct-local law). Only the first-use choice replaces the generic
        // screen (the machine never makes the choice by itself); the location
        // states keep riding it until DS-14 part 2's screens land. A null
        // (no slice mounted — a start that failed rather than refused, or an
        // answer this build cannot trust) keeps the old screen exactly as
        // before.
        const named = await fetchDataDirectoryRecoveryStatus();
        if (named !== null) {
          // The named states have their own screens (DS-14): the first-use
          // choice its own, the five location/settings arms the named
          // screen of part 2. A null (no slice mounted — a start that
          // failed rather than refused, or an answer this build cannot
          // trust) keeps the old recovery screen exactly as before.
          if (named.state === "first_use") {
            setRecoveryState({ kind: "first-use", status: named });
          } else {
            setRecoveryState({ kind: "location", status: named });
          }
          return;
        }
        setRecoveryState({ kind: "recovery", status: status.status });
        return;
      }
      if (status.kind === "remote") {
        setRecoveryState({ kind: "remote" });
        return;
      }
      setRecoveryState({ kind: "idle" });
      setLoadError(message);
    }
  }, []);

  // Initial load
  useEffect(() => {
    void load();
  }, [load]);

  // Primitive snapshot facts for small idempotent sync effects.
  const messageOrder = useSnapshotStore((s) => s.messageOrder);
  const promptTrace = useSnapshotStore((s) => s.promptTrace);

  const editingMessageId = useChatStore((s) => s.editingMessageId);

  const settings = useInterfaceSettingsStore((s) => s.settings);

  // --- Bootstrap: connection defaults (preferences hydrate synchronously) ---
  useLayoutEffect(() => {
    useProviderStore.getState().setConnection(createInitialConnectionState());
  }, []);

  // --- Theme + CSS effects ---
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--mfs', `${settings.fontSize}px`);
    root.style.setProperty('--ui-fs', `${settings.uiFontSize}px`);
    root.style.setProperty('--mw', MESSAGE_WIDTH_MAP[settings.messageWidth]);
  }, [settings]);

  const promptTraceId = promptTrace?.id ?? null;

  // --- Keep selectedTraceId/editing state in sync with primitive snapshot facts ---
  useEffect(() => {
    // promptTrace is the single latest trace (history is lazy-loaded now,
    // TL-B2), so it is the only seed for selectedTraceId.
    const nextSelectedTraceId = promptTraceId ?? null;
    const chatState = useChatStore.getState();
    if (chatState.selectedTraceId !== nextSelectedTraceId) {
      chatState.setSelectedTraceId(nextSelectedTraceId);
    }

    if (!editingMessageId) return;
    const stillExists = messageOrder.includes(editingMessageId);
    if (!stillExists) {
      chatState.setEditingMessageId(null);
      if (chatState.editingDraft !== "") {
        chatState.setEditingDraft("");
      }
    }
  }, [promptTraceId, editingMessageId, messageOrder]);

  return {
    isLoading,
    loadError,
    recoveryState,
    retryLoad: load,
  };
}
