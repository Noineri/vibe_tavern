import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { getT } from "../../../i18n/locale-helpers.js";
import { getPendingMessageEditorSelection, saveMessageEditorSelection } from "./message-editor-selection-persistence.js";
import { useProviderDataStore } from "../../../stores/provider-data-store.js";
import { fetchProviderModelsAction } from "../../../stores/api-actions/provider-actions.js";
import { streamAiAssistant } from "../../../api/ai-assistant-api.js";
import { patchUiSettingsAction } from "../../../stores/api-actions/bootstrap-actions.js";
import type { AiAssistantRequestBody } from "../../../api/types.js";

/** SUM-5: the secondary-model contexts that own a ui_settings persistence
 *  pair. "summary" is consumed by the Memory tab directly (it is not an
 *  ai-assistant runner consumer); the runner serves the other two. */
export type SecondaryModelContext = "ai-assistant" | "message-editor" | "summary";

/** MAE-22 wire shape: metadata the backend attaches to the stream `done`
 *  chunk for message-editor completions. `null` fields mean the backend
 *  emitted a bare `{ type: "done" }` (no metadata) — existing modes. */
export interface AiAssistantDoneMetadata {
  modelId: string | null;
  promptPresetId: string | null;
  finishReason: string | null;
}

export interface AiAssistantRunnerParams {
  isOpen: boolean;
  seedProviderId: string;
  seedModelName: string;
  persistSelection: boolean;
  /** SUM-5: which ui_settings context slot the persisted selection writes.
   *  "ai-assistant" (default) keeps the legacy pair; "message-editor" owns
   *  its own pair so the two modals stop sharing one slot. */
  persistContext?: SecondaryModelContext;
  onPartialJson?: (json: Record<string, unknown>) => void;
}

export interface AiAssistantRunner {
  providerId: string;
  modelName: string;
  providerModels: Array<{ id: string; label?: string }>;
  selectedProfile: ReturnType<typeof useProviderDataStore.getState>["profiles"][number] | undefined;
  streaming: boolean;
  streamedOutput: string;
  streamedReasoning: string;
  error: string | null;
  doneMetadata: AiAssistantDoneMetadata | null;
  handleProviderChange: (id: string) => void;
  handleModelChange: (id: string) => void;
  runStream: (request: AiAssistantRequestBody) => Promise<void>;
  stop: () => void;
  resetStreamState: () => void;
}

type ModelOption = { id: string; label?: string };

function extractModelList(response: unknown): ModelOption[] {
  if (response && typeof response === "object" && "models" in response) {
    const models = response.models;
    if (Array.isArray(models)) {
      return models.filter(
        (m): m is ModelOption =>
          m !== null && typeof m === "object" && typeof m.id === "string",
      );
    }
  }
  return [];
}

export function useAiAssistantRunner({
  isOpen,
  seedProviderId,
  seedModelName,
  persistSelection,
  persistContext = "ai-assistant",
  onPartialJson,
}: AiAssistantRunnerParams): AiAssistantRunner {
  const providerProfiles = useProviderDataStore((s) => s.profiles);

  const [providerId, setProviderId] = useState("");
  const providerIdRef = useRef("");
  const [modelName, setModelName] = useState("");
  const [providerModels, setProviderModels] = useState<ModelOption[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [streamedOutput, setStreamedOutput] = useState("");
  const [streamedReasoning, setStreamedReasoning] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [doneMetadata, setDoneMetadata] = useState<AiAssistantDoneMetadata | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const onPartialJsonRef = useRef(onPartialJson);
  useEffect(() => {
    onPartialJsonRef.current = onPartialJson;
  });

  useEffect(() => {
    if (!isOpen) return;
    const pending = persistSelection && persistContext === "message-editor" ? getPendingMessageEditorSelection() : null;
    const provider = pending?.providerId ?? seedProviderId;
    providerIdRef.current = provider;
    setProviderId(provider);
    setModelName(pending?.modelName ?? seedModelName);
  }, [isOpen, seedProviderId, seedModelName, persistContext, persistSelection]);

  useEffect(() => {
    if (!providerId) {
      setProviderModels([]);
      return;
    }
    let cancelled = false;
    void fetchProviderModelsAction(providerId).then((response: unknown) => {
      if (!cancelled) setProviderModels(extractModelList(response));
    });
    return () => {
      cancelled = true;
    };
  }, [providerId]);

  const persistModelSelection = useCallback(
    (pId: string, mName: string | null) => {
      if (!persistSelection) return;
      // patchUiSettingsAction also refreshes the bootstrap store, so the next
      // open re-seeds from what was saved, not from the page-load snapshot.
      if (persistContext === "message-editor") {
        const modelName = mName ?? "";
        saveMessageEditorSelection(pId, modelName, () => {
          toast.error(getT()("message_editor_selection_save_error"));
        });
        return;
      }
      void patchUiSettingsAction({
        aiAssistantProviderId: pId || null,
        aiAssistantModelName: mName,
      }).catch(() => {});
    },
    [persistSelection, persistContext],
  );

  const handleProviderChange = useCallback(
    (id: string) => {
      providerIdRef.current = id;
      setProviderId(id);
      setModelName("");
      persistModelSelection(id, null);
    },
    [persistModelSelection],
  );

  const handleModelChange = useCallback(
    (id: string) => {
      setModelName(id);
      const selectedProvider = persistContext === "message-editor" ? providerIdRef.current : providerId;
      persistModelSelection(selectedProvider, id || null);
    },
    [providerId, persistContext, persistModelSelection],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
    setStreaming(false);
  }, []);

  const resetStreamState = useCallback(() => {
    setStreamedOutput("");
    setStreamedReasoning("");
    setError(null);
    setDoneMetadata(null);
  }, []);

  const runStream = useCallback(
    async (request: AiAssistantRequestBody) => {
      persistModelSelection(providerId, modelName || null);
      setError(null);
      setStreamedOutput("");
      setStreamedReasoning("");
      setDoneMetadata(null);
      setStreaming(true);

      const ac = new AbortController();
      abortRef.current = ac;

      try {
        for await (const chunk of streamAiAssistant(request, { signal: ac.signal })) {
          if (chunk.type === "reasoning" && chunk.text) {
            setStreamedReasoning((prev) => prev + chunk.text);
          }
          if (chunk.type === "text" && chunk.text) {
            setStreamedOutput((prev) => prev + chunk.text);
          }
          if (chunk.type === "partial_json" && chunk.json) {
            onPartialJsonRef.current?.(chunk.json);
          }
          if (chunk.type === "error" && chunk.error) {
            setError(chunk.error);
            setStreaming(false);
            return;
          }
          if (chunk.type === "done") {
            setDoneMetadata({
              modelId: chunk.modelId ?? null,
              promptPresetId: chunk.promptPresetId ?? null,
              finishReason: chunk.finishReason ?? null,
            });
            setStreaming(false);
            return;
          }
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name !== "AbortError") {
          setError(String(err));
        }
        setStreaming(false);
      }
    },
    [providerId, modelName, persistModelSelection],
  );

  const selectedProfile = providerProfiles.find((p) => p.id === providerId);

  return {
    providerId,
    modelName,
    providerModels,
    selectedProfile,
    streaming,
    streamedOutput,
    streamedReasoning,
    error,
    doneMetadata,
    handleProviderChange,
    handleModelChange,
    runStream,
    stop,
    resetStreamState,
  };
}
