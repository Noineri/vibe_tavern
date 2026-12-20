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
  /** The branch history the capture covered (owner ruling 2026-12-18); a dispatch re-reads the
   * same ranges and stops the series when a covered input moved. */
  freshness?: OpenRouterWarmHistoryFreshness;
  lineage?: OpenRouterWarmLineage;
}

/** The branch's history freshness inputs, read once per capture (owner ruling 2026-12-18): the
 * stamp over every message row of the branch, and the stamp over the rows a sliding capture's
 * prefix covers — every row except the newest — with the count that locates them. One store read,
 * the same branchHistoryStamp derivation the manual binding reads. */
export interface OpenRouterWarmHistoryFreshness {
  allRows: string;
  prefixRows: string;
  prefixRowsCount: number;
}

/** The prompt half of a prepared replay candidate: the two fields the deferral compares. */
export type OpenRouterPreparedReplayBody = Pick<OpenRouterPreparedReplay, "messagesBytes" | "settings">;

/** The route pin's request fields: the automatic capture's settings carry them (the pin is merged
 * into the request before capture) while the manual candidate's do not (the pin is applied only at
 * serialization) — the comparison normalizes them out; the wire itself is pinned by the claim
 * (model and route) and re-verified at every dispatch admission. */
const WIRE_SETTINGS_KEYS = new Set(["provider", "service_tier"]);

/** Equality of two prepared warm bodies — the messages and the settings, compared as the bytes
 * and entries they already are; no new prompt assembly (owner ruling 2026-12-18). Equal bodies
 * mean a manual warm already warmed the prefix the series would send, which is the only case a
 * manual hit defers an automatic series for. */
export function openRouterWarmPromptBodyEquals(a: OpenRouterPreparedReplayBody, b: OpenRouterPreparedReplayBody): boolean {
  return a.messagesBytes === b.messagesBytes && sameSettingsEntries(withoutWireKeys(a.settings), withoutWireKeys(b.settings));
}

function withoutWireKeys(settings: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(settings).filter(([key]) => !WIRE_SETTINGS_KEYS.has(key)));
}

/** Equality of two settings records: same keys, same values — the entry-level half of
 * openRouterWarmPromptBodyEquals, shared with the previous-identical-body token source. */
export function sameSettingsEntries(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  return keysA.length === keysB.length && keysA.every((key, index) => key === keysB[index] && JSON.stringify(a[key]) === JSON.stringify(b[key]));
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
/** A manual dispatch's identity, kept beside the service until the action's result is reported: the
 * prepared body the click sent, the action's authority hash and history stamp as
 * OpenRouterManualActions.scope() read them (the staleness inputs a series started from the click
 * rides — the report's step 7), and the ledger row id captured at settle. The deferral compares the
 * body; a manual hit's new series anchors on all of it. */
export interface ManualDispatchRecord {
  candidate: OpenRouterPreparedReplay;
  authority: string;
  history: string;
  requestId: string;
}
/** The model a dispatch sends: the sliding lane reads the cache receipt's model, a replay or
 * manual dispatch the capture's candidate model. */
export const episodeModel = (episode: ActiveEpisode | ManualDispatch): string | null =>
  episode.lane === "sliding" ? episode.foreground.cacheModel : episode.capture.candidate.model;
export interface Flight {
  lane: "sliding" | "replay" | "manual";
  profileId: string;
  keyRevision: string;
  reservation: string | null;
  /** The dispatch's ledger row id, set once the metered request began: while the flight is
   * unsettled its row is not a settled charge and must not enter the key's settled spend. */
  requestId: string;
  wait: Promise<void>;
  deadline: number;
}

/** dispatchWarm's own settlement: the schedule-level dispatch result plus the observed receipt, which
 * the sliding lane reads back into its capture. */
export type WarmDispatchOutcome = WarmDispatchResult & { receipt: OpenRouterObservation };
