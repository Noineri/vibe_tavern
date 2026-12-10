import type { OpenRouterRequest } from "@vibe-tavern/db";
import { isImplicitOnlyGemini } from "../providers/openrouter-cache-policy.js";

export type OpenRouterCacheFact = Pick<OpenRouterRequest, "requestId" | "sentAt" | "branchId" | "providerProfileId" | "keyRevision" | "cacheModel" | "cachePolicy" | "cacheRequestTtl" | "cachePrefixIdentity" | "cacheRouteTag" | "cacheReadTokens" | "cacheWriteTokens" | "cacheEventAt">;

/** Derive only from receipt evidence; send order is stable even when streams finish out of order. */
export function estimateOpenRouterCache(facts: readonly OpenRouterCacheFact[], branchId: string, now: number) {
  const rows = facts.filter((row) => row.branchId === branchId && row.cachePolicy && row.cacheRequestTtl && row.cachePrefixIdentity && row.cacheRouteTag && row.cacheModel && row.cacheEventAt != null)
    .slice().sort((a, b) => a.sentAt.localeCompare(b.sentAt) || a.requestId.localeCompare(b.requestId));
  let identity = "";
  let window: { warmUntil: number; prefix: string; policy: "claude" | "gemini"; ttl: "5m" | "1h"; row: OpenRouterCacheFact } | null = null;
  for (const row of rows) {
    if (!row.cachePolicy || !row.cacheRequestTtl || !row.cachePrefixIdentity || !row.cacheRouteTag || !row.cacheModel) continue;
    const nextIdentity = JSON.stringify([row.providerProfileId, row.keyRevision, row.branchId, row.cacheModel, row.cacheRouteTag]);
    if (identity !== nextIdentity) { identity = nextIdentity; window = null; }
    // Historical Gemini 4 receipts can carry a marker stamp from the old policy, not a proven TTL.
    if (row.cachePolicy === "gemini" && isImplicitOnlyGemini(row.cacheModel)) continue;
    const at = row.cacheEventAt ?? NaN;
    if (!Number.isFinite(at)) continue;
    if ((row.cacheWriteTokens ?? 0) > 0) {
      const duration = row.cacheRequestTtl === "1h" ? 3_600_000 : 300_000;
      window = { warmUntil: at + duration, prefix: row.cachePrefixIdentity, policy: row.cachePolicy, ttl: row.cacheRequestTtl, row };
    } else if ((row.cacheReadTokens ?? 0) > 0 && window && row.cachePrefixIdentity === window.prefix && at < window.warmUntil && window.policy === "claude" && window.ttl === "5m") {
      window.warmUntil = Math.max(window.warmUntil, at + 300_000);
    }
  }
  if (!window) return null;
  return {
    state: now < window.warmUntil ? "warm" as const : "expired" as const,
    warmUntil: new Date(window.warmUntil).toISOString(),
    provenance: {
      requestId: window.row.requestId,
      sentAt: window.row.sentAt,
      providerProfileId: window.row.providerProfileId,
      keyRevision: window.row.keyRevision,
      branchId,
      model: window.row.cacheModel!,
      routeTag: window.row.cacheRouteTag!,
      prefixIdentity: window.prefix,
      policy: window.policy,
      ttl: window.ttl,
    },
  };
}
