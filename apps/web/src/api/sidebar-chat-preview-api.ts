import type { SidebarChatPreviewRequest, SidebarChatPreviewResponse } from "@vibe-tavern/api-contracts";
import { client } from "./client.js";
import { unwrapRpc } from "./unwrap.js";

export async function fetchSidebarChatPreviews(
  request: SidebarChatPreviewRequest,
  signal: AbortSignal,
): Promise<SidebarChatPreviewResponse> {
  const response = await client.api.chats["sidebar-previews"].$post(
    { json: request },
    { init: { signal } },
  );
  return unwrapRpc(response);
}
