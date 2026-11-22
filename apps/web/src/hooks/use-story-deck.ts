import { useCallback, useEffect, useRef, useState } from "react";
import {
  EMPTY_STORY_DECK,
  STORY_DECK_MODE,
  STORY_TAROT_PRESET,
  buildStoryTarotPresetCards,
  findStoryTarotCatalogEntry,
  resolveStoryDeckMode,
  resolveStoryDeckStaged,
  resolveStoryDeckStagedRevision,
  resolveStoryTarotDeck,
  type StoryDeckMode,
  type StoryStagedCard,
  type StoryStagedCardKind,
  type StoryTarotCard,
  type StoryTarotCatalogEntry,
  type StoryTarotDeck,
  type StoryTarotPreset,
} from "@vibe-tavern/domain";
import type { AgentPlanTask, StoryDeck } from "@vibe-tavern/api-contracts";
import {
  getAgentBranchDeck,
  playAgentBranchDeckCard,
  updateAgentBranchDeck,
} from "../api/agent-branch-deck-api.js";
import { refreshAgentPlan } from "./use-agent-plan.js";

/**
 * The story deck cache for one chat branch (DIRECTOR_DECK_CALENDAR_PLAN
 * DK-6, extended with loading/error/retry in DK-13b and two-mode Tarot +
 * next-reply staging in Wave 5 DK-22a) — the branch plan cache's twin
 * (`use-agent-plan.ts`), keyed the same `chatBranch:` way so the curtain's tab
 * count, the deck tab body, the docked pending chip, and proposal acceptance
 * share ONE entry and ONE GET per branch.
 */
interface StoryDeckCacheEntry {
  deck: StoryDeck;
  isLoading: boolean;
  error: string | null;
  loaded: boolean;
  loadPromise: Promise<void> | null;
  listeners: Set<() => void>;
}

const cacheByBranch = new Map<string, StoryDeckCacheEntry>();

function toLoadErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "string" && error.length > 0) return error;
  return "Failed to load deck";
}

function branchKey(chatId: string, branchId: string): string {
  return `chatBranch:${chatId}:${branchId}`;
}

function entryFor(chatId: string, branchId: string): StoryDeckCacheEntry {
  const key = branchKey(chatId, branchId);
  let entry = cacheByBranch.get(key);
  if (!entry) {
    entry = {
      deck: EMPTY_STORY_DECK,
      isLoading: false,
      error: null,
      loaded: false,
      loadPromise: null,
      listeners: new Set(),
    };
    cacheByBranch.set(key, entry);
  }
  return entry;
}

function notify(entry: StoryDeckCacheEntry): void {
  for (const listener of entry.listeners) listener();
}

function replaceDeck(entry: StoryDeckCacheEntry, deck: StoryDeck): void {
  entry.deck = deck;
  entry.error = null;
  notify(entry);
}

function loadDeck(chatId: string, branchId: string, entry: StoryDeckCacheEntry): void {
  if (entry.loaded || entry.loadPromise) return;
  entry.isLoading = true;
  entry.error = null;
  notify(entry);
  entry.loadPromise = getAgentBranchDeck(chatId, branchId)
    .then((deck) => replaceDeck(entry, deck))
    .catch((error: unknown) => {
      entry.error = toLoadErrorMessage(error);
      console.error(`[use-story-deck] failed to load the deck for '${branchKey(chatId, branchId)}':`, error);
    })
    .finally(() => {
      entry.loaded = true;
      entry.isLoading = false;
      entry.loadPromise = null;
      notify(entry);
    });
}

/** DK-8 seam: re-run the branch's GET through the SAME cache entry — the
 *  deck-proposal acceptance calls this after the server persisted the new
 *  cards (a GET in flight wins; its result is at least as fresh as now). */
export function refreshStoryDeck(chatId: string, branchId: string): void {
  const entry = entryFor(chatId, branchId);
  if (entry.loadPromise) return;
  entry.loaded = false;
  loadDeck(chatId, branchId, entry);
}

/** Wave 5 (DK-22a): refresh ONLY if this branch already has a cache entry
 *  (so chats whose story curtain was never opened never fire an unsolicited GET
 *  on send or message delete). */
export function refreshStoryDeckIfLoaded(chatId: string, branchId: string): void {
  const entry = cacheByBranch.get(branchKey(chatId, branchId));
  if (!entry || entry.loadPromise) return;
  entry.loaded = false;
  loadDeck(chatId, branchId, entry);
}

/** Wave 5 (DK-22a): imperative cache read for async send actions (never stale
 *  React render closures). Returns null when the branch has not loaded yet. */
export function readCachedStoryDeck(chatId: string, branchId: string): StoryDeck | null {
  const entry = cacheByBranch.get(branchKey(chatId, branchId));
  return entry?.loaded ? entry.deck : null;
}

/** Pure unique random Tarot draw (Fisher–Yates partial shuffle, no cap). */
export function pickUniqueRandomTarotCards(
  cards: readonly StoryTarotCard[],
  count: number,
  random: () => number = Math.random,
): StoryTarotCard[] {
  const target = Math.max(0, Math.min(Math.floor(count), cards.length));
  if (target === 0) return [];
  const pool = [...cards];
  for (let i = 0; i < target; i++) {
    const j = i + Math.floor(random() * (pool.length - i));
    const tmp = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = tmp;
  }
  return pool.slice(0, target);
}

function mergeTarotPresetCards(
  current: readonly StoryTarotCard[],
  preset: StoryTarotPreset,
  resolveName?: (entry: StoryTarotCatalogEntry) => string,
): StoryTarotCard[] {
  const seeded = buildStoryTarotPresetCards(preset, resolveName);
  if (preset === STORY_TAROT_PRESET.full78) {
    const existingKeys = new Set(
      current.map((card) => card.catalogKey).filter((k): k is string => typeof k === "string"),
    );
    const additions = seeded.filter((card) => !existingKeys.has(card.catalogKey));
    return [...current, ...additions];
  }
  // Switching back to major22 removes built-in Minor Arcana cards while
  // preserving Major Arcana cards (including user renames) and custom cards,
  // and ensures any missing Major Arcana entries exist if deck was empty.
  const kept = current.filter((card) => {
    const entry = findStoryTarotCatalogEntry(card.catalogKey);
    return !entry || entry.arcana === "major";
  });
  if (kept.length === 0) return seeded;
  const existingKeys = new Set(
    kept.map((card) => card.catalogKey).filter((k): k is string => typeof k === "string"),
  );
  const missingMajor = seeded.filter((card) => !existingKeys.has(card.catalogKey));
  return [...kept, ...missingMajor];
}

function mergeStagedCards(
  current: readonly StoryStagedCard[],
  additions: readonly StoryStagedCard[],
): StoryStagedCard[] {
  const seen = new Set(current.map((card) => `${card.kind}:${card.id}`));
  const next = [...current];
  for (const card of additions) {
    const key = `${card.kind}:${card.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(card);
  }
  return next;
}

export type TarotNameResolver = (entry: StoryTarotCatalogEntry) => string;

/**
 * The story deck of one chat branch. `null` ids (no active chat/branch —
 * the section renders nothing then) never fetch: the deck stays empty.
 */
export function useStoryDeck(
  chatId: string | null,
  branchId: string | null,
): {
  deck: StoryDeck;
  activeMode: StoryDeckMode;
  tarot: StoryTarotDeck;
  staged: StoryStagedCard[];
  stagedRevision: number;
  isLoading: boolean;
  error: string | null;
  retry(): void;
  save(deck: StoryDeck): Promise<StoryDeck>;
  play(cardId: string, options?: { replaceForeignGoals?: boolean }): Promise<AgentPlanTask>;
  playToPlan(cardId: string, options?: { replaceForeignGoals?: boolean }): Promise<AgentPlanTask>;
  setMode(mode: StoryDeckMode, resolveTarotName?: TarotNameResolver): Promise<StoryDeck>;
  setTarotPreset(preset: StoryTarotPreset, resolveTarotName?: TarotNameResolver): Promise<StoryDeck>;
  setTarotDrawCount(drawCount: number): Promise<StoryDeck>;
  stageCard(card: StoryStagedCard): Promise<StoryDeck>;
  stageCards(cards: readonly StoryStagedCard[]): Promise<StoryDeck>;
  unstageCard(kind: StoryStagedCardKind, id: string): Promise<StoryDeck>;
  clearStaged(): Promise<StoryDeck>;
  drawTarot(count?: number): StoryTarotCard[];
} {
  const key = chatId !== null && branchId !== null ? branchKey(chatId, branchId) : null;
  const [, setVersion] = useState(0);
  const idsRef = useRef<{ chatId: string | null; branchId: string | null }>({ chatId, branchId });
  idsRef.current = { chatId, branchId };
  const entry = key !== null ? entryFor(chatId as string, branchId as string) : null;

  useEffect(() => {
    const current = idsRef.current;
    if (current.chatId === null || current.branchId === null) return;
    if (branchKey(current.chatId, current.branchId) !== key) return;
    const currentEntry = entryFor(current.chatId, current.branchId);
    const listener = () => setVersion((version) => version + 1);
    currentEntry.listeners.add(listener);
    loadDeck(current.chatId, current.branchId, currentEntry);
    return () => {
      currentEntry.listeners.delete(listener);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const retry = useCallback((): void => {
    const current = idsRef.current;
    if (current.chatId === null || current.branchId === null) return;
    refreshStoryDeck(current.chatId, current.branchId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const save = useCallback(async (deck: StoryDeck): Promise<StoryDeck> => {
    const current = idsRef.current;
    if (current.chatId === null || current.branchId === null) {
      throw new Error("use-story-deck: no branch owner (no active chat/branch)");
    }
    const saved = await updateAgentBranchDeck(current.chatId, current.branchId, deck);
    replaceDeck(entryFor(current.chatId, current.branchId), saved);
    return saved;
  }, []);

  const readCurrentDeck = useCallback((): StoryDeck => {
    const current = idsRef.current;
    if (current.chatId === null || current.branchId === null) {
      throw new Error("use-story-deck: no branch owner (no active chat/branch)");
    }
    return entryFor(current.chatId, current.branchId).deck;
  }, []);

  const play = useCallback(async (
    cardId: string,
    options?: { replaceForeignGoals?: boolean },
  ): Promise<AgentPlanTask> => {
    const current = idsRef.current;
    if (current.chatId === null || current.branchId === null) {
      throw new Error("use-story-deck: no branch owner (no active chat/branch)");
    }
    const result = await playAgentBranchDeckCard(current.chatId, current.branchId, cardId, options);
    replaceDeck(entryFor(current.chatId, current.branchId), result.deck);
    refreshAgentPlan({ kind: "chatBranch", chatId: current.chatId, branchId: current.branchId });
    return result.event;
  }, []);

  const setMode = useCallback(
    async (mode: StoryDeckMode, resolveTarotName?: TarotNameResolver): Promise<StoryDeck> => {
      const currentDeck = readCurrentDeck();
      const currentTarot = resolveStoryTarotDeck(currentDeck);
      const nextTarot: StoryTarotDeck | undefined =
        mode === STORY_DECK_MODE.tarot && !currentTarot.initialized
          ? {
              initialized: true,
              preset: STORY_TAROT_PRESET.major22,
              drawCount: currentTarot.drawCount,
              cards: buildStoryTarotPresetCards(STORY_TAROT_PRESET.major22, resolveTarotName),
            }
          : currentDeck.tarot;
      return save({
        ...currentDeck,
        activeMode: mode,
        ...(nextTarot !== undefined ? { tarot: nextTarot } : {}),
      });
    },
    [readCurrentDeck, save],
  );

  const setTarotPreset = useCallback(
    async (preset: StoryTarotPreset, resolveTarotName?: TarotNameResolver): Promise<StoryDeck> => {
      const currentDeck = readCurrentDeck();
      const currentTarot = resolveStoryTarotDeck(currentDeck);
      const nextCards = currentTarot.initialized
        ? mergeTarotPresetCards(currentTarot.cards, preset, resolveTarotName)
        : buildStoryTarotPresetCards(preset, resolveTarotName);
      return save({
        ...currentDeck,
        tarot: {
          initialized: true,
          preset,
          drawCount: currentTarot.drawCount,
          cards: nextCards,
        },
      });
    },
    [readCurrentDeck, save],
  );

  const setTarotDrawCount = useCallback(
    async (drawCount: number): Promise<StoryDeck> => {
      const currentDeck = readCurrentDeck();
      const currentTarot = resolveStoryTarotDeck(currentDeck);
      const safeCount = Math.max(1, Math.floor(Number.isFinite(drawCount) ? drawCount : 1));
      return save({
        ...currentDeck,
        tarot: {
          ...currentTarot,
          drawCount: safeCount,
        },
      });
    },
    [readCurrentDeck, save],
  );

  const stageCards = useCallback(
    async (cards: readonly StoryStagedCard[]): Promise<StoryDeck> => {
      const currentDeck = readCurrentDeck();
      const currentStaged = resolveStoryDeckStaged(currentDeck);
      const nextStaged = mergeStagedCards(currentStaged, cards);
      if (nextStaged.length === currentStaged.length) {
        return currentDeck;
      }
      return save({
        ...currentDeck,
        staged: nextStaged,
        stagedRevision: resolveStoryDeckStagedRevision(currentDeck) + 1,
      });
    },
    [readCurrentDeck, save],
  );

  const stageCard = useCallback(
    async (card: StoryStagedCard): Promise<StoryDeck> => stageCards([card]),
    [stageCards],
  );

  const unstageCard = useCallback(
    async (kind: StoryStagedCardKind, id: string): Promise<StoryDeck> => {
      const currentDeck = readCurrentDeck();
      const currentStaged = resolveStoryDeckStaged(currentDeck);
      const nextStaged = currentStaged.filter((card) => !(card.kind === kind && card.id === id));
      if (nextStaged.length === currentStaged.length) {
        return currentDeck;
      }
      return save({
        ...currentDeck,
        staged: nextStaged,
        stagedRevision: resolveStoryDeckStagedRevision(currentDeck) + 1,
      });
    },
    [readCurrentDeck, save],
  );

  const clearStaged = useCallback(async (): Promise<StoryDeck> => {
    const currentDeck = readCurrentDeck();
    const currentStaged = resolveStoryDeckStaged(currentDeck);
    if (currentStaged.length === 0) return currentDeck;
    return save({
      ...currentDeck,
      staged: [],
      stagedRevision: resolveStoryDeckStagedRevision(currentDeck) + 1,
    });
  }, [readCurrentDeck, save]);

  const drawTarot = useCallback((count?: number): StoryTarotCard[] => {
    const current = idsRef.current;
    if (current.chatId === null || current.branchId === null) return [];
    const currentTarot = resolveStoryTarotDeck(entryFor(current.chatId, current.branchId).deck);
    return pickUniqueRandomTarotCards(currentTarot.cards, count ?? currentTarot.drawCount);
  }, []);

  const deck = entry?.deck ?? EMPTY_STORY_DECK;

  return {
    deck,
    activeMode: resolveStoryDeckMode(deck),
    tarot: resolveStoryTarotDeck(deck),
    staged: resolveStoryDeckStaged(deck),
    stagedRevision: resolveStoryDeckStagedRevision(deck),
    isLoading: entry?.isLoading ?? false,
    error: entry?.error ?? null,
    retry,
    save,
    play,
    playToPlan: play,
    setMode,
    setTarotPreset,
    setTarotDrawCount,
    stageCard,
    stageCards,
    unstageCard,
    clearStaged,
    drawTarot,
  };
}
