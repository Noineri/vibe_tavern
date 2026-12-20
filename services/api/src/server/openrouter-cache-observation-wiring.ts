import type { OpenRouterCacheObservationStore } from "@vibe-tavern/db";
import { OpenRouterCacheObservationCollector } from "../domain/chat/openrouter-cache-observation-collector.js";
import { OpenRouterCacheObservationLearner } from "../domain/chat/openrouter-cache-observation-learner.js";

// The OpenRouter cache-observation wiring, extracted from server-runtime.ts when the settle
// seam's registration grew the file past the 800-line ratchet: the learner + collector pair
// and the seams they record through are one cohesive unit, assembled here so server-runtime
// only consumes it. Construction order matters: the collector is keyed by the PERSISTED
// fingerprint secret (the learner's), and the persisted latest observations restore into the
// collector before any dispatch — a pair can then span a restart.

/** The learner and the collector, wired to each other — the collector handed to the metering,
 *  the learner to the startup backfill (its `recordPair`/`ensureFingerprintKey` seam). */
export interface OpenRouterCacheObservationWiring {
  readonly learner: OpenRouterCacheObservationLearner;
  readonly collector: OpenRouterCacheObservationCollector;
}

export function wireOpenRouterCacheObservations(observations: OpenRouterCacheObservationStore): OpenRouterCacheObservationWiring {
  // The observation learner (implicit-cache report step 3): owns the persisted observations —
  // the fingerprints' HMAC secret (loaded from the store, generated on first use, so
  // fingerprints stay comparable across restarts), the restore set of latest observations,
  // and the recording of each eligible pair the collector hands it.
  const learner = new OpenRouterCacheObservationLearner(observations);
  // The observation collector (implicit-cache report step 1): constructed once per process,
  // keyed by the persisted fingerprint secret (step 3 — no longer a per-process key), and
  // injected into the metering, which feeds it from begin/settle in dispatch order.
  const collector = new OpenRouterCacheObservationCollector(learner.ensureFingerprintKey());
  // Restoring the persisted latest observations before any dispatch lets a pair span a
  // restart: the first request after the restart pairs with the last observation before it.
  for (const observation of learner.restoredObservations()) collector.restore(observation);
  // Each eligible pair is recorded outside the request's hot path: the collector's listener
  // isolation (like the settlement observers) makes a failed store write a logged skip.
  collector.onEligiblePair((pair) => learner.recordPair(pair));
  // The branch's latest settled observation persists at EVERY settle, through the same
  // isolation: the row must carry the branch's actual last request (a miss or a failed
  // request included), or the quota display counts down from an older hit and a post-restart
  // request pairs across a refusal the in-memory path would have made.
  collector.onObservationSettled((observation) => learner.recordSettled(observation));
  return { learner, collector };
}
