/**
 * Editor adapters for OpenRouter warming limits. Validation comes from the
 * domain rules shared with API admission. Displays follow the active locale
 * (RU uses a comma decimal separator — AD-022); storage uses the dot form.
 */
import { isPositiveOpenRouterDecimal, OPENROUTER_WARMING_DEFAULT_ATTEMPTS, type OpenRouterModelPreference } from "@vibe-tavern/domain";

/** Shown (never saved) until the user commits a limit for the model. */
export const WARMING_DEFAULT_LIMIT_MINUTES = "30";

/** Only saved legacy limits get the legacy fallback; a new model starts blank. */
export function warmingCapsForEditor(preference?: OpenRouterModelPreference) {
  return preference?.warmingCaps ?? {
    usd: preference?.warmingLimitUsd ?? null,
    attempts: preference?.warmingLimitAttempts ?? (preference?.warmingLimitUsd !== undefined ? OPENROUTER_WARMING_DEFAULT_ATTEMPTS : null),
  };
}

export function parseWholeWarmingNumber(raw: string): number {
  const parsed = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(parsed) ? parsed : NaN;
}

/**
 * Accept the user's decimal separator (dot or comma — never both, which
 * reads as a thousands separator) and canonicalize to the stored dot form.
 * Returns null for anything the server schema would reject.
 */
export function parseLocalizedWarmingUsd(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes(",") && trimmed.includes(".")) return null;
  const canonical = trimmed.replace(",", ".");
  return isPositiveOpenRouterDecimal(canonical) ? canonical : null;
}

/** Render a canonical stored amount with the locale's decimal separator. */
export function formatWarmingUsdForLocale(canonical: string, locale: string): string {
  if (locale.toLowerCase().startsWith("ru")) return canonical.replace(".", ",");
  return canonical;
}
