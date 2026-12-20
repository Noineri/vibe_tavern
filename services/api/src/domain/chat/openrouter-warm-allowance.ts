import { sumOpenRouterMoney, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import type { OpenRouterRequest } from "@vibe-tavern/db";
import type { Allowance, OpenRouterPreparedReplayBody } from "./openrouter-warm-episode-types.js";
import { openRouterKeyReservationsUsd, openRouterKeySettledSpendUsd, type OpenRouterKeyBudget } from "./openrouter-key-budget.js";
import { estimateOpenRouterWarmInputTokens, type OpenRouterWarmTokenSource } from "./openrouter-warm-token-sources.js";

// The admission-side assembly for the automatic warming lanes (owner rulings 2026-12-18): the
// allowance an admission reads, with the key-pooled reservation sum and the key's settled warm
// spend between two quota readings — taken since the freshest of them (the supervisor's acceptance
// reading, 2026-12-18 batch report) — and the input-token bound in the owner's source order.
// Extracted from the service module for the 800-line ratchet; the class owns the lanes, this
// module owns the shape of what its lanes hand to admission.

/** The allowance an automatic admission reads: the episode's own facts, the pooled reservations,
 * and the key-level budget. With a key budget the reservations pool by the credential's key
 * material across every profile sharing it, and the key's own settled spend between its quota
 * readings rides along (owner rulings 2026-12-18) — since the freshest reading, with an in-flight
 * request counted once, as its reservation, never as a settled charge (the supervisor's acceptance
 * reading, 2026-12-18 batch report); without a key budget the profile-scoped fallback keeps the
 * pre-pooling shape. */
export function buildOpenRouterWarmAllowance(input: {
  episode: Pick<ActiveEpisodeShape, "foregroundCompletedAt" | "settled" | "attempts">;
  foreground: Pick<OpenRouterRequest, "providerProfileId" | "keyRevision">;
  flights: readonly { profileId: string; keyRevision: string; reservation: string | null; requestId: string }[];
  key: OpenRouterKeyBudget | null;
}): Allowance & { attemptsUsed: number } {
  const { episode, foreground, flights, key } = input;
  const poolOfRevision = key === null ? undefined : (keyRevision: string): string => key.revisionPools.get(keyRevision) ?? keyRevision;
  const inFlightRequestIds = new Set(flights.map((flight) => flight.requestId));
  return { foregroundCompletedAt: episode.foregroundCompletedAt, settledWarmChargesUsd: episode.settled, attemptsUsed: episode.attempts,
    outstandingReservationsUsd: key === null || poolOfRevision === undefined ? profileReservationsUsd(flights, foreground)
      : openRouterKeyReservationsUsd(flights, poolOfRevision, key.poolId),
    settledKeySpendUsd: key === null || poolOfRevision === undefined ? null
      : openRouterKeySettledSpendUsd(key.settledRows.filter((row) => !inFlightRequestIds.has(row.requestId)), poolOfRevision, key.poolId),
    keySpendLimit: key?.spendLimit ?? null };
}

/** The pre-pooling fallback: the outstanding reservations of one profile credential. */
export function profileReservationsUsd(flights: readonly { profileId: string; keyRevision: string; reservation: string | null }[],
  foreground: Pick<OpenRouterRequest, "providerProfileId" | "keyRevision">): string {
  return sumOpenRouterMoney(flights.filter((flight): flight is typeof flight & { reservation: string } =>
    flight.profileId === foreground.providerProfileId && flight.keyRevision === foreground.keyRevision && flight.reservation !== null)
    .map((flight) => flight.reservation));
}

/** The input-token number for the reservation, in the owner's source order, minus its first
 * source: the caller checks the foreground receipt's own statistics first; this resolves the
 * previous identical prepared body's reported count, then the server tokenizer pre-estimate
 * padded by the context budget's own margin (owner ruling 2026-12-18). */
export function resolveOpenRouterWarmTokenBound(input: {
  body: OpenRouterPreparedReplayBody;
  model: string | undefined;
  tokenSources: OpenRouterWarmTokenSource;
  receipt(requestId: string): { inputTokens: number | null } | null;
  profile: Pick<StoredProviderProfileWithAuthorization, "tokenPadding">;
}): { tokens: number; estimated: boolean } | null {
  const previous = input.tokenSources.previousIdenticalInputTokens(input.body, input.receipt);
  if (previous !== null) return { tokens: previous, estimated: false };
  const estimate = estimateOpenRouterWarmInputTokens(input.body.messagesBytes, input.model);
  return estimate === null ? null : { tokens: estimate + input.profile.tokenPadding, estimated: true };
}

/** The structural half the service's episodes share with this module, kept local to avoid a
 * service import (the module must stay below the lane class in the dependency direction). */
interface ActiveEpisodeShape {
  foregroundCompletedAt: number;
  settled: string;
  attempts: number;
}
