// Scoped agent-session delete (SIDECHAT_SESSION_REMOVAL_REPORT, extended to
// all AgentShell hosts) — extracted sibling module beside
// experience-copilot-store.ts (which sits near the arch-gate size cap; same
// precedent as experience-copilot-turn-delete.ts and
// experience-copilot-message-edit.ts). Removes ONE thread inside the exact
// owner scope (chat triple or scriptId), captures attachment asset ids before
// the FK cascade removes its messages, and reconciles the active slot when
// the deleted session was active — all inside ONE synchronous transaction so
// no partial state or duplicate active row can ever land.

import { and, desc, eq, isNull, type SQL } from 'drizzle-orm';
import { brandId, parseStoredAttachments, type ExperienceCopilotThreadId } from '@vibe-tavern/domain';
import { experienceCopilotMessages, experienceCopilotThreads } from '../db-schema.js';
import type { AppDb } from '../db-connection.js';
import { mapThread, type ExperienceCopilotThread } from './experience-copilot-row-mappers.js';

/** Collaborators for {@link deleteChatSession} and {@link deleteScriptSession}
 *  — db handle only; deleting inserts nothing and preserves the promoted
 *  sibling's real updatedAt. */
export interface ChatSessionDeleteDeps {
  db: AppDb;
}

/** Outcome of {@link deleteChatSession} / {@link deleteScriptSession}. The
 *  adapter owns HTTP mapping (`missing` → 404) and post-commit physical asset
 *  cleanup using `assetIds`. */
export type ChatSessionDeleteResult =
  | {
      status: 'deleted';
      deletedThreadId: ExperienceCopilotThreadId;
      wasActive: boolean;
      /** Authoritative surviving sessions for the owner scope, newest first. */
      sessions: ExperienceCopilotThread[];
      /** Authoritative active session after reconciliation (null when no sibling survived). */
      activeThread: ExperienceCopilotThread | null;
      /** Attachment asset ids read from the deleted thread's messages prior to cascade delete. */
      assetIds: string[];
    }
  | { status: 'missing' };

function deleteScopedSession(
  deps: ChatSessionDeleteDeps,
  scope: SQL | undefined,
  threadId: string,
): ChatSessionDeleteResult {
  return deps.db.transaction((tx): ChatSessionDeleteResult => {
    const target = tx
      .select({ id: experienceCopilotThreads.id, archivedAt: experienceCopilotThreads.archivedAt })
      .from(experienceCopilotThreads)
      .where(and(eq(experienceCopilotThreads.id, threadId), scope))
      .get();
    if (!target) return { status: 'missing' };

    const messageRows = tx
      .select({ attachmentsJson: experienceCopilotMessages.attachmentsJson })
      .from(experienceCopilotMessages)
      .where(eq(experienceCopilotMessages.threadId, threadId))
      .all();
    const assetIds: string[] = [];
    for (const row of messageRows) {
      for (const attachment of parseStoredAttachments(row.attachmentsJson) ?? []) {
        assetIds.push(attachment.assetId);
      }
    }

    const wasActive = target.archivedAt === null;
    tx.delete(experienceCopilotThreads)
      .where(and(eq(experienceCopilotThreads.id, threadId), scope))
      .run();

    if (wasActive) {
      const fallback = tx
        .select({ id: experienceCopilotThreads.id })
        .from(experienceCopilotThreads)
        .where(scope)
        .orderBy(
          desc(experienceCopilotThreads.updatedAt),
          desc(experienceCopilotThreads.createdAt),
          desc(experienceCopilotThreads.id),
        )
        .limit(1)
        .get();
      if (fallback) {
        tx.update(experienceCopilotThreads)
          .set({ archivedAt: null })
          .where(eq(experienceCopilotThreads.id, fallback.id))
          .run();
      }
    }

    const surviving = tx
      .select()
      .from(experienceCopilotThreads)
      .where(scope)
      .orderBy(
        desc(experienceCopilotThreads.updatedAt),
        desc(experienceCopilotThreads.createdAt),
        desc(experienceCopilotThreads.id),
      )
      .all()
      .map((row) => mapThread(row));
    return {
      status: 'deleted',
      deletedThreadId: brandId<ExperienceCopilotThreadId>(threadId),
      wasActive,
      sessions: surviving,
      activeThread: surviving.find((session) => session.archivedAt === null) ?? null,
      assetIds,
    };
  });
}

/**
 * Delete ONE chat-owned session within the exact (chat, branch, kind) triple.
 * Wrong chat, wrong branch, wrong kind, script/draft rows, or an already-gone
 * thread all answer `{ status: 'missing' }` without touching any row.
 *
 * SQLite ON DELETE CASCADE removes owned messages (plus their search map rows
 * and FTS5 entries via triggers), context events, and review rounds. Branch
 * plans, story decks, sibling threads, other kinds, other branches, and the
 * chat itself survive. When deleting the active session, the most recently
 * updated surviving sibling (tie-broken by createdAt desc, id desc) is
 * promoted without altering its updatedAt; when none survives, activeThread
 * is null.
 */
export function deleteChatSession(
  deps: ChatSessionDeleteDeps,
  chatId: string,
  branchId: string,
  kind: string,
  threadId: string,
): ChatSessionDeleteResult {
  if (!kind) {
    throw new Error(`[experience-copilot-store] deleteChatSession requires a non-empty agent kind (chat '${chatId}')`);
  }
  const scope = and(
    eq(experienceCopilotThreads.chatId, chatId),
    eq(experienceCopilotThreads.branchId, branchId),
    eq(experienceCopilotThreads.agentKind, kind),
    isNull(experienceCopilotThreads.scriptId),
    isNull(experienceCopilotThreads.draftSessionId),
  );
  return deleteScopedSession(deps, scope, threadId);
}

/**
 * Delete ONE script-owned session (`experience` / `script` hosts) within the
 * exact `scriptId` scope. Wrong script, chat-owned rows, draft rows, or an
 * already-gone thread all answer `{ status: 'missing' }` without touching any
 * row. Reuses {@link deleteScopedSession} so cascade, active fallback, and
 * updatedAt preservation stay identical to chat-owned deletion.
 */
export function deleteScriptSession(
  deps: ChatSessionDeleteDeps,
  scriptId: string,
  threadId: string,
): ChatSessionDeleteResult {
  if (!scriptId) {
    throw new Error('[experience-copilot-store] deleteScriptSession requires a non-empty scriptId');
  }
  const scope = and(
    eq(experienceCopilotThreads.scriptId, scriptId),
    isNull(experienceCopilotThreads.chatId),
    isNull(experienceCopilotThreads.branchId),
    isNull(experienceCopilotThreads.agentKind),
    isNull(experienceCopilotThreads.draftSessionId),
  );
  return deleteScopedSession(deps, scope, threadId);
}
