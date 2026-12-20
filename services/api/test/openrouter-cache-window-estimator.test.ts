import { describe, expect, test } from "bun:test";
import { OPENROUTER_CACHE_HORIZON_MS, OPENROUTER_ELAPSED_BANDS } from "../src/domain/chat/openrouter-cache-observation-learner.js";
import {
  estimateOpenRouterLearnedWindow,
  estimateOpenRouterLearnedWindowWith,
  wilsonLowerBound,
  type OpenRouterCachePairSample,
} from "../src/domain/chat/openrouter-cache-window-estimator.js";

// The window estimator of the implicit-cache report's step 4, pinned rule by rule: null
// without observations, `collecting` while the first band's run has not started, the window
// stopping at the first unsupported band (and at a hole of no observations), no
// extrapolation past the last observed band (the open-ended band never extends a window),
// the pooled rate rounded down, a pool's bands never mixing into one flat rate, and the
// ageing horizon reading only in-horizon rows. Each assertion would fail if its rule were
// removed from the estimator (the removal is named in the test's comment).

const NOW = Date.parse("2026-03-01T00:00:00.000Z");
const MINUTE_MS = 60_000;

/** Band name by rising index — from the learner's edges, the one source of band names. */
function bandName(index: number): string {
  const band = OPENROUTER_ELAPSED_BANDS[index];
  if (band === undefined) throw new Error(`no band at index ${index}`);
  return band.band;
}

function pair(elapsedBand: string, hit: boolean, observedAt = NOW): OpenRouterCachePairSample {
  return { elapsedBand, hit, observedAt };
}

/** `eligible` observations in one band, `hits` of them hitting — order inside a band is
 *  irrelevant to the walk, so hits first is fine. */
function bandPairs(bandIndex: number, eligible: number, hits: number, observedAt = NOW): OpenRouterCachePairSample[] {
  const band = bandName(bandIndex);
  const rows: OpenRouterCachePairSample[] = [];
  for (let i = 0; i < eligible; i += 1) rows.push(pair(band, i < hits, observedAt));
  return rows;
}

describe("wilsonLowerBound", () => {
  test("no evidence bounds at zero", () => {
    expect(wilsonLowerBound(0, 0, 1.96)).toBe(0);
    expect(wilsonLowerBound(5, 0, 1.96)).toBe(0);
  });

  test("all-miss samples bound at zero", () => {
    expect(wilsonLowerBound(0, 20, 1.96)).toBe(0);
  });

  test("the boundary values the floor interacts with", () => {
    // At the shipped one-sided 95% z (1.645): 20/20 all-hits clears the 0.8 floor
    // (≈ 0.881), 19/20 just clears it too (≈ 0.804), 18/20 does not (≈ 0.738) — the pair
    // the walk's support decision rides on at the named minimum. The two-sided z (1.96)
    // is the report's original starting form, kept beside it: there 19/20 fails (≈ 0.764).
    expect(wilsonLowerBound(20, 20, 1.645)).toBeCloseTo(0.8808, 3);
    expect(wilsonLowerBound(19, 20, 1.645)).toBeCloseTo(0.8039, 3);
    expect(wilsonLowerBound(18, 20, 1.645)).toBeCloseTo(0.7384, 3);
    expect(wilsonLowerBound(19, 20, 1.96)).toBeCloseTo(0.7639, 3);
    expect(wilsonLowerBound(19, 20, 1.645)).toBeGreaterThanOrEqual(0.8);
    expect(wilsonLowerBound(18, 20, 1.645)).toBeLessThan(0.8);
  });
});

describe("estimateOpenRouterLearnedWindow", () => {
  test("a pool with no pairs estimates nothing at all", () => {
    // Null rule: no observation of the pool — distinct from a sparse pool's collecting.
    expect(estimateOpenRouterLearnedWindow([], NOW)).toBeNull();
  });

  test("a sparse pool is collecting, with what it has and what a band needs", () => {
    // Collecting rule: observations exist but no band reaches the named minimum.
    const estimate = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 3, 3), ...bandPairs(1, 4, 2)],
      NOW,
    );
    expect(estimate).toEqual({ collecting: true, sampleCount: 7, needed: 20 });
  });

  test("a pool whose first band is supported and whose second is not stops at the first band's end", () => {
    // Unbroken-run rule: the second band's weakness (its own count is fine, its hits are
    // not — pooled 25/45) ends the run right there; the window is the first band's end.
    const estimate = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 20, 20), ...bandPairs(1, 25, 5)],
      NOW,
    );
    expect(estimate).toEqual({ windowMs: 1 * MINUTE_MS, hitRatePercent: 100, sampleCount: 20 });
  });

  test("a hole of no observations after the first band stops the window there", () => {
    // Same rule at its sharpest: the second band is EMPTY. A strong late band (40/40 at
    // 5–10m) may not bridge the hole — bands after the first unsupported one are not looked
    // at, so they contribute neither window nor rate nor count.
    const estimate = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 20, 20), ...bandPairs(2, 40, 40)],
      NOW,
    );
    expect(estimate).toEqual({ windowMs: 1 * MINUTE_MS, hitRatePercent: 100, sampleCount: 20 });
  });

  test("many observations only in late bands stay collecting — the run never starts", () => {
    // Unbroken-run rule from the FIRST band: a well-supported 5–10m band with nothing
    // before it promises nothing, however many observations it holds.
    const estimate = estimateOpenRouterLearnedWindow(bandPairs(3, 40, 40), NOW);
    expect(estimate).toEqual({ collecting: true, sampleCount: 40, needed: 20 });
  });

  test("hitRatePercent rounds down", () => {
    // Rounding rule: 39 hits of 40 eligible = 97.5% → 97, never rounded to 98. (39/40 also
    // clears the Wilson floor ≈ 0.871, so the band is supported.)
    const estimate = estimateOpenRouterLearnedWindow(bandPairs(0, 40, 39), NOW);
    expect(estimate).toEqual({ windowMs: 1 * MINUTE_MS, hitRatePercent: 97, sampleCount: 40 });
  });

  test("a pool's bands never mix into one flat rate", () => {
    // Pooled-rate rule: 20 hits under a minute and 20 misses at 1–3m must NOT become one
    // 50% average over 40 — the window keeps band identity: it stops after the first band
    // (the pooled 20/40 rate fails the floor) and reports that band's own pooled figures.
    const estimate = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 20, 20), ...bandPairs(1, 20, 0)],
      NOW,
    );
    expect(estimate).toEqual({ windowMs: 1 * MINUTE_MS, hitRatePercent: 100, sampleCount: 20 });
  });

  test("two supported bands extend the window and pool their rate, never the best band alone", () => {
    // Pooled-rate rule, other edge: the window spans both supported bands, so the rate is
    // the pooled 49/50 = 98% (floor 98) over 50 eligible — not band one's 100%, not an
    // average of 100% and 97% (99%). Window = the second band's end (3 minutes).
    const estimate = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 20, 20), ...bandPairs(1, 30, 29)],
      NOW,
    );
    expect(estimate).toEqual({ windowMs: 3 * MINUTE_MS, hitRatePercent: 98, sampleCount: 50 });
  });

  test("the named minimum bites beyond the Wilson bound", () => {
    // Minimum rule: 16/16 all-hits clears the Wilson floor (≈ 0.855 at the shipped z) but
    // sits under the minimum of 20 — still collecting. At 20/20 it promises. Removing the
    // minimum fails the first half; removing the bound fails the 18/20 case below.
    const sparse = estimateOpenRouterLearnedWindow(bandPairs(0, 16, 16), NOW);
    expect(sparse).toEqual({ collecting: true, sampleCount: 16, needed: 20 });
    const enough = estimateOpenRouterLearnedWindow(bandPairs(0, 20, 20), NOW);
    expect(enough).toEqual({ windowMs: 1 * MINUTE_MS, hitRatePercent: 100, sampleCount: 20 });
  });

  test("the Wilson floor bites beyond the bare rate", () => {
    // Bound rule: 18/20 is a 90% rate — above the 0.8 floor as a point estimate — but its
    // Wilson lower bound at the shipped z (≈ 0.738) does not clear the floor, so it is not
    // supported. (19/20, at ≈ 0.804, does clear it — the boundary the validation chose.)
    const estimate = estimateOpenRouterLearnedWindow(bandPairs(0, 20, 18), NOW);
    expect(estimate).toEqual({ collecting: true, sampleCount: 20, needed: 20 });
  });

  test("the open-ended band never extends the window", () => {
    // No-extrapolation rule: every finite band supported, and a fully supported open-ended
    // band on top — the window still ends at the last FINITE edge (180 minutes), because a
    // countdown needs an end and nothing observed says where the open band stops.
    const pairs: OpenRouterCachePairSample[] = [];
    for (let index = 0; index < OPENROUTER_ELAPSED_BANDS.length - 1; index += 1) {
      pairs.push(...bandPairs(index, 20, 20));
    }
    pairs.push(...bandPairs(OPENROUTER_ELAPSED_BANDS.length - 1, 100, 100));
    const estimate = estimateOpenRouterLearnedWindow(pairs, NOW);
    expect(estimate).toEqual({ windowMs: 180 * MINUTE_MS, hitRatePercent: 100, sampleCount: 160 });
  });

  test("observations outside the ageing horizon count no more", () => {
    // Ageing rule: the estimator reads with the learner's horizon. A pool whose rows are
    // all stale estimates nothing (null); mixing fresh rows in counts only the fresh ones.
    const stale = NOW - OPENROUTER_CACHE_HORIZON_MS - 24 * 60 * 60 * 1000;
    const staleOnly = estimateOpenRouterLearnedWindow(bandPairs(0, 30, 30, stale), NOW);
    expect(staleOnly).toBeNull();
    const mixed = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 5, 5), ...bandPairs(1, 30, 30, stale)],
      NOW,
    );
    expect(mixed).toEqual({ collecting: true, sampleCount: 5, needed: 20 });
    const freshEnough = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 20, 20), ...bandPairs(2, 40, 40, stale)],
      NOW,
    );
    expect(freshEnough).toEqual({ windowMs: 1 * MINUTE_MS, hitRatePercent: 100, sampleCount: 20 });
  });

  test("the horizon's boundary matches the store's pruning boundary exactly", () => {
    // The store prunes rows strictly older than now − horizon; a row AT the cutoff
    // survives there and counts here, one millisecond older does not.
    const atCutoff = NOW - OPENROUTER_CACHE_HORIZON_MS;
    const kept = estimateOpenRouterLearnedWindow(bandPairs(0, 20, 20, atCutoff), NOW);
    expect(kept).toEqual({ windowMs: 1 * MINUTE_MS, hitRatePercent: 100, sampleCount: 20 });
    const gone = estimateOpenRouterLearnedWindow(bandPairs(0, 20, 20, atCutoff - 1), NOW);
    expect(gone).toBeNull();
  });

  test("pairs in a band outside the learner's edges are no evidence", () => {
    // Totality: an unknown band name cannot come from the learner's own writer; it is
    // skipped entirely, so a pool holding only such rows estimates nothing.
    const estimate = estimateOpenRouterLearnedWindow([pair("not-a-band", true)], NOW);
    expect(estimate).toBeNull();
  });

  test("the parameterized core takes the validation's alternative thresholds", () => {
    // The validation harness drives the same walk with candidate sets: a minimum of 10
    // promises on 16/16 where the shipped minimum of 20 stays collecting.
    const pairs = bandPairs(0, 16, 16);
    expect(estimateOpenRouterLearnedWindowWith({ minBandSample: 20, wilsonZ: 1.96, hitFloor: 0.8 }, pairs, NOW)).toEqual({
      collecting: true,
      sampleCount: 16,
      needed: 20,
    });
    expect(estimateOpenRouterLearnedWindowWith({ minBandSample: 10, wilsonZ: 1.96, hitFloor: 0.8 }, pairs, NOW)).toEqual({
      windowMs: 1 * MINUTE_MS,
      hitRatePercent: 100,
      sampleCount: 16,
    });
  });
});
