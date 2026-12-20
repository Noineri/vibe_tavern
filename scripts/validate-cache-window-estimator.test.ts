import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeAllDbs, createDb, OpenRouterCacheObservationStore } from "../packages/db/src/index.js";
import { OPENROUTER_WINDOW_THRESHOLDS, type OpenRouterCachePairSample } from "../services/api/src/domain/chat/openrouter-cache-window-estimator.js";
import {
  formatTable,
  generateObservations,
  loadRealPools,
  mulberry32,
  VALIDATION_CONSERVATIVE_MAX_VIOLATION,
  VALIDATION_CURVES,
  validateCandidate,
  validateOnce,
} from "./validate-cache-window-estimator.js";

// The conservatism pin the report's step 4 asks for: the shipped thresholds, judged on the
// seeded generator's time-ordered held-out halves, keep the broken-promise share under the
// named bar for every curve — and refuse a route whose true rate sits under the floor
// altogether. Everything here is deterministic: the generator is seeded, so a failing run
// prints the same table every time.

// L1 answers: pure-file tests, no absolute path literals (the one DB fixture lives in a
// `vt-` mkdtemp root under tmpdir(), swept in afterAll); no process globals touched; no
// waits — everything is synchronous arithmetic; the DB rides createDb (real migration path,
// no preload in this suite) and is closed before removal.

describe("the seeded generator", () => {
  test("is deterministic for a fixed seed", () => {
    const curve = VALIDATION_CURVES[1];
    if (!curve) throw new Error("fixture curve missing");
    const a = generateObservations(curve, 200, 7);
    const b = generateObservations(curve, 200, 7);
    expect(b).toEqual(a);
  });

  test("varies across seeds", () => {
    const curve = VALIDATION_CURVES[1];
    if (!curve) throw new Error("fixture curve missing");
    const a = generateObservations(curve, 200, 7);
    const b = generateObservations(curve, 200, 8);
    expect(b).not.toEqual(a);
  });

  test("produces strictly time-ordered rows, so a split by index is the split by time", () => {
    const curve = VALIDATION_CURVES[2];
    if (!curve) throw new Error("fixture curve missing");
    const rows = generateObservations(curve, 200, 3);
    for (let index = 1; index < rows.length; index += 1) {
      const previous = rows[index - 1];
      const current = rows[index];
      if (previous === undefined || current === undefined) throw new Error("fixture row missing");
      expect(current.observedAt).toBeGreaterThan(previous.observedAt);
    }
  });

  test("the seeded PRNG itself is stable and bounded", () => {
    const rng = mulberry32(42);
    const first = rng();
    const restarted = mulberry32(42);
    expect(restarted()).toBe(first);
    for (let index = 0; index < 100; index += 1) {
      const value = rng();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});

describe("the shipped thresholds on held-out halves", () => {
  test("every curve keeps the broken-promise share under the named bar", () => {
    const result = validateCandidate("shipped", OPENROUTER_WINDOW_THRESHOLDS);
    for (const curve of VALIDATION_CURVES) {
      const cells = result.cells.filter((cell) => cell.curve === curve.name);
      expect(cells.length).toBeGreaterThan(0);
      // Per curve across the whole grid: every cell holds the same 40 runs, so averaging
      // the cells' shares is the share over the curve's runs — met-share ≥ 1 − bar.
      const totalViolatedShare = cells.reduce((sum, cell) => sum + cell.violatedShare, 0) / cells.length;
      if (totalViolatedShare > VALIDATION_CONSERVATIVE_MAX_VIOLATION) {
        // The packet asks for the table when the pin fails.
        console.error(formatTable(result).join("\n"));
      }
      expect(totalViolatedShare).toBeLessThanOrEqual(VALIDATION_CONSERVATIVE_MAX_VIOLATION);
    }
  });

  test("a route whose true rate sits under the floor is promised nothing", () => {
    const result = validateCandidate("shipped", OPENROUTER_WINDOW_THRESHOLDS);
    const belowFloor = result.cells.filter((cell) => cell.curve === "below-floor 60m");
    for (const cell of belowFloor) {
      expect(cell.promisedShare).toBe(0);
      expect(cell.violatedShare).toBe(0);
    }
  });

  test("the estimator is not conservatively silent where evidence is strong", () => {
    const result = validateCandidate("shipped", OPENROUTER_WINDOW_THRESHOLDS);
    const strong = result.cells.find((cell) => cell.curve === "no-decay 95%" && cell.sampleSize === 200);
    if (!strong) throw new Error("grid cell missing");
    // The run it rests on: 25 of 40 held-out runs promised a window (62.5%).
    expect(strong.promisedShare).toBeGreaterThanOrEqual(0.5);
  });

  test("the curve whose gaps rarely fall under a minute now promises — the walk starts where the traffic starts", () => {
    // The acceptance's headline defect: under the superseded run-from-the-first-band walk
    // this pool shape (no sub-minute rows at all — gapFloorMinutes 1.5) stayed collecting
    // forever, however many observations its later bands held. The window must appear, and
    // the pooled evidence must still hold it: at n=50 (a 25-row learn half holds no band of
    // 20) honest silence stays; at n=200 35 of 40 runs promise a 3-minute window.
    const result = validateCandidate("shipped", OPENROUTER_WINDOW_THRESHOLDS);
    const sparse = result.cells.find((cell) => cell.curve === "step 30m, gaps rarely under 1m" && cell.sampleSize === 50);
    const full = result.cells.find((cell) => cell.curve === "step 30m, gaps rarely under 1m" && cell.sampleSize === 200);
    if (!sparse || !full) throw new Error("grid cell missing");
    expect(sparse.promisedShare).toBe(0);
    expect(full.promisedShare).toBeGreaterThanOrEqual(0.5);
    expect(full.medianWindowMinutes).toBe(3);
  });

  test("a single run's verdict follows its realized rate", () => {
    const curve = VALIDATION_CURVES[1];
    if (!curve) throw new Error("fixture curve missing");
    const outcome = validateOnce(curve, 200, 11, OPENROUTER_WINDOW_THRESHOLDS);
    // Deterministic outcome; when it promised, the realized rate cannot be more than the
    // tolerance under the promised one.
    if (outcome.promised && outcome.realizedPercent !== null && outcome.promisedPercent !== null) {
      if (outcome.violated) {
        expect(outcome.realizedPercent).toBeLessThan(outcome.promisedPercent - 5 + 1e-9);
      } else {
        expect(outcome.realizedPercent).toBeGreaterThanOrEqual(outcome.promisedPercent - 5 - 1e-9);
      }
    }
    // Same seed, same verdict.
    expect(validateOnce(curve, 200, 11, OPENROUTER_WINDOW_THRESHOLDS)).toEqual(outcome);
  });
});

describe("loadRealPools", () => {
  // Captured at module scope, before the fixture creates its dir, so the sweep only
  // removes this run's leftovers. The scripts suite has no store-cleanup preload, so the
  // file replicates its wiring: closeAllDbs({ sweepSince }) closes the handles and sweeps
  // the `vt-` root with Windows' WAL/SHM handle-release grace — a bare rm here hits EBUSY.
  const startedAt = Date.now();
  let root = "";
  let dbPath = "";

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "vt-validate-cache-window-"));
    dbPath = join(root, "validate.db");
    const db = await createDb(dbPath);
    const store = new OpenRouterCacheObservationStore(db);
    const pair = (requestId: string, poolKey: string, hit: boolean) => ({
      requestId,
      poolKey,
      elapsedBand: "under-1m",
      gapMs: 30_000,
      hit,
      cachedTokens: hit ? 8_000 : 0,
      inputTokens: 16_000,
      observedAt: 1_700_000_000_000,
    });
    store.recordPairObservation(pair("r1", "pool-a", true));
    store.recordPairObservation(pair("r2", "pool-a", false));
    store.recordPairObservation(pair("r3", "pool-b", true));
  });

  afterAll(() => closeAllDbs({ sweepSince: startedAt }), { timeout: 60_000 });

  test("groups the persisted rows by pool key with the field mapping intact", () => {
    const pools = loadRealPools(dbPath);
    expect([...pools.keys()].sort()).toEqual(["pool-a", "pool-b"]);
    const poolA = pools.get("pool-a");
    if (!poolA) throw new Error("pool-a missing");
    expect(poolA.length).toBe(2);
    const hits = poolA.filter((row: OpenRouterCachePairSample) => row.hit).length;
    expect(hits).toBe(1);
    expect(poolA[0]?.elapsedBand).toBe("under-1m");
    expect(poolA[0]?.observedAt).toBe(1_700_000_000_000);
  });
});
