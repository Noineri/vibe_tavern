import type { StoredProviderProfileRecord } from "@vibe-tavern/domain";
import { providerTokenContextFromProfile, runWithProviderTokenContext } from "../../infrastructure/ai/token-count-cache.js";

/**
 * LS-1c: run a prompt-assembly-scoped operation with the send profile's
 * token context in scope (LOCAL_SUPPORT_PLAN). While in scope, every
 * `countTokens` inside reads the provider-exact LRU (`token-count-cache.ts`)
 * and schedules bounded background warm fetches on misses — the assembly
 * itself never awaits a tokenize round-trip. Null context (cloud protocols,
 * unresolved model) → pure local ladder, byte-identical behavior.
 */
export function withTokenContext<T>(
  provider: { profile: StoredProviderProfileRecord; model: string },
  fn: () => Promise<T>,
): Promise<T> {
  return runWithProviderTokenContext(
    providerTokenContextFromProfile(provider.profile, provider.model),
    fn,
  );
}
