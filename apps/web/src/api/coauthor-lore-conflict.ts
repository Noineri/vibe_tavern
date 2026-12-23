/**
 * A refused co-author lore Apply's typed error (owner decision 2026-12-23).
 * The field-by-field Apply refuses BEFORE anything is written when one and
 * the same field changed on both sides — HTTP 422 with
 * `error.details = { code: "lore_draft_conflict", conflicts, cardUpdated }`,
 * one item per conflicting field (`kind`: "lorebook" | "entry"), plus the
 * rare shape where a value slipped in while the Apply was running: the same
 * code with `cardUpdated: true` (the card was already updated, the lore was
 * not). The catch names the refusal in the user's language — the sentence and
 * the conflict list live in `lib/coauthor-lore-conflict.ts`; this module only
 * reads the body once and decides between the typed error and the shared
 * mapping every other failure keeps. The precedent for a typed error from a
 * body read once is `sendChatMessageError` (chat-api.ts).
 *
 * Pure body-reading, DOM-free — pinned by `coauthor-lore-conflict.test.ts`
 * beside `chat-api-send-error.test.ts`.
 */
import type { ProviderErrorCategory } from "@vibe-tavern/api-contracts";
import { errorFromBody, type RpcErrorBody, type RpcResponse } from "./unwrap.js";

/** One field changed on BOTH sides — the server's refusal item (wire shape,
 *  mirrored from the store's `CoauthorLoreConflict`). */
export interface CoauthorLoreConflictItem {
  kind: "lorebook" | "entry";
  id: string;
  /** The lorebook's name or the entry's title — what the refusal names. */
  title: string;
  /** The conflicting field's name (the draft node's own key). */
  field: string;
}

/** The refused Apply as a typed error — the form's catch branches on it to
 *  render the refusal sentence instead of the server's English message. */
export class CoauthorLoreConflictError extends Error {
  constructor(
    message: string,
    readonly conflicts: CoauthorLoreConflictItem[],
    readonly cardUpdated: boolean,
  ) {
    super(message);
    this.name = "CoauthorLoreConflictError";
  }
}

/** The refused Apply's error body: the shared error envelope whose
 *  `details` on the typed refusal carries the code, the conflicts and the
 *  cardUpdated flag — a superset of the shared shape (the provider category
 *  stays optional for the shared mapping), so ONE body view serves both
 *  paths. */
interface LoreDraftConflictBody extends RpcErrorBody {
  error?: string | { message?: string; code?: string; details?: { category?: ProviderErrorCategory; code?: unknown; conflicts?: unknown; cardUpdated?: unknown } };
}

/** Is `value` a non-empty array of well-formed conflict items? All-or-nothing:
 *  one malformed item means the whole body falls to the shared error mapping
 *  with the server's message (the typed refusal is never shown half-read). */
function isWellFormedConflicts(value: unknown): value is CoauthorLoreConflictItem[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((item) => {
    if (typeof item !== "object" || item === null) return false;
    const { kind, id, title, field } = item as Record<string, unknown>;
    return (kind === "lorebook" || kind === "entry")
      && typeof id === "string"
      && typeof title === "string"
      && typeof field === "string";
  });
}

/** Map a refused `applyCoauthorDraft` response to its error. A 422 whose
 *  `error.details.code` is `lore_draft_conflict` with a well-formed conflicts
 *  list answers the typed {@link CoauthorLoreConflictError}; every other body
 *  (another code, the code without a well-formed list, any other status)
 *  answers the shared {@link errorFromBody} mapping unchanged. The body is
 *  read once. */
export async function coauthorApplyError(response: RpcResponse): Promise<Error> {
  const body = (await response.json().catch(() => null)) as LoreDraftConflictBody | null;
  if (response.status === 422) {
    const error = typeof body?.error === "object" ? body.error : undefined;
    const details = error?.details;
    if (details?.code === "lore_draft_conflict" && isWellFormedConflicts(details.conflicts)) {
      const message = typeof error?.message === "string" && error.message.length > 0
        ? error.message
        : "Lore draft conflict";
      return new CoauthorLoreConflictError(message, details.conflicts, details.cardUpdated === true);
    }
  }
  return errorFromBody(body, response.status);
}
