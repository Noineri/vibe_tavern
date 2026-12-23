import type { ChatOpenRouterManualWarmProviderError } from "@vibe-tavern/api-contracts";
import { compareOpenRouterMoney, isOpenRouterMoney, isRecord, log, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import { fingerprintOpenRouterRequest, type OpenRouterPrefixFingerprint } from "./openrouter-prefix-fingerprint.js";
import { observeOpenRouterResponse } from "../../infrastructure/ai/openrouter-observation.js";
import { extractProviderErrorBodyText, readProviderErrorBody } from "../../infrastructure/ai/provider-error-body.js";
import { serializeOpenRouterWarmRequest } from "../../infrastructure/ai/openrouter-warm-request.js";
import type { OpenRouterObservation } from "../../infrastructure/ai/provider-execution-types.js";
import type { ProviderFetch } from "../providers/provider-fetch-factory.js";
import { buildHeaders, type OpenRouterPinWire } from "../providers/provider-transport.js";
import type { OpenRouterMetering } from "./openrouter-metering.js";
import { episodeModel, type ActiveEpisode, type Flight, type ManualDispatch, type OpenRouterPreparedReplayBody, type WarmClock, type WarmDispatchOutcome } from "./openrouter-warm-episode-types.js";
import type { ObservedReplayOutcome } from "./openrouter-warm-replay-schedule.js";

const COMPLETIONS = "https://openrouter.ai/api/v1/chat/completions";

// The shared dispatch-and-settlement path of all three warm lanes (sliding, replay, manual).
// Extracted from the service module for the 800-line ratchet: the class owns the lanes and their
// scheduling, this module owns the one flight every lane flies — flight registration, the metered
// POST, the observation's settlement, and the classification hand-off.

/** A manual lane decision carries no reservation (owner ruling 2026-12-18): the flight record keeps a
 * reservation only where one exists, and the cost-against-reservation check applies only then. */
export async function dispatchWarmFlight(input: {
  flights: Map<string, Flight>;
  clock: WarmClock;
  meter: OpenRouterMetering;
  /** The automatic lanes' pre-dispatch and pre-classification eligibility (the class's own gate). */
  canAttempt(episode: ActiveEpisode): boolean;
  /** The manual lane's own gate: the foreground's absence and the lane's signal. */
  manualEligible(): boolean;
  stopEpisode(episode: ActiveEpisode): void;
  /** Where the dispatched prepared body is remembered for the previous-identical-request
   * token source (owner ruling 2026-12-18). */
  record(requestId: string, body: OpenRouterPreparedReplayBody): void;
  episode: ActiveEpisode | ManualDispatch;
  fetcher: ProviderFetch;
  profile: StoredProviderProfileWithAuthorization;
  /** The pin's wire; `null` is the manual lane's Auto warm (ORR-109) — the body names no endpoint
   * and the ledger row keeps the null route an ordinary Auto row keeps. */
  decision: { reservationUsd?: string | null; wire: OpenRouterPinWire | null };
  now: number;
  timeoutMs: number;
  classify: (value: unknown, receipt: OpenRouterObservation) => ObservedReplayOutcome;
}): Promise<WarmDispatchOutcome | undefined> {
  const { flights, clock, meter, episode, fetcher, profile, decision, now, timeoutMs, classify } = input;
  const { chatId, branchId, capture: { candidate }, foreground: { providerProfileId, keyRevision } } = episode;
  const eligible = () => episode.lane === "manual" ? input.manualEligible() : input.canAttempt(episode);
  if (!eligible() || flights.has(chatId)) return;
  const deadline = now + timeoutMs;
  const joined = Promise.withResolvers<void>();
  const flight: Flight = { lane: episode.lane, profileId: providerProfileId, keyRevision, reservation: decision.reservationUsd ?? null,
    requestId: "", wait: joined.promise, deadline };
  flights.set(chatId, flight);
  const timeout = episode.lane === "manual" ? undefined : clock.schedule(deadline, () => input.stopEpisode(episode));
  // The manual lane's flight leaves `flights` the moment the lane's signal aborts (owner ruling
  // 2026-12-18): the deadline and the user's cancel free the chat at once, whatever the transport does
  // next — the transport promise runs on and settles the ledger row when it answers. The automatic
  // lanes keep their flights until they settle, as before.
  const release = () => { if (flights.get(chatId) === flight) flights.delete(chatId); };
  if (episode.lane === "manual") episode.controller.signal.addEventListener("abort", release, { once: true });
  try {
    // Serialize before the row begins so the dispatch observation carries the same keyed prefix
    // fingerprint the foreground boundary computes — over the exact body this flight sends,
    // through the same function and the collector's key (implicit-cache report step 1; never a
    // second derivation). A flight without a collector key sends an unfingerprinted observation.
    const warmBody = serializeOpenRouterWarmRequest(candidate, decision.wire);
    const fingerprint = warmFlightFingerprint(meter.fingerprintKey, warmBody);
    const { requestId, settle } = meter.begin({ chatId, branchId, providerProfileId, keyRevision, model: episodeModel(episode) ?? undefined,
      sentAt: now, purpose: "warm", freeAttempt: false, warmKind: episode.lane === "manual" ? "manual" : "automatic",
      routeTag: decision.wire?.provider.only[0] ?? null, ...(fingerprint ? { fingerprint } : {}) });
    // The row id rides the flight the moment it exists: an unsettled flight's row is not a settled
    // charge and must not enter the key's settled spend — the no-double-charge rule is the owner's
    // (2026-12-18), and that the in-flight row stays out while its reservation counts once is the
    // supervisor's acceptance reading (2026-12-18 batch report). The dispatched prepared body rides
    // it too — the previous-identical-request token source reads its reported input tokens back
    // from the ledger.
    flight.requestId = requestId;
    input.record(requestId, candidate);
    let receipt: OpenRouterObservation = { sentAt: now };
    let outcome: ObservedReplayOutcome = "unknown";
    /** Whether the provider answered this flight with a successful HTTP response; a transport
     * throw leaves it false. Rides the settlement so the observation's receipt is not left to
     * guess success from a payload. */
    let ok = false;
    /** Assigned when the provider's own answer is a failure; the outcome string and the failure answer
     * live in one value so the settlement's type carries their correlation. */
    let failure: { outcome: "provider-error"; providerError: ChatOpenRouterManualWarmProviderError } | undefined;
    const signal = episode.controller.signal;
    try {
      episode.attempts++;
      const response = await fetcher(COMPLETIONS, { method: "POST", redirect: "error", headers: buildHeaders(profile.apiKey ?? "", true, COMPLETIONS),
         body: warmBody, signal });
      ok = response.ok;
      if (episode.lane === "manual" && !response.ok) {
        // A refused manual warm is the provider's error with the provider's message (owner ruling
        // 2026-12-18): no cost is stamped, so the receipt keeps what the provider reported — normally
        // nothing — the ledger row keeps a null cost and the spend summary counts the request as one
        // of unknown cost. Never retried; Retry-After is not read.
        failure = { outcome: "provider-error", providerError: { status: response.status, message: await readProviderErrorBody(response) } };
      } else if (response.ok && response.headers.get("content-type")?.includes("application/json")) {
        const observed = observeOpenRouterResponse(response, [], now, undefined, { settle: (value) => { receipt = value; } });
        // The body is read once as text: the parsed value classifies, and a 2xx envelope that carries
        // an `error` gets its message from the shared reader's parsed-envelope half, with the raw body
        // text as the reader's own fallback message.
        const body = await observed.text();
        const value: unknown = JSON.parse(body);
        if (episode.lane === "manual" && isRecord(value) && value.error) {
          const message = extractProviderErrorBodyText(value);
          failure = { outcome: "provider-error", providerError: { status: response.status, message: message === null ? body.trim() : message.trim() } };
        } else if (eligible() && clock.now() < deadline && !!receipt.generationId && (episode.lane === "manual"
          || (isOpenRouterMoney(receipt.cost) && (decision.reservationUsd == null
            || compareOpenRouterMoney(receipt.cost, decision.reservationUsd) <= 0)))) {
          // The manual lane classifies on the reported counts alone (owner ruling 2026-12-18): a known
          // cost is no longer a precondition and the reservation never gates a manual request; the
          // automatic lanes keep requiring a money cost under the reservation.
          outcome = classify(value, receipt);
        }
      } else {
        if ([400, 401, 402, 403, 404, 422, 429, 503].includes(response.status)) receipt.cost = "0";
        await response.body?.cancel();
      }
    } catch {
      // A transport abort or malformed body is not evidence of a cache read; keep any observed spend.
      outcome = "unknown";
      failure = undefined;
    } finally {
      settle(outcome === "hit" && episode.lane === "sliding" ? { ...receipt, cachePolicy: "claude", cacheRequestTtl: "5m",
        cachePrefixIdentity: episode.capture.candidate.prefixIdentity, cacheRouteTag: candidate.routeTag, cacheEventAt: now } : receipt, { ok });
    }
    const row = meter.cacheReceipts(chatId).find((row) => row.requestId === requestId);
    return failure ? { ...failure, receipt, row } : { outcome, receipt, row };
  } finally {
    timeout?.();
    if (episode.lane === "manual") episode.controller.signal.removeEventListener("abort", release);
    // A settled transport removes only the flight it registered, never a flight registered later for
    // the same chat.
    if (flights.get(chatId) === flight) flights.delete(chatId);
    joined.resolve();
  }
}

/** The warm body's fingerprint, computed with the metering collector's key through the one shared
 * function (implicit-cache report step 1). The body is this module's own serialization, so the
 * parse cannot fail in practice; a failure is logged and costs the row its fingerprint, never the
 * request. */
function warmFlightFingerprint(key: string | undefined, body: string): OpenRouterPrefixFingerprint | undefined {
  if (!key) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) ? fingerprintOpenRouterRequest(key, parsed) : undefined;
  } catch (error) {
    log.tag("openrouter-warm-dispatch").error("Warm flight fingerprint failed: %s", error instanceof Error ? error.message : String(error));
    return undefined;
  }
}
