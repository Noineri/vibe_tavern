import { and, eq, inArray } from 'drizzle-orm';
import {
  STORY_STAGED_CARD_KIND,
  log,
  normalizeMessageStoryCards,
  normalizeStoryDeck,
  resolveStoryDeckStaged,
  resolveStoryDeckStagedRevision,
  type MessageStoryCardSnapshot,
  type StoryCard,
  type StoryDeck,
  type StoryStagedCard,
} from '@vibe-tavern/domain';
import { messageStoryCards, storyBranchDecks } from '../db-schema.js';
import type { AppDb, DbTransaction } from '../db-connection.js';
import { resolveStoreRuntime, type StoreClock, type StoreIdGenerator } from '../persistence.js';

const logger = log.tag('story-deck-store');

export type StoryCardBindErrorCode = 'stale_revision';

/**
 * Thrown synchronously inside `MessageStore.addMessageWithBind` when a
 * client's `storyCardCommit.stagedRevision` no longer matches the branch
 * deck's current revision — rolls back the entire turn before the message row
 * commits (mirrors `DiceBindError` / `ExperienceBindError`).
 */
export class StoryCardBindError extends Error {
  constructor(
    public readonly code: StoryCardBindErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'StoryCardBindError';
  }
}

function mergeRestoredEventCards(
  existing: readonly StoryCard[],
  snapshots: readonly MessageStoryCardSnapshot[],
): { cards: StoryCard[]; restoredCount: number } {
  const existingIds = new Set(existing.map((card) => card.id));
  const restored: StoryCard[] = [];
  for (const snapshot of snapshots) {
    if (snapshot.kind !== STORY_STAGED_CARD_KIND.event) continue;
    if (existingIds.has(snapshot.id)) continue;
    existingIds.add(snapshot.id);
    restored.push({
      id: snapshot.id,
      suit: snapshot.suit,
      title: snapshot.title,
      body: snapshot.body,
    });
  }
  return {
    cards: restored.length > 0 ? [...existing, ...restored] : [...existing],
    restoredCount: restored.length,
  };
}

function mergeRestoredStagedCards(
  rolledBack: readonly StoryStagedCard[],
  current: readonly StoryStagedCard[],
): StoryStagedCard[] {
  const seen = new Set<string>();
  const merged: StoryStagedCard[] = [];
  for (const card of [...rolledBack, ...current]) {
    const key = `${card.kind}:${card.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(card);
  }
  return merged;
}

/** Persistence for the one story deck owned by each (chat, branch) pair
 *  (DIRECTOR_DECK_CALENDAR_PLAN DK-3) plus Wave 5 message-bound card snapshots
 *  (`message_story_cards`, DK-20b). */
export class StoryDeckStore {
  private readonly db: AppDb;
  private readonly clock: StoreClock;
  private readonly idGen: StoreIdGenerator;

  constructor(db: AppDb, options?: { clock?: StoreClock; idGenerator?: StoreIdGenerator }) {
    this.db = db;
    const runtime = resolveStoreRuntime(options);
    this.clock = runtime.clock;
    this.idGen = runtime.idGenerator;
  }

  /** The pair's stored deck, or null when there is no row (never saved, or
   *  cascaded away) or the row's content is unreadable. */
  async get(chatId: string, branchId: string): Promise<StoryDeck | null> {
    return this.readDeck(this.db, chatId, branchId);
  }

  /** Full-replace save. The unique (chat_id, branch_id) index makes this one
   *  row per pair. An EMPTY deck saves like any other — the row is KEPT with
   *  the empty content (the plan store's convention: no special empty case);
   *  GET reads it back as the empty deck, and only a missing row reads null. */
  async save(chatId: string, branchId: string, deck: StoryDeck): Promise<void> {
    this.upsert(this.db, chatId, branchId, deck);
  }

  /** Synchronous core for a caller-owned transaction (DK-4a: the deck write
   *  joins the plan write in StoryPlanSync.playCard's ONE unit of work).
   *  Follows the repo's cross-store InTx convention (db-connection.ts): the
   *  callback of `db.transaction` commits at the end of its synchronous
   *  prefix, so cross-store atomicity requires synchronous cores with no
   *  `await` inside — bun-sqlite's `.run()` already is synchronous. */
  saveInTx(tx: DbTransaction, chatId: string, branchId: string, deck: StoryDeck): void {
    this.upsert(tx, chatId, branchId, deck);
  }

  /**
   * Synchronous send-bind core (Wave 5, DK-20b): runs inside
   * `MessageStore.addMessageWithBind`'s single transaction.
   *
   * 1. Verifies the branch deck's `stagedRevision` matches
   *    `expectedStagedRevision` before writing anything; mismatches throw
   *    {@link StoryCardBindError} (`stale_revision`), rolling back the turn.
   * 2. If `staged` is empty, returns `0` without writing a row.
   * 3. Inserts the frozen snapshot list into `message_story_cards`.
   * 4. Consumes every staged `"event"` card from `deck.cards` while leaving
   *    Tarot cards untouched in `deck.tarot`, clears `deck.staged`, and bumps
   *    `stagedRevision`.
   */
  bindStagedAndConsumeInTx(
    tx: DbTransaction,
    chatId: string,
    branchId: string,
    expectedStagedRevision: number,
    newMessageId: string,
  ): number {
    const deck = this.readDeck(tx, chatId, branchId);
    const currentRevision = deck ? resolveStoryDeckStagedRevision(deck) : 0;
    if (currentRevision !== expectedStagedRevision) {
      throw new StoryCardBindError(
        'stale_revision',
        `Expected stagedRevision ${expectedStagedRevision}, got ${currentRevision}`,
      );
    }

    const staged = deck ? resolveStoryDeckStaged(deck) : [];
    if (staged.length === 0 || !deck) return 0;

    const now = this.clock.now();
    tx.insert(messageStoryCards)
      .values({
        id: this.idGen.next('msc'),
        chatId,
        branchId,
        messageId: newMessageId,
        cardsJson: JSON.stringify(staged),
        createdAt: now,
      })
      .run();

    const consumedEventIds = new Set(
      staged
        .filter((card) => card.kind === STORY_STAGED_CARD_KIND.event)
        .map((card) => card.id),
    );
    const updatedDeck: StoryDeck = {
      ...deck,
      cards:
        consumedEventIds.size > 0
          ? deck.cards.filter((card) => !consumedEventIds.has(card.id))
          : deck.cards,
      staged: [],
      stagedRevision: currentRevision + 1,
    };
    this.upsert(tx, chatId, branchId, updatedDeck);
    return staged.length;
  }

  /**
   * Compensating rollback core (Wave 5, DK-20b): called when prompt assembly
   * fails after `appendUserMessage` committed, right before deleting the ghost
   * user message. Removes the `message_story_cards` row, restores consumed
   * `"event"` cards back into `deck.cards` (idempotently by `id`), puts the
   * bound cards back into `deck.staged`, and bumps `stagedRevision`.
   */
  rollbackReleaseInTx(tx: DbTransaction, messageId: string): void {
    const row = tx
      .select()
      .from(messageStoryCards)
      .where(eq(messageStoryCards.messageId, messageId))
      .get();
    if (!row) return;

    const boundCards = this.parseCardsJson(row.cardsJson, row.id);
    tx.delete(messageStoryCards).where(eq(messageStoryCards.id, row.id)).run();
    if (boundCards.length === 0) return;

    const currentDeck = this.readDeck(tx, row.chatId, row.branchId) ?? { cards: [] };
    const { cards: restoredEventCards } = mergeRestoredEventCards(currentDeck.cards, boundCards);
    const restoredStaged = mergeRestoredStagedCards(
      boundCards,
      resolveStoryDeckStaged(currentDeck),
    );
    const nextDeck: StoryDeck = {
      ...currentDeck,
      cards: restoredEventCards,
      staged: restoredStaged,
      stagedRevision: resolveStoryDeckStagedRevision(currentDeck) + 1,
    };
    this.upsert(tx, row.chatId, row.branchId, nextDeck);
  }

  async rollbackRelease(messageId: string): Promise<void> {
    this.db.transaction((tx) => {
      this.rollbackReleaseInTx(tx, messageId);
    });
  }

  /**
   * Message-delete restore core (Wave 5, DK-20b): restores every `"event"`
   * card bound to `messageId` back into the branch's event deck (idempotent
   * by card `id`) without touching `staged` or `tarot`. Called right before
   * deleting the user message (whose FK cascade cleans up `message_story_cards`).
   */
  restoreEventCardsFromMessageInTx(tx: DbTransaction, messageId: string): number {
    const row = tx
      .select()
      .from(messageStoryCards)
      .where(eq(messageStoryCards.messageId, messageId))
      .get();
    if (!row) return 0;

    const boundCards = this.parseCardsJson(row.cardsJson, row.id);
    if (boundCards.length === 0) return 0;

    const currentDeck = this.readDeck(tx, row.chatId, row.branchId) ?? { cards: [] };
    const { cards: nextCards, restoredCount } = mergeRestoredEventCards(
      currentDeck.cards,
      boundCards,
    );
    if (restoredCount > 0) {
      this.upsert(tx, row.chatId, row.branchId, {
        ...currentDeck,
        cards: nextCards,
      });
    }
    return restoredCount;
  }

  async restoreEventCardsFromMessage(messageId: string): Promise<number> {
    return this.db.transaction((tx) => this.restoreEventCardsFromMessageInTx(tx, messageId));
  }

  async getCardsForMessage(messageId: string): Promise<MessageStoryCardSnapshot[]> {
    const row = await this.db
      .select()
      .from(messageStoryCards)
      .where(eq(messageStoryCards.messageId, messageId))
      .get();
    if (!row) return [];
    return this.parseCardsJson(row.cardsJson, row.id);
  }

  /** Batched lookup for prompt assembly and `mapMessageDto` hydration. */
  async getCardsForMessages(
    messageIds: readonly string[],
  ): Promise<Map<string, MessageStoryCardSnapshot[]>> {
    const out = new Map<string, MessageStoryCardSnapshot[]>();
    if (messageIds.length === 0) return out;
    const rows = await this.db
      .select()
      .from(messageStoryCards)
      .where(inArray(messageStoryCards.messageId, [...messageIds]))
      .all();
    for (const row of rows) {
      const cards = this.parseCardsJson(row.cardsJson, row.id);
      if (cards.length > 0) {
        out.set(row.messageId, cards);
      }
    }
    return out;
  }

  /**
   * Fork-copy core (Wave 5, DK-20b): copies every `message_story_cards` row
   * bound to a source message id onto its forked message id on `newBranchId`
   * within `ChatStore.forkBranch`'s synchronous transaction.
   */
  forkCopyMessageCardsInTx(
    tx: DbTransaction,
    msgIdMap: Map<string, string>,
    newBranchId: string,
  ): number {
    if (msgIdMap.size === 0) return 0;
    const sourceRows = tx
      .select()
      .from(messageStoryCards)
      .where(inArray(messageStoryCards.messageId, [...msgIdMap.keys()]))
      .all();
    if (sourceRows.length === 0) return 0;

    const now = this.clock.now();
    const copies: (typeof messageStoryCards.$inferInsert)[] = sourceRows.map((src) => ({
      id: this.idGen.next('msc'),
      chatId: src.chatId,
      branchId: newBranchId,
      messageId: msgIdMap.get(src.messageId)!,
      cardsJson: src.cardsJson,
      createdAt: now,
    }));
    tx.insert(messageStoryCards).values(copies).run();
    return copies.length;
  }

  private readDeck(db: AppDb | DbTransaction, chatId: string, branchId: string): StoryDeck | null {
    const row = db
      .select()
      .from(storyBranchDecks)
      .where(
        and(
          eq(storyBranchDecks.chatId, chatId),
          eq(storyBranchDecks.branchId, branchId),
        ),
      )
      .get();
    if (!row) return null;

    try {
      return normalizeStoryDeck(JSON.parse(row.contentJson));
    } catch (error) {
      logger.warn(
        'get(%s/%s): malformed content_json for row %s (%s)',
        chatId,
        branchId,
        row.id,
        error instanceof Error ? error.message : String(error),
      );
      return null;
    }
  }

  private parseCardsJson(raw: string, rowId: string): MessageStoryCardSnapshot[] {
    try {
      return normalizeMessageStoryCards(JSON.parse(raw));
    } catch (error) {
      logger.warn(
        'parseCardsJson(%s): malformed cards_json (%s)',
        rowId,
        error instanceof Error ? error.message : String(error),
      );
      return [];
    }
  }

  /** The one upsert both write paths share (`save`'s implicit single-statement
   *  transaction and `saveInTx`'s caller-owned one) — a second hand-written
   *  derivation of the row shape would be a defect from copy #2. */
  private upsert(db: AppDb | DbTransaction, chatId: string, branchId: string, deck: StoryDeck): void {
    const now = this.clock.now();
    const contentJson = JSON.stringify(deck);
    db.insert(storyBranchDecks)
      .values({
        id: this.idGen.next('story_deck'),
        chatId,
        branchId,
        contentJson,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [storyBranchDecks.chatId, storyBranchDecks.branchId],
        set: {
          contentJson,
          updatedAt: now,
        },
      })
      .run();
  }
}
