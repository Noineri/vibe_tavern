import { describe, expect, test } from "bun:test";
import { OPENROUTER_CACHE_HORIZON_MS, OPENROUTER_ELAPSED_BANDS } from "../src/domain/chat/openrouter-cache-observation-learner.js";
import {
  estimateOpenRouterLearnedWindow,
  estimateOpenRouterLearnedWindowWith,
  wilsonLowerBound,
  type OpenRouterCachePairSample,
} from "../src/domain/chat/openrouter-cache-window-estimator.js";

// The window estimator of the implicit-cache report's step 4, pinned rule by rule: null
// without observations, `collecting` while nothing supports a window yet, the walk skipping
// a band with no observations (it neither ends the run nor extends the window), a band below
// the named minimum riding along (its rows pool in; it supports and contradicts nothing),
// a min-sized band's pooled bound below the floor contradicting the promise and ending the
// run there, a decisive band below the floor on its OWN rate ending it too even when the
// pooled bound still clears it (the supervisor's rule of 2026-12-20), no extrapolation past
// the last observed band (the open-ended band never extends a window), the pooled rate
// rounded down, a pool's bands never mixing into one flat rate, and the ageing horizon
// reading only in-horizon rows. Each assertion would fail if its rule were removed from the
// estimator (the removal is named in the test's comment).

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
    // Contradiction rule: the second band reaches the minimum, and the pooled bound up to
    // it (25/45 ≈ 0.45 at the shipped z) falls below the floor — the data contradicts the
    // promise, the run ends right there, and the window is the first band's end.
    const estimate = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 20, 20), ...bandPairs(1, 25, 5)],
      NOW,
    );
    expect(estimate).toEqual({ windowMs: 1 * MINUTE_MS, hitRatePercent: 100, sampleCount: 20 });
  });

  test("twenty hits only in 1-3m give a three-minute window", () => {
    // Empty-band rule: the under-1m band holds no observations and is skipped — it neither
    // ends the run nor extends the window. The run starts at 1–3m: the band's own count
    // reaches the minimum and the pooled 20/20 bound (≈ 0.88) clears the floor, so the
    // window is that band's end (3 minutes). Under the superseded run-from-the-first-band
    // rule this pool stayed collecting forever — the acceptance replaced that rule.
    const estimate = estimateOpenRouterLearnedWindow(bandPairs(1, 20, 20), NOW);
    expect(estimate).toEqual({ windowMs: 3 * MINUTE_MS, hitRatePercent: 100, sampleCount: 20 });
  });

  test("ten observations under a minute and twenty hits in 1-3m give a three-minute window", () => {
    // Ride-along rule: the ten sub-minute observations sit below the named minimum, so the
    // band supports nothing and contradicts nothing — at the shipped floor and z even ten
    // all-hit observations bound at ≈ 0.787, under the floor, so a sub-minimum band could
    // never survive a contradicting walk. The run continues to 1–3m, whose pooled bound now
    // rides over 30/30 observations: the window is three minutes and the count is the
    // window's 30 — the small band's rows are inside the promise, not discarded.
    const estimate = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 10, 10), ...bandPairs(1, 20, 20)],
      NOW,
    );
    expect(estimate).toEqual({ windowMs: 3 * MINUTE_MS, hitRatePercent: 100, sampleCount: 30 });
  });

  test("misses under a minute that pull the pooled bound below the floor promise nothing", () => {
    // Contradiction rule, two shapes. A min-sized sub-minute band of misses (5/25 bounds
    // at ≈ 0.10) contradicts the promise itself and ends the run — collecting. And a small
    // band of misses (below the minimum, so it contradicts nothing alone) still vetoes a
    // later strong band through the pooled total: 20/30 bounds at ≈ 0.52, below the floor,
    // so the run ends at 1–3m and nothing is promised.
    const minSized = estimateOpenRouterLearnedWindow(bandPairs(0, 25, 5), NOW);
    expect(minSized).toEqual({ collecting: true, sampleCount: 25, needed: 20 });
    const riding = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 10, 0), ...bandPairs(1, 20, 20)],
      NOW,
    );
    expect(riding).toEqual({ collecting: true, sampleCount: 30, needed: 20 });
  });

  test("a hole of no observations after a supported band still ends the window at the last supported band", () => {
    // Empty-band rule across a hole: the 1–3m band holds nothing and is skipped — it
    // neither ends the run nor extends the window. The walk resumes at 3–5m, whose own
    // count reaches the minimum and whose pooled 40/40 bound clears the floor, so the
    // window ends at the LAST supported band's end (5 minutes) — never past it.
    const estimate = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 20, 20), ...bandPairs(2, 20, 20)],
      NOW,
    );
    expect(estimate).toEqual({ windowMs: 5 * MINUTE_MS, hitRatePercent: 100, sampleCount: 40 });
  });

  test("a contradicting band after a hole ends the run — the window stays at the last supported band", () => {
    // Contradiction rule across a hole: the empty 1–3m band is skipped, and the first
    // OBSERVING band after it (20 observations, 14 hits — pooled 34/40 ≈ 0.74 at the
    // shipped z) falls below the floor. The run ends there and no band after it is looked
    // at, so the window is the last supported band's end (1 minute).
    const estimate = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 20, 20), ...bandPairs(2, 20, 14)],
      NOW,
    );
    expect(estimate).toEqual({ windowMs: 1 * MINUTE_MS, hitRatePercent: 100, sampleCount: 20 });
  });

  test("a decisive band below the floor on its own rate ends the run even when the pooled bound clears it", () => {
    // Own-rate rule (the supervisor's rule of 2026-12-20): 100 all-hit sub-minute pairs
    // support the one-minute window; the 1–3m band is decisive (its own count reaches the
    // minimum) and hits only half of them — its own rate 50% sits below the floor, although
    // the pooled 110/120 bound still clears it (≈ 0.865 at the shipped z). The run ends
    // there and the window stays at the last supported band: removing the own-rate arm
    // extends the window to three minutes on a band every second request of which missed.
    const estimate = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 100, 100), ...bandPairs(1, 20, 10)],
      NOW,
    );
    expect(estimate).toEqual({ windowMs: 1 * MINUTE_MS, hitRatePercent: 100, sampleCount: 100 });
  });

  test("a decisive band at the floor on its own rate still extends through the pooled bound", () => {
    // Own-rate boundary, supported side: the 1–3m band's own 16/20 rate is exactly the
    // floor — reaching it is enough (the pooled 116/120 bound clears it regardless, ≈ 0.93
    // at the shipped z). The window extends to that band's end, and the reported rate is the
    // pooled 96% over 120 — not the best band's 100%.
    const estimate = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 100, 100), ...bandPairs(1, 20, 16)],
      NOW,
    );
    expect(estimate).toEqual({ windowMs: 3 * MINUTE_MS, hitRatePercent: 96, sampleCount: 120 });
  });

  test("a later decisive band below the floor on its own rate leaves the figures at the last supported band's", () => {
    // Own-rate rule, the read model's view: the windowed totals stop at the last supported
    // band, so `hitRatePercent` and `sampleCount` are that band's pooled figures (39 of 40 →
    // 97%, on 40) — never the failed band's, never a mix with it.
    const estimate = estimateOpenRouterLearnedWindow(
      [...bandPairs(0, 40, 39), ...bandPairs(1, 20, 10)],
      NOW,
    );
    expect(estimate).toEqual({ windowMs: 1 * MINUTE_MS, hitRatePercent: 97, sampleCount: 40 });
  });

  test("observations only in a late band start the run there — the window ends at the late band's end", () => {
    // Empty-band rule, sharpest shape: nothing before 5–10m holds observations, and under
    // the superseded run-from-the-first-band rule this pool stayed collecting however many
    // observations its late band held (the acceptance's headline defect). The run now
    // starts at the first band that holds observations: 40/40 clears both arms, so the
    // window is that band's end (10 minutes).
    const estimate = estimateOpenRouterLearnedWindow(bandPairs(3, 40, 40), NOW);
    expect(estimate).toEqual({ windowMs: 10 * MINUTE_MS, hitRatePercent: 100, sampleCount: 40 });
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
    // sits under the minimum of 20 — the band rides along, supporting and contradicting
    // nothing, so the pool stays collecting. At 20/20 it promises. Removing the minimum
    // fails the first half (16/16 would then be decisive and support); removing the bound
    // fails the 18/20 case below.
    const sparse = estimateOpenRouterLearnedWindow(bandPairs(0, 16, 16), NOW);
    expect(sparse).toEqual({ collecting: true, sampleCount: 16, needed: 20 });
    const enough = estimateOpenRouterLearnedWindow(bandPairs(0, 20, 20), NOW);
    expect(enough).toEqual({ windowMs: 1 * MINUTE_MS, hitRatePercent: 100, sampleCount: 20 });
  });

  test("the Wilson floor bites beyond the bare rate", () => {
    // Bound rule: 18/20 is a 90% rate — above the 0.8 floor as a point estimate — but its
    // Wilson lower bound at the shipped z (≈ 0.738) does not clear the floor, so the band
    // contradicts the promise and the run ends: collecting. (19/20, at ≈ 0.804, does clear
    // it — the boundary the validation chose.)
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
