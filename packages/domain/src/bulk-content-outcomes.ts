/**
 * THE ONE SOURCE of the bulk content outcome vocabulary and the per-outcome
 * tally (BULK_CONTENT_ACTIONS_PLAN.md unit BC-14_outcome_source) — pure, no
 * imports, so every layer of the graph may read it. Consumers: the wire
 * contract (packages/api-contracts/src/schemas/bulk-content-schema.ts — the
 * outcome enum, the counts schema and its counts-equal-tally refinement), the
 * lorebook bulk store (packages/db/src/stores/lorebook-bulk-actions.ts), the
 * API adapter (services/api/src/api/adapters/lorebook-adapter.ts) and the web
 * batch runner (apps/web/src/lib/bulk-content-mutation.ts). Before this
 * module the tally lived in four hand-kept copies; this one replaces them all.
 *
 * Semantics (BC-11 contract): exactly one outcome per input ID — "applied"
 * (the requested change was written), "unchanged" (the row was already in the
 * requested state), "already-absent" (the ID named no live row), "failed"
 * (the row exists but the write was refused).
 */

/** The bulk outcome vocabulary with the exact wire values. The camelCase keys
 *  double as the counts keys (`alreadyAbsent` ↔ wire "already-absent"), so
 *  this object is also the one key list the zero counts derive from. */
export const BULK_CONTENT_OUTCOME = {
  applied: "applied",
  unchanged: "unchanged",
  alreadyAbsent: "already-absent",
  failed: "failed",
} as const;

export type BulkContentOutcome = typeof BULK_CONTENT_OUTCOME[keyof typeof BULK_CONTENT_OUTCOME];

/** Per-outcome tallies of one bulk call — the counts block every consumer
 *  types its results with (the wire contract's `bulkContentCountsSchema`
 *  keeps key parity with `BULK_CONTENT_OUTCOME` by compile check). */
export interface BulkContentCounts {
  applied: number;
  unchanged: number;
  alreadyAbsent: number;
  failed: number;
}

/** Zero tallies for the whole vocabulary — the keys come from
 *  `BULK_CONTENT_OUTCOME`'s key list (the one key list), never re-listed, so
 *  a vocabulary change widens the zero object with the vocabulary.
 *  `Object.fromEntries` widens keys to `string`, hence the single structural
 *  assertion (deliberately not `as any`). */
function zeroCounts(): BulkContentCounts {
  return Object.fromEntries(
    Object.keys(BULK_CONTENT_OUTCOME).map((key) => [key, 0] as const),
  ) as Record<keyof typeof BULK_CONTENT_OUTCOME, number>;
}

/**
 * One count per item by outcome — THE derivation, so the counts-equal-tally
 * invariant holds by construction everywhere: the contract's counts
 * refinement compares against it, and the store, the adapter and the web
 * runner build their counts with it. Input order is irrelevant.
 */
export function tallyBulkContentOutcomes(
  items: ReadonlyArray<{ outcome: BulkContentOutcome }>,
): BulkContentCounts {
  const counts = zeroCounts();
  for (const item of items) {
    if (item.outcome === BULK_CONTENT_OUTCOME.applied) counts.applied += 1;
    else if (item.outcome === BULK_CONTENT_OUTCOME.unchanged) counts.unchanged += 1;
    else if (item.outcome === BULK_CONTENT_OUTCOME.alreadyAbsent) counts.alreadyAbsent += 1;
    else if (item.outcome === BULK_CONTENT_OUTCOME.failed) counts.failed += 1;
    else {
      // Exhaustive by construction: `outcome` is `BULK_CONTENT_OUTCOME`'s
      // union, so once every value has a branch above it narrows to `never`
      // here — a vocabulary value added without a branch fails to compile.
      const unhandled: never = item.outcome;
      throw new Error(`bulk-content-outcomes: outcome outside the vocabulary: ${JSON.stringify(unhandled)}`);
    }
  }
  return counts;
}
