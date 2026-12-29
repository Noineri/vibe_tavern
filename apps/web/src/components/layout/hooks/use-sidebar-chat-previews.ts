import { useEffect, useRef, useState, useSyncExternalStore } from "react";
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
  const idsKey = JSON.stringify([...new Set(chatIds)]);
  const revisionsKey = useSnapshotStore((state) => JSON.stringify(
    [JSON.parse(idsKey).map((chatId: string) => [chatId, state.previewRevisions[chatId] ?? 0, state.chatsById[chatId] ?? null]), state.activeChat, state.activeBranch?.id, state.character, state.persona],
  ));
  const regexVersion = useSyncExternalStore(subscribeActiveRegexInvalidation, getActiveRegexInvalidationVersion, getActiveRegexInvalidationVersion);
  const scope = JSON.stringify([enabled, characterId ?? null, idsKey, revisionsKey, regexVersion]);
  const epoch = useRef({ scope, value: 0 });
  if (epoch.current.scope !== scope) {
    epoch.current = { scope, value: epoch.current.value + 1 };
  }
  const readEpoch = epoch.current.value;
  const [result, setResult] = useState<{ epoch: number; previews: PreviewMap }>({ epoch: -1, previews: EMPTY_PREVIEWS });

  useEffect(() => {
    if (!enabled) return;
    const ids: string[] = JSON.parse(idsKey);
    if (ids.length === 0) return;
    const abortController = new AbortController();
    let cancelled = false;
    void (async () => {
      const previews: PreviewMap = {};
      try {
        for (let offset = 0; offset < ids.length; offset += 64) {
          const response = await fetchSidebarChatPreviews({
            chatIds: ids.slice(offset, offset + 64),
            ...(characterId ? { characterId } : {}),
          }, abortController.signal);
          if (cancelled) return;
          for (const preview of response.previews) {
            if (ids.slice(offset, offset + 64).includes(preview.chatId)) previews[preview.chatId] = preview;
          }
        }
        if (!cancelled) setResult({ epoch: readEpoch, previews });
      } catch {
        if (!cancelled) setResult({ epoch: readEpoch, previews: EMPTY_PREVIEWS });
      }
    })();
    return () => { cancelled = true; abortController.abort(); };
  }, [enabled, idsKey, characterId, scope, readEpoch]);

  return enabled && result.epoch === readEpoch ? result.previews : EMPTY_PREVIEWS;
}
