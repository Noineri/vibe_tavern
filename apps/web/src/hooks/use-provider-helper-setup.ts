import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SiwcHeadlessPairing, SiwcLocalHelperConnect, SiwcLocalHelperOffer } from "@vibe-tavern/api-contracts";
import { approveProviderHelper, cancelProviderHelper, connectProviderHelper, issueProviderHelperCode, revokeProviderHelper } from "../api/provider-api.js";

type Stage =
  | { kind: "idle" | "expired" | "failed" }
  | { kind: "pairing"; pairing: SiwcHeadlessPairing }
  | { kind: "offer"; offer: SiwcLocalHelperOffer; accountId: string }
  | { kind: "connected" | "disconnected"; linkId: string };

type DialogLease = { offer?: SiwcLocalHelperOffer; busy: boolean };

function cancelPending(lease: DialogLease): void {
  const offer = lease.offer;
  lease.offer = undefined;
  // An undeliverable cancellation still expires on the sign-in device.
  if (offer) void cancelProviderHelper(offer.attemptId).catch(() => undefined);
}

/** One mounted dialog owns its short-lived code and any unapproved socket. */
export function useProviderHelperSetup(refresh: () => Promise<void>) {
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const [busy, setBusy] = useState(false);
  const leaseRef = useRef<DialogLease | null>(null);
  useLayoutEffect(() => {
    const lease = { busy: false };
    leaseRef.current = lease;
    return () => {
      leaseRef.current = null;
      cancelPending(lease);
    };
  }, []);

  const until = stage.kind === "offer" ? stage.offer.expiresAt : stage.kind === "pairing" ? stage.pairing.expiresAt : null;
  useEffect(() => {
    if (until === null || busy) return;
    const timer = setTimeout(() => {
      if (leaseRef.current) cancelPending(leaseRef.current);
      setStage({ kind: "expired" });
    }, Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [until, busy]);

  const run = async (operation: () => Promise<Stage>) => {
    const lease = leaseRef.current;
    if (!lease || lease.busy) return;
    lease.busy = true;
    setBusy(true);
    try {
      const next = await operation();
      if (leaseRef.current !== lease) {
        if (next.kind === "offer") cancelPending({ offer: next.offer, busy: false });
        return;
      }
      if (next.kind === "offer") lease.offer = next.offer;
      else if (next.kind === "connected") lease.offer = undefined;
      setStage(next);
      if (next.kind === "connected" || next.kind === "disconnected") await refresh();
    } catch {
      if (leaseRef.current === lease) {
        cancelPending(lease);
        setStage({ kind: "failed" });
        await refresh();
      }
    } finally {
      lease.busy = false;
      if (leaseRef.current === lease) setBusy(false);
    }
  };

  const completePairing = useCallback((linkId: string) => setStage((current) => current.kind === "pairing" && current.pairing.linkId === linkId
    ? { kind: "connected", linkId } : current), []);

  return {
    stage, busy, completePairing,
    issue: (linkId?: string) => run(async () => {
      const pairing = await issueProviderHelperCode(linkId);
      return pairing.expiresAt > Date.now() ? { kind: "pairing", pairing } : { kind: "expired" };
    }),
    connect: (input: SiwcLocalHelperConnect) => run(async () => {
      const offer = await connectProviderHelper(input);
      if (offer.expiresAt <= Date.now() || (input.linkId && input.linkId !== offer.linkId)) {
        cancelPending({ offer, busy: false });
        return { kind: offer.expiresAt <= Date.now() ? "expired" : "failed" };
      }
      return { kind: "offer", offer, accountId: input.accountId };
    }),
    approve: () => run(async () => {
      if (stage.kind !== "offer") return { kind: "idle" };
      if (stage.offer.expiresAt <= Date.now()) {
        if (leaseRef.current) cancelPending(leaseRef.current);
        return { kind: "expired" };
      }
      const { offer, accountId } = stage;
      const result = await approveProviderHelper(offer.attemptId, { accountId, instanceId: offer.instanceId, allowPromptTransfer: true });
      if (result.linkId !== offer.linkId) throw new Error("Unexpected approved ChatGPT helper link.");
      return { kind: "connected", linkId: result.linkId };
    }),
    disconnect: (linkId: string) => run(async () => {
      await revokeProviderHelper(linkId);
      return { kind: "disconnected", linkId };
    }),
  };
}
