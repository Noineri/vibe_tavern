/**
 * A refused co-author Apply's typed errors (owner decision 2026-12-23). The
 * field-by-field Apply refuses BEFORE anything is written when one and the
 * same field changed on both sides — HTTP 422 with
 * `error.details = { code, conflicts, ... }`, one item per conflicting field:
 * the LORE draft's refusal (`code: "lore_draft_conflict"`) carries items with
 * `kind`/`id`/`title`/`field` plus the rare `cardUpdated: true` shape (a value
 * slipped in while the Apply was running — the card was already updated, the
 * lore was not); the CARD proposal's refusal (`code: "card_draft_conflict"`)
 * carries `{ field }` or `{ field: "alternateGreetings", index }` (the tools'
 * 1-based index; the first message is `{ field: "firstMessage" }`), per
 * `CoauthorCardDraftConflict` in api-contracts. The catch names the refusal in
 * the user's language — each sentence and conflict list lives beside the
 * review (`lib/coauthor-lore-conflict.ts` / `lib/coauthor-card-conflict.ts`);
 * this module only reads the body ONCE and decides between the typed errors
 * and the shared mapping every other failure keeps. The precedent for a typed
 * error from a body read once is `sendChatMessageError` (chat-api.ts).
 *
 * Pure body-reading, DOM-free — pinned by `coauthor-lore-conflict.test.ts`
 * beside `chat-api-send-error.test.ts`.
 */
import type { CoauthorCardDraftConflict, ProviderErrorCategory } from "@vibe-tavern/api-contracts";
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

/** The refused card proposal as a typed error — the form's catch branches on
 *  it to render the card refusal sentence instead of the server's English
 *  message. A sibling of {@link CoauthorLoreConflictError}: the two refusals
 *  share the body reader and the catch's shape, never a class. */
export class CoauthorCardConflictError extends Error {
  constructor(
    message: string,
    readonly conflicts: CoauthorCardDraftConflict[],
  ) {
    super(message);
    this.name = "CoauthorCardConflictError";
  }
}

/** The refused Apply's error body: the shared error envelope whose
 *  `details` on a typed refusal carries the code, the conflicts and — on the
 *  lore refusal only — the cardUpdated flag — a superset of the shared shape
 *  (the provider category stays optional for the shared mapping), so ONE body
 *  view serves every path. */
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

/** The card refusal's own all-or-nothing check: every item is an object with
 *  a string `field`; `index` (the 1-based alternate-greeting slot) may be
 *  absent, never another type. */
function isWellFormedCardConflicts(value: unknown): value is CoauthorCardDraftConflict[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((item) => {
    if (typeof item !== "object" || item === null) return false;
    const { field, index } = item as Record<string, unknown>;
    return typeof field === "string"
      && (index === undefined || typeof index === "number");
  });
}

/** Map a refused `applyCoauthorDraft` response to its error. A 422 whose
 *  `error.details.code` is `lore_draft_conflict` (well-formed lore items) or
 *  `card_draft_conflict` (well-formed card fields) answers the matching typed
 *  error; every other body (another code, the code without a well-formed
 *  list, any other status) answers the shared {@link errorFromBody} mapping
 *  unchanged. The body is read once. */
export async function coauthorApplyError(response: RpcResponse): Promise<Error> {
  const body = (await response.json().catch(() => null)) as LoreDraftConflictBody | null;
  if (response.status === 422) {
    const error = typeof body?.error === "object" ? body.error : undefined;
    const details = error?.details;
    const message = typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : "";
    if (details?.code === "lore_draft_conflict" && isWellFormedConflicts(details.conflicts)) {
      return new CoauthorLoreConflictError(message || "Lore draft conflict", details.conflicts, details.cardUpdated === true);
    }
    if (details?.code === "card_draft_conflict" && isWellFormedCardConflicts(details.conflicts)) {
      return new CoauthorCardConflictError(message || "Card draft conflict", details.conflicts);
    }
  }
  return errorFromBody(body, response.status);
}
