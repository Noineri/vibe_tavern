import { randomUUID } from "node:crypto";
import { isOpenRouterMoney } from "@vibe-tavern/domain";
import type { OpenRouterRequest } from "@vibe-tavern/db";
import type { OpenRouterPreparedReplay } from "../../infrastructure/ai/provider-execution-types.js";

export interface ManualReplayCapture {
  readonly actionId: string;
  readonly candidate: OpenRouterPreparedReplay;
  readonly foreground: OpenRouterRequest & { branchId: string };
  readonly authority: string;
}

export function matchingReplayForeground(candidate: OpenRouterPreparedReplay, row: OpenRouterRequest | undefined): row is ManualReplayCapture["foreground"] {
  return !!row?.branchId && row.purpose === "chat" && !!row.generationId && isOpenRouterMoney(row.cost)
    && Number.isSafeInteger(row.inputTokens) && (row.inputTokens ?? 0) > 0 && !!row.provider
    && row.pinMismatch !== true && row.serviceTier === candidate.serviceTier && (row.endpointTag === null || row.endpointTag === candidate.routeTag)
    && row.providerProfileId === candidate.providerProfileId && row.keyRevision === candidate.keyRevision;
}

/** Process-local only. Retain the newest successful capture per chat and evict oldest first by count and byte budget. */
export class OpenRouterManualCaptures {
  private readonly entries = new Map<string, { bytes: number; capture: ManualReplayCapture }>();
  private bytes = 0;

  constructor(private readonly maxEntries = 24, private readonly maxBytes = 32 * 1024 * 1024) {}

  get(chatId: string): ManualReplayCapture | undefined { return this.entries.get(chatId)?.capture; }

  keep(chatId: string, candidate: OpenRouterPreparedReplay, row: OpenRouterRequest | undefined, authority: string | null | undefined): void {
    this.discard(chatId);
    const echo = candidate.manualEcho;
    if (!authority || !echo || !matchingReplayForeground(candidate, row) || row.chatId !== chatId
      || row.provider !== echo.provider || (row.endpointTag === null && !echo.tagMayBeOmitted)) return;
    const bytes = 2 * candidate.messagesBytes.length + 2 * JSON.stringify(candidate.settings).length;
    if (bytes > this.maxBytes) return;
    this.entries.set(chatId, { bytes, capture: { actionId: randomUUID(), candidate, foreground: row, authority } });
    this.bytes += bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.discard(oldest.value);
    }
  }

  discard(chatId: string): void {
    const entry = this.entries.get(chatId);
    if (entry) this.bytes -= entry.bytes;
    this.entries.delete(chatId);
  }

  clear(): void { this.entries.clear(); this.bytes = 0; }
}
