import {
  isPositiveOpenRouterDecimal,
  isOpenRouterWarmingAttemptCap,
  isOpenRouterWarmingDuration,
  isOpenRouterWarmingInterval,
  normalizeOpenRouterWarmingCaps,
  resolveOpenRouterWarmingLimits,
  OPENROUTER_CACHE_TTL,
  PROVIDER_AUTH_KIND,
  type OpenRouterCacheTtl,
  type OpenRouterModelPreference,
  type OpenRouterModelPreferences,
  type ProviderAuthorization,
  type ProviderAuthKind,
} from '@vibe-tavern/domain';
import { eq } from 'drizzle-orm';
import type { AppDb } from '../db-connection.js';
import { providerProfiles } from '../db-schema.js';
import { authorizationColumns } from './provider-oauth-store.js';

const UNSAFE_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOpenRouterCacheTtl(value: unknown): value is OpenRouterCacheTtl {
  return value === OPENROUTER_CACHE_TTL.fiveMinutes || value === OPENROUTER_CACHE_TTL.oneHour;
}

function sanitizePreferenceEntry(raw: unknown): OpenRouterModelPreference | null {
  if (!isPlainRecord(raw)) return null;

  const entry: OpenRouterModelPreference = {};

  if (raw.routeTag === null) {
    entry.routeTag = null;
  } else if (typeof raw.routeTag === 'string' && raw.routeTag.length > 0) {
    entry.routeTag = raw.routeTag;
  }

  if (isPlainRecord(raw.cache) && typeof raw.cache.enabled === 'boolean' && isOpenRouterCacheTtl(raw.cache.ttl)) {
    entry.cache = { enabled: raw.cache.enabled, ttl: raw.cache.ttl };
  }

  if (typeof raw.expiryWarningEnabled === 'boolean') {
    entry.expiryWarningEnabled = raw.expiryWarningEnabled;
  }

  // Never fall back to legacy limits if a canonical object was present, even if corrupted.
  if (raw.warmingCaps !== undefined) {
    const caps = normalizeOpenRouterWarmingCaps(raw.warmingCaps);
    if (caps) entry.warmingCaps = caps;
  } else if (isPositiveOpenRouterDecimal(raw.warmingLimitUsd)) {
    entry.warmingLimitUsd = raw.warmingLimitUsd;
  }

  const validLegacyAttempts = raw.warmingLimitAttempts == null || isOpenRouterWarmingAttemptCap(raw.warmingLimitAttempts);
  if ((raw.warmingCaps !== undefined || validLegacyAttempts)
    && (raw.warmingIntervalSeconds === undefined || isOpenRouterWarmingInterval(raw.warmingIntervalSeconds)) && isOpenRouterWarmingDuration(raw.warmingLimitMinutes)) {
    entry.warmingLimitMinutes = raw.warmingLimitMinutes;
  }

  if (isOpenRouterWarmingInterval(raw.warmingIntervalSeconds)) entry.warmingIntervalSeconds = raw.warmingIntervalSeconds;

  if (raw.warmingCaps === undefined && (raw.warmingLimitAttempts === null || isOpenRouterWarmingAttemptCap(raw.warmingLimitAttempts))) {
    entry.warmingLimitAttempts = raw.warmingLimitAttempts;
  }
  if (raw.warmingEnabled === false) {
    entry.warmingEnabled = false;
  } else if (
    raw.warmingEnabled === true &&
    resolveOpenRouterWarmingLimits(raw) !== undefined
  ) {
    // Corrupted or incomplete rows must never leave autonomous paid warming enabled.
    entry.warmingEnabled = true;
  }

  return entry;
}

function sanitizePreferencesRecord(raw: unknown): OpenRouterModelPreferences {
  if (!isPlainRecord(raw)) return {};

  const sanitized: OpenRouterModelPreferences = {};
  for (const [modelId, rawEntry] of Object.entries(raw)) {
    if (!modelId || UNSAFE_RECORD_KEYS.has(modelId)) continue;
    const entry = sanitizePreferenceEntry(rawEntry);
    if (entry !== null) {
      sanitized[modelId] = entry;
    }
  }
  return sanitized;
}

/** Parse persisted OpenRouter per-model preferences; corrupted/legacy payloads degrade safely to `{}`. */
export function parseOpenRouterModelPreferences(value: string | null | undefined): OpenRouterModelPreferences {
  if (!value) return {};
  try {
    return sanitizePreferencesRecord(JSON.parse(value) as unknown);
  } catch {
    // Malformed stored JSON must not break profile reads or enable paid defaults.
    return {};
  }
}

export function serializeOpenRouterModelPreferences(preferences: OpenRouterModelPreferences): string {
  return JSON.stringify(sanitizePreferencesRecord(preferences));
}

/** Strip paid warming opt-in when duplicating a profile while keeping route, cache, warning, and limit defaults. */
export function stripOpenRouterWarmingOptIn(preferences: OpenRouterModelPreferences): OpenRouterModelPreferences {
  const sanitized = sanitizePreferencesRecord(preferences);
  const cloned: OpenRouterModelPreferences = {};
  for (const [modelId, entry] of Object.entries(sanitized)) {
    if (entry.warmingEnabled === true) {
      const { warmingEnabled: _paidOptIn, ...withoutWarming } = entry;
      cloned[modelId] = withoutWarming;
    } else {
      cloned[modelId] = { ...entry };
    }
  }
  return cloned;
}

export function generateKeyRevision(): string {
  return crypto.randomUUID();
}

type ProviderCredentialRow = Pick<
  typeof providerProfiles.$inferSelect,
  'authKind' | 'oauthAccountId' | 'oauthLinkId' | 'apiKey' | 'keyRevision'
>;

function effectiveCredentialSignature(state: {
  authKind: ProviderAuthKind;
  oauthAccountId: string | null;
  oauthLinkId: string | null;
  apiKey: string | null;
}): string {
  if (state.authKind === PROVIDER_AUTH_KIND.chatgptPlan) {
    return JSON.stringify([state.authKind, state.oauthAccountId, state.oauthLinkId]);
  }
  return JSON.stringify([state.authKind, state.apiKey ?? null]);
}

/**
 * Compute credential column updates and rotate `keyRevision` ONLY when the active
 * credential actually changes (never on same-key re-saves or dormant API-key edits
 * while ChatGPT plan auth is active).
 */
export function resolveCredentialUpdate(
  existing: ProviderCredentialRow,
  patch: { apiKey?: string | null; authorization?: ProviderAuthorization },
): Partial<typeof providerProfiles.$inferInsert> {
  const nextAuth = patch.authorization !== undefined
    ? authorizationColumns(patch.authorization)
    : {
      authKind: existing.authKind,
      oauthAccountId: existing.oauthAccountId,
      oauthLinkId: existing.oauthLinkId,
    };

  let nextStoredApiKey = existing.apiKey;
  if (patch.apiKey !== undefined && patch.authorization?.authKind !== PROVIDER_AUTH_KIND.chatgptPlan) {
    if (patch.authorization || existing.authKind === PROVIDER_AUTH_KIND.apiKey) {
      nextStoredApiKey = patch.apiKey;
    }
  }

  const changed = effectiveCredentialSignature(existing) !== effectiveCredentialSignature({
    ...nextAuth,
    apiKey: nextStoredApiKey,
  });

  return {
    ...(patch.authorization !== undefined ? nextAuth : {}),
    ...(nextStoredApiKey !== existing.apiKey ? { apiKey: nextStoredApiKey } : {}),
    ...(changed || !existing.keyRevision ? { keyRevision: generateKeyRevision() } : {}),
  };
}

export function updateProviderWithCredentialCheck(
  db: AppDb,
  id: string,
  values: Partial<typeof providerProfiles.$inferInsert>,
  patch: { apiKey?: string | null; authorization?: ProviderAuthorization },
): typeof providerProfiles.$inferSelect {
  return db.transaction((tx) => {
    const existing = tx.select().from(providerProfiles).where(eq(providerProfiles.id, id)).get();
    if (!existing) {
      throw new Error(`ProviderProfile '${id}' not found after update`);
    }
    const credentialWrite = resolveCredentialUpdate(existing, patch);
    const updated = tx
      .update(providerProfiles)
      .set({ ...values, ...credentialWrite })
      .where(eq(providerProfiles.id, id))
      .returning()
      .get();
    if (!updated) {
      throw new Error(`ProviderProfile '${id}' not found after update`);
    }
    return updated;
  });
}
