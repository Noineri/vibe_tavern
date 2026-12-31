import { create } from "zustand";
import { immer } from "zustand/middleware/immer";
import { useShallow } from "zustand/react/shallow";
import type { AppSnapshot, AppMessage, AppCharacter, AppPersona, AppCharacterEntry, AppPromptTrace, ChatListItem, InsightsCompletionPatchResponse, SceneTargetResponse } from "../api/types.js";
import { parseStoredAttachments, type ChatBranch, type PronounForms } from "@vibe-tavern/domain";
import { addKnownTokenCounts, replaceKnownTokenCounts } from "../utils/tokenizer.js";

// ── Macro context (derived from character + persona) ──────────────────

export interface MacroContext {
  characterName: string;
  personaName: string | null;
  personaDescription: string | null;
  /** Slash-string preset key (e.g. "she/her") — resolves via PRESET_PRONOUN_FORMS. */
  personaPronouns: string | null;
  /** Structured custom forms — takes precedence over the preset key when set. */
  personaPronounForms: PronounForms | null;
}

// ── Store shape ────────────────────────────────────────────────────────

interface SnapshotState {
  /** All known chats keyed by id. Immer preserves refs on identical data. */
  chatsById: Record<string, ChatListItem>;
  /** Committed changes affecting sidebar excerpts, keyed by chat. */
  previewRevisions: Record<string, number>;
  /** Ordered chat IDs (most recently updated first). */
  chatIds: string[];

  /** Messages keyed by ID. Immer preserves refs for unchanged messages. */
  messagesById: Record<string, AppMessage>;
  /** Ordered message IDs for the currently active chat. */
  messageOrder: string[];

  /** Active character for the current chat. */
  character: AppCharacter | null;
  /** Active persona for the current chat. */
  persona: AppPersona | null;
  /** Active chat metadata. */
  activeChat: NonNullable<AppSnapshot["activeChat"]> | null;
  /** Active branch. */
  activeBranch: ChatBranch | null;
  /** All branches for the current chat. */
  branches: ChatBranch[];
  /** Summaries for the current chat. */
  summaries: NonNullable<AppSnapshot["summaries"]>;

  /** Prompt trace from last generation. */
  promptTrace: AppPromptTrace | null;

  /** Swipe direction for variant animation (1 = forward, -1 = back). */
  swipeDirection: 1 | -1;

  /*
   * The store is the canonical MERGED state — once a field is ingested it is
   * a concrete value or null, never "absent". Absence exists only on the
   * wire (AppSnapshot, all-optional). Store element types therefore use the
   * named shapes (AppCharacter / AppPersona / AppCharacterEntry) or
   * NonNullable<AppSnapshot["…"]> for fields that augment domain types
   * (activeChat, summaries), NOT bare AppSnapshot["…"] (which would drag in
   * the wire-level `| undefined`).
   */
  /** Flat list of all available characters (for sidebar, etc). */
  allCharacters: AppCharacterEntry[];
}

interface SnapshotActions {
  /**
   * Ingest a (possibly partial) AppSnapshot into the store.
   *
   * Each field is written only when present in the snapshot — absence
   * preserves the existing store value (Phase 3.4.1 absence pipeline).
   * Chat switching clears messages explicitly via clearMessages() before
   * ingesting, so non-message mutations can safely omit `messages`.
   *
   * Immer's structural sharing preserves object references for unchanged
   * data — components only re-render when their specific values change.
   * The per-entry dedup comparisons read the plain PRE-INGEST state
   * (`base`, captured via `get()` before `set`) — never the draft — so an
   * unchanged entry costs no Immer proxy walk (LC-3 / D3).
   */
  ingestSnapshot(snapshot: AppSnapshot): void;
  invalidateChatPreview(chatId: string): void;

  /** Apply a completion patch only while its immutable chat/message target is current. */
  applyInsightsCompletionPatch(response: InsightsCompletionPatchResponse): boolean;

  /** Apply a manual Scene mutation response (generate/update/edit/delete) only
   *  while its immutable chat/branch/message/assistant/variant target is current.
   *  Returns false (no-op) when the target no longer matches — e.g. the user
   *  switched chat/branch or the variant was deleted mid-flight. */
  applySceneTargetPatch(response: SceneTargetResponse): boolean;

  /**
   * Clear all chat data (used before switching chats or on logout).
   */
  clear(): void;

  /**
   * Clear only message data. Called explicitly before ingesting a snapshot
   * for a different chat (switchChatAction, createChatAction) so that an
   * endpoint which omits `messages` does not leave the previous chat's
   * messages visible.
   */
  clearMessages(): void;

  /** Update a single message in messagesById. */
  updateMessage(id: string, partial: Partial<AppMessage>): void;

  /** Optimistically select a message variant and record swipe direction. */
  selectVariant(messageId: string, variantIndex: number, direction: 1 | -1): void;

  /** Set swipe direction for variant animation. */
  setSwipeDirection(dir: 1 | -1): void;
}

export type SnapshotStore = SnapshotState & SnapshotActions;

// ── Initial state ──────────────────────────────────────────────────────

const initialState: SnapshotState = {
  chatsById: {},
  previewRevisions: {},
  chatIds: [],
  messagesById: {},
  messageOrder: [],
  character: null,
  persona: null,
  activeChat: null,
  activeBranch: null,
  branches: [],
  summaries: [],
  promptTrace: null,
  swipeDirection: 1 as const,
  allCharacters: [],
};

// ── Helpers ────────────────────────────────────────────────────────────

function toIso(ts: string): string {
  // Normalize timestamps: handle ISO strings, Unix ms, or empty
  if (!ts) return "0";
  // If it's an ISO string, return as-is. If it's a number, convert.
  return isNaN(Number(ts)) ? ts : new Date(Number(ts)).toISOString();
}

/**
 * Structural deep equality for JSON-compatible data — the dedup comparator
 * used by ingestSnapshot to decide whether a wire object differs from the
 * stored copy. Skipping the assignment preserves the store's object
 * reference, which is what keeps subscribers (MessageBlock, chat list) from
 * re-rendering on unchanged data — the Wave A render-isolation invariant
 * leans on this.
 *
 * Reproduces `JSON.stringify(a) === JSON.stringify(b)` decisions exactly for
 * JSON-compatible data, but WITHOUT allocating any string (Wave B2): a
 * double `JSON.stringify` of a 100-message chat per ingest was the hot
 * path, and the allocation dominated. This recurses structurally and exits
 * on the first differing field.
 *
 * Matches JSON.stringify semantics for the cases that occur on the wire:
 *  - `undefined` values are treated as absent (stringify omits them), so
 *    `{a:1,b:undefined}` and `{a:1}` compare equal.
 *  - object key order is irrelevant (compared by key set), as two parses of
 *    structurally-equal JSON may differ in insertion order.
 *  - arrays are order-sensitive (as stringify is).
 * ingestSnapshot data is always parsed-from-JSON, so non-JSON edge cases
 * (NaN, functions, symbols, Date objects) never reach here.
 */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  // After the === check: if either side is a primitive (or null/undefined),
  // they cannot be equal unless both were the same primitive (handled).
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray || bIsArray) {
    // Arrays are order-sensitive; a non-array vs array is a mismatch.
    if (!aIsArray || !bIsArray || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  // Plain objects: compare defined keys (undefined treated as absent).
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec).filter((k) => aRec[k] !== undefined);
  const bKeys = Object.keys(bRec).filter((k) => bRec[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!deepEqual(aRec[k], bRec[k])) return false;
  }
  return true;
}

/**
 * IG-CF10: resolve the message-level attachment shadow for an incoming wire
 * message (see `AppMessage.messageLevelAttachments`).
 *
 * The server DTO merge (session-runtime-dto.ts, IG-18a) projects the
 * SELECTED variant's attachmentsJson over the message row's set, so the row
 * set is visible on the wire exactly when the selected variant carries none
 * (`attachmentsJson == null`, or no variants at all) — capture it fresh then
 * (this also heals row edits: description/include/delete flows persist to
 * the row and arrive via snapshot ingest). Otherwise the row set arrives as
 * the explicit `messageLevelAttachments` field (IG-CF10b, 2026-09-29 owner
 * defect: without it, a chat loaded with a variant selected had NO source
 * for the row set, and swiping back to the base variant kept the previous
 * variant's image on screen — identical content on swipes 1 and 2). When
 * neither is known (older server payloads) the previously captured set is
 * kept, so it survives wholesale message replacement (post-regen refresh
 * lands with the new variant selected). When neither is known at all the
 * shadow stays absent.
 */
function withMessageLevelShadow(prev: AppMessage | undefined, msg: AppMessage): AppMessage {
  const selected = msg.variants.find((variant) => variant.isSelected) ?? null;
  const shadow =
    msg.messageLevelAttachments ??
    (selected?.attachmentsJson == null ? msg.attachments : prev?.messageLevelAttachments);
  if (shadow === undefined || msg.messageLevelAttachments === shadow) return msg;
  return { ...msg, messageLevelAttachments: shadow };
}

function sameStringArray(a: string[], b: string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

/**
 * TC-5 (TOKEN_COUNT_ONCE_PLAN Wave 3): token counts the SERVER already
 * computed for one message DTO — the row's `content` → its `tokenCount`,
 * plus EVERY variant's `content` → the variant's own `tokenCount` (both
 * ride the wire since TC-4, derived from the same cl100k ladder the
 * browser's tokenizer uses, so a seeded entry equals a local encode's
 * result — the browser skips the work, never changes the number).
 *
 * Called on exactly the paths below that write a SERVER message DTO into
 * `messagesById`: ingestSnapshot (REPLACE semantics — a snapshot carrying
 * messages carries the whole current message set, so the previous chat's
 * texts drop with the switch) and the two patch appliers (ADD semantics —
 * a patch touches one message of the already-seeded snapshot). This is the
 * single seeding site — never a consumer, never a selector. Local-only
 * mutations (optimistic updateMessage, selectVariant, locally-built pending
 * rows) NEVER seed: a local row's `tokenCount` field is not a promise, only
 * a server DTO's is. A non-number count (legacy payload / cast test
 * fixture) is skipped, never seeded as garbage.
 */
function serverKnownTokenCounts(msg: AppMessage): Array<[string, number]> {
  const entries: Array<[string, number]> = [];
  if (typeof msg.tokenCount === "number") entries.push([msg.content, msg.tokenCount]);
  for (const variant of msg.variants) {
    if (typeof variant.tokenCount === "number") entries.push([variant.content, variant.tokenCount]);
  }
  return entries;
}

// ── Store ──────────────────────────────────────────────────────────────

export const useSnapshotStore = create<SnapshotStore>()(
  immer((set, get) => ({
    ...initialState,

    ingestSnapshot: (snapshot) => {
      // LC-3: the dedup comparisons below read the PRE-INGEST plain state,
      // never the draft — comparing through `draft` proxy-walks every nested
      // object the comparator touches (Immer creates and finalizes proxies
      // for the whole stored message tree per entry: 600 messages × 4.7 MB on
      // every delete/edit/swipe/send; D3 in LONG_CHAT_PERFORMANCE_REPORT).
      // Reading the plain base is behaviorally identical for comparison —
      // ids are unique within one snapshot, so no write in this ingest ever
      // changes a value a later comparison re-reads — and only the write
      // path goes through the draft.
      const base = get();
      set((draft) => {
        // ── Absence pipeline (Phase 3.4.1) ──
        // Every field is written ONLY when present in the snapshot. Absence
        // means "this endpoint did not touch this data" and preserves the
        // existing store value. An explicit `null` or `[]` still replaces.
        // Chat switching clears messages explicitly via clearMessages()
        // (see switchChatAction / createChatAction), so a non-message
        // mutation can safely omit `messages` without wiping the chat.

        // ── Chats: dictionary + sorted order (present only) ──
        if (Array.isArray(snapshot.chats)) {
          const nextChatIds = new Set<string>(snapshot.chats.map((chat) => chat.id));
          for (const id of Object.keys(draft.chatsById)) {
            if (!nextChatIds.has(id)) {
              delete draft.chatsById[id];
              delete draft.previewRevisions[id];
            }
          }
          for (const chat of snapshot.chats) {
            // LC-3: compare against the plain base — no draft proxy walk.
            if (!deepEqual(base.chatsById[chat.id], chat)) {
              draft.chatsById[chat.id] = chat;
            }
          }
          const sortedChatIds = snapshot.chats
            .map((c) => c.id)
            .sort((a, b) => {
              const chatA = draft.chatsById[a];
              const chatB = draft.chatsById[b];
              if (!chatA || !chatB) return 0;
              return toIso(chatB.updatedAt ?? "").localeCompare(toIso(chatA.updatedAt ?? ""));
            });
          if (!sameStringArray(draft.chatIds, sortedChatIds)) {
            draft.chatIds = sortedChatIds;
          }
        }

        // ── Messages: dictionary (keyed by id) + order (present only) ──
        // Absence is preserved — chat switching clears via clearMessages().
        if (Array.isArray(snapshot.messages)) {
          const chatId = snapshot.activeChat?.id ?? base.activeChat?.id;
          if (chatId) draft.previewRevisions[chatId] = (draft.previewRevisions[chatId] ?? 0) + 1;
          // TC-5: snapshot messages are SERVER DTOs — their counts are
          // promises. Replace semantics: the new snapshot's texts REPLACE
          // the map wholesale (dropping the previous chat's entries).
          const knownEntries: Array<[string, number]> = [];
          for (const msg of snapshot.messages) {
            for (const entry of serverKnownTokenCounts(msg)) knownEntries.push(entry);
          }
          replaceKnownTokenCounts(knownEntries);
          const nextMessageIds = new Set<string>(snapshot.messages.map((msg) => msg.id));
          for (const id of Object.keys(draft.messagesById)) {
            if (!nextMessageIds.has(id)) delete draft.messagesById[id];
          }
          for (const msg of snapshot.messages) {
            // IG-CF10: stamp the message-level attachment shadow BEFORE the
            // dedup comparison — a re-ingested identical snapshot keeps both
            // its reference (Wave B2) and its shadow. The stamp reads its
            // `prev` off the plain base, same as the comparison (LC-3).
            const stamped = withMessageLevelShadow(base.messagesById[msg.id], msg);
            if (!deepEqual(base.messagesById[msg.id], stamped)) {
              draft.messagesById[msg.id] = stamped;
            }
          }
          const nextOrder = snapshot.messages.map((m) => m.id);
          if (!sameStringArray(draft.messageOrder, nextOrder)) {
            draft.messageOrder = nextOrder;
          }
        }

        // ── Nullable objects: set only when the key is present ──
        // An absent key preserves the existing store value; a present key
        // writes the value (persona may be an explicit null when unset).
        if ("character" in snapshot) {
          const next = snapshot.character ?? null;
          if (!deepEqual(draft.character, next)) draft.character = next;
        }
        if ("persona" in snapshot) {
          const next = snapshot.persona ?? null;
          if (!deepEqual(draft.persona, next)) draft.persona = next;
        }
        if ("activeChat" in snapshot) {
          const next = snapshot.activeChat ?? null;
          if (!deepEqual(draft.activeChat, next)) draft.activeChat = next;
        }
        if ("activeBranch" in snapshot) {
          const next = snapshot.activeBranch ?? null;
          if (!deepEqual(draft.activeBranch, next)) draft.activeBranch = next;
        }

        // ── Arrays: replace only when present; absence preserves ──
        if (Array.isArray(snapshot.branches)) {
          if (!deepEqual(draft.branches, snapshot.branches)) draft.branches = snapshot.branches;
        }
        if (Array.isArray(snapshot.summaries)) {
          if (!deepEqual(draft.summaries, snapshot.summaries)) draft.summaries = snapshot.summaries;
        }

        // ── Traces ──
        if ("promptTrace" in snapshot) {
          const next = snapshot.promptTrace ?? null;
          if (!deepEqual(draft.promptTrace, next)) draft.promptTrace = next;
        }

        // ── All characters (global list) ──
        if (Array.isArray(snapshot.allCharacters)) {
          if (!deepEqual(draft.allCharacters, snapshot.allCharacters)) {
            draft.allCharacters = snapshot.allCharacters;
          }
        }
      });
    },

    invalidateChatPreview: (chatId) => set((draft) => {
      draft.previewRevisions[chatId] = (draft.previewRevisions[chatId] ?? 0) + 1;
    }),

    applyInsightsCompletionPatch: (response) => {
      const current = get();
      const { target, patch } = response;
      const targetMessage = current.messagesById[target.messageId];
      if (
        current.activeChat?.id !== target.chatId ||
        !targetMessage ||
        targetMessage.chatId !== target.chatId ||
        targetMessage.branchId !== target.branchId ||
        targetMessage.role !== "assistant"
      ) {
        return false;
      }
      if (
        patch.message &&
        (
          patch.message.id !== target.messageId ||
          patch.message.chatId !== target.chatId ||
          patch.message.branchId !== target.branchId ||
          patch.message.role !== "assistant" ||
          // Variant-aware: when the target carries a variantId the patch must still
          // contain that variant — a swipe/delete may have removed it mid-flight.
          (target.variantId &&
            !patch.message.variants.some((variant) => variant.id === target.variantId))
        )
      ) {
        return false;
      }

      set((draft) => {
        if (patch.objectiveState && draft.activeChat) {
          if (!deepEqual(draft.activeChat.insightsObjectiveState, patch.objectiveState)) {
            draft.activeChat.insightsObjectiveState = patch.objectiveState;
          }
        }
        if (patch.message && !deepEqual(draft.messagesById[target.messageId], patch.message)) {
          // IG-CF10: wholesale patch replacement must not drop the shadow.
          draft.messagesById[target.messageId] = withMessageLevelShadow(
            draft.messagesById[target.messageId],
            patch.message,
          );
          // TC-5: this path writes a SERVER DTO — add its known counts.
          addKnownTokenCounts(serverKnownTokenCounts(patch.message));
        }
      });
      return true;
    },

    applySceneTargetPatch: (response) => {
      const current = get();
      const { target, message } = response;
      const targetMessage = current.messagesById[target.messageId];
      // Ownership guard (mirrors applyInsightsCompletionPatch): the target must
      // still be the active chat/branch/assistant message AND the variant must
      // still exist on the message — a swipe/branch-switch/delete mid-flight
      // discards the patch rather than retargeting it onto the wrong variant.
      if (
        current.activeChat?.id !== target.chatId ||
        !targetMessage ||
        targetMessage.chatId !== target.chatId ||
        targetMessage.branchId !== target.branchId ||
        targetMessage.role !== "assistant" ||
        !target.variantId ||
        !message.variants.some((variant) => variant.id === target.variantId)
      ) {
        return false;
      }
      set((draft) => {
        if (!deepEqual(draft.messagesById[target.messageId], message)) {
          // IG-CF10: wholesale patch replacement must not drop the shadow.
          draft.messagesById[target.messageId] = withMessageLevelShadow(
            draft.messagesById[target.messageId],
            message,
          );
          // TC-5: this path writes a SERVER DTO — add its known counts.
          addKnownTokenCounts(serverKnownTokenCounts(message));
        }
      });
      return true;
    },

    clear: () =>
      set((draft) => {
        Object.assign(draft, initialState);
        // TC-5: no current snapshot texts remain — drop their known counts
        // (keeps the map holding exactly the current snapshot's texts).
        replaceKnownTokenCounts([]);
      }),

    clearMessages: () =>
      set((draft) => {
        draft.messagesById = {};
        draft.messageOrder = [];
        // TC-5: same as clear() for the message texts specifically — the
        // follow-up ingest re-seeds.
        replaceKnownTokenCounts([]);
      }),

    updateMessage: (id, partial) =>
      set((draft) => {
        const existing = draft.messagesById[id];
        if (existing) Object.assign(existing, partial);
      }),

    selectVariant: (messageId, variantIndex, direction) =>
      set((draft) => {
        const existing = draft.messagesById[messageId];
        if (existing) {
          const variant =
            existing.variants.find((item) => item.variantIndex === variantIndex) ??
            existing.variants[variantIndex];
          const resolvedVariantIndex = variant?.variantIndex ?? variantIndex;
          existing.selectedVariantIndex = resolvedVariantIndex;
          for (const item of existing.variants) {
            item.isSelected = item.variantIndex === resolvedVariantIndex;
          }
          if (variant) {
            existing.content = variant.content;
            existing.modelId = variant.modelId ?? null;
            // Swap the active Scene record locally — every variant already
            // carries its own record via the DTO, so selecting needs no fetch.
            existing.sceneTracker = variant.sceneTracker ?? null;
            // IG-CF10: mirror the server DTO merge (session-runtime-dto.ts,
            // IG-18a) locally — swipe is optimistic-only (selectVariantAction
            // persists without re-syncing), so the selected variant's set
            // must swap here or the image stays the previous variant's. A
            // null-carrying (legacy/text) variant falls back to the
            // message-level set captured at ingest. When that set was never
            // visible on the wire the current set is kept (unknowable corner
            // — today's behavior, never a stale-by-overwrite).
            if (variant.attachmentsJson != null) {
              existing.attachments = parseStoredAttachments(variant.attachmentsJson);
            } else if (existing.messageLevelAttachments !== undefined) {
              existing.attachments = existing.messageLevelAttachments;
            }
          }
        }
        draft.swipeDirection = direction;
      }),

    setSwipeDirection: (dir) =>
      set((draft) => {
        draft.swipeDirection = dir;
      }),
  }))
);

// ── Selectors ──────────────────────────────────────────────────────────

/** Subscribe to the ordered chat list (most recently updated first). */
export function useChatList() {
  return useSnapshotStore(
    useShallow((s) => {
      return s.chatIds.map((id) => s.chatsById[id]).filter(Boolean);
    }),
  );
}

/** Subscribe to a single chat's metadata. */
export function useChatMeta(chatId: string) {
  return useSnapshotStore((s) => s.chatsById[chatId] ?? null);
}

/** Subscribe to the ordered list of messages for the active chat. */
export function useOrderedMessages() {
  return useSnapshotStore(
    useShallow((s) => {
      return s.messageOrder
        .map((id) => s.messagesById[id])
        .filter((msg): msg is AppMessage => Boolean(msg));
    }),
  );
}

/** Subscribe to a single message by ID. Returns null if not found. */
export function useMessage(id: string) {
  return useSnapshotStore((s) => s.messagesById[id] ?? null);
}

/** Subscribe to macro context (character name, persona name/description, pronoun forms). */
export function useMacroContext(): MacroContext | null {
  return useSnapshotStore(
    useShallow((s) => {
      if (!s.character) return null;
      return {
        characterName: s.character.name,
        personaName: s.persona?.name ?? null,
        personaDescription: s.persona?.description ?? null,
        personaPronouns: s.persona?.pronouns ?? null,
        personaPronounForms: s.persona?.pronounForms ?? null,
      };
    }),
  );
}

/** Subscribe to the active character. */
export function useActiveCharacter() {
  return useSnapshotStore((s) => s.character);
}

/** Subscribe to the active persona. */
export function useActivePersona() {
  return useSnapshotStore((s) => s.persona);
}

/** Subscribe to the active branch. */
export function useActiveBranch() {
  return useSnapshotStore((s) => s.activeBranch);
}

/** Subscribe to branches for the active chat. */
export function useBranches() {
  return useSnapshotStore((s) => s.branches);
}

/** Subscribe to all characters list. */
export function useAllCharacters() {
  return useSnapshotStore((s) => s.allCharacters);
}

/** Subscribe to prompt trace data. */
export function usePromptTrace() {
  return useSnapshotStore(
    useShallow((s) => ({
      promptTrace: s.promptTrace,
    })),
  );
}

// Debug helper
if (typeof window !== "undefined") {
  window.__useSnapshotStore = useSnapshotStore;
}
