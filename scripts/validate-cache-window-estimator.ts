/**
 * Validation harness for the implicit-cache window estimator (report fix step 4,
 * IMPLICIT_CACHE_HIT_WINDOW_REPORT.md).
 *
 * The estimator's thresholds (20 per band, a one-sided 95% Wilson bound — z 1.645 — and a
 * floor of 0.8) are PROVISIONAL — the report says to validate them on time-ordered
 * held-out observations before trusting them, and no real observation exists yet (step 1
 * only starts collecting). This command is that validation; the chosen figures and the
 * runs behind them are named in the constants' comments of
 * services/api/src/domain/chat/openrouter-cache-window-estimator.ts:
 *
 *   bun scripts/validate-cache-window-estimator.ts               # synthetic data only
 *   bun scripts/validate-cache-window-estimator.ts <path-to-db>  # + real persisted pools
 *
 * Synthetic mode: a deterministic, seeded generator produces observations with a known
 * decay curve — the hit share falls after a chosen lifetime, with Bernoulli noise. For
 * every candidate threshold set, each run splits the time-ordered rows in half — the
 * earlier observations choose (the estimator promises a window from them), the later ones
 * judge (the realized hit rate inside the promised window). A run violates when the
 * realized rate falls below the promised one by more than the tolerance. An estimator is
 * CONSERVATIVE when the violation share stays small; an estimator that never promises is
 * conservatively useless, so the promise share is printed beside it.
 *
 * Real mode: reads `openrouter_cache_pair_observations` READ-ONLY (never writes, never
 * opens a default directory — a database path must be passed explicitly), groups rows by
 * pool key and prints what the estimator would say for each pool today.
 */
import { Database } from "bun:sqlite";
import {
  OPENROUTER_WINDOW_THRESHOLDS,
  estimateOpenRouterLearnedWindowWith,
  type OpenRouterCachePairSample,
  type OpenRouterLearnedEstimate,
  type OpenRouterWindowThresholds,
} from "../services/api/src/domain/chat/openrouter-cache-window-estimator.js";
import { openRouterElapsedTimeBand } from "../services/api/src/domain/chat/openrouter-cache-observation-learner.js";

// ─── Validation knobs (the agent's figures, named so the supervisor can overrule) ───

/** Runs per (curve, sample size) cell. 40 keeps each share's granularity at 2.5% while the
 *  whole grid stays well under a second — pure arithmetic, no I/O. */
export const VALIDATION_RUNS_PER_CELL = 40;

/** The tolerance in PERCENTAGE POINTS: a run violates when the realized in-window rate is
 *  more than this far below the promised one. Both halves sample the same true curve, so
 *  small pools wobble several points; 5 points separates an honest promise from noise. */
export const VALIDATION_TOLERANCE_PERCENT = 5;

/** A candidate counts as conservative when no cell's violation share exceeds this. With 40
 *  runs a cell, one violated run is 2.5%; two unrelated violated runs (5%) stay inside. */
export const VALIDATION_CONSERVATIVE_MAX_VIOLATION = 0.1;

/** Pool sizes tried. Capped by the learner's 200-row per-pool bound — a real pool can never
 *  hold more, so larger synthetic pools would validate a situation that cannot occur. */
export const VALIDATION_SAMPLE_SIZES = [50, 120, 200] as const;

/** The fixed epoch the synthetic observation times spread over — deterministic across runs
 *  and machines, unlike Date.now(). */
export const VALIDATION_START_AT = Date.parse("2026-03-01T00:00:00.000Z");

/** The wall of synthetic history the observation times spread across. Kept inside the
 *  learner's 14-day ageing horizon, so the estimator's horizon filter never eats a
 *  synthetic row and the readout isolates the thresholds. */
export const VALIDATION_SPAN_MS = 6 * 86_400_000;

const MIN_GAP_MINUTES = 0.2;
const MAX_GAP_MINUTES = 360;

// ─── The seeded generator ──────────────────────────────────────────────────────────────

export interface DecayCurveSpec {
  name: string;
  /** The lifetime in minutes: a step curve falls after it, an exponential curve decays
   *  from it (rate = max(floor, beforeRate · e^(−gap/lifetime))). */
  lifetimeMinutes: number;
  shape: "step" | "exponential";
  /** The hit share while the cache is alive (and the ceiling of the decay). */
  beforeRate: number;
  /** The hit share after the cache is gone (the decay's floor). */
  afterFloor: number;
  /** An optional lower clamp on the drawn gaps, in minutes — the traffic shape, not the
   *  decay: a floor above one minute lifts every shorter draw to the floor, so the
   *  sub-minute band holds no rows at all. That is the limiting shape of "gaps rarely fall
   *  under a minute" — the owner's rhythm (reading a reply, then writing the next turn
   *  minutes later) — the pool shape the superseded run-from-the-first-band walk locked out
   *  of any window forever. */
  gapFloorMinutes?: number;
}

/** The curves the thresholds must survive: no decay (the estimator may promise widely), two
 *  step lifetimes (a hard cliff at 5 and 30 minutes), a smooth exponential decay over two
 *  hours, a route whose true rate never reaches the 0.8 floor at all (a conservative
 *  estimator must promise nothing there), and a step curve whose gaps rarely fall under a
 *  minute — the owner's normal rhythm, the pool shape the old walk never promised on. */
export const VALIDATION_CURVES: DecayCurveSpec[] = [
  { name: "no-decay 95%", lifetimeMinutes: 1e9, shape: "step", beforeRate: 0.95, afterFloor: 0.95 },
  { name: "step 30m", lifetimeMinutes: 30, shape: "step", beforeRate: 0.95, afterFloor: 0.15 },
  { name: "step 5m", lifetimeMinutes: 5, shape: "step", beforeRate: 0.95, afterFloor: 0.15 },
  { name: "exponential 120m", lifetimeMinutes: 120, shape: "exponential", beforeRate: 0.95, afterFloor: 0.15 },
  { name: "below-floor 60m", lifetimeMinutes: 60, shape: "step", beforeRate: 0.6, afterFloor: 0.1 },
  { name: "step 30m, gaps rarely under 1m", lifetimeMinutes: 30, shape: "step", beforeRate: 0.95, afterFloor: 0.15, gapFloorMinutes: 1.5 },
];

/** The true hit probability of one gap under a curve — the generator's only knowledge. */
export function hitProbability(curve: DecayCurveSpec, gapMinutes: number): number {
  if (curve.shape === "step") return gapMinutes <= curve.lifetimeMinutes ? curve.beforeRate : curve.afterFloor;
  return Math.max(curve.afterFloor, curve.beforeRate * Math.exp(-gapMinutes / curve.lifetimeMinutes));
}

/** mulberry32 — a tiny seeded PRNG, deterministic on every platform for a fixed seed. */
export function mulberry32(seed: number): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One synthetic pair: everything the estimator reads, plus the gap the judge needs. */
export interface ValidationPair extends OpenRouterCachePairSample {
  gapMs: number;
}

/** `sampleSize` time-ordered pairs from one pool's history under one curve. Gaps are
 *  log-uniform between 0.2 minutes and 6 hours (RP traffic: many fast follow-ups, a long
 *  tail of pauses), clamped up by the curve's `gapFloorMinutes` when it names one; the
 *  clamped draws land in the sub-minute or 1–3m band, so the traffic shape shifts while the
 *  decay curve itself stays the same. Observation times advance strictly with the row index,
 *  so the split by index IS the split by time. Deterministic for a fixed seed. */
export function generateObservations(curve: DecayCurveSpec, sampleSize: number, seed: number): ValidationPair[] {
  const rng = mulberry32(seed);
  const minLog = Math.log(MIN_GAP_MINUTES);
  const maxLog = Math.log(MAX_GAP_MINUTES);
  const rows: ValidationPair[] = [];
  for (let index = 0; index < sampleSize; index += 1) {
    const drawnMinutes = Math.exp(minLog + rng() * (maxLog - minLog));
    const gapMinutes = Math.max(curve.gapFloorMinutes ?? MIN_GAP_MINUTES, drawnMinutes);
    const gapMs = gapMinutes * 60_000;
    const hit = rng() < hitProbability(curve, gapMinutes);
    // Jitter inside the row's slot (never past it), so times are strictly increasing.
    const observedAt = VALIDATION_START_AT + Math.floor(((index + rng() * 0.9) / sampleSize) * VALIDATION_SPAN_MS);
    rows.push({ elapsedBand: openRouterElapsedTimeBand(gapMs), hit, observedAt, gapMs });
  }
  return rows;
}

// ─── The validation itself ─────────────────────────────────────────────────────────────

export interface RunOutcome {
  promised: boolean;
  /** True when the run's estimate was `collecting` (observations, no supported window). */
  collecting: boolean;
  violated: boolean;
  windowMinutes: number | null;
  promisedPercent: number | null;
  realizedPercent: number | null;
  judgeInWindow: number;
}

/** One run: the earlier half chooses, the later half judges. */
export function validateOnce(
  curve: DecayCurveSpec,
  sampleSize: number,
  seed: number,
  thresholds: OpenRouterWindowThresholds,
): RunOutcome {
  const rows = generateObservations(curve, sampleSize, seed);
  const split = Math.floor(sampleSize / 2);
  const learn = rows.slice(0, split);
  const judge = rows.slice(split);
  const learnNow = learn[learn.length - 1]?.observedAt ?? VALIDATION_START_AT;
  const estimate = estimateOpenRouterLearnedWindowWith(thresholds, learn, learnNow);
  const empty: RunOutcome = {
    promised: false,
    collecting: false,
    violated: false,
    windowMinutes: null,
    promisedPercent: null,
    realizedPercent: null,
    judgeInWindow: 0,
  };
  if (estimate === null) return empty;
  if ("collecting" in estimate) return { ...empty, collecting: true };
  const inWindow = judge.filter((row) => row.gapMs <= estimate.windowMs);
  if (inWindow.length === 0) return { ...empty, promised: true, windowMinutes: estimate.windowMs / 60_000, promisedPercent: estimate.hitRatePercent };
  const realizedPercent = (inWindow.filter((row) => row.hit).length / inWindow.length) * 100;
  const violated = realizedPercent < estimate.hitRatePercent - VALIDATION_TOLERANCE_PERCENT;
  return {
    promised: true,
    collecting: false,
    violated,
    windowMinutes: estimate.windowMs / 60_000,
    promisedPercent: estimate.hitRatePercent,
    realizedPercent,
    judgeInWindow: inWindow.length,
  };
}

export interface CellResult {
  curve: string;
  sampleSize: number;
  /** Runs that promised a window, over all runs. */
  promisedShare: number;
  /** Runs whose realized in-window rate broke the promise by more than the tolerance —
   *  the packet's conservatism figure, over ALL runs. */
  violatedShare: number;
  /** The same, over promising runs only (the diagnostic beside the verdict). */
  violatedGivenPromise: number;
  medianWindowMinutes: number | null;
  medianPromisedPercent: number | null;
}

export interface CandidateResult {
  name: string;
  cells: CellResult[];
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const lower = sorted[middle];
  if (lower === undefined) return null;
  return sorted.length % 2 === 1 ? lower : (lower + (sorted[middle + 1] ?? lower)) / 2;
}

/** A full grid for one candidate threshold set: every curve at every sample size, `runs`
 *  seeded runs each. */
export function validateCandidate(
  name: string,
  thresholds: OpenRouterWindowThresholds,
  curves: readonly DecayCurveSpec[] = VALIDATION_CURVES,
  sampleSizes: readonly number[] = VALIDATION_SAMPLE_SIZES,
  runs: number = VALIDATION_RUNS_PER_CELL,
  seedBase: number = 0,
): CandidateResult {
  const cells: CellResult[] = [];
  for (const curve of curves) {
    for (const sampleSize of sampleSizes) {
      const outcomes: RunOutcome[] = [];
      for (let run = 0; run < runs; run += 1) {
        outcomes.push(validateOnce(curve, sampleSize, seedBase + run, thresholds));
      }
      const promised = outcomes.filter((outcome) => outcome.promised);
      const violated = outcomes.filter((outcome) => outcome.violated);
      cells.push({
        curve: curve.name,
        sampleSize,
        promisedShare: promised.length / runs,
        violatedShare: violated.length / runs,
        violatedGivenPromise: promised.length > 0 ? violated.length / promised.length : 0,
        medianWindowMinutes: median(promised.map((outcome) => outcome.windowMinutes ?? 0)),
        medianPromisedPercent: median(promised.map((outcome) => outcome.promisedPercent ?? 0)),
      });
    }
  }
  return { name, cells };
}

/** The candidate sets the shipped one is compared against. `%o` = the one-sided 95% z
 *  (1.645), `%t` = the two-sided 95% z (1.96). The first row IS the shipped set; "start" is
 *  the report's original starting figure, kept so the decision stays reproducible. */
export const VALIDATION_CANDIDATES: Array<OpenRouterWindowThresholds & { name: string }> = [
  { name: "shipped 20/95%o/0.8", minBandSample: OPENROUTER_WINDOW_THRESHOLDS.minBandSample, wilsonZ: OPENROUTER_WINDOW_THRESHOLDS.wilsonZ, hitFloor: OPENROUTER_WINDOW_THRESHOLDS.hitFloor },
  { name: "start 20/95%t/0.8", minBandSample: 20, wilsonZ: 1.96, hitFloor: 0.8 },
  { name: "earlier 12/95%o/0.8", minBandSample: 12, wilsonZ: 1.645, hitFloor: 0.8 },
  { name: "earlier 12/95%t/0.8", minBandSample: 12, wilsonZ: 1.96, hitFloor: 0.8 },
  { name: "looser 20/95%t/0.7", minBandSample: 20, wilsonZ: 1.96, hitFloor: 0.7 },
  { name: "sterner 30/95%t/0.8", minBandSample: 30, wilsonZ: 1.96, hitFloor: 0.8 },
];

/** The table's lines — printed by the command, and printed by the pinning test when it
 *  fails, so a red test shows its evidence. */
export function formatTable(result: CandidateResult): string[] {
  const header = `thresholds          | curve            |   n | promise | violated | viol|prom | median window | median rate`;
  const lines = result.cells.map((cell) =>
    `${result.name} | ${cell.curve.padEnd(16)} | ${String(cell.sampleSize).padStart(3)} | ` +
    `${(cell.promisedShare * 100).toFixed(1).padStart(5)}% | ${(cell.violatedShare * 100).toFixed(1).padStart(5)}% | ` +
    `${(cell.violatedGivenPromise * 100).toFixed(1).padStart(5)}% | ` +
    `${cell.medianWindowMinutes === null ? "—" : `${cell.medianWindowMinutes.toFixed(0)} min`.padStart(13)} | ` +
    `${cell.medianPromisedPercent === null ? "—" : `${cell.medianPromisedPercent.toFixed(0)}%`}`,
  );
  return [header, ...lines];
}

// ─── Real persisted observations ───────────────────────────────────────────────────────

/** The persisted pair rows of a database, grouped by pool key. READ-ONLY: the database is
 *  opened readonly and left untouched, and the path always comes from the command line —
 *  there is no default directory. */
export function loadRealPools(dbPath: string): Map<string, OpenRouterCachePairSample[]> {
  const db = new Database(dbPath, { readonly: true });
  db.exec("PRAGMA query_only = ON");
  const rows = db
    .prepare("SELECT pool_key, elapsed_band, hit, observed_at FROM openrouter_cache_pair_observations")
    .all() as Array<{ pool_key: string; elapsed_band: string; hit: number; observed_at: number }>;
  db.close();
  const pools = new Map<string, OpenRouterCachePairSample[]>();
  for (const row of rows) {
    const pool = pools.get(row.pool_key) ?? [];
    pool.push({ elapsedBand: row.elapsed_band, hit: row.hit === 1, observedAt: row.observed_at });
    pools.set(row.pool_key, pool);
  }
  return pools;
}

/** One line describing an estimate, the way the command prints it. */
export function estimateLabel(estimate: OpenRouterLearnedEstimate): string {
  if (estimate === null) return "no observation of this pool";
  if ("collecting" in estimate) return `collecting — ${estimate.sampleCount} observations, a band needs ${estimate.needed}`;
  return `${estimate.hitRatePercent}% hit within ${Math.round(estimate.windowMs / 60_000)} min, on ${estimate.sampleCount} observations`;
}

async function main(argv: string[]): Promise<void> {
  console.log("Synthetic validation — seeded, deterministic; every cell is 40 time-ordered held-out runs.\n");
  for (const candidate of VALIDATION_CANDIDATES) {
    const result = validateCandidate(candidate.name, candidate);
    for (const line of formatTable(result)) console.log(line);
    console.log("");
  }
  const dbPath = argv[2];
  if (dbPath === undefined) {
    console.log("Ran on synthetic data only — pass a database path to also read its persisted pools.");
    return;
  }
  const now = Date.now();
  const pools = loadRealPools(dbPath);
  console.log(`Persisted pools from ${dbPath} (read-only), as of ${new Date(now).toISOString()}:`);
  if (pools.size === 0) {
    console.log("  no pair observations persisted yet.");
    return;
  }
  for (const [poolKey, pairs] of pools) {
    const estimate = estimateOpenRouterLearnedWindowWith(OPENROUTER_WINDOW_THRESHOLDS, pairs, now);
    console.log(`  ${poolKey}`);
    console.log(`    ${pairs.length} rows → ${estimateLabel(estimate)}`);
  }
}

if (import.meta.main) {
  await main(process.argv);
}

// Exported for programmatic use / testing.
export { main };
