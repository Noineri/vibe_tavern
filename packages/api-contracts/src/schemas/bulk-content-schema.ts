import { z } from "zod";
import { BULK_CONTENT_OUTCOME, LORE_ENTRY_ROLE, tallyBulkContentOutcomes } from "@vibe-tavern/domain";

/**
 * The shared request/result contract for every bulk content action
 * (BULK_CONTENT_ACTIONS_PLAN.md, Wave 1 unit BC-11 — release 1.5.2).
 *
 * The family is deliberately scope-generic: each wave's wire unit composes its
 * request from these pieces instead of inventing shapes.
 *
 * Composed here (this unit): lorebook delete / enable / disable, and lore
 * entry delete / enable / disable plus the entry-only `setRole` (BLR-1 — one
 * role of the three on selected entries of one book) — one book per entry
 * request, the book is the scope key so entries of two books are never mixed.
 * Composed by later units (same pieces, new strict objects — NOT defined
 * here): chat messages (chat ID + branch ID + message IDs), characters
 * (character IDs), whole chats (chat IDs).
 *
 * Bounds and semantics:
 *   - `BULK_CONTENT_MAX_IDS` is the internal chunk size of ONE request, not a
 *     user-selection limit: the UI may select more, the runner splits into
 *     bounded requests (BC-13).
 *   - IDs are plain validated strings — contracts never carry branded IDs.
 *   - Exactly one outcome per input ID: "applied" (the requested change was
 *     written), "unchanged" (the row was already in the requested state),
 *     "already-absent" (the ID named no live row), "failed" (the row exists
 *     but the write was refused; a stable UI-safe reason code is REQUIRED —
 *     an enum, never free text).
 *   - Cleanup warnings ride only "applied" rows and never change the outcome:
 *     an applied row with a warning is still applied. They describe
 *     database-level follow-ups only — since Storage Unification (SU-5/B)
 *     lorebooks have NO file mirror, so a file-sync warning must never exist.
 *   - The one-outcome-per-ID invariant lives on this schema as far as Zod
 *     reaches: unique bounded result IDs, and counts must equal the per-item
 *     tally. The equality of the response ID set with the REQUEST's ID set
 *     spans two documents (Zod parses one document per call), so it belongs
 *     to the wire layer: every wire unit builds results from the admitted
 *     request list, and the runner re-asserts set equality per chunk (BC-13).
 *   - A request-level conflict — zero writes performed because the scope was
 *     rejected or a busy lane holds the chat (e.g. an active generation run)
 *     — is a separate response arm and carries NO per-item results. Its
 *     optional `detail` is a diagnostic sentence for logs and debugging,
 *     never user-facing copy (clients render the conflict code through
 *     locale keys).
 */

/** Internal chunk size of one bulk request — never a user-selection limit. */
export const BULK_CONTENT_MAX_IDS = 256;

/** A validated entity ID for bulk lists: trimmed, non-empty, no control characters. */
export const bulkContentIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value));

/**
 * The bounded, unique, non-empty ID list every bulk request carries. ONE
 * derivation of the list rules — request objects spread it under their own
 * wire key (`lorebookIds`, `entryIds`; later `messageIds`, `characterIds`,
 * `chatIds`), so a rule change lands here exactly once.
 */
export const bulkContentIdListSchema = z
  .array(bulkContentIdSchema)
  .min(1)
  .max(BULK_CONTENT_MAX_IDS)
  .refine((ids) => new Set(ids).size === ids.length);

/** The three actions BOTH lore scopes accept (books and entries). The one
 *  derivation of the shared values — the entry-only `setRole` below extends
 *  it, never re-lists it. */
const BULK_CONTENT_ACTION_VALUES = ["delete", "enable", "disable"] as const;

/** The book-scope actions. `setRole` is deliberately NOT here — the plan's
 *  constraint: "Set role is entry-only." */
export const bulkContentActionSchema = z.enum(BULK_CONTENT_ACTION_VALUES);
export type BulkContentAction = z.infer<typeof bulkContentActionSchema>;

/** The entry-scope actions: the shared three plus `setRole` (BLR-1). */
export const bulkLoreEntryActionSchema = z.enum([...BULK_CONTENT_ACTION_VALUES, "setRole"] as const);
export type BulkLoreEntryAction = z.infer<typeof bulkLoreEntryActionSchema>;

/** The three prompt roles a bulk `setRole` may target — the domain constant's
 *  values verbatim (`LORE_ENTRY_ROLE`, the same three `LoreEntryEditor`
 *  offers). The single-entry PATCH keeps its deliberately loose string role
 *  (`lorebook-schema.ts`); the batch action admits ONLY these, so an invalid
 *  role rejects the whole chunk before any write (BLR-1). */
export const bulkLoreEntryRoleSchema = z.enum([
  LORE_ENTRY_ROLE.system,
  LORE_ENTRY_ROLE.user,
  LORE_ENTRY_ROLE.assistant,
]);
export type BulkLoreEntryRole = z.infer<typeof bulkLoreEntryRoleSchema>;

/**
 * Action/enabled pairing: a flag action must state the flag it applies and it
 * must match the action; delete states no flag (the confirmation already froze
 * what goes away). A contradicting or missing pair is a client bug, refused at
 * the door before any chunk is written.
 */
function refineActionEnabledPairing(action: BulkContentAction, enabled: boolean | undefined, ctx: z.RefinementCtx): void {
  if (action === "delete") {
    if (enabled !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["enabled"], message: "delete takes no enabled flag" });
    }
    return;
  }
  const required = action === "enable";
  if (enabled === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["enabled"], message: `"${action}" requires enabled: ${required}` });
  } else if (enabled !== required) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["enabled"], message: `"${action}" requires enabled: ${required}, got ${enabled}` });
  }
}

/**
 * One book-scoped chunk: delete / enable / disable several whole lorebooks.
 * A later characters/chats/messages request composes the same way — its own
 * strict object over `bulkContentIdListSchema` + `bulkContentActionSchema`.
 */
export const bulkLorebookActionRequestSchema = z
  .object({
    action: bulkContentActionSchema,
    lorebookIds: bulkContentIdListSchema,
    enabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((request, ctx) => refineActionEnabledPairing(request.action, request.enabled, ctx));
export type BulkLorebookActionRequest = z.infer<typeof bulkLorebookActionRequestSchema>;

/**
 * One entry-scoped chunk inside ONE book: the book ID is the explicit scope
 * key, so entries of two books are never mixed on one request. The wire layer
 * cross-checks it against the route's `:lorebookId` before admitting rows.
 *
 * BLR-1 made the request a discriminated union on `action` (the wire shape
 * BC-11 accepted is arm 1 verbatim): the shared delete/enable/disable arm
 * pairs its `enabled` flag exactly as before, and the entry-only `setRole`
 * arm carries ONE role of the three and nothing else. Strictness is the
 * requirement's door — each arm refuses every field it does not name, so an
 * invalid role, an `enabled` flag on `setRole`, a role on a flag action, an
 * unknown key, a duplicate or an over-limit ID list rejects the whole chunk
 * before any write. The union also hands the wire layer a TS-discriminable
 * `action`, so the adapter narrows the `setRole` arm's REQUIRED role with no
 * cast — the same guarantee Zod's cross-arm refinement alone cannot type.
 */
const bulkLoreEntryFlagActionRequestSchema = z
  .object({
    lorebookId: bulkContentIdSchema,
    action: bulkContentActionSchema,
    entryIds: bulkContentIdListSchema,
    enabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((request, ctx) => refineActionEnabledPairing(request.action, request.enabled, ctx));

const bulkLoreEntrySetRoleRequestSchema = z
  .object({
    lorebookId: bulkContentIdSchema,
    action: z.literal("setRole"),
    entryIds: bulkContentIdListSchema,
    role: bulkLoreEntryRoleSchema,
  })
  .strict();

export const bulkLoreEntryActionRequestSchema = z.discriminatedUnion("action", [
  bulkLoreEntryFlagActionRequestSchema,
  bulkLoreEntrySetRoleRequestSchema,
]);
export type BulkLoreEntryActionRequest = z.infer<typeof bulkLoreEntryActionRequestSchema>;

// ─── Per-item outcomes ───────────────────────────────────────────────────────

/** Exactly one of these per input ID — the domain vocabulary's wire values
 *  verbatim (BC-14's one source, `BULK_CONTENT_OUTCOME`; the store, the
 *  adapter and the web runner type their outcomes from the same constant,
 *  mirrored through `Object.values` exactly like `CHAT_MODE` in
 *  agent-kind-settings-schema.ts). */
export const bulkContentOutcomeSchema = z.enum(Object.values(BULK_CONTENT_OUTCOME));
export type BulkContentOutcome = z.infer<typeof bulkContentOutcomeSchema>;

/**
 * Why a row failed, as a stable UI-safe code — the client maps codes to locale
 * keys; the wire never carries a raw error string. "busy": a run holds this
 * row's lane; "constraint": an ownership/integrity rule refused the row after
 * admission; "internal": an unexpected store error, no internals attached.
 * Extending this enum is a contract change, made deliberately per wave.
 */
export const bulkContentFailureReasonSchema = z.enum(["busy", "constraint", "internal"]);
export type BulkContentFailureReason = z.infer<typeof bulkContentFailureReasonSchema>;

/**
 * Follow-up cleanup that rode an applied deletion — database-level only:
 * "cascaded-children" (child rows went with the deleted parent, e.g. book
 * entries with their book), "dangling-refs-cleaned" (references to the removed
 * row were dropped, e.g. character-book links). Never a file-sync code.
 */
export const bulkContentCleanupWarningSchema = z.enum(["cascaded-children", "dangling-refs-cleaned"]);
export type BulkContentCleanupWarning = z.infer<typeof bulkContentCleanupWarningSchema>;

/** The result row for exactly one input ID. */
export const bulkContentItemResultSchema = z
  .object({
    id: bulkContentIdSchema,
    outcome: bulkContentOutcomeSchema,
    /** Present exactly when outcome is "failed". */
    reason: bulkContentFailureReasonSchema.optional(),
    /** Present only on "applied" rows; never alters the outcome. */
    warnings: z
      .array(bulkContentCleanupWarningSchema)
      .min(1)
      .refine((codes) => new Set(codes).size === codes.length)
      .optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.outcome === "failed" && item.reason === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "a failed row requires a reason code" });
    }
    if (item.outcome !== "failed" && item.reason !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "only a failed row carries a reason code" });
    }
    if (item.outcome !== "applied" && item.warnings !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["warnings"], message: "cleanup warnings ride only applied rows" });
    }
  });
export type BulkContentItemResult = z.infer<typeof bulkContentItemResultSchema>;

/** Per-outcome tallies of one chunk; the result schema pins them to the
 *  items. The keys are the domain counts shape (`BulkContentCounts`, BC-14):
 *  the `satisfies` pins key parity with `BULK_CONTENT_OUTCOME`'s camelCase
 *  keys — a key added to or dropped from the vocabulary fails here until this
 *  shape follows. */
export const bulkContentCountsSchema = z
  .object({
    applied: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    alreadyAbsent: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  } satisfies { [K in keyof typeof BULK_CONTENT_OUTCOME]: z.ZodNumber })
  .strict();
export type BulkContentCounts = z.infer<typeof bulkContentCountsSchema>;

/**
 * The counts block must equal the per-item tally — the schema-level half of
 * the one-outcome-per-ID invariant (the request-to-response ID-set equality
 * spans two documents and belongs to the wire layer; see the module header).
 * The tally itself is the domain's one derivation (`tallyBulkContentOutcomes`,
 * BC-14) — the refinement only compares it against the submitted counts.
 */
function refineResultCounts(
  value: { results: ReadonlyArray<BulkContentItemResult>; counts: BulkContentCounts },
  ctx: z.RefinementCtx,
): void {
  const tally = tallyBulkContentOutcomes(value.results);
  if (value.counts.applied !== tally.applied) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["counts", "applied"], message: `counts.applied ${value.counts.applied} must equal the applied tally ${tally.applied}` });
  }
  if (value.counts.unchanged !== tally.unchanged) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["counts", "unchanged"], message: `counts.unchanged ${value.counts.unchanged} must equal the unchanged tally ${tally.unchanged}` });
  }
  if (value.counts.alreadyAbsent !== tally.alreadyAbsent) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["counts", "alreadyAbsent"], message: `counts.alreadyAbsent ${value.counts.alreadyAbsent} must equal the already-absent tally ${tally.alreadyAbsent}` });
  }
  if (value.counts.failed !== tally.failed) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["counts", "failed"], message: `counts.failed ${value.counts.failed} must equal the failed tally ${tally.failed}` });
  }
}

/**
 * The success body of one chunk: one outcome per admitted input ID plus the
 * matching counts. `results` bounds and uniqueness mirror the request list.
 */
export const bulkContentResultSchema = z
  .object({
    results: z
      .array(bulkContentItemResultSchema)
      .min(1)
      .max(BULK_CONTENT_MAX_IDS)
      .refine((items) => new Set(items.map((item) => item.id)).size === items.length),
    counts: bulkContentCountsSchema,
  })
  .strict()
  .superRefine((value, ctx) => refineResultCounts(value, ctx));
export type BulkContentResult = z.infer<typeof bulkContentResultSchema>;

// ─── Request-level conflict (zero writes) ────────────────────────────────────

/**
 * Why a whole request performed zero writes. "scope": the request's scope was
 * rejected at admission (e.g. a foreign book ID); "busy": a busy lane holds
 * the scope (e.g. an active generation run on the chat). Extending is a
 * contract change.
 */
export const bulkContentConflictCodeSchema = z.enum(["scope", "busy"]);
export type BulkContentConflictCode = z.infer<typeof bulkContentConflictCodeSchema>;

/** The conflict arm's fields, shared by the standalone schema and the union. */
const bulkRequestConflictFields = {
  conflict: bulkContentConflictCodeSchema,
  /**
   * Optional diagnostic sentence for logs and debugging — English, possibly
   * with raw IDs. NEVER user-facing copy: clients do not display it
   * verbatim; they render the `conflict` code through locale keys in every
   * shipped locale (EN, RU, zh-CN).
   */
  detail: z.string().min(1).max(512).optional(),
};

/**
 * The zero-write response body: the whole request was refused before any
 * mutation. Carries NO per-item results — the client's selection stays frozen
 * for an explicit retry.
 */
export const bulkContentRequestConflictSchema = z.object(bulkRequestConflictFields).strict();
export type BulkContentRequestConflict = z.infer<typeof bulkContentRequestConflictSchema>;

/**
 * The whole wire body of a bulk request, discriminated by `status`: "done"
 * (the chunk executed; per-item outcomes and counts inside) or "conflict"
 * (zero writes; the typed refusal). Wire units return this body whatever HTTP
 * status they pair it with, so the client parses it status-independently.
 */
export const bulkContentResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("done"), result: bulkContentResultSchema }).strict(),
  z.object({ status: z.literal("conflict"), ...bulkRequestConflictFields }).strict(),
]);
export type BulkContentResponse = z.infer<typeof bulkContentResponseSchema>;
