import { create } from "zustand";
import {
  resolveStoryDeckStaged,
  type ChatId,
  type Attachment,
  type DiceRollSnapshot,
  type ExperienceMessageReport,
  type MessageStoryCardSnapshot,
} from "@vibe-tavern/domain";
import type { ChatGenerationStatus } from "../api/types.js";
import type { GenerationMetadata } from "../lib/generation-metadata.js";
import { readCachedStoryDeck } from "../hooks/use-story-deck.js";
import { useSnapshotStore } from "./snapshot-store.js";
import { useDiceStore } from "./dice-store.js";
import type { ChatGenerationContext } from "@vibe-tavern/api-contracts";

// ── Per-chat generation state ──────────────────────────────────────────

export interface ChatGenerationState {
  context?: ChatGenerationContext | null;
  /** Frozen locally before the server's first context frame arrives. */
  branchId?: string | null;
  /** Streaming Stop belongs to the server; reader abort only detaches. */
  requestStop?: (() => void) | null;
  isSending: boolean;
  /**
   * Explicit identity of the message currently being streamed into (the
   * streaming-target seam). Set only when a generation streams into an
   * EXISTING message (regenerate); null for fresh sends (which stream into
   * the __pending-assistant singleton) and whenever no generation is active.
   *
   * Single source of truth for "which message is streaming right now". Read
   * via useIsStreamingTarget / useStreamingRevealedFor (chat-selectors),
   * NOT by overloading messageActionId (which tracks action spinners:
   * edit/delete/regenerate pending). The two concerns are deliberately
   * separate so a future sequential queue can hold long-lived streaming
   * state without it rendering as a transient action spinner.
   */
  streamingMessageId: string | null;
  streamingRevealedText: string;
  streamingReasoningText: string;
  modelId: string | null;
  presetName: string | null;
  generationStatus: ChatGenerationStatus;
  pendingUserMessageContent: string | null;
  pendingUserMessageAttachments: Attachment[];
  /**
   * Frozen snapshot of the active Dice lane's bindable (included) rolls,
   * captured at send start so the pending-user shell can render them
   * independently of later lane refreshes — until the committed user message
   * lands carrying its own `diceRolls` (DICE-F9). Cleared on finish/abort.
   * `[]` when Dice is off, no chat/branch is active, or the active lane has no
   * included rolls (regenerate / no pending). The roll objects are immutable
   * (immer store), so this filtered array is a stable frozen bundle.
   */
  pendingDiceRolls: DiceRollSnapshot[];
  /** Public report captured together with the exact outgoing attachment intent. */
  pendingExperienceReport: ExperienceMessageReport | null;
  /** Frozen snapshot of staged story cards captured at send start (Wave 5, DK-22c). */
  pendingStoryCards?: MessageStoryCardSnapshot[];
  abortController: AbortController | null;
}

function defaultGenState(): ChatGenerationState {
  return {
    context: null,
    requestStop: null,
    isSending: false,
    streamingMessageId: null,
    streamingRevealedText: "",
    streamingReasoningText: "",
    modelId: null,
    presetName: null,
    generationStatus: "idle" as ChatGenerationStatus,
    pendingUserMessageContent: null,
    pendingUserMessageAttachments: [],
    pendingDiceRolls: [],
    pendingExperienceReport: null,
    pendingStoryCards: [],
    abortController: null,
  };
}

/**
 * Snapshot the active Dice lane's bindable (included) rolls at send start
 * (DICE-F9). Returns `[]` when Dice is off, `chatId` is not the active chat
 * (dice context is active-chat-scoped — branchId/mode come from the snapshot
 * store), no branch is active, or the active lane has no included rolls.
 * Mirrors the lane selection in `readDiceSendState` (chat-send-conflict-handlers) but
 * returns the rolls themselves rather than a commit intent — the pending-user
 * shell renders them frozen until the committed message's own `diceRolls`
 * arrives, so the badge neither flickers nor duplicates across the
 * pending→committed transition.
 */
function captureBindableDiceRolls(chatId: string): DiceRollSnapshot[] {
  const snap = useSnapshotStore.getState();
  if (snap.activeChat?.id !== chatId) return [];
  const branchId = snap.activeBranch?.id ?? null;
  const insights = snap.activeChat?.insightsConfig;
  if (!insights?.diceEnabled || !branchId) return [];
  const diceMode = insights.diceMode;
  const lane = useDiceStore.getState().byScope[`${chatId}|${branchId}`]?.lanes?.[diceMode] ?? null;
  if (!lane) return [];
  return lane.rolls.filter((r) => r.included);
}

/** Snapshot staged story cards at send start so the pending-user shell renders
 *  the applied-cards badge smoothly until the committed message lands. */
function captureStagedStoryCards(chatId: string): MessageStoryCardSnapshot[] {
  const snap = useSnapshotStore.getState();
  if (snap.activeChat?.id !== chatId) return [];
  const branchId = snap.activeBranch?.id ?? snap.activeChat?.activeBranchId ?? null;
  if (!branchId) return [];
  const deck = readCachedStoryDeck(chatId, branchId);
  if (!deck) return [];
  return resolveStoryDeckStaged(deck).map((card) =>
    card.kind === "event"
      ? { kind: "event" as const, id: card.id, suit: card.suit, title: card.title, body: card.body }
      : {
          kind: "tarot" as const,
          id: card.id,
          name: card.name,
          ...(card.catalogKey !== undefined ? { catalogKey: card.catalogKey } : {}),
        },
  );
}

// ── UI State (ephemeral, non-persisted) ────────────────────────────────

export interface ChatState {
  activeChatId: ChatId | null;
  selectedCharacterId: string | null;
  draft: string;
  editingMessageId: string | null;
  editingDraft: string;
  messageActionId: string | null;
  selectedTraceId: string | null;

  /** Per-chat generation state — allows parallel generations across chats. */
  generations: Record<string, ChatGenerationState>;

  draftAttachments: Attachment[];
}

export interface ChatActions {
  setActiveChatId: (id: ChatId | null) => void;
  setSelectedCharacterId: (id: string | null) => void;
  setDraft: (draft: string) => void;
  setSelectedTraceId: (id: string | null) => void;
  setEditingMessageId: (id: string | null) => void;
  setEditingDraft: (draft: string) => void;
  setMessageActionId: (id: string | null) => void;

  addDraftAttachment: (att: Attachment) => void;
  removeDraftAttachment: (id: string) => void;
  clearDraftAttachments: () => void;

  // ── Per-chat generation actions ──

  /** Initialize (or get) generation state for a chat. */
  getOrCreateGen: (chatId: string) => ChatGenerationState;

  /**
   * Start generation: creates AbortController, sets isSending. Returns the controller.
   * `streamingMessageId` (optional) identifies an EXISTING message the stream
   * targets (regenerate path); omit/null for fresh sends that stream into the
   * __pending-assistant singleton. See ChatGenerationState.streamingMessageId.
   *
   * DICE-F9: also captures the active Dice lane's included rolls into
   * `pendingDiceRolls` (frozen for the pending-user shell). Yields `[]` when
   * Dice is off / no pending rolls, so regenerate & non-Dice sends are inert.
   */
  startGeneration: (chatId: string, pendingUserContent?: string | null, pendingAttachments?: Attachment[], streamingMessageId?: string | null, pendingExperienceReport?: ExperienceMessageReport | null) => AbortController;
  setGenerationContext: (chatId: string, context: ChatGenerationContext) => void;
  setGenerationStop: (chatId: string, stop: () => void) => void;

  /** Set the revealed streaming text (throttled by StreamingReveal). */
  setStreamingRevealed: (chatId: string, revealedText: string) => void;

  /** Append a reasoning delta. */
  appendReasoningText: (chatId: string, delta: string) => void;

  /** Store the model and preset resolved for this generation. */
  setGenerationMetadata: (chatId: string, metadata: GenerationMetadata) => void;

  /** Set the generation status string. */
  setGenerationStatus: (chatId: string, status: ChatGenerationStatus) => void;

  /** Set or clear the pending user message content. */
  setPendingContent: (chatId: string, content: string | null) => void;

  /** Finish generation: clears streaming text, isSending, controller. */
  finishGeneration: (chatId: string) => void;

  /** Abort and clean up generation for a chat. */
  abortGeneration: (chatId: string) => void;

  /** Remove generation state entirely (called on chat delete). */
  removeGeneration: (chatId: string) => void;
}

export type ChatStore = ChatState & ChatActions;

// ── Store ──────────────────────────────────────────────────────────────

export const useChatStore = create<ChatStore>()((set, get) => ({
  activeChatId: null,
  selectedCharacterId: null,
  draft: "",
  editingMessageId: null,
  editingDraft: "",
  messageActionId: null,
  selectedTraceId: null,
  generations: {},
  draftAttachments: [],

  setActiveChatId: (id) => set({ activeChatId: id }),
  setSelectedCharacterId: (id) => set({ selectedCharacterId: id }),
  setDraft: (draft) => set({ draft }),
  setSelectedTraceId: (id) => set({ selectedTraceId: id }),
  setEditingMessageId: (id) => set({ editingMessageId: id }),
  setEditingDraft: (draft) => set({ editingDraft: draft }),
  setMessageActionId: (id) => set({ messageActionId: id }),

  addDraftAttachment: (att) => set((s) => ({ draftAttachments: [...s.draftAttachments, att] })),
  removeDraftAttachment: (id) => set((s) => ({ draftAttachments: s.draftAttachments.filter((a) => a.id !== id) })),
  clearDraftAttachments: () => set({ draftAttachments: [] }),

  // ── Per-chat generation ──

  getOrCreateGen: (chatId) => {
    const state = get();
    const existing = state.generations[chatId];
    if (existing) return existing;
    const newGen = defaultGenState();
    set((s) => ({
      generations: { ...s.generations, [chatId]: newGen },
    }));
    return newGen;
  },

  startGeneration: (chatId, pendingContent, pendingAttachments, streamingMessageId = null, pendingExperienceReport = null) => {
    const controller = new AbortController();
    const pendingDiceRolls = captureBindableDiceRolls(chatId);
    const pendingStoryCards = pendingContent != null && streamingMessageId === null ? captureStagedStoryCards(chatId) : [];
    set((s) => ({
      generations: {
        ...s.generations,
        [chatId]: {
          ...defaultGenState(),
          isSending: true,
          branchId: useSnapshotStore.getState().activeChat?.id === chatId ? useSnapshotStore.getState().activeBranch?.id ?? null : null,
          streamingMessageId,
          pendingUserMessageContent: pendingContent ?? null,
          pendingUserMessageAttachments: pendingAttachments ?? [],
          pendingDiceRolls,
          pendingExperienceReport: pendingContent != null && streamingMessageId === null ? pendingExperienceReport : null,
          pendingStoryCards,
          abortController: controller,
        },
      },
    }));
    return controller;
  },

  setStreamingRevealed: (chatId, revealedText) => {
    set((s) => {
      const gen = s.generations[chatId];
      if (!gen) return s;
      return {
        generations: {
          ...s.generations,
          [chatId]: { ...gen, streamingRevealedText: revealedText },
        },
      };
    });
  },

  setGenerationContext: (chatId, context) => set((s) => {
    const gen = s.generations[chatId];
    return gen ? { generations: { ...s.generations, [chatId]: { ...gen, context, branchId: context.branchId, streamingMessageId: context.messageId } } } : s;
  }),
  setGenerationStop: (chatId, requestStop) => set((s) => {
    const gen = s.generations[chatId];
    return gen ? { generations: { ...s.generations, [chatId]: { ...gen, requestStop } } } : s;
  }),

  appendReasoningText: (chatId, delta) => {
    set((s) => {
      const gen = s.generations[chatId];
      return {
        generations: {
          ...s.generations,
          [chatId]: gen
            ? { ...gen, streamingReasoningText: gen.streamingReasoningText + delta }
            : { ...defaultGenState(), streamingReasoningText: delta },
        },
      };
    });
  },

  setGenerationMetadata: (chatId, metadata) => {
    set((s) => {
      const gen = s.generations[chatId];
      if (!gen) return {};
      return { generations: { ...s.generations, [chatId]: { ...gen, ...metadata } } };
    });
  },

  setGenerationStatus: (chatId, status) => {
    set((s) => {
      const gen = s.generations[chatId];
      if (!gen) return {};
      return {
        generations: { ...s.generations, [chatId]: { ...gen, generationStatus: status } },
      };
    });
  },

  setPendingContent: (chatId, content) => {
    set((s) => {
      const gen = s.generations[chatId];
      if (!gen) return {};
      return {
        generations: { ...s.generations, [chatId]: { ...gen, pendingUserMessageContent: content } },
      };
    });
  },

  finishGeneration: (chatId) => {
    set((s) => {
      const gen = s.generations[chatId];
      if (!gen) return {};
      return {
        generations: {
          ...s.generations,
          [chatId]: {
            ...gen,
            isSending: false,
            context: null,
            requestStop: null,
            streamingMessageId: null,
            streamingRevealedText: "",
            streamingReasoningText: "",
            modelId: null,
            presetName: null,
            pendingUserMessageContent: null,
            pendingUserMessageAttachments: [],
            pendingDiceRolls: [],
            pendingExperienceReport: null,
            pendingStoryCards: [],
            abortController: null,
          },
        },
      };
    });
  },

  abortGeneration: (chatId) => {
    const gen = get().generations[chatId];
    if (gen?.requestStop) { gen.requestStop(); return; }
    if (gen?.abortController) {
      gen.abortController.abort();
    }
    set((s) => {
      const g = s.generations[chatId];
      if (!g) return {};
      return {
        generations: {
          ...s.generations,
          [chatId]: {
            ...g,
            isSending: false,
            streamingMessageId: null,
            streamingRevealedText: "",
            streamingReasoningText: "",
            modelId: null,
            presetName: null,
            pendingUserMessageContent: null,
            pendingDiceRolls: [],
            pendingExperienceReport: null,
            pendingStoryCards: [],
            abortController: null,
          },
        },
      };
    });
  },

  removeGeneration: (chatId) => {
    set((s) => {
      const { [chatId]: _removed, ...rest } = s.generations;
      return { generations: rest };
    });
  },
}));

// ── Convenience selectors ──────────────────────────────────────────────

/**
 * Returns the generation state for the currently active chat.
 * Returns null if no chat is active or no generation in progress.
 */
export function useActiveGeneration(): ChatGenerationState | null {
  const branchId = useSnapshotStore((s) => s.activeBranch?.id ?? null);
  return useChatStore((s) => {
    if (!s.activeChatId) return null;
    const gen = s.generations[s.activeChatId];
    return generationMatchesBranch(gen, branchId) ? gen ?? null : null;
  });
}

/** The composer remains busy across branches; only the message projection is
 * branch-scoped. Legacy/non-stream fixtures without an origin retain parity. */
export function generationMatchesBranch(gen: ChatGenerationState | undefined, branchId: string | null): boolean {
  const origin = gen?.context?.branchId ?? gen?.branchId;
  return !origin || origin === branchId;
}

export function useIsGenerationVisible(): boolean {
  const branchId = useSnapshotStore((s) => s.activeBranch?.id ?? null);
  return useChatStore((s) => {
    const gen = s.activeChatId ? s.generations[s.activeChatId] : undefined;
    return Boolean(gen?.isSending && generationMatchesBranch(gen, branchId));
  });
}

export function usePendingUserContent(): string | null {
  const branchId = useSnapshotStore((s) => s.activeBranch?.id ?? null);
  return useChatStore((s) => {
    const gen = s.activeChatId ? s.generations[s.activeChatId] : undefined;
    return generationMatchesBranch(gen, branchId) ? gen?.pendingUserMessageContent ?? null : null;
  });
}

export function useHasFreshGeneration(): boolean {
  const branchId = useSnapshotStore((s) => s.activeBranch?.id ?? null);
  return useChatStore((s) => {
    const gen = s.activeChatId ? s.generations[s.activeChatId] : undefined;
    return Boolean(gen?.isSending && gen.context?.messageId === null && generationMatchesBranch(gen, branchId));
  });
}

/** Returns whether the active chat is currently sending/generating. */
export function useIsSending(): boolean {
  return useChatStore((s) => {
    if (!s.activeChatId) return false;
    return s.generations[s.activeChatId]?.isSending ?? false;
  });
}

// ── Legacy aliases for gradual migration ──────────────────────────────
// Components can keep using `abortGeneration()` without arguments for the
// active chat. Remove after full migration.

/** Abort generation on the currently active chat. */
export function abortActiveGeneration(): void {
  const chatId = useChatStore.getState().activeChatId;
  if (chatId) {
    useChatStore.getState().abortGeneration(chatId);
  }
}

if (typeof window !== "undefined") {
  window.__useChatStore = useChatStore;
}
