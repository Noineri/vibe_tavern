import { createHash } from "node:crypto";

export interface OpenRouterWarmLineage {
  readonly messageHashes: readonly string[];
  readonly divergenceReadTokens: number | null;
}

function count(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}

/** Retained only in memory; a restart has no prior lineage and therefore cannot admit a warm. */
export function nextOpenRouterWarmLineage(previous: OpenRouterWarmLineage | undefined, messagesBytes: string,
  readTokens: number | null): OpenRouterWarmLineage {
  let messageHashes: string[] = [];
  try {
    const messages: unknown = JSON.parse(messagesBytes);
    if (Array.isArray(messages)) messageHashes = messages.map((message) => createHash("sha256").update(JSON.stringify(message)).digest("hex"));
  } catch {
    return { messageHashes, divergenceReadTokens: null };
  }
  if (!previous || !previous.messageHashes.length || !messageHashes.length) return { messageHashes, divergenceReadTokens: null };
  const prefixMatches = previous.messageHashes.every((hash, index) => hash === messageHashes[index]);
  if (prefixMatches && previous.messageHashes.length === messageHashes.length) return { messageHashes, divergenceReadTokens: previous.divergenceReadTokens };
  const strictExtension = prefixMatches && previous.messageHashes.length < messageHashes.length - 1;
  return { messageHashes, divergenceReadTokens: strictExtension && count(readTokens) ? readTokens : null };
}

/**
 * Owner-approved app-level assumption (2026-12-10): the cache entry read by this branch's lineage was written by this branch's own requests. NOT a provider guarantee. Residual: while the assumption is violated (a byte-identical body maintained elsewhere), the shared-prefix savings bound can be over-estimated, admitting warm attempts that would not otherwise pass; the cost is bounded by the episode's conjunctive limits — at most the attempt-count cap, the USD limit and the time window — and the bound is re-measured at every foreground turn, so a violation cannot outlive the turn that reveals it.
 */
export function openRouterSharedPrefixLowerBound(lineage: OpenRouterWarmLineage, readTokens: number | null, writeTokens: number | null): number | null {
  if (!count(lineage.divergenceReadTokens) || !count(readTokens) || !count(writeTokens) || !Number.isSafeInteger(readTokens + writeTokens)) return null;
  return Math.min(lineage.divergenceReadTokens, readTokens + writeTokens);
}
