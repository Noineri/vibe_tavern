import type { OpenRouterRequest } from "@vibe-tavern/db";
import type { OpenRouterObservation, OpenRouterPreparedReplay, OpenRouterPreparedWarmCandidate } from "../../infrastructure/ai/provider-execution-types.js";
import type { OpenRouterWarmGuardInput } from "./openrouter-warm-guard.js";
import type { OpenRouterWarmLineage } from "./openrouter-warm-lineage.js";
import type { SavedWarmLimits, WarmDispatchResult } from "./openrouter-warm-replay-schedule.js";

// The warm service's shared records — the clock seam, the guard-input aliases, the injected prefix
// proof, the per-lane episode and flight records, and dispatchWarm's settlement. Extracted when the
// service module hit the 800-line ratchet: the class owns the lanes, this module owns the records
// its lanes exchange.

export interface WarmClock {
  now(): number;
  schedule(at: number, run: () => void | Promise<void>): () => void;
}
export const realClock: WarmClock = {
  now: Date.now,
  schedule(at, run) {
    const timer = setTimeout(() => { void run(); }, Math.max(0, at - Date.now()));
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export type Allowance = OpenRouterWarmGuardInput["allowance"];
export type Echo = NonNullable<OpenRouterWarmGuardInput["prefix"]["reportedRoute"]>;
export type Estimate = NonNullable<OpenRouterWarmGuardInput["prefix"]["estimate"]>;

/** A verified, receipt-based interpretation for this prepared body, not a catalogue assertion or a tokenizer guess. */
export interface WarmProof {
  billingAuthScheme: OpenRouterWarmGuardInput["binding"]["billingAuthScheme"];
  priceBasis: OpenRouterWarmGuardInput["route"]["priceBasis"];
  reusablePrefixTokensLowerBound: number | null;
  inputTokensUpperBound: number | null;
  hasReasoning: boolean | null;
  maxPriceSupported: boolean;
}

export interface Capture<Candidate = OpenRouterPreparedWarmCandidate> {
  candidate: Candidate;
  requestId: string;
  observation?: OpenRouterObservation;
  authority?: string | null;
  lineage?: OpenRouterWarmLineage;
}
export interface WarmEpisode<Candidate> {
  chatId: string;
  branchId: string;
  capture: Capture<Candidate>;
  foreground: OpenRouterRequest;
  foregroundCompletedAt: number;
  settled: string;
  attempts: number;
  attempted: boolean;
  leaseBound: boolean;
  controller: AbortController;
  cancelTimer?: () => void;
}
export interface Episode extends WarmEpisode<OpenRouterPreparedWarmCandidate> {
  lane: "sliding";
  latestReceipt: OpenRouterRequest;
  estimate: Estimate;
}
export interface ReplayEpisode extends WarmEpisode<OpenRouterPreparedReplay> {
  lane: "replay";
  limits?: SavedWarmLimits;
  nextAt: number;
}
export type ActiveEpisode = Episode | ReplayEpisode;
export type ManualDispatch = Pick<ReplayEpisode, "chatId" | "branchId" | "capture" | "attempts" | "controller"> & { lane: "manual"; foreground: Pick<OpenRouterRequest, "providerProfileId" | "keyRevision"> };
export interface Flight {
  lane: "sliding" | "replay" | "manual";
  profileId: string;
  keyRevision: string;
  reservation: string | null;
  wait: Promise<void>;
  deadline: number;
}

/** dispatchWarm's own settlement: the schedule-level dispatch result plus the observed receipt, which
 * the sliding lane reads back into its capture. */
export type WarmDispatchOutcome = WarmDispatchResult & { receipt: OpenRouterObservation };
