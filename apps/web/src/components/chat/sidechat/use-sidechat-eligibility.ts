import { selectSidechatServedChatModes } from "../../../api/agent-kind-served-modes.js";
import { useIsMobile } from "../../../hooks/use-mobile.js";
import { selectSidechatOwner } from "../../../lib/agent-host-navigation.js";
import { useBootstrapStore } from "../../../stores/api-actions/bootstrap-actions.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";

/** Shared eligibility and owner for the panel and its shell reservation. */
export function useSidechatEligibility(): {
  chatId: string | null;
  owner: ReturnType<typeof selectSidechatOwner>;
  eligible: boolean;
} {
  const isMobile = useIsMobile();
  const chatId = useSnapshotStore((state) => state.activeChat?.id ?? null);
  const chatMode = useSnapshotStore((state) => state.activeChat?.mode ?? "rp");
  const branchId = useSnapshotStore((state) => state.activeBranch?.id ?? null);
  const settings = useBootstrapStore((state) => state.data?.agentKindSettings);
  const owner = selectSidechatOwner(chatId === null ? null : { id: chatId }, branchId === null ? null : { id: branchId });
  const eligible = !isMobile && owner !== null && selectSidechatServedChatModes(settings).includes(chatMode);
  return { chatId, owner, eligible };
}
