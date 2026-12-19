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

/** The freshest reading of the key among the profiles that share it (owner ruling 2026-12-18:
 * the limit is read from the freshest reading of that key among the profiles that share it). */
export function freshestOpenRouterKeyReading(readings: readonly OpenRouterKeyReading[]): OpenRouterKeyReading | null {
  let freshest: OpenRouterKeyReading | null = null;
  for (const reading of readings) {
    if (freshest === null || reading.observedAtMs > freshest.observedAtMs) freshest = reading;
  }
  return freshest;
}

/** The key-level budget one admission reads, resolved once per scope read. The settled spend is
 * derived at admission time (the allowance builder), so in-flight rows — represented by their
 * outstanding reservations — can be excluded from it. */
export interface OpenRouterKeyBudget {
  /** Hash-pooled identity of the shared credential material. */
  poolId: string;
  /** keyRevision → poolId for every profile sharing this key (its current revision only). */
  revisionPools: ReadonlyMap<string, string>;
  /** The freshest reading among the profiles sharing the key; null when none is valid. */
  spendLimit: OpenRouterKeySpendLimit | null;
  /** That reading's observation time in epoch ms; null with no reading at all. */
  observedAtMs: number | null;
  /** The warm rows of the key's revisions, across every chat and profile sharing it — settled and
   * in-flight alike; the admission derives the settled sum, excluding in-flight rows. */
  settledRows: readonly Pick<OpenRouterRequest, "requestId" | "keyRevision" | "cost" | "firstResponseAt">[];
}

/** The ledger row's own settlement time is the clock for the between-readings window: the moment
 * the provider's answer with its cost arrived. A row without one (an error answer that still
 * carried a cost) has no provable settlement time — it counts against every reading, because
 * undercounting risks the owner's money while overcounting costs one deferred automatic warm. */
function settledAtMs(row: Pick<OpenRouterRequest, "firstResponseAt">): number | null {
  return typeof row.firstResponseAt === "number" && Number.isSafeInteger(row.firstResponseAt) ? row.firstResponseAt : null;
}

/** The settled warm charges of the key pool that the reading does not yet reflect, summed. A
 * counted charge with no cost makes the sum unknown (null). A charge settled after the reading
 * counts; a reading observed after a charge settled already reflects it, so it does not. */
export function openRouterKeySettledSpendUsd(rows: readonly Pick<OpenRouterRequest, "keyRevision" | "cost" | "firstResponseAt">[],
  poolOfRevision: (keyRevision: string) => string | null, poolId: string, observedAtMs: number | null): string | null {
  let sum: string | null = "0";
  for (const row of rows) {
    if (poolOfRevision(row.keyRevision) !== poolId) continue;
    const settledAt = settledAtMs(row);
    // A charge whose settlement cannot be dated may still be unreflected: count it.
    if (observedAtMs !== null && settledAt !== null && settledAt <= observedAtMs) continue;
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
 * material contributes its revision-gated reading; the warm charges of all their revisions are
 * read once. Null when the profile carries no key material at all. */
export async function readOpenRouterSharedKeyBudget(deps: {
  listProfiles(): Promise<readonly { id: string; apiKey: string | null; keyRevision: string }[]>;
  readKeyReading(profile: { id: string; keyRevision: string }): Promise<OpenRouterKeyReading | null>;
  warmCharges(keyRevisions: readonly string[]): Promise<readonly Pick<OpenRouterRequest, "requestId" | "keyRevision" | "cost" | "firstResponseAt">[]>;
}, profile: { apiKey: string | null }): Promise<OpenRouterKeyBudget | null> {
  if (profile.apiKey === null || profile.apiKey === "") return null;
  const poolId = openRouterKeyPoolId(profile.apiKey);
  const siblings = (await deps.listProfiles())
    .filter((row) => row.apiKey !== null && row.apiKey !== "" && openRouterKeyPoolId(row.apiKey) === poolId);
  const revisionPools = new Map(siblings.map((row) => [row.keyRevision, poolId]));
  const readings = (await Promise.all(siblings.map((row) => deps.readKeyReading(row))))
    .filter((reading): reading is OpenRouterKeyReading => reading !== null);
  const reading = freshestOpenRouterKeyReading(readings);
  const observedAtMs = reading?.observedAtMs ?? null;
  const settledRows = await deps.warmCharges([...revisionPools.keys()]);
  return {
    poolId,
    revisionPools,
    spendLimit: reading?.spendLimit ?? null,
    observedAtMs,
    settledRows,
  };
}
