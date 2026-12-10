import { useEffect, useState } from "react";
import { CHAT_MODE, OPENROUTER_WARMING_DEFAULT_ATTEMPTS, type GenerationMode, type OpenRouterModelPreference } from "@vibe-tavern/domain";
import { postWarmingLease } from "../api/chat-warming-lease-api.js";
import { isOfficialOpenRouterChatRoute } from "../components/modals/provider-profile-to-form.js";
import { isValidWarmingLimitAttempts, isValidWarmingLimitMinutes, parseLocalizedWarmingUsd } from "../lib/openrouter-warming-limits.js";
import { randomUUID } from "../lib/uuid.js";
import { useChatWarmingPreference } from "./chat-quota-model.js";
import { liveClock, type CacheExpiryClock } from "./use-cache-expiry.js";
import { useChatStore } from "../stores/chat-store.js";
import { useSnapshotStore } from "../stores/snapshot-store.js";
import { useProviderDataStore } from "../stores/provider-data-store.js";

/**
 * Visible-chat warming lease renewal (ORR-66) — the client presence the
 * server lease machinery (ORR-63) has been waiting for. The hook is
 * invisible: no UI, no locale keys. It renews the short lease for the
 * currently open, visible RP chat ONLY while the saved warming preference
 * for the active model is ON and the profile is an official OpenRouter
 * chat route; every other state stops renewal. Unproven warming
 * stays fail-closed server-side — a lapsed lease simply means no warming.
 *
 * Timing against the server contract: the server admits issuedAt within the
 * last 30 s and expiresAt within issuedAt + 30 s, so the client renews every
 * 20 s with a fresh issuedAt — 10 s of slack for one late tick, not survival
 * of a fully missed interval. A lapsed renewal simply means no warming
 * (fail-closed); the next eligible tick re-establishes the lease.
 */
export const WARMING_LEASE_RENEW_MS = 20_000;
export const WARMING_LEASE_TTL_MS = 30_000;

/** The lease scope: identity facts only — no prompt text, no credentials. */
export interface WarmingLeaseScope {
  readonly chatId: string;
  readonly branchId: string;
  readonly profileId: string;
  readonly model: string;
  readonly route: string;
}

interface WarmingLeaseFacts {
  readonly chatId: string | null;
  readonly snapshotChatId: string | null;
  readonly mode: string | null;
  readonly branchId: string | null;
  readonly profileId: string | null;
  readonly model: string;
  readonly endpoint: string;
  readonly providerPreset: string;
  readonly generationMode: GenerationMode | undefined;
  readonly authorization: { authKind: string } | null | undefined;
  readonly preference: OpenRouterModelPreference | undefined;
}

/**
 * The single eligibility derivation (one data source): the lease renews
 * only when every fact holds — the chat-store chat agrees with the snapshot
 * chat, the chat is an RP chat, the snapshot branch, the active provider
 * profile, and its default model are all known, the profile IS an official
 * OpenRouter chat route, and the saved warming preference for that model
 * is ON with valid limits and a saved route. The preference alone is not
 * the gate: the update path preserves dormant openRouterModelPreferencesJson
 * across PATCHes that only retarget endpoint/preset/mode, and the client
 * projection carries those prefs verbatim — so a saved ON can outlive its
 * binding. The same helper the save path uses decides the effective route.
 * The expiry-warning toggle alone never appears here, so it can never
 * produce a lease. Any missing fact yields null: send nothing.
 */
export function selectWarmingLeaseScope(facts: WarmingLeaseFacts): WarmingLeaseScope | null {
  if (!facts.chatId || !facts.snapshotChatId || facts.chatId !== facts.snapshotChatId) return null;
  if (facts.mode !== CHAT_MODE.rp) return null;
  if (!facts.branchId) return null;
  if (!facts.profileId || !facts.model) return null;
  if (!isOfficialOpenRouterChatRoute({
    endpoint: facts.endpoint,
    providerPreset: facts.providerPreset,
    generationMode: facts.generationMode,
    authorization: facts.authorization,
  })) return null;
  const preference = facts.preference;
  if (preference?.warmingEnabled !== true) return null;
  // The route crosses the wire verbatim — the server admits only an exact
  // match against this same saved record — so the emptiness check trims
  // while the scope keeps the raw value.
  const route = preference.routeTag;
  if (!route || route.trim() === "") return null;
  if (parseLocalizedWarmingUsd(preference.warmingLimitUsd ?? "") === null) return null;
  if (!isValidWarmingLimitMinutes(preference.warmingLimitMinutes ?? "")) return null;
  if (!isValidWarmingLimitAttempts(preference.warmingLimitAttempts ?? OPENROUTER_WARMING_DEFAULT_ATTEMPTS)) return null;
  return {
    chatId: facts.chatId,
    branchId: facts.branchId,
    profileId: facts.profileId,
    model: facts.model,
    route,
  };
}

/** Store-state read of the lease scope for async/timer callbacks: render
 *  closures hold pre-action state, so the renewal tick re-reads here instead
 *  of posting the effect closure's facts (a chat switch between the render
 *  and the tick must never renew the switched-away chat). */
export function readWarmingLeaseScope(): WarmingLeaseScope | null {
  const chatId = useChatStore.getState().activeChatId;
  const snapshot = useSnapshotStore.getState();
  const profile = useProviderDataStore.getState().profiles.find((item) => item.isActive) ?? null;
  return selectWarmingLeaseScope({
    chatId,
    snapshotChatId: snapshot.activeChat?.id ?? null,
    mode: snapshot.activeChat?.mode ?? null,
    branchId: snapshot.activeBranch?.id ?? null,
    profileId: profile?.id ?? null,
    model: profile?.defaultModel ?? "",
    endpoint: profile?.endpoint ?? "",
    providerPreset: profile?.providerPreset ?? "",
    generationMode: profile?.generationMode,
    authorization: profile?.authorization,
    preference: profile?.defaultModel ? profile.openRouterModelPreferences?.[profile.defaultModel] : undefined,
  });
}

/** Reactive read of the same derivation — drives the renewal timer lifecycle. */
export function useWarmingLeaseScope(): WarmingLeaseScope | null {
  const chatId = useChatStore((state) => state.activeChatId);
  const snapshotChatId = useSnapshotStore((state) => state.activeChat?.id ?? null);
  const mode = useSnapshotStore((state) => state.activeChat?.mode ?? null);
  const branchId = useSnapshotStore((state) => state.activeBranch?.id ?? null);
  const profile = useProviderDataStore((state) => state.profiles.find((item) => item.isActive) ?? null);
  const preference = useChatWarmingPreference(profile?.id ?? "", profile?.defaultModel ?? "");
  return selectWarmingLeaseScope({
    chatId,
    snapshotChatId,
    mode,
    branchId,
    profileId: profile?.id ?? null,
    model: profile?.defaultModel ?? "",
    endpoint: profile?.endpoint ?? "",
    providerPreset: profile?.providerPreset ?? "",
    generationMode: profile?.generationMode,
    authorization: profile?.authorization,
    preference,
  });
}

export interface WarmingLeaseOptions {
  readonly clock?: CacheExpiryClock;
  readonly renewMs?: number;
  readonly ttlMs?: number;
  /** Test-only document-visibility drive (same harness style as the
   *  cache-expiry watch). Production never passes it — the tick always
   *  re-reads the live document visibility before each POST, so the
   *  override cannot bypass it outside tests. */
  readonly visibleOverride?: boolean;
}

/** Scope-identity comparison for the renewal loop: the loop owns exactly
 *  the chat/branch/profile/model/route its effect captured. */
function sameWarmingLeaseScope(a: WarmingLeaseScope, b: WarmingLeaseScope): boolean {
  return a.chatId === b.chatId && a.branchId === b.branchId && a.profileId === b.profileId
    && a.model === b.model && a.route === b.route;
}

/**
 * Mounts the invisible renewal loop in the RP chat host. Posts immediately
 * on becoming eligible, then every renewMs, each with a fresh issuedAt (the
 * replay guard). Chat and Sidechat are panes of the SAME open RP chat, so
 * internal tab switches never pause, restart, or otherwise change the
 * lease — renewal runs for the shared host with a stable clientId and an
 * uninterrupted cadence. Renewal stops — the interval is cleared entirely,
 * never posting with visible:false — on chat/branch/model/profile/route
 * change, warming OFF, document hidden, or unmount; hiding posts nothing
 * extra and the existing lease simply expires. Each hook instance mints its
 * own stable clientId via the secure-context-proof uuid helper
 * (plain-HTTP LAN origins lack native randomUUID) so concurrent tabs
 * coexist; the server coalesces.
 */
export function useWarmingLease(options?: WarmingLeaseOptions): void {
  const clock = options?.clock ?? liveClock;
  const renewMs = options?.renewMs ?? WARMING_LEASE_RENEW_MS;
  const ttlMs = options?.ttlMs ?? WARMING_LEASE_TTL_MS;
  const scope = useWarmingLeaseScope();
  const chatId = scope?.chatId ?? null;
  const branchId = scope?.branchId ?? null;
  const profileId = scope?.profileId ?? null;
  const model = scope?.model ?? null;
  const route = scope?.route ?? null;
  // Tab visibility re-renders the hook (hidden clears the interval below).
  // Tests drive visibility through visibleOverride instead, which skips the
  // document listener — same harness style as the cache-expiry watch.
  const overrideActive = options?.visibleOverride !== undefined;
  const [, setVisibleTick] = useState(0);
  useEffect(() => {
    if (overrideActive || typeof document === "undefined") return;
    const onVisibilityChange = (): void => {
      setVisibleTick((tick) => tick + 1);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [overrideActive]);
  const visible = options?.visibleOverride ?? clock.visible();
  // One id per hook instance (per tab) — the secure-context-proof helper:
  // plain-HTTP LAN origins have no native crypto.randomUUID and the bare
  // call throws at mount, so the LAN-tested fallback keeps renewal alive.
  const [clientId] = useState(() => randomUUID());
  useEffect(() => {
    if (!chatId || !branchId || !profileId || !model || !route || !visible) return;
    // The identity this effect captured. A queued renew firing after a
    // scope change but before this cleanup runs must observe the change:
    // the old loop sends nothing, and the new eligible effect owns its
    // own immediate first POST.
    const owned: WarmingLeaseScope = { chatId, branchId, profileId, model, route };
    const renew = (): void => {
      // Re-read everything the POST depends on: the exact scope (a chat
      // switch between render and tick must never renew the switched-away
      // chat) and the live document visibility (a tick queued before a
      // minimize must not post). Any miss sends nothing.
      const fresh = readWarmingLeaseScope();
      if (!fresh || !sameWarmingLeaseScope(fresh, owned) || !clock.visible()) return;
      const issuedAt = clock.now();
      void postWarmingLease(fresh.chatId, {
        clientId,
        branchId: fresh.branchId,
        profileId: fresh.profileId,
        model: fresh.model,
        route: fresh.route,
        visible: true,
        issuedAt,
        expiresAt: issuedAt + ttlMs,
      });
    };
    renew();
    const timer = setInterval(renew, renewMs);
    return () => clearInterval(timer);
  }, [chatId, branchId, profileId, model, route, visible, clock, renewMs, ttlMs, clientId]);
}
