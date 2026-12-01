import { eq, inArray } from 'drizzle-orm';
import {
  isRecord,
  normalizeAgentPlan,
  normalizeInsightsConfig,
  normalizeStoryDeck,
  type InsightsConfig,
} from '@vibe-tavern/domain';
import type { AppDb } from '../db-connection.js';
import { agentBranchPlans, chats, storyBranchDecks } from '../db-schema.js';

const CHAT_QUERY_BATCH_SIZE = 500;

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function hasNonEmptyPlan(contentJson: string): boolean {
  const plan = normalizeAgentPlan(safeParseJson(contentJson));
  if (plan === null) return false;
  return (
    plan.tasks.length > 0 ||
    plan.goal.trim().length > 0 ||
    plan.constraints.some((constraint) => constraint.trim().length > 0)
  );
}

function hasNonEmptyDeck(contentJson: string): boolean {
  const deck = normalizeStoryDeck(safeParseJson(contentJson));
  return deck !== null && deck.cards.length > 0;
}

async function collectCandidateChatIds(db: AppDb): Promise<string[]> {
  const candidateIds = new Set<string>();
  const [planRows, deckRows] = await Promise.all([
    db
      .select({ chatId: agentBranchPlans.chatId, contentJson: agentBranchPlans.contentJson })
      .from(agentBranchPlans)
      .all(),
    db
      .select({ chatId: storyBranchDecks.chatId, contentJson: storyBranchDecks.contentJson })
      .from(storyBranchDecks)
      .all(),
  ]);

  for (const row of planRows) {
    if (hasNonEmptyPlan(row.contentJson)) candidateIds.add(row.chatId);
  }
  for (const row of deckRows) {
    if (hasNonEmptyDeck(row.contentJson)) candidateIds.add(row.chatId);
  }

  return [...candidateIds];
}

/**
 * One-time boot pass for legacy chats (DIRECTOR_DECK_CALENDAR_PLAN DK-12b):
 * sets `storyPlanEnabled: true` ONLY on chats that own at least one branch
 * with normalized non-empty plan or deck content AND whose raw
 * `insights_config_json` lacks the `storyPlanEnabled` key.
 *
 * Explicit `false` (once present in JSON) always wins, new chats stay `false`,
 * and `ChatStore.mapRow` remains read-only.
 */
export async function backfillStoryPlanEnabled(
  db: AppDb,
  options?: { now?: () => string },
): Promise<number> {
  const candidateIds = await collectCandidateChatIds(db);
  if (candidateIds.length === 0) return 0;

  const chatRows: Array<{ id: string; insightsConfigJson: string }> = [];
  for (let offset = 0; offset < candidateIds.length; offset += CHAT_QUERY_BATCH_SIZE) {
    const batchIds = candidateIds.slice(offset, offset + CHAT_QUERY_BATCH_SIZE);
    const batchRows = await db
      .select({ id: chats.id, insightsConfigJson: chats.insightsConfigJson })
      .from(chats)
      .where(inArray(chats.id, batchIds))
      .all();
    chatRows.push(...batchRows);
  }

  const updates: Array<{ id: string; insightsConfigJson: string }> = [];
  for (const row of chatRows) {
    const raw = safeParseJson(row.insightsConfigJson);
    // Skip unparseable/non-object raw JSON; skip whenever `storyPlanEnabled` key
    // is already present so an explicit `false` toggle is never overwritten.
    if (!isRecord(raw) || Object.hasOwn(raw, 'storyPlanEnabled')) continue;
    const nextConfig: InsightsConfig = {
      ...normalizeInsightsConfig(raw),
      storyPlanEnabled: true,
    };
    updates.push({ id: row.id, insightsConfigJson: JSON.stringify(nextConfig) });
  }

  if (updates.length === 0) return 0;

  const updatedAt = options?.now ? options.now() : new Date().toISOString();
  // Synchronous callback per repo convention (see ChatStore.migrateGreetingVariants).
  db.transaction((tx) => {
    for (const update of updates) {
      tx.update(chats)
        .set({
          insightsConfigJson: update.insightsConfigJson,
          updatedAt,
        })
        .where(eq(chats.id, update.id))
        .run();
    }
  });

  return updates.length;
}
