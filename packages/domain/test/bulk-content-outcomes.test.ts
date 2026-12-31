import { describe, expect, test } from "bun:test";
import {
  BULK_CONTENT_OUTCOME,
  tallyBulkContentOutcomes,
  type BulkContentCounts,
} from "../src/bulk-content-outcomes.js";

// T0 pure logic — no doubles, no globals, no I/O. The observable contract:
// `BULK_CONTENT_OUTCOME` is the four-value wire vocabulary verbatim, and
// `tallyBulkContentOutcomes` produces exactly one per-outcome count per item
// regardless of input order (BC-14_outcome_source — the one derivation the
// contract, store, adapter and runner all consume).

describe("BULK_CONTENT_OUTCOME", () => {
  test("carries exactly the four wire values", () => {
    expect(BULK_CONTENT_OUTCOME).toEqual({
      applied: "applied",
      unchanged: "unchanged",
      alreadyAbsent: "already-absent",
      failed: "failed",
    });
  });
});

describe("tallyBulkContentOutcomes", () => {
  test("counts a mixed list per outcome", () => {
    expect(
      tallyBulkContentOutcomes([
        { outcome: "applied" },
        { outcome: "unchanged" },
        { outcome: "already-absent" },
        { outcome: "failed" },
        { outcome: "applied" },
        { outcome: "already-absent" },
      ] as const),
    ).toEqual({ applied: 2, unchanged: 1, alreadyAbsent: 2, failed: 1 });
  });

  test("an empty list gives all zeros", () => {
    expect(tallyBulkContentOutcomes([])).toEqual({
      applied: 0,
      unchanged: 0,
      alreadyAbsent: 0,
      failed: 0,
    });
  });

  test("counts exactly one increment per item — the tallies sum to the item count", () => {
    const items = [
      { outcome: "applied" },
      { outcome: "applied" },
      { outcome: "applied" },
      { outcome: "unchanged" },
      { outcome: "failed" },
    ] as const;
    const counts: BulkContentCounts = tallyBulkContentOutcomes(items);
    const total = counts.applied + counts.unchanged + counts.alreadyAbsent + counts.failed;
    expect(total).toBe(items.length);
    expect(counts.applied).toBe(3);
    expect(counts.unchanged).toBe(1);
    expect(counts.alreadyAbsent).toBe(0);
    expect(counts.failed).toBe(1);
  });

  test("input order is irrelevant", () => {
    const forward = [{ outcome: "failed" }, { outcome: "applied" }] as const;
    const reversed = [{ outcome: "applied" }, { outcome: "failed" }] as const;
    expect(tallyBulkContentOutcomes(forward)).toEqual(tallyBulkContentOutcomes(reversed));
  });
});
