import { useCallback, useEffect, useState } from "react";
import type { ChatOpenRouterQuotaRecord } from "@vibe-tavern/api-contracts";
import { useChatStore } from "../stores/chat-store.js";

/**
 * Cache-expiry countdown and advisory state for the chat Quota detail
 * (ORR-54). The estimate itself is ORR-52's provenance-bound fact on the chat
 * quota record; this module only READS it — the clock ticks locally and no
 * fetch or provider I/O happens here.
 *
 * The clock is injected: the module never reads `Date.now` or
 * `document.visibilityState` itself, so tests drive it with a fake clock and
 * fake visibility. Production passes the real clock from the toast host.
 */
export interface CacheExpiryClock {
  now: () => number;
  visible: () => boolean;
}

export type CacheExpiryCountdown =
  | { kind: "unknown" }
  | { kind: "expired" }
  | { kind: "seconds"; seconds: number }
  | { kind: "minutes"; minutes: number };

export type ChatCacheEstimate = NonNullable<ChatOpenRouterQuotaRecord["cacheEstimate"]>;

export interface CacheEstimateSelection {
  providerProfileId: string;
  model: string;
  routeTag: string;
  branchId: string;
}

/** The advisory fires while the window's remaining life fits in this budget. */
export const CACHE_EXPIRY_ADVISORY_MS = 60_000;

/** Production clock: the ticking wall clock + tab visibility. Tests always
 *  inject a fake clock instead, so this module never reads the wall clock
 *  while under test. */
export const liveClock: CacheExpiryClock = {
  now: () => Date.now(),
  visible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
};

/** Mockup quota row: unknown with no estimate; the could-have-expired state
 *  once spent; seconds inside the last minute; minutes above it, rounded up. */
export function cacheCountdown(warmUntil: string | null | undefined, nowMs: number): CacheExpiryCountdown {
  if (!warmUntil) return { kind: "unknown" };
  const at = Date.parse(warmUntil);
  if (!Number.isFinite(at)) return { kind: "unknown" };
  const leftMs = at - nowMs;
  if (leftMs <= 0) return { kind: "expired" };
  const leftSeconds = Math.ceil(leftMs / 1000);
  if (leftMs <= CACHE_EXPIRY_ADVISORY_MS) return { kind: "seconds", seconds: leftSeconds };
  return { kind: "minutes", minutes: Math.ceil(leftSeconds / 60) };
}

/**
 * ORR-52's assigned identity rule: the estimate belongs to the current
 * selection only when every wire-visible provenance component matches —
 * profile (a profile switch is a credential switch), model, route pin, and
 * branch. The credential revision itself is deliberately absent from the
 * client wire (security projection). The server rejects a rotated revision
 * when projecting the quota record, including before the next dispatch.
 * A mismatched selection renders the honest unknown.
 */
export function isCacheEstimateForSelection(
  estimate: ChatCacheEstimate | null | undefined,
  selection: CacheEstimateSelection | null,
): boolean {
  if (!estimate || !selection) return false;
  const provenance = estimate.provenance;
  return provenance.providerProfileId === selection.providerProfileId
    && provenance.model === selection.model
    && provenance.routeTag === selection.routeTag
    && provenance.branchId === selection.branchId;
}

/** Ticks `clock.now()` on an interval; tests pass `nowOverride` to step time by rerender instead. */
export function useCacheExpiryNow(clock: CacheExpiryClock = liveClock, intervalMs = 1000, nowOverride?: number): number {
  const [nowMs, setNowMs] = useState(() => nowOverride ?? clock.now());
  useEffect(() => {
    if (nowOverride !== undefined) {
      setNowMs(nowOverride);
      return;
    }
    setNowMs(clock.now());
    const timer = setInterval(() => setNowMs(clock.now()), intervalMs);
    return () => clearInterval(timer);
  }, [clock, intervalMs, nowOverride]);
  return nowMs;
}

export interface CacheExpiryAdvisories {
  claim(id: string, deadline: number, now: number): boolean;
}

/** Keep claims while they can still be replayed as unexpired windows. */
export function createCacheExpiryAdvisories(): CacheExpiryAdvisories {
  const claimed = new Map<string, number>();
  return {
    claim(id, deadline, now) {
      if (claimed.has(id)) return false;
      for (const [priorId, until] of claimed) {
        if (until <= now) claimed.delete(priorId);
      }
      claimed.set(id, deadline);
      return true;
    },
  };
}

export interface CacheExpiryWatchInput {
  advisories: CacheExpiryAdvisories;
  chatId: string | null;
  estimate: ChatCacheEstimate | null | undefined;
  selection: CacheEstimateSelection | null;
  warningEnabled: boolean;
  nowOverride?: number;
  visibleOverride?: boolean;
}

/**
 * Watches one chat's cache estimate and owns the advisory toast state. Fires
 * at most once per scoped expiry window (a refreshed deadline may advise
 * again, reacquiring the same deadline cannot) and only while ALL hold: the
 * profile+model warning preference is on, the estimate is known and matched
 * to the current selection, the window is inside the advisory budget and not
 * yet spent, this IS the active chat (an estimate for a chat the user left
 * never toasts), and the document is visible (a hidden tab waits — it never
 * queues a duplicate). Closing dismisses for that window. The row's
 * countdown is independent of all of this — it depends only on the estimate
 * and the identity match, never on warming or its flags.
 */
export function useCacheExpiryWatch(input: CacheExpiryWatchInput, clock: CacheExpiryClock = liveClock) {
  const { advisories, chatId, estimate, selection, warningEnabled, nowOverride, visibleOverride } = input;
  const nowMs = useCacheExpiryNow(clock, 1000, nowOverride);
  const activeChatId = useChatStore((state) => state.activeChatId);
  const matched = isCacheEstimateForSelection(estimate, selection);
  const warmUntil = matched && estimate ? estimate.warmUntil : null;
  const countdown = cacheCountdown(warmUntil, nowMs);
  const visible = visibleOverride ?? clock.visible();
  const eligibleId = warningEnabled && chatId && chatId === activeChatId && selection && countdown.kind === "seconds"
    ? JSON.stringify([chatId, selection.branchId, selection.providerProfileId, selection.model, selection.routeTag, warmUntil])
    : null;
  const [openId, setOpenId] = useState<string | null>(null);
  useEffect(() => {
    if (eligibleId && warmUntil && visible && advisories.claim(eligibleId, Date.parse(warmUntil), nowMs)) {
      setOpenId(eligibleId);
    } else {
      setOpenId((previous) => previous === eligibleId ? previous : null);
    }
  }, [eligibleId, warmUntil, visible, nowMs, advisories]);
  // Capture the scope so dismissing a retiring toast cannot close its successor.
  const dismissToast = useCallback(() => {
    setOpenId((previous) => previous === eligibleId ? null : previous);
  }, [eligibleId]);
  const toastId = openId === eligibleId ? openId : null;
  return { countdown, matched, toastId, toastWarmUntil: toastId ? warmUntil : null, dismissToast, nowMs };
}
