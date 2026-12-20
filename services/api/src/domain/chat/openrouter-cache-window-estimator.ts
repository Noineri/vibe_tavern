import { OPENROUTER_CACHE_HORIZON_MS, OPENROUTER_ELAPSED_BANDS } from "./openrouter-cache-observation-learner.js";

// The window estimator of the implicit-cache report's step 4 (IMPLICIT_CACHE_HIT_WINDOW_
// REPORT.md, Fix step 4). Pure: no I/O, no wall clock — the caller hands in the pool's pair
// rows and `now`. It pools one pool's rows band by band in rising order and answers, for the
// pool as a whole: how long after a hit this pool tends to keep hitting, how often, and on
// how many observations — or that the evidence is still too sparse to say anything. It is a
// property of the POOL, never of a branch and never of the last hit: rule 7 of the report —
// the display anchors a window to the completion of the branch's latest hit, and nothing
// here adds a hit's time to it (a hit extends a cache, not the estimate).
//
// The supervisor's design, fixed with step 5 (the packet's seven rules):
//   1. pool the pairs band by band in rising order — a running eligible total and a running
//      hit total;
//   2. a band is supported when its OWN eligible count reaches the named minimum and the
//      Wilson lower bound — at the named confidence — of the POOLED rate up to that band
//      reaches the named floor;
//   3. the window is the end of the last supported band in an unbroken run from the FIRST
//      band; the first unsupported band ends the run, and the bands after it are not looked
//      at (so a pool whose early bands are empty or sparse stays `collecting` no matter how
//      many observations its late bands hold — the run never starts);
//   4. no band supported → `collecting`, with the pool's observations so far and the number
//      the minimum asks for;
//   5. `hitRatePercent` is the pooled rate inside the window, rounded down — never the best
//      band, never an average of bands' rates;
//   6. no extrapolation — the window never runs past the last band that has an observation;
//   7. never reset on a hit — anchoring is the caller's job, nothing here reads a hit's time.

/** The minimum of eligible observations a single band must hold before the walk may call it
 *  supported. PROVISIONAL — the report's step-4 starting figure ("20 observations in a band"),
 *  chosen before any real observation exists (step 1 only starts collecting); the seeded
 *  validation kept it: it refuses pools of 50–120 rows (silent, honest) and, with the floor
 *  below, it is what keeps a 60%-true route unpromised. To be re-chosen from real
 *  observations once the collector has gathered a pool's worth — the validation command
 *  (scripts/validate-cache-window-estimator.ts) reads a database path exactly for that day. */
export const OPENROUTER_WINDOW_MIN_BAND_SAMPLE = 20;

/** The Wilson bound's z: 1.645 is the ONE-SIDED 95% normal quantile — the form a
 *  lower-bound floor needs ("95%-confident that the true rate is at least the floor").
 *  PROVISIONAL — the report's step-4 starting figure was the two-sided 95% z (1.96); the
 *  seeded validation moved the form, not the confidence: at the learner's 200-row pool cap
 *  the learn half's first band holds only ~20 observations, where only near-perfect samples
 *  clear the two-sided floor — every promise carried a ~100% point rate and 35% of promises
 *  broke on held-out halves (candidates "start 20/95%t/0.8", n=200 rows). The one-sided
 *  bound also admits ~95%-rate samples whose promises hold: the violated share stayed 6/40
 *  in every n=200 cell while promises rose 42.5%→60.0% and broken promises fell 35.3%→25.0%
 *  (candidates "shipped 20/95%o/0.8"). Re-chosen from real observations the same way once
 *  step 1 has gathered pools. */
export const OPENROUTER_WINDOW_WILSON_Z = 1.645;

/** The floor the pooled Wilson lower bound must reach for a band to count as supported: the
 *  pool only promises a window where it is at least 95%-confident (one-sided) that at least
 *  80% of comparable requests hit. PROVISIONAL — the report's step-4 starting figure ("a
 *  floor of 0.8"), kept by the seeded validation: lowering it to 0.7 made the estimator
 *  promise on a route whose true rate (60%) sits under the floor itself — 5% of runs, 100%
 *  of them broken (candidate "looser 20/95%t/0.7", below-floor 60m curve, n=200) — exactly
 *  the false promise the report forbids. */
export const OPENROUTER_WINDOW_HIT_FLOOR = 0.8;

/** The shipped thresholds as one value — what `estimateOpenRouterLearnedWindow` runs with.
 *  The validation harness drives the parameterized core with alternative sets; the public
 *  entry point is fixed to this one. */
export const OPENROUTER_WINDOW_THRESHOLDS = {
  minBandSample: OPENROUTER_WINDOW_MIN_BAND_SAMPLE,
  wilsonZ: OPENROUTER_WINDOW_WILSON_Z,
  hitFloor: OPENROUTER_WINDOW_HIT_FLOOR,
} as const;

/** The thresholds the walk runs with — named so the validation can compare candidate sets
 *  against the shipped one without touching the constants. */
export interface OpenRouterWindowThresholds {
  minBandSample: number;
  wilsonZ: number;
  hitFloor: number;
}

/** The slice of a persisted pair row the estimator reads — a full
 *  `OpenRouterCachePairObservationRow` (packages/db) satisfies it structurally, and so does
 *  a synthetic pair of the validation's seeded generator. Rows of ONE pool only: the caller
 *  passes `store.listPoolObservations(poolKey)`; pooling across pool keys never happens
 *  here (a pool key's bands are its own). */
export interface OpenRouterCachePairSample {
  /** The pair's named elapsed-time band (the learner's OPENROUTER_ELAPSED_BANDS). */
  elapsedBand: string;
  /** Whether the pair's later request reported a cache hit. */
  hit: boolean;
  /** Epoch ms of the later request's dispatch — the pair's observation time. */
  observedAt: number;
}

/** The learned estimate for one pool — the step-5 quota field's source.
 *  - supported: the pool promises a window after a hit;
 *  - `collecting`: the pool has observations but no band yet supports a window;
 *  - `null`: no observation of this pool at all (or none left inside the ageing horizon). */
export type OpenRouterLearnedEstimate =
  | {
      /** The longest delay after a hit up to which the pool is well supported, in milliseconds. */
      windowMs: number;
      /** The pooled share of eligible requests that hit within the window, 0 to 100, rounded down. */
      hitRatePercent: number;
      /** The eligible observations inside the window. */
      sampleCount: number;
    }
  | { collecting: true; sampleCount: number; needed: number }
  | null;

/** The Wilson score interval's lower bound for `hits` of `total` at confidence z (the
 *  two-sided normal quantile, e.g. 1.96 for 95%). No evidence (`total <= 0`) bounds at 0 —
 *  nothing observed supports nothing. Clamped into [0, 1]; the closed form can leave the
 *  range only through floating-point noise on all-hit/all-miss samples. */
export function wilsonLowerBound(hits: number, total: number, z: number): number {
  if (total <= 0) return 0;
  const rate = hits / total;
  const zSquared = z * z;
  const centre = rate + zSquared / (2 * total);
  const margin = z * Math.sqrt((rate * (1 - rate)) / total + zSquared / (4 * total * total));
  const bound = (centre - margin) / (1 + zSquared / total);
  return Math.min(1, Math.max(0, bound));
}

/** Band name → rising-order index, derived from the learner's edges — the one source of band
 *  order (the learner owns the edges; this module only reads them). */
const BAND_INDEX: ReadonlyMap<string, number> = new Map(
  OPENROUTER_ELAPSED_BANDS.map((edge, index) => [edge.band, index]),
);

/** The estimator's core, parameterized by thresholds — the validation harness drives this
 *  with candidate sets; the public entry point below pins the shipped constants. */
export function estimateOpenRouterLearnedWindowWith(
  thresholds: OpenRouterWindowThresholds,
  pairs: readonly OpenRouterCachePairSample[],
  now: number,
): OpenRouterLearnedEstimate {
  // Ageing at read time (the agent's reading, named for the supervisor to overrule): pairs
  // observed before the learner's horizon count no more. The store prunes a pool only when
  // the pool is written, so a pool idle for days still holds rows the write-side policy
  // already calls expired; filtering here keeps what the estimator counts identical to what
  // the learner retains — the same rule the report's step 5 relies on ("the same time origin
  // for learning and display"). The boundary matches the store's pruning exactly (strictly
  // older rows go: packages/db openrouter-cache-store.ts, prunePoolObservations).
  const horizonStart = now - OPENROUTER_CACHE_HORIZON_MS;
  const byBand = new Map<string, { hits: number; eligible: number }>();
  let totalEligible = 0;
  for (const pair of pairs) {
    if (pair.observedAt < horizonStart) continue;
    const bandIndex = BAND_INDEX.get(pair.elapsedBand);
    // A band name outside the learner's edges cannot come from the learner's own writer;
    // skipped so the function stays total over arbitrary input. Not counted anywhere —
    // an unplaceable observation is no evidence about a band.
    if (bandIndex === undefined) continue;
    totalEligible += 1;
    const bucket = byBand.get(pair.elapsedBand) ?? { hits: 0, eligible: 0 };
    bucket.eligible += 1;
    if (pair.hit) bucket.hits += 1;
    byBand.set(pair.elapsedBand, bucket);
  }
  if (totalEligible === 0) return null;

  // The walk: bands in rising order, pooled running totals, ending at the FIRST unsupported
  // band (rule 3). Only bands with a finite end are walked (all but the open-ended last one):
  // a window needs a finite edge to end at, so the open-ended band's evidence — however
  // strong — cannot extend the countdown past the last finite edge (rule 6 applied to the
  // open band; the agent's reading). Its observations still count toward the pool's total
  // (the collecting count below), just never toward a window.
  let pooledEligible = 0;
  let pooledHits = 0;
  // The windowed totals — the running totals as they stood at the LAST SUPPORTED band.
  // Kept distinct from the running ones on purpose: the band that ends the run has already
  // joined the running totals when it is judged, and its rows lie OUTSIDE the window (rule
  // 5 — the rate and the count are the window's, not the walk's).
  let windowedEligible = 0;
  let windowedHits = 0;
  let windowEndMinutes: number | null = null;
  for (let index = 0; index + 1 < OPENROUTER_ELAPSED_BANDS.length; index += 1) {
    const band = OPENROUTER_ELAPSED_BANDS[index];
    const bandEnd = OPENROUTER_ELAPSED_BANDS[index + 1];
    if (band === undefined || bandEnd === undefined) break;
    const own = byBand.get(band.band) ?? { hits: 0, eligible: 0 };
    pooledEligible += own.eligible;
    pooledHits += own.hits;
    // Rule 2: the band's OWN count reaches the minimum, and the POOLED rate up to here
    // clears the floor on its Wilson lower bound. Both, always — neither alone.
    const supported =
      own.eligible >= thresholds.minBandSample &&
      wilsonLowerBound(pooledHits, pooledEligible, thresholds.wilsonZ) >= thresholds.hitFloor;
    if (!supported) break;
    windowEndMinutes = bandEnd.fromMinutes;
    windowedEligible = pooledEligible;
    windowedHits = pooledHits;
  }

  if (windowEndMinutes === null) {
    // Rule 4: nothing promised. `sampleCount` is the pool's observations so far — every
    // band's, including late ones the walk never reached (step 5 shows the count as
    // "learning … so far", so it should say what the pool actually holds); `needed` is what
    // one band must reach for the run to start.
    return { collecting: true, sampleCount: totalEligible, needed: thresholds.minBandSample };
  }
  // Rule 5: the pooled rate inside the window, rounded down — the windowed totals, which
  // stop at the last supported band.
  const hitRatePercent = Math.floor((windowedHits / windowedEligible) * 100);
  return { windowMs: windowEndMinutes * 60_000, hitRatePercent, sampleCount: windowedEligible };
}

/** The shipped estimator: the pool's pairs and the clock in, the learned estimate out.
 *  `now` reads only the ageing horizon (see above) — the window itself is anchored by the
 *  caller (rule 7), never here. */
export function estimateOpenRouterLearnedWindow(
  pairs: readonly OpenRouterCachePairSample[],
  now: number,
): OpenRouterLearnedEstimate {
  return estimateOpenRouterLearnedWindowWith(OPENROUTER_WINDOW_THRESHOLDS, pairs, now);
}
