import { createHash } from "node:crypto";
import { isProviderPlanBindingId } from "@vibe-tavern/domain";

const PAIRING_LIFETIME_MS = 5 * 60_000;
const MAX_LINKS = 64;
export const SIWC_HELPER_MAX_CONCURRENT_REQUESTS = 8;
export const SIWC_HELPER_MAX_SEEN_REQUEST_IDS = 65_536;

type LinkSource = Readonly<{ sourceId: string; displayLabel: string }>;
type SocketIdentity = Readonly<{ linkId: string; epoch: string }>;
export type SiwcHelperPairingOffer = LinkSource & SocketIdentity & Readonly<{ expiresAt: number; reconnect: boolean }>;
export type SiwcHelperLease = LinkSource & SocketIdentity & Readonly<{ signal: AbortSignal }>;
type PairingCode = Readonly<{ linkId: string; code: string; expiresAt: number }>;

type Slot =
  | { kind: "issued"; codeDigest: string; expiresAt: number; sourceId?: string }
  | { kind: "offered"; offer: SiwcHelperPairingOffer; expiresAt: number }
  | { kind: "approved"; lease: SiwcHelperLease; abort: AbortController; pending: Set<string>; seen: Set<string> };

function digest(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

/** Per-listener, memory-only custody. The caller checks durable revocation before issuing or approving a link. */
export function createSiwcHelperLinks({ now = Date.now }: { now?: () => number } = {}) {
  const slots = new Map<string, Slot>();
  let closed = false;

  function expire() {
    const time = now();
    for (const [id, slot] of slots) {
      if (slot.kind !== "approved" && slot.expiresAt <= time) slots.delete(id);
    }
  }

  function revoke(linkId: string): void {
    const slot = slots.get(linkId);
    slots.delete(linkId);
    if (slot?.kind === "approved") slot.abort.abort();
  }

  function approved(lease: SiwcHelperLease) {
    const slot = slots.get(lease.linkId);
    return slot?.kind === "approved" && slot.lease === lease ? slot : null;
  }

  function canApprove(offer: SiwcHelperPairingOffer, confirmation: SocketIdentity): boolean {
    expire();
    const slot = slots.get(offer.linkId);
    return slot?.kind === "offered" && slot.offer === offer &&
      confirmation.linkId === offer.linkId && confirmation.epoch === offer.epoch;
  }

  return {
    maxConcurrentRequests: SIWC_HELPER_MAX_CONCURRENT_REQUESTS,
    issue(reconnect?: { linkId: string; sourceId: string }): PairingCode | null {
      expire();
      if (closed || slots.size >= MAX_LINKS) return null;
      const linkId = reconnect?.linkId ?? crypto.randomUUID();
      if (slots.has(linkId) || !isProviderPlanBindingId(linkId) || (reconnect && !isProviderPlanBindingId(reconnect.sourceId))) return null;
      const code = crypto.randomUUID();
      const expiresAt = now() + PAIRING_LIFETIME_MS;
      slots.set(linkId, { kind: "issued", codeDigest: digest(code), expiresAt, sourceId: reconnect?.sourceId });
      return { linkId, code, expiresAt };
    },
    claim(code: string, source: LinkSource): SiwcHelperPairingOffer | null {
      expire();
      const codeDigest = digest(code);
      for (const [linkId, slot] of slots) {
        if (slot.kind !== "issued" || slot.codeDigest !== codeDigest) continue;
        slots.delete(linkId); // Consume even a wrong-source claim; require a fresh code for another attempt.
        if (slot.sourceId !== undefined && slot.sourceId !== source.sourceId) return null;
        const offer: SiwcHelperPairingOffer = Object.freeze({
          ...source, linkId, epoch: crypto.randomUUID(), expiresAt: slot.expiresAt, reconnect: slot.sourceId !== undefined,
        });
        slots.set(linkId, { kind: "offered", offer, expiresAt: slot.expiresAt });
        return offer;
      }
      return null;
    },
    canApprove,
    approve(offer: SiwcHelperPairingOffer, confirmation: SocketIdentity): SiwcHelperLease | null {
      if (!canApprove(offer, confirmation)) return null;
      const abort = new AbortController();
      const { linkId, epoch, sourceId, displayLabel } = offer;
      const lease = Object.freeze({ linkId, epoch, sourceId, displayLabel, signal: abort.signal });
      slots.set(linkId, { kind: "approved", lease, abort, pending: new Set(), seen: new Set() });
      return lease;
    },
    getLease(linkId: string): SiwcHelperLease | null {
      const slot = slots.get(linkId);
      return slot?.kind === "approved" ? slot.lease : null;
    },
    begin(lease: SiwcHelperLease, requestId: string): boolean {
      const slot = approved(lease);
      if (!slot || !isProviderPlanBindingId(requestId) || slot.pending.size >= SIWC_HELPER_MAX_CONCURRENT_REQUESTS ||
        slot.seen.size >= SIWC_HELPER_MAX_SEEN_REQUEST_IDS || slot.seen.has(requestId)) return false;
      slot.seen.add(requestId);
      slot.pending.add(requestId);
      return true;
    },
    owns(lease: SiwcHelperLease, requestId: string): boolean {
      return approved(lease)?.pending.has(requestId) ?? false;
    },
    finish(lease: SiwcHelperLease, requestId: string): boolean {
      return approved(lease)?.pending.delete(requestId) ?? false;
    },
    disconnect(owner: SiwcHelperLease | SiwcHelperPairingOffer): void {
      const slot = slots.get(owner.linkId);
      if ((slot?.kind === "approved" && slot.lease === owner) || (slot?.kind === "offered" && slot.offer === owner)) revoke(owner.linkId);
    },
    revoke,
    close(): void {
      closed = true;
      for (const linkId of slots.keys()) revoke(linkId);
    },
  };
}
