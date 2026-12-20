import { createHash } from "node:crypto";
import { isOpenRouterMoney, sumOpenRouterMoney, type OpenRouterKeySpendLimit } from "@vibe-tavern/domain";
import type { OpenRouterRequest } from "@vibe-tavern/db";

// The key-level budget of the automatic warming limits (owner rulings 2026-12-18): the financial
// limits hold between two quota readings and across profiles that share one credential. Warm
// charges that settled after the key's reading was observed count against its remaining credit —
// every chat, every profile on that key — and the outstanding reservations pool across those
// profiles too. `keyRevision` cannot pool them: it is a per-profile random id regenerated on
// every credential change, so two profiles carrying the same key string never share a revision.
// The pool identity is therefore a hash of the key material itself.

/** The shared-credential pool id: a hash of the key material, not the profile-local keyRevision. */
export function openRouterKeyPoolId(apiKey: string): string {
  return createHash("sha256").update("openrouter-key-pool:v1:").update(apiKey).digest("hex");
}

/** One profile's revision-gated key reading: the snapshot a poll left, with its observation time. */
export interface OpenRouterKeyReading {
  observedAtMs: number;
  spendLimit: OpenRouterKeySpendLimit;
}

/** The freshest reading of the key among the profiles that share it — the supervisor's acceptance
 * reading (2026-12-18 batch report); the owner's ruling covers the shared budget itself (one
 * credential, one budget between two readings). */
export function freshestOpenRouterKeyReading(readings: readonly OpenRouterKeyReading[]): OpenRouterKeyReading | null {
  let freshest: OpenRouterKeyReading | null = null;
  for (const reading of readings) {
    if (freshest === null || reading.observedAtMs > freshest.observedAtMs) freshest = reading;
  }
  return freshest;
}

/** The key-level budget one admission reads, resolved only where the automatic lanes admit an
 * attempt. The settled spend is derived at admission time (the allowance builder), so in-flight
 * rows — represented by their outstanding reservations — can be excluded from it. */
export interface OpenRouterKeyBudget {
  /** Hash-pooled identity of the shared credential material. */
  poolId: string;
  /** keyRevision → poolId for every profile sharing this key (its current revision only). */
  revisionPools: ReadonlyMap<string, string>;
  /** The freshest reading among the profiles sharing the key; null when none is valid. */
  spendLimit: OpenRouterKeySpendLimit | null;
  /** That reading's observation time in epoch ms; null with no reading at all. */
  observedAtMs: number | null;
  /** The warm rows of the key's revisions, across every chat and profile sharing it, that the
   * reading does not yet reflect — settled after its observation time, or without a settlement
   * time; none at all without a reading. The admission derives the settled sum, excluding
   * in-flight rows by their outstanding reservations. */
  settledRows: readonly Pick<OpenRouterRequest, "requestId" | "keyRevision" | "cost">[];
}

/** The settled warm charges of the key pool that the reading does not yet reflect, summed. The
 * ledger query returns exactly the unreflected rows — settled after the reading's observation
 * time, or without a settlement time — and reads nothing when there is no reading at all. A
 * counted charge with no cost makes the sum unknown (null). */
export function openRouterKeySettledSpendUsd(rows: readonly Pick<OpenRouterRequest, "keyRevision" | "cost">[],
  poolOfRevision: (keyRevision: string) => string | null, poolId: string): string | null {
  let sum: string | null = "0";
  for (const row of rows) {
    if (poolOfRevision(row.keyRevision) !== poolId) continue;
    if (row.cost === null) return null;
    sum = sumOpenRouterMoney([sum, row.cost]);
  }
  return sum;
}

/** The outstanding warm reservations of the key pool, summed over the in-memory flights. A flight
 * whose revision no longer maps into the pool (the profile rotated away mid-flight) pools alone
 * under its own revision: its spend belongs to the credential it was dispatched with. */
export function openRouterKeyReservationsUsd(flights: readonly { keyRevision: string; reservation: string | null }[],
  poolOfRevision: (keyRevision: string) => string | null, poolId: string): string {
  return sumOpenRouterMoney(flights
    .filter((flight): flight is typeof flight & { reservation: string } => flight.reservation !== null && poolOfRevision(flight.keyRevision) === poolId)
    .map((flight) => flight.reservation));
}

/** The store-reading derivation behind one key budget: every profile sharing the admission's key
 * material contributes its revision-gated reading, and the warm charges their revisions settled
 * after that reading — or without a settlement time — are read once. With no reading at all
 * nothing is read and the budget carries no rows. Null when the profile carries no key material
 * at all. */
export async function readOpenRouterSharedKeyBudget(deps: {
  listProfiles(): Promise<readonly { id: string; apiKey: string | null; keyRevision: string }[]>;
  readKeyReading(profile: { id: string; keyRevision: string }): Promise<OpenRouterKeyReading | null>;
  warmCharges(keyRevisions: readonly string[], unreflectedSinceMs: number): Promise<readonly Pick<OpenRouterRequest, "requestId" | "keyRevision" | "cost">[]>;
}, profile: { apiKey: string | null }): Promise<OpenRouterKeyBudget | null> {
  if (profile.apiKey === null || profile.apiKey === "") return null;
  const poolId = openRouterKeyPoolId(profile.apiKey);
  const siblings = (await deps.listProfiles())
    .filter((row) => row.apiKey !== null && row.apiKey !== "" && openRouterKeyPoolId(row.apiKey) === poolId);
  const revisionPools = new Map(siblings.map((row) => [row.keyRevision, poolId]));
  const readings = (await Promise.all(siblings.map((row) => deps.readKeyReading(row))))
    .filter((reading): reading is OpenRouterKeyReading => reading !== null);
  const reading = freshestOpenRouterKeyReading(readings);
  if (!reading) return { poolId, revisionPools, spendLimit: null, observedAtMs: null, settledRows: [] };
  const settledRows = await deps.warmCharges([...revisionPools.keys()], reading.observedAtMs);
  return {
    poolId,
    revisionPools,
    spendLimit: reading.spendLimit,
    observedAtMs: reading.observedAtMs,
    settledRows,
  };
}
