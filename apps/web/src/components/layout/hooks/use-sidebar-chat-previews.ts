import { useShallow } from "zustand/react/shallow";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { SidebarChatPreviewResponse } from "@vibe-tavern/api-contracts";
import { fetchSidebarChatPreviews } from "../../../api/sidebar-chat-preview-api.js";
import { subscribeActiveRegexInvalidation, getActiveRegexInvalidationVersion } from "../../../hooks/use-active-regex-presets.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";

export interface SidebarChatPreviewOptions {
  readonly enabled: boolean;
  readonly chatIds: readonly string[];
  readonly characterId?: string | null;
}

type Preview = SidebarChatPreviewResponse["previews"][number];
type PreviewMap = Record<string, Preview>;
const EMPTY_PREVIEWS: PreviewMap = {};

export function useSidebarChatPreviews({ enabled, chatIds, characterId }: SidebarChatPreviewOptions): PreviewMap {
  const idsKey = enabled ? JSON.stringify([...new Set(chatIds)]) : "[]";
  const ids = useMemo<string[]>(() => JSON.parse(idsKey), [idsKey]);
  // Snapshot ingestion retains unchanged rows. Streaming deltas must not walk
  // character cards, serialize chat state or restart a pending preview request.
  const inputs = useSnapshotStore(useShallow((state) => {
    if (!ids.length) return [];
    const revisions = ids.map((id) => state.previewRevisions[id] ?? 0);
    const chats = ids.map((id) => state.chatsById[id]);
    return [state.activeChat, state.activeBranch?.id, state.character, state.persona, ...revisions, ...chats];
  }));
  const regexVersion = useSyncExternalStore(subscribeActiveRegexInvalidation, getActiveRegexInvalidationVersion, getActiveRegexInvalidationVersion);
  // A fresh identity on re-entry prevents an old result flashing after A → B → A.
  const scope = useMemo(() => ({ ids, characterId, inputs, regexVersion }), [ids, characterId, inputs, regexVersion]);
  const [result, setResult] = useState<{ scope: typeof scope; previews: PreviewMap } | null>(null);

  useEffect(() => {
    if (!scope.ids.length) {
      setResult(null);
      return;
    }
    const abortController = new AbortController();
    let cancelled = false;
    void (async () => {
      const previews: PreviewMap = {};
      try {
        for (let offset = 0; offset < scope.ids.length; offset += 64) {
          const batch = scope.ids.slice(offset, offset + 64);
          const response = await fetchSidebarChatPreviews({
            chatIds: batch,
            ...(scope.characterId ? { characterId: scope.characterId } : {}),
          }, abortController.signal);
          if (cancelled) return;
          for (const preview of response.previews) {
            if (batch.includes(preview.chatId)) previews[preview.chatId] = preview;
          }
        }
        if (!cancelled) setResult({ scope, previews });
      } catch {
        if (!cancelled) setResult({ scope, previews: EMPTY_PREVIEWS });
      }
    })();
    return () => { cancelled = true; abortController.abort(); };
  }, [scope]);

  return result?.scope === scope ? result.previews : EMPTY_PREVIEWS;
}
