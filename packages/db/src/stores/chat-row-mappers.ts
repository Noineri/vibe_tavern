import type { chats, chatBranches } from '../db-schema.js';
import {
  normalizeAutoSummaryConfig,
  normalizeInsightsConfig,
  normalizeObjectiveState,
  type CoauthorContextLink,
} from '@vibe-tavern/domain';
import type { Chat, ChatBranch } from './chat-store.js';

export function mapChatRow(row: typeof chats.$inferSelect): Chat {
  return {
    id: row.id,
    characterId: row.characterId,
    personaId: row.personaId,
    title: row.title,
    summary: row.summary,
    messageHistoryLimit: row.messageHistoryLimit,
    autoSummaryConfig: normalizeAutoSummaryConfig(safeParseJson(row.autoSummaryConfigJson)),
    insightsConfig: normalizeInsightsConfig(safeParseJson(row.insightsConfigJson)),
    insightsObjectiveState: normalizeObjectiveState(safeParseJson(row.insightsObjectiveStateJson)),
    status: row.status as Chat['status'],
    mode: row.mode as Chat['mode'],
    selectedGreetingIndex: row.selectedGreetingIndex,
    activeBranchId: row.activeBranchId,
    promptPresetId: row.promptPresetId,
    scriptState: safeParseScriptState(row.scriptStateJson),
    coauthorContextLinks: parseContextLinks(row.coauthorContextLinksJson),
    coauthorModuleId: row.coauthorModuleId,
    dynamicPrompt: row.dynamicPrompt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function mapRowBranch(row: typeof chatBranches.$inferSelect): ChatBranch {
  return {
    id: row.id,
    chatId: row.chatId,
    parentBranchId: row.parentBranchId,
    forkedFromMessageId: row.forkedFromMessageId,
    label: row.label,
    loreActivationState: safeParseJson(row.loreActivationStateJson),
    createdAt: row.createdAt,
  };
}

function safeParseJson(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text || '{}');
  } catch {
    return {};
  }
}

/** Parse the co-author pinned-context column. Never throws — falls back to [].
 *  CE-C1: the column now stores a typed `CoauthorContextLink[]`, but legacy
 *  rows (CA-13) hold a bare `string[]` of lorebook ids; lift those to
 *  `[{targetType:"lorebook",targetId}]` so pre-existing chats keep their
 *  bound lorebooks without a migration. Malformed entries are dropped. */
function parseContextLinks(text: string): CoauthorContextLink[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: CoauthorContextLink[] = [];
  for (const entry of parsed) {
    // Legacy CA-13 row: bare lorebook id string.
    if (typeof entry === 'string') {
      if (entry) out.push({ targetType: 'lorebook', targetId: entry });
      continue;
    }
    // CE-C1 typed link.
    if (entry && typeof entry === 'object'
      && (entry.targetType === 'character' || entry.targetType === 'persona'
        || entry.targetType === 'lorebook' || entry.targetType === 'script')
      && typeof entry.targetId === 'string') {
      out.push({ targetType: entry.targetType, targetId: entry.targetId });
    }
  }
  return out;
}

function safeParseScriptState(text: string): Record<string, Record<string, unknown>> {
  try {
    return JSON.parse(text || '{}');
  } catch {
    return {};
  }
}
