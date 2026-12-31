/**
 * Bulk lore mutations (BULK_CONTENT_ACTIONS_PLAN.md, Wave 2 unit BC-21).
 *
 * Extracted from `lorebook-store.ts` — that file sits on its arch-gate line
 * budget (775/800 when this landed), so the bulk logic lives here and the
 * store keeps two thin delegating methods (the same extraction precedent as
 * `lorebook-links.ts` and `coauthor-lore-apply.ts`).
 *
 * Semantics (plan «Non-negotiable constraints» + the BC-11 contract,
 * `packages/api-contracts/src/schemas/bulk-content-schema.ts`):
 *   - ONE outcome per input ID: "applied" (the requested change was written),
 *     "unchanged" (the row already held the requested state — NO write at
 *     all, not even an updatedAt bump, the coauthor Apply's precedent), or
 *     "already-absent" (the ID names no live row — a per-item outcome, never
 *     a rejection). The wire may also emit "failed" with a reason code; a
 *     store-level failure is a THROWN error with zero writes (the transaction
 *     rolls back), so this module never produces that outcome itself.
 *   - Entry requests are scoped to ONE book: every selected ID is checked to
 *     belong to that lorebookId INSIDE the same transaction as the write, and
 *     a foreign ID (an entry of another book) refuses the whole request with
 *     zero writes — the request-level "scope" conflict arm. A book ID that
 *     names no row is NOT special-cased: with only-ghost entry IDs the call is
 *     an honest all-absent no-op, and with real entries it surfaces as the
 *     scope conflict through their own lorebookId (the wire unit preflights
 *     the book row if it wants a cleaner refusal).
 *   - The role action (BLR-1, `bulkSetEntriesRoleTx`) moves ONLY each entry's
 *     `role` column plus the ordinary update stamp `updateEntry` writes
 *     (updatedAt); placement, depth, ordering, activation, enabled flags,
 *     content, the parent book and all bindings stay exactly as they were —
 *     DISABLED entries accept the role too (the column is orthogonal to
 *     activation, exactly the flag action's precedent). The role is the
 *     domain's three-value `LoreEntryRole` (LORE_ENTRY_ROLE); the wire
 *     contract already refused every other string, and the store keeps the
 *     typed seam rather than re-validating a loose string.
 *   - Book flag requests move ONLY each book's `enabled` column — entries and
 *     links are untouched by design (a disabled book still gates its entries
 *     through the activation read, which filters on that same column).
 *   - There is NO book bulk delete here: the wire unit (BC-22) reuses
 *     `LorebookStore.deleteLorebook` per admitted ID, so the leftover-file
 *     cleanup (`content.deleteEntity`) stays single-sourced. Entry bulk delete
 *     is a plain row delete exactly like the single `deleteEntry` — entries
 *     never had entity files, and since SU-5/B lorebooks have no file mirror
 *     either, so no bulk path may write one.
 *
 * The outcome/conflict discriminants below restate BC-11's values verbatim
 * ("applied"/"unchanged"/"already-absent", "done"/"conflict", "scope"):
 * packages/db sits BESIDE api-contracts in the dependency graph (db ← domain
 * only — the `CoauthorLoreDraftBundle` precedent in coauthor-lore-apply.ts)
 * and must not import it; the wire unit maps these one-to-one onto
 * `bulkContentResponseSchema`. The counts tally mirrors the contract's
 * `refineResultCounts` derivation — same discriminants, same key names — a
 * deliberate fork: the dependency graph allows no shared source module, and
 * the contract's copy is a Zod refinement, not an importable function.
 */
import { eq, inArray } from 'drizzle-orm';
import { lorebooks, loreEntries } from '../db-schema.js';
import type { LoreEntryRole } from '@vibe-tavern/domain';
import type { AppDb } from '../db-connection.js';

/** The flag/delete entry actions the store executes — BC-11
 *  `bulkContentActionSchema` values. `setRole` is deliberately NOT in this
 *  union: it carries a required role parameter, so BLR-1 dispatches it to
 *  its own method (`bulkSetEntriesRoleTx`) behind a typed seam — the
 *  `bulkSetLorebooksEnabledTx` precedent for a parametrized single-column
 *  write. Book DELETE is deliberately not a store action (see the module
 *  header). */
export type LoreBulkEntryAction = 'delete' | 'enable' | 'disable';

/** Per-item outcome discriminants — BC-11 `bulkContentOutcomeSchema` minus
 *  "failed" (a store failure throws with zero writes; only the wire layer
 *  can produce a per-item "failed" row). */
export type LoreBulkItemOutcome = 'applied' | 'unchanged' | 'already-absent';

/** One outcome row per input ID, in input order — the wire's
 *  `bulkContentItemResultSchema` accepts this shape as-is: `reason` is
 *  optional and absent (no row failed here), and `warnings` is absent too
 *  (an entry has no child rows to cascade and no file mirror to warn about;
 *  the wire adds `cascaded-children` only for whole-book deletion). */
export interface LoreBulkItemResult {
  id: string;
  outcome: LoreBulkItemOutcome;
}

/** Per-outcome tallies of one call — key names match BC-11's
 *  `bulkContentCountsSchema`. `failed` is structurally present (always 0
 *  from the store) so the wire can pass the block through unchanged. */
export interface LoreBulkCounts {
  applied: number;
  unchanged: number;
  alreadyAbsent: number;
  failed: number;
}

/** The success arm's payload — structurally the contract's
 *  `bulkContentResultSchema` body (results + counts, always equal). */
export interface LoreBulkResult {
  results: LoreBulkItemResult[];
  counts: LoreBulkCounts;
}

/** The zero-write refusal for a foreign entry — the contract's `conflict`
 *  arm with code "scope". `foreignEntryId` names the first offender so the
 *  wire can build its UI-safe `detail` sentence. */
export interface LoreBulkScopeConflict {
  status: 'conflict';
  conflict: 'scope';
  foreignEntryId: string;
}

/** The full return of an entry bulk call: the done arm carries the
 *  contract's `result` payload; the conflict arm performed zero writes. */
export type LoreEntryBulkActionResult =
  | { status: 'done'; result: LoreBulkResult }
  | LoreBulkScopeConflict;

/** Derive the counts block from the outcome rows — the one derivation, so
 *  the counts-equal-tally invariant holds by construction. */
function tally(results: ReadonlyArray<LoreBulkItemResult>): LoreBulkCounts {
  const counts: LoreBulkCounts = { applied: 0, unchanged: 0, alreadyAbsent: 0, failed: 0 };
  for (const item of results) {
    if (item.outcome === 'applied') counts.applied += 1;
    else if (item.outcome === 'unchanged') counts.unchanged += 1;
    else counts.alreadyAbsent += 1;
  }
  return counts;
}

/**
 * Delete / enable / disable several entries of ONE book — the BC-21 store
 * seam behind `LorebookStore.bulkMutateEntries`.
 *
 * The scope check and the writes share ONE transaction: a foreign ID is
 * refused BEFORE any write, and a failure part-way rolls every earlier write
 * back, so the caller never observes a partial batch. Synchronous callback
 * (ASYNC_TRANSACTION_AUDIT step 3 — see reorderEntries in
 * lorebook-store.ts): only synchronous bun:sqlite work happens here.
 *
 * The input list is collapsed to unique IDs first — the wire schema refuses
 * duplicates (BC-11), and collapsing keeps "one outcome per input ID" true
 * even for a hand-rolled duplicate call. An empty list is a legal no-op
 * (the wire's `min(1)` is the admission gate, not the store's).
 */
export async function bulkMutateEntriesTx(
  db: AppDb,
  lorebookId: string,
  action: LoreBulkEntryAction,
  entryIds: ReadonlyArray<string>,
  now: string,
): Promise<LoreEntryBulkActionResult> {
  const uniqueIds = [...new Set(entryIds)];
  if (uniqueIds.length === 0) {
    return { status: 'done', result: { results: [], counts: tally([]) } };
  }
  const flagValue = action === 'enable' ? 1 : 0;
  return db.transaction((tx): LoreEntryBulkActionResult => {
    const rows = tx
      .select({ id: loreEntries.id, lorebookId: loreEntries.lorebookId, enabled: loreEntries.enabled })
      .from(loreEntries)
      .where(inArray(loreEntries.id, uniqueIds))
      .all();

    // Scope check (plan: "a foreign ID rejects the request without any
    // mutation") over the transaction's OWN reads, before the first write —
    // even though the domestic IDs listed earlier would already be writable.
    const foreign = rows.find((row) => row.lorebookId !== lorebookId);
    if (foreign) {
      return { status: 'conflict', conflict: 'scope', foreignEntryId: foreign.id };
    }

    const byId = new Map(rows.map((row) => [row.id, row] as const));
    const results: LoreBulkItemResult[] = [];
    const writeIds: string[] = [];
    for (const id of uniqueIds) {
      const row = byId.get(id);
      if (row === undefined) {
        results.push({ id, outcome: 'already-absent' });
        continue;
      }
      if (action === 'delete') {
        results.push({ id, outcome: 'applied' });
        writeIds.push(id);
        continue;
      }
      if (row.enabled === flagValue) {
        // Already at the requested flag: no write at all — not even updatedAt.
        results.push({ id, outcome: 'unchanged' });
        continue;
      }
      results.push({ id, outcome: 'applied' });
      writeIds.push(id);
    }

    // The writes — one PK-addressed statement per ID (the reorderEntries
    // shape): a mid-batch failure aborts the whole transaction, so no earlier
    // write survives, and 256+ IDs stay one all-or-nothing chunk (the wire
    // runner owns splitting requests, never the store).
    for (const id of writeIds) {
      if (action === 'delete') {
        tx.delete(loreEntries).where(eq(loreEntries.id, id)).run();
      } else {
        tx
          .update(loreEntries)
          .set({ enabled: flagValue, updatedAt: now })
          .where(eq(loreEntries.id, id))
          .run();
      }
    }
    return { status: 'done', result: { results, counts: tally(results) } };
  });
}

/**
 * Set ONE prompt role on several entries of ONE book — the BLR-1 store seam
 * behind `LorebookStore.bulkSetEntriesRole`.
 *
 * Same transaction shape as `bulkMutateEntriesTx`: the one-book ownership
 * preflight shares the write transaction (a foreign ID refuses the whole
 * request with zero writes), one PK-addressed statement per applied ID, and a
 * mid-batch failure rolls every earlier write back. The write moves ONLY
 * `role` and the ordinary update stamp (`updatedAt` — the fields `updateEntry`
 * sets today); a row already at the target role is "unchanged" and is not
 * written at all. The role column is stored raw (the field spec's `raw`
 * coerce) and the value is the domain's `LoreEntryRole`, so the row and the
 * activation read (`listAllActiveForChat`) agree with what the single-entry
 * PATCH writes for the same value — the very next assembly on the same
 * runtime reads it with no resync step (SU-5/B: the row is the whole entry).
 */
export async function bulkSetEntriesRoleTx(
  db: AppDb,
  lorebookId: string,
  role: LoreEntryRole,
  entryIds: ReadonlyArray<string>,
  now: string,
): Promise<LoreEntryBulkActionResult> {
  const uniqueIds = [...new Set(entryIds)];
  if (uniqueIds.length === 0) {
    return { status: 'done', result: { results: [], counts: tally([]) } };
  }
  return db.transaction((tx): LoreEntryBulkActionResult => {
    const rows = tx
      .select({ id: loreEntries.id, lorebookId: loreEntries.lorebookId, role: loreEntries.role })
      .from(loreEntries)
      .where(inArray(loreEntries.id, uniqueIds))
      .all();

    // Scope check (plan: "a foreign ID rejects the request without any
    // mutation") over the transaction's OWN reads, before the first write.
    const foreign = rows.find((row) => row.lorebookId !== lorebookId);
    if (foreign) {
      return { status: 'conflict', conflict: 'scope', foreignEntryId: foreign.id };
    }

    const byId = new Map(rows.map((row) => [row.id, row] as const));
    const results: LoreBulkItemResult[] = [];
    const writeIds: string[] = [];
    for (const id of uniqueIds) {
      const row = byId.get(id);
      if (row === undefined) {
        results.push({ id, outcome: 'already-absent' });
        continue;
      }
      if (row.role === role) {
        // Already at the target role: no write at all — not even updatedAt.
        results.push({ id, outcome: 'unchanged' });
        continue;
      }
      results.push({ id, outcome: 'applied' });
      writeIds.push(id);
    }

    for (const id of writeIds) {
      tx
        .update(loreEntries)
        .set({ role, updatedAt: now })
        .where(eq(loreEntries.id, id))
        .run();
    }
    return { status: 'done', result: { results, counts: tally(results) } };
  });
}

/**
 * Enable / disable several whole books — the BC-21 store seam behind
 * `LorebookStore.bulkSetLorebooksEnabled`. Only each book's `enabled` column
 * moves (entries and links are untouched by design); unchanged books get no
 * write at all; a nonexistent ID is a per-item "already-absent". One
 * transaction, so a mid-batch failure rolls every earlier flag write back.
 */
export async function bulkSetLorebooksEnabledTx(
  db: AppDb,
  lorebookIds: ReadonlyArray<string>,
  enabled: boolean,
  now: string,
): Promise<LoreBulkResult> {
  const uniqueIds = [...new Set(lorebookIds)];
  if (uniqueIds.length === 0) {
    return { results: [], counts: tally([]) };
  }
  const flagValue = enabled ? 1 : 0;
  return db.transaction((tx): LoreBulkResult => {
    const rows = tx
      .select({ id: lorebooks.id, enabled: lorebooks.enabled })
      .from(lorebooks)
      .where(inArray(lorebooks.id, uniqueIds))
      .all();
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    const results: LoreBulkItemResult[] = [];
    const writeIds: string[] = [];
    for (const id of uniqueIds) {
      const row = byId.get(id);
      if (row === undefined) {
        results.push({ id, outcome: 'already-absent' });
        continue;
      }
      if (row.enabled === flagValue) {
        // Already at the requested flag: no write at all — not even updatedAt.
        results.push({ id, outcome: 'unchanged' });
        continue;
      }
      results.push({ id, outcome: 'applied' });
      writeIds.push(id);
    }
    for (const id of writeIds) {
      tx
        .update(lorebooks)
        .set({ enabled: flagValue, updatedAt: now })
        .where(eq(lorebooks.id, id))
        .run();
    }
    return { results, counts: tally(results) };
  });
}
